# 6.3 Agent 上下文压缩：消息裁剪、自动摘要与 Context Compaction
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

上一节咱们把会话存进了 SQLite，重启也能接着聊。但有个问题还没解决：**聊得越久，checkpoint 越胖，每次发给模型的东西越多。**

AI 面试教练一场完整模拟，往往有 15–25 轮，每轮包含：教练出题、用户作答、教练点评、可能的追问。再加上工具调用（抽题、评估、查题库），一场下来 `messages` 轻松过百条。到了第 20 轮，你每次调用模型都在为前 19 轮重复买单；而且模型还得在几万字里翻找「我一开始说的目标岗位是啥」。

这一节解决「上下文太长」这件事。行业里管这套操作叫 **Context Engineering** 里的「压缩」环节，具体有三板斧：

- **裁剪（Trim）**：不要的直接删，保留最近 N 条；
- **摘要（Summarize）**：把旧消息交给模型压缩成一段摘要，原文丢掉；
- **压缩 / Context Compaction**：更广义的说法，包括摘要、清理旧的工具输出、手动触发的一次性压缩。

先把预期说清楚：压缩一定会丢东西，问题不是「会不会丢」，而是「**丢的是不是可以丢的**」。所以这一节除了教你三种手段，还会给你一套「关键事实不丢」的验证方法。

## 先算预算：多久会撑不住

咱们先定一个「上下文预算」，而不是等它撞墙了再救火。DeepSeek 这类模型的窗口动辄 64K、128K，但**能装下不等于该装满**：token 就是钱，长上下文就是延迟，中间的信息还会被稀释。

给面试教练定一个偏保守的预算表：

| 组成 | 预算（token） | 来源 | 说明 |
| --- | --- | --- | --- |
| system：角色 + 规则 + 输出格式 | 500–800 | 程序性记忆 | 每轮固定 |
| 用户画像摘录 | 150–300 | Store（6.4） | 岗位、偏好、薄弱点 |
| 召回的相关记忆 | ≤ 400 | Store + 召回（6.7） | 3–5 条带编号 |
| 历史摘要 | ≤ 300 | 摘要（本节） | 早期对话的浓缩 |
| 最近 N 轮原文 | ≤ 2500 | 短期记忆 | 通常最近 6–10 条消息 |
| RAG 证据片段 | ≤ 1500 | 题库检索（6.8） | 按需出现 |
| 本轮用户输入 | ≤ 500 | 用户 | |
| 给输出留的空间 | 800–1500 | | 点评 + 追问 |

加起来 6000–8000 token 左右。也就是说，**一场 25 轮的面试，我们希望每轮输入稳定在 8K 以内，而不是线性涨到 4 万**。这就是压缩要达成的目标。

PS：预算不是拍脑袋定的，按你的成本上限和延迟要求倒推。咱们这里给的是教学用的典型值，真实项目要配合 6.11 的 token 统计来校准。

## 手段一：裁剪——最便宜，也最容易闯祸

裁剪的思路很直接：保留最近 N 条消息，把更早的删掉。它不需要额外调模型，零成本、零延迟。

但有两个细节，很多人生硬地写 `messages.slice(-10)` 就翻车了。

### 细节一：删除要用 `RemoveMessage`，不是切片返回

Agent 的 `messages` 通道上挂了 `messagesStateReducer` 这个 reducer（从 `@langchain/langgraph` 导出，对应 Python 版的 `add_messages`），它把新消息**追加**到旧列表后面。所以你在 `beforeModel` 里 `return { messages: messages.slice(-10) }` 并不会「替换成最近 10 条」，而是把最近 10 条又追加了一遍，历史反而翻倍了。

正确的删法是发「删除指令」：

```ts
import { RemoveMessage, type BaseMessage } from "@langchain/core/messages";

// 中间件钩子里返回这个对象：把要丢的消息按 id 包成 RemoveMessage，交给 reducer 删掉
const toRemove = (dropped: BaseMessage[]) => ({
  messages: dropped.map((m) => new RemoveMessage({ id: m.id })),
});
```

`RemoveMessage` 认的是 `message.id`，所以每条消息都得有 id——`messagesStateReducer` 会给没有 id 的消息自动补一个 uuid，一般不用操心。

