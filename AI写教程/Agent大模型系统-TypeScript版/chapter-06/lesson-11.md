# 6.11 AI 面试教练 Agent 实战（下）：跨会话复测与 Agentic RAG
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

6.10 做完，教练记得你是谁了。但你冷静想想：**「记得你」不等于「帮你变好」**。

一个真正有用的面试教练，应该能做到三件事：

1. **复测**：上次联合索引答砸了，这次先拿一道同类题考你，答完告诉你「上次 4 分、这次 7 分，进步在两处，还差一处」；
2. **有依据**：出变体题、给参考答案、讲追问方向，去题库和面经里找依据，而不是凭模型瞎编；
3. **扛得住长对话**：一场聊 20 多轮、还要查好几次题库，上下文不炸、成本可控。

这一节咱们把剩下的三块拼上：**复测闭环**、**题库 Agentic RAG**、**摘要压缩**，最后用一组指标证明这个系统「确实在变好」，而不是自我感觉良好。

## 复测闭环：从薄弱点到分数对比

先把复测的数据流画出来：

```text
             （上一场结束）
       finalizeSession 写入 weakness:sql_index (importance 5, conf 0.86)
       + sessions namespace 存 {qa: [{tags:["sql_index"], score:4.0}]}
                    │
                    ▼
             （今天：--retest）
 ① get_weak_points()           → 按严重度排序的薄弱点标签 [sql_index, redis_persist]
 ② pick_question({ topic: "sql_index" }) → 同 tag 未做过的题（没有就拿原题重考）
 ③ 候选人作答 → evaluate_answer → score 7.0
 ④ get_retest_history(tag)    → 上次均值 4.0
 ⑤ record_retest_result(tag, 7.0)
      ├─ 若 score ≥ 7 且 delta ≥ 2：weakness importance -2；画像 weak_tags 移除；
      │                           写一条 strength 记忆；判定 improved
      └─ 否则：importance +1，weak_tags 保持，判定 still_weak
 ⑥ 生成复测报告：复测项、上次/本次分数、delta、结论
```

### 薄弱点的严重度怎么排

不是所有弱项都值得马上复测。咱们给个简单公式：

```text
severity = 0.5 × importance  +  0.3 × (1 - confidence)  +  0.2 × recency_bonus
```

其中 `recency_bonus = 1`（最近 7 天内暴露）到 `0`（超过 60 天）。重要、不确定、刚暴露的弱项排前面。教学示例里为了简单，只用了前两项，够说明问题。

### 代码：`app/memory/retest.ts`

