# 6.9 AI 面试教练 Agent 实战（上）：训练流程与会话恢复
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

零件都齐了：短期记忆（checkpointer）、压缩、长期记忆（Store）、提取、更新、召回、Agentic RAG。接下来三节，咱们把它们装成一台能跑的车——**AI 面试教练**。

这三节的分工是这样的：

- **6.9（本节）**：把骨架搭起来。会话管理、题库、三个工具（出题 / 评估 / 结束并生成报告）、`createAgent` 组装、重启后恢复会话、验收标准。这一版**还没有长期记忆**，换一场面试教练就是陌生人——故意的，这样你能清楚看到 6.10 加进去的每一块带来什么变化。
- **6.10**：接入长期记忆。会话结束抽取画像和薄弱点写进 Store，下一场开场加载画像、个性化出题，处理「你上次记错了」。
- **6.11**：跨会话复测 + 题库 Agentic RAG + 摘要压缩 + 评估指标（记忆命中率、复测提升、token 成本）。

先看最终形态长什么样。

## 项目演示：一场完整的模拟面试

```text
$ npx tsx app/main.ts --user u_1001 --role 后端开发
[session] s_3f9a1c2b  user=u_1001  role=后端开发  mode=mock
你> 你好，我在准备 6 月的后端开发面试，帮我来一场模拟面试。
教练> 好的。先确认两个信息：你现在在职还是在校？工作或项目经验大概多久？
你> 在职两年，主要写 Python 和 FastAPI，MySQL 和 Redis 都用过。
教练> 了解。那咱们从数据库开始，第一题：
      orders(id, user_id, status, amount, created_at) 上有联合索引 (user_id, status, created_at)，
      查询 WHERE status=1 AND user_id=42 ORDER BY created_at DESC 能命中索引吗？是不是覆盖索引？
你> 能命中吧，三个列都在索引里；覆盖索引……应该也算？因为 status 和 user_id 都在索引里。
教练> [评估 6.0/10] 命中判断方向对，但有两个问题：① 你说「三个列都在索引里」，忽略了最左列必须
      是 user_id 才能连续命中；② SELECT 里要取 amount，索引里没有，需要回表，所以不是覆盖索引。
      追问：如果把 SELECT 改成只取 id 和 created_at 呢？
你> 那就不用回表了，Extra 里会看到 Using index。
教练> 对，这就是覆盖索引。下一题，聊聊 Redis 持久化……
...
你> 今天就到这吧。
教练> [报告] 本场共 3 题，平均 5.7 分。薄弱点：联合索引最左前缀、覆盖索引判断、AOF 重写阻塞。
      建议下次先复测联合索引与覆盖索引，再练 Redis 持久化。
[exit] 会话已保存，可用 --resume s_3f9a1c2b 继续
```

第二天用 `--resume` 接着聊，或者用 `--list` 看看自己练过几场。

## 需求与边界

**这一版要做的事：**

1. 用户选岗位、开始新会话，或 `--resume` 继续未结束的会话；
2. 教练先追问背景，再用题库出题；每道题只问一个；
3. 用户作答后，调用评估工具打分（0–10）、给优点与缺口、给一句追问；
4. 用户说结束，生成报告（平均分、薄弱点标签、建议），把会话标为 `finished`；
5. 会话可列出、可恢复；不同用户、不同会话严格隔离。

**这一版故意不做的事（后面两节做）：**

- 跨会话的用户画像与薄弱点（6.10）；
- 复测与题库 RAG（6.11）；
- 上下文压缩（6.11）。一场聊 20 轮暂时会全量历史进 prompt，先接受它。

先明确非目标，能少写一半没必要的代码。

顺便说说「为什么先做一版没有长期记忆的」。新手做项目最爱把所有东西一次性堆上去：又是 Store、又是摘要、又是 RAG，结果一跑就报错，你根本不知道是哪一层出的问题。先让 6.9 这版跑通，你会得到一条干净的基线：会话能存、能恢复、能出题、能评分、能出报告。6.10 加记忆之后，任何异常都可以问一句「把记忆关掉还这样吗」，定位范围立刻缩小一半。这个习惯比多写两百行代码值钱。

## 架构：四层

```text
┌────────────────────────────────────────────────────────────┐
│ CLI（app/main.ts）                                          │
│   --user / --role / --resume / --list                      │
└──────────────────────────┬─────────────────────────────────┘
                           ▼
┌────────────────────────────────────────────────────────────┐
│ CoachService（app/coach.ts）                                │
│   startSession / runTurn / resume / listSessions           │
│   生成 CoachContext(user_id, session_id, role, mode)        │
└──────────────────────────┬─────────────────────────────────┘
                           ▼
┌────────────────────────────────────────────────────────────┐
│ createAgent 编译出来的图                                     │
│   model ⇄ tools（pick_question / evaluate_answer /          │
│                   finish_interview）                        │
│   middleware（6.10 起：画像注入；6.11 起：摘要压缩）           │
└──────────┬──────────────────────────┬──────────────────────┘
           ▼                          ▼
┌────────────────────┐     ┌────────────────────────────────┐
│ checkpoints.db      │     │ coach.db                       │
│ LangGraph checkpointer│   │ sessions 表（业务元数据 + QA记录）│
│ thread_id=session_id│     │ 列表、报告、平均分都查这里         │
└────────────────────┘     └────────────────────────────────┘
           │                          ▲
           │                          │ 工具写入
           └────────── tools ─────────┘
                  ├─ pick_question：从题库抽未出过的题
                  ├─ evaluate_answer：LLM 评估 → 写 QARecord
                  └─ finish_interview：汇总 → 报告 → 标记 finished
```