PS：如果真想「整段替换」历史，JS 版留了一个哨兵 id：`new RemoveMessage({ id: "__remove_all__" })`（`@langchain/langgraph` 里把它导出成常量 `REMOVE_ALL_MESSAGES`），reducer 看到它就会把之前的消息全丢掉，只保留它后面的消息。后面的摘要中间件内部就是这么干的。

### 细节二：别把 tool call 和 tool 结果拆散

模型发起的工具调用是这样的结构：

```text
AIMessage({ tool_calls: [{ name: "pick_question", id: "call_1", args: {...} }] })   ← 发起
ToolMessage({ tool_call_id: "call_1", content: "题面……" })                         ← 结果
AIMessage({ content: "第一题：……" })                                               ← 基于结果回答
```

如果你切在中间，保留下来的第一条是 `ToolMessage`，但它的 `tool_call_id` 对应的 `AIMessage` 被删了，模型接口会直接报 400 错误（类似 `messages with role 'tool' must be a response to a preceding message with 'tool_calls'`）。所以裁剪边界落在 `ToolMessage` 上时，要往前多保留一条，把发起调用的 `AIMessage` 一起带上。

### 写一个可复用的裁剪中间件

```ts
// lesson-03-trim.ts
import { createMiddleware } from "langchain";
import { RemoveMessage, type BaseMessage } from "@langchain/core/messages";

export const SUMMARY_MARK = "【历史摘要】";

/** 从末尾保留 keepLast 条；如果切口落在 ToolMessage 上，往前扩到对应的 AIMessage。 */
export function safeKeepTail(messages: BaseMessage[], keepLast: number): BaseMessage[] {
  const n = messages.length;
  if (n === 0 || keepLast <= 0) return [];
  let keepFrom = Math.max(0, n - keepLast);
  while (keepFrom > 0 && messages[keepFrom].getType() === "tool") {
    keepFrom -= 1;
  }
  return messages.slice(keepFrom);
}

/** 返回要删除的区间 [dropStart, dropEnd)。保留摘要锚点，不动它。 */
export function trimPlan(messages: BaseMessage[], keepLast: number): [number, number] {
  const n = messages.length;
  const keepFrom = n - safeKeepTail(messages, keepLast).length;
  let dropStart = 0;
  if (keepFrom > 1 && messages[0].text.includes(SUMMARY_MARK)) {
    dropStart = 1; // 首条是摘要锚点，跳过不删
  }
  return [dropStart, keepFrom];
}

/** 粗略估算 token：中文按 1 字 1 token，其余字符按 4 个 1 token。 */
export function estimateTokens(messages: BaseMessage[]): number {
  const text = messages.map((m) => m.text).join("\n");
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

// 用 createMiddleware 包一层：在每次调模型前把该删的消息删掉
export const trimHistory = createMiddleware({
  name: "TrimHistory",
  beforeModel: async (state) => {
    const messages = state.messages;
    const [dropStart, dropEnd] = trimPlan(messages, 10);
    const toDrop = messages.slice(dropStart, dropEnd);
    if (toDrop.length === 0) return; // 什么都不用删，直接放行
    console.log(`[trim] ${messages.length} 条 → ${messages.length - toDrop.length} 条`);
    return { messages: toDrop.map((m) => new RemoveMessage({ id: m.id })) };
  },
});
```

把它塞进 `createAgent({ ..., middleware: [trimHistory] })` 就生效了。注意 `beforeModel` 钩子拿到的是当前 `state`，返回一个局部对象就是「按 reducer 更新状态」，返回 `undefined` 表示这一步不改状态。打印只是演示用，生产里应该写成日志或指标。

这个中间件有两个好习惯值得抄：**摘要消息当作锚点不删**（首条内容带摘要标记就不切它；官方中间件用 `summaryPrefix` 给摘要加前缀，下面手动压缩的例子用的是 `【历史摘要】`，两种写法你可以统一成自己的锚点），**工具调用配对不会被切碎**。

## 手段二：摘要——花点小钱，留住早期信息

裁剪的问题是「删了就没了」。第一轮用户说的「我面的是后端开发，不是算法」如果被裁掉，模型后面就可能给人家出机器学习题。而这类早期的关键信息，恰恰是最值钱的。

