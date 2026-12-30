# 2.8 RAG 查询优化：Query Rewrite 与 Multi-Query
> 第 2 章 · RAG 原理、向量数据库、混合检索与 Rerank

咱们的知识库和检索引擎到这里已经能跑了：混合检索两路并行，BM25 抓编号，向量抓语义，RRF 融合。看起来挺完善。

但你把真实用户的问题贴上去，会发现另一种失败：**检索没坏，是问题本身就不适合直接拿去检索。**

举几个真实的客服问题：

- “这个能退吗？”——哪个？退什么？
- “那大促的时候呢？”——上一轮在聊生鲜，这轮省略了主语。
- “我朋友说 15 天，是真的吗？”——“15 天”其实是 2024 旧版政策，用户问的是“我能不能 15 天内退”，但字面检索会去找“15 天”这条。
- “买了衣服穿了三天，不太合适，钱多久能回来，我有点急”——口语、寒暄、情绪、多个诉求混在一起。

把这种问题原封不动丢给 embedding，向量里混进了“我朋友说”“有点急”这些噪声，语义被稀释；丢给 BM25，命中的多半是“我”“的”“天”这种没用的碎片。

这一节就干一件事：**在检索之前，先把用户的“人话”翻译成“适合检索的查询”。**

## 为什么“查询”需要单独处理

RAG 里有个词叫**非对称检索**（asymmetric search）：查询通常很短、口语化、带指代；文档通常很长、书面化、表述完整。两者在语言分布上根本不对称。

2.2 节咱们用的 embedding 模型是“对称”的：一个短问句和一个长段落，算相似度还能用，但已经有点勉强。如果查询再短一点、再绕一点，向量就抓不住重点。

查询优化解决三件事：

| 用户问题的问题 | 优化动作 |
| --- | --- |
| 指代不明，缺上下文 | 结合对话历史改写，把“这个”“它”补成具体对象 |
| 口语化，缺关键词 | 改写成制度里的正式说法，例如“退钱”→“无理由退款” |
| 一个问法只有一种表述 | 生成多个互补查询，分别召回再合并 |
| 问题太具体，和文档表述差太远 | HyDE：先写一个假设答案，用答案去找答案 |

注意顺序：**改写（Rewrite）是必须做的，Multi-Query 和 HyDE 是按需加的。** 先做对最基础的一步，再谈扩展。

## Query Rewrite：把问题改写成“检索友好的查询”

最直接的办法：调一次 LLM，给它一个明确的改写指令。新建 `rag/llm.ts` 和 `rag/query-rewrite.ts`：

```ts
// rag/llm.ts —— 生成模型统一封装（DeepSeek，OpenAI 兼容接口）
import OpenAI from "openai";

import { DEEPSEEK_API_KEY, DEEPSEEK_BASE_URL, GEN_MODEL } from "./config";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatOptions {
  temperature?: number;
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;         // 单次请求超时（毫秒）；改写这类可选环节要能快速失败
}

const client = new OpenAI({ apiKey: DEEPSEEK_API_KEY, baseURL: DEEPSEEK_BASE_URL });

export async function chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<string> {
  const { temperature = 0, model, maxTokens, timeoutMs = 30_000 } = opts;
  const resp = await client.chat.completions.create(
    {
      model: model ?? GEN_MODEL,
      messages: messages as OpenAI.Chat.ChatCompletionMessageParam[],
      temperature,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    },
    { timeout: timeoutMs },
  );
  return (resp.choices[0].message.content ?? "").trim();
}
```

改写用的 prompt 有讲究，咱们逐条写清楚：

