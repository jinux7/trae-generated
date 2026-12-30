# 4.4 Agent Runtime：运行状态、执行预算与终止条件
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

先讲个挺吓人的真事。

以前写过一版比较糙的 Agent，提示词没写清楚，`while` 循环只写了一句 `while (true)`，想着“模型总会停的”。测试时跑得好好的，上线第二天账单来了——有个用户的问题触发了模型的死循环，它把同一个查询工具调了三百多次，每次输入上下文都在涨，Token 费用直接干到平时一天的十倍。更骚的是，接口没报错，日志里一片岁月静好。

从那天起我就认准一个理：**没有预算的 Agent 就是一台烧钱机器，还是一个接了全自动加油枪的烧钱机器。**

这一节咱们把 Agent 的“操作系统”搭起来，也就是 Runtime。它不管模型说什么，只负责四件事：**看状态、算预算、防打转、到点就停**。

## Runtime 到底要管什么

如果你把 Agent 看成一个一直在转的循环，那 Runtime 就是它的调度器。调度器不参与思考，它只做四类决策：

1. **现在能不能进下一步？**（状态是否合法、预算还够不够、有没有超时）
2. **这一步该不该放行？**（有没有重复、需不需要人工确认）
3. **什么时候必须停？**（正常结束、预算用尽、检测到死循环、被取消）
4. **停下来之后状态存哪、能不能接着跑？**（checkpoint、恢复）

### 一、状态机：别让 Agent 只有“跑着”和“没跑”

最小骨架里状态只有 `IDLE / RUNNING / DONE / FAILED`。真实一点还要加两个：`WAITING_APPROVAL`（等人工确认）和 `CANCELLED`（用户取消或系统主动中断）。状态转换画出来是这样：

```text
                   收到任务
      ┌────────┐ ───────────────▶ ┌──────────┐
      │  IDLE  │                  │ RUNNING  │◀─────────────┐
      └────────┘                  └──┬───┬───┘              │
                                   │   │   │ 人工批准/恢复     │
                       给出最终答案 │   │   │                │
                                   ▼   │   ▼                │
                             ┌──────┐  │ ┌──────────────────┴─┐
                             │ DONE │  │ │ WAITING_APPROVAL   │
                             └──────┘  │ └────────┬───────────┘
                          预算耗尽/     │          │ 拒绝/取消
                          死循环/超时   ▼          ▼
                             ┌────────┐     ┌───────────┐
                             │ FAILED │     │ CANCELLED │
                             └────────┘     └───────────┘
```

状态机的好处很实在：**每一步都先检查“当前状态允不允许干下一步”**。比如 `WAITING_APPROVAL` 状态下绝不能再发模型请求把操作继续做下去；`DONE` 之后不能因为超时回调又进去跑一轮。bug 往往就藏在这种状态乱跳里。

### 二、预算：四本账一起记

预算不能只有“步数”这一本账，至少要看四个维度：

| 预算 | 单位 | 典型设置 | 超了怎么办 |
| --- | --- | --- | --- |
| 步数 | 轮次 | 6~10 | 停止，如实告知用户没做完 |
| Token | 输入+输出 Token 总数 | 3 万~10 万 | 停止，或者先压缩上下文再继续 |
| 费用 | 元 / 美元 | 按任务定价 | 停止，绝不能只靠步数兜底 |
| 时间 | 秒（deadline） | 30~120 秒 | 停止，排队类任务给用户“处理中”回执 |

为什么步数够了还会超费用？因为步数和 Token 不是线性关系。第一步输入 1000 Token，第二步是 3000，第三步是 5000……每次请求都会把前面的工具结果重新发一遍，累计输入是平方级增长的。咱们算一笔简单的账：

- 假设每步平均输入 4000 Token，输出 300 Token；
- 10 步的累计输入约 4 万 Token，输出 3000 Token；
- 按一个假设价：输入 2 元/百万 Token、输出 8 元/百万 Token；
- 单个任务约 0.04 × 2 + 0.003 × 8 ≈ 0.10 元；
- 一天 5 万次任务 ≈ 5000 元；如果某个任务打转 100 步，成本就是 10 倍起步。

价格数字你按 DeepSeek 官方定价填就行（https://api-docs.deepseek.com/zh-cn/ ），重点是**把计费做成代码里的硬约束**，而不是靠事后看账单。

### 三、循环检测：认脸，别等模型自己醒悟

上一节说的“原地打转”“重复调用”，靠模型自觉是没用的。最土也最有效的办法：给每一次工具调用算个**签名**，记在一个滑动窗口里。

```text
签名 = 工具名 + 规范化后的参数 JSON（key 排序、去空格）
```