摘要就是解法：把要被丢掉的那一段交给一个便宜模型（或者同一个模型、关掉思考模式），让它输出一份简短摘要，再把摘要塞回历史最前面。

```text
压缩前：
[U1][A1][U2][A2] [U3][A3][U4][A4] [U5][A5][U6][A6][U7][A7][U8][A8]
 └──────────────┘ └──────────────┘ └────────────────────────────────┘
   第一段（最早）      第二段              最近原文（保留不动）
        │
        ▼  摘要模型
   [摘要消息] + [U7][A7][U8][A8]
压缩后：
```

### 什么时候触发

触发条件有两类，常用组合：

- **按 token**：历史估算超过阈值（如 3000 token）就触发。最贴近成本，但计数有误差；
- **按消息条数**：历史超过 N 条（如 12 条）就触发。简单、可预测，适合教学和测试；
- **按上下文占比**：达到窗口的某个比例（如 0.6）。

### 摘要该保留什么

这是摘要质量的关键。别丢一句「请总结一下这段对话」给模型——它会把寒暄、客套、重复的点评都保留下来，真正的关键事实反而压没了。面试教练的摘要提示词可以这么写：

```ts
export const SUMMARY_PROMPT = `你是对话摘要器，要把 AI 面试教练与候选人的历史对话压缩成一份「面试状态摘要」。
必须保留以下信息，对话里没提到的写「未提及」：
1. 候选人目标岗位、目标城市、目标面试时间
2. 背景：在职/在校、年限、技术栈
3. 已暴露的薄弱点，写明证据（哪道题、答错了什么）
4. 用户的偏好与明确要求（回答风格、提示程度）
5. 已经问过的题目与得分
6. 双方约定但尚未完成的事项
不要保留寒暄、客套、重复解释和长篇点评原文。输出 250 字以内的中文要点列表。

{messages}

摘要：`;
```

这六条不是随便列的，它们对应了「后面几轮还需要的状态」：接下来要出什么题（薄弱点、已问过）、怎么点评（偏好）、要不要复测（约定）。**摘要的字段清单，应该由下游怎么用倒推。**

### 用官方中间件：`summarizationMiddleware`

自己写摘要中间件当然可以，但 LangChain 1.x 已经内置了 `summarizationMiddleware`（JS 版是个工厂函数，不再是一个类），处理了摘要写回、AI/Tool 配对、触发判断这些杂活，咱们直接用。

它在当前版本里的核心参数是（以 `node_modules/langchain/dist/agents/middleware/summarization.d.ts` 里的 `SummarizationMiddlewareConfig` 为准）：

| 参数 | 说明 |
| --- | --- |
| `model` | 用来生成摘要的模型，传 `BaseChatModel` 实例或 `"provider:model"` 字符串。建议用便宜、快的模型 |
| `trigger` | 触发条件。对象写法 `{ tokens: 4000 }` / `{ messages: 12 }` / `{ fraction: 0.8 }`；一个对象里写多个字段表示「全部满足」（AND），传数组 `[{...}, {...}]` 表示「满足任一」（OR） |
| `keep` | 压缩后保留多少最近上下文，同样支持 `{ messages }` / `{ tokens }` / `{ fraction }`，默认 `{ messages: 20 }` |
| `tokenCounter` | 自定义计数函数 `(messages) => number`，默认按字符估算 |
| `summaryPrompt` | 自定义摘要提示词，**必须包含 `{messages}` 占位符** |
| `trimTokensToSummarize` | 生成摘要前，最多把多少 token 的待摘要历史送进摘要模型，默认 4000 |
| `summaryPrefix` | 拼在摘要消息前面的固定前缀。默认是一句英文，想换成中文前缀就传它 |

PS：老版本里参数叫 `maxTokensBeforeSummary` 和 `messagesToKeep`，现在标为已弃用（传了会打印 warning），分别对应 `trigger: { tokens: ... }` 和 `keep: { messages: ... }`。如果你看到教程里写的是老名字，知道它对应新名字就行；具体以本地 `.d.ts` 里的 `SummarizationMiddlewareConfig` 为准。

跑一个能看见效果的例子：

