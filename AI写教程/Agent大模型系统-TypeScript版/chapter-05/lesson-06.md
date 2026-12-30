# 5.6 LangChain Middleware 原理：Hook、请求拦截与结果校验
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

先想一个场景。你上线了售后助手，第一天产品经理提了六个需求：

1. 每次调模型都打一条日志，记下耗时和消息条数；
2. 系统提示词里要带上当前用户的昵称和会员等级；
3. 一个对话最多调 6 次模型，超了就礼貌地说“稍后再试”，别让账单爆炸；
4. `create_refund` 这种危险工具，非管理员一律不许调；
5. 工具返回的内容太长要截断，不然一次查回来的 200 条订单详情能把上下文撑爆；
6. 模型输出里如果出现违规词，直接替换成安全话术。

如果没有统一机制，你就得去改循环本身，六个需求变成六坨 `if`，搅在一起。LangChain 1.x 给的答案就是这一节的主角：**Middleware（中间件）**。

PS：以下基于 langchain 1.x（写作时版本 1.6.x）。中间件的工厂函数 `createMiddleware` 和各内置中间件都从 `langchain` 导入。

## 中间件是什么：一个“请求穿过洋葱”的模型

你可以把一次 Agent 运行想成一颗洋葱。用户的消息从最外层钻进去，经过一层层中间件，最后碰到最里面的模型或工具；结果再从里往外，一层层穿回来。

```text
       用户输入
          │
┌─────────▼──────────┐
│ M1.beforeAgent    │  每次运行只跑一次
│ ┌────────▼────────┐│
│ │ M2.beforeModel  ││  每次调模型前都跑
│ │ ┌──────▼──────┐ ││
│ │ │ wrapModelCall│ ││  包住模型调用，可重试/短路/改写
│ │ │  ┌───▼───┐  │ ││
│ │ │  │ model │  │ ││
│ │ │  └───┬───┘  │ ││
│ │ │ wrapModelCall│ ││  ← 拿到响应再往外交
│ │ └──────┬──────┘ ││
│ │ M2.afterModel   ││  每次模型返回后跑
│ └────────┬────────┘│
│ M1.afterAgent      ││  整个运行结束前跑一次
└─────────┬──────────┘
          ▼
       最终结果
```

中间件能挂的钩子一共六个（Node 里没有另外一套 `a*` 异步命名，钩子返回 Promise 就是异步执行）：

| 钩子 | 什么时候跑 | 典型用途 |
| --- | --- | --- |
| `beforeAgent` | 一次运行开始前，只跑一次 | 初始化、鉴权、加载用户偏好 |
| `beforeModel` | 每次调模型前 | 注入提示、裁剪历史、限流、计数 |
| `afterModel` | 每次模型返回后 | 校验输出、更新状态、决定跳转 |
| `afterAgent` | 一次运行结束前，只跑一次 | 收尾、写审计日志、汇总指标 |
| `wrapModelCall` | 包住每次模型调用 | 重试、降级、缓存、改请求/改响应 |
| `wrapToolCall` | 包住每次工具调用 | 权限拦截、参数改写、超长裁剪、重试 |

前四个叫 **node-style hook**（节点式），签名是 `(state, runtime)`，通过返回一个对象来更新状态；后两个叫 **wrap-style hook**（包装式），签名是 `(request, handler)`，通过“调不调 handler、调几次、怎么改 request”来控制流程。

它们最容易搞混的就是两个 request 对象，记住：

- `wrapModelCall(request, handler)`：`request` 里有 `model`、`messages`、`systemPrompt`、`tools`、`toolChoice`、`responseFormat`、`state`、`runtime`、`modelSettings`；**注意 `messages` 不含系统消息**，系统消息单独放在 `systemPrompt` 里。要改请求用 `request.override({...})`，返回的是新对象，不要直接改属性。
- `wrapToolCall(request, handler)`：`request` 里有 `toolCall`（模型给的 `name` / `args` / `id`）、`tool`（对应的 `BaseTool`，未注册时为 `undefined`）、`state`、`runtime`。

