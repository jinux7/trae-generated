# 2.9 RAG Rerank 重排：候选文档精排与上下文压缩
> 第 2 章 · RAG 原理、向量数据库、混合检索与 Rerank

现在咱们的检索链路已经挺像回事了：查询改写、混合检索、RRF 融合，一口气召回 50 条，融合后取前 20。

可接下来这一步，很多人就直接把 top5 塞给模型了。问题来了：**这 top5 真的就是最相关的 5 条吗？**

大概率不是。向量和 BM25 都只看“查询和文档的相似度”，它们没有机会“仔细读一遍”。举个很典型的例子：

用户问“普通商品签收回执丢了还能无理由退款吗”，召回的 20 条里可能混着“签收后 7 天内无理由退款”“签收单补打流程”“质量问题换货”……向量分数这些段落都很接近，0.72、0.70、0.69，谁排前面全看模型心情。而真正相关的可能是靠后那条“签收凭证缺失时，以物流签收记录为准”。

**召回阶段要的是“别漏”，精排阶段要的是“排准”。** 这就是 Rerank 的活。

## 粗排与精排：两种完全不同的算法结构

要理解 Rerank 为什么能排得更准，得先看它和向量检索在模型结构上的区别。

**Bi-Encoder（双塔，向量检索用的就是它）**：

```text
查询  ──► [编码器] ──► 向量 q ─┐
                              ├──► 余弦(q, d) 打分
文档  ──► [编码器] ──► 向量 d ─┘
```

查询和文档**分别**编码，中间没有任何交互，最后只靠一个余弦相似度碰头。好处是文档向量可以提前全部算好、建索引，查询时只算一次编码 + 一次 ANN 搜索，快得飞起。坏处是信息损失大：查询里的“回执丢了”和文档里的“签收凭证缺失”能不能对上，全押在那一个 1536 维向量上，细节很容易被平均掉。

**Cross-Encoder（交叉编码器，Rerank 用的就是它）**：

```text
[查询] + [SEP] + [文档] ──► [编码器] ──► 相关性分数
```

查询和文档**拼在一起**送进同一个模型，模型内部的注意力可以逐词比对：“回执丢了”和“签收凭证缺失”是不是同一个意思？文档里那句“以物流签收记录为准”到底有没有回答问题？因为能看到全文和全部交叉关系，它的打分精度通常显著高于双塔。

代价也很直接：**每一条候选都要现场跑一次模型前向，没法预计算、没法建索引。** 20 条候选就是 20 次推理；50 条就是 50 次。所以 Cross-Encoder 只能用在“候选已经不多”的精排阶段，不能拿来做全库检索。

对比一下：

| 维度 | Bi-Encoder（向量召回） | Cross-Encoder（Rerank） |
| --- | --- | --- |
| 查询与文档是否交互 | 否，各自编码 | 是，拼接后一起过模型 |
| 能否预计算 / 建索引 | 能 | 不能 |
| 单次查询复杂度 | 1 次编码 + ANN | 候选数 × 1 次模型前向 |
| 排序精度 | 中 | 高 |
| 延迟 | 毫秒级 | 几十到几百毫秒（看模型和硬件） |
| 在链路里的位置 | 召回（粗排） | 精排 |

所以标准链路是：

```text
混合检索召回 Top 50  ──►  融合取 Top 20  ──►  Rerank 精排  ──►  截断 Top 5  ──►  拼进 Prompt
        （别漏）                （候选池）        （排准）          （控成本）
```

还有第三种：**用 LLM 来 rerank**（把查询和 20 条候选一起给模型，让它输出排序或逐条打分）。效果有时不错，但延迟高、成本高、输出不稳定（每次排的顺序可能不一样），还不容易做缓存。小规模实验可以玩，生产上更常见的是专门的 rerank 模型。

## 选什么 Rerank 模型

常见的选择有这么几类：

