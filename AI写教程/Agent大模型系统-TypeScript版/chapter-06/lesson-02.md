# 6.2 Agent 短期记忆与会话恢复：Thread 和 Checkpointer
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

上一节咱们算了一笔账：全量历史塞 prompt 不划算，聊天记录得管理起来。这节课先不管提炼、压缩这些「高级操作」，就解决一个最基础的问题：

**用户关掉页面、服务重启之后，怎么让他接着上次的对话继续聊？**

听起来简单，坑其实不少。有人用全局数组存历史，结果 A 用户和 B 用户串了话；有人在内存里存了个 Map，自己测试时好好的，一重启全没了；还有人看到文档里写「传个 checkpointer 就行」，结果忘了传 `thread_id`，直接报错。

所以咱们先做个小实验，把直觉建立起来，再拆原理，最后写一个**能真正扛住进程重启**的多轮对话示例。

## 先做实验：模型本身没有记忆

两段代码，看区别。

```ts
import "dotenv/config";
import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage } from "@langchain/core/messages";

const llm = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: process.env.DEEPSEEK_API_KEY!,
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0.2,
});

// 第一次调用
console.log((await llm.invoke([new HumanMessage("我叫小林，目标岗位是后端开发。")])).text);

// 第二次调用：全新的消息列表，只有这一句
console.log((await llm.invoke([new HumanMessage("我叫什么？目标岗位是什么？")])).text);
```

第二次的回答大概率是：「抱歉，我不知道你的名字，也没有你目标岗位的信息。」

这不是模型记性差，而是它压根没收到第一次的内容。模型是无状态的函数：给它什么上下文，它就在什么上下文里回答。**所谓「记忆」，都是应用层替它记的。**

现在换成 Agent，加上 checkpointer 和 `thread_id`：

```ts
import { createAgent } from "langchain";
import { MemorySaver } from "@langchain/langgraph";

const agent = createAgent({
  model: llm,
  tools: [],
  systemPrompt: "你是 AI 面试教练，回答简洁。",
  checkpointer: new MemorySaver(),
});

const config = { configurable: { thread_id: "s_demo_001" } };

await agent.invoke(
  { messages: [{ role: "user", content: "我叫小林，目标岗位是后端开发。" }] },
  config,
);
const resp = await agent.invoke(
  { messages: [{ role: "user", content: "我叫什么？目标岗位是什么？" }] },
  config,
);
console.log(resp.messages.at(-1)!.text);
```

这次能答出来：「你叫小林，目标是后端开发岗位。」

注意第二次 `invoke` 的输入里，**只有新的那一句用户消息**。历史是 checkpointer 根据 `thread_id` 自动接上的。同一个 `thread_id`，历史就续上；换一个 `thread_id`，就是另一条独立的对话线。

PS：`MemorySaver` 是 `@langchain/langgraph` 内置的实现，数据存在进程内存里，脚本一退出就没了。它的定位是开发和测试，不要拿它去做「重启恢复」的验收。

## 三个词：thread、checkpoint、config

LangGraph 的持久化概念就三个词，先把它们掰开。

**thread（线程）**：一条对话线，用 `thread_id` 标识。你可以把它想成微信里的一个聊天窗口。面试教练里，一个 `session_id` 就对应一个 `thread_id`，一场模拟面试 = 一条 thread。

**checkpoint（检查点）**：图的**状态快照**。LangGraph 的执行是分步的，每一步叫一个 super-step——对 `createAgent` 来说，一次模型节点执行是一步，一次工具节点执行也是一步。每走完一步，checkpointer 就把当前的完整状态（主要是 `messages`，还有你自定义的 state 字段）存一份快照，带上一个按时间递增的 `checkpoint_id`（ULID 格式，字典序就是时间序）。同一个 thread 的所有 checkpoint 串成一条链，每个 checkpoint 记着它的 `parent` 是谁。

**config**：定位器，形如：

```ts
{ configurable: { thread_id: "s_demo_001" } }
```

- 只给 `thread_id`：读这个 thread **最新**的 checkpoint，接着往下跑；
- 再给一个 `checkpoint_id`：定位到**历史某一份**快照，用来查看、重放或分叉。

一句话串起来：**checkpointer 每个 super-step 给 thread 拍一张存档照，config 负责告诉它「读哪条线、哪张照」。**

