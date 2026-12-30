# 6.1 Agent Memory 导读：从聊天记录到可用记忆
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

先看一个特别真实的场景。

你做了一个「AI 面试教练」：用户填了目标岗位「后端开发」，跟教练聊了二十多轮，被问过八道题，其中三道都栽在 SQL 联合索引上。教练还贴心地记住了他喜欢「先讲结论再展开」的回答风格。用户很满意，关掉页面，第二天晚上又打开，准备接着练。

结果 Agent 一脸礼貌地说：

> 你好！请问你想面试什么岗位？可以先介绍一下你的背景吗？

用户当场就懵了：昨天不是聊了俩小时吗，怎么全忘了？

问题出在哪？出在你的 Agent **没有记忆**。模型的单次调用是无状态的，它只认识这次请求里 `messages` 列表中的内容；进程一重启、线程一换，什么都没有了。

那怎么补？很多同学的第一反应特别朴素：**把所有聊天记录都存下来，下次全塞进 prompt**。

这个想法，咱们先别急着否定它。短对话里它完全够用，甚至是最稳的方案。但只要对话长起来、用户多起来、会话多起来，它就会变成一个四不像的怪物。这一节咱们就先做个计算，看看「全量塞」为什么撑不住，再理清记忆到底有哪几种、它们怎么流转、以及「记忆」和「RAG」到底是什么关系。最后把本章的主线项目——AI 面试教练——的数据模型定下来。

PS：本章示例统一使用 Node.js 22+、TypeScript（ESM，用 `tsx` 直接运行）、LangChain 1.x + LangGraph 1.x，模型走 DeepSeek 的 OpenAI 兼容接口（`configuration: { baseURL: "https://api.deepseek.com" }`，模型名 `deepseek-chat`）。如果你的版本稍有差异，以 `node_modules` 里对应包的 `.d.ts` 看到的参数为准。

## 做个计算：全量历史到底有多贵

假设一个很克制的场景：system prompt 400 token，用户每轮输入 60 token，教练每轮回答 120 token。这些数字都很保守——真实面试教练里，一道题的参考答案加上点评，动辄三四百 token。

把全部历史每轮都塞回去，第 n 轮发给模型的输入 token 数是：

```text
第 1 轮：400 + 60                    = 460
第 2 轮：400 + 180 + 60              = 640
第 n 轮：400 + (n-1)×180 + 60        = 460 + 180(n-1)
```

写个小脚本算总账：

```ts
const SYSTEM_TOKENS = 400;
const USER_TOKENS = 60;
const ASSISTANT_TOKENS = 120;

function simulate(maxTurns: number, marks: number[] = [1, 10, 50, 100, 200]) {
  let history = 0; // 已经积累的历史 token
  let total = 0; // 累计发送给模型的输入 token
  const rows: [number, number, number][] = [];
  for (let turn = 1; turn <= maxTurns; turn++) {
    const prompt = SYSTEM_TOKENS + history + USER_TOKENS;
    total += prompt;
    history += USER_TOKENS + ASSISTANT_TOKENS;
    if (marks.includes(turn)) {
      rows.push([turn, prompt, total]);
    }
  }
  return rows;
}

// 右对齐补位，和表格排版对齐
const padLeft = (v: string | number, width: number) => String(v).padStart(width, " ");

console.log(`${padLeft("轮次", 4)}  ${padLeft("本轮输入", 10)}  ${padLeft("累计输入", 12)}`);
for (const [turn, prompt, total] of simulate(200)) {
  console.log(`${padLeft(turn, 4)}  ${padLeft(prompt, 10)}  ${padLeft(total, 12)}`);
}
```

预期输出：

```text
轮次      本轮输入        累计输入
   1         460           460
  10        2080         12700
  50        9280        243500
 100       18280        937000
 200       36280       3674000
```

注意看最后两列。第 200 轮时，**单次请求**就塞进了 3.6 万 token；而整个对话的**累计输入**是 367 万 token，是第 1 轮的 460 的将近八千倍。

这就是第一个坑：**成本是平方级增长的**。对话长度翻一倍，总成本大约翻四倍。你收用户一个月 19 块，结果他每聊一次你倒贴几毛钱。

第二个坑是**窗口**。上面的模型已经假设窗口有 64K，撑到 350 轮左右就会直接报上下文超限。就算模型真能装下 20 万 token，也不代表它能用好。