```ts
// rag/query-rewrite.ts —— Query Rewrite：把口语问题改写成检索友好的查询
import { chat, type ChatMessage } from "./llm";

export const REWRITE_SYSTEM = `你是企业售后知识库的“检索查询改写器”。你的输出只用于向量/关键词检索，不是给用户看的回答。
把用户的问题改写成一句适合检索查询的表达，遵守：
1. 结合对话历史补全指代和省略，把“这个”“它”“那……呢”换成具体对象；
2. 保留订单号、条款号、金额、天数、商品类别、部门等关键约束，不许改动或丢弃；
3. 去掉寒暄、情绪、重复和与检索无关的内容（如“我朋友说”“有点急”）；
4. 使用制度文件里常见的正式说法（例如“钱什么时候退回来”→“退款到账时效”）；
5. 不要回答问题，不要引入用户没提到的假设，不要改变问题原意；
6. 只输出改写后的查询本身，一行，不要编号、不要引号、不要解释。
如果原问题已经清晰完整，原样输出。`;

/** 结合历史做一次改写；任何异常都降级为原问题，绝不让改写拖垮主流程。 */
export async function rewriteQuery(question: string, history: ChatMessage[] | null = null,
                                   timeoutMs = 3000): Promise<string> {
  const messages: ChatMessage[] = [{ role: "system", content: REWRITE_SYSTEM }];
  if (history && history.length > 0) {
    const his = history.slice(-6).map((m) => `${m.role}: ${m.content}`).join("\n");
    messages.push({ role: "user", content: `【对话历史】\n${his}\n\n【当前问题】\n${question}` });
  } else {
    messages.push({ role: "user", content: question });
  }
  try {
    const raw = await chat(messages, { maxTokens: 120, timeoutMs });
    const out = raw.split(/\r?\n/)[0].trim().replace(/^["“”]+|["“”]+$/g, "");
    return out || question;
  } catch (e) {                                  // 超时、限流、解析失败都回退
    console.log(`[rewrite fallback] ${e}`);
    return question;
  }
}
```

跑一个对比，看它有没有把口语翻译成“制度语言”：

```ts
// demo-rewrite.ts
import type { ChatMessage } from "./rag/llm";
import { rewriteQuery } from "./rag/query-rewrite";

const cases: Array<[string, ChatMessage[] | null]> = [
  ["我买的东西不想要了，几天内能退？", null],
  ["那大促的时候呢？", [
    { role: "user", content: "我买的三文鱼到货不新鲜，能退吗？" },
    { role: "assistant", content: "生鲜类商品不支持无理由退款，但质量问题可上传照片申请售后。" },
  ]],
  ["我朋友说 15 天，是真的吗？", [
    { role: "user", content: "普通商品签收后多久可以无理由退款？" },
    { role: "assistant", content: "现行政策是签收后 7 天内。" },
  ]],
  ["订单 A1024 退款到哪张卡", null],
];
for (const [q, h] of cases) {
  console.log("原问题:", q);
  console.log("改写后:", await rewriteQuery(q, h));
  console.log("-".repeat(60));
}
```

输出示例：

```text
原问题: 我买的东西不想要了，几天内能退？
改写后: 普通商品签收后多少天内可以申请无理由退款？

原问题: 那大促的时候呢？
改写后: 大促期间生鲜类商品是否支持无理由退款，退款时效是多久？

原问题: 我朋友说 15 天，是真的吗？
改写后: 普通商品无理由退款时效是 7 天还是 15 天？

原问题: 订单 A1024 退款到哪张卡
改写后: 订单 A1024 退款原路退回到哪张银行卡
```

看第一句：“不想要了”→“无理由退款”，“几天内能退”→“签收后多少天内可以申请”。这两个词恰好是制度文档里的原文，改写后，**BM25 和向量两路都能对上**，召回率会比原句高一大截。

第二句是对话改写的典型：把“那大促的时候呢”补成了“大促期间生鲜类商品是否支持无理由退款”。这里有个风险——**如果它补错了主语**（比如历史里聊的是运费，它却补成退款），就会把检索带偏。所以改写 prompt 里专门加了“不要引入用户没提到的假设”，线上还要抽查改写的准确率。

第三句也有意思：模型把“15 天”这个错误前提转成了“7 天还是 15 天”的对比查询，这有助于检索到现行 7 天政策，而不是被“15 天”带跑。

**改写的边界要守住**：改写只做“表达转换”，不做“事实判断”。判断 15 天对不对，是 2.10 节生成阶段的事。

## Multi-Query：一个问题，多种问法，分别召回再合并

改写解决的是“一种更好问法”的问题。但有时候，一个问题确实可以从多个角度去检索：

- 用户问“退款要多久”，可能想找“审核时效”，也可能想找“到账时效”，还可能是“大促期间延长到 15 天”。
- 用户问“发票和退款有什么关系”，一半在发票，一半在退款。

这时候只改写出一条查询，就只能召回其中一个角度。Multi-Query 的做法是让 LLM 生成 N 条互补的查询，**每条各自检索，然后把结果按 chunk_id 合并、RRF 融合、去重**。

