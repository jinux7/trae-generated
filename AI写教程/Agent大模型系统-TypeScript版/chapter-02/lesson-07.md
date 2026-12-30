# 2.7 实战：使用 Milvus 实现 BM25 与混合检索
> 第 2 章 · RAG 原理、向量数据库、混合检索与 Rerank

上一节咱们把 BM25 和 RRF 的公式从头推了一遍，还手写了一个迷你版。这一节把公式收起来，用 Milvus 内置能力把混合检索真正跑起来。

好消息是：你不需要自己折腾中文分词、不需要自己维护倒排索引、也不需要自己写 RRF。Milvus 从 2.5 开始内置了基于 BM25 的全文检索，把“文本 → 分词 → 稀疏向量 → 倒排索引 → BM25 打分”整条链路都收进了服务端，你只需要在 schema 里声明三样东西。

## 前提：版本与部署形态

先把门槛说清楚，不然跑不通会白折腾半天：

| 项目 | 要求 |
| --- | --- |
| 服务端 | Milvus Standalone / Distributed / Zilliz Cloud，版本 **≥ 2.5** |
| Node SDK | `@zilliz/milvus2-sdk-node ≥ 2.5`（本文按最新 2.x 的 API 写） |
| Milvus Lite | **不行**。Node 的 JS SDK 没有嵌入式 Lite 模式，官方文档也标注全文检索暂不支持 Lite（在 roadmap 上），不同版本行为有差异 |
| 服务端 analyzer | `chinese` 分词器（基于 jieba），中文必须配 |

检查一下你当前的环境：

```ts
// check-env.ts —— 检查服务端版本、collection 与索引
import { COLLECTION, getClient } from "./rag/store";

const client = getClient();
const { version } = await client.getVersion();
const cols = await client.listCollections();
const idx = await client.listIndexes({ collection_name: COLLECTION });
console.log("server version:", version);
console.log("collections:", cols.data);
console.log("indexes:", idx.data);
```

输出类似：

```text
server version: 2.5.10
collections: [ 'policy_chunks' ]
indexes: [ 'dense', 'sparse' ]
```

如果 `listIndexes` 里只有 `dense`，说明你之前在 2.5 节把 `WITH_BM25` 设成了 `false`。需要删表重建：

```ts
// 注意：会清空 collection 里的数据，重建后要重新跑 demo-milvus.ts 灌数据
process.env.WITH_BM25 = "true";          // 必须在加载 rag/store 之前设置，所以用动态 import
const { createCollection, getClient } = await import("./rag/store");
await createCollection(getClient(), true);
```

## BM25 在 Milvus 里是怎么组装起来的

回忆 2.5 节 `rag/store.ts` 里的 schema，做全文检索需要三个字段 + 一个 Function：

```text
字段 text     VARCHAR, enable_analyzer: true, analyzer_params: { type: "chinese" }
                  │
                  │ 插入/查询时：中文分词 → 词项（term）
                  ▼
Function      FunctionType.BM25，input_field_names: ["text"], output_field_names: ["sparse"]
                  │ 服务端自动把词项转成 BM25 稀疏向量（term_id → 权重）
                  ▼
字段 sparse   SPARSE_FLOAT_VECTOR，索引 SPARSE_INVERTED_INDEX，metric=BM25
                  │ 倒排索引记录 term → 文档列表，以及 df、文档长度等语料统计
                  ▼
查询：client.search({ data: ["用户的原始问题"], anns_field: "sparse",
                      params: { metric_type: "BM25" }, ... })
```

四个关键点，每一句都是踩过坑的：

1. **`text` 字段必须 `enable_analyzer: true`**，否则加 BM25 Function 时会直接报错。
2. **`sparse` 字段不需要维度**（`SPARSE_FLOAT_VECTOR` 没有 `dim` 参数），也不需要你手动填值。插入时**只传 `text`**，服务端自动算 sparse。如果你手动塞了 `sparse`，要么报错，要么写入异常。
3. **BM25 索引的 `metric_type` 必须写 `"BM25"`**，索引类型用 `SPARSE_INVERTED_INDEX`，可以带 `bm25_k1`、`bm25_b`、`inverted_index_algo` 这几个参数。
4. **查询时传原始文本**，不是向量：`data: ["用户问题"]`。Milvus 会在服务端做同样的分词，再算 BM25 分。

还有一个细节：**BM25 的 `text` 字段不支持作为 `output_fields` 返回稀疏向量本身**。Milvus 官方 FAQ 明确说了，稀疏向量只用于内部打分，不能输出。你要给模型看原文，就返回 `text` 字段；想看分数，就看搜索结果的 `distance`（JS SDK 里每条命中把它映射成 `score`，对 BM25 来说是分数，越高越相关）。

