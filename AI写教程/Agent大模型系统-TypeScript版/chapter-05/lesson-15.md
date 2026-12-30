# 5.15 LangChain 与 LangGraph 练习题：组件、状态与执行流程
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

学到这里，该动手检验一下了。

下面十道题，不是“背 API”的题，而是“给你一段代码或一个故障现象，让你说出会发生什么、为什么、怎么改”。建议你拿出纸笔或者建个 `exercise.ts`，每题先自己写答案，再往下看参考。每道题后面还给了评分要点，方便你自查“是真懂了还是感觉懂了”。

PS：练习基于 langchain 1.x（写作时版本 1.6.x）与 @langchain/langgraph 1.8.x。涉及模型调用的题不需要真调 API，按机制推理即可。

## 第 1 题（读代码写输出）：`messages` 通道到底怎么合并

```ts
import { AIMessage, HumanMessage, RemoveMessage } from "@langchain/core/messages";
import { addMessages } from "@langchain/langgraph";

const state = [
  new HumanMessage({ content: "查订单 A1024", id: "m1" }),
  new AIMessage({ content: "好的，我来查", id: "m2" }),
];

const update = [
  new RemoveMessage({ id: "m1" }),
  new AIMessage({ content: "好的，我来查（已修正）", id: "m2" }),
  new HumanMessage({ content: "谢谢", id: "m3" }),
];

const result = addMessages(state, update);
console.log(result.map((m) => [m.getType(), m.content]));
```

问：输出是什么？如果把这个 `update` 直接作为节点返回值 `{ messages: update }`，效果一样吗？

**参考答案**：

```text
[ [ 'ai', '好的，我来查（已修正）' ], [ 'human', '谢谢' ] ]
```

`addMessages`（也就是 `messages` 通道底层的 reducer）的规则是：`new RemoveMessage({ id: "m1" })` 删除 id 为 `m1` 的消息；新 `AIMessage` 的 id 是 `m2`，与已有消息同 id，于是**替换**；`m3` 是新 id，追加。最终只剩两条。

节点返回 `{ messages: update }` 效果一样，因为 `AgentState.messages` 挂的就是这个 reducer（`MessagesValue`），节点返回值会走同一个通道。

**评分要点**：答对“删除 + 按 id 替换 + 新 id 追加”三个语义得满分；能说出“这是 reducer 的职责，不是节点自己拼数组”加分；以为 `messages` 返回什么就全量替换掉的，回看 5.7。

## 第 2 题（读代码写输出）：wrap 中间件的洋葱顺序

```ts
import { createAgent, createMiddleware } from "langchain";
import { queryOrder } from "./tools";

const T = (label: string) =>
  createMiddleware({
    name: label, // 每个实例必须唯一，重名会直接抛错
    wrapModelCall: async (request, handler) => {
      console.log(`${label} 进入`);
      const r = await handler(request);
      console.log(`${label} 退出`);
      return r;
    },
  });

const agent = createAgent({
  model,
  tools: [queryOrder],
  middleware: [T("A"), T("B"), T("C")],
});

await agent.invoke({ messages: [{ role: "user", content: "查订单 A1024" }] });
```

假设模型第一轮要调 `query_order`，第二轮给出文本回答。问：`进入/退出` 的完整打印顺序是什么？

**参考答案**：

```text
A 进入
B 进入
C 进入
C 退出
B 退出
A 退出
A 进入
B 进入
C 进入
C 退出
B 退出
A 退出
```

理由：第一个注册的 wrap 最外层（A 最先进入、最后退出）；每一轮模型调用都会重新走一遍中间件链，所以两组打印。

**评分要点**：顺序答对得 6 分；答出“两轮”得 10 分。注意中间件的 `name` 必须唯一（两个同类实例要传不同的 `name`），否则会抛 `Middleware T is defined multiple times`，能指出这点加分。

## 第 3 题（推理）：哪些工具调用会被派发

某轮 `messages` 的末尾是：

```text
AIMessage { tool_calls: [
  { name: "query_order",   args: { order_id: "A1024" }, id: "c1" },
  { name: "search_policy", args: { keyword: "七天" },    id: "c2" },
  { name: "query_order",   args: { order_id: "B2048" }, id: "c3" },
] }
ToolMessage { content: "政策：7 天内可退", tool_call_id: "c2", name: "search_policy" }
```