```ts
// rag/query-rewrite.ts（续）—— Multi-Query：一个问题扩展成多条互补查询
export const MULTI_SYSTEM = `你是检索查询扩展器。请把用户问题扩展成 3 条互补的检索查询，每行一条，不要编号、不要解释、不要回答问题：
- 第 1 条：用企业制度文件里的正式说法表达；
- 第 2 条：保留用户的口语表达和关键约束（金额、天数、订单号、商品类别）；
- 第 3 条：拆出问题涉及的核心实体与相关部门/流程（如财务部、人工审核、风控复核、到账时效）。
每条查询都要能独立检索，不要重复。`;

export async function generateMultiQueries(question: string, n = 3, timeoutMs = 4000): Promise<string[]> {
  let raw: string;
  try {
    raw = await chat(
      [
        { role: "system", content: MULTI_SYSTEM },
        { role: "user", content: question },
      ],
      { maxTokens: 200, timeoutMs },
    );
  } catch (e) {
    console.log(`[multi-query fallback] ${e}`);
    return [question];
  }
  const lines = raw
    .split(/\r?\n/)
    .map((ln) => ln.replace(/^[\-\d\.、\s]+/, "").trim().replace(/^["“”\s]+|["“”\s]+$/g, ""));
  const out = lines.filter((ln) => ln.length > 0 && ln.length <= 120);
  // 去重并限制数量；始终把原问题放在第一位，防止改写全军覆没
  const seen = new Set<string>();
  const result: string[] = [];
  for (const q of [question, ...out]) {
    if (!seen.has(q)) {
      seen.add(q);
      result.push(q);
    }
  }
  return result.slice(0, n + 1);
}
```

然后是合并逻辑。这里复用 2.6 节手写的 `rrfFuse`，把它放进 `rag/fusion.ts`：

```ts
// rag/fusion.ts —— 通用 RRF 融合（2.6 节的实现，挪到这里被多处复用）
export function rrfFuse(rankings: string[][], k = 60, topN = 5): Array<[string, number]> {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((docId, idx) => {
      const rank = idx + 1;
      scores.set(docId, (scores.get(docId) ?? 0) + 1 / (k + rank));
    });
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, topN);
}
```

```ts
// rag/query-rewrite.ts（续）—— 多查询检索：改写 → 扩展 → 逐条混合检索 → RRF 融合
import type { MilvusClient } from "@zilliz/milvus2-sdk-node";

import { rrfFuse } from "./fusion";
import { hybridSearch, type Hit } from "./hybrid";

export interface MultiQueryHit extends Hit {
  rrf_score: number;
  matched_queries: string[];
}

export async function multiQuerySearch(
  client: MilvusClient,
  question: string,
  opts: { topK?: number; perQueryK?: number; expr?: string; useRewrite?: boolean; maxQueries?: number } = {},
): Promise<MultiQueryHit[]> {
  const { topK = 5, perQueryK = 20, expr, useRewrite = true, maxQueries = 4 } = opts;
  const query = useRewrite ? await rewriteQuery(question) : question;           // 先改写主查询
  const queries = (await generateMultiQueries(query)).slice(0, maxQueries);     // 再扩展成多条
  const rankings: string[][] = [];
  const hitMap = new Map<string, Hit & { matched_queries: string[] }>();
  for (const q of queries) {
    const hits = await hybridSearch(client, q, { topK: perQueryK, candidateK: 30, expr });
    rankings.push(hits.map((h) => h.id));
    for (const h of hits) {
      const item = hitMap.get(h.id) ?? { ...h, matched_queries: [] };
      item.matched_queries.push(q);
      hitMap.set(h.id, item);
    }
  }
  const fused = rrfFuse(rankings, 60, topK);
  return fused
    .filter(([cid]) => hitMap.has(cid))
    .map(([cid, s]) => ({ ...hitMap.get(cid)!, rrf_score: s }));
}
```

用一个“多角度”的问题试一下：

```ts
// demo-multi-query.ts
import { getClient } from "./rag/store";
import { generateMultiQueries, multiQuerySearch, rewriteQuery } from "./rag/query-rewrite";

const q = "退款到底要多久，钱什么时候能回来？";
console.log("改写:", await rewriteQuery(q));
console.log("扩展查询:", await generateMultiQueries(await rewriteQuery(q)));
const client = getClient();
for (const h of await multiQuerySearch(client, q, { topK: 5 })) {
  console.log(`  ${h.rrf_score.toFixed(4)}  ${h.id.padEnd(22)} 命中查询数=${h.matched_queries.length}  ${h.heading ?? ""}`);
}
```

输出示例：

```text
改写: 退款审核时效和退款到账时效分别是多久？
扩展查询: [ '退款审核时效和退款到账时效分别是多久？', '退款审核需要多长时间，退款原路退回多久到账？', '退款多久能退回来', '财务部人工审核时效 到账时效' ]
  0.0498  refund-rules-v3#2   命中查询数=4  3. 到账时效
  0.0321  refund-rules-v3#1   命中查询数=4  2. 审核权限
  0.0164  refund-sop-v2#0     命中查询数=1  1. 自动审核范围
  0.0161  refund-sop-v2#1     命中查询数=1  2. 人工审核 SOP-RF-07
  0.0156  special-cases-v2#0  命中查询数=1  1. 大促期间
```