第三个坑更隐蔽：**注意力被稀释**。心理学里有个说法叫「中间迷失」（lost in the middle）——你把 3 万 token 的历史全扔进去，模型真正能稳定抓住的往往是开头和结尾，中间那几道题里的约定，它大概率「看过就忘」。你会发现 agent 一边聊，一边把最早定下的「我目标是后端岗，不是算法岗」给忘了，开始给你出机器学习推导题。

第四个坑是**合规与删除**。用户说「把我上次说的离职原因删掉」，结果你发现它散落在 12 条历史消息、3 段摘要和 2 个工具返回里。全量历史不改写、不删除，你根本没法向用户交代。

所以结论很清楚：**聊天记录是原始素材，不是记忆**。素材要经过提炼、组织、存储、按需取用，才能变成「可用的记忆」。

## 记忆到底分几种

学术界和工程界对记忆的分类不完全一致，但对 Agent 开发者来说，记住下面五种就够用了。咱们用人来打比方，你会发现特别好理解。

| 类型 | 人脑里的样子 | Agent 里的载体 | 存活时间 | 本章对应 |
| --- | --- | --- | --- | --- |
| 工作记忆 | 你此刻正在写的这行字 | 本次 `messages`、工具返回、临时草稿 | 一次调用 / 一轮 | 6.3、6.8 |
| 短期对话记忆 | 这次会议你记的笔记 | 某个 thread 的状态 + checkpointer | 一个会话 | 6.2、6.3 |
| 长期语义记忆 | 你对某个朋友的了解：他住上海、爱喝美式 | Store 里的用户画像与事实型记忆 | 跨会话、长期 | 6.4、6.5 |
| 情景记忆 | 上周和他开会时他提过的那个需求 | Store 里的会话记录、摘要、事件 | 跨会话、可追溯 | 6.6、6.11 |
| 程序性记忆 | 你会骑自行车、会做番茄炒蛋 | system prompt、工具、SOP、技能文件 | 随版本迭代 | 第 5 章、6.8 |

展开说几句：

**工作记忆**是模型这一次推理时真正「眼睛看得到」的东西。它非常小，几十 K token，装不下就溢出。所有记忆管理的技术，本质上都是在抢这块地方——把最该看的放进去，把不该看的挪走。

**短期对话记忆**解决「这一场聊到哪了」。用户第三轮说「那这个再深一点」，模型得知道「这个」指的是上一轮那道题。它的忠实记录是消息列表，它的压缩版本是摘要，它的持久化靠 checkpointer。

**长期语义记忆**解决「这个人是谁、他要什么、他哪里不行」。它不关心某句话是谁说的，只关心提炼出来的稳定结论。面试教练里的「目标岗位：后端开发」「薄弱点：SQL 联合索引」「偏好：先结论后展开」，全是语义记忆。

**情景记忆**解决「某年某月某日发生过什么」。比如「2026-12-18 的模拟面试里，第 3 题联合索引方向答反了，得 4 分，追问了两轮」。它带着时间、地点、经过，能拿来做复测对比，也能拿来做「上次你答应我练 5 道题，才练了 2 道」这种提醒。

**程序性记忆**是「怎么做事」。对 Agent 来说，它不是向量库里的一句话，而是 system prompt 里的规则、可用的工具、检索的流程、输出格式的约定。很多同学把「我让模型记住要引用来源」也叫记忆——也对，但它是程序性的、全局的、写死在提示词里的，不需要每轮去检索。

有个容易混淆的点，提前点破：**这几类不是互斥的，它们是流水线**。一次对话里的用户原话（短期）经过提取变成长期记忆条目；长期记忆被召回后进入本次 prompt，又成了工作记忆的一部分；情景记忆汇总后可能沉淀成一条「薄弱点」语义记忆。别把它们当五个抽屉，当成一条河。

## 记忆的生命周期：写入、存储、检索、使用、更新、遗忘

咱们把记忆在系统里的流转画出来：

```text
        对话 / 任务 / 工具结果
                │
                ▼
        ┌───────────────┐
        │ 1. 写入(提取)  │  什么值得记？结构化还是原文？敏感信息过滤
        └───────┬───────┘
                ▼
        ┌───────────────┐
        │ 2. 存储        │  namespace/key/value；画像 + 记忆条目 + 会话记录
        └───────┬───────┘
                ▼
        ┌───────────────┐
        │ 3. 检索(召回)  │  当前问题 + 画像 → 多路召回 → 重排 → 预算裁剪
        └───────┬───────┘
                ▼
        ┌───────────────┐
        │ 4. 使用        │  拼进 system prompt / 上下文消息，带编号与来源
        └───────┬───────┘
                ▼
        ┌───────────────┐
        │ 5. 更新/遗忘   │  add / update / supersede / delete；衰减、过期
        └───────┬───────┘
                │
                └────── 回到 1，新证据进来继续修正
```