```text
thread_id = "s_demo_001"

第 1 轮：  用户消息 ──▶ [model] ──▶ 回复
                        │ ckpt#1     │ ckpt#2
第 2 轮：  用户消息 ──▶ 读最新 ckpt#2，拼出 [u1, a1, u2] ──▶ [model] ──▶ 回复
                                          │ ckpt#3                     │ ckpt#4
第 3 轮：  读最新 ckpt#4，拼出 [u1, a1, u2, a2, u3] ──▶ ...
```

这里有个特别值得说的细节：**checkpoint 是按 super-step 存的，不是「按轮」存的**。一轮对话里如果有工具调用，会产生多张快照：模型决定调工具（ckpt A）→ 工具返回（ckpt B）→ 模型给最终回答（ckpt C）。这带来两个好处：

1. **失败可恢复**：工具节点挂了，从上一个成功的 checkpoint 重跑，不用从头来；
2. **可回溯**：每一张快照都能单独拿出来看，Messages 是怎么一步步长起来的，一目了然。

坏处也有：长对话的 checkpoint 数量涨得很快。这也是 6.3 要讲压缩的原因之一——不仅 prompt 要省，存档也得瘦身。

## checkpointer 怎么选

LangChain / LangGraph 官方给了好几种实现，JS 版常用的三个：

| 实现 | 依赖包 | 数据放哪 | 适用场景 | 注意 |
| --- | --- | --- | --- | --- |
| `MemorySaver` | 内置 `@langchain/langgraph` | 进程内存 | 单测、临时脚本、快速验证 | 进程退出即丢，不能做重启恢复 |
| `SqliteSaver` | `@langchain/langgraph-checkpoint-sqlite`（底层用 `better-sqlite3`） | 本地 `.db` 文件 | 本地 demo、单体小服务、桌面应用 | 多进程并发写同一文件容易锁；JS 版是同步驱动，不用操心「连接跨线程」 |
| `PostgresSaver` | `@langchain/langgraph-checkpoint-postgres`（底层用 `pg`） | PostgreSQL | 生产环境、多实例部署 | 需要先 `await checkpointer.setup()` 建表；建议用连接池 |

安装命令：

```bash
npm install @langchain/langgraph-checkpoint-sqlite @langchain/langgraph-checkpoint-postgres
```

Postgres 的用法看一眼就行，写法是固定的：

```ts
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";

const DB_URI = "postgresql://postgres:postgres@localhost:5432/postgres?sslmode=disable";
const checkpointer = PostgresSaver.fromConnString(DB_URI);
await checkpointer.setup(); // 首次使用建表
const pgAgent = createAgent({ model: llm, tools: [], checkpointer });
await pgAgent.invoke(
  { messages: [{ role: "user", content: "你好" }] },
  { configurable: { thread_id: "s_pg_001" } },
);
await checkpointer.end(); // 用完关掉连接池
```

选型的原则很简单：**开发用内存，单机用 SQLite，线上用 Postgres**。别在 demo 阶段就上 Postgres 折腾环境，也别拿 `MemorySaver` 上生产。

## 实战：多轮对话 + 重启恢复

咱们写一个 `lesson-02-demo.ts`，用 SQLite 存 checkpoint。它有两个子命令：

- `run-a`：新开一场面试，聊两轮，然后退出进程；
- `resume`：**新进程**，用同一个 `thread_id` 继续聊，看它记不记得。