看“命中查询数”这一列：同一条块被 4 条查询同时命中，RRF 分数自然最高。多查询的价值就在这——**不同表述交叉验证，真正相关的块会在多路里反复出现，偶然撞上的块只会出现一次。**

## HyDE：先写答案，再用答案找答案

还有一种思路叫 HyDE（Hypothetical Document Embeddings）。它的出发点是：用户的问题和文档的“形态”不一样——问题是疑问句、口语化；文档是陈述句、书面化。哪怕 embedding 模型很强，这两者之间还是有鸿沟。

HyDE 的做法是反其道而行：**先让 LLM 根据问题“编”一个假设性的答案（假设文档），再把这个假设文档拿去检索。**

```ts
// rag/hyde.ts —— HyDE：先写一段假设答案，再用答案去检索
import type { MilvusClient } from "@zilliz/milvus2-sdk-node";

import { embedQuery } from "./embedding";
import { toHit, type Hit } from "./hybrid";
import { chat } from "./llm";
import { COLLECTION, OUTPUT_FIELDS } from "./store";

export const HYDE_SYSTEM = "你是售后政策专家。请用制度文档的口吻，写一段 80 字以内的回答草稿。不确定的数字可以合理假设，只输出正文。";

export async function hydeSearch(client: MilvusClient, question: string, topK = 5): Promise<Hit[]> {
  const draft = await chat(
    [
      { role: "system", content: HYDE_SYSTEM },
      { role: "user", content: question },
    ],
    { maxTokens: 160 },
  );
  console.log("[HyDE 草稿]", draft.slice(0, 60), "…");
  const res = await client.search({
    collection_name: COLLECTION,
    data: [await embedQuery(draft)],
    anns_field: "dense",
    params: { metric_type: "COSINE" },
    limit: topK,
    output_fields: OUTPUT_FIELDS,
  });
  return (res.results as Array<Record<string, any>>).map(toHit);
}
```

比如问“我朋友说 15 天，是真的吗”，LLM 可能写出“普通商品签收后 7 天内可申请无理由退款，大促期间延长至 15 天……”，这段话的表述和文档非常接近，检索命中率就上去了。

但 HyDE 有个**必须警惕的风险**：草稿是编的。如果模型假设“退款需要 30 天”，它就会去找“30 天”相关的文档，反而把错的拉进来。所以：

- HyDE 生成的草稿**只能用于检索，绝不能直接当答案**；
- 检索回来的原文才是证据，生成阶段仍然要严格基于原文、带引用；
- 领域里数字、时效特别敏感的场景，慎用 HyDE，或者要求草稿“不写具体数字，只描述流程”。

在实际项目里，HyDE 的使用频率远低于 Rewrite 和 Multi-Query。知道它是什么、什么时候可能有用（问题与文档表述差异极大、且草稿不会引入错误事实）就够了，不必一上来就上。

## 延迟与成本：加一次 LLM 调用要花多少钱

优化不是白来的。咱们算一下在回答链路里加这些环节的代价（数量级示意，实际以你的模型和网络为准）：

| 方案 | 额外 LLM 调用 | 额外检索 | 额外延迟 | 适用 |
| --- | --- | --- | --- | --- |
| 不改写 | 0 | 0 | 0 | 问题本身已含关键实体、编号，或延迟极敏感 |
| Query Rewrite | 1 次，输出 ~60 token | 0 | 约 0.4~1.0 s | 对话场景、口语化问题，**推荐默认开启** |
| Rewrite + Multi-Query（3 条） | 2 次 | 3 倍混合检索 | 约 0.8~1.8 s | 召回不足、问题跨多个主题 |
| HyDE | 1 次，输出 ~150 token | 0 | 约 0.5~1.2 s | 问题与文档表述差异极大、且草稿可控 |

注意两点：Multi-Query 增加的主要是**检索次数**，每次检索本身只有几十毫秒，真正的大头还是那一次 LLM 改写；这些调用可以和“取对话历史”“查用户权限”并行，实际体感增加没那么多。

## 降级策略：优化失败不能拖垮主流程

线上最怕的不是“改写效果不够好”，而是“改写接口一超时，整个问答就 500 了”。所以每一层优化都要有降级路径：