## 先单独跑通 BM25 全文检索

不用混合，先确认关键词这一路是活的。新建 `rag/hybrid.ts`：

```ts
// rag/hybrid.ts —— Milvus 全文检索 + 混合检索封装
import { MilvusClient, RRFRanker, WeightedRanker } from "@zilliz/milvus2-sdk-node";

import { embedQuery } from "./embedding";
import { COLLECTION, OUTPUT_FIELDS } from "./store";

export interface Hit {
  id: string;
  score: number;
  [key: string]: any;                 // output_fields 里的字段（chunk_id、text、heading…）直接摊平在命中上
}

export interface SearchOptions {
  topK?: number;
  expr?: string;
}

export interface HybridSearchOptions extends SearchOptions {
  candidateK?: number;
  mode?: "rrf" | "weighted";
  weights?: [number, number];
  k?: number;
}

/** JS SDK 把 distance 映射成 score，并把 output_fields 摊平到每条命中上，这里统一收敛成 Hit。 */
export function toHit(h: Record<string, any>): Hit {
  return { ...h, id: String(h.id), score: Number(h.score ?? h.distance) };
}

/** 纯 BM25 全文检索：data 传原始文本，服务端自动分词并算分。 */
export async function bm25Search(client: MilvusClient, query: string,
                                 opts: SearchOptions = {}): Promise<Hit[]> {
  const { topK = 5, expr } = opts;
  const res = await client.search({
    collection_name: COLLECTION,
    data: [query],                                  // 注意：原始字符串，不是向量
    anns_field: "sparse",
    params: { metric_type: "BM25" },
    limit: topK,
    filter: expr,
    output_fields: OUTPUT_FIELDS,
  });
  return (res.results as Array<Record<string, any>>).map(toHit);
}

/** 纯向量检索，用于和 BM25、混合结果做对比。 */
export async function denseSearch(client: MilvusClient, query: string,
                                  opts: SearchOptions = {}): Promise<Hit[]> {
  const { topK = 5, expr } = opts;
  const res = await client.search({
    collection_name: COLLECTION,
    data: [await embedQuery(query)],
    anns_field: "dense",
    params: { metric_type: "COSINE", params: { ef: 64 } },
    limit: topK,
    filter: expr,
    output_fields: OUTPUT_FIELDS,
  });
  return (res.results as Array<Record<string, any>>).map(toHit);
}

/** 稠密 + BM25 两路并行召回，再用 RRF 或加权方式融合。 */
export async function hybridSearch(client: MilvusClient, query: string,
                                   opts: HybridSearchOptions = {}): Promise<Hit[]> {
  const { topK = 5, candidateK = 50, expr, mode = "rrf", weights = [0.6, 0.4], k = 60 } = opts;
  // 每个子请求就是一个普通对象：anns_field + data + params + limit，过滤条件 expr 也挂在这里
  const reqs = [
    {
      data: [await embedQuery(query)],
      anns_field: "dense",
      params: { metric_type: "COSINE", params: { ef: 64 } },
      limit: candidateK,                           // 每路多召回，给融合留空间
      expr,                                        // 过滤条件挂在每一路上
    },
    {
      data: [query],                               // BM25 路：传原始文本
      anns_field: "sparse",
      params: { metric_type: "BM25" },
      limit: candidateK,
      expr,
    },
  ];
  // RRFRanker / WeightedRanker 是工厂函数，直接调用，不能 new
  const rerank = mode === "rrf" ? RRFRanker(k) : WeightedRanker(weights);
  const res = await client.hybridSearch({
    collection_name: COLLECTION,
    data: reqs as any,                             // 子请求的 limit 没进 SDK 类型，运行时才读，这里断言一下
    rerank,
    limit: topK,
    output_fields: OUTPUT_FIELDS,
  });
  return (res.results as Array<Record<string, any>>).map(toHit);
}
```

注意 `expr` 的默认值是 `undefined`，即不带过滤；一旦传入表达式，两路都会按它过滤。

然后跑一个对比脚本：

```ts
// demo-bm25.ts
import { getClient } from "./rag/store";
import { bm25Search, denseSearch, hybridSearch, type Hit } from "./rag/hybrid";

const client = getClient();

function show(title: string, hits: Hit[]): void {
  console.log(`  [${title}]`);
  for (const h of hits) {
    console.log(`    ${h.score.toFixed(4)}  ${h.id.padEnd(22)} ${h.heading ?? ""}`);
  }
}

for (const q of ["SOP-RF-07 人工审核怎么走", "钱啥时候能退回来", "退款 3000 元谁来审核"]) {
  console.log("\nQ:", q);
  show("BM25   ", await bm25Search(client, q, { topK: 3 }));
  show("Dense  ", await denseSearch(client, q, { topK: 3 }));
  show("Hybrid ", await hybridSearch(client, q, { topK: 3 }));
}
```