| 模型 | 语言 | 调用方式 | 说明 |
| --- | --- | --- | --- |
| `BAAI/bge-reranker-v2-m3` | 多语言含中文 | 本地 / 各类推理服务 | 目前中文 RAG 最常用的开源 rerank，精度和速度比较均衡 |
| `BAAI/bge-reranker-base` | 中英 | 本地 `@huggingface/transformers` | 轻量，CPU 也能凑合跑，适合入门 |
| Cohere `rerank-v3.5` | 多语言 | HTTP API | 托管服务，免运维，按量计费 |
| Jina `jina-reranker-v2-base-multilingual` | 多语言 | HTTP API | 同样有托管接口 |
| 各云厂商的 rerank 服务 | 中文好 | HTTP API | 国内访问方便，接口多为 `/v1/rerank` 风格 |

选型原则和 embedding 一样：**语言要匹配、上下文长度要够、延迟能接受、最好拿自建评估集比一比。** 中文政策文档，`bge-reranker-v2-m3` 基本是不会错的选择。

注意模型有输入长度上限（bge-reranker-v2-m3 一般按 512 token 左右配置，超出会被截断），所以送进去的 chunk 别太长——这也反过来说明 2.4 节“chunk 300~500 字”是合理的。

## 动手：接一个可替换的 Rerank 模块

咱们把调用封装成 `rag/rerank.ts`，同时支持 HTTP 服务和本地模型两条路，用环境变量切换，接口保持统一：

```bash
# .env 追加
RERANK_BACKEND=http            # http | local | none
RERANK_API_URL=https://api.siliconflow.cn/v1/rerank
RERANK_API_KEY=sk-xxxx
RERANK_MODEL=BAAI/bge-reranker-v2-m3
RERANK_TOP_N=5
```

走本地模型的话，再装一个 Transformers.js：`npm install @huggingface/transformers`（底层是 ONNX Runtime，首次运行会下载模型权重）。HTTP 那条路用 Node 内置的 `fetch` 就够了，不需要额外装 HTTP 库。