```ts
// app/memory/retest.ts
import { createHash } from "node:crypto";

import { MemoryItemSchema, utcNow } from "../../models";
import { getManager } from "./service";
import { getStore, profileNs, sessionNs } from "./store";

export interface WeakPoint {
  id: string;
  key: string;
  tag: string;
  content: string;
  importance: number;
  confidence: number;
}

/** 按严重度排序当前 active 的 weaknesses。 */
export async function rankWeakPoints(userId: string, limit = 3): Promise<WeakPoint[]> {
  const mm = getManager();
  const severity = (m: { importance: number; confidence: number }) =>
    m.importance * 0.5 + (1 - m.confidence) * 0.3;

  const weak = (await mm.listItems(userId)).filter((m) => m.type === "weakness");
  weak.sort((a, b) => severity(b) - severity(a));
  return weak.slice(0, limit).map((m) => ({
    id: m.id,
    key: m.key,
    tag: m.key.slice(m.key.indexOf(":") + 1),
    content: m.content,
    importance: m.importance,
    confidence: m.confidence,
  }));
}

export interface HistoryRow {
  session_id: string;
  ended_at: string;
  avg: number;
  n: number;
}

/** 从 sessions namespace 里找所有涉及该 tag 的历史得分（按时间正序）。 */
export function historyScores(userId: string, tag: string): HistoryRow[] {
  const st = getStore();
  const rows: HistoryRow[] = [];
  for (const it of st.search(sessionNs(userId), { limit: 200 })) {
    const v = it.value as {
      session_id: string;
      ended_at?: string;
      qa?: { tags?: string[]; score?: number }[];
    };
    const scores = (v.qa ?? [])
      .filter((q) => (q.tags ?? []).includes(tag) && typeof q.score === "number")
      .map((q) => q.score as number);
    if (scores.length > 0) {
      rows.push({
        session_id: v.session_id,
        ended_at: v.ended_at ?? "",
        avg: Math.round((scores.reduce((s, x) => s + x, 0) / scores.length) * 10) / 10,
        n: scores.length,
      });
    }
  }
  rows.sort((a, b) => (a.ended_at < b.ended_at ? -1 : a.ended_at > b.ended_at ? 1 : 0));
  return rows;
}

export interface RetestResult {
  tag: string;
  score: number;
  last: number | null;
  delta: number | null;
  verdict: "improved" | "still_weak";
}

export async function recordRetest(
  userId: string,
  tag: string,
  score: number,
  sessionId: string,
): Promise<RetestResult> {
  const mm = getManager();
  const st = getStore();

  const prev = historyScores(userId, tag).filter((h) => h.session_id !== sessionId);
  const last = prev.length > 0 ? prev[prev.length - 1].avg : null;
  const delta = last !== null ? Math.round((score - last) * 10) / 10 : null;
  const verdict: RetestResult["verdict"] = score >= 7 && (delta === null || delta >= 2) ? "improved" : "still_weak";

  const key = `weakness:${tag}`;
  const note = `（${utcNow().slice(0, 10)} 复测 ${score} 分` + (last !== null ? `，上次 ${last} 分` : "") + "）";
  for (const m of (await mm.listItems(userId)).filter((x) => x.key === key)) {
    if (!m.content.includes(note)) {
      m.content = m.content.replace(/。+$/, "") + note;
    }
    if (verdict === "improved") {
      m.importance = Math.max(1, m.importance - 2);
      m.confidence = Math.min(1, m.confidence + 0.05);
    } else {
      m.importance = Math.min(5, m.importance + 1);
    }
    await mm.save(m); // 把 6.6 里 private 的 save 改成 public，这里才能直接调
  }

  const profile = await mm.getProfile(userId);
  if (verdict === "improved") {
    profile.weak_tags = profile.weak_tags.filter((t) => t !== tag);
    const mid =
      "m_" +
      createHash("sha1")
        .update(`${userId}|strength:${tag}|${utcNow()}`, "utf8")
        .digest("hex")
        .slice(0, 10);
    await mm.add(
      MemoryItemSchema.parse({
        id: mid,
        user_id: userId,
        type: "strength",
        key: `strength:${tag}`,
        tags: [tag],
        content:
          `复测 ${score} 分` + (delta !== null ? `，较上次 ${last} 分提升 ${delta}` : "") + "，已改善",
        confidence: 0.85,
        importance: 3,
        source: "retest",
        session_id: sessionId,
      }),
    );
  } else if (!profile.weak_tags.includes(tag)) {
    profile.weak_tags.push(tag);
  }
  profile.updated_at = utcNow();
  st.put(profileNs(userId), "profile", profile);
  return { tag, score, last, delta, verdict };
}
```

这里有三个设计点值得注意：

- **「改善」不等于「删除」**。`weakness:sql_index` 仍然 active，只是 `importance` 降了 2、内容里追加了复测记录。将来用户说「我上次 4 分这次 7 分」，证据都在。画像里的 `weak_tags` 才移除，让开场画像干净。
- **改善时写一条 `strength` 记忆**：复测通过就是强项证据，下次召回「优势」时能用到。
- **没改善就 `importance + 1`**：下次更优先复测它。这个正反馈让薄弱点排序「越弱越靠前」。

### 把复测能力做成工具