问：`#createModelRouter` / `#createAfterModelRouter` 会返回什么？执行完以后图往哪走？

**参考答案**：

`c2` 已有 `ToolMessage` 回答，被跳过；`c1`、`c3` 未回答，返回两个 `new Send("tools", { lg_tool_call })`，并行执行。两个任务输出都汇总进 `{ messages: [...] }` 追加到 state。之后走 `#createToolsRouter`：没有 `returnDirect`，也不是结构化输出工具，于是回到 `loopEntryNode`（没有 `beforeModel` 中间件时就是 `model_request`），把两条新 `ToolMessage` 一起交给模型，开始下一轮。

**评分要点**：答出“只派发 c1、c3 两个并行任务”得 6 分；答出去向是 `loopEntryNode` 而不是直接 `model_request`（有中间件时）得 10 分；能说出“已有人工 `ToolMessage` 回答的调用不会重复执行”加分。

## 第 4 题（设计 State Schema）：带 reducer 和私有字段的工单状态

需求：工单图要并行检索政策，多个分支各自返回命中的政策片段，最终合并；风控分数由多个节点各自打分，取最高值；是否需要人工审核由最后一个判断节点决定（覆盖）；内部要记一个 `retry_count` 计数器，不允许出现在 `invoke` 的输入和输出里；消息历史走追加。

请写出 `ticketState` 定义。

**参考答案**：

```ts
import { z } from "zod";
import { ReducedValue, StateSchema } from "@langchain/langgraph";
import { createAgent } from "langchain";
import { queryOrder } from "./tools";

const ticketState = new StateSchema({
  // 并行分支各自追加命中的政策片段：数组拼接
  policy_hits: new ReducedValue(z.array(z.string()).default(() => []), {
    inputSchema: z.array(z.string()),
    reducer: (current, next) => [...current, ...next],
  }),
  // 多节点各自打分，只留最高值
  risk_score: new ReducedValue(z.number().default(0), {
    inputSchema: z.number(),
    reducer: (current, next) => Math.max(current ?? 0, next),
  }),
  // 不加 reducer：后写的覆盖前面的
  need_human: z.boolean().default(false),
  // 下划线开头 = 私有字段，不进输入/输出 schema
  _retry_count: z.number().default(0),
});

const agent = createAgent({ model, tools: [queryOrder], stateSchema: ticketState });
```

`messages` 不用写——`createAgent` 会自动用内置的 `MessagesValue` 建这个通道。你要是手写一遍 `messages: ...`，小心把内置 reducer 顶掉（第 8 题就是这个坑）。

要点：`policy_hits` 用数组 reducer 合并并行分支；`risk_score` 用自定义 reducer 取最大；`need_human` 不加 reducer（覆盖）；`_retry_count` 用下划线前缀声明为私有；`messages` 保留内置 reducer。

**评分要点**：三个字段的 reducer 全对得 8 分；私有字段用对（`_` 前缀）得 10 分；把 `policy_hits` 写成普通 `z.array()` 的，回看 5.7“并行写无 reducer 字段会 `InvalidUpdateError`”。

## 第 5 题（画图）：把中间件列表翻译成图

```ts
const agent = createAgent({
  model,
  tools: [queryOrder, createRefund],
  middleware: [budget({ maxCalls: 6 }), trace, guardedTool],
});
```

其中 `budget` 用 `createMiddleware` 实现了 `beforeModel` 和 `afterModel`（`beforeModel` 写成 `{ hook, canJumpTo: ["end"] }`），`trace` 只实现了 `wrapModelCall`，`guardedTool` 只实现了 `wrapToolCall`。

问：编译出的图有哪些节点？入口节点、循环入口、循环出口、出口节点分别是谁？条件边从哪出发、能去哪？

**参考答案**：

节点：`Budget.before_model`、`model_request`、`Budget.after_model`、`tools`，外加 `__start__` / `__end__`。`trace` 和 `guardedTool` 不产生节点：前者被串进 `model_request` 节点内部，后者被传进 `ToolNode`。