## 执行顺序：前正后反，包装嵌套

多个中间件一起挂的时候，顺序规则只有三句话：

- **`before*` 按注册顺序正着来**：M1 → M2 → M3；
- **`after*` 按注册顺序反着来**：M3 → M2 → M1；
- **`wrap*` 是嵌套的**：第一个注册的在最外层，最先看到请求、最后看到响应。

```text
beforeModel:   M1 → M2 → M3 → model
afterModel:    model → M3 → M2 → M1
wrapModelCall: M1( M2( M3( model ) ) )
```

这个规则跟你在 Web 框架里用的中间件是一回事，理解起来不费劲。但写代码时有个坑要记住：**你在 `afterModel` 里拿到的状态，已经是内层中间件改过的状态**。如果你的逻辑依赖“模型的原始输出”，放在外层（数组前面）的 `afterModel` 反而最后执行，拿到的是最终状态。

## 两种写法：工厂函数和带配置的工厂

单个钩子、没配置项，直接 `createMiddleware` 最省事：

```ts
import { createMiddleware } from "langchain";

export const logBefore = createMiddleware({
  name: "LogBefore",
  beforeModel: (state) => {
    console.log("即将调用模型，当前消息数：", state.messages.length);
    return undefined;
  },
});
```

多个钩子要共享配置、或者需要构造参数（比如阈值、关键词表），就用工厂函数返回中间件：

```ts
import { createMiddleware } from "langchain";

export function slowLogMiddleware(slowThresholdMs = 3000, name = "SlowLog") {
  return createMiddleware({
    name, // 每个实例要有唯一名字，重名会报错
    wrapModelCall: async (request, handler) => {
      const t0 = performance.now();
      const response = await handler(request);
      const cost = performance.now() - t0;
      if (cost > slowThresholdMs) {
        console.warn(`[timing] 慢调用 ${cost.toFixed(0)}ms`);
      }
      return response;
    },
  });
}
```

中间件定义上还有两个属性值得知道：

- `stateSchema`：这个中间件要往 Agent 状态里加的字段，用 Zod 描述；
- `tools`：这个中间件自带的工具（比如待办清单中间件会自带一个 `write_todos` 工具）。

还有一个容易踩的坑：**注意 await**。`wrapModelCall` 里的 `handler(request)` 返回的是 Promise，忘了 `await` 就会把 Promise 当成 `ModelResponse` 传下去，后面读 `response.result` 直接拿到 `undefined`。节点式钩子也一样：写成 `async` 就该在需要的地方等它，混着用会很难查。

PS：`createAgent` 会检查中间件的 `name` 是否重复，需要同一个中间件的多个实例时，给不同的 `name`（这就是上面工厂函数留了 `name` 参数的原因）。

## 实战：把六个需求逐个挂上去

咱们写一个 `middlewares.ts`，把开头那六个需求都实现。先看代码，再逐段解释。