```ts
// app/retest-tools.ts
import { z } from "zod";

import { tool, type ToolRuntime } from "@langchain/core/tools";

import type { CoachContext } from "./context";
import { historyScores, rankWeakPoints, recordRetest } from "./memory/retest";

export const getWeakPoints = tool(
  async (_input: Record<string, never>, runtime: ToolRuntime<unknown, CoachContext>) =>
    JSON.stringify(await rankWeakPoints(runtime.context.user_id, 3)),
  {
    name: "get_weak_points",
    description: "复测模式下获取候选人历史薄弱点（按严重度排序）。复测开场时调用一次。",
    schema: z.object({}),
  },
);

export const getRetestHistory = tool(
  async ({ tag }, runtime: ToolRuntime<unknown, CoachContext>) => {
    const rows = historyScores(runtime.context.user_id, tag);
    return JSON.stringify({
      tag,
      history: rows.slice(-5),
      last: rows.length > 0 ? rows[rows.length - 1].avg : null,
    });
  },
  {
    name: "get_retest_history",
    description: "查询某个薄弱点标签的历史得分记录。复测出题前、点评对比时调用。",
    schema: z.object({
      tag: z.string().describe("薄弱点标签，如 sql_index、redis_persist"),
    }),
  },
);

export const recordRetestResult = tool(
  async ({ tag, score }, runtime: ToolRuntime<unknown, CoachContext>) =>
    JSON.stringify(await recordRetest(runtime.context.user_id, tag, score, runtime.context.session_id)),
  {
    name: "record_retest_result",
    description: "复测题评分完成后调用：记录复测结果，更新薄弱点重要度与画像，返回是否改善。",
    schema: z.object({
      tag: z.string().describe("薄弱点标签，如 sql_index、redis_persist"),
      score: z.number().min(0).max(10).describe("本次复测得分"),
    }),
  },
);
```

## 接上题库 Agentic RAG

复测时出「变体题」、给参考答案、解释追问方向，都需要题库和面经做依据。咱们把 6.8 的 `KnowledgeBase` 搬进项目，做成 `app/knowledge.ts`（把 6.8 里 `knowledge-base.ts` 的知识条目改成从 `app/question-bank.ts` + 面经条目拼出来，导出 `getKb()` 单例），再包一个检索工具：

```ts
// app/rag-tools.ts
import { z } from "zod";

import { tool, type ToolRuntime } from "@langchain/core/tools";

import type { CoachContext } from "./context";
import { getKb } from "./knowledge";

export const searchInterviewKb = tool(
  async ({ query, topic, top_k }, runtime: ToolRuntime<unknown, CoachContext>) => {
    const kb = getKb();
    const hits = kb.search(query, {
      role: runtime.context.role,
      topic: topic ?? null,
      topK: Math.max(1, Math.min(5, top_k)),
    });
    const maxScore = hits.length > 0 ? Math.max(...hits.map((h) => h.score)) : 0;
    const usableHits = hits.filter((h) => h.score >= 0.35).length;
    const out: Record<string, any> = {
      query,
      hits,
      max_score: maxScore,
      usable_hits: usableHits,
    };
    if (maxScore < 0.6 || usableHits < 2) {
      out["hint"] =
        "证据可能不充分：请改写查询（补同义词/拆具体考点/去 topic）再查一次，" +
        "最多再查 2 次；仍不足就直接说明题库缺少依据。";
    }
    return JSON.stringify(out);
  },
  {
    name: "search_interview_kb",
    description: "检索后端面试题库与面经片段。需要题目依据、参考答案、变体题、追问方向时调用。",
    schema: z.object({
      query: z
        .string()
        .describe('检索关键词，空格分隔，尽量包含同义词，如 "联合索引 最左前缀 覆盖索引 练习题"'),
      topic: z.string().optional().describe("可选标签过滤，如 sql_index、redis_persist、practice"),
      top_k: z.number().int().min(1).max(5).default(3).describe("返回 1-5 条"),
    }),
  },
);
```

在 `coachDynamicPrompt` 的复测分支里加上检索规则（6.8 已经验证过这条 prompt 写法）：

```text
【本次为复测模式】优先从历史薄弱点里挑题，先复测再出新题；作答后与历史分数对比。
【检索规则】需要参考答案、变体题、追问方向时，先调用 search_interview_kb；
第一次 max_score < 0.60 或缺少关键内容时，改写查询再查（最多 2 次）；回答里用 [KB-xx] 标注引用，
只能引用工具实际返回过的 id。题库里没有依据就直说，不要编题、不要编参考答案。
```

Agent 组装（`app/coach.ts` 最终版）：

