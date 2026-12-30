# 6.4 Agent 长期记忆：Store、用户画像与跨会话保存
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

上一节收尾的时候我留了句话：换个 `thread_id`，教练立马不认识你了。

咱们现在就把它跑一遍，证明这不是吓唬你：

```ts
// 在 lesson-02 的基础上，换一个新 thread
await chat(agent, "s_demo_001", "我叫小林，目标岗位是后端开发。"); // 旧会话里说过
console.log(await chat(agent, "s_demo_002", "我叫什么？目标岗位是什么？"));
```

结果会答「抱歉，我还不知道你的名字和岗位」。

原因很简单：**checkpointer 管的是「这一条 thread 的对话状态」，它的隔离粒度是 thread，不是用户。** 面试教练的真实使用场景是：用户今天练一场，明天练一场，后天复盘一场——每一场都应该是独立的 thread（否则上下文会爆炸、也没法单独删掉某一场），但教练对「这个人」的认识应该一直保留。

这就是长期记忆要干的事。LangGraph 给的载体叫 **Store**，在 LangChain 1.x 里通过 `createAgent({ store })` 接进来。这一节咱们把它拆开：Store 是什么、namespace 怎么设计、用户画像怎么存、跨会话怎么加载，以及一个能跑起来的「记住偏好并在下一次对话使用」的完整例子。

## Store 的三件套：namespace、key、value

把 Store 想成一个**带层级的 JSON 文档库**：

```text
namespace（字符串数组，像文件夹）           key（像文件名）        value（JSON 对象）
["interview_coach", "u_1001", "profile"]   "profile"          {"name": "小林", "target_role": "后端开发", ...}
["interview_coach", "u_1001", "memories"]  "m_001"            {"type": "weakness", "key": "weakness:sql_index", ...}
["interview_coach", "u_1001", "memories"]  "m_002"            {"type": "preference", "key": "preference:answer_style", ...}
["interview_coach", "u_1001", "sessions"]  "s_20261218"       {"mode": "mock", "summary": "...", "score": 5.2}
```

和 checkpointer 对比一下，你就知道为什么要两套东西：

| 维度 | Checkpointer | Store |
| --- | --- | --- |
| 作用域 | 单个 thread | 跨 thread、跨会话 |
| 数据 | 图的状态快照（主要是 `messages`） | 任意 JSON 文档，自己定 schema |
| 组织方式 | `thread_id` → 一串 `checkpoint_id` | `namespace` → `key` → `value` |
| 谁维护结构 | 框架按图的 channel 自动存 | 你自己定，类 Redis / 文档库 |
| 典型用途 | 会话恢复、回滚、人工审核 | 用户画像、偏好、薄弱点、历史会话记录 |

一句话：**checkpointer 记「这一场聊到哪了」，Store 记「这个人是谁、发生过什么」。** 两套一起用，才是完整的记忆。

Store 的常用 API 就六个（JS 版全是异步方法，别忘了 `await`）：

| 方法 | 作用 | 说明 |
| --- | --- | --- |
| `await store.put(namespace, key, value)` | 写入/覆盖一份文档 | `value` 必须是 JSON 可序列化的普通对象；用 Zod 解析出来的画像本身就是普通对象，直接传 |
| `await store.get(namespace, key)` | 精确取一份 | 不存在返回 `null`；返回 `Item`，内容在 `.value` |
| `await store.search(namespacePrefix, { query, filter, limit, offset })` | 列/搜 | 不传 `query` 时按 namespace 前缀列；传 `query` 需要配置语义索引 |
| `await store.delete(namespace, key)` | 删除一份 | 后续 6.6 的「遗忘」会大量用到 |
| `await store.listNamespaces({ prefix, suffix, maxDepth, limit })` | 列出有哪些 namespace | 做后台清理、审计时有用 |
| `store.search(...)` 的 `filter` | 按 value 字段等值过滤 | 例如 `filter: { type: "weakness" }` |

有四个行为细节必须记住，不然踩坑了不知道为啥：