比如 `get_order({"order_id":"A1024"})` 连调三次，签名一模一样，出现第 3 次时直接判定为循环。有的模型会换着词查同一个东西（`"退款手续费"` → `"退款手续费规定"`），这种需要更宽泛的规则，比如同一工具名 + 相似度高的参数、或者窗口内总调用次数超过阈值。最基础的，先抓精确重复，能挡掉八成事故。

检测到之后怎么办？不是非要立刻失败不可，可以分级处理：

- 第一次：往上下文里追加一条系统提醒：“你刚刚已经调用过完全相同的工具且结果相同，请不要重复调用”；
- 第二次：强制终止，状态 `FAILED`，终止原因 `LOOP_DETECTED`，把 trace 交给人工看。

### 四、超时、取消与恢复

**超时**分两层：整体任务 deadline（Runtime 管），以及单次工具调用超时（工具执行器管，4.5 细讲）。整体超时判断很简单，每圈都算一下 `(Date.now() - startedAt) / 1000`。

**取消**：Web 服务里用户关了页面、点了“停止”，得让循环快点退出。最简单的办法是传一个 `AbortController` 的 `signal` 进来，每圈检查 `cancelEvent?.aborted`，是就置 `CANCELLED` 退出；外部想叫停时调一次 `controller.abort()` 就行。

**恢复**：状态全部可序列化，存成 JSON（比如存到 Redis 或数据库）。恢复时分两种：预算耗尽的“续跑”（可以给更多预算），以及 `WAITING_APPROVAL` 的“等批复后续跑”。恢复的关键是**已经执行过的写操作不能重新执行**，这一点 4.5 讲幂等时会展开。

## 代码：把预算和终止条件织进 Runtime

咱们在最小骨架的基础上重写运行循环，文件叫 `runtime.ts`。为了让你不配 API Key 也能看到循环检测的效果，我把“调用模型”抽成了一个可注入的函数 `llm`，默认用 DeepSeek，演示时换成假模型。