六个环节，每一环都可能翻车，而且翻车方式完全不同：

- **只写不取**：辛辛苦苦把用户画像存起来了，每次开场却忘了加载。用户觉得「它根本没用」。
- **只取不用**：召回了 5 条记忆，拼进 prompt，结果模型回答时完全没提。这通常是注入格式或提示词没写好。
- **什么都记**：用户随口说的「今天有点困」也被记成长期事实，画像越来越脏。
- **记错的**：模型猜了一句「你应该不熟分布式吧」，被当成事实存下来，之后每次都给你出分布式题。
- **该忘不忘**：用户已经换了目标城市，两条互相矛盾的记录同时躺在库里，召回时谁分高用谁，回答变得精神分裂。
- **删不干净**：用户要求删除，你只删了记忆条目，会话摘要里还留着原话。

你会发现，**记忆系统真正难的不是「存」，是「取对」和「改对」**。这也是为什么本章花了大量篇幅在提取、更新、召回上，而不是简单教你 `store.put` 一下就完事。

顺便提一句：第 2 章咱们做 RAG 时，文档的「写入→存储→检索→使用」也是类似的生命周期。所以如果你 RAG 学得扎实，这一章会轻松很多。

## 记忆和 RAG 到底差在哪

这是面试和实际设计里最容易被搅在一起的一组概念。很多同学会说：「长期记忆不就是把用户的话切块、embedding 存向量库、然后检索吗？那不还是 RAG。」

这句话对了一半。咱们把差异列清楚：

| 维度 | RAG（检索增强生成） | Agent Memory（长期记忆） |
| --- | --- | --- |
| 数据来源 | 外部文档、题库、面经、公司知识库 | Agent 与用户的交互过程 |
| 写入者 | 离线管道 / 后台任务，批量入库 | Agent 或用户，在对话中实时写入 |
| 数据结构 | 分块文档 + 元数据（来源、页码、版本） | 键值化的画像字段 + 带 key、置信度、时间戳的记忆条目 |
| 核心操作 | 切片、embedding、混合检索、重排 | 抽取、去重、冲突覆盖、置信度衰减、删除 |
| 检索主键 | 语义相似度为主 | `user_id` 强隔离 + 语义 + 标签 + 时间 + 重要度 |
| 更新语义 | 版本覆盖、重新索引 | 值冲突要「替代旧值」，还要保留证据和审计 |
| 失败后果 | 回答过时/错误 | 人设错乱、重复踩坑、隐私泄露 |
| 优化目标 | 知识正确、有据可查 | 个性化、连续性、越用越贴身 |

一句话总结：**RAG 管「世界知道什么」，Memory 管「我对这个用户知道什么」**。

但它们的联系也不能忽视：

1. **共享底层技术**：embedding、向量相似度、混合检索、重排、上下文预算，这一套两边的通用。第 2 章里讲的 Query Rewrite、混合检索、Rerank，在 6.7 的记忆召回里会换个马甲再出现一次。
2. **共享同一个矛盾**：模型窗口有限，必须决定「这次让模型看什么」。RAG 是「别把整本手册塞进去」，Memory 是「别把整本聊天记录塞进去」。
3. **边界会模糊**：当你的「记忆」数量大起来（比如一个用户存了 500 条情景记忆），你就不得不用上向量索引和分级召回——Store 自带的语义搜索就是干这个的。

然后就是这一章下半场的重头戏：**Agentic RAG**。传统 RAG 是「先检索，再生成」，检索这个动作在调用模型之前就定死了；Agentic RAG 是把检索做成一个**工具**，让 Agent 在循环里自己决定要不要查、查什么、查到的够不够、不够要不要换个说法再查。对面试教练来说，这就意味着：用户问「联合索引的失效场景」，教练先去题库里查，发现只命中了一半，于是改写成「最左前缀 联合索引 失效」再查一次，凑齐证据后再回答，并标出引用了哪几道题。

那 Agentic RAG 和记忆是什么关系？你可以这么理解：