两个数据库文件的分工，是 6.2 讲过的原则：

- **`checkpoints.db`**：LangGraph 的 checkpointer 自己建表，存每个 thread 的状态快照。你不需要知道表结构，只用 `agent.graph.getState` / `resume` 去读；
- **`coach.db`**：自己的业务表。存 `session_id / user_id / role / mode / status / started_at / ended_at / qa_json / weak_tags / summary / report`。列表页、统计、「我练过几场」全查它。

它们用 `session_id == thread_id` 对上号。

## 目录结构

```text
interview-coach/
├── .env                          # DEEPSEEK_API_KEY=sk-xxx
├── package.json                  # "type": "module"
├── tsconfig.json
├── models.ts                     # 6.1 的统一数据模型
├── app/
│   ├── config.ts                 # 路径、模型名、db 文件名
│   ├── context.ts                # CoachContext / sessionContextSchema
│   ├── llm.ts                    # ChatOpenAI 工厂（getLlm）
│   ├── prompts.ts                # 教练 system prompt
│   ├── question-bank.ts          # 题库（QUESTION_BANK）
│   ├── session-repo.ts           # coach.db 的读写
│   ├── tools.ts                  # pick_question / evaluate_answer / finish_interview
│   ├── coach.ts                  # CoachService：组装 agent、会话管理
│   └── main.ts                   # 命令行入口
├── checkpoints.db                # 运行后生成
└── coach.db                      # 运行后生成
```

PS：6.10 会在 `app/` 下再加 `memory/` 子目录（`store`、`manager`、`extractor`、`recall`、`service`），6.11 再加 `knowledge.ts`、`retest-tools.ts`、`rag-tools.ts`。现在先把这 10 个文件跑起来。

依赖：

```bash
npm install langchain @langchain/core @langchain/openai @langchain/langgraph @langchain/langgraph-checkpoint-sqlite better-sqlite3 zod dotenv
npm install -D tsx typescript @types/node @types/better-sqlite3
```

## 代码：数据层与配置

先写配置和模型工厂，避免到处复制 `baseURL`：

```ts
// app/config.ts
import path from "node:path";
import { fileURLToPath } from "node:url";

// app/ 的上一级就是项目根目录
const BASE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const COACH_DB = path.join(BASE_DIR, "coach.db");
export const CHECKPOINT_DB = path.join(BASE_DIR, "checkpoints.db");

export const MODEL_NAME = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";
export const BASE_URL = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
```

```ts
// app/llm.ts
import { ChatOpenAI } from "@langchain/openai";

import { BASE_URL, MODEL_NAME } from "./config";

export function getLlm(temperature = 0.3): ChatOpenAI {
  return new ChatOpenAI({
    model: MODEL_NAME,
    apiKey: process.env.DEEPSEEK_API_KEY!,
    configuration: { baseURL: BASE_URL }, // JS 版的 baseURL 在 configuration 里
    temperature,
  });
}
```

```ts
// app/context.ts
import { z } from "zod";

/** 每次运行的身份与角色；身份只信调用方传进来的，不信模型。 */
export const sessionContextSchema = z.object({
  user_id: z.string(),
  session_id: z.string(),
  role: z.string(),
  mode: z.enum(["mock", "retest"]).default("mock"), // mock（模拟面试） / retest（6.11 复测）
});
export type CoachContext = z.infer<typeof sessionContextSchema>;
```

## 代码：题库

题库就是 `Question` 的列表。别整太大，先来 6 道覆盖数据库和 Redis 的，标签要注意和后面薄弱点标签对齐（`sql_index`、`redis_persist` 这种）：