```ts
// runtime.ts —— 带状态机、预算、循环检测、超时/取消的 Agent Runtime
import "dotenv/config";
import { pathToFileURL } from "node:url";
import OpenAI from "openai";

import { ToolRegistry, buildRegistry, functionToolCalls } from "./minimal-agent"; // 复用 4.1 的结构与订单工具

const client = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY ?? "sk-placeholder",
  baseURL: "https://api.deepseek.com",
});
const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";

export const AgentStatus = {
  IDLE: "IDLE",
  RUNNING: "RUNNING",
  WAITING_APPROVAL: "WAITING_APPROVAL",
  DONE: "DONE",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED",
} as const;
export type AgentStatus = (typeof AgentStatus)[keyof typeof AgentStatus];

export const StopReason = {
  NONE: "NONE",
  FINAL_ANSWER: "FINAL_ANSWER",
  MAX_STEPS: "MAX_STEPS",
  TOKEN_BUDGET: "TOKEN_BUDGET",
  COST_BUDGET: "COST_BUDGET",
  TIMEOUT: "TIMEOUT",
  LOOP_DETECTED: "LOOP_DETECTED",
  CANCELLED: "CANCELLED",
  NEED_APPROVAL: "NEED_APPROVAL",
} as const;
export type StopReason = (typeof StopReason)[keyof typeof StopReason];

export interface BudgetOptions {
  maxSteps?: number;
  maxTokens?: number;
  maxCostYuan?: number;
  maxSeconds?: number;
  inputPricePer1m?: number;
  outputPricePer1m?: number;
}

export class Budget {
  maxSteps: number;
  maxTokens: number;
  maxCostYuan: number;
  maxSeconds: number;
  inputPricePer1m: number; // 元 / 百万输入 Token，按官方价格改
  outputPricePer1m: number; // 元 / 百万输出 Token
  stepsUsed = 0;
  tokensUsed = 0;
  costUsed = 0;
  readonly startedAt = Date.now();

  constructor(options: BudgetOptions = {}) {
    this.maxSteps = options.maxSteps ?? 8;
    this.maxTokens = options.maxTokens ?? 30_000;
    this.maxCostYuan = options.maxCostYuan ?? 0.5;
    this.maxSeconds = options.maxSeconds ?? 60;
    this.inputPricePer1m = options.inputPricePer1m ?? 2.0;
    this.outputPricePer1m = options.outputPricePer1m ?? 8.0;
  }

  charge(promptTokens: number, completionTokens: number): void {
    this.tokensUsed += promptTokens + completionTokens;
    this.costUsed +=
      (promptTokens / 1_000_000) * this.inputPricePer1m +
      (completionTokens / 1_000_000) * this.outputPricePer1m;
  }

  elapsed(): number {
    return (Date.now() - this.startedAt) / 1000;
  }

  exceeded(): StopReason | null {
    // 先查步数，再查 Token、费用、时间，返回第一个超限原因
    if (this.stepsUsed >= this.maxSteps) {
      return StopReason.MAX_STEPS;
    }
    if (this.tokensUsed >= this.maxTokens) {
      return StopReason.TOKEN_BUDGET;
    }
    if (this.costUsed >= this.maxCostYuan) {
      return StopReason.COST_BUDGET;
    }
    if (this.elapsed() >= this.maxSeconds) {
      return StopReason.TIMEOUT;
    }
    return null;
  }

  snapshot(): Record<string, number> {
    return {
      steps: this.stepsUsed,
      tokens: this.tokensUsed,
      cost_yuan: Math.round(this.costUsed * 1_000_000) / 1_000_000,
      elapsed_s: Math.round(this.elapsed() * 100) / 100,
    };
  }
}

// 把参数对象的 key 递归排序，保证同一份参数得到同一个签名
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, canonicalize(v)]);
    return Object.fromEntries(entries);
  }
  return value;
}

export class LoopDetector {
  // 滑动窗口内的重复动作检测
  private window: string[] = [];
  private readonly windowSize: number;
  private readonly repeatLimit: number;

  constructor(windowSize = 6, repeatLimit = 3) {
    this.windowSize = windowSize;
    this.repeatLimit = repeatLimit;
  }

  static signature(name: string, argumentsText: string): string {
    let args = argumentsText || "";
    try {
      args = JSON.stringify(canonicalize(JSON.parse(argumentsText || "{}")));
    } catch {
      // 参数不是合法 JSON 时就保留原始文本
    }
    return `${name}:${args}`;
  }

  isLoop(name: string, argumentsText: string): [boolean, string] {
    const sig = LoopDetector.signature(name, argumentsText);
    this.window.push(sig);
    if (this.window.length > this.windowSize) {
      this.window.shift();
    }
    const count = this.window.filter((s) => s === sig).length;
    return [count >= this.repeatLimit, sig];
  }
}

export interface AgentState {
  messages: OpenAI.Chat.ChatCompletionMessageParam[];
  step: number;
  status: AgentStatus;
  trace: Array<Record<string, any>>;
  answer: string | null;
  stopReason: StopReason;
}

const SYSTEM_PROMPT = `你是一个订单售后助手。
规则：先查订单再决定；退款金额必须等于订单金额；信息足够后直接答复，不要再调工具。`;

// 模型回复的最小结构：真模型和假模型都满足它
export interface LlmToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface LlmMessage {
  content: string | null;
  tool_calls?: LlmToolCall[];
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
}

export type LlmFunction = (
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools: OpenAI.Chat.ChatCompletionTool[],
) => Promise<[LlmMessage, Usage]>;

async function deepseekLlm(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools: OpenAI.Chat.ChatCompletionTool[],
): Promise<[LlmMessage, Usage]> {
  // 默认的模型调用：返回 (消息对象, usage 用量对象)
  const resp = await client.chat.completions.create({
    model: MODEL,
    messages,
    tools,
    temperature: 0,
  });
  const msg = resp.choices[0].message;
  const usage = resp.usage;
  return [
    { content: msg.content, tool_calls: functionToolCalls(msg) },
    {
      prompt_tokens: usage?.prompt_tokens ?? 0,
      completion_tokens: usage?.completion_tokens ?? 0,
    },
  ];
}

export interface RunOptions {
  budget?: Budget;
  cancelEvent?: AbortSignal;
  llm?: LlmFunction;
}

export async function runAgent(task: string, registry: ToolRegistry, options: RunOptions = {}): Promise<AgentState> {
  const budget = options.budget ?? new Budget();
  const cancelEvent = options.cancelEvent;
  const llm = options.llm ?? deepseekLlm;

  const state: AgentState = {
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: task },
    ],
    step: 0,
    status: AgentStatus.RUNNING,
    trace: [],
    answer: null,
    stopReason: StopReason.NONE,
  };
  const detector = new LoopDetector(6, 3);

  while (true) {
    // 1) 退出前检查：取消、预算、超时
    if (cancelEvent?.aborted) {
      state.stopReason = StopReason.CANCELLED;
      break;
    }
    const exceeded = budget.exceeded();
    if (exceeded !== null) {
      state.stopReason = exceeded;
      break;
    }

    // 2) 计一步，调模型，记账
    budget.stepsUsed += 1;
    state.step = budget.stepsUsed;
    const [msg, usage] = await llm(state.messages, registry.schemas());
    budget.charge(usage.prompt_tokens, usage.completion_tokens);
    console.log(
      `[step ${state.step}] usage=${JSON.stringify(usage)} budget=${JSON.stringify(budget.snapshot())}`,
    );

    const thought = (msg.content ?? "").trim();
    const toolCalls = msg.tool_calls ?? [];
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

    // 3) 没有工具调用 = 正常终止
    if (toolCalls.length === 0) {
      state.status = AgentStatus.DONE;
      state.stopReason = StopReason.FINAL_ANSWER;
      state.answer = thought;
      state.trace.push({ step: state.step, type: "final", content: thought });
      break;
    }

    // 4) 执行工具，同时做循环检测
    for (const call of toolCalls) {
      const name = call.function.name;
      const argsText = call.function.arguments || "{}";
      const [looped, sig] = detector.isLoop(name, argsText);
      if (looped) {
        state.trace.push({ step: state.step, type: "loop", signature: sig });
        state.status = AgentStatus.FAILED;
        state.stopReason = StopReason.LOOP_DETECTED;
        state.answer = `检测到重复调用同一工具（${name}），为避免死循环已终止。`;
        return state;
      }
      const result = registry.run(name, argsText);
      state.trace.push({
        step: state.step,
        type: "tool",
        name,
        args: argsText,
        result: result.slice(0, 300),
      });
      console.log(`[step ${state.step}] ACTION ${name}(${argsText}) -> ${result.slice(0, 120)}`);
      state.messages.push({ role: "tool", tool_call_id: call.id, content: result.slice(0, 2000) });
    }
  }

  // 5) 非正常退出：根据 stopReason 设置最终状态和给用户的说法
  if (state.stopReason === StopReason.CANCELLED) {
    state.status = AgentStatus.CANCELLED;
    state.answer = "任务已取消。";
  } else if (state.stopReason !== StopReason.FINAL_ANSWER) {
    state.status = AgentStatus.FAILED;
    state.answer = `任务未完成，已按预算/保护策略停止（原因：${state.stopReason}）。`;
  }
  return state;
}

// ---------- 离线演示：假模型每次都调同一个工具，看 Runtime 怎么刹车 ----------
class FakeFunction {
  name: string;
  arguments: string;

  constructor(name: string, args: string) {
    this.name = name;
    this.arguments = args;
  }
}

class FakeCall implements LlmToolCall {
  id: string;
  type = "function" as const;
  function: FakeFunction;

  constructor(idx: number, name: string, args: string) {
    this.id = `call_${idx}`;
    this.function = new FakeFunction(name, args);
  }
}

class FakeMessage implements LlmMessage {
  content: string;
  tool_calls: LlmToolCall[];

  constructor(content: string, toolCalls: LlmToolCall[]) {
    this.content = content;
    this.tool_calls = toolCalls;
  }
}

function fakeLoopingLlm(): Promise<[LlmMessage, Usage]> {
  // 每轮都返回同一个调用：get_order(A1024)
  const msg = new FakeMessage("思考：再查一次订单。", [new FakeCall(0, "get_order", '{"order_id": "A1024"}')]);
  return Promise.resolve([msg, { prompt_tokens: 800, completion_tokens: 60 }]);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const reg = buildRegistry();

  console.log("===== 演示 1：用假模型验证循环检测 =====");
  const s1 = await runAgent("帮我查订单 A1024 并退款", reg, {
    budget: new Budget({ maxSteps: 10 }),
    llm: fakeLoopingLlm,
  });
  console.log("状态:", s1.status, "| 终止原因:", s1.stopReason, "| 步数:", s1.step);
  console.log("trace 最后一条:", s1.trace[s1.trace.length - 1]);
  console.log("给用户:", s1.answer);

  console.log("\n===== 演示 2：真实调用 DeepSeek，小预算跑通正常任务 =====");
  const s2 = await runAgent("帮我查一下订单 A1024，如果符合条件就直接退款。", reg, {
    budget: new Budget({ maxSteps: 5, maxTokens: 20_000, maxCostYuan: 0.2, maxSeconds: 30 }),
  });
  console.log("状态:", s2.status, "| 终止原因:", s2.stopReason, "| 步数:", s2.step);
  console.log("最终答案:", s2.answer);
}
```