在 11 个 chunk 的小库上，输出大概是这个意思（真实排序会因 embedding 模型版本略有浮动）：

```text
Q: SOP-RF-07 人工审核怎么走
  [BM25   ]
    8.1420  refund-sop-v2#1    2. 人工审核 SOP-RF-07
    1.2087  refund-sop-v2#0    1. 自动审核范围
    0.6021  refund-rules-v3#1  2. 审核权限
  [Dense  ]
    0.6512  refund-sop-v2#1    2. 人工审核 SOP-RF-07
    0.6203  refund-sop-v2#2    3. 风控复核
    0.5988  refund-rules-v3#1  2. 审核权限
  [Hybrid ]
    0.0323  refund-sop-v2#1    2. 人工审核 SOP-RF-07
    0.0301  refund-rules-v3#1  2. 审核权限
    0.0288  refund-sop-v2#0    1. 自动审核范围

Q: 钱啥时候能退回来
  [BM25   ]
    （空：没有命中任何词项）
  [Dense  ]
    0.6880  refund-rules-v3#2  3. 到账时效
    0.5122  special-cases-v2#1 2. 跨境订单
    0.4771  refund-rules-v3#1  2. 审核权限
  [Hybrid ]
    0.0328  refund-rules-v3#2  3. 到账时效
    0.0301  special-cases-v2#1 2. 跨境订单
    0.0283  refund-rules-v3#1  2. 审核权限
```

中间那个查询特别值得盯一眼：**BM25 直接返回空列表**。这是 BM25 和向量检索的一个本质差别——BM25 是“匹配得上才有分”，一个词都对不上就是空；向量检索是“总有最近邻”，永远给你结果。混合检索里某一路为空是完全正常的，RRF 照样能把另一路的结果排出来。反过来说，**绝不能因为 BM25 返回空就判定“知识库没有”**。

另外注意 Hybrid 的分数变了：0.0323 这种数，是 RRF 的 `1/(60+rank)` 累加出来的，量纲跟余弦的 0.68 完全不是一回事。所以**别拿融合后的分数和单路分数比大小**，也别设“低于 0.5 就拒答”这种阈值——融合分数只在同一次查询的结果之间可比。

## 换成加权融合看看

把 `mode` 改成 `"weighted"`，再看同一批查询：

```ts
const hits = await hybridSearch(client, "退款 3000 元谁来审核", {
  topK: 3,
  mode: "weighted",
  weights: [0.6, 0.4],
});
```

Milvus 的 `WeightedRanker([0.6, 0.4])` 会先把两路分数用 arctan 归一到 [0,1]，再按 0.6 和 0.4 加权求和。想更相信关键词就把权重调成 `[0.4, 0.6]`。实际项目里建议两种都试一遍，在 2.11 节的评估集上比 Recall@5，用数据决定，而不是凭感觉。

那到底什么时候用 RRF、什么时候用加权？给你一条可以直接用的判断标准：如果两路检索的分数分布差别大、你也没有把握说“谁更重要”，就用 RRF，它不挑分数尺度，几乎不用调参，是大多数混合检索场景的默认选择；如果业务上明确有偏好，比如工单号、合同号类查询特别多，需要把 BM25 的权重从 0.4 提到 0.7，那就用加权融合，但一定要在评估集上网格搜索权重，别在代码里写死一组“看着顺眼”的数字。还有一个小细节：加权融合的两路 `candidateK` 最好保持一致，否则某一路候选更多，它在归一化后的尾部低分项会拉低另一路的上限，对比就不公平了。

## 带过滤条件的混合检索

混合检索里的过滤，不是在 `hybridSearch` 上传一个平级的 `filter` 参数，而是**挂在每一个子请求的 `expr` 上**（每个子请求都是 `{ anns_field, data, params, limit, expr }` 这样的普通对象）。两路的过滤条件要保持一致，否则一路过滤了一路没过滤，融合结果会混进无权访问的内容：

```ts
import { hybridSearch } from "./rag/hybrid";

const expr = 'status == "active" AND json_contains_any(acl, ["dept:cs", "public"])';
const hits = await hybridSearch(client, "大促期间退款多久", { topK: 3, expr });
```

注意这是权限隔离里最容易犯错的地方：过滤条件忘了加到 BM25 那一路上，稠密路过滤得干干净净，关键词路却把内部 SOP 召回出来了，最后融合进 prompt。所以 2.12 节会把“构造 expr”封装成一个函数，两路共用同一个字符串，从根上避免漏配。