```ts
// app/question-bank.ts
import { QuestionSchema, type Question } from "../models";

export const QUESTION_BANK: Question[] = [
  QuestionSchema.parse({
    id: "Q-001",
    role: "后端开发",
    tags: ["sql_index", "mysql"],
    difficulty: "medium",
    question:
      "orders(id, user_id, status, amount, created_at) 上有联合索引 (user_id, status, created_at)。" +
      "查询 WHERE status=1 AND user_id=42 ORDER BY created_at DESC 能命中索引吗？是不是覆盖索引？",
    reference_answer:
      "列顺序与 WHERE 顺序无关，但最左列 user_id 必须出现；user_id 与 status 等值命中前两列，" +
      "created_at 用于排序避免 filesort；SELECT 含 amount 需回表，不是覆盖索引。",
    follow_ups: ["如果改成只 SELECT id 和 created_at 呢？", "如果加上 WHERE amount > 100 呢？"],
    source: "本地题库",
  }),
  QuestionSchema.parse({
    id: "Q-002",
    role: "后端开发",
    tags: ["sql_index", "mysql"],
    difficulty: "hard",
    question: "为什么会发生索引失效？说三个你遇到过的场景，并解释各自的原理。",
    reference_answer:
      "左列未使用；隐式类型转换；对索引列用函数；前导模糊 LIKE '%x'；OR 两侧未全建索引；" +
      "中间列范围查询后右侧失效。原理是 B+ 树按索引列有序，无法定位的列就不能继续用索引。",
    follow_ups: ["隐式类型转换为什么会让索引失效？", "范围查询后面的列真的完全用不上吗？"],
    source: "本地题库",
  }),
  QuestionSchema.parse({
    id: "Q-003",
    role: "后端开发",
    tags: ["redis_persist", "redis"],
    difficulty: "medium",
    question: "Redis 的 RDB 和 AOF 有什么区别？线上你会怎么选？",
    reference_answer:
      "RDB 是某一时刻快照，文件小恢复快，可能丢最近数据；AOF 追加写命令日志，丢得少文件大，" +
      "重写时由子进程完成；线上常见是混合持久化 + everysec fsync，兼顾恢复速度和丢数据量。",
    follow_ups: ["AOF 重写期间会阻塞主线程吗？", "fsync always 的代价是什么？"],
    source: "本地题库",
  }),
  QuestionSchema.parse({
    id: "Q-004",
    role: "后端开发",
    tags: ["redis", "cache"],
    difficulty: "medium",
    question: "缓存穿透、击穿、雪崩分别是什么？各自的解决办法？",
    reference_answer:
      "穿透是查不存在的数据，用布隆过滤器或缓存空值；击穿是热点 key 过期，用互斥锁或逻辑过期；" +
      "雪崩是大量 key 同时失效，加随机 TTL、多级缓存、限流降级。",
    follow_ups: ["布隆过滤器有误判，怎么配合缓存空值用？"],
    source: "本地题库",
  }),
  QuestionSchema.parse({
    id: "Q-005",
    role: "后端开发",
    tags: ["project"],
    difficulty: "easy",
    question: "挑一个你最有成就感的项目，用两分钟讲讲：背景、你负责的部分、最难的点、结果。",
    reference_answer: "考察表达结构（STAR）、个人贡献是否清晰、难点是否具体、结果是否可量化、能否说清技术选型取舍。",
    follow_ups: ["这个难点如果重做一遍，你会怎么改？", "你在其中是独立完成还是协作？"],
    source: "本地题库",
  }),
  QuestionSchema.parse({
    id: "Q-006",
    role: "后端开发",
    tags: ["distributed", "consistency"],
    difficulty: "hard",
    question: "分布式事务有哪些常见方案？你项目里用的是哪种，为什么？",
    reference_answer:
      "2PC 强一致但同步阻塞、协调者单点；TCC 需要业务补偿接口；本地消息表 + MQ 最终一致，" +
      "落地成本低；Saga 适合长事务。要能结合自己项目讲清一致性、可用性、复杂度之间的取舍。",
    follow_ups: ["本地消息表怎么保证消息一定发出去？", "最终一致的话，用户看到中间状态怎么办？"],
    source: "本地题库",
  }),
];
```

## 代码：业务表读写

```ts
// app/session-repo.ts
import Database from "better-sqlite3";

import { COACH_DB } from "./config";
import { InterviewSessionSchema, type InterviewSession } from "../models";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id  TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    role        TEXT NOT NULL,
    mode        TEXT NOT NULL DEFAULT 'mock',
    status      TEXT NOT NULL DEFAULT 'active',
    started_at  TEXT NOT NULL,
    ended_at    TEXT,
    weak_tags   TEXT NOT NULL DEFAULT '[]',
    summary     TEXT,
    report      TEXT,
    qa_json     TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, started_at DESC);
`;

let db: Database.Database | null = null;

/** better-sqlite3 是同步驱动：进程内开一个连接反复用，不需要连接池。 */
function conn(): Database.Database {
  if (db === null) {
    db = new Database(COACH_DB);
  }
  return db;
}

export function initDb(): void {
  conn().exec(SCHEMA);
}

function rowToSession(row: Record<string, any>): InterviewSession {
  return InterviewSessionSchema.parse({
    session_id: row.session_id,
    user_id: row.user_id,
    role: row.role,
    mode: row.mode,
    status: row.status,
    started_at: row.started_at,
    ended_at: row.ended_at,
    weak_tags: JSON.parse(row.weak_tags || "[]"),
    summary: row.summary,
    report: row.report,
    // qa_records 交给 schema 递归校验，不用手工 new 一遍
    qa_records: JSON.parse(row.qa_json || "[]"),
  });
}

export function createSession(sess: InterviewSession): void {
  conn()
    .prepare(
      "INSERT INTO sessions (session_id, user_id, role, mode, status, started_at) VALUES (?,?,?,?,?,?)",
    )
    .run(sess.session_id, sess.user_id, sess.role, sess.mode, sess.status, sess.started_at);
}