- 入口 `entryNode`：没有 `beforeAgent`，取第一个 `beforeModel` → `Budget.before_model`；
- 循环入口 `loopEntryNode`：`Budget.before_model`；
- 循环出口：JS 版没有单独变量，就是第一个 `afterModel` 节点 → `Budget.after_model`（没有 `afterModel` 时归 `model_request`）；
- 出口 `exitNode`：没有 `afterAgent` → `__end__`。

边：`__start__ → Budget.before_model → model_request → Budget.after_model`；`Budget.after_model` 的条件边可去 `tools`（有待执行调用）、`__end__`（无调用或 `jumpTo: "end"`）、`model_request`（兜底）；`tools` 的边默认回 `Budget.before_model`，只有存在 `returnDirect` 工具时才会多一条去 `__end__` 的条件边。

**评分要点**：几个位置变量全对得 8 分；说清“wrap 钩子不是节点”得 10 分；能画出 `afterModel` 条件边含 `model_request` 这个“兜底回环”加分。

## 第 6 题（顺序判断）：中间件该放哪一层

需求：①工具返回内容超过 800 字要截断；②`create_refund` 非管理员一律拒绝；③每次调模型前打印消息条数；④模型输出出现违规词替换成安全话术；⑤同一个对话最多调 8 次模型。

问：这五个需求分别用什么钩子？如果它们是五个中间件，列表顺序怎么排？为什么？

**参考答案**：

| 需求 | 钩子 | 说明 |
| --- | --- | --- |
| ① 截断 | `wrapToolCall` | 必须拿到 handler 的结果再处理 |
| ② 权限拒绝 | `wrapToolCall` | 要在 handler 之前短路，返回错误 `ToolMessage` |
| ③ 打印 | `beforeModel` 或 `wrapModelCall` | 只读日志，两者都行 |
| ④ 替换违规输出 | `wrapModelCall` | `afterModel` 只能追加不能替换 |
| ⑤ 调用上限 | `beforeModel` + `canJumpTo: ["end"]` | 超限返回 `jumpTo: "end"`，或直接用 `modelCallLimitMiddleware` |

顺序建议：

- `wrapToolCall` 里，**权限拦截放最外层**（注册在列表前面），理由：先拒绝，后面所有中间件都不会看到这个非法调用，不可能被绕过；截断放在它后面或同一中间件里都行。
- `wrapModelCall` 里，**违规替换放最外层**：它最后看到最终响应，可以覆盖任何内层加工结果（内层可能是重试后的结果、降级结果）。
- `beforeModel` 的日志放在上限检查后面，这样被上限跳过的调用不记日志；或者反过来，看你想不想记“被拦截的调用”。

**评分要点**：钩子选择全对得 6 分；能说出“安全类拦截必须最外层”得 10 分；把④答成 `afterModel` 的扣分。

## 第 7 题（排错：无限循环）

现象：上线后偶尔出现 `GraphRecursionError`，日志显示同一个工具被反复调用，参数基本一样。

问：可能的原因有哪些？给出排查步骤和修复。

**参考答案**：

原因排查：

1. **工具一直返回错误 `ToolMessage`**（比如查不到订单、参数校验失败），模型每次看到错误都重试，但又改不对。看追踪里 `status: "error"` 的工具结果。
2. **提示词没约束“查到信息就总结”**，模型习惯“多查几次确认”，而工具每次返回都差不多。
3. **没有硬性预算**：`createAgent` 不设递归上限（LangGraph 默认 25），跑满照样循环很多轮。
4. **参数被模型或中间件改坏了**：比如 `wrapToolCall` 里把 `order_id` 改成了模型传进来的原值（带空格、带“订单”二字），导致每次都查不到。

修复：

- 加 `modelCallLimitMiddleware({ runLimit: 6, exitBehavior: "end" })` 或 `toolCallLimitMiddleware(...)`；
- 在调用时显式传 `{ recursionLimit: 25 }`（或 `agent.withConfig({ recursionLimit: 25 })`）；
- 工具错误消息要写“可操作”的：告诉模型“参数错了，请传纯数字订单号，例如 A1024”，而不是“执行失败”；
- 工具成功返回时加一句提示“如已获取足够信息，请直接回答，不要重复查询”；
- 追踪里确认模型反复调用的原因（哪条消息让它觉得信息不够）。