```ts
// rag/rerank.ts —— 可替换的 rerank 适配器（http / local / none）+ 上下文压缩
import type { Hit } from "./hybrid";

export type RerankBackend = "http" | "local" | "none";

const RERANK_BACKEND = (process.env.RERANK_BACKEND ?? "none") as RerankBackend;      // 没服务时默认 none，直接透传
const RERANK_API_URL = process.env.RERANK_API_URL ?? "";
const RERANK_API_KEY = process.env.RERANK_API_KEY ?? "";
const RERANK_MODEL = process.env.RERANK_MODEL ?? "BAAI/bge-reranker-v2-m3";
const RERANK_LOCAL_MODEL = process.env.RERANK_LOCAL_MODEL ?? "BAAI/bge-reranker-base";
const RERANK_TOP_N = Number(process.env.RERANK_TOP_N ?? "5");

export interface RerankHit extends Hit {
  rerank_score?: number;
}

/** 适配 /v1/rerank 风格接口（Cohere v2 / Jina / SiliconFlow 等返回结构基本一致）。 */
async function httpRerank(query: string, docs: string[]): Promise<Array<[number, number]>> {
  const resp = await fetch(RERANK_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RERANK_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: RERANK_MODEL,
      query,
      documents: docs,
      top_n: docs.length,
      return_documents: false,
    }),
    signal: AbortSignal.timeout(10_000),                 // 等价于 10 秒超时
  });
  if (!resp.ok) {
    throw new Error(`rerank http ${resp.status}: ${await resp.text()}`);
  }
  const data = (await resp.json()) as { results: Array<{ index: number; relevance_score: number }> };
  return data.results.map((r) => [r.index, Number(r.relevance_score)]);   // [{"index": 0, "relevance_score": 0.93}, ...]
}

// 首次调用才加载模型，避免启动变慢；动态 import，没装 @huggingface/transformers 时走 none/http 也不报错
let localRerankState: { tokenizer: any; model: any } | null = null;

/** 本地 Cross-Encoder（Transformers.js）：查询和文档配对送入模型，逐对打分。 */
async function localRerank(query: string, docs: string[]): Promise<Array<[number, number]>> {
  if (!localRerankState) {
    const { AutoTokenizer, AutoModelForSequenceClassification } = await import("@huggingface/transformers");
    const tokenizer = await AutoTokenizer.from_pretrained(RERANK_LOCAL_MODEL);
    const model = await AutoModelForSequenceClassification.from_pretrained(RERANK_LOCAL_MODEL);
    localRerankState = { tokenizer, model };
  }
  const { tokenizer, model } = localRerankState;
  const inputs = await tokenizer(Array(docs.length).fill(query), {
    text_pair: docs,                                     // 每个查询和对应文档拼成一对，等价于 [(query, d), ...]
    padding: true,
    truncation: true,
    max_length: 512,
  });
  const { logits } = await model(inputs);
  // rerank 模型只输出 1 个 logit，过 sigmoid 得到 0~1 的相关性分数
  const scores = logits.tolist().map((row: number[]) => 1 / (1 + Math.exp(-row[0])));
  return scores.map((s: number, i: number): [number, number] => [i, s]);
}

export async function rerank(query: string, hits: RerankHit[],
                             opts: { topN?: number; textKey?: string; backend?: RerankBackend } = {}): Promise<RerankHit[]> {
  const { topN = RERANK_TOP_N, textKey = "text", backend = RERANK_BACKEND } = opts;
  if (backend === "none" || hits.length <= 1) {
    return hits.slice(0, topN);
  }
  const docs = hits.map((h) => String(h[textKey] ?? "").slice(0, 1500));
  let pairs: Array<[number, number]>;
  try {
    pairs = backend === "http" ? await httpRerank(query, docs) : await localRerank(query, docs);
  } catch (e) {
    console.log(`[rerank fallback] ${(e as Error).name}: ${(e as Error).message}`);
    return hits.slice(0, topN);
  }
  const ranked = pairs
    .filter(([i]) => i >= 0 && i < hits.length)
    .map(([i, s]) => ({ ...hits[i], rerank_score: s }));
  ranked.sort((a, b) => (b.rerank_score ?? 0) - (a.rerank_score ?? 0));
  return ranked.slice(0, topN);
}
```

几个设计细节，都是踩坑换来的：

- **`backend=none` 时直接透传**，方便没有 rerank 服务的同学先跑通全流程，也让 A/B 对比变得简单。
- **异常统一降级**：rerank 服务超时、限流、返回格式不对，都不应该让用户看到 500，退回召回顺序即可。
- **送进去的文本要截断**（这里 1500 字），避免超过模型上下文或让单次请求过大。
- **保留原字段**：返回的还是原来的 hit 对象，只是多了一个 `rerank_score`，后面生成和评估都用同一个结构。

## 跑一遍：召回 Top20 → 精排 Top5

用一个“看着简单、其实很容易排错”的问题测试：

```ts
// demo-rerank.ts
import { hybridSearch } from "./rag/hybrid";
import { rerank } from "./rag/rerank";
import { getClient } from "./rag/store";

const client = getClient();
const q = "订单 A1024 退款原路退回到哪张卡，多久到账？";

const candidates = await hybridSearch(client, q, { topK: 20, candidateK: 50 });   // ① 混合召回 20 条
console.log("=== 召回顺序（前 8 条）===");
candidates.slice(0, 8).forEach((h, i) => {
  console.log(`  ${String(i + 1).padStart(2)}. ${h.id.padEnd(22)} ${h.heading ?? ""}`);
});

const top5 = await rerank(q, candidates, { topN: 5 });                            // ② 精排取 5 条
console.log("\n=== Rerank 之后 ===");
top5.forEach((h, i) => {
  console.log(`  ${String(i + 1).padStart(2)}. ${h.id.padEnd(22)} rerank=${(h.rerank_score ?? 0).toFixed(4)}  ${h.heading ?? ""}`);
});
```