```ts
import { createAgent, modelCallLimitMiddleware, summarizationMiddleware, toolCallLimitMiddleware } from "langchain";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

import { CHECKPOINT_DB } from "./config";
import { sessionContextSchema } from "./context";
import { getLlm } from "./llm";
import { coachDynamicPrompt } from "./prompts";
import { searchInterviewKb } from "./rag-tools";
import { getRetestHistory, getWeakPoints, recordRetestResult } from "./retest-tools";
import {
  correctMemory,
  evaluateAnswer,
  finishInterview,
  forgetMemory,
  pickQuestion,
  rememberAboutUser,
} from "./tools";

const SUMMARY_PROMPT = `你是对话摘要器，负责把 AI 面试教练与候选人的历史对话压成「面试状态摘要」。
必须保留（没提到写未提及）：1) 目标岗位、城市、面试时间；2) 背景：在职/在校、年限、技术栈；
3) 已暴露的薄弱点及证据（哪道题答错什么）；4) 用户偏好与要求；5) 已问题目编号与得分；
6) 双方约定但未完成的事项。不要保留寒暄与长篇点评原文，输出 250 字以内中文要点。

{messages}

摘要：`;

const checkpointer = SqliteSaver.fromConnString(CHECKPOINT_DB);

function createCoachAgent() {
  return createAgent({
    model: getLlm(0.3),
    tools: [
      // 6.9 / 6.10
      pickQuestion,
      evaluateAnswer,
      finishInterview,
      rememberAboutUser,
      correctMemory,
      forgetMemory,
      // 6.11
      getWeakPoints,
      getRetestHistory,
      recordRetestResult,
      searchInterviewKb,
    ],
    middleware: [
      coachDynamicPrompt, // 画像 + 召回 + 模式
      summarizationMiddleware({
        model: getLlm(0),
        trigger: { tokens: 6000 }, // 演示想早点看到效果可改成 { messages: 30 }
        keep: { messages: 12 },
        summaryPrompt: SUMMARY_PROMPT,
      }),
      modelCallLimitMiddleware({ runLimit: 12, exitBehavior: "end" }),
      toolCallLimitMiddleware({ toolName: "search_interview_kb", runLimit: 3, exitBehavior: "continue" }),
    ],
    checkpointer,
    contextSchema: sessionContextSchema,
  });
}
```

几个数值的来历：

- **`trigger: { tokens: 6000 }`**：一场面试 20 轮，每轮约 400~800 token，加上工具结果，在第 10 轮前后历史会到 5~6K，触发摘要；`keep: { messages: 12 }` 保留最近 6 轮原文，足够维持指代关系。
- **`modelCallLimitMiddleware({ runLimit: 12 })`**：单次用户输入最多 12 次模型调用。正常一轮是 1~3 次（评估、检索、回答），12 是很宽的安全线，超了说明循环出问题了。
- **`toolCallLimitMiddleware({ toolName: "search_interview_kb", runLimit: 3 })`**：单次输入最多查 3 次题库，和 prompt 里「最多再查 2 次」对上。

`--retest` 的 CLI 入口很简单：在 `parseArgs` 里加一个 `retest: { type: "boolean" }`，然后 `startSession(values.user, values.role, values.retest ? "retest" : "mock")`，`CoachContext.mode === "retest"` 就会触发动态 prompt 里的复测规则。

## 端到端跑一遍

```bash
# 第 1 场：模拟面试，暴露薄弱点
npx tsx app/main.ts --user u_1001 --role 后端开发
# 第 2 场：复测（新会话，但同一个 user）
npx tsx app/main.ts --user u_1001 --role 后端开发 --retest
```

第 1 场（节选）：

```text
[session] s_a1b2c3d4  user=u_1001  role=后端开发  mode=mock
你> 你好，我叫小林，准备 6 月后端开发面试，目标城市上海，在职两年，主要写 Python 和 FastAPI。
教练> 了解，小林。那直接从数据库开始。第一题：联合索引 (user_id, status, created_at)，
      WHERE status=1 AND user_id=42 ORDER BY created_at DESC 能命中吗？是不是覆盖索引？
你> 能命中，三个列都在索引里；覆盖索引……应该也算吧。
教练> [6.0/10] 方向对，但两处要纠：最左前缀必须从 user_id 开始连续命中；SELECT 里有 amount，
      索引里没有，要回表，所以不是覆盖索引。追问：只取 id 和 created_at 呢？
你> 那就不用回表。
教练> 对，这就是覆盖索引。下一题：Redis 的 RDB 和 AOF 有什么区别？
你> RDB 是快照，AOF 是写命令日志……重写的时候会阻塞主线程吧？
教练> [5.0/10] RDB/AOF 的基本区别说对了；但 AOF 重写由子进程完成，不阻塞主线程，
      fsync 策略才会带来阻塞和丢失的取舍。……
你> 今天就到这吧。
[done] 本场结束，平均分 5.5
[memory] 抽取写入：4 条，丢弃 0 条
         added      weakness:sql_index        ← 联合索引最左前缀顺序容易说反，覆盖索引判断偏弱
         added      weakness:redis_persist    ← AOF 重写是否阻塞主线程理解有误
         added      goal:target_role          ← 后端开发
         added      preference:answer_style   ← 先结论后展开
```

