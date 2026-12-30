# 4.1 Agent 执行原理、任务规划与失败恢复：章介绍
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

咱们先做个小对比。

你在聊天框里敲一句：“帮我查一下订单 A1024，符合条件就直接退款。”

普通聊天机器人会怎么回？大概率是：“好的，请您提供订单号，我会帮您查询。”——你明明已经给了订单号。它要么煞有介事地编一段“已为您查询到订单”的假话，要么让你自己去 App 里操作。

它一个字都没错，但它**一件事都没做**。

因为聊天机器人本质上只干一件事：**根据上下文，吐出一段文本**。它没有手，没有脚，没有记忆条，也没有“干完再检查一下”的习惯。而“查订单并退款”是一串动作：先查，判断，再退款，最后汇报。中间每一步都要看上一步的结果，还要对外部世界产生真实影响。

这就是本章要讲的事：从“会说话”到“会干活”，中间到底缺了什么。

## 从单次问答到多步任务：差的不是一点半点

咱们把差距拆开看，其实就三条。

**第一，模型的输出是文本，不是动作。** 模型说“我已经帮你退款了”，这句话和“今天天气不错”没有任何区别，都是一串 Token。真正让退款发生的，是后台调用了退款接口。模型自己碰不到接口。

**第二，模型不知道外部世界的实时状态。** 订单 A1024 现在是什么状态、签收几天了、金额多少，这些信息不在模型参数里，也不在对话历史里。你不去查，它只能猜，一猜就幻觉。

**第三，模型没有“继续做下去”的机制。** 单次问答是“输入 → 输出 → 结束”。多步任务需要“观察结果 → 再决策 → 再行动”，是一个循环。循环需要有入口、有出口、有刹车。

所以，所谓 Agent（智能体），不是某个更聪明的大模型，而是**用一套工程代码把模型包起来，让它能循环地思考、行动、看结果**。

行业里对 Agent 的定义五花八门，但落到代码上，拆来拆去就是五件套：

| 组成 | 作用 | 没有它会怎样 |
| --- | --- | --- |
| 模型 | 负责理解任务、决定下一步 | 不知道要干什么 |
| 循环 | 让“决策—行动—观察”能持续多轮 | 只能答一轮，干不成多步任务 |
| 工具 | 让模型能操作外部世界 | 只能说，不能做 |
| 状态 | 记住已经做过什么、看到过什么 | 每一步都像失忆重来 |
| 终止条件 | 决定什么时候停 | 要么提前放弃，要么死循环烧钱 |

咱们画成图，大概长这样：

```text
                 ┌─────────────────┐
                 │    用户任务      │
                 └────────┬────────┘
                          ▼
              ┌───────────────────────┐
              │  组装上下文 messages   │◀──────────────┐
              └───────────┬───────────┘               │
                          ▼                           │
              ┌───────────────────────┐               │
              │      调用模型          │               │
              └───────────┬───────────┘               │
                          ▼                           │
                   ┌─────────────┐                    │
                   │ 有工具调用？ │                    │
                   └──┬───────┬──┘                    │
                    是│       │否                      │
                      ▼       ▼                       │
          ┌──────────────┐  ┌──────────────┐          │
          │ 执行工具      │  │ 输出最终答案  │          │
          │ 结果写回状态  │  │ 结束          │          │
          └──────┬───────┘  └──────────────┘          │
                 └─────────────────────────────────────┘
        每转一圈都要检查：步数够不够？预算还剩多少？有没有原地打转？
```

注意最下面那行小字。新手写 Agent，最容易只画上面那半张图，把“每转一圈要检查”忘得干干净净，结果线上跑出几百步、账单翻十倍。

## 先上手：一个能跑的最小 Agent

光看图没感觉，咱们直接写代码。这一节的目标不是写得漂亮，而是让你亲眼看到“模型 → 调工具 → 看结果 → 再调模型”这一圈是怎么转起来的。

准备环境：

```bash
node --version          # 需要 Node.js 22 及以上
npm init -y             # 初始化 package.json，记得加上 "type": "module"
npm install openai dotenv
npm install -D tsx typescript
export DEEPSEEK_API_KEY="你的 key"
```

Windows PowerShell 用 `$env:DEEPSEEK_API_KEY="你的 key"`。DeepSeek 的接口是 OpenAI 兼容的，官方文档在 https://api-docs.deepseek.com/zh-cn/ ，咱们统一用 `baseURL: "https://api.deepseek.com"`，模型用 `deepseek-chat`，后面各节都沿用这套配置。`"type": "module"` 让 Node 按 ESM 加载代码，`tsx` 负责直接运行 `.ts` 文件；代码里的 `import "dotenv/config"` 会自动读取项目根目录 `.env` 里的 Key，不想装 dotenv 也可以直接 `npx tsx --env-file=.env minimal-agent.ts`。