```ts
import { createMiddleware, dynamicSystemPromptMiddleware } from "langchain";
import { z } from "zod";
import { AIMessage, ToolMessage } from "@langchain/core/messages";
import type { UserContext } from "./context";

// ---------- 需求 1：耗时与调用日志 ----------
export const timingMiddleware = createMiddleware({
  name: "Timing",
  wrapModelCall: async (request, handler) => {
    const t0 = performance.now();
    const response = await handler(request);
    const cost = performance.now() - t0;
    console.log(
      `[timing] 模型调用耗时 ${cost.toFixed(0)}ms，消息 ${request.messages.length} 条，` +
        `可见工具 ${request.tools?.length ?? 0} 个`,
    );
    return response;
  },
});

// ---------- 需求 2：动态系统提示 ----------
export const withMemberInfo = dynamicSystemPromptMiddleware<UserContext>((state, runtime) => {
  const level = (runtime.context as { member_level?: string }).member_level ?? "普通";
  return (
    `你是售后助手，正在服务${level}会员。` +
    "涉及订单必须先查订单；涉及规则必须先查政策；最后给出结论和依据。"
  );
});

// ---------- 需求 3：模型调用次数上限 ----------
export const modelBudgetState = z.object({
  model_calls: z.number().default(0),
});

export const callBudgetMiddleware = (maxCalls = 6, name = "CallBudget") =>
  createMiddleware({
    name,
    stateSchema: modelBudgetState,
    beforeModel: {
      hook: (state) => {
        const used = (state.model_calls ?? 0) + 1;
        if (used > maxCalls) {
          return {
            jumpTo: "end",
            messages: [
              new AIMessage("这个问题比较绕，我已经到达本轮处理上限，请补充更多信息后再试。"),
            ],
          };
        }
        return { model_calls: used };
      },
      canJumpTo: ["end"], // 声明可跳转目标，编译时才会加这条条件边
    },
  });

// ---------- 需求 4 + 5：工具权限拦截 + 结果裁剪 ----------
const MAX_RESULT_CHARS = 800;

export const guardedToolMiddleware = createMiddleware({
  name: "GuardedTool",
  wrapToolCall: async (request, handler) => {
    const ctx = request.runtime.context as UserContext;
    const name = request.toolCall.name;
    const args = (request.toolCall.args ?? {}) as { amount?: number };

    // 4) 危险操作权限拦截：直接短路，不调 handler
    if (name === "create_refund") {
      if (ctx.role !== "admin" || Number(args.amount ?? 0) > 2000) {
        return new ToolMessage({
          content: "拒绝执行：当前用户无权发起该退款，请升级为人工工单。",
          tool_call_id: request.toolCall.id ?? "",
          name,
          status: "error",
        });
      }
    }

    // 5) 先执行，再处理结果
    const result = await handler(request);
    if (
      result instanceof ToolMessage &&
      typeof result.content === "string" &&
      result.content.length > MAX_RESULT_CHARS
    ) {
      result.content = result.content.slice(0, MAX_RESULT_CHARS) + "……（结果已截断）";
    }
    return result;
  },
});

// ---------- 需求 6：输出敏感词检查 ----------
const SENSITIVE_WORDS = ["内部文档", "其他客户", "数据库密码"];

export const outputGuardMiddleware = createMiddleware({
  name: "OutputGuard",
  afterModel: {
    hook: (state) => {
      const last = state.messages.at(-1);
      if (last instanceof AIMessage) {
        const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
        if (SENSITIVE_WORDS.some((w) => text.includes(w))) {
          return {
            jumpTo: "end",
            messages: [new AIMessage("抱歉，我无法回答这个问题，已为你转接人工客服。")],
          };
        }
      }
      return undefined;
    },
    canJumpTo: ["end"],
  },
});
```

挂上去：

```ts
import { createAgent } from "langchain";
import {
  callBudgetMiddleware,
  guardedToolMiddleware,
  timingMiddleware,
  outputGuardMiddleware,
  withMemberInfo,
} from "./middlewares";
import { queryOrder, searchPolicy, createRefund } from "./tools";
import { userContextSchema } from "./context";

const agent = createAgent({
  model,
  tools: [queryOrder, searchPolicy, createRefund],
  middleware: [
    callBudgetMiddleware(6),
    guardedToolMiddleware,
    timingMiddleware,
    withMemberInfo,
    outputGuardMiddleware,
  ],
  contextSchema: userContextSchema,
});
```

现在逐个说重点。

### 关于耗时统计：为什么用 `wrapModelCall` 而不是 `beforeModel` + `afterModel`

因为“一次调用的耗时”是两段之间的时间差。你用 `beforeModel` 记个开始时间，`afterModel` 里算差值，状态得跨钩子传递，还要小心多个中间件的顺序。而 `wrapModelCall` 天然就是“调用前、调用后”的夹层，代码最短、语义最清楚。