export function getSession(sessionId: string): InterviewSession | null {
  const row = conn().prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as
    | Record<string, any>
    | undefined;
  return row ? rowToSession(row) : null;
}

export function saveSession(sess: InterviewSession): void {
  conn()
    .prepare(
      `UPDATE sessions SET status=?, ended_at=?, weak_tags=?, summary=?, report=?, qa_json=?
         WHERE session_id=? AND user_id=?`,
    )
    .run(
      sess.status,
      sess.ended_at,
      JSON.stringify(sess.weak_tags),
      sess.summary,
      sess.report,
      JSON.stringify(sess.qa_records),
      sess.session_id,
      sess.user_id,
    );
}

export function listSessions(userId: string, limit = 10): InterviewSession[] {
  const rows = conn()
    .prepare("SELECT * FROM sessions WHERE user_id = ? ORDER BY started_at DESC LIMIT ?")
    .all(userId, limit) as Record<string, any>[];
  return rows.map(rowToSession);
}
```

注意 `saveSession` 的 `WHERE session_id=? AND user_id=?`——**所有读写都带 `user_id`**，这是从第一天就要养成的习惯，防越权也防串号。

## 代码：三个工具

工具是这个项目的「手脚」。写工具时记住三条：`description` 说清**什么时候调用**；参数尽量少而明确；有副作用的写操作，身份一律来自 `runtime.context`。

```ts
// app/tools.ts
import { z } from "zod";

import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { tool, type ToolRuntime } from "@langchain/core/tools";

import type { CoachContext } from "./context";
import { getLlm } from "./llm";
import { QUESTION_BANK } from "./question-bank";
import { getSession, saveSession } from "./session-repo";
import { QARecordSchema, utcNow } from "../models";

// 评估结果的结构
export const AnswerEvaluationSchema = z.object({
  score: z.number().min(0).max(10).describe("0-10 分，按面试官标准，宁严勿松"),
  strengths: z.array(z.string()).default([]).describe("答得好的点，1-3 条"),
  gaps: z.array(z.string()).default([]).describe("缺口或错误，1-3 条"),
  feedback: z.string().describe("给候选人的点评，不超过 120 字，先结论后展开"),
  follow_up: z.string().describe("一个针对性的追问，没有就写空字符串"),
  improved_answer: z.string().default("").describe("参考答案要点式表达，不超过 100 字"),
});
export type AnswerEvaluation = z.infer<typeof AnswerEvaluationSchema>;

// 本场报告的结构
export const InterviewReportSchema = z.object({
  summary: z.string().describe("本场表现一句话总结，不超过 60 字"),
  weak_tags: z.array(z.string()).default([]).describe("薄弱点标签，从题目 tags 里选"),
  report: z.string().describe("给候选人的本场报告，Markdown，不超过 300 字"),
  next_steps: z.array(z.string()).default([]).describe("下次练什么，2-3 条"),
});
export type InterviewReport = z.infer<typeof InterviewReportSchema>;

const EVAL_SYSTEM = `你是严格但有耐心的后端面试官。按参考答案要点评估候选人的回答。
评分标准：9-10 完整且有深度；7-8 要点基本齐全；5-6 方向对但有明显缺口；3-4 关键概念错误；0-2 基本不会。
点评先结论后展开，指出具体哪句话说错了，不要说空话。`;

export const pickQuestion = tool(
  async ({ topic, difficulty }, runtime: ToolRuntime<unknown, CoachContext>) => {
    const ctx = runtime.context;
    const sess = getSession(ctx.session_id);
    if (!sess) throw new Error(`会话不存在：${ctx.session_id}`);

    const asked = new Set(
      sess.qa_records.map((q) => q.question_id).filter((id): id is string => Boolean(id)),
    );
    let pool = QUESTION_BANK.filter((q) => q.role === ctx.role && !asked.has(q.id));
    if (topic) {
      const hit = pool.filter((q) => q.tags.includes(topic));
      pool = hit.length > 0 ? hit : pool;
    }
    if (difficulty) {
      const hit = pool.filter((q) => q.difficulty === difficulty);
      pool = hit.length > 0 ? hit : pool;
    }
    if (pool.length === 0) {
      return "题库里这个方向没有未出过的题了，换个话题或者让候选人自己提问。";
    }
    const q = pool[0];
    return JSON.stringify({
      question_id: q.id,
      question: q.question,
      tags: q.tags,
      difficulty: q.difficulty,
      follow_ups_hint: q.follow_ups.slice(0, 2),
      reference_answer: q.reference_answer,
    });
  },
  {
    name: "pick_question",
    description: '从题库里挑一道本场还没出过的题。开始新题、换题、用户说"再来一道"时调用。',
    schema: z.object({
      topic: z
        .string()
        .optional()
        .describe("考察点标签，如 sql_index / redis_persist / cache / project；不确定就不要传"),
      difficulty: z.enum(["easy", "medium", "hard"]).optional().describe("easy / medium / hard；不确定就不要传"),
    }),
  },
);

