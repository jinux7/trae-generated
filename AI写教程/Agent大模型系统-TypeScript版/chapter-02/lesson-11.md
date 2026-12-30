# 2.11 RAG 质量评估：Recall@K、MRR 与 Faithfulness
> 第 2 章 · RAG 原理、向量数据库、混合检索与 Rerank

到这里，咱们已经搭出了一套挺完整的 RAG：清洗切块、向量库、混合检索、查询改写、rerank、带引用生成。

然后你兴冲冲地把 `chunk_size` 从 400 改成 300，把权重从 0.6/0.4 改成 0.5/0.5，上线。

老板问你：“改了之后效果变好了吗？好多少？”

你：“感觉……好像好一点？”

“感觉”在工程上不成立。这一节就来解决“怎么证明它变好了、好多少、问题出在哪”这件事。

## 评估为什么要分两层

RAG 有两个独立的环节，它们的失败方式完全不同，所以评估也分两层：

```text
用户问题 ──► [检索层] ──► 候选片段 ──► [生成层] ──► 答案
              │                          │
              ▼                          ▼
     Recall@K / MRR / nDCG      Faithfulness / 答案正确率 / 拒答正确率
     （有标准答案，可精确计算）      （部分需要 LLM 或人工判定）
```

先看一个关键认知：**如果检索层没把正确的片段找回来，生成层再强也写不出正确答案**（除非模型自己知道，但那叫幻觉，不叫本事）。所以排查问题要自外向内：先看检索指标，再看生成指标。

## 检索指标：四个你天天会听到的名字

假设某条问题的标注是“相关的 chunk 是 B 和 D”，系统返回的 top5 依次是 `A, B, C, D, E`。咱们用它把四个指标算一遍。

**1. Hit Rate@K（命中率）**：top-K 里只要有一条相关就算 1。

```text
Hit@5 = 1        （因为 B 和 D 都在里面）
```

**2. Recall@K（召回率）**：相关条目被找回了几成。

```text
Recall@5 = |{B, D} ∩ {A,B,C,D,E}| / |{B, D}| = 2 / 2 = 1.0
```

如果返回的是 `A, B, C, F, G`，那 Recall@5 = 1/2 = 0.5。

**3. MRR（Mean Reciprocal Rank，平均倒数排名）**：第一个相关结果排在第几位，就取它的倒数，再对所有问题求平均。

```text
这条问题第一个相关项是 B，排第 2 → RR = 1/2 = 0.5
```

MRR 最关心“用户第一眼看到的对不对”，适合只有一个正确答案的场景（问答、工单定位）。

**4. nDCG@K（归一化折损累计增益）**：带位置折扣的排序质量指标。

```text
DCG@K  = Σ  rel_i / log2(i + 1)            （i 从 1 开始）
nDCG@K = DCG@K / IDCG@K                     （IDCG 是理想排序的 DCG）
```

手算一下 `A, B, C, D, E`，相关度按 1/0 记：

```text
DCG@5  = 0/log2(2) + 1/log2(3) + 0/log2(4) + 1/log2(5) + 0/log2(6)
       = 0 + 0.6309 + 0 + 0.4307 + 0 = 1.0616
IDCG@5 = 1/log2(2) + 1/log2(3) = 1 + 0.6309 = 1.6309
nDCG@5 = 1.0616 / 1.6309 = 0.651
```

nDCG 比 Recall 更“挑剔”：同样找回 2 条，排在前面比排在后面得分高。

| 指标 | 关心什么 | 适合回答的问题 |
| --- | --- | --- |
| Hit Rate@K | 有没有找到 | “系统到底能不能找到答案” |
| Recall@K | 找回了几成 | “召回阶段是否漏掉了相关文档” |
| Precision@K | 返回的里面有多少是对的 | “上下文里有多少噪声” |
| MRR | 第一条相关项排多前 | “用户/模型第一眼看到的是不是对的” |
| nDCG@K | 整体排序质量 | “重排/融合有没有让排序变好” |

**RAG 检索评估里最常用的是 Recall@K 和 MRR**：Recall 衡量召回能力，MRR/nDCG 衡量排序能力。像咱们这种“一条问题通常对应 1~2 个相关块”的政策问答，MRR 特别直观；如果一条问题可能对应多个条款，就用 Recall@5 / nDCG@5。