1. **namespace 是字符串数组，按前缀匹配**。`store.search(["interview_coach", "u_1001"])` 会把该用户的 profile、memories、sessions 全列出来；`store.search(["interview_coach"])` 则会把**所有用户**的数据都列出来——用户侧的接口绝对不能这么查。
2. **`search` 结果超过 `limit` 会被静默截断**，没有「还有更多」的信号。默认 `limit=10`，记忆多的用户一定要显式传大一点，或者分页。
3. **排序依赖后端**。`InMemoryStore` 按插入顺序返回（最新的在最后）；`PostgresStore` 无 `query` 时按 `updated_at` 倒序（最新的在前）。别依赖返回顺序，要排序自己按 `item.updatedAt` 排。
4. **`Item` 的字段**：`key`、`value`、`namespace`、`createdAt`、`updatedAt`（后两个是 `Date` 对象）；配置了语义搜索且传了 `query` 时还会带 `score`。

## namespace 设计：把「这是谁的记忆」写进路径里

面试教练的 namespace 约定如下（后面 6.9–6.11 的代码都按这个来）：

```ts
export const APP = "interview_coach";

export const profileNs = (userId: string): string[] => [APP, userId, "profile"];
export const memoryNs = (userId: string): string[] => [APP, userId, "memories"];
export const sessionNs = (userId: string): string[] => [APP, userId, "sessions"];
export const questionNs = (role: string): string[] => [APP, "question_bank", role];
```

为什么把 `user_id` 放进 namespace，而不是只放在 value 的字段里？三个理由：

- **隔离是结构性的**：读取永远从 `["interview_coach", 当前登录用户]` 开始，A 用户的数据物理上就不在 B 的检索路径里。就算代码写错，也很难串。
- **权限校验有抓手**：所有写操作都用 `runtime.context.user_id` 拼 namespace，而不是用模型传进来的参数。模型想写别人的记忆？它连那个路径都拼不出来。
- **前缀检索方便**：列「我这个用户的所有记忆」很自然；全局题库放在 `["interview_coach", "question_bank", role]`，和用户数据天然分开。

PS：注意 `"question_bank"` 这个位置的值是用户 ID 可能出现的地方，你如果拿 `["interview_coach"]` 做前缀扫描，会把题库也扫出来。所以前缀扫描只用于运维，不要用于用户请求路径。

## 用户画像：事实型记忆与摘要型记忆

Store 里存什么？咱们在 6.1 定了两个模型：`UserProfile` 和 `MemoryItem`。它们其实代表两种不同形态的记忆。

| | 事实型记忆 | 摘要型记忆 |
| --- | --- | --- |
| 长什么样 | 结构化字段：`target_role="后端开发"`、`target_city="上海"` | 一段叙述：「联合索引最左前缀反复说反，建议先复述索引列顺序再练 3 题」 |
| 存哪 | `profile` 这一份文档 | `memories` 下一条条 `MemoryItem` |
| 怎么更新 | 直接覆盖字段 | 重写、合并、或替代旧条目 |
| 冲突好判定吗 | 好，一个字段只能有一个当前值 | 不好，两条都在说「SQL 索引」，得靠 key 或相似度 |
| 适合干什么 | 每轮拼进 system prompt（便宜、稳定） | 召回、引用、追证据、做复测 |
| 典型字段 | 姓名、岗位、城市、年限、技术栈、薄弱点标签、偏好 | 薄弱点证据、情景记录、纠正记录、强项 |

我的经验是**两者都要，而且要联动**。画像相当于一份「物化视图」：从一堆记忆里提炼出当前值，用的时候 150–300 token 就能把这个人说清楚，不用每轮去搜。记忆条目则保留「为什么这么认为」：哪场面试、哪道题、当时怎么答的。将来用户说「我 SQL 不弱啊」，你能拿出证据来，也能改。

联动靠 `key`：`MemoryItem.key = "goal:target_role"` 对应 `profile.target_role`；`"weakness:sql_index"` 对应 `profile.weak_tags` 里的 `"sql_index"`。6.6 的 `MemoryManager` 和 6.10 的写入流程会负责让它们保持一致。

## 跨会话加载：把画像读进 system prompt

接法有三种，各有各的位置：

| 位置 | 写法 | 适合 | 注意 |
| --- | --- | --- | --- |
| 创建 Agent 时写死 | `systemPrompt: buildPrompt(profile)` | 每个用户建一个 agent，或一次请求建一次 | 画像变了要重建；多用户服务里不划算 |
| 工具里读写 | `runtime.store` | 模型主动「记住这个」、查自己的资料 | 依赖模型判断，模型不调工具你就拿不到 |
| 中间件动态读 | `dynamicSystemPromptMiddleware` 的回调里读 `runtime.store` | 开场自动带上画像、每轮自动注入 | 每次模型调用都会读一次（本地/内存很快） |