export const evaluateAnswer = tool(
  async ({ question_id, question, user_answer }, runtime: ToolRuntime<unknown, CoachContext>) => {
    const ctx = runtime.context;

    let rubric = "";
    let tags: string[] = [];
    for (const q of QUESTION_BANK) {
      if (q.id === question_id) {
        rubric = `参考答案要点：${q.reference_answer}\n参考追问：${q.follow_ups.join("；")}`;
        tags = q.tags;
        break;
      }
    }

    // 评分是子任务：temperature=0 + 固定 rubric + schema 约束，结果稳定可存档
    const evaluator = getLlm(0).withStructuredOutput(AnswerEvaluationSchema, { name: "AnswerEvaluation" });
    const ev = AnswerEvaluationSchema.parse(
      await evaluator.invoke([
        new SystemMessage(EVAL_SYSTEM),
        new HumanMessage(`目标岗位：${ctx.role}\n题目：${question}\n${rubric}\n\n候选人回答：${user_answer}`),
      ]),
    );

    const sess = getSession(ctx.session_id);
    if (!sess) throw new Error(`会话不存在：${ctx.session_id}`);
    sess.qa_records.push(
      QARecordSchema.parse({
        question_id: question_id || null,
        question,
        answer: user_answer,
        score: ev.score,
        tags,
        feedback: ev.feedback,
        follow_up: ev.follow_up,
      }),
    );
    saveSession(sess);
    return JSON.stringify(ev);
  },
  {
    name: "evaluate_answer",
    description: "评估候选人对一道题的回答并记入本场记录。候选人答完一题后调用一次。",
    schema: z.object({
      question_id: z.string().describe("题目编号，如 Q-001；没有就传空字符串"),
      question: z.string().describe("题目原文（简短复述即可）"),
      user_answer: z.string().describe("候选人回答的原文，尽量原样引用，不要改写"),
    }),
  },
);

export const finishInterview = tool(
  async (_input: Record<string, never>, runtime: ToolRuntime<unknown, CoachContext>) => {
    const ctx = runtime.context;
    const sess = getSession(ctx.session_id);
    if (!sess) throw new Error(`会话不存在：${ctx.session_id}`);
    if (sess.qa_records.length === 0) {
      return "本场还没有作答记录，先练一道题再结束吧。";
    }

    const rows = sess.qa_records
      .map((r) => `- 题号 ${r.question_id}（tags=${r.tags}）得分 ${r.score}；点评：${r.feedback}`)
      .join("\n");
    const avg =
      Math.round((sess.qa_records.reduce((s, r) => s + r.score, 0) / sess.qa_records.length) * 10) / 10;

    const reporter = getLlm(0.2).withStructuredOutput(InterviewReportSchema, { name: "InterviewReport" });
    const report = InterviewReportSchema.parse(
      await reporter.invoke([
        new SystemMessage("你是面试教练，根据本场作答记录写一份简洁、具体、可执行的报告。"),
        new HumanMessage(`岗位：${ctx.role}\n共 ${sess.qa_records.length} 题，平均分 ${avg}。\n${rows}`),
      ]),
    );

    sess.weak_tags = report.weak_tags;
    sess.summary = report.summary;
    sess.report = report.report + "\n\n下次建议：\n" + report.next_steps.map((x) => `- ${x}`).join("\n");
    sess.status = "finished";
    sess.ended_at = utcNow();
    saveSession(sess);
    return JSON.stringify({
      status: "finished",
      avg_score: avg,
      weak_tags: sess.weak_tags,
      report: sess.report,
    });
  },
  {
    name: "finish_interview",
    description: '结束本场模拟面试并生成报告。用户说"到此为止/不练了/今天就到这"时调用一次。',
    schema: z.object({}),
  },
);
```

几个细节解释一下：

- `evaluateAnswer` 里**自己调了一次 LLM**（`withStructuredOutput`），这是工具内调用模型的常见模式：主模型负责对话节奏，评分子任务用一个 temperature=0 的专用 prompt，结果受 schema 约束，稳定、可存档。
- `pickQuestion` 返回里带了 `reference_answer` 和 `follow_ups_hint`，主模型拿到之后能追问、能点评。它是教练，看到参考答案是合理的；但 prompt 里要叮嘱「不要把参考答案直接念给候选人」。
- `finishInterview` 用 `getSession` 里已存的 QA 记录生成报告，**不依赖模型的记忆**——就算上下文被压缩了，报告依据仍在数据库里。这个设计在 6.11 接压缩以后你会感谢自己。

你可能会问：为什么不让主模型自己出题、自己打分，非要绕一圈调工具？三个原因，都是踩过坑才明白的。第一，**出题要可控**：模型自由发挥的题，难度忽高忽低、考点漂移，你没法做复测对比；题库抽题至少保证了「同一 tag 下的题是可比的」。第二，**评分要可复现**：评判用独立的 temperature=0 调用加固定 rubric，比让正在对话的主模型「顺手打个分」稳定得多，也不会被前面聊天的情绪带偏。第三，**记录要落库**：`evaluateAnswer` 顺手把 `QARecord` 写进 `coach.db`，报告和后面的复测都从这份记录出发；如果分数只存在于对话文本里，一压缩就没了。工具在这里不是「给模型加能力」，而是**给不可控的语言输出套上可验证的流程**——这个思路，你在面试里讲出来，比背十个框架 API 都加分。

## 代码：CoachService 与 Agent 组装

```ts
// app/prompts.ts
export const COACH_SYSTEM_PROMPT = `你是一名严格的 AI 模拟面试官，正在给候选人做{role}岗位的模拟面试。

流程：
1. 开场先用 1-2 个问题确认候选人背景（在职/在校、年限、技术栈），不要一次问多个问题。
2. 背景清楚后调用 pick_question 抽一道题，把题目完整、原样地呈现给候选人；每次只问一道题。
3. 候选人回答后，必须调用 evaluate_answer 记录评估结果（question_id、question、user_answer 原文）。
   然后按评估结果点评：先结论（分数与判断），再展开（具体哪句话说错了），最后视情况给出 follow_up 追问。
4. 用户说"结束/不练了/今天就到这"时，调用 finish_interview，把生成的报告要点转述给候选人。
5. 不要把 reference_answer 直接念给候选人；不要在用户作答前泄露参考答案。

风格要求：
- 点评直白、具体、有依据，不空夸也不打压；
- 一次只推进一个动作（一个问题、一段点评、一个追问）；
- 回答控制在 200 字以内。`;
```

```ts
// app/coach.ts
import { randomUUID } from "node:crypto";