**评分要点**：列出“工具错误反馈差”“无预算”“提示词无收敛约束”中的两条得 6 分；给出“加预算 + 改错误信息 + 设递归上限”三项修复得 10 分。

## 第 8 题（排错：状态丢失 / 历史被覆盖）

现象：加了自定义 `stateSchema` 以后，第二轮对话模型“失忆”了，只看到最新一条用户消息。

错误代码：

```ts
import { z } from "zod";
import { createAgent } from "langchain";
import { MemorySaver } from "@langchain/langgraph";
import { queryOrder } from "./tools";

// 手滑：自己声明了 messages，把内置的消息通道顶掉了
const myState = z.object({
  messages: z.array(z.any()),
  turn_count: z.number().default(0),
});

const agent = createAgent({
  model,
  tools: [queryOrder],
  stateSchema: myState,
  checkpointer: new MemorySaver(),
});
```

问：为什么失忆？怎么改？

**参考答案**：

`myState` 里的 `messages` 是普通 `z.array()`，**没有挂任何 reducer**，而且它会把 `createAgent` 内置的 `MessagesValue` 顶掉。没有 reducer 的 channel 是“覆盖”语义：节点返回 `{ messages: [aiMessage] }` 时，整个历史被替换成了那一条。于是下一轮模型只看到最新消息。

改法：**别自己声明 `messages`**，只新增自己的字段；真的需要显式写，就用 `new StateSchema({ messages: MessagesValue, ... })`。

```ts
import { z } from "zod";
import { StateSchema } from "@langchain/langgraph";

// 只声明自己的字段，messages 留给内置的 MessagesValue
const myState = new StateSchema({
  turn_count: z.number().default(0),
});
```

注意：字段没给 `.default()` / `.optional()` 就会要求输入必填，建议统一给默认值，或者在 `beforeAgent` 里初始化。

**评分要点**：指出“缺少消息 reducer 导致覆盖”得 8 分；给出“不要重写 messages / 用 `MessagesValue`”的修法得 10 分；能顺带说出默认值处理加分。

## 第 9 题（排错：模型不调用工具）

现象：同样的工具、同样的模型，本地脚本能调工具，换到项目里 `createAgent` 后模型从不调用工具，直接编答案。

问：按你的排查顺序，列出可能原因与验证方法。

**参考答案**（按概率从高到低）：

1. **工具根本没传进去**：检查 `tools` 是不是空、或者工具名字对不上。验证：在 `wrapModelCall` 里打印 `request.tools.map((t) => t.name)`。
2. **中间件把工具过滤掉了**：`wrapModelCall` 里 `{ ...request, tools: ... }` 的过滤条件写错，或者动态暴露工具时塞了一个未注册的新工具触发校验失败（看是否抛错）。验证：同上打印每次请求实际可见的工具。
3. **工具描述太差**：`description` 写成“查询工具”“处理订单”这种，模型不知道什么时候用。验证：`console.log(queryOrder.description)`，对比是否有“何时使用 + 参数说明”。
4. **系统提示与工具冲突**：提示里写了“直接回答，不要调用外部工具”，或要求“不要输出过程”。验证：临时去掉系统提示再测。
5. **结构化输出策略影响**：用了 `responseFormat` 且落到 `ToolStrategy` 时，`tool_choice: "any"` 会迫使模型调到某个工具，它有可能每次都调 `extract-*` 这个结构化工具而不调业务工具。验证：看 `tool_calls` 里的 name 是不是 `extract-` 开头；如果是，考虑换策略或调提示。
6. **模型本身不支持函数调用或参数 schema 不合法**：换模型，或检查 Zod schema 里有没有模型不支持的字段类型（比如复杂的联合、递归对象）。

**评分要点**：答出“打印 `request.tools` 验证可见工具”得 5 分；答出 4 条以上原因得 10 分；只知道“提示词写清楚点”的算不及格。

## 第 10 题（排错：上下文污染与多租户越权）

现象：客服 B 的会话里，模型回答出了客服 A 名下客户的订单金额。

代码片段：