```ts
// lesson-03-middleware.ts
import "dotenv/config";
import { createAgent, summarizationMiddleware } from "langchain";
import { ChatOpenAI } from "@langchain/openai";
import { MemorySaver } from "@langchain/langgraph";

const llm = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: process.env.DEEPSEEK_API_KEY!,
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0.3,
});
const summaryLlm = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: process.env.DEEPSEEK_API_KEY!,
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0,
});

export const SUMMARY_PROMPT = `把下面的面试教练对话压缩成不超过 200 字的中文摘要。
必须保留：目标岗位、目标城市、面试时间、背景、薄弱点及证据、用户偏好、已问题目与得分、未完成约定。
不要保留寒暄和客套。

{messages}

摘要：`;

const agent = createAgent({
  model: llm,
  tools: [],
  systemPrompt: "你是 AI 面试教练，正在做后端开发岗模拟面试。每次只问一个问题，点评不超过三句话。",
  middleware: [
    summarizationMiddleware({
      model: summaryLlm,
      trigger: { messages: 8 }, // 消息达到 8 条就触发，方便观察
      keep: { messages: 4 }, // 压缩后保留最近 4 条
      summaryPrompt: SUMMARY_PROMPT,
      summaryPrefix: "以下是之前对话的摘要：", // 摘要消息以这个前缀开头
    }),
  ],
  checkpointer: new MemorySaver(),
});

const config = { configurable: { thread_id: "s_compress_001" } };
const turns = [
  "你好，我在准备 6 月 15 日的后端开发面试，目标城市上海，我叫小林，在职两年，写 Python 和 FastAPI。",
  "我希望点评先给结论再展开，提示的时候点到为止就行。我们开始吧，先来一道数据库的。",
  "联合索引 (user_id, status, created_at) 应该能命中 WHERE status=1 AND user_id=42 吧？",
  "啊，顺序说反了……那第二题呢？",
  "Redis 的 RDB 和 AOF 我总是搞混，你帮我区分一下。",
  "好，那下次你先从联合索引开始考我，再练 Redis 持久化。",
];

for (const [i, text] of turns.entries()) {
  const resp = await agent.invoke({ messages: [{ role: "user", content: text }] }, config);
  const msgs = resp.messages;
  console.log(`--- 第 ${i + 1} 轮：历史共 ${msgs.length} 条，首条类型=${msgs[0].getType()}`);
}

const finalMsgs = (await agent.invoke({ messages: [{ role: "user", content: "我们继续。" }] }, config)).messages;
console.log("\n[压缩后历史结构]");
for (const m of finalMsgs) {
  const text = m.text;
  console.log(`  ${m.getType().padEnd(6, " ")} ${String(text.length).padStart(4, " ")} 字  ${JSON.stringify(text.slice(0, 36))}`);
}
```

预期现象（措辞因模型而异，结构是稳定的）：

```text
--- 第 1 轮：历史共 2 条，首条类型=human
--- 第 2 轮：历史共 4 条，首条类型=human
--- 第 3 轮：历史共 6 条，首条类型=human
--- 第 4 轮：历史共 8 条，首条类型=human     ← 达到 8 条，下一次调模型前触发摘要
--- 第 5 轮：历史共 6 条，首条类型=human     ← 旧消息被压成「1 条摘要 + 最近 4 条」再追加本轮，约 6~7 条
--- 第 6 轮：历史共 8 条，首条类型=human

[压缩后历史结构]
  human   xxx 字  "以下是之前对话的摘要：\n- 目标岗位：后端开发..."
  human   xxx 字  "好，那下次你先从联合索引开始考我，再练 Redis 持久化。"
  ai      xxx 字  "记下了：下次先复测联合索引..."
  human   xxx 字  "我们继续。"
```

看到第 4 轮之后历史条数不增反降了吗？那就是摘要生效了。摘要以一条新消息插在最前面（它是一条带 `additional_kwargs.lc_source = "summarization"` 标记的 `HumanMessage`），旧的 4 条被移除。注意首条确实是摘要消息，而不是什么系统消息——`createAgent` 的 `systemPrompt` 不走 `messages`，而是调模型时单独拼上去的（第 5 章讲过），所以你在 `messages` 里看不到它。**这也意味着裁剪的时候不用担心误删 system prompt**，但反过来，你自己往 messages 里塞的业务约束（比如「当前处于复测模式」）是会被裁掉的，要放在 system/prompt 或结构化 state 里。