## 排错清单：跑不通时按这个顺序查

**1. 报 Function 相关错误 / `BM25` 不支持。**
十有八九是服务端版本低于 2.5，或者你连的是不支持 BM25 的旧服务。`(await client.getVersion()).version` 看一眼；是旧服务就换 Docker Standalone（或 Zilliz Cloud），这是最干脆的解法。

**2. 报 `the collection already exists` 但索引不对。**
schema 建好之后不能加字段。要加 `sparse` 和 Function，只能 `dropCollection` 重建，然后重新灌数据。

**3. 建表时报 `analyzer` 相关错误。**
`analyzer_params: { type: "chinese" }` 需要服务端带中文分词组件（官方 Standalone 镜像默认带 jieba）。如果你用的是某些精简版镜像，换成 `{ type: "standard" }` 能建表，但中文检索效果会非常差——整句变一个 token，基本只能匹配一模一样的句子。

**4. `Function` 的 `output_field_names` 报类型错误。**
JS SDK 的 `buildFunctions()` 里固定传数组：`output_field_names: ["sparse"]`。如果你照着别的语言示例改成字符串，或者反过来，不同小版本会报参数类型错误，按 SDK 的类型定义对一下就行。

**5. 建了索引但混合检索报“向量字段未加载/未建索引”。**
混合检索要求 collection 里**所有被用到的向量字段都有索引且已 load**。用 `client.listIndexes({ collection_name: COLLECTION })` 确认 `dense` 和 `sparse` 都在；`await client.loadCollection({ collection_name: COLLECTION })` 再试一次。

**6. 自行插入 `sparse` 字段报错。**
有 BM25 Function 时，`sparse` 由服务端生成，插入的对象字面量里删掉这个 key。

**7. BM25 有分数但排序明显不对。**
按顺序查三件事：analyzer 是不是 `chinese`；`bm25_k1`、`bm25_b` 有没有被改成奇怪的值（默认 1.2 / 0.75 就行）；`text` 字段里是不是混进了页眉页脚之类的噪声——噪声词会拉高文档长度 `|d|`，让真正相关的块被长度归一化压分。

**8. 中文查询召回很少。**
中文分词的结果可以在建表前用服务端的 analyze 接口看看：JS SDK 是 `client.runAnalyzer({ text: "大促期间退款时效", analyzer_params: { type: "chinese" } })`，看看“大促”“退款”“时效”是不是被正确切出来了。如果切得不对，可以给 analyzer 配自定义词典（业务专有名词、型号、编号），这是企业知识库里非常实用的一招。

## 调优建议

- **每路召回数**：小库（几百条）20 就够；上万条建议 50~100。召回数太小，融合与 rerank 都没得挑。
- **RRF 的 k**：默认 60，一般不用动。数据量特别小（几十条）时可以试 10~30，让头部差异更明显。
- **WeightedRanker 权重**：和业务相关。客服政策类问答里口语化问题多，通常向量权重高一些（0.6/0.4）；工单号、合同号查询多的场景反过来。
- **BM25 参数**：`bm25_k1` 在 1.2~2.0 之间调，越大越看重词频；`bm25_b` 0~1，文档长度差异大的语料（有的块 50 字有的 400 字）可以把 b 调高到 0.8 左右。
- **混合检索的延迟**：两路并行，实测通常比单路多 20%~50% 的耗时，主要花在 BM25 的分词和倒排查询上。延迟吃紧时，把 BM25 路的 `candidateK` 降到 20，或者只对“包含编号/英文数字”的查询触发 BM25 路。

## 本节小结

- Milvus 从 2.5 起内置 BM25 全文检索：`text` 字段开 analyzer + `sparse` 稀疏字段 + `FunctionType.BM25`，配合 `SPARSE_INVERTED_INDEX` 与 `metric_type: "BM25"` 索引即可。
- 插入只传 `text`，查询传原始字符串；sparse 由服务端生成且不能作为输出字段返回，BM25 的分数（JS SDK 里的 `score`）越大越相关。
- 混合检索用两个子请求对象分别构造 dense 与 BM25 两路，每路多召回（如 50），再用 `RRFRanker(k)`（k=60）或 `WeightedRanker([...])` 融合，最终截断到 top5。这两个是工厂函数，直接调用，不要写 `new`。
- 过滤条件通过每个子请求对象的 `expr` 传入，两路必须共用同一个过滤表达式，避免权限漏配。
- BM25 匹配不上时返回空列表，向量检索永远有最近邻；RRF 融合分数与单路分数不可比，不要用统一阈值去卡。
- 最常见的不通原因：服务端低于 2.5、用了不支持 BM25 的服务、schema 没重建、analyzer 没配 chinese、向量字段没索引或没 load。