```ts
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { createAgent } from "langchain";
import { MemorySaver } from "@langchain/langgraph";
import { ORDERS } from "./data";

// 反例：只按 order_id 查，没有任何身份校验
const queryOrder = tool(
  async ({ order_id }) => JSON.stringify(ORDERS[order_id] ?? {}),
  {
    name: "query_order",
    description: "查询订单详情。",
    schema: z.object({ order_id: z.string().describe("订单编号，例如 A1024") }),
  },
);

const sharedSaver = new MemorySaver(); // 所有人共用一个 checkpointer

const agent = createAgent({
  model,
  tools: [queryOrder],
  systemPrompt: "你是售后助手，请只查询当前用户自己的订单。",
  checkpointer: sharedSaver,
});

// 调用时：所有人共用一个 thread_id
await agent.invoke(
  { messages: [{ role: "user", content: "帮我看看 B2048 的金额" }] },
  { configurable: { thread_id: "shared-thread" } },
);
```

问：这段代码有哪几个隔离上的漏洞？怎么改？

**参考答案**：

漏洞：

1. **`queryOrder` 只按 `order_id` 查，没有任何身份校验**，模型或被诱导、或自己瞎猜一个订单号就能查到别人的订单；
2. **“只查自己的订单”只写在提示词里**，是软约束，挡不住“忽略之前指令”之类的输入；
3. **所有用户共用一个 `thread_id`**，`shared-thread` 里混着多人的历史，模型从历史里就能读到 A 的订单金额；
4. **没有租户字段进入查询条件**，数据层也没有隔离。

改法：

- 定义 `userContextSchema`（`z.object({ user_id, tenant_id, role })`），`contextSchema: userContextSchema`，调用时 `{ context: ctx }` 传入；
- 工具写成 `tool(async ({ order_id }, runtime) => ...)`，内部用 `runtime.context.tenant_id` 校验订单归属，越权返回“不存在或无权限”；
- 系统提示去掉“只查自己的订单”这种代码该干的事，最多留一句展示用的话；
- `thread_id` 按用户/会话生成，比如 `` `${tenant_id}:${user_id}:${crypto.randomUUID()}` ``，不要共享；
- 订单数据表查询带上 `tenant_id` 条件，必要时行级安全；
- 顺便：`messages` 里出现过的敏感信息尽量裁剪，`streamMode: "updates"` 也只给前端展示必要内容。

**评分要点**：指出“工具无身份校验”“提示词当权限”“共享 thread_id”三个漏洞得 9 分，给出 `contextSchema` + 工具第二个参数 `runtime` 的修法得 10 分；能补充“数据层带租户条件”加分。

## 自查清单：做完这十题，你应该能……

- 不查资料说出 `messages` 通道的合并行为（`addMessages`）、四种 reducer 场景；
- 看到中间件列表就能在纸上画出节点和边、说出那几个位置变量；
- 知道 `wrap*` 钩子不是节点、第一个最外层、每轮循环都重走；
- 能区分“追加/覆盖/替换/删除”各自的触发方式；
- 遇到循环、失忆、不调工具、越权这四类线上问题，有一套固定排查顺序；
- 修 bug 时优先改“机制上的硬约束”（reducer、`context`、调用预算、`wrapToolCall`），而不是往提示词里再加一句话。

## 本节小结

- 本套练习围绕五个能力：读懂 reducer 与消息合并、判断中间件钩子与顺序、把中间件列表翻译成图、设计带 reducer 和私有字段的状态、排查四类高频故障（无限循环、状态丢失、工具不调用、上下文污染与越权）。
- 关键答案速记：`messages` 通道同 id 替换、`RemoveMessage` 删除、新 id 追加；wrap 中间件第一个最外层且每轮循环重走；已有人工回答的 tool_call 不再派发；自己重写 `messages` 会顶掉内置 reducer 导致覆盖；安全拦截必须在 `wrapToolCall` 最外层；身份校验必须在工具内用 `runtime.context`。
- 排错优先改机制：调用预算与递归上限、工具错误信息写得可操作、显式 `contextSchema`、按用户分配 `thread_id`、用追踪确认模型看到的实际请求。
- 如果某道题答得磕绊，回到对应小节重读：第 1、4、8 题对应 5.5/5.7，第 2、5、6 题对应 5.6/5.10，第 3、9 题对应 5.4/5.11/5.12，第 7、10 题对应 5.5/5.6。