先把四个核心角色定下来，后面整章都会围着它们转：

- `ToolRegistry`：工具注册表，管工具的描述、参数 schema 和执行；
- `AgentState`：一次任务的全部状态，包括消息、步数、状态、trace；
- `runAgent()`：Agent 的主循环；
- `trace`：执行轨迹，记录每一步做了什么、拿到什么，方便排查。

咱们建一个 `minimal-agent.ts`：

```ts
// minimal-agent.ts —— 最小可运行的 Agent 骨架（2 个工具，最多 5 步）
import "dotenv/config";
import { pathToFileURL } from "node:url";
import OpenAI from "openai";

// 延迟创建客户端：只有真正请求模型时才要求 DEEPSEEK_API_KEY 存在
let client: OpenAI | undefined;

function getClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey: process.env.DEEPSEEK_API_KEY,
      baseURL: "https://api.deepseek.com",
    });
  }
  return client;
}

const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";

// ---- 工具与注册表 ----
export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  func: (args: Record<string, any>) => string;
}

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`工具重复注册: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
  }

  // 转成 OpenAI 兼容的 tools 格式，交给模型看
  schemas(): OpenAI.Chat.ChatCompletionTool[] {
    return [...this.tools.values()].map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  run(name: string, argumentsText: string): string {
    const tool = this.tools.get(name);
    if (!tool) {
      return `ERROR: 未知工具 ${name}`;
    }
    let args: Record<string, any>;
    try {
      args = JSON.parse(argumentsText || "{}");
    } catch {
      return "ERROR: 参数不是合法 JSON";
    }
    try {
      return tool.func(args);
    } catch (exc) {
      // 工具出错也要变成一条“观察结果”还给模型，而不是让进程崩掉
      const err = exc as Error;
      return `ERROR: ${err?.name ?? "Error"}: ${err?.message ?? String(exc)}`;
    }
  }
}

// 只保留函数型工具调用（本章接的都是 function 工具）
export function functionToolCalls(
  msg: OpenAI.Chat.ChatCompletionMessage,
): OpenAI.Chat.ChatCompletionMessageFunctionToolCall[] {
  return (msg.tool_calls ?? []).filter(
    (c): c is OpenAI.Chat.ChatCompletionMessageFunctionToolCall => c.type === "function",
  );
}

// ---- 状态 ----
export interface AgentState {
  messages: OpenAI.Chat.ChatCompletionMessageParam[];
  step: number;
  status: "IDLE" | "RUNNING" | "DONE" | "FAILED"; // IDLE / RUNNING / DONE / FAILED
  trace: Array<Record<string, any>>;
  answer: string | null;
}

// ---- 两个业务工具：查订单、退款 ----
export const ORDERS: Record<string, Record<string, any>> = {
  A1024: { order_id: "A1024", amount: 3000, status: "已签收", days: 3, category: "数码" },
  A1025: { order_id: "A1025", amount: 199, status: "已签收", days: 2, category: "生鲜" },
};

export function getOrder(args: Record<string, any>): string {
  const order = ORDERS[String(args["order_id"] ?? "")];
  if (!order) {
    return "ERROR: 订单不存在";
  }
  return JSON.stringify(order);
}

export function applyRefund(args: Record<string, any>): string {
  const order = ORDERS[String(args["order_id"] ?? "")];
  if (!order) {
    return "ERROR: 订单不存在";
  }
  return JSON.stringify({
    ok: true,
    refund_id: `R-${order["order_id"]}`,
    amount: args["amount"],
  });
}

export function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    name: "get_order",
    description: "根据订单号查询订单详情，返回金额、状态、签收天数、商品类别。",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string", description: "订单号，例如 A1024" } },
      required: ["order_id"],
    },
    func: getOrder,
  });
  registry.register({
    name: "apply_refund",
    description: "对指定订单发起退款，金额必须等于订单金额。",
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "订单号" },
        amount: { type: "number", description: "退款金额，元" },
      },
      required: ["order_id", "amount"],
    },
    func: applyRefund,
  });
  return registry;
}

const SYSTEM_PROMPT = `你是一个订单售后助手。
规则：
1. 先查订单，再决定能不能退；
2. 退款金额必须等于订单金额；
3. 信息足够后，用一句话直接答复用户，不要再调用工具。`;