第 2 场，`--retest`（节选）：

```text
[session] s_e5f6a7b8  user=u_1001  role=后端开发  mode=retest
[resume-profile] 目标岗位=后端开发；历史薄弱点=redis_persist, sql_index；偏好=先结论后展开

你> 开始吧。
（教练内部：get_weak_points → pick_question({ topic: "sql_index" }) → 出题）
教练> 小林，上次联合索引那题 6 分，问题在最左前缀和覆盖索引。先复测一道：
      orders 表联合索引 (user_id, status, created_at)，改成 WHERE user_id=42 AND status=1，
      SELECT amount, created_at，ORDER BY created_at DESC。能命中吗？是覆盖索引吗？
你> 最左前缀从 user_id 开始，前两列等值命中，created_at 用于排序；但 SELECT 里有 amount，
    索引没有，要回表，所以不是覆盖索引。
教练> [评估 8.0/10] 这次答完整了：命中判断、排序、回表三个点都对。追问：如果再加 WHERE amount > 100？
你> 那 amount 不在索引里，得回表过滤。
教练> 对。……（评估后内部：get_retest_history(sql_index) → 上次 4.0；record_retest_result(sql_index, 8.0)
      → improved，delta +4.0）
教练> 复测结论：sql_index 上次 4.0、这次 8.0，提升 4 分，列为已改善。下一项复测 Redis 持久化：
      说说 AOF 重写会不会阻塞主线程？
你> 重写是子进程做的，不阻塞主线程；fsync always 每次都刷盘，最安全但最慢……
（教练内部：search_interview_kb({ query: "AOF 重写 子进程 fsync everysec 阻塞" }) → 命中 KB-07 0.6x →
      不够，改写 query: "AOF 重写 fork 子进程 缓冲区 fsync 策略 阻塞 丢失" → 命中 KB-07）
教练> [7.0/10] 这次说对了重写由子进程完成。补充一个容易漏的点 [KB-07]：重写期间主进程写命令
      会同时进 AOF 缓冲区和 AOF 重写缓冲区，子进程完成后主进程再把重写缓冲区追加进去……
你> 今天就到这吧。
[done] 本场结束，平均分 7.5
[retest-summary]
  标签              上次     本次     变化     判定
  sql_index         4.0     8.0     +4.0     improved
  redis_persist     5.0     7.0     +2.0     improved
[memory] 抽取写入：3 条；correction/strength：2 条；画像 weak_tags → []
```

PS：上面第 2 场里「上次 4.0」和「第 1 场平均 5.5」对不上是故意的——演示数据来自不同轮次，你真实跑出来的数字以 `coach.db` 和 `memory_store.json` 为准。重点是**结构**：先 `get_weak_points`，再出题，评完 `get_retest_history` 对比，`record_retest_result` 更新，最后给复测结论。

### 为什么复测要新开一场，而不是接着上次聊

有人会问：既然 checkpointer 能把上次的历史接上，复测直接 `--resume` 上一场不就行了？三个理由说明不行。第一，**成本**：上一场的 25 轮历史会一直跟着你，复测还没开始，上下文已经满了；第二，**污染**：上一场教练的点评全在 messages 里，这次答题时模型会看到「上次这题你答错了，正确答案是……」，等于开卷考试，复测分数虚高；第三，**数据**：`sessions` 表按 `session_id` 记录，同一场里既有 mock 又有 retest，平均分、薄弱点标签、报告全都混在一起，没法做前后对比。所以复测是**新 session、新 thread、同一个 user**：短期记忆清零，长期记忆照常加载。这一条正好是 6.1 讲的「短期 vs 长期」在真实项目里的分界线，面试时拿这个例子讲，特别有说服力。

## 评估：别凭感觉说「变好了」

到这一步，功能全了。接下来是区分「玩具」和「项目」的地方：**有没有指标**。给你五个能落地的指标。