推荐组合：**动态 system prompt 中间件负责「读画像」，工具负责「模型主动写」，会话结束的收尾脚本负责「批量提取写」**（6.10 细讲）。工具是「保险」，不能当唯一通道。

下面是可运行的完整例子：`lesson-04-store.ts`。场景是——会话 A 里用户说了自己的情况，教练用工具记住；会话 B 换了新 thread，教练开场就把画像带上了。

```ts
// lesson-04-store.ts
import "dotenv/config";
import { z } from "zod";

import { createAgent, dynamicSystemPromptMiddleware } from "langchain";
import { tool, type ToolRuntime } from "@langchain/core/tools";
import type { AIMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import { MemorySaver, InMemoryStore, type BaseStore } from "@langchain/langgraph";

import { UserProfileSchema, utcNow, type UserProfile } from "./models";

const APP = "interview_coach";

const profileNs = (userId: string): string[] => [APP, userId, "profile"];
const memoryNs = (userId: string): string[] => [APP, userId, "memories"];

// 身份信息走运行时上下文：只信调用方传进来的，不信模型
const contextSchema = z.object({
  user_id: z.string(),
});
type CoachContext = z.infer<typeof contextSchema>;

async function loadProfile(st: BaseStore, userId: string): Promise<UserProfile> {
  const item = await st.get(profileNs(userId), "profile");
  return item ? UserProfileSchema.parse(item.value) : UserProfileSchema.parse({ user_id: userId });
}

async function saveProfile(st: BaseStore, profile: UserProfile): Promise<void> {
  profile.updated_at = utcNow();
  await st.put(profileNs(profile.user_id), "profile", profile);
}

const rememberFact = tool(
  async ({ field, value }, runtime: ToolRuntime<unknown, CoachContext>) => {
    // 运行时 runtime.store 是 LangGraph 的 Store（有 put/get/search），
    // 但 ToolRuntime 的类型标的是 core 的 BaseStore，这里转一下类型再用
    const st = runtime.store as unknown as BaseStore | null;
    if (!st) throw new Error("agent 没有配置 store，无法写入画像");
    const uid = runtime.context.user_id; // 身份只信 context，不信模型
    const profile = await loadProfile(st, uid);
    if (field === "years_of_experience") {
      profile.years_of_experience = Number(value);
    } else {
      profile[field] = value;
    }
    await saveProfile(st, profile);
    return `已记住 ${field} = ${value}`;
  },
  {
    name: "remember_fact",
    description: "记住候选人的一条稳定信息。当用户明确说出姓名、目标岗位、目标城市或工作年限时调用。",
    schema: z.object({
      field: z.enum(["name", "target_role", "target_city", "years_of_experience"]).describe("要记住的字段"),
      value: z.string().describe("字段值，例如 小林 / 后端开发 / 上海 / 2"),
    }),
  },
);

// 每次调模型前，从 Store 读画像拼进 system prompt
const coachPrompt = dynamicSystemPromptMiddleware<CoachContext>(async (_state, runtime) => {
  const st = runtime.store;
  if (!st) throw new Error("agent 没有配置 store，无法加载画像");
  const profile = await loadProfile(st, runtime.context.user_id);

  const known: string[] = [];
  if (profile.name) known.push(`姓名：${profile.name}`);
  if (profile.target_role) known.push(`目标岗位：${profile.target_role}`);
  if (profile.target_city) known.push(`目标城市：${profile.target_city}`);
  if (profile.years_of_experience) known.push(`工作年限：${profile.years_of_experience} 年`);
  if (profile.preferences["answer_style"]) {
    known.push(`点评偏好：${profile.preferences["answer_style"]}`);
  }
  const block = known.length > 0 ? known.join("；") : "暂无长期记忆，需要先了解候选人背景。";

  return `你是 AI 面试教练，正在做后端开发岗模拟面试。