先看演示 1 的输出（完全离线，不耗 Token）：

```text
===== 演示 1：用假模型验证循环检测 =====
[step 1] usage={"prompt_tokens":800,"completion_tokens":60} budget={"steps":1,"tokens":860,"cost_yuan":0.00208,"elapsed_s":0}
[step 1] ACTION get_order({"order_id": "A1024"}) -> {"order_id":"A1024","amount":3000,"status":"已签收","days":3,"category":"数码"}
[step 2] usage={"prompt_tokens":800,"completion_tokens":60} budget={"steps":2,"tokens":1720,"cost_yuan":0.00416,"elapsed_s":0}
[step 2] ACTION get_order({"order_id": "A1024"}) -> {"order_id":"A1024","amount":3000,"status":"已签收","days":3,"category":"数码"}
[step 3] usage={"prompt_tokens":800,"completion_tokens":60} budget={"steps":3,"tokens":2580,"cost_yuan":0.00624,"elapsed_s":0}
状态: FAILED | 终止原因: LOOP_DETECTED | 步数: 3
trace 最后一条: { step: 3, type: 'loop', signature: 'get_order:{"order_id":"A1024"}' }
给用户: 检测到重复调用同一工具（get_order），为避免死循环已终止。
```

模型第三次发起同样的调用时，Runtime 直接拦住，状态 `FAILED`，原因写得明明白白。**真正兜底的不是模型良心，是这段检测代码。**