```ts
// lesson-02-demo.ts
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { createAgent } from "langchain";
import { ChatOpenAI } from "@langchain/openai";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import type { BaseMessage } from "@langchain/core/messages";

const DB_PATH = "checkpoints.db";
const THREAD_ID = "s_demo_001";

const SYSTEM_PROMPT =
  "你是 AI 面试教练，正在给候选人做后端开发岗的模拟面试。" +
  "开场先简短确认候选人背景（在职/在校、年限、技术栈），然后开始出第一道题。" +
  "每次只问一个问题，语气自然，不要长篇大论。";

function buildAgent() {
  const llm = new ChatOpenAI({
    model: "deepseek-chat",
    apiKey: process.env.DEEPSEEK_API_KEY!,
    configuration: { baseURL: "https://api.deepseek.com" },
    temperature: 0.3,
  });
  // better-sqlite3 是同步驱动：传一个文件路径就能建好 saver，不用自己管连接和线程参数
  const checkpointer = SqliteSaver.fromConnString(DB_PATH);
  const agent = createAgent({
    model: llm,
    tools: [],
    systemPrompt: SYSTEM_PROMPT,
    checkpointer,
  });
  return { agent, checkpointer };
}

type CoachAgent = ReturnType<typeof buildAgent>["agent"];

async function chat(agent: CoachAgent, threadId: string, userText: string): Promise<string> {
  const config = { configurable: { thread_id: threadId } };
  const result = await agent.invoke({ messages: [{ role: "user", content: userText }] }, config);
  return result.messages.at(-1)!.text;
}

async function cmdRunA(agent: CoachAgent) {
  console.log(`[启动] db=${DB_PATH} thread=${THREAD_ID}（新会话）`);
  for (const text of [
    "你好，我在准备 6 月的后端开发面试，我叫小林。",
    "我在职，两年经验，主要写 Python 和 FastAPI，也用过 MySQL 和 Redis。",
  ]) {
    const reply = await chat(agent, THREAD_ID, text);
    console.log(`你> ${text}\n教练> ${reply}\n`);
  }
  console.log("[退出] 进程结束，但历史已写进 checkpoints.db，下次可以接着聊。");
}

async function cmdResume(agent: CoachAgent) {
  // 先看看这个 thread 已经存了什么（getState / getStateHistory 在 agent.graph 上）
  const config = { configurable: { thread_id: THREAD_ID } };
  const snapshot = await agent.graph.getState(config);
  const msgs = (snapshot.values.messages ?? []) as BaseMessage[];
  console.log(
    `[恢复] db=${DB_PATH} thread=${THREAD_ID} 已有 ${msgs.length} 条消息，step=${snapshot.metadata?.step}`,
  );
  console.log(`[恢复] 最后一条历史：${msgs.at(-1)?.text.slice(0, 40)}...\n`);

  let reply = await chat(agent, THREAD_ID, "我叫什么？在面什么岗位？我刚才跟你说了哪些背景？");
  console.log(`你> 我叫什么？在面什么岗位？我刚才跟你说了哪些背景？\n教练> ${reply}\n`);

  // 再问一个需要连续性的问题
  reply = await chat(agent, THREAD_ID, "好，那我们直接开始第一题吧。");
  console.log(`你> 好，那我们直接开始第一题吧。\n教练> ${reply}`);
}

// 第一个位置参数就是子命令：run-a / resume / new
const { positionals } = parseArgs({ allowPositionals: true });
const cmd = positionals[0];
if (!cmd || !["run-a", "resume", "new"].includes(cmd)) {
  console.error("用法: npx tsx lesson-02-demo.ts <run-a|resume|new>");
  process.exit(1);
}

const { agent } = buildAgent();
if (cmd === "run-a") {
  await cmdRunA(agent);
} else if (cmd === "resume") {
  await cmdResume(agent);
} else if (cmd === "new") {
  // 用全新的 thread_id 开一场新面试
  const newId = `s_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  console.log(`[新会话] thread=${newId}`);
  console.log(await chat(agent, newId, "你好，我想做一次后端开发模拟面试。"));
}
```

先跑第一段：

```bash
npx tsx lesson-02-demo.ts run-a
```

预期输出（模型的措辞会有差异，看结构就行）：

```text
[启动] db=checkpoints.db thread=s_demo_001（新会话）
你> 你好，我在准备 6 月的后端开发面试，我叫小林。
教练> 好的小林，先确认一下：你现在是在职还是在校？工作或项目经验大概多久？主要技术栈是什么？

你> 我在职，两年经验，主要写 Python 和 FastAPI，也用过 MySQL 和 Redis。
教练> 了解了。那咱们从数据库开始。第一题：有一张 orders 表，……
[退出] 进程结束，但历史已写进 checkpoints.db，下次可以接着聊。
```

然后**关掉终端，重新开一个**，跑：

```bash
npx tsx lesson-02-demo.ts resume
```

预期现象：

```text
[恢复] db=checkpoints.db thread=s_demo_001 已有 4 条消息，step=2
[恢复] 最后一条历史：了解了。那咱们从数据库开始。第一题：有一张 orders 表，……

你> 我叫什么？在面什么岗位？我刚才跟你说了哪些背景？
教练> 你叫小林，目标是 6 月的后端开发面试；你在职，两年经验，主要写 Python 和 FastAPI，也用过 MySQL 和 Redis。我们刚准备开始第一道数据库题。