先提前说一个我跑下来觉得挺反直觉的观察：**开了摘要压缩以后，记忆命中率并没有下降，个别 query 反而更准了。** 一开始我也想不通，后来看召回日志才明白：压缩把前几轮冗长的点评和工具结果清掉了，`messages` 变短，`lastHumanText` 拿到的是本轮真正的问题而不是被长回答冲淡的上下文；同时画像和召回是独立于 messages 的通道，压缩动不到它们。当然这个结论样本很小，不能当成定论，但它提醒你一件事：**压缩丢的是对话细节，不该丢也不该动结构化记忆**——这也是 6.3 说「关键状态别只存在 messages 里」的原因。写指标报告时，把这种「实验里发现的反常现象 + 你的解释」写进去，比干巴巴报几个数字更有分量。

### 1. 记忆命中率（Memory Hit Rate @3）

准备一份标注集：每条是一个「问题 → 应该被召回的 memory key」。

```ts
// scripts/eval-memory.ts
import type { MemoryItem } from "../models";
import { recallMemories } from "../app/memory/recall";

interface Label {
  q: string;
  expect: string[];
}

const LABELS: Label[] = [
  { q: "再考我一个吧，挑我现在最薄弱的", expect: ["weakness:sql_index", "weakness:redis_persist"] },
  { q: "我上次面试表现怎么样？哪块答得不好？", expect: ["episodic:s_20261218", "weakness:sql_index"] },
  { q: "点评的时候你按什么风格来？", expect: ["preference:answer_style"] },
  { q: "我目标是面什么岗位、想去哪个城市？", expect: ["goal:target_role", "goal:target_city"] },
  { q: "联合索引这块再帮我看看", expect: ["weakness:sql_index"] },
  { q: "我该先补哪块？", expect: ["weakness:sql_index", "weakness:redis_persist"] },
];

export function evaluateRecall(
  memories: MemoryItem[],
  labels: Label[] = LABELS,
  topK = 3,
): [number, [string, number, number, string[], string[]][]] {
  let hit = 0;
  let total = 0;
  const rows: [string, number, number, string[], string[]][] = [];
  for (const item of labels) {
    const { selected } = recallMemories(memories, item.q, { topK });
    const got = new Set(selected.map(([m]) => m.key));
    const expect = new Set(item.expect);
    const matched = [...got].filter((k) => expect.has(k)).sort();
    const missing = [...expect].filter((k) => !got.has(k)).sort();
    hit += matched.length;
    total += expect.size;
    rows.push([item.q, matched.length, expect.size, matched, missing]);
  }
  return [total > 0 ? hit / total : 0, rows];
}
```

输出示例：

```text
记忆命中率（Recall@3）= 9 / 11 = 0.818
  ✓ [2/2] 再考我一个吧，挑我现在最薄弱的     命中: ['weakness:redis_persist', 'weakness:sql_index']
  ✓ [2/2] 我上次面试表现怎么样？哪块答得不好？ 命中: ['episodic:s_20261218', 'weakness:sql_index']
  ✓ [1/1] 点评的时候你按什么风格来？         命中: ['preference:answer_style']
  ✓ [2/2] 我目标是面什么岗位、想去哪个城市？  命中: ['goal:target_city', 'goal:target_role']
  ✓ [1/1] 联合索引这块再帮我看看             命中: ['weakness:sql_index']
  ✗ [1/3] 我该先补哪块？                    命中: ['weakness:sql_index']  漏: ['weakness:redis_persist']
```

这个指标直接告诉你：**召回够不够用、权重和标签词表要不要调**。低于 0.8 就回去改 `TYPE_HINTS` / `KEY_KEYWORDS` / 权重。

### 2. 记忆准确率（写入质量）

从 `memory_store.json` 里随机抽 20 条 active 记忆，人工（或找同事）标注「对/错/过时」。`准确率 = 对 / 20`。目标 ≥ 90%。低于 90% 就回去收紧抽取提示词、提高置信度阈值。这个指标很土，但它是整条链路的源头——**垃圾进，垃圾出**。

### 3. 复测提升

对每个 `recordRetest` 的结果统计：`delta = score - last`，`improvement_rate = improved 数 / 复测数`。两场就有效果（+2 ~ +4），三到五场后看趋势。如果一直提升不了，先怀疑出题太简单或评分太松。