把实现写进 `rag/eval/metrics.ts`：

```ts
// rag/eval/metrics.ts —— 检索层指标：Hit Rate / Recall@K / Precision@K / MRR / nDCG@K

/** Hit@K：top-K 里只要有一条相关就算 1。 */
export function hitRate(topIds: string[], relevant: string[], k = 5): number {
  const rel = new Set(relevant);
  return topIds.slice(0, k).some((id) => rel.has(id)) ? 1.0 : 0.0;
}

/** Recall@K：相关条目被找回的比例。 */
export function recallAtK(topIds: string[], relevant: string[], k = 5): number {
  const rel = new Set(relevant);
  if (rel.size === 0) {
    return 0.0;
  }
  const hit = topIds.slice(0, k).filter((id) => rel.has(id)).length;
  return hit / rel.size;
}

/** Precision@K：返回的 K 条里有多少是相关的，用来看上下文里的噪声比例。 */
export function precisionAtK(topIds: string[], relevant: string[], k = 5): number {
  const rel = new Set(relevant);
  return topIds.slice(0, k).filter((id) => rel.has(id)).length / k;
}

/** MRR：第一个相关项所在名次的倒数（单条问题），多条问题取平均才是 Mean。 */
export function mrr(topIds: string[], relevant: string[]): number {
  const rel = new Set(relevant);
  for (let i = 0; i < topIds.length; i++) {
    if (rel.has(topIds[i])) {
      return 1.0 / (i + 1);
    }
  }
  return 0.0;
}

/** nDCG@K：带位置折扣的排序质量，除以理想排序的 DCG 做归一化。 */
export function ndcgAtK(topIds: string[], relevant: string[], k = 5): number {
  const rel = new Set(relevant);
  let dcg = 0;
  topIds.slice(0, k).forEach((id, idx) => {
    if (rel.has(id)) {
      dcg += 1 / Math.log2(idx + 2);            // 名次从 1 开始，折扣因子是 log2(rank + 1)
    }
  });
  let ideal = 0;
  for (let rank = 1; rank <= Math.min(rel.size, k); rank++) {
    ideal += 1 / Math.log2(rank + 1);
  }
  return ideal > 0 ? dcg / ideal : 0.0;
}
```

## 先建一个标注评估集

没有标注集，上面所有指标都是空谈。冷启动不用追求大，**30~50 条就能看出趋势**，关键在质量。标注集长这样（`data/eval_set.jsonl`）：

```json
{"id": "q01", "question": "东西不想要了，几天内能退？", "relevant": ["refund-rules-v3#0"], "type": "paraphrase"}
{"id": "q02", "question": "退款 3000 元谁来审核，多久出结果？", "relevant": ["refund-rules-v3#1", "refund-sop-v2#1"], "type": "multi_hop"}
{"id": "q03", "question": "订单 A1024 退款退到哪张卡？", "relevant": ["ticket-demo#0"], "type": "exact_id"}
{"id": "q04", "question": "SOP-RF-07 是什么流程？", "relevant": ["refund-sop-v2#1"], "type": "exact_id"}
{"id": "q05", "question": "大促期间退款时效多久？", "relevant": ["special-cases-v2#0"], "type": "paraphrase"}
{"id": "q06", "question": "退款后发票怎么处理？", "relevant": ["invoice-policy-v1#0"], "type": "direct"}
{"id": "q07", "question": "那大促的时候呢？", "relevant": ["special-cases-v2#0"], "needs_history": true, "type": "dialogue"}
{"id": "q08", "question": "可以指定顺丰上门取件吗？", "relevant": [], "type": "unanswerable"}
```

建标注集的几个实操经验：

- **来源要杂**：真实客服日志、运营同学猜的“用户会怎么问”、自己按文档反向造的题，各占三分之一。全是自己造的题，评估结果会偏乐观。
- **按类型打标签**（`paraphrase` 改述、`exact_id` 编号、`multi_hop` 多跳、`dialogue` 对话指代、`unanswerable` 无答案）。分类统计比总平均更有指导意义——比如你会看到“编号类涨了、改述类没动”，就知道该调哪一路。
- **`unanswerable` 也要标**。答案不在库里的问题，检索层可能还会返回一些结果，关键看生成层是否正确拒答。这类问题建议单独统计“拒答正确率”，不要混进 Recall 平均里。
- **chunk_id 要和切块版本对齐**。`refund-rules-v3#0` 这种 ID 依赖 2.4 节的 `CHUNKER_VERSION`。改了切块参数，标注集必须重新对一遍，否则所有指标都失真。可以在标注文件里存 `"chunker_version": "2026.12-v1"`，跑评估时校验。
- **标注对不齐时，可以下沉到文档级**：用 `doc_id` 当 relevant（只问“有没有召回该文档的块”），虽然粗糙但更稳定，适合冷启动阶段。