输出示意（在你自己的库上跑，id 会随语料变化）：

```text
=== 召回顺序（前 8 条）===
   1. refund-rules-v3#2     3. 到账时效
   2. special-cases-v2#1    2. 跨境订单
   3. refund-rules-v3#1     2. 审核权限
   4. refund-sop-v2#0       1. 自动审核范围
   5. ticket-demo#0         工单示例 A1024
   6. refund-rules-v3#3     4. 运费承担
   7. refund-rules-v3#0     1. 无理由退款
   8. invoice-policy-v1#0   1. 发票红冲

=== Rerank 之后 ===
   1. ticket-demo#0         rerank=0.9312  工单示例 A1024
   2. refund-rules-v3#2     rerank=0.6140  3. 到账时效
   3. special-cases-v2#1    rerank=0.4873  2. 跨境订单
   4. refund-rules-v3#1     rerank=0.3120  2. 审核权限
   5. refund-sop-v2#0       rerank=0.1755  1. 自动审核范围
```

看 `ticket-demo#0`：混召排第 5，因为它一半是编号一半是答案，RRF 融合后不算最靠前；但 Cross-Encoder 把查询和文档拼在一起细看，发现“A1024”“原路退回”“尾号 8821 的银行卡”“3 个工作日”全对上了，直接顶到第一。**这就是 rerank 的价值：把“关键词命中 + 语义相关”结合起来重新判一次。**

分数也值得注意：rerank 分数是模型输出的相关性分数，一般 0~1，**跨模型、跨查询都不可比**。0.61 在不同问题下可能意味着完全不同的相关度，别拿它做全局阈值。

## 上下文压缩：不是所有召回内容都该进 prompt

精排到 Top5 之后，还有一步经常被忽略：**这 5 条原文加起来可能有两三千字，真的都有用吗？**

上下文是有价格的：token 费用、延迟、以及模型注意力被稀释。压缩手段有三档，从便宜到贵：

**1. 去重与合并（几乎零成本）**

- 同一个 chunk 在混合两路重复出现 → 按 `chunk_id` 去重（Milvus 原生混合检索已按主键归并）。
- 同一个文档相邻的 chunk（`chunk_idx` 相邻、`doc_id` 相同）→ 可以合并成一段，避免上下文里出现“前半句在这里、后半句在下面”。
- 内容高度相似的 chunk（余弦 > 0.95 或字符重叠高）→ 只保留 rerank 分数高的那条。

**2. 抽取关键句（低成本）**

只保留每条里和查询最相关的 1~2 句，其余用省略号。可以用 BM25/字符重叠给句子打分，也有更讲究的做法：用 cross-encoder 对“查询-句子”逐句打分，甚至用 LLMLingua 这类提示压缩工具。下面给一个不依赖模型的简单实现：