## 手段三：Context Compaction 与清理工具输出

「Compaction」这个词在不同框架里含义略有差别，但大体是同一件事：**在上下文快满的时候，做一次主动压缩**。它可以是自动的（中间件），也可以是手动的（按钮、命令、会话结束时的收尾）。

除了摘要和裁剪，还有一个特别适合 Agent 的技巧：**清理旧的工具输出**。

面试教练调 `search_interview_kb` 查题库，每次返回 3 条题目，每条带参考答案，动辄一两千 token。一场面试查 6 次，就是上万 token 的工具结果躺在历史里，而其中 5 次的结果后面再也用不到了。LangChain 提供了 `contextEditingMiddleware` 配 `ClearToolUsesEdit`，专门干这个：达到阈值后，把较早的 `ToolMessage` 内容替换成占位符（默认 `[cleared]`），保留最近 N 次结果，还可以指定某些工具不清（比如 `evaluate_answer` 的评分结果你要留着做报告）。

```ts
import { createAgent, contextEditingMiddleware, ClearToolUsesEdit } from "langchain";

const kbAgent = createAgent({
  model: llm,
  tools: [
    /* 这里放前面定义过的题库检索、评估等工具 */
  ],
  middleware: [
    contextEditingMiddleware({
      edits: [
        new ClearToolUsesEdit({
          trigger: { tokens: 6000 }, // 总 token 超过 6000 才开始清理
          keep: { messages: 3 }, // 保留最近 3 次工具结果
          excludeTools: ["evaluate_answer", "finish_interview"],
          placeholder: "[该次题库检索结果已清理，如需请重新检索]",
        }),
      ],
      tokenCountMethod: "approx", // 近似计数；"model" 更准但更慢
    }),
  ],
});
```

PS：JS 版的 `ClearToolUsesEdit` 和 `summarizationMiddleware` 用的是同一套「条件对象」写法：`trigger: { tokens: 6000 }`、`keep: { messages: 3 }`，也支持 `{ fraction: 0.8 }` 这类按比例的条件；老参数 `triggerTokens` / `keepMessages` / `clearAtLeast` 已标为弃用。以你本地 `node_modules/langchain/dist/agents/middleware/contextEditing.d.ts` 里的 `ClearToolUsesEditConfig` 为准。

至于**手动压缩**，在面试教练里有两个很自然的时机：

1. **会话中场**：用户说「我们聊太久了，你整理一下再继续」，模型调用一个 `compact_history` 工具，或者前端直接触发一次「摘要 + 裁剪」；
2. **会话结束**：生成报告的同时，把整场对话压成 `session.summary` 存进 Store——它会在 6.11 的复测里作为「上次表现」被召回。

手动压缩还有一个隐藏的好处：**摘要内容和时机是你控制的**，比自动触发的随机性小，出问题也更好查。

## 压缩会丢什么，怎么验证没丢

咱们先说清楚代价。压缩会丢：

- **数字和细节**：具体分数（「第 3 题 4 分」被压成「表现一般」）、具体题目编号；
- **用户原话**：摘要会改写语气，而有些需求藏在语气里（「别太严厉」）；
- **指代关系**：「就按刚才那个思路」里的「刚才那个」；
- **工具返回的原文**：清掉之后如果还要引用，只能重查；
- **负反馈细节**：用户说「别给我出算法题」，摘要可能写成「用户倾向后端」，味道就弱了。

所以别凭感觉说「摘要效果不错」。给你一套可操作的验证方法，分两层。

### 第一层：关键事实清单（便宜、可自动跑）

在会话开始前或测试脚本里，预置一组「压缩后必须还在」的事实，压缩后逐条检查是否还能在摘要或保留的近期消息里找到。命中率低于 100%，说明摘要提示词还得加约束。

```ts
export const KEY_FACTS: Record<string, string[]> = {
  目标岗位: ["后端开发"],
  目标城市: ["上海"],
  面试时间: ["6 月 15", "6月15"],
  "薄弱点-联合索引": ["联合索引", "最左前缀"],
  "薄弱点-Redis": ["Redis", "AOF", "RDB", "持久化"],
  回答偏好: ["先结论", "结论再展开"],
  下次约定: ["复测"],
};

export function checkFacts(text: string, facts: Record<string, string[]> = KEY_FACTS): [string, boolean][] {
  const rows: [string, boolean][] = [];
  for (const [name, kws] of Object.entries(facts)) {
    const hit = kws.some((k) => text.toLowerCase().includes(k.toLowerCase()));
    rows.push([name, hit]);
  }
  return rows;
}
```