你> 好，那我们直接开始第一题吧。
教练> 好的，第一题：……
```

看到没？**进程换了、内存清空了，对话却接上了**。这就是 checkpointer 的价值：它把「会话状态」从进程内存里搬到了数据库里。

再试试 `new` 子命令：它会生成一个全新的 `thread_id`。这时候你问「我叫什么」，教练立马不认识了——不同 thread 之间是隔离的。这个隔离特性很重要，面试教练里，「上一场面试」和「这一场面试」天然就该是两个 thread，互不污染；跨会话的记忆要靠 6.4 的 Store，而不是靠把历史硬接在一起。

## 检查点里到底存了什么

上面用到了 `await agent.graph.getState(config)`。这个方法是排查会话问题的第一把螺丝刀。它返回一个 `StateSnapshot`，几个常用字段：

| 字段 | 含义 | 怎么用 |
| --- | --- | --- |
| `values` | 该快照的状态，主要是 `messages` 列表 | 看历史消息条数、最后一条内容 |
| `next` | 下一步要执行的节点，是个字符串数组；`[]` 表示已经跑完 | 判断是不是停在了中间 |
| `config` | 这份快照对应的完整 config（含 `checkpoint_id`） | 分叉、回放、精确定位 |
| `metadata` | 执行元信息：`step`、`source`（input/loop/update/fork）、`parents` | 看这是第几步存的、是不是分叉出来的 |
| `createdAt` | 快照生成时间（ISO 字符串） | 排查「这轮怎么这么久」 |
| `tasks` | 待执行任务（中断时有用） | 人工审核场景 |

PS：JS 版的 `createAgent` 返回的是 `ReactAgent` 实例，`getState` / `getStateHistory` / `updateState` 在运行时确实存在（内部转发给编译好的图），但类型声明里标成了 `@internal`、返回 `never`，官方说它们「不属于 createAgent 的公开 API」。所以本章统一走公开的 `agent.graph.getState(...)` 这条路——`agent.graph` 是 `ReactAgent` 的 getter，拿到的就是那张编译好的 LangGraph 图，三个方法名和参数都和图上的一致。

看历史快照用 `agent.graph.getStateHistory(config)`，返回的是异步迭代器，**从新到旧**：

```ts
const config = { configurable: { thread_id: "s_demo_001" } };
for await (const snap of agent.graph.getStateHistory(config)) {
  const msgs = (snap.values.messages ?? []) as BaseMessage[];
  const last = msgs.at(-1);
  const shown = last ? JSON.stringify(last.text.slice(0, 24)) : '""';
  console.log(
    `step=${snap.metadata?.step} ` +
      `next=[${snap.next.join(", ")}] ` +
      `msgs=${msgs.length} ` +
      `last=${last ? last.constructor.name : null}: ${shown} ` +
      `ckpt=${String(snap.config.configurable?.checkpoint_id ?? "").slice(-6)}`,
  );
}
```

大概长这样（数字是演示用的）：

```text
step=4 next=[] msgs=4 last=AIMessage: "了解了。那咱们从数据库开始。第一题：……" ckpt=a91f02
step=3 next=[model_request] msgs=3 last=HumanMessage: "我在职，两年经验，主要写 Python 和 …" ckpt=88c7d1
step=2 next=[] msgs=2 last=AIMessage: "好的小林，先确认一下：你现在是在职还…" ckpt=7b3e55
step=1 next=[model_request] msgs=1 last=HumanMessage: "你好，我在准备 6 月的后端开发面试…" ckpt=6a2c10
step=0 next=[__start__] msgs=0 last=null: "" ckpt=5f01aa
```

每一轮输入存一个 checkpoint（`next` 里还有下一步），模型回复完再存一个 checkpoint（`next=[]` 表示跑完了）。注意 `source` 字段是 `input` 的，说明这条快照是在收到新输入时产生的。

### 怎么列出所有会话

`getState(config)` 只能查某一条 thread。要列「这个用户有哪些会话」，有两个办法。

**办法一：翻 checkpointer。** 传一个空的 config `{}` 给 `checkpointer.list`，它会列出所有 thread 的 checkpoint（JS 版这里不能像 Python 版那样传空值，直接传 `{}`，否则会报 `TypeError`）：

```ts
const seen = new Map<string, any>();
for await (const ckpt of checkpointer.list({})) {
  const tid = String(ckpt.config.configurable?.thread_id);
  if (!seen.has(tid)) seen.set(tid, ckpt); // 第一个遇到的是该 thread 最新的快照
}
console.log(`共 ${seen.size} 个会话`);
for (const [tid, ckpt] of seen) {
  console.log(tid, "消息数:", (ckpt.checkpoint.channel_values?.messages ?? []).length);
}
```

这段能跑通，但生产里不推荐依赖它：它没法按 `user_id` 过滤、没法按时间排序、也没法记录「这场面试得了多少分、状态是进行中还是已结束」。这些是**业务元数据**，应该放在自己的业务表里。

**办法二：自己维护一张 sessions 表。** 这是 6.9 实战会用的方案：SQLite（或 Postgres）里一张 `sessions` 表存 `session_id / user_id / role / mode / status / started_at / ended_at / score`，checkpoint 表只管状态。两边通过 `session_id == thread_id` 对上号。列表页查业务表，续聊时拿 `session_id` 去拼 config，各司其职。

## 分支、回滚与改状态

checkpoint 存了每一份快照，自然就能干些「时光机」的事。面试教练里有两个实际诉求：

1. 用户说「刚才那题出偏了，我想回到第一题重来」；
2. 用户说「我上一句说错了，我其实面的是后端不是算法」。

### 从历史快照分叉

做法是：从 `getStateHistory` 里挑一个目标快照，把它的 `checkpoint_id` 塞进 config，再带**新输入**调 `invoke`。新输入会从这个点往下走，形成一条新分支，旧分支的快照仍然留在历史里。

```ts
const config = { configurable: { thread_id: "s_demo_001" } };
const history = [];
for await (const snap of agent.graph.getStateHistory(config)) {
  history.push(snap);
}