## 跑检索评估：三种配置横向对比

有了指标和标注集，写一个批量评估脚本，把“纯向量 / 混合 / 混合+rerank”三种配置一起测：

```ts
// eval/run-retrieval-eval.ts —— 同一份评估集上横评三种检索配置
import fs from "node:fs";

import { hitRate, mrr, ndcgAtK, recallAtK } from "../rag/eval/metrics";
import { denseSearch, hybridSearch } from "../rag/hybrid";
import { rerank } from "../rag/rerank";
import { getClient } from "../rag/store";

interface EvalRow {
  id: string;
  question: string;
  relevant: string[];
  type: string;
  needs_history?: boolean;
}

const DATASET: EvalRow[] = fs
  .readFileSync("data/eval_set.jsonl", "utf8")
  .split(/\r?\n/)
  .filter((line) => line.trim().length > 0)
  .map((line) => JSON.parse(line) as EvalRow);
const EXPR = 'status == "active" AND json_contains_any(acl, ["public", "dept:cs"])';
const client = getClient();

async function retrieve(mode: string, question: string): Promise<string[]> {
  if (mode === "dense") {
    return (await denseSearch(client, question, { topK: 20 })).map((h) => h.id);
  }
  const cands = await hybridSearch(client, question, { topK: 20, candidateK: 50, expr: EXPR });
  if (mode === "hybrid_rerank") {
    return (await rerank(question, cands, { topN: 5 })).map((h) => h.id);
  }
  return cands.map((h) => h.id);
}

async function evaluate(mode: string): Promise<Record<string, number>> {
  const rows = DATASET.filter((r) => r.relevant.length > 0);          // 无答案题不参与检索指标
  const m: Record<string, number[]> = { "hit@5": [], "recall@5": [], "recall@20": [], mrr: [], "ndcg@5": [] };
  for (const r of rows) {
    const ids = await retrieve(mode, r.question);
    m["hit@5"].push(hitRate(ids, r.relevant, 5));
    m["recall@5"].push(recallAtK(ids, r.relevant, 5));
    m["recall@20"].push(recallAtK(ids, r.relevant, 20));
    m.mrr.push(mrr(ids, r.relevant));
    m["ndcg@5"].push(ndcgAtK(ids, r.relevant, 5));
  }
  return Object.fromEntries(
    Object.entries(m).map(([k, v]) => [k, v.reduce((a, b) => a + b, 0) / v.length]),
  );
}

for (const mode of ["dense", "hybrid", "hybrid_rerank"]) {
  const res = await evaluate(mode);
  const line = Object.entries(res).map(([k, v]) => `${k}=${v.toFixed(3)}`).join("  ");
  console.log(mode.padEnd(15) + line);
}
```

输出会是这样一张表（数字是示意，跑你自己的数据才有意义）：

```text
dense           hit@5=0.840  recall@5=0.813  recall@20=0.867  mrr=0.735  ndcg@5=0.742
hybrid          hit@5=0.880  recall@5=0.853  recall@20=0.933  mrr=0.782  ndcg@5=0.790
hybrid_rerank   hit@5=0.933  recall@5=0.920  recall@20=0.933  mrr=0.878  ndcg@5=0.897
```

怎么读这张表：

- `dense → hybrid`：**Recall@20 从 0.867 到 0.933**，说明混合检索把之前漏掉的编号类、精确术语类问题捞回来了。这一步主要提升“召回”。
- `hybrid → hybrid_rerank`：**Recall@20 不变（本来就是 0.933），但 MRR 从 0.782 到 0.878、Recall@5 从 0.853 到 0.920**。因为 rerank 只对 20 条候选重排，它**不可能提升 Recall@20，只能提升 top5 内的排序**。这个现象是判断“rerank 是否真的在起作用”的最直接证据。
- 如果 `hybrid_rerank` 的 Recall@5 反而下降，说明 rerank 模型或截断方式有问题（比如 chunk 太长被截断），要回去查 2.9 节。