```text
一次 invoke 时，模型看到的上下文拼盘
┌─────────────────────────────────────────────────────┐
│ system：角色 / 规则 / 输出格式（程序性记忆）           │
│ + 用户画像摘要：目标岗位、偏好、薄弱点（长期记忆）      │
│ + 召回的相关记忆：3 条带编号的证据（长期记忆·按需）    │
│ + 最近对话：最近 N 轮原文 + 早期摘要（短期记忆）        │
│ + Agentic RAG 工具返回的题库片段（外部知识·按需）      │
│ + 用户本轮输入                                       │
└─────────────────────────────────────────────────────┘
```

看，记忆和 RAG 最后都汇到同一个地方：**prompt**。所以真正要练的能力，是「在正确的时刻，把正确的信息，以正确的格式，放进有限的位置」。

## 本章路线图

| 节 | 主题 | 你会拿到什么 |
| --- | --- | --- |
| 6.1 | 导读与数据模型 | 记忆分类、生命周期、本章统一 `models.ts` |
| 6.2 | Thread 与 Checkpointer | 按 `thread_id` 持久化，重启恢复，会话列表，分支回滚 |
| 6.3 | 上下文压缩 | 裁剪、摘要、`summarizationMiddleware`、压缩前后对比与事实校验 |
| 6.4 | 长期记忆 Store | namespace/key/value、用户画像、跨会话加载 |
| 6.5 | 记忆提取 | 什么值得记、何时抽、结构化 JSON + 敏感信息过滤 |
| 6.6 | 更新与遗忘 | 冲突覆盖、去重、置信度衰减、删除与审计、`MemoryManager` |
| 6.7 | 记忆召回 | 查询构造、多路召回、加权打分、预算与注入格式 |
| 6.8 | Agentic RAG | 按需检索、查询改写、证据充分性、成本对比 |
| 6.9 | 面试教练（上） | 训练流程、工具、`createAgent`、会话恢复 |
| 6.10 | 面试教练（中） | 画像提取入库、开场加载、纠错流程 |
| 6.11 | 面试教练（下） | 跨会话复测、题库 Agentic RAG、评估指标 |
| 6.12 | 简历与面试 | 怎么写进简历、12 个高频问题与减分回答 |

前 7 节是零件，后 4 节是把零件装成一台能跑的车，最后一节教你怎么把这台车讲给面试官听。建议你跟着敲，尤其是 6.9–6.11——这个项目的代码量不小，但每一块前面都拆开讲过，拼起来就是水到渠成的事。

## 主线项目预告：AI 面试教练

先把产品长什么样说清楚。一个用户打开面试教练：

```text
用户：我在准备 6 月的后端开发面试，帮我模拟一场。
教练：好的。先确认几个信息：你目前在职还是在校？工作/项目年限大概多久？
用户：在职，两年，主要写 Python 和 FastAPI，平时也碰 MySQL、Redis。
教练：明白。那咱们从数据库开始。第一题：
     表 orders(id, user_id, status, created_at)，有联合索引 (user_id, status, created_at)，
     查询 WHERE status='paid' AND user_id=42 ORDER BY created_at DESC 能不能用上索引？
用户：能吧，因为三个字段都在索引里……
教练：差一点。这里有两个点：最左前缀和 OR。先说说哪一列没按顺序？
用户：哦，status 在前面……那应该是不能完整命中？
教练：对了一半。咱们拆开看：……（点评 + 追问）
...
用户：今天先到这吧。
教练：好的，我生成一下本场报告：本场 5 题，平均 5.2 分；
     薄弱点：联合索引最左前缀、Redis 持久化 RDB/AOF 区别；
     下次建议先复测这两块。
```

第二天用户再来，换一个新会话。理想情况下，教练应该：

1. 开场就认得他：「接着上次的练？你上次联合索引最左前缀没答稳，今天先复测一道，再往下推进。」
2. 出题时优先照顾薄弱点，而不是随机抽题。
3. 用户说「上次你记错了，我不是算法岗」时，能改，并且以后不再犯。
4. 用户要求「把我简历里那段经历忘了」时，能真的删干净。

这就是本章要交付的完整能力。而这一切的前提，是先把**数据模型**定下来。后面所有代码都从它 import，不要每节课自己造一套。

### 统一数据模型 `models.ts`