演示 2 就是正常的真实调用，能看到每步的 `usage` 和累计费用，任务跑完 `status=DONE`、`stopReason=FINAL_ANSWER`。如果某一步把 `maxCostYuan` 设成 0.001，你会看到它在第 1 步后就以 `COST_BUDGET` 停下——这就是硬预算的威力。

## 恢复：把状态存下来，下次接着跑

`AgentState` 里全是普通数据结构，直接 `JSON.stringify` 就能落盘。有两个注意点：

1. **状态字段本身就是字符串**：`status` 和 `stopReason` 是从 `as const` 对象推导出来的联合类型，运行时就是普通字符串字面量，序列化时直接写入，反序列化时再收敛回联合类型即可；
2. **确认写操作用了幂等键**：恢复后模型可能重新发起退款调用，所以 `apply_refund` 必须根据 `order_id` 做幂等——同一个订单已经退过，就直接返回上次的退款结果，而不是再退一次。这一步 4.5 详细写。

```ts
import { writeFileSync } from "node:fs";
import type { AgentState } from "./runtime";

function saveState(state: AgentState, path: string): void {
  const data = {
    messages: state.messages,
    step: state.step,
    status: state.status,
    stopReason: state.stopReason,
    answer: state.answer,
    trace: state.trace,
  };
  writeFileSync(path, JSON.stringify(data, null, 2), "utf-8");
}
```

## 常见坑

**坑一：只在循环开始判断预算，忘了工具执行后也会超时。** 一次 `run_command` 跑 60 秒，deadline 早过了，模型还在下一轮。单工具超时和整体 deadline 都要设。

**坑二：循环检测用原始参数字符串。** `{"order_id":"A1024"}` 和 `{"order_id": "A1024"}` 只差空格，`{"amount":3000,"order_id":"A1024"}` 和 `{"order_id":"A1024","amount":3000}` 键顺序不同，直接拿原始字符串当签名就会判成不同调用，检测直接失效。必须先 `JSON.parse` 再按 key 排序重新 `JSON.stringify` 规范化。

**坑三：把 TOKEN 预算当摆设。** `usage` 偶尔会缺字段或估算不准，拿不到就按 0 记，等于没记账。稳妥做法是设个默认估算值兜底，宁可多算不要少算。

**坑四：取消信号用随手定义的全局变量。** 简单项目直接传一个 `AbortController` 的 `signal` 最稳，全章都是单线程的 `async/await` 代码，外部想停就调一次 `controller.abort()`，循环每圈检查 `signal.aborted` 即可。

**坑五：把“超预算”直接当成程序报错抛异常。** 它是正常业务结果，应该返回一个明确状态和用户可读的解释，而不是 500。

## 本节小结

1. Agent Runtime 负责状态、预算、循环检测、超时取消与恢复；它不参与思考，只负责让循环安全地转、及时地停。
2. 状态机至少包含 IDLE、RUNNING、WAITING_APPROVAL、DONE、FAILED、CANCELLED，状态转换要写进代码约束里。
3. 预算要同时记四本账：步数、Token、费用、时间；Token 随轮次近似平方增长，只盯步数会漏掉烧钱的大头。
4. 循环检测用“工具名 + 规范化参数”的签名做滑动窗口统计，命中就提醒或终止，别指望模型自觉。
5. 状态可序列化成 JSON 落盘，恢复时配合幂等写操作避免重复执行——如果说计划给 Agent 装了眼睛，预算和 Runtime 就是刹车和保险。