同一套脚本还可以用来测“改写前 vs 改写后”：把 `retrieve` 里加一步 `rewriteQuery()`，对比 Recall@5 的变化，这就是 2.8 节说的“改写有没有用，用指标说话”。

## 生成指标：Faithfulness 和其他三个

检索对了，生成就一定对吗？不一定——模型可能过度外推、可能忽略资料、可能答非所问。生成层的评估指标，常见的有四个：

| 指标 | 问的问题 | 判定方式 |
| --- | --- | --- |
| **Faithfulness（忠实度/接地性）** | 答案里的每个事实陈述，能被检索到的资料支持吗？ | 把答案拆成若干 claim，逐条判断是否能从 context 推出；= 被支持的 claim / 总 claim |
| **Answer Relevancy（答案相关性）** | 答案有没有正面回答用户的问题？ | 让 LLM 从答案反推问题，看和原问题像不像；或直接打分 |
| **Context Precision（上下文精确度）** | 检索到的片段里，相关的比例高不高、排得靠前不靠前 | 逐条判断片段是否相关，算加权平均 |
| **Context Recall（上下文召回率）** | 参考答案里的每个要点，在检索到的上下文里能找到吗？ | 把标准答案拆 claim，逐条看 context 是否包含 |

这套指标体系基本来自 RAGAS 这个评估框架（Python 生态的开源项目，官方文档 https://docs.ragas.io ），它做的事情就是把这几个原本模糊的概念变成可计算的分数。你可以借用它的思路和指标定义，也可以像咱们这样在 TypeScript 里自己实现轻量版。

**自己实现时，最实用的三条**：

1. **Faithfulness（LLM 评审）**：把问题、答案、context 给一个评审模型，让它逐条列出答案里的 claim，并判断“支持 / 不支持 / 部分支持”。这张表前面讲了，它最能抓“编造”和“外推”。
2. **数字一致性（纯代码，零成本）**：答案里出现的每个数字（金额、天数、比例、编号）必须能在 context 里找到，否则标记为可疑。这条规则能抓住大部分“编数字”的错误，比如资料写 7 天，答案写 10 天。
3. **拒答正确率**：对 `unanswerable` 类问题，检查是否 `res.refused === true`；对 `answer` 类问题，检查是否没有误拒答。两条都要看，只看一条会导致模型“什么都不答”也能拿高分。