import type { BaseMessage } from "@langchain/core/messages";
import { createAgent } from "langchain";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

import { CHECKPOINT_DB } from "./config";
import { sessionContextSchema, type CoachContext } from "./context";
import { getLlm } from "./llm";
import { COACH_SYSTEM_PROMPT } from "./prompts";
import { createSession, getSession, initDb, listSessions as listSessionRows } from "./session-repo";
import { evaluateAnswer, finishInterview, pickQuestion } from "./tools";
import { InterviewSessionSchema, type InterviewSession } from "../models";

const checkpointer = SqliteSaver.fromConnString(CHECKPOINT_DB);

/** 每次定位一条会话线，只给 thread_id 就是读这条线最新的快照。 */
const threadConfig = (sessionId: string) => ({ configurable: { thread_id: sessionId } });

function createCoachAgent() {
  return createAgent({
    model: getLlm(0.3),
    tools: [pickQuestion, evaluateAnswer, finishInterview],
    systemPrompt: COACH_SYSTEM_PROMPT, // 静态 prompt，{role} 占位留给 6.10 的动态 prompt 填
    checkpointer,
    contextSchema: sessionContextSchema,
  });
}

type CoachAgent = ReturnType<typeof createCoachAgent>;

export class CoachService {
  readonly checkpointer = checkpointer;
  readonly agent: CoachAgent;

  constructor() {
    initDb();
    this.agent = createCoachAgent();
  }

  // ---------- 会话管理 ----------
  startSession(userId: string, role: string, mode: "mock" | "retest" = "mock"): InterviewSession {
    const sess = InterviewSessionSchema.parse({
      session_id: `s_${randomUUID().replace(/-/g, "").slice(0, 8)}`,
      user_id: userId,
      role,
      mode,
    });
    createSession(sess);
    return sess;
  }

  async resume(sessionId: string): Promise<[InterviewSession, number]> {
    const sess = getSession(sessionId);
    if (!sess) {
      throw new Error(`会话不存在：${sessionId}`);
    }
    const snap = await this.agent.graph.getState(threadConfig(sessionId));
    const msgs = (snap.values.messages ?? []) as BaseMessage[];
    return [sess, msgs.length];
  }

  listSessions(userId: string, limit = 10): InterviewSession[] {
    return listSessionRows(userId, limit);
  }

  // ---------- 对话 ----------
  async runTurn(sess: InterviewSession, userText: string): Promise<string> {
    const ctx: CoachContext = {
      user_id: sess.user_id,
      session_id: sess.session_id,
      role: sess.role,
      mode: sess.mode,
    };
    const result = await this.agent.invoke(
      { messages: [{ role: "user", content: userText }] },
      { ...threadConfig(sess.session_id), context: ctx },
    );
    return result.messages.at(-1)!.text;
  }
}
```

这里有个小问题需要说明：静态 `systemPrompt` 里的 `{role}` 占位现在没人替换——`systemPrompt` 只是一个固定字符串，不支持运行时插值。等 6.10 换成 `dynamicSystemPromptMiddleware` 以后，role 从 `CoachContext` 里取，自然就解决了。现在这样写能跑，也知道后面要改哪儿。

另外 `createAgent` 里 `systemPrompt` 是静态的，用户换岗了怎么办？——现在每次启动进程只服务一个 `--role`，所以没问题；多用户服务在 6.10 用动态 prompt 一次解决。

CLI：

```ts
// app/main.ts
import "dotenv/config";