// 找到「第一题出完、还没回答」的那份快照（示例：按 step 或按内容找）
const target = history.find((s) => {
  const msgs = (s.values.messages ?? []) as BaseMessage[];
  return msgs.at(-1)?.text.includes("第一题") ?? false;
})!;

const forkConfig = {
  configurable: {
    thread_id: "s_demo_001",
    checkpoint_id: target.config.configurable?.checkpoint_id,
  },
};
const result = await agent.invoke(
  { messages: [{ role: "user", content: "这道题出偏了，换一道更基础的索引题。" }] },
  forkConfig,
);
console.log(result.messages.at(-1)!.text);
```

分叉之后，这个 thread 的「最新快照」就变成了新分支上的最新一张，它的 `metadata.source` 会是 `fork`（或 `update`，视版本而定），`metadata.parents` 里指向你选的那张。

PS：分叉不会把旧历史删掉。`getStateHistory` 仍然能看到分叉前的那条线，它们的 `parentConfig` 关系不同。这一点对排查「用户说教练乱出题，到底在哪一步歪了」特别有用。

### 用 updateState 改状态

如果想把某个快照上的状态直接改掉（不经过模型），用 `agent.graph.updateState`：

```ts
await agent.graph.updateState(
  {
    configurable: {
      thread_id: "s_demo_001",
      checkpoint_id: target.config.configurable?.checkpoint_id,
    },
  },
  { messages: [{ role: "user", content: "更正：我面的是后端开发岗，不是算法岗。" }] },
  "model_request", // 第三个参数 asNode：这一步是谁写的
);
```

第三个参数 `asNode` 告诉图「这一步是谁写的」，它会决定接下来往哪个分支走。对 `createAgent` 编出来的图来说，常见节点名是 `model_request` 和 `tools`（JS 版模型节点的名字是 `model_request`，和 Python 版的 `model` 不同，别写错）。改消息的时候要自己保证序列合法——比如别把一条带 `tool_calls` 的 `AIMessage` 留下、却把对应的 `ToolMessage` 删了，模型下一轮会直接报错。

这个能力先记住，6.3 里咱们还会用它往状态里塞摘要。日常开发里，`updateState` 更多的是做「人工纠偏」：运营发现某个会话被用户带偏了，手动改一条状态再继续。

## 删除会话与数据保留

会话删除在实际项目里肯定会遇到：用户点了「删除这次面试」，或者合规要求定期清理。

思路分两层：

- **业务表**：`DELETE FROM sessions WHERE session_id = ? AND user_id = ?`（一定带 `user_id`，防止越权删别人的）。
- **checkpoint 表**：按 `thread_id` 删。JS 版最省事的做法是直接调 saver 自带的 `await checkpointer.deleteThread("s_demo_001")`，SQLite 和 Postgres 的 saver 都有这个方法；想手动删也行，SQLite 里表名可以查 `sqlite_master`（`SELECT name FROM sqlite_master WHERE type='table';`），通常是 `checkpoints` 和 `writes`：

```sql
DELETE FROM checkpoints WHERE thread_id = 's_demo_001';
DELETE FROM writes      WHERE thread_id = 's_demo_001';
```

Postgres 里对应 `checkpoints`、`checkpoint_blobs`、`checkpoint_writes` 三张表（还有迁移表不用动），都是按 `thread_id` 删——`PostgresSaver.deleteThread` 内部也是把这三张表一起清掉。

如果不想物理删，也可以做「逻辑删除」：业务表标记 `deleted_at`，读取时过滤掉；后台任务过 30 天再物理删。这个取舍 6.6 讲长期记忆的遗忘时会再聊一遍。

## 常见坑

- **`invoke` 忘了传 `thread_id`**：接了 checkpointer 却连 `configurable` 都不给，会直接抛 `Error: Checkpointer requires one or more of the following "configurable" keys: "thread_id", "checkpoint_ns", "checkpoint_id"`；给了 `configurable` 却没 `thread_id`，历史不会按 thread 隔离，记忆同样失效。很多人第一次接 checkpointer 都栽在这。
- **拿 `user_id` 当 `thread_id`**：一个用户会有很多场面试，全塞进一个 thread，历史越滚越长，也没法「重新开始」。正确做法：**一个会话一个 `thread_id`，`user_id` 放 context 和 Store 的 namespace**。
- **以为 `MemorySaver` 能持久化**：换个进程就没了。做重启恢复的验证，必须用 `SqliteSaver` 或 `PostgresSaver`。
- **SQLite 并发写**：JS 版底层是 `better-sqlite3`（同步 API），一个连接就够用，没有 Python 的 sqlite3 那种「连接跨线程」的检查要关；但多个进程/实例同时写同一个 `.db` 文件依然容易 `SQLITE_BUSY`，并发高的服务直接上 Postgres。
- **同一 thread 并发写**：两个请求同时往一个 `thread_id` 里塞消息，会出现「我以为你还没写完」的错乱。业务上加个简单的会话锁，或者前端把输入框禁用，别让一个会话并发跑。
- **把不可序列化的东西放进 state**：数据库连接、HTTP client 塞进自定义状态字段，checkpoint 序列化时会直接报错。连接和密钥放 `context`（第 5 章讲过），别放 state。
- **会话永不清**：长期运行的系统，checkpoint 表会膨胀到几个 G。要有保留策略：结束的会话保留 N 天，或把旧 checkpoint 归档。

## 本节小结

- 模型无状态，Agent 的短期记忆来自把状态持久化进 checkpointer，并按 `{ configurable: { thread_id: ... } }` 取回。
- checkpointer 在每个 super-step 保存一份状态快照（`StateSnapshot`），同一个 thread 的快照带 `checkpoint_id` 串成链，支持失败恢复、查看历史、分叉与回滚。
- 选型口诀：开发用 `MemorySaver`，单机 demo 用 `SqliteSaver`（JS 版是同步驱动，没有「连接跨线程」这个坑），生产用 `PostgresSaver`（先 `await checkpointer.setup()`）。
- 状态查询统一走 `agent.graph`：`agent.graph.getState(config)` 看最新状态（`values`/`next`/`config`/`metadata`）；`agent.graph.getStateHistory(config)` 从新到旧列快照；`checkpointer.list({})` 能翻出所有 thread，但生产建议自建 `sessions` 业务表。
- 分叉是在 config 里加上目标快照的 `checkpoint_id` 再带新输入 invoke；`agent.graph.updateState(config, values, asNode)` 可以直接改某个快照的状态，改消息时要保证 tool call 与 tool 结果配对。
- 一个会话一个 `thread_id`，`user_id` 不要复用成 `thread_id`；跨会话的画像和薄弱点，下一节之后再交给 Store。