```text
收到问题
   │
   ├─ 规则判断：长度 < 8 字？含订单号/条款号？是/否类明确问题？ ──► 跳过改写，直接检索
   │
   ├─ rewriteQuery(timeoutMs=1500)
   │      ├─ 成功 ──► 用改写后的查询
   │      └─ 超时/报错 ──► 用原问题（打日志 + 计数器）
   │
   ├─ 混合检索 top20
   │      ├─ top1 分数正常（或 BM25 有命中）──► 直接 rerank
   │      └─ top1 分数偏低 / BM25 为空 ──► 触发 Multi-Query，扩展恢复
   │
   └─ rerank → 生成（带引用、可拒答）
```

几个具体做法：

- **超时**：改写单独设 1.5~3 秒超时，异常一律 `return question`，就是上面 `rewriteQuery` 里 `try/catch` 干的事。
- **规则短路**：查询里含 `A1024`、`SOP-RF-07` 这类编号，或已经是完整书面问句，直接跳过改写，省一次调用。
- **按需触发**：Multi-Query 不默认开，先看首轮召回质量（top1 分数、BM25 是否有命中的交集），不达标才扩展。
- **缓存**：同一问题的改写结果按 `hash(question + history_hash)` 缓存，热点问题不必反复调 LLM。
- **可观测**：记录“改写前后查询”“改写耗时”“是否走了降级”“Multi-Query 触发率”，这些数据是 2.11 节做错误归因时的关键证据。

## 常见坑与调优

**坑 1：改写把编号改丢了。** 用户问“A1024 退款到哪张卡”，LLM 可能改写成“订单退款原路退回到哪个账户”，`A1024` 没了，BM25 那一路直接废。解决办法：改写 prompt 里明确“保留编号不许改动”，同时在代码里做校验——原问题里匹配到的编号（正则 `[A-Z]{1,4}-?[A-Z]{0,4}-?\d{2,}`）必须出现在改写结果里，不出现就回退原问题。

**坑 2：改写过度泛化。** “退款 3000 元谁审核”被改成“大额退款的处理流程”，丢掉了 2000 元阈值这个关键信息，检索结果从“审核权限”漂到了“人工审核 SOP”。同样是校验：原问题里的数字必须保留。

**坑 3：Multi-Query 生成了一堆近义重复。** 3 条查询意思一样，等于花了 3 倍检索成本拿到 1 倍效果。在 prompt 里要求“每条从不同角度”，并且在代码里按字符 bigram Jaccard 去重（相似度 > 0.8 的丢掉）。

**坑 4：用改写后的问题回答用户，答非所问。** 改写只用于检索，**最终回答必须针对用户原问题**。2.10 节拼 prompt 时，问题要用原文，检索用改写后的 query，这两个参数别混。

**坑 5：改写模型和被检索语料“用词不一致”。** 通用 LLM 会把“退钱”改成“退款”，但你们制度里写的是“退款申请”，这没关系；但如果你们内部叫“逆向单”，模型不知道，改写也帮不上。这类领域词，要么在 prompt 里给几个示例，要么维护一份业务同义词表做规则替换。

**调优建议**：

- 改写 prompt 里给 2~3 个 few-shot 示例，比写十条规则有效。
- 用 `temperature=0`，并要求“只输出一行”，减少解析失败。
- 给改写加一个“置信度”信号：LLM 输出和原问题的字符重叠太高（几乎没改）或太低（改得面目全非），都回退原问题。
- 评估改写效果别用“看着像不像”，而是看检索指标：改写前后的 Recall@5、MRR 对比（2.11 节会给脚本）。改写后 Recall@5 提升不到 2 个点，就考虑关掉或者只对对话轮次开启。

## 本节小结

- 真实用户问题口语化、带指代、夹带噪声，直接检索会同时拖累向量和 BM25 两路，所以检索前要做查询优化。
- Query Rewrite 用 LLM 把问题改成制度语言、补全指代、保留编号与约束，是性价比最高、建议默认开启的一步，失败时必须回退原问题。
- Multi-Query 生成多条互补查询并行检索，按 chunk_id 合并后 RRF 融合去重，多次命中的块会自然浮到前面，代价是检索次数和一次额外 LLM 调用。
- HyDE 先写假设答案再检索，能弥合问句与文档的表述差异，但草稿只能用于检索、不能当答案，数字敏感场景慎用。
- 优化链路要有超时、规则短路、按需触发、缓存和可观测，改写只用于检索、回答仍针对原问题。
- 改写质量要用检索指标验证：保留编号和数字的校验 + Recall@5 前后对比，是判断“改写到底有没有用”的两把尺子。