### 第二层：探针提问（贵一点，但更真实）

压缩之后，用几个「答案藏在早期」的问题去问 Agent，看它答不答得出：

- 「我目标面什么岗位、目标城市是哪里？」
- 「我上次说我最容易混的是哪两块？」
- 「我们约定下次先做什么？」

这三个问题，如果压缩后答错，说明摘要没兜住，或者回答时根本没把摘要喂给模型。

### 把两层合起来跑：裁剪 vs 摘要的对比

下面这段脚本不调模型（除了生成摘要那一次），纯本地构造 34 条消息，就能清楚看到两种策略的差别。把 `buildHistory`、`toText` 放在 `lesson-03-compare.ts` 里，主程序再 import 它就行。

```ts
// lesson-03-compare.ts
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";

const long = (text: string, pad = "补充说明：这里还有一些铺垫和解释性的内容，用来模拟真实对话的长度。") =>
  text + pad.repeat(2);

/** 模拟 15 轮 + 2 次工具调用 = 34 条消息。 */
export function buildHistory(): BaseMessage[] {
  const msgs: BaseMessage[] = [];
  msgs.push(
    new HumanMessage(long("你好，我在准备 6 月 15 日的后端开发面试，目标城市上海，叫我小林。在职两年，主要写 Python 和 FastAPI。")),
    new AIMessage(long("好的小林，记下了。你希望我怎么点评？")),
  );
  msgs.push(
    new HumanMessage(long("点评先结论再展开，提示点到为止就行。")),
    new AIMessage(long("收到：先结论后展开、提示只给一点。我们开始。")),
  );
  msgs.push(
    new HumanMessage(long("先从数据库开始吧。")),
    new AIMessage({
      content: "",
      tool_calls: [{ name: "pick_question", args: { topic: "sql_index" }, id: "call_q1", type: "tool_call" }],
    }),
    new ToolMessage({
      content: long("题面：orders 表联合索引 (user_id, status, created_at)，判断 WHERE status=1 AND user_id=42 能否命中。"),
      tool_call_id: "call_q1",
      name: "pick_question",
    }),
    new AIMessage(long("第一题：联合索引 (user_id, status, created_at)，WHERE status=1 AND user_id=42 能命中吗？")),
  );
  msgs.push(
    new HumanMessage(long("能吧，三个字段都在索引里。")),
    new AIMessage(long("方向对了一半：最左前缀要求先从 user_id 开始用，你顺序说反了。这题 4 分。")),
  );
  msgs.push(
    new HumanMessage(long("Redis 的 RDB 和 AOF 我总是混。")),
    new AIMessage(long("先记结论：RDB 是某一时刻的快照，AOF 是追加写日志。等会儿单独考你。")),
  );
  msgs.push(
    new HumanMessage(long("好，那下次你先从联合索引开始考我，再练 Redis 持久化。")),
    new AIMessage(long("记下了：下次先复测联合索引，再练 Redis 持久化。")),
  );
  for (let i = 7; i <= 12; i++) {
    // 第 7–12 轮：围绕 Redis 持久化的连续问答
    msgs.push(
      new HumanMessage(long(`关于 Redis 持久化，我还有个疑问（第 ${i} 轮）。`)),
      new AIMessage(long(`RDB 和 AOF 的取舍再看一遍（第 ${i} 轮）：快照恢复快，日志丢得少。`)),
    );
  }
  msgs.push(
    new HumanMessage(long("再考我一道 Redis 的题。")),
    new AIMessage({
      content: "",
      tool_calls: [{ name: "pick_question", args: { topic: "redis_persist" }, id: "call_q2", type: "tool_call" }],
    }),
    new ToolMessage({
      content: long("题面：AOF 重写期间 Redis 会阻塞吗？为什么？"),
      tool_call_id: "call_q2",
      name: "pick_question",
    }),
    new AIMessage(long("第二题：AOF 重写期间会阻塞吗？为什么？")),
  );
  msgs.push(
    new HumanMessage(long("应该不会吧，是后台线程做的。")),
    new AIMessage(long("答对一半：重写由子进程完成，但 fsync 策略会影响阻塞，得看 always/everysec/no。")),
  );
  msgs.push(
    new HumanMessage(long("明白了。")),
    new AIMessage(long("那我们今天先到这儿，下次继续练。")),
  );
  return msgs;
}

const ROLE_LABEL: Record<string, string> = { human: "候选人", ai: "教练", tool: "工具" };

export function toText(messages: BaseMessage[]): string {
  const out: string[] = [];
  for (const m of messages) {
    let c = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    const toolCalls = m.getType() === "ai" ? ((m as AIMessage).tool_calls ?? []) : [];
    if (toolCalls.length > 0) {
      c += " [调用工具:" + toolCalls.map((t) => t.name).join(",") + "]";
    }
    out.push(`${ROLE_LABEL[m.getType()] ?? m.getType()}: ${c}`);
  }
  return out.join("\n");
}
```