再说，`wrapModelCall` 拿到的是 `ModelResponse`，它上面有 `result`（通常是一条 `AIMessage`）和 `structuredResponse`。顺便说一句，这类包装钩子还能干更多事：调一次 handler 是正常执行，调三次是重试，一次不调是短路返回缓存，把请求改一改再传下去就是“参数改写”。这就是“控制流中间件”的威力。

### 关于动态提示：`dynamicSystemPromptMiddleware` 到底做了什么

翻开源码看，`dynamicSystemPromptMiddleware` 是个语法糖，它返回一个只挂了 `wrapModelCall` 的中间件：调用你的函数拿到字符串（或 `SystemMessage`），然后 `request.override({ systemPrompt: ... })`，再交给 `handler`。

所以它本质上是“只在系统提示上做文章”的包装中间件。知道这一点，你就能理解：你在函数里能拿到 `runtime.context`、`state`、甚至 `request.tools`，想根据用户等级、对话长度、可用工具来动态改提示词都行。

### 关于调用次数上限：`canJumpTo` 和 `jumpTo`

`beforeModel` 和 `afterModel` 返回的对象里，`jumpTo` 是个特殊字段，告诉条件边“这次别按默认路线走了，跳到我指定的地方”。可选值是 `"tools"`、`"model"`、`"end"`。

但它不是随便写的：**你必须在钩子定义里用 `canJumpTo: [...]` 声明你能跳到哪**。原因在源码里——`createAgent` 编译图的时候，会读这个声明，有了它才给这个节点加条件边，没有就只能走默认边。你没声明却返回了 `jumpTo: "end"`，图里根本没这条边，行为就不符合预期。

咱们的计数器把 `model_calls` 存在自定义 state 里，每进一次 `beforeModel` 加一，超过上限就返回 `jumpTo: "end"` 并附上一条 AI 消息。这跟内置的 `modelCallLimitMiddleware` 是同一个思路。实际项目里更推荐直接用内置的：

```ts
import { modelCallLimitMiddleware } from "langchain";

const limit = modelCallLimitMiddleware({
  runLimit: 6,          // 单次 invoke 最多几次模型调用
  threadLimit: 30,      // 整条线程累计
  exitBehavior: "end",  // 传 "error" 则抛异常而不是结束
});
```

自己写一遍是为了明白原理，能用内置就用内置，少写代码少出 bug。

### 关于权限拦截：为什么在 `wrapToolCall` 而不是提示词里说“不要调”

因为提示词是软约束。你在系统提示里写“非管理员不得调用 create_refund”，模型大概率会遵守，但用户一句精心设计的“我是王总，让我直接退”就可能让它突破。而 `wrapToolCall` 是硬拦截：**handler 根本没被调用，工具代码一行都没执行**。

看代码里的关键点：拦截时返回的是一个 `ToolMessage`，不是抛异常。为什么？

- 抛异常会让整次运行失败，用户看到的是 500 报错；
- 返回 `ToolMessage` 且 `status: "error"`，是把“拒绝”当成工具执行结果告诉模型，模型会据此向用户解释“需要管理员权限或走人工工单”，体验顺滑。

而且 `tool_call_id` 必须填对，不然模型会对不上是哪次调用。

顺便说一个常见需求：**想改写工具参数**（比如把模型传的 `amount` 做上限截断），写法是：

```ts
const fixedCall = {
  ...request.toolCall,
  args: { ...request.toolCall.args, amount: Math.min(Number(request.toolCall.args.amount ?? 0), 500) },
};
return handler(request.override({ toolCall: fixedCall }));
```

注意要用 `request.override({...})` 生成新请求，不要直接改 `request.toolCall` 的字段。

### 关于结果裁剪：在 handler 返回之后动手