【已知的用户画像】${block}
规则：
1. 画像里已经有的信息，不要再问一遍，直接使用。
2. 用户主动说出姓名、目标岗位、目标城市、工作年限时，调用 remember_fact 记住。
3. 每次只问一个问题；点评先给结论再展开。`;
});

const llm = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: process.env.DEEPSEEK_API_KEY!,
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0.3,
});
const store = new InMemoryStore();
const checkpointer = new MemorySaver();

const agent = createAgent({
  model: llm,
  tools: [rememberFact],
  middleware: [coachPrompt],
  checkpointer,
  store,
  contextSchema,
});

const ctx: CoachContext = { user_id: "u_1001" };

// ---------- 会话 A：新的 thread ----------
console.log("=== 会话 A（thread=s_a）===");
let r = await agent.invoke(
  {
    messages: [
      { role: "user", content: "你好，我叫小林，在准备后端开发面试，目标城市上海，工作两年了。" },
    ],
  },
  { configurable: { thread_id: "s_a" }, context: ctx },
);
console.log("教练>", r.messages.at(-1)!.text);

// 打印这一轮模型有没有调工具
const called = r.messages.flatMap((m) => ((m as AIMessage).tool_calls ?? []).map((tc) => tc.name));
console.log("本轮工具调用:", called);

// 兜底：个别模型可能没调工具，这里保证后续演示能进行
if ((await store.get(profileNs("u_1001"), "profile")) === null) {
  console.log("[兜底] 模型未调用 remember_fact，脚本代为写入");
  await saveProfile(
    store,
    UserProfileSchema.parse({
      user_id: "u_1001",
      name: "小林",
      target_role: "后端开发",
      target_city: "上海",
      years_of_experience: 2,
    }),
  );
}
for (const item of await store.search([APP, "u_1001"])) {
  console.log("  store 条目:", item.namespace, item.key, "→", JSON.stringify(item.value).slice(0, 80));
}

// ---------- 会话 B：另一个新 thread，同一个 user ----------
console.log("\n=== 会话 B（thread=s_b，全新会话）===");
r = await agent.invoke(
  { messages: [{ role: "user", content: "我们又见面了。你还了解我哪些情况？说给我听听。" }] },
  { configurable: { thread_id: "s_b" }, context: ctx },
);
console.log("教练>", r.messages.at(-1)!.text);

r = await agent.invoke(
  { messages: [{ role: "user", content: "好，那我们今天从数据库第一题开始吧。" }] },
  { configurable: { thread_id: "s_b" }, context: ctx },
);
console.log("教练>", r.messages.at(-1)!.text);
```

预期输出（教练措辞会变，但信息点应该都在）：

```text
=== 会话 A（thread=s_a）===
教练> 小林你好，目标上海、两年经验的后端方向，了解了。那咱们直接开始：第一题，……
本轮工具调用: [ 'remember_fact' ]
  store 条目: [ 'interview_coach', 'u_1001', 'profile' ] profile → {"user_id":"u_1001","name":"小林","target_role":"后端开发","target_city":"上海",...}

=== 会话 B（thread=s_b，全新会话）===
教练> 了解的情况是：你叫小林，目标岗位是后端开发，目标城市上海，工作两年。上次我们刚开始聊数据库，要不要先从索引题接着来？
教练> 好的，第一题：orders 表上有联合索引 (user_id, status, created_at)，……
```

注意 `s_b` 和 `s_a` 是两个互不相干的 thread，checkpointer 里没有任何共同历史。教练能叫出「小林」，**全靠 `coachPrompt` 在每次调用模型前，从 Store 里把 profile 读出来拼进 system prompt**。这就是跨会话记忆的最小闭环。

## 持久化：InMemoryStore 之后呢

`InMemoryStore` 跟 `MemorySaver` 一样，进程退出就没了。生产要持久化，官方给的是 Postgres（JS 版这个实现装在 `@langchain/langgraph-checkpoint-postgres` 的 `store` 子路径下，装包时顺带把 `pg` 带上）：

```ts
import "dotenv/config";
import OpenAI from "openai";
import { createAgent } from "langchain";
import { PostgresStore, type IndexConfig } from "@langchain/langgraph-checkpoint-postgres/store";

// 调你的 embedding 模型，例如 OpenAI 兼容的 embeddings 接口；返回的向量维度要和 dims 对上
const embedClient = new OpenAI({
  apiKey: process.env.EMBEDDING_API_KEY, // 换成你的 embedding 服务密钥
  baseURL: process.env.EMBEDDING_BASE_URL, // 换成你的 embedding 服务地址
});

async function embed(texts: string[]): Promise<number[][]> {
  const resp = await embedClient.embeddings.create({ model: "text-embedding-3-small", input: texts });
  return resp.data.map((d) => d.embedding);
}

const DB_URI = "postgresql://postgres:postgres@localhost:5432/postgres?sslmode=disable";
const store = PostgresStore.fromConnString(DB_URI, {
  index: { dims: 1024, embed } satisfies IndexConfig,
});
await store.setup(); // 首次建表
const pgAgent = createAgent({
  model: llm,
  tools: [rememberFact],
  store,
  checkpointer,
  contextSchema,
});

// 用完关掉连接池
await store.stop();
```