把前面写的 `safeKeepTail`、`trimPlan`、`estimateTokens`、`KEY_FACTS`、`checkFacts` 和 `SUMMARY_PROMPT` 放进同一个工具模块（比如 `compress-utils.ts`，保留上面的 `export`）再 import 进来：

```ts
import "dotenv/config";
import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";

import { checkFacts, estimateTokens, KEY_FACTS, safeKeepTail, SUMMARY_PROMPT } from "./compress-utils";
import { buildHistory, toText } from "./lesson-03-compare";

// 摘要用便宜、temperature=0 的模型，全程只调一次
const llm = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: process.env.DEEPSEEK_API_KEY!,
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0,
});

const history = buildHistory();
const fullText = toText(history);

// 策略 A：只裁剪，保留最近 6 条（会触发工具调用配对修正）
const tail = safeKeepTail(history, 6);
const trimmedText = toText(tail);

// 策略 B：摘要（早期 23 条）+ 最近 6 条（复用裁剪边界）
async function summarize(messages: BaseMessage[]): Promise<string> {
  const prompt = SUMMARY_PROMPT.replace("{messages}", toText(messages));
  const resp = await llm.invoke([new HumanMessage(prompt)]);
  return resp.text;
}

const summary = await summarize(history.slice(0, 23)); // 只调一次 DeepSeek
const compressed = [new HumanMessage({ content: "【历史摘要】\n" + summary }), ...tail];
const compressedText = toText(compressed);

console.log(`全量     ：${String(history.length).padStart(3, " ")} 条，约 ${String(estimateTokens(history)).padStart(5, " ")} tokens`);
console.log(`仅裁剪   ：${String(tail.length).padStart(3, " ")} 条，约 ${String(estimateTokens(tail)).padStart(5, " ")} tokens`);
console.log(`摘要+近期：${String(compressed.length).padStart(3, " ")} 条，约 ${String(estimateTokens(compressed)).padStart(5, " ")} tokens\n`);

const mark = (v: boolean) => (v ? "✓" : "✗");
const fullRows = Object.fromEntries(checkFacts(fullText));
const trimRows = Object.fromEntries(checkFacts(trimmedText));
const compRows = Object.fromEntries(checkFacts(compressedText));
console.log(`${"检查项".padEnd(16)}${"全量".padStart(6)}${"仅裁剪".padStart(8)}${"摘要+近期".padStart(10)}`);
for (const name of Object.keys(KEY_FACTS)) {
  console.log(
    `${name.padEnd(16)}${mark(fullRows[name]).padStart(6)}${mark(trimRows[name]).padStart(8)}${mark(compRows[name]).padStart(10)}`,
  );
}
```

预期输出（摘要质量好的情况下；token 数取决于摘要长度和计数函数，看量级和 `✓`/`✗` 就行）：

```text
全量     ： 34 条，约  3300 tokens
仅裁剪   ：  7 条，约   780 tokens
摘要+近期：  8 条，约   980 tokens

检查项                全量    仅裁剪   摘要+近期
目标岗位               ✓        ✗        ✓
目标城市               ✓        ✗        ✓
面试时间               ✓        ✗        ✓
薄弱点-联合索引         ✓        ✗        ✓
薄弱点-Redis           ✓        ✓        ✓
回答偏好               ✓        ✗        ✓
下次约定               ✓        ✗        ✓
```