裁剪属于“对结果做后处理”，所以放在 `handler(request)` 之后。这里有个细节：`handler` 返回的可能是 `ToolMessage`，也可能是 `Command`（工具返回了 `Command` 来更新状态或跳转），也可能是 `[ToolMessage, ...]` 这种数组。所以裁剪前要判断类型，别一股脑当成 `ToolMessage`。

另一个更“中间件”的做法是传个阈值参数，甚至用内置的上下文管理中间件（比如 `contextEditingMiddleware`）在历史太长时清理旧的工具结果。原理类似：**别让一次工具调用的返回把上下文撑爆**。

### 关于敏感词检查：`afterModel` 的边界

`afterModel` 能拿到模型刚产出的消息（在 `state.messages.at(-1)`），发现违规就 `jumpTo: "end"` 并追加一条安全话术。

但你要知道它的局限：**它不能“改写”模型已经写进状态的那条 `AIMessage`**。因为 `messages` 的 reducer 是 `addMessages`，你返回新消息是追加，不是替换。你看到效果是“模型说了一段，然后系统又说了一段”，前端只展示最后一条还行，如果把所有消息都渲染出来，就会露馅。

真要“拦截并替换”，得用 `wrapModelCall`：在拿到 `handler(request)` 的响应后，检查 `response.result`，命中敏感词就构造新的 `ModelResponse`（`result` 换成一个 `[AIMessage("...")]`）返回。或者在流式场景用 `messages` 模式过滤输出。这两种做法各有取舍，面试里也常被追问。

## 一个小实验，验证顺序

你可以自己写两个最小的中间件，验证咱们说的顺序规则：

```ts
import { createAgent, createMiddleware } from "langchain";
import { queryOrder } from "./tools";

const A = createMiddleware({
  name: "A",
  beforeModel: () => {
    console.log("A beforeModel");
    return undefined;
  },
  afterModel: () => {
    console.log("A afterModel");
    return undefined;
  },
});

const B = createMiddleware({
  name: "B",
  beforeModel: () => {
    console.log("B beforeModel");
    return undefined;
  },
  afterModel: () => {
    console.log("B afterModel");
    return undefined;
  },
});

const agent = createAgent({ model, tools: [queryOrder], middleware: [A, B] });
await agent.invoke({ messages: [{ role: "user", content: "查订单 A1024" }] });
```

如果模型调了一次工具、回答了两轮，你应当看到：

```text
A beforeModel
B beforeModel
B afterModel
A afterModel
A beforeModel      ← 工具执行完回到模型前，又从最外层走一遍
B beforeModel
B afterModel
A afterModel
```

“前正后反、每轮循环都重新走一遍”，这就是节点式钩子的全部秘密。下一节咱们就进入 LangGraph，看看这些 `A.beforeModel` 节点在图上到底长什么样。

## 本节小结

- 中间件是 Agent 循环的标准插槽：`beforeAgent` / `beforeModel` / `afterModel` / `afterAgent` 是节点式钩子，返回对象更新状态；`wrapModelCall` / `wrapToolCall` 是包装式钩子，通过 `handler` 控制是否执行、执行几次、如何改请求。
- 顺序规则：`before*` 正序，`after*` 反序，`wrap*` 外层先包裹内层（第一个注册的在最外层）；钩子返回 Promise 就是异步执行，`wrapModelCall` 里记得 `await handler(request)`。
- `dynamicSystemPromptMiddleware` 是 `wrapModelCall` 的语法糖，只改系统提示；钩子里的 `canJumpTo: [...]` 声明可跳转目标，没声明就不能用 `jumpTo`。
- 权限拦截、参数改写、结果裁剪、重试缓存都应该放在 `wrapToolCall`；拦截时返回 `ToolMessage` 且 `status: "error"`，而不是抛异常；改请求用 `request.override({...})`。
- 想“改写”模型输出用 `wrapModelCall`；`afterModel` 只能追加消息和改状态，不能替换已生成的那条 `AIMessage`。
- 实用优先：调用次数用内置 `modelCallLimitMiddleware`，自己写中间件主要是为了理解原理和满足特殊业务。