### 4. Token 成本与压缩效果

在 `CoachService.runTurn` 里记 usage，跑一场汇总：

```ts
import { collectUsage } from "./eval-usage"; // 即 6.8 里按 usage_metadata 累加的函数

// runTurn 里照旧 invoke 一次，拿到完整 messages 后统计用量
const result = await this.agent.invoke(
  { messages: [{ role: "user", content: userText }] },
  { ...threadConfig(sess.session_id), context: ctx },
);
this.lastUsage = collectUsage(result.messages);
```

对比「关闭摘要」和「开启摘要」两场的单场输入 token：

| 方案 | 场次轮数 | 单场累计输入 token | 每轮均值 | 平均延迟 |
| --- | --- | --- | --- | --- |
| 不压缩 | 20 | 41,200 | 2,060 | 5.8s |
| 摘要压缩（trigger 6000 / keep 12） | 20 | 22,800 | 1,140 | 3.9s |

（示意数据，你的真实值取决于点评长度和工具返回量。）**下降 30% 以上**就值得写进总结；如果没降，检查 `trigger` 是否根本没触发（打日志看摘要消息有没有出现）。

### 5. 延迟

`runTurn` 里用 `performance.now()` 前后包一下，记 p50 / p95。Agentic RAG 打开后延迟会涨，p95 超过你能接受的阈值（比如 8s），就要考虑：限制检索次数、把评分用的模型换小、流式输出先给「我看下题库」的过渡语。

汇总成一张表贴在你的项目 README 里：

| 指标 | 第 1 场 | 第 2 场（复测） | 目标 |
| --- | --- | --- | --- |
| 记忆命中率 Recall@3 | — | 0.82 | ≥ 0.80 |
| 记忆准确率 | — | 0.90 | ≥ 0.90 |
| 复测提升（均值） | — | +3.0 | ≥ +1.5 |
| 改善率 | — | 2/2 | ≥ 50% |
| 单场输入 token（压缩后） | — | 22,800 | 比不压缩 ↓30% |
| 平均延迟 | — | 3.9s | < 6s |

## 最终代码结构

```text
interview-coach/
├── models.ts
├── app/
│   ├── config.ts / llm.ts / context.ts / question-bank.ts / session-repo.ts
│   ├── prompts.ts                # COACH_SYSTEM_PROMPT + coachDynamicPrompt（6.9 / 6.10 / 6.11 规则拼装）
│   ├── tools.ts                  # pick_question / evaluate_answer / finish_interview + 记忆三工具
│   ├── retest-tools.ts           # get_weak_points / get_retest_history / record_retest_result
│   ├── knowledge.ts              # KnowledgeBase（6.8，改用项目题库 + 面经条目，导出 getKb）
│   ├── rag-tools.ts              # search_interview_kb
│   ├── coach.ts                  # CoachService：tools + middleware + checkpointer
│   ├── main.ts                   # --user --role --retest --resume --list --finalize
│   ├── eval-usage.ts             # collectUsage / 延迟统计
│   └── memory/
│       ├── store.ts              # JsonFileStore + namespace helpers
│       ├── manager.ts            # MemoryManager
│       ├── extractor.ts          # 抽取 + PII 过滤
│       ├── recall.ts             # 混合召回 + 格式化
│       ├── retest.ts             # rankWeakPoints / historyScores / recordRetest
│       └── service.ts            # finalizeSession / forgetWithCascade
├── scripts/
│   └── eval-memory.ts            # 记忆命中率评估
├── data/memory_store.json
├── checkpoints.db
└── coach.db
```

## 验收用例