```ts
// eval/run-generation-eval.ts —— 生成层评估：Faithfulness + 数字一致性 + 拒答正确率
import fs from "node:fs";

import { generateAnswer } from "../rag/generate";
import { hybridSearch } from "../rag/hybrid";
import { chat } from "../rag/llm";
import { rerank } from "../rag/rerank";
import { getClient } from "../rag/store";

const JUDGE_PROMPT = `你是 RAG 答案评审员。给定【问题】【参考资料】【答案】，请判断答案是否完全被参考资料支持。
只输出 JSON：{"faithfulness": 0 或 1, "unsupported": ["不被支持的陈述，最多3条"], "reason": "一句话原因"}
判定标准：
- 答案中每个数字、条件、部门、时效，都能在参考资料中找到原文或直接推论 → 1；
- 出现参考资料没有的结论、外推、或把两个条款拼错 → 0。
`;

const NUM_RE = /\d+(?:\.\d+)?/g;

interface JudgeVerdict {
  faithfulness: number;
  unsupported?: string[];
  reason?: string;
}

interface EvalRow {
  id: string;
  question: string;
  relevant: string[];
  type: string;
}

async function judgeFaithfulness(question: string, answer: string, context: string): Promise<JudgeVerdict> {
  const raw = await chat(
    [
      { role: "system", content: JUDGE_PROMPT },
      { role: "user", content: `【问题】${question}\n【参考资料】\n${context}\n【答案】${answer}` },
    ],
    { temperature: 0.0, maxTokens: 200 },
  );
  const m = raw.match(/\{[\s\S]*\}/);
  try {
    return m ? (JSON.parse(m[0]) as JudgeVerdict) : { faithfulness: 0, reason: "judge parse failed" };
  } catch {
    return { faithfulness: 0, reason: `judge parse failed: ${raw.slice(0, 50)}` };
  }
}

/** 答案里的数字必须都能在上下文里找到——零成本抓“编数字”。 */
function numberConsistency(answer: string, context: string): boolean {
  return [...answer.matchAll(NUM_RE)].every((m) => context.includes(m[0]));
}

const client = getClient();
const EXPR = 'status == "active" AND json_contains_any(acl, ["public", "dept:cs"])';
const rows: EvalRow[] = fs
  .readFileSync("data/eval_set.jsonl", "utf8")
  .split(/\r?\n/)
  .filter((line) => line.trim().length > 0)
  .map((line) => JSON.parse(line) as EvalRow);

const stats = { answered: 0, faithful: 0, numOk: 0, refuseOk: 0, refuseTotal: 0 };
for (const r of rows) {
  const cands = await hybridSearch(client, r.question, { topK: 20, candidateK: 50, expr: EXPR });
  const hits = await rerank(r.question, cands, { topN: 5 });
  const res = await generateAnswer(r.question, hits);
  const context = hits.map((h) => String(h.text ?? "")).join("\n");
  if (r.relevant.length === 0) {                              // 无答案题：应该拒答
    stats.refuseTotal += 1;
    stats.refuseOk += Number(res.refused);
    continue;
  }
  if (res.refused) {                                          // 该答却拒答，单独统计
    continue;
  }
  stats.answered += 1;
  const verdict = await judgeFaithfulness(r.question, res.answer, context);
  stats.faithful += Number(verdict.faithfulness ?? 0);
  stats.numOk += Number(numberConsistency(res.answer, context));
  console.log(`${r.id} faithful=${verdict.faithfulness} unsupported=${JSON.stringify(verdict.unsupported ?? [])}`);
}

console.log("\n== 汇总 ==");
console.log(`被回答的问题数: ${stats.answered}`);
console.log(`Faithfulness: ${((stats.faithful / Math.max(stats.answered, 1)) * 100).toFixed(1)}%`);
console.log(`数字一致率: ${((stats.numOk / Math.max(stats.answered, 1)) * 100).toFixed(1)}%`);
console.log(`无答案题拒答正确率: ${((stats.refuseOk / Math.max(stats.refuseTotal, 1)) * 100).toFixed(1)}%`);
```

输出示例：

```text
q01 faithful=1 unsupported=[]
q02 faithful=1 unsupported=[]
q03 faithful=1 unsupported=[]
q05 faithful=1 unsupported=[]
...
== 汇总 ==
被回答的问题数: 30
Faithfulness: 93.3%
数字一致率: 96.7%
无答案题拒答正确率: 85.7%
```

注意一个方法论问题：**用同一个模型既生成答案又当评审，会有“自恋偏差”。** 理想情况下评审用另一个更强的模型或人工；条件不允许时，至少要让评审 prompt 足够严格（要求列出 unsupported 陈述），并且定期人工抽检 20 条校准。条件允许的话，换成专门的评估服务或 RAGAS 的现成实现会更省事。

## 错误归因：一条 badcase 到底错在哪

指标告诉你“不好”，但你还需要知道“哪里不好”。按链路分成四层来归因：

```text
坏 case：用户问“大促退款几天”，答案说“7 天”

Step 1  答案对不对？ ──► 不对
Step 2  正确的 chunk 在库里吗？ ──► 在（special-cases-v2#0）
Step 3  它在召回 top20 里吗？
          ├─ 不在 ──► 召回问题（改写/embedding/混合权重）或切块问题（答案被切碎）
          └─ 在 ──► 再看 Step 4
Step 4  它在 rerank 后的 top5 里吗？
          ├─ 不在 ──► 排序问题（rerank 模型、候选太多、chunk 太长被截断）
          └─ 在 ──► 生成问题（prompt 约束、冲突条款、上下文过长、模型能力）
```

形成一张排查表：