```ts
import { z } from "zod";

/** 统一的 UTC 秒级时间戳，例如 "2026-12-29T09:00:00+00:00"。 */
export function utcNow(): string {
  return new Date().toISOString().slice(0, 19) + "+00:00";
}

/** 用户画像：一个用户一份，存在 ["interview_coach", user_id, "profile"] / "profile"。 */
export const UserProfileSchema = z.object({
  user_id: z.string(),
  name: z.string().nullable().default(null),
  target_role: z.string().nullable().default(null), // 目标岗位，如 "后端开发"
  target_city: z.string().nullable().default(null), // 目标城市
  years_of_experience: z.number().nullable().default(null),
  current_status: z.string().nullable().default(null), // 在校 / 在职 / 离职
  skills: z.array(z.string()).default([]),
  weak_tags: z.array(z.string()).default([]), // 薄弱点标签，如 "sql_index"
  preferences: z.record(z.string(), z.string()).default({}), // answer_style / hint_level ...
  interview_date: z.string().nullable().default(null),
  updated_at: z.string().default(() => utcNow()),
});
export type UserProfile = z.infer<typeof UserProfileSchema>;

/** 长期记忆的最小单元。type 决定它是什么记忆，key 决定冲突如何判定。 */
export const MemoryItemSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  type: z.enum(["preference", "goal", "fact", "weakness", "strength", "correction", "episodic"]),
  key: z.string(), // 归一化主题键，如 "goal:target_role"、"weakness:sql_index"
  content: z.string(),
  tags: z.array(z.string()).default([]),
  confidence: z.number().default(0.8),
  importance: z.number().int().min(1).max(5).default(3), // 1~5
  status: z.enum(["active", "superseded", "deleted", "expired"]).default("active"),
  source: z.string().default("conversation"), // 来源：哪场会话 / 哪句话
  session_id: z.string().nullable().default(null),
  evidence: z.string().nullable().default(null),
  supersedes: z.string().nullable().default(null),
  created_at: z.string().default(() => utcNow()),
  updated_at: z.string().default(() => utcNow()),
  last_used_at: z.string().nullable().default(null),
  use_count: z.number().int().default(0),
  expires_at: z.string().nullable().default(null),
});
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

/** 题库里的一道题，全局共享，不按用户隔离。 */
export const QuestionSchema = z.object({
  id: z.string(),
  role: z.string(),
  tags: z.array(z.string()),
  difficulty: z.enum(["easy", "medium", "hard"]).default("medium"),
  question: z.string(),
  reference_answer: z.string(),
  follow_ups: z.array(z.string()).default([]),
  source: z.string().default("本地题库"),
});
export type Question = z.infer<typeof QuestionSchema>;

/** 一场面试里的一组问答与评分。 */
export const QARecordSchema = z.object({
  question_id: z.string().nullable().default(null),
  question: z.string(),
  answer: z.string(),
  score: z.number(), // 0~10
  tags: z.array(z.string()).default([]),
  feedback: z.string().default(""),
  follow_up: z.string().nullable().default(null),
  created_at: z.string().default(() => utcNow()),
});
export type QARecord = z.infer<typeof QARecordSchema>;

/** 一场面试 = 一个 LangGraph thread = 一个 session_id。 */
export const InterviewSessionSchema = z.object({
  session_id: z.string(),
  user_id: z.string(),
  role: z.string(),
  mode: z.enum(["mock", "retest"]).default("mock"),
  status: z.enum(["active", "finished"]).default("active"),
  started_at: z.string().default(() => utcNow()),
  ended_at: z.string().nullable().default(null),
  qa_records: z.array(QARecordSchema).default([]),
  weak_tags: z.array(z.string()).default([]),
  summary: z.string().nullable().default(null),
  report: z.string().nullable().default(null),
});
export type InterviewSession = z.infer<typeof InterviewSessionSchema>;
```

快速验证一下模型定义：

```ts
import { MemoryItemSchema, UserProfileSchema } from "./models";

// 只打印有值的字段，相当于把 null 字段都过滤掉
const toJson = (obj: unknown) =>
  JSON.stringify(obj, (_key, value) => (value === null ? undefined : value), 2);

const profile = UserProfileSchema.parse({
  user_id: "u_1001",
  name: "小林",
  target_role: "后端开发",
  target_city: "上海",
  years_of_experience: 2,
  skills: ["Python", "FastAPI", "MySQL"],
  weak_tags: ["sql_index"],
  preferences: { answer_style: "先结论后展开" },
});
console.log(toJson(profile));

const memory = MemoryItemSchema.parse({
  id: "m_001",
  user_id: "u_1001",
  type: "weakness",
  key: "weakness:sql_index",
  content: "联合索引最左前缀顺序反复说反，建议先复述索引列顺序再练 3 题。",
  tags: ["sql_index", "database"],
  confidence: 0.85,
  importance: 4,
  session_id: "s_20261218",
  evidence: "第 3 题：联合索引 (user_id, status, created_at) 能否命中 WHERE status=...",
});
console.log(toJson(memory));
```