export async function runAgent(task: string, registry: ToolRegistry, maxSteps = 5): Promise<AgentState> {
  const state: AgentState = {
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: task },
    ],
    step: 0,
    status: "RUNNING",
    trace: [],
    answer: null,
  };

  while (state.step < maxSteps) {
    state.step += 1;

    // 1. 把当前状态发给模型，让它决定说什么、调什么工具
    const resp = await getClient().chat.completions.create({
      model: MODEL,
      messages: state.messages,
      tools: registry.schemas(),
      temperature: 0,
    });
    const msg = resp.choices[0].message;
    const toolCalls = functionToolCalls(msg);

    const assistantMsg: OpenAI.Chat.ChatCompletionAssistantMessageParam = {
      role: "assistant",
      content: msg.content ?? "",
    };
    if (toolCalls.length > 0) {
      assistantMsg.tool_calls = toolCalls.map((c) => ({
        id: c.id,
        type: "function" as const,
        function: { name: c.function.name, arguments: c.function.arguments },
      }));
    }
    state.messages.push(assistantMsg);

    // 2. 没有工具调用，说明模型认为可以收工了
    if (toolCalls.length === 0) {
      state.status = "DONE";
      state.answer = msg.content ?? "";
      state.trace.push({ step: state.step, type: "final", content: state.answer });
      console.log(`[step ${state.step}] FINAL: ${state.answer}`);
      return state;
    }

    // 3. 有工具调用，就逐个执行，并把结果作为 observation 写回消息
    for (const call of toolCalls) {
      const argsText = call.function.arguments || "{}";
      const result = registry.run(call.function.name, argsText);
      console.log(`[step ${state.step}] ACTION : ${call.function.name}(${argsText})`);
      console.log(`[step ${state.step}] OBSERVE: ${result.slice(0, 160)}`);
      state.trace.push({
        step: state.step,
        type: "tool",
        name: call.function.name,
        args: argsText,
        result,
      });
      state.messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: result,
      });
    }
  }

  // 4. 步数用完还没结束，只能失败收场
  state.status = "FAILED";
  state.answer = "抱歉，任务在限定步数内没有完成。";
  return state;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const reg = buildRegistry();
  const state = await runAgent("帮我查一下订单 A1024，如果符合条件就直接退款。", reg, 5);
  console.log(`状态: ${state.status} | 步数: ${state.step} | trace 条数: ${state.trace.length}`);
}
```

这里有几个 TypeScript 的工程习惯先交代清楚：

- 文件名统一用 kebab-case（`minimal-agent.ts`、`react-agent.ts`、`plan-execute.ts`……），导出的函数与变量统一用 camelCase（`runAgent`、`buildRegistry`、`applyRefund`）；
- `Tool`、`ToolRegistry`、`AgentState`、`buildRegistry`、`runAgent`、`getOrder`、`applyRefund` 都用 `export` 导出，4.3 和 4.4 会直接从 `./minimal-agent` 导入它们；
- 相对导入统一省略扩展名（例如 `import { ToolRegistry } from "./minimal-agent"`），`tsx` 会自动解析到对应的 `.ts` 文件；
- 末尾用 `import.meta.url === pathToFileURL(process.argv[1]).href` 判断当前文件是不是被直接运行，所以被别的文件 `import` 时不会触发示例里的 `runAgent` 调用。

运行：

```bash
npx tsx minimal-agent.ts
```

正常情况下你会看到类似输出（订单号、退款单号随数据而定）：

```text
[step 1] ACTION : get_order({"order_id": "A1024"})
[step 1] OBSERVE: {"order_id":"A1024","amount":3000,"status":"已签收","days":3,"category":"数码"}
[step 2] ACTION : apply_refund({"order_id": "A1024", "amount": 3000})
[step 2] OBSERVE: {"ok":true,"refund_id":"R-A1024","amount":3000}
[step 3] FINAL: 订单 A1024 已完成退款，退款金额 3000 元，退款单号 R-A1024，预计 1-3 个工作日到账。
状态: DONE | 步数: 3 | trace 条数: 3
```

看明白了吗？第 1 步模型自己决定调 `get_order`，拿到 `amount=3000`；第 2 步它把观察结果里的金额填进 `apply_refund`；第 3 步发现手里的事实已经够了，就不再调工具，直接说话。

这中间没有任何魔法，全是 `while` 循环和 `state.messages.push` 堆出来的。

PS：你可能注意到输出里 `OBSERVE` 那行有时不一样，比如模型第一轮就把两个工具一起调了（并行工具调用），或者它先问你要订单号。都很正常，模型有随机性，`temperature: 0` 也只是尽量稳定。咱们关注的是“循环跑通了”这件事。

## 这个骨架还差什么

跑是跑通了，但你要是敢把它放到真实业务里，我劝你先别。这个一百多行的骨架有四个明显的洞，正好对应本章后面几节：

**第一，没有规划。** 模型走一步看一步，遇到 4 步以上的任务就容易忘掉最初的目标。比如“查完订单还要核对优惠券，再退差价”，它很可能退完原价就当结束了。4.3 会讲 Plan-and-Execute，先列计划再执行。

**第二，没有预算。** 这里唯一刹车是 `maxSteps=5`。要是模型卡在某个工具上反复查询，或者单次要处理超长文本，步数没超、Token 费用早就飞了。4.4 会把步数、Token、金额、时间四类预算和循环检测一起织进 Runtime。

**第三，没有校验。** 模型说“已退款”就一定是真的吗？`apply_refund` 返回 `ERROR` 呢？模型有没有可能编一个金额去退？工具返回空结果怎么办？4.5 专门讲结果校验和失败恢复。

**第四，没有恢复。** 工具超时、返回 500、参数 JSON 坏掉，现在的做法只是把错误文本塞回消息里，指望模型自己想办法。靠谱的系统要预设重试、换工具、降级、转人工这些策略，还得防重复退款这种副作用。

此外还有些工程层面的东西：危险操作前要人工确认、执行过程要落盘成日志、上线前要做小规模评估——这些会在 4.6 到 4.8 的 MiniCode 项目里一次补齐。

## 本章路线图

咱们把这一章的节奏先摆出来，你心里有个数：

```text
4.1 章介绍 + 最小 Agent 骨架          ← 你现在在这里
4.2 ReAct：Reason → Act → Observe 循环
4.3 Plan-and-Execute：先计划再执行
4.4 Agent Runtime：状态机、预算、终止条件
4.5 结果校验与失败恢复：空结果、冲突、重试、幂等
4.6 MiniCode 实战（上）：项目演示、需求、只读版
4.7 MiniCode 实战（中）：ReAct + todo 计划 + 执行控制
4.8 MiniCode 实战（下）：失败恢复、人工确认、trace 落盘
4.9 简历与面试：项目怎么写、12 个高频问题
4.10 练习题：10 道带答案和评分要点
```

每一节都是**先给场景和痛点，再讲原理，再上代码，再说坑**。代码全部手写，不引 LangChain、LangGraph，框架是下一章的事。你先把这些轮子亲手造一遍，后面再看框架源码，会发现“哦，原来它就包了这么一层”。

## 常见坑

**坑一：把 `while (true)` 直接当主循环。** 没有步数上限、没有终止判断，模型一抽风就是无限循环。至少要有 `maxSteps`，哪怕先写成 5。

**坑二：忘记把 assistant 的 `tool_calls` 消息写回历史。** 只追加 `{ role: "tool" }` 不追加 `{ role: "assistant", tool_calls }`，接口会直接报错，因为模型看不到自己发起过调用。这个顺序是：先 assistant(tool_calls)，再一条或多条 tool。

**坑三：工具异常直接抛出去。** 工具报错是常态，不是异常。把错误变成一条带 `ERROR:` 前缀的观察结果还给模型，它才有机会换个参数再试。

**坑四：系统提示里不写“什么时候停”。** 只说“你是订单助手”，不说“信息够了就直接回答”，模型很容易在最后一轮还多调一次工具，白白浪费一步。

**坑五：把模型的每句话都当真。** 这一步先记住就行：在 4.5 之前，咱们会默认模型说的都对，那是为了教学；真实系统里，模型输出的结论必须经过校验。

## 本节小结

1. 聊天机器人只会输出文本；Agent 是“模型 + 循环 + 工具 + 状态 + 终止条件”组成的一套程序，能多步推进并操作外部世界。
2. 手写 Agent 的核心就是四样东西：`ToolRegistry` 管工具、`AgentState` 管状态与 trace、`runAgent()` 跑循环、模型返回的 `tool_calls` 驱动下一步。
3. 一轮循环的顺序是：组装 messages → 调模型 → 有工具调用就执行并写回 tool 消息 → 没有工具调用就视为最终答案。
4. 最小骨架还缺四块：规划、预算、校验、失败恢复，它们分别在 4.3、4.4、4.5 展开。
5. 先把步数上限这种最土的安全阀装上，再谈优雅；没有终止条件的 Agent 迟早会给你惊喜。