| 现象 | 最可能的层级 | 先查什么 | 常见修复 |
| --- | --- | --- | --- |
| 正确 chunk 在库里都找不到 | 解析/切块 | 原文有没有被切碎、表格有没有丢 | 调 chunk_size、按标题切、表格转句 |
| chunk 在库里，top20 召不回 | 召回 | 改写是否丢编号、混合权重、embedding 模型 | 加改写、调权重、换模型 |
| top20 有，top5 没有 | 排序 | rerank 是否生效、候选数、截断长度 | 调 rerank、扩候选、缩短 chunk |
| top5 有，答案错 | 生成 | prompt 是否允许外推、资料是否冲突、引用是否错位 | 补 prompt 规则、加数字校验、去冲突 |
| 答案对，引用错 | 生成/解析 | `[n]` 映射、编号越界、模型乱标 | 加强约束、后置校验、重试 |
| 该拒答没拒答 | 生成 | 是否有“近邻误判”、prompt 拒答出口 | 补拒答规则、加测试 case |
| 不该拒答却拒答 | 召回/生成 | 检索为空、阈值太严、prompt 太保守 | 放宽阈值、检查过滤条件 |

这个归因流程要在项目里形成固定动作：**每周收集 badcase → 归类 → 修 → 跑评估集回归 → 上线看线上指标**。这就是改进闭环，没有它，调参就是碰运气。

线上还要盯几个“活指标”：拒答率、平均引用条数、用户点踩率、转人工率、P95 延迟、token 成本。离线评估集告诉你“有没有退步”，线上指标告诉你“用户到底满不满意”。

## 常见坑与调优

**坑 1：评估集太小或全是自己造的题。** 10 条题的评估结果波动极大，改个参数就 ±0.1。至少 30 条，最好 50~100 条，并且混入真实用户问题。

**坑 2：标注和切块版本脱节。** 改了 `chunk_size` 之后 chunk_id 全变了，还用旧标注跑，会得出“效果暴跌”的错误结论。把 `CHUNKER_VERSION` 写进评估集元数据，跑之前先校验。

**坑 3：只看一个指标。** 只看 Recall@5 会忽略排序质量，只看 MRR 会忽略多答案场景。检索看 Recall + MRR/nDCG，生成看 Faithfulness + 拒答正确率，至少四个数一起看。

**坑 4：拿 LLM 评审判定“答得对不对”却不校验。** 评审模型自己也可能错。让评审输出结构化结果（分数 + 不支持的陈述 + 原因），人工抽查校准，比一个 0/1 数字有用得多。

**坑 5：忘了测“拒答”。** 很多团队评估集里全是能回答的问题，结果模型变得越来越“敢答”，线上拒答率趋近于零，编造率上升。无答案题至少要占评估集的 15~20%。

**坑 6：离线好看、线上翻车。** 离线评估集是你自己选的题，线上用户的问法五花八门。解决办法是定期从线上日志里采样新问题，补充进评估集，并关注线上拒答率、转人工率的变化。

**调优建议**：

- 评估脚本要能“一键跑三配置”，结果落成一个 CSV（`fs.writeFileSync` 几行就够），方便每次改动前后对比。
- 指标按问题类型分组报：改述类、编号类、多跳类、对话类分别看，能直接看出是哪一路在拖后腿。
- 每次只改一个变量（`chunk_size`、权重、rerank 模型、prompt 规则），否则不知道是谁起的作用。
- 把评估当成 CI 的一部分：每次改 prompt 或检索参数，先跑一遍，指标掉了就拦住。

## 本节小结

- RAG 评估要分检索层与生成层：检索层用 Recall@K、Hit Rate、MRR、nDCG 这套有标准答案的客观指标，生成层用 Faithfulness、答案相关性、Context Precision/Recall 等指标。
- 标注集 30~50 条起步，混合真实日志与自造问题，按类型打标签，并标注 `unanswerable` 题；标注用的 chunk_id 必须与 `CHUNKER_VERSION` 对齐。
- 对比实验能解释每个组件的作用：混合检索主要提升 Recall@20，rerank 不改变 Recall@20 但显著提升 Recall@5 和 MRR，这就是“它在干活”的证据。
- 生成层最实用的是三条：LLM 评审的 Faithfulness、零成本的数字一致性校验、无答案题的拒答正确率；注意生成与评审不要总用同一个模型。
- 错误归因按“切块 → 召回 → 排序 → 生成”四层定位，每一层对应不同的修复动作；badcase 修完要进回归集。
- 离线指标防退步，线上指标（拒答率、点踩率、转人工率、延迟、成本）看效果，两者一起才构成改进闭环。