几个要点：

- **`IndexConfig` 是语义搜索的开关**。不配 `index`，`store.search(..., { query: "我喜欢怎么被点评" })` 就不能用（会报错或退化为普通列表）；配了以后，写入的文档会被 embedding 建索引，`search` 返回的 `Item` 会带 `score`。`InMemoryStore` 同样支持语义搜索，本地也能试：`new InMemoryStore({ index: { dims: 1024, embeddings: embedModel } })` —— 注意 `InMemoryStore` 这里的字段名是 `embeddings`，要一个带 `embedDocuments`/`embedQuery` 的对象（比如 `@langchain/openai` 里的 `OpenAIEmbeddings`），而 `PostgresStore` 用的是 `embed` 函数，两者别混。
- **可以只索引某些字段**：`await store.put(ns, key, value, ["content"])` 把第 4 个参数传成字段名数组，就只对 `content` 建向量索引，别把整个 JSON 都嵌进去。
- **官方没有 SQLite 版 Store**。本地想持久化，要么起一个 Postgres（Docker 一行命令），要么自己写一层 JSON 文件/SQLite 适配器。本章的实战为了聚焦记忆逻辑，用 `InMemoryStore` + 可选的 JSON 落盘导出（6.10 会手写一个文件版 Store），不引入额外服务依赖。
- **Store 和 Checkpointer 可以共用一个 Postgres 实例**，但它们是各自独立的表，`setup()` 也要分别调用（`await store.setup()` 和 `await checkpointer.setup()`）。

## 常见坑

- **每次请求新建 agent、每次新建 store**：`new InMemoryStore()` 写在请求处理函数里，那它和内存 Map 没区别。store 和 checkpointer 都应该是进程级的单例（或连接池），在应用启动时创建。
- **用模型给的 user_id 当 namespace**：工具的 schema 里写 `user_id: z.string()`，模型偶尔会填错或被人诱导填别人。身份参数只能从 `runtime.context` 拿（本节 `remember_fact` 干脆不把 `user_id` 暴露给模型）。
- **把整个 profile 的 JSON 原样塞进 prompt**：字段一多就是几百 token，还带一堆 `null`。写一个 `renderProfileBlock(profile)`，只拼有值的、模型用得上的字段。
- **画像存了不更新**：用户换了目标城市，profile 还是旧的。写入路径要统一收敛到 `saveProfile`，并配合 6.6 的冲突处理。
- **把 Store 当消息历史用**：Store 不会参与 `messagesStateReducer` 的消息归并，也不影响 checkpoint。想「恢复对话」还是得靠 checkpointer。
- **`store.search` 忘了 `limit`**：默认 10 条，被静默截断。排查「明明存了 15 条薄弱点只召回 3 条」时，先看 `limit`。
- **往 value 里塞不可序列化对象**：`item.value` 必须是普通 JSON 对象。时间统一用 ISO 字符串（`models.ts` 里的 `utcNow()` 就是干这个的；`Item` 自带的 `createdAt`/`updatedAt` 是 `Date` 对象，别直接塞回 `value`）。

## 本节小结

- checkpointer 按 thread 隔离，换个 thread 就失忆；跨会话的「这个人是谁」要靠 Store（`namespace` → `key` → `value` 的 JSON 文档库），通过 `createAgent({ store })` 接入。
- Store 常用 `put / get / search / delete / listNamespaces`（全是异步，记得 `await`）；namespace 前缀匹配、`search` 的 `limit` 默认 10 且静默截断、排序依赖后端，这三条最容易踩。
- namespace 设计把 `user_id` 写进路径：`["interview_coach", user_id, "profile" | "memories" | "sessions"]`，题库放 `["interview_coach", "question_bank", role]`；身份永远取 `runtime.context.user_id`。
- 画像适合放事实型记忆（结构化字段，每轮 150–300 token 注入），`MemoryItem` 适合放摘要型记忆（证据、建议、情景）；通过 `key` 联动，画像相当于物化视图。
- 加载画像最顺的位置是 `dynamicSystemPromptMiddleware` 的回调里读 `runtime.store`；写入用工具兜底 + 会话结束批量提取。生产用 `PostgresStore`（子路径 `@langchain/langgraph-checkpoint-postgres/store`）+ `IndexConfig` 开语义检索，本章实战为聚焦逻辑用 `InMemoryStore`。