import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import { CoachService } from "./coach";
import { getSession, listSessions } from "./session-repo";
import type { InterviewSession } from "../models";

function printSessions(userId: string): void {
  const rows = listSessions(userId);
  if (rows.length === 0) {
    console.log(`用户 ${userId} 还没有会话记录。`);
    return;
  }
  console.log(
    `${"session_id".padEnd(12)} ${"岗位".padEnd(8)} ${"模式".padEnd(7)} ${"状态".padEnd(9)} ` +
      `${"题数".padStart(3)} ${"平均分".padStart(6)}  started_at`,
  );
  for (const s of rows) {
    const avg =
      s.qa_records.length > 0
        ? (s.qa_records.reduce((sum, q) => sum + q.score, 0) / s.qa_records.length).toFixed(1)
        : "-";
    console.log(
      `${s.session_id.padEnd(12)} ${s.role.padEnd(8)} ${s.mode.padEnd(7)} ${s.status.padEnd(9)} ` +
        `${String(s.qa_records.length).padStart(3)} ${avg.padStart(6)}  ${s.started_at.slice(0, 19)}`,
    );
  }
}

async function chatLoop(svc: CoachService, initial: InterviewSession): Promise<void> {
  let sess = initial;
  console.log(`[session] ${sess.session_id}  user=${sess.user_id}  role=${sess.role}  mode=${sess.mode}`);
  console.log("（输入 /end 结束并生成报告，/quit 直接退出但保留会话）");

  // Node 里没有 input()，用 readline/promises 逐行读
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      let text: string;
      try {
        text = (await rl.question("你> ")).trim();
      } catch {
        // 输入流被关掉（Ctrl+Z / EOF）等价于 Ctrl+C
        console.log("\n[exit] 会话已保存，可用 --resume 继续");
        break;
      }
      if (!text) continue;
      if (text === "/quit") {
        console.log(`[exit] 会话已保存，可用 --resume ${sess.session_id} 继续`);
        break;
      }
      if (text === "/end") {
        text = "今天就到这吧，帮我出个本场报告。";
      }
      const reply = await svc.runTurn(sess, text);
      console.log(`教练> ${reply}\n`);
      sess = getSession(sess.session_id)!;
      if (sess.status === "finished") {
        const avg =
          sess.qa_records.reduce((sum, q) => sum + q.score, 0) / Math.max(1, sess.qa_records.length);
        console.log(`[done] 本场已结束，平均分 ${avg.toFixed(1)}`);
        break;
      }
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      user: { type: "string", default: "u_1001" },
      role: { type: "string", default: "后端开发" },
      resume: { type: "string" }, // 恢复某个 session_id
      list: { type: "boolean", default: false }, // 列出该用户的会话
    },
  });

  const svc = new CoachService();
  if (values.list) {
    printSessions(values.user);
    return;
  }
  if (values.resume) {
    const [sess, nMsgs] = await svc.resume(values.resume);
    if (sess.user_id !== values.user) {
      throw new Error("会话不属于当前用户");
    }
    console.log(`[resume] ${sess.session_id} 已有 ${nMsgs} 条消息，状态=${sess.status}`);
    await chatLoop(svc, sess);
    return;
  }
  const sess = svc.startSession(values.user, values.role);
  await chatLoop(svc, sess);
}

await main();
```

## 跑起来看效果

第一次运行，新开一场，聊两轮后 `/quit`：

```text
$ npx tsx app/main.ts --user u_1001 --role 后端开发
[session] s_3f9a1c2b  user=u_1001  role=后端开发  mode=mock
（输入 /end 结束并生成报告，/quit 直接退出但保留会话）
你> 你好，我在准备 6 月的后端开发面试，帮我来一场模拟面试。
教练> 好的。先确认一下：你现在在职还是在校？工作或项目经验大概多久？

你> 在职两年，主要写 Python 和 FastAPI，MySQL 和 Redis 都用过。
教练> 了解。那咱们从数据库开始。第一题：
      orders(id, user_id, status, amount, created_at) 上有联合索引 (user_id, status, created_at)，
      查询 WHERE status=1 AND user_id=42 ORDER BY created_at DESC 能命中索引吗？是不是覆盖索引？

你> /quit
[exit] 会话已保存，可用 --resume s_3f9a1c2b 继续
```

**关掉终端，重新开一个**，恢复：

```text
$ npx tsx app/main.ts --user u_1001 --resume s_3f9a1c2b
[resume] s_3f9a1c2b 已有 4 条消息，状态=active
（输入 /end 结束并生成报告，/quit 直接退出但保留会话）
你> 我们接着来，刚才那道索引题我答一下：能命中，因为三个列都在索引里，覆盖索引也算吧？
教练> [点评 6.0/10] 方向对，但有两处要纠正：最左前缀要求从 user_id 开始连续命中，status 用在第二位没问题；
      SELECT 里要取 amount，索引里没有，需要回表，所以不是覆盖索引。追问：如果只取 id 和 created_at 呢？

你> 那只取索引里有的列，就不用回表了。
教练> 对，这就是覆盖索引，EXPLAIN 的 Extra 会显示 Using index。下一题……