```ts
// rag/rerank.ts（续）—— 上下文压缩：去重 + 关键句抽取 + 总字符预算
function bigrams(text: string): Set<string> {
  const t = [...text].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).join("");     // 等价于只保留字母、数字和汉字
  const out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) {
    out.add(t.slice(i, i + 2));
  }
  return out;
}

function splitSentences(text: string): string[] {
  return text.split(/(?<=[。；！？])|\r?\n/).map((p) => p.trim()).filter((p) => p.length > 0);
}

/** 按与查询的字符二元组重叠，挑出最相关的句子，保持原顺序。 */
export function extractKeySentences(text: string, query: string, maxSentences = 2): string {
  const sents = splitSentences(text);
  if (sents.length <= maxSentences) {
    return text;
  }
  const q = bigrams(query);
  const scored = sents
    .map((s, i) => ({ i, overlap: [...bigrams(s)].filter((g) => q.has(g)).length }))
    .sort((a, b) => b.overlap - a.overlap);
  const keep = scored.slice(0, maxSentences).map((x) => x.i).sort((a, b) => a - b);
  return keep.map((i) => sents[i]).join("……");
}

/** 去重 + 关键句抽取 + 总字符预算裁剪。 */
export function compressHits(query: string, hits: RerankHit[], maxChars = 1500, maxSentences = 2): RerankHit[] {
  const seen = new Set<string>();
  const out: RerankHit[] = [];
  let used = 0;
  for (const h of hits) {
    const key = String(h.chunk_hash ?? "") || h.id;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const text = extractKeySentences(String(h.text ?? ""), query, maxSentences);
    if (used + text.length > maxChars && out.length > 0) {          // 预算不够就停，至少保留第一条
      break;
    }
    out.push({ ...h, text });
    used += text.length;
  }
  return out;
}
```

**3. 父子块（检索小块，喂大块）**

2.4 节提过：用小块（150 字）建向量、做检索，保证语义集中、命中准；命中后按 `parent_id` 换回它所属的大块（整节 800 字）给模型。这其实是“反向压缩”——检索时缩小，生成时放大。适合规则条文“前半句是条件、后半句是结论”的情况。

要不要压缩、压到什么程度，用一条原则判断：**压缩后 Top5 的 Recall 不掉，而 prompt token 明显下降**，那就压。用 2.11 节的评估脚本可以量化这件事。

## Rerank 到底有没有用：怎么评估

别凭感觉说“rerank 提升了效果”，得能拿出数字。评估方法很固定：

**离线对比法**：准备评估集（问题 + 相关的 chunk_id 集合），对每个问题：

1. 混合召回 Top20，记为列表 A；
2. A 的顺序直接当最终结果，计算 Recall@5、MRR@10；
3. 对 A 做 rerank 取 Top5，计算 Recall@5、MRR@10；
4. 对比两组指标，同时统计延迟 P50/P95。

```ts
// eval-rerank.ts —— 极简对比：不加 rerank vs 加 rerank
import { recallAtK, mrr } from "./rag/eval/metrics";        // 2.11 节实现（ndcgAtK 同理）
import { hybridSearch } from "./rag/hybrid";
import { rerank } from "./rag/rerank";
import { getClient } from "./rag/store";

interface EvalItem {
  question: string;
  relevant: string[];
}

const dataset: EvalItem[] = [
  { question: "订单 A1024 退款退到哪张卡", relevant: ["ticket-demo#0"] },
  { question: "大促期间退款时效多久", relevant: ["special-cases-v2#0"] },
  // ... 至少 30 条
];
const client = getClient();
const base: string[][] = [];
const reranked: string[][] = [];
for (const item of dataset) {
  const cands = await hybridSearch(client, item.question, { topK: 20, candidateK: 50 });
  const idsNoRerank = cands.map((h) => h.id);
  const idsRerank = (await rerank(item.question, cands, { topN: 5 })).map((h) => h.id);
  base.push(idsNoRerank);
  reranked.push(idsRerank);
}

for (const [name, preds] of [["无 rerank", base], ["有 rerank", reranked]] as const) {
  const r5 = preds.reduce((sum, p, i) => sum + recallAtK(p.slice(0, 5), dataset[i].relevant, 5), 0) / dataset.length;
  const m = preds.reduce((sum, p, i) => sum + mrr(p, dataset[i].relevant), 0) / dataset.length;
  console.log(`${name.padEnd(10)} Recall@5=${r5.toFixed(3)}  MRR=${m.toFixed(3)}`);
}
```

理想的结果大概长这样：

```text
无 rerank   Recall@5=0.781  MRR=0.702
有 rerank   Recall@5=0.906  MRR=0.884
```