预期输出（节选）：

```text
{
  "user_id": "u_1001",
  "name": "小林",
  "target_role": "后端开发",
  "target_city": "上海",
  "years_of_experience": 2,
  "skills": [
    "Python",
    "FastAPI",
    "MySQL"
  ],
  "weak_tags": [
    "sql_index"
  ],
  "preferences": {
    "answer_style": "先结论后展开"
  },
  "updated_at": "2026-12-29T09:00:00+00:00"
}
{
  "id": "m_001",
  "user_id": "u_1001",
  "type": "weakness",
  "key": "weakness:sql_index",
  "content": "联合索引最左前缀顺序反复说反，建议先复述索引列顺序再练 3 题。",
  "tags": [
    "sql_index",
    "database"
  ],
  "confidence": 0.85,
  "importance": 4,
  "status": "active",
  "source": "conversation",
  "session_id": "s_20261218",
  "evidence": "第 3 题：联合索引 (user_id, status, created_at) 能否命中 WHERE status=...",
  "created_at": "2026-12-29T09:00:00+00:00",
  "updated_at": "2026-12-29T09:00:00+00:00",
  "use_count": 0
}
```

注意两个设计取舍，后面几节都会用到：

- **画像是结构化字段，记忆是带 key 的条目**。岗位、城市、偏好这类「当前值」放画像，读写方便；「为什么这么认为、哪场会话说的、当时答得怎样」放记忆条目，作为证据。二者通过 key 关联，比如 `goal:target_role` 对应 `profile.target_role`。
- **`key` 是冲突判定的抓手**。同样主题的记忆必须共用一个 key，否则系统会以为「目标岗位=后端」和「目标岗位=算法」是两条互不相干的事实，双双保留，召回时随机挑一条，人就精分了。key 的规范，咱们在 6.6 细讲。

## 几个新手最容易踩的坑

- **把记忆当成 RAG 的别名**：一上来就「用户的话切块存向量库」。结果「我改主意了」「删掉那条」全都做不到，因为向量库里的块没有 key、没有状态、没有版本。
- **以为有 checkpointer 就有记忆**：checkpointer 只记「这个 thread 的对话状态」，换个 thread 就是一张白纸。跨会话的画像必须靠 store（6.4）。
- **追求「记得越多越好」**：记忆是给模型减负的，不是给它加戏的。一条错误的长期记忆，会污染之后每一次对话，比不记更糟。
- **只设计「写入」，没设计「删除」**：上线前就没人想过删除接口，直到用户投诉、合规来问，才发现数据散落在好几个地方。
- **没有评估**：感觉「好像记住了」。到底召回了没有、召回了用了没有、用了有没有变好，一个数字都没有。6.11 会教你算。

## 本节小结

- 把全部聊天记录塞进 prompt 撑不住：成本按轮数平方增长，窗口会爆，长上下文中间信息会被稀释，而且删除和合规无从谈起。聊天记录是素材，不是记忆。
- 记忆分五类：工作记忆（本次上下文）、短期对话记忆（thread 状态）、长期语义记忆（画像与事实）、情景记忆（某场会话发生过什么）、程序性记忆（规则、工具、SOP）。它们不是五个抽屉，而是一条互相转化的流水线。
- 记忆的生命周期是写入（提取）→ 存储 → 检索（召回）→ 使用 → 更新/遗忘，再回到写入。难点在「取对」和「改对」，不是「存」。
- 记忆与 RAG 的区别是「我对这个用户知道什么」vs「世界知道什么」；但共享 embedding、混合召回、重排、预算这套技术，最后都汇入同一个 prompt。Agentic RAG 把检索变成模型可自主调用的工具。
- 本章统一项目是 AI 面试教练，数据模型落在 `models.ts`：`UserProfile`（画像）、`MemoryItem`（带 key/置信度/状态的记忆条目）、`InterviewSession`（会话）、`QARecord`（问答评分）、`Question`（题库），全部用 Zod schema 定义并导出同名类型。后续 11 节都在这套模型上迭代。
- 下一节从最底层的短期记忆开始：`thread_id`、checkpointer，以及进程重启后怎么把对话接上。