你> /end
教练> 本场共 1 题……（报告要点）……
[done] 本场已结束，平均分 6.0
```

再列一下：

```text
$ npx tsx app/main.ts --user u_1001 --list
session_id   岗位      模式     状态       题数    平均分  started_at
s_3f9a1c2b   后端开发    mock    finished     1    6.0  2026-12-29T10:12:03+00:00
```

换个用户 `--user u_2002 --list`，看不到 `u_1001` 的会话——隔离生效。

## 验收标准

做完上（6.9），拿这张表逐项验收：

| 编号 | 验收项 | 验收方式 | 通过标准 |
| --- | --- | --- | --- |
| A1 | 完整流程 | 新会话聊 3 轮 | 背景追问 → 出题 → 作答 → 评估点评（带分数）→ 追问 |
| A2 | 重启恢复 | `/quit` 后新进程 `--resume` | 打印「已有 N 条消息」，能接着上一题聊，不重新开场 |
| A3 | 会话隔离 | 同用户开两场 | 两场历史互不影响；`--list` 两条记录 |
| A4 | 用户隔离 | `--user u_2002 --list` | 看不到 `u_1001` 的会话；`--resume` 别人的会话报错 |
| A5 | 结束与报告 | `/end` | `finish_interview` 被调用，`status=finished`，`coach.db` 里有 `report` 和 `weak_tags` |
| A6 | 记录准确 | 查看 `sessions.qa_json` | 每题有 question_id、原始回答、score、feedback；题数与作答次数一致 |
| A7 | 题库不重复 | 连出 4 题 | 本场不重复出同一题号（题库不足时才允许提示「没题了」） |
| A8 | 上下文安全 | 聊到第 10 轮 | 不出现「tool_calls 未配对」等 400 错误；`agent.graph.getState` 的 `next` 为 `[]` |

第 7 条要留意一下：`pick_question` 靠 `sess.qa_records` 里的 `question_id` 去重，而 `question_id` 是 `evaluate_answer` 写进去的。如果模型只出题没评估（比如用户直接说「换一题」），同一题可能被再抽出来——这是已知取舍，6.11 复测会把它彻底解决（记录已问题目 id 列表）。

## 常见排错

| 现象 | 可能原因 | 排查 / 解决 |
| --- | --- | --- |
| `Error: Checkpointer requires one or more of the following "configurable" keys: "thread_id", ...` | `invoke` 没传 config | 检查 `threadConfig(session_id)` 是否传入 |
| `SQLITE_BUSY: database is locked` | 多个进程/实例同时写同一个 `.db` | better-sqlite3 是同步单连接，进程内没有「连接跨线程」的坑；并发高换 Postgres |
| `no such table: sessions` | 没调 `initDb()` | `CoachService` 构造函数里已调；直接调 repo 也要先 init |
| 教练不肯调 `evaluate_answer` | `description` 触发条件不清 / prompt 没要求 | prompt 第 3 步写「必须调用」；`description` 写清「候选人答完一题后调用一次」 |
| 点评里出现「参考答案」字样 | 模型把 tool 返回念出来 | prompt 加「不要把 reference_answer 直接念给候选人」；
  或在 `evaluateAnswer` 返回前裁掉 `improved_answer`（先不暴露） |
| 用户答完，教练直接出下一题没点评 | 模型跳步 | prompt 里把「先评估再出题」写成硬顺序；必要时用 `beforeModel` 检查上一轮是否调过工具 |
| 重启后 `--resume` 说 `已有 0 条消息` | checkpoint 与 sessions 用了不同的 `session_id` | 确认 `session_id == thread_id`，且用的是同一个 `checkpoints.db` |
| 同一题反复出 | 未评估导致 qa_records 为空 | 见上文；或接受并在 6.11 用已问列表去重 |

## 本节小结

- 6.9 搭出的是「没有长期记忆」的版本：会话管理 + 题库 + 三个工具（`pick_question` / `evaluate_answer` / `finish_interview`）+ `createAgent` + SQLite checkpointer。目的是先让「一场模拟面试」完整跑通。
- 两套存储分工：`checkpoints.db`（LangGraph 状态，`thread_id = session_id`）与 `coach.db`（业务表 `sessions`，存 QA 记录、报告、薄弱点标签）；所有读写都带 `user_id`。
- 工具三原则：`description` 写清触发时机；有副作用的写操作身份取 `runtime.context`；评分类子任务在工具内用 `temperature=0` + `withStructuredOutput` 稳定产出，结果落库。
- `CoachService` 用 `CoachContext(user_id, session_id, role, mode)` 承载每次运行的身份与角色，`runTurn` 只追加本轮用户输入，历史由 checkpointer 按 `thread_id` 自动接上；`--resume` 时先 `agent.graph.getState` 看已有多少消息再继续。
- 验收看 8 条：完整流程、重启恢复、会话隔离、用户隔离、结束出报告、记录准确、题库不重复、上下文安全；常见问题集中在 thread_id、SQLite 并发、工具触发时机和重复出题。