如果 rerank 之后 Recall@5 反而掉了，八成是候选太少（召回阶段就漏了，rerank 救不回来），或者 chunk 太长被模型截断了。这是排查方向，不是 resume 的素材。

除了检索指标，最终还得看端到端：同样的 30 条问题，比较加 rerank 前后“答案是否正确、引用是否正确”的比例；延迟增加了多少毫秒。**只要检索指标提升、端到端正确率提升、延迟在预算内，rerank 就是值得的。**

## 常见坑与调优

**坑 1：对全库直接 rerank。** 有人图省事，不做向量检索，直接拿问题让 rerank 模型对几千条文档打分。这是拿 Cross-Encoder 当检索引擎用，延迟会炸。rerank 的输入永远应该是召回后的 20~50 条。

**坑 2：候选池太小。** 召回只取 5 条再 rerank，等于“只给 5 个候选人挑班长”，漏掉的答案 rerank 变不出来。候选池至少 20，条件允许 50。

**坑 3：chunk 太长被截断。** Cross-Encoder 的 max_length 有限，长 chunk 后半段根本没被读到，分数自然不高。把送入 rerank 的文本按 500~800 字截，同时保证 chunk 本身别太长。

**坑 4：把 rerank 分数当全局阈值。** rerank 分数跨查询不可比，“0.5 以下就拒答”这种规则在不同问题间会误杀。要阈值，就在同一查询内比较 top1 与 top2 的差距，或者用 2.11 节的标注集去标定。

**坑 5：中文问题用英文 rerank 模型。** 英文模型对中文语义打分很粗糙，甚至可能不如直接用向量分数。选模型时一定确认支持中文。

**坑 6：rerank 服务挂了没降级。** 线上 rerank 通常是外部 HTTP 服务，超时、限流、计费到期都可能发生。必须像上面 `rerank()` 那样 `try/catch` 降级，并打点记录降级次数。

**调优建议**：

- 候选数 20 是性价比很高的默认值；对延迟极度敏感的场景可以试 10，对比下 Recall 再决定。
- 本地部署时，rerank 模型放 GPU 上单次 20 条的延迟大约在 50~150ms；CPU 上会慢一个量级，建议用 Transformers.js 的量化/半精度版本（`dtype: "q8"` / `"fp16"`）或者直接走托管 API。
- `topN` 和最终 prompt 里的条数要一致（一般 4~6 条）。检索 20 → 精排 10 → 压缩到 5，是很多团队的稳定配置。
- 别把 rerank 当作“修复召回质量差”的手段。召回漏了，rerank 无能为力；先看 2.4 节的切块和 2.6 节的混合权重。
- 如果预算允许，可以做“双 rerank”：第一层轻量模型把 50 条筛到 20 条，第二层大点的模型把 20 条精排到 5 条。延迟换精度，适合候选特别多的场景。

## 本节小结

- 向量检索是 Bi-Encoder 粗排，快但有信息损失；Rerank 用 Cross-Encoder 把查询和文档拼在一起打分，精度更高但只能处理少量候选，两者是前后接力关系，不是替代关系。
- 标准链路是“混合召回 50 → 融合取 20 → rerank 取 5 → 压缩 → 生成”，rerank 的输入永远来自召回，不能直接对全库打分。
- Rerank 模块用 `http / local / none` 三种后端封装，统一返回带 `rerank_score` 的 hit，任何异常都降级为召回顺序，保证主流程不被打断。
- 上下文压缩分三档：去重合并（几乎免费）、关键句抽取（低成本，按句子与查询的重叠打分）、父子块（检索小块喂大块）；压缩后 Recall 不掉、token 明显下降才算划算。
- 用“不加 rerank vs 加 rerank”的离线对比来证明价值：Recall@5、MRR、端到端正确率、P95 延迟四个数一起看。
- 常见坑：候选太少、chunk 过长被截断、把 rerank 分数当全局阈值、中文场景用了英文模型、外部服务没做降级。