| 编号 | 场景 | 期望行为 | 怎么检查 |
| --- | --- | --- | --- |
| B1 | 第 1 场里答错联合索引 | 结束抽取后 `weakness:sql_index` active、`importance≥4`、画像 `weak_tags` 含 `sql_index` | `memory_store.json` |
| B2 | 第 2 场 `--retest` 开场 | 不重新问背景；先复测 sql_index；system prompt 含画像与召回 | 打印 `coachDynamicPrompt` 的返回值 |
| B3 | 复测答得好（≥7 且 delta≥2） | `record_retest_result` 返回 `improved`；importance 降 2；画像 weak_tags 移除；新增 `strength:sql_index` | store + 报告 |
| B4 | 复测仍答砸（<7） | 返回 `still_weak`；importance +1；weak_tags 保留 | store |
| B5 | 问「AOF 重写阻塞吗，给参考答案」 | 调用 `search_interview_kb`；不足会改写再查；回答带 `[KB-07]`，无编造 id | 轨迹日志 + 引用校验 |
| B6 | 闲聊「你刚才说什么」 | 不调用任何检索工具 | 轨迹日志 |
| B7 | 单次提问最多调用 `search_interview_kb` 3 次 | 第 4 次被 `toolCallLimitMiddleware` 拦住 | 日志 / 单测 |
| B8 | 一场聊满 20 轮 | 历史中出现摘要消息；`messages` 条数稳定在 12~16；token 比不压缩降 ≥30% | `agent.graph.getState` + usage 统计 |
| B9 | 用户说「你记错了，我不面算法岗」 | `correct_memory`；旧值 superseded；新值 + correction 记忆；画像更新 | store |
| B10 | 用户说「把离职原因删掉」 | 记忆硬删、画像字段清空、历史摘要中的原话被替换 | store + sessions |

## 常见问题排查

| 症状 | 可能原因 | 排查 |
| --- | --- | --- |
| 复测开场没提薄弱点 | `finalizeSession` 没跑 / `weak_tags` 为空 | 查 `memory_store.json`；用 `--finalize <sid>` 补跑 |
| 每次都抽到同一题 | `evaluate_answer` 没写 `question_id`，`asked` 为空 | 查 `coach.db` 的 `qa_json`；prompt 要求传 question_id |
| 复测对比说「没有历史」 | 历史场次的 `sessions` 文档缺 `qa` 或 tags 不匹配 | 查 `sessions` namespace；确认 tag 与题库 tags 同名 |
| 复测完 weak_tags 没移除 | `recordRetest` 没被调用，或 verdict 是 `still_weak` | 看 `record_retest_result` 的返回 JSON |
| 摘要一直不触发 | `trigger` 写成字符串，或阈值太高 | 打印 `agent.graph.getState` 里消息条数；用 `{ messages: 30 }` 试触发 |
| 摘要触发后教练忘了背景 | 摘要没保留画像字段；画像又没注入 | 检查 `SUMMARY_PROMPT` 字段清单 + `renderProfileBlock` |
| 回答里出现不存在的 `[KB-13]` | 没有引用校验；prompt 规则没写死 | 加 `checkCitations`，日志告警并重生成 |
| `data/memory_store.json` 越来越大 | 软删除未清理 / 没有容量上限 | 定期 `purgeDeleted` 与 `enforceCapacity`；生产用 Postgres |
| 延迟突然变高 | 模型多轮补查 / 评估模型太重 | 看 `collectUsage` 的 `model_calls`；限制 `runLimit`，评估用更小模型 |
| 同一用户并发开两场 | checkpoint 串写、sessions 交叉 | 前端加会话锁；后端按 `session_id` 隔离，禁止并发 invoke 同一 thread |

## 本节小结

- 复测闭环：`get_weak_points`（按严重度排序）→ 同 tag 出题/重考 → `evaluate_answer` → `get_retest_history` 对比 → `record_retest_result` 判定 improved/still_weak（改 importance、移出 weak_tags、写 strength 记忆或提升重要度）→ 复测报告。
- 题库 RAG 用 `search_interview_kb` 工具接进 Agent，返回 `hits/max_score/usable_hits/hint`；prompt 规定补查与引用规则；`toolCallLimitMiddleware({ runLimit: 3 })` + `modelCallLimitMiddleware({ runLimit: 12 })` 兜底。
- 长会话用 `summarizationMiddleware({ trigger: { tokens: 6000 }, keep: { messages: 12 } })` 压缩，中文摘要提示词按下游需要列 6 类字段；验收看「摘要出现、消息条数稳定、token 降 ≥30%」。
- 五个指标：记忆命中率 Recall@3（标注集 6 条 query）、记忆准确率（抽检 20 条）、复测提升与改善率、token 成本（压缩前后对比）、延迟 p50/p95；数字要能贴到 README 里，别凭感觉说「变好了」。
- 排障最常见的四件事：finalize 没跑、question_id 没传导致重复出题、tags 不同名导致对比不到历史、摘要 trigger 不生效。