这张表就是你想讲给面试官听的东西：**裁剪把上下文砍到 1/4，但早期事实丢了 6 个；摘要+近期只多花约 200 token，7 个关键事实全保住。** 故事有了，数字也有了。

## 三种手段怎么选

| 手段 | 成本 | 保留早期信息 | 适用场景 | 风险 |
| --- | --- | --- | --- | --- |
| 裁剪 `RemoveMessage` | 0 | 差 | 会话短、早期信息不重要、工具结果冗长 | 丢关键约束；破坏 tool 配对；`messages.slice(-N)` 误用导致翻倍 |
| 摘要 `summarizationMiddleware` | 1 次小模型调用 / 次 | 好 | 长对话、需要连续性（面试教练、客服、助教） | 摘要丢数字/细节；摘要模型写太长；摘要后不重算预算 |
| 清理工具输出 `ClearToolUsesEdit` | 0 | 中（只清工具结果） | 工具调用多、单次返回大（检索、网页、SQL 结果） | 清掉了后面要引用的证据；参数名随版本变 |

实战里三样一起上：**摘要兜早期，裁剪控近期，工具清理治大头**。再加一条：**关键状态别只存在 messages 里**。目标岗位、薄弱点、当前阶段这种结构化信息，放进自定义 state 字段（6.2/6.4 讲过）或 Store，摘要和裁剪怎么折腾都不影响它们——这是对抗压缩丢失最稳的兜底。

## 常见坑

- **摘要触发太晚**：有人把 `trigger` 设成窗口的 0.95，结果摘要调用本身就超上下文了（`@langchain/core/errors` 里的 `ContextOverflowError`）。留够余量，比如 0.5–0.6 就触发，或者用绝对 token 数。
- **摘要模型和主模型一样贵**：摘要不是主任务，用便宜的、temperature=0 的模型。也不要在每次触发时把整段历史送进去——`trimTokensToSummarize` 限制一下。
- **摘要没有结构**：一句「请总结对话」会把寒暄都保留。按下游需要列字段清单（目标、事实、薄弱点、约定、未完成）。
- **摘要之后不检查**：以为中间件会自动「无损压缩」。跑一遍事实清单，看看丢没丢。
- **裁剪后模型「失忆」**：先看是不是把 system 之外的用户约定裁掉了；把长期约束迁到动态 system prompt（6.4 的画像注入）。
- **消息 id 被手写覆盖**：自己传 `{ role: "user", content: ... }` 时 reducer 会补 uuid；如果你手动构造消息又要用 `RemoveMessage`，确保 id 存在且唯一。
- **摘要产生的消息又被当成新输入重新摘要**：官方中间件会把摘要消息标上 `additional_kwargs.lc_source = "summarization"`，一般会自动处理；但如果你手写压缩逻辑，记得把摘要消息标出来，别反复「浓缩浓缩再浓缩」，越缩越糊。

## 本节小结

- 长对话的问题不是「窗口装不下」，而是成本、延迟和注意力稀释。给上下文定个预算（面试教练约 6–8K token/轮），而不是等它撞墙。
- 裁剪最便宜，但要用 `RemoveMessage` 删、用「摘要锚点 + 最近 N 条 + 工具调用配对」的安全边界，切片返回会让历史翻倍；JS 版还可以用 `REMOVE_ALL_MESSAGES` 哨兵 id 整段替换历史。
- 摘要用官方 `summarizationMiddleware({ model, trigger, keep, summaryPrompt, summaryPrefix })`；摘要提示要按下游需要列字段清单，包含 `{messages}` 占位符；老参数 `maxTokensBeforeSummary` / `messagesToKeep` 已弃用。
- `contextEditingMiddleware` + `ClearToolUsesEdit` 用来清理旧的、体积大的工具输出，保留最近若干次，排除关键工具。
- 压缩必然丢细节，要用「关键事实清单 + 探针提问」两层验证；对比实验里裁剪只剩 1/4 体积但丢了 6 个关键事实，摘要+近期多花约 200 token 全部保住。
- 最稳的兜底：把目标、薄弱点、阶段等结构化状态放进 state 字段或 Store，别只活在 messages 里。
