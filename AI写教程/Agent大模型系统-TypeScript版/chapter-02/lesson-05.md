# 2.5 向量数据库选型与实践：Milvus 和 Zilliz Cloud
> 第 2 章 · RAG 原理、向量数据库、混合检索与 Rerank

上一节咱们把三份政策文档清洗、切块、写进了 `data/chunks.jsonl`。现在问题来了：怎么查？

最顺手的想法是每次启动时把 jsonl 读进内存，算 embedding 存成 `Float32Array` 数组，查询时挨个算点积一把梭。咱们在 2.2、2.3 节就是这么干的，几十行代码，效果也不差。

那为什么要费劲上向量数据库？咱们把需求一条条摆出来你就明白了。

## 为什么不能一直用内存 + 原生数组

| 需求 | 内存 + 原生数组会遇到什么 |
| --- | --- |
| 1 万条以内 | 没问题，几十毫秒 |
| 100 万条 × 1536 维 float32 | 光向量就 6GB 内存，每次查询全量扫一遍 |
| 按部门/状态/权限过滤 | 得自己写掩码，过滤后再排，条件一多代码就乱 |
| 新增一份文档 | 得重算整个矩阵，还要自己管持久化 |
| 删除一份文档 | 要自己搬动整块数组，下标全变，chunk_id 和行号对不上 |
| 服务重启 | 得重新读 jsonl、重新算 embedding，或者自己存二进制文件 |
| 多进程/多副本 | 每个进程一份内存，改一处要通知所有人 |
| 混合检索 | 向量、关键词、融合排序全得自己拼 |
| 审计与运维 | 谁在什么时候删了什么，没地方查 |

向量数据库就是把这些事一次性接过去的。你可以把它理解成“专门存向量、并且天生会按相似度排序的数据库”：建表、插入、删除、过滤、索引，跟用 MySQL 一样有明确的 API；只是它的索引换成了 HNSW/IVF，排序依据换成了余弦/内积。

## Milvus 到底是什么，一张图看懂

Milvus 是目前开源里最主流的向量数据库之一，**存算分离**是它最核心的设计。咱们不用背组件名，先看一张简化图：

```text
               ┌──────────────────────────────────────────┐
   应用 / SDK  │  MilvusClient (@zilliz/milvus2-sdk-node)│
               └───────────────────┬──────────────────────┘
                                   │ gRPC :19530
               ┌───────────────────▼──────────────────────┐
               │  Proxy（接入层）                          │
               │  解析请求、鉴权、把插入/查询转发给协调层     │
               └───────┬──────────────────────┬───────────┘
                       │                      │
          ┌────────────▼─────────┐   ┌────────▼─────────────┐
          │  Coordinator（协调层）│   │                      │
          │  Root：DDL/元数据     │   │                      │
          │  Data：分配写入通道   │   │                      │
          │  Query：调度查询      │   │                      │
          │  Index：调度建索引    │   │                      │
          └───┬──────────────┬───┘   └────────┬─────────────┘
              │              │                │
     ┌────────▼──────┐  ┌────▼────────┐  ┌────▼─────────────┐
     │ Query Node    │  │ Data Node   │  │ Index Node       │
     │ 加载 segment   │  │ 消费写入日志 │  │ 为 segment 建索引 │
     │ 执行向量检索   │  │ 落盘成段     │  │ （可独立扩缩容）  │
     └────────┬──────┘  └────┬────────┘  └────┬─────────────┘
              │              │                │
        ┌─────▼──────────────▼────────────────▼─────┐
        │ 对象存储（MinIO/S3）：真正的数据文件       │
        │ 消息队列（Pulsar/Kafka）：WAL 写入日志     │
        │ 元数据存储（etcd）：collection/schema 信息  │
        └───────────────────────────────────────────┘
```

这里最值得记住的三个点：

1. **写入和查询是分开的**。Data Node 负责把数据变成一段段 segment 落盘；Index Node 异步建索引；Query Node 把 segment 加载进内存后对外提供查询。所以你刚插入的数据可能还在“可增长段”（growing segment）里，没建索引，查询走的是暴力扫，等 flush 之后才会进入带索引的“密封段”（sealed segment）。
2. **存储用的是对象存储**，可以无限扩；计算节点无状态，可以随便加减副本。这就是为什么它能从单机一路扩到 K8s 集群。
3. **etcd 存元数据**，所以 collection 的 schema、索引定义这些是强一致的，而数据是最终一致的（默认 consistency level 是 Bounded，大约 1 秒内可见）。

再说几个你写代码时天天会碰到的概念，用关系型数据库打个比方：

| Milvus 概念 | 类比 MySQL | 说明 |
| --- | --- | --- |
| Database | database | 命名空间，默认 `default` |
| Collection | table | 一张表，schema 固定，含多个字段 |
| Partition | 分区表 | collection 内的物理分区，可按租户/日期切，检索时可指定只查某几个分区 |
| Segment | InnoDB 的数据页 | 存储与索引的最小单位，由系统自动管理，一般不用手动管 |
| Shard | 分片 | 写入通道的分片，`num_shards` 建表时指定 |
| 标量字段 | 普通列 | 可以建索引、可以做 filter |
| 向量字段 | 带特殊索引的列 | 必须建向量索引才能查 |

## Standalone、Distributed、Zilliz Cloud 怎么选

Milvus 常见的部署形态有三种，API 完全一致，只是部署方式和能力有差别。（Python 生态里还有一个嵌入式单文件的 Milvus Lite，但 Node 的 JS SDK 并不支持这种本地文件模式，所以咱们这条技术路线直接用下面三种。）这是很多人第一次踩坑的地方：

| 形态 | 启动方式 | 规模 | 适用 | 注意 |
| --- | --- | --- | --- | --- |
| **Milvus Standalone** | Docker / Docker Compose 单机 | 千万级以内 | 生产小中型、本课程主线 | 功能完整，支持 BM25 与混合检索，一条 `docker compose up -d` |
| **Milvus Distributed** | Kubernetes（Helm） | 亿级以上 | 大型生产、多租户 SaaS | 组件多，运维成本高，小团队别碰 |
| **Zilliz Cloud** | 托管服务，注册即用 | 任意规模 | 不想运维、要弹性；本地没装 Docker 时也能拿它做验证 | 兼容 Milvus API，用 Public Endpoint + API Key 连接；Serverless 适合验证，Dedicated 适合生产 |

PS：关于本地环境和 BM25，这里必须把话说透。前面提到的 Python 生态里的 Milvus Lite 功能是个子集，官方文档标注 BM25 全文检索暂不支持；而 Node 的 JS SDK 根本没有嵌入式 Lite 模式。2.7 节咱们要做 BM25 + 混合检索，所以**本课程从这一节开始，默认环境是 Docker 启动的 Standalone（或者功能完全对等的 Zilliz Cloud）**。如果你暂时只能用不支持 BM25 的旧服务端，可以把环境变量 `WITH_BM25` 设为 `false` 先跑通稠密检索，等 2.7 节再升级服务端、重建 collection。

Standalone 用 Docker 起非常快：

```bash
# 1) 下载官方 compose 文件（把 <VERSION> 换成你确认存在的版本，如 v2.5.10；最新版本号以官方安装文档为准）
curl -sfL https://raw.githubusercontent.com/milvus-io/milvus/releases/download/<VERSION>/milvus-standalone-docker-compose.yml -o docker-compose.yml

# 2) 启动（首次会拉镜像，耐心等一会儿）
docker compose up -d

# 3) 确认状态
docker compose ps
curl http://localhost:9091/healthz     # 返回 OK 说明服务好了
```

装 Node 依赖：

```bash
npm install @zilliz/milvus2-sdk-node openai dotenv
```

默认的 gRPC 端口是 `19530`，默认账号是 `root`，密码是 `Milvus`。也就是建立客户端时传 `{ address: "http://localhost:19530", token: "root:Milvus" }`。这个默认密码上线前一定要改，别偷懒。

如果你用 Zilliz Cloud，把 `.env` 里的两行换掉就行，代码一个字都不用改：

```bash
# MILVUS_ADDRESS=<Zilliz Cloud 控制台里的 Public Endpoint，形如 https://xxx.zillizcloud.com>
# MILVUS_TOKEN=<你的 API Key>
```

## 统一 schema：让前后每一节都长得一样

先把散落在 `.env` 里的配置收拢到一个模块，后面每个文件都从这里取，省得各处手写 `process.env.XXX` 时读错变量名：

```ts
// rag/config.ts —— 所有配置集中管理
import "dotenv/config";

export const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY ?? "";
export const DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
export const GEN_MODEL = process.env.GEN_MODEL ?? "deepseek-chat";          // 按你账号里可用的模型名替换

export const EMBEDDING_API_KEY = process.env.EMBEDDING_API_KEY ?? "";
export const EMBEDDING_BASE_URL = process.env.EMBEDDING_BASE_URL ?? "https://api.openai.com/v1";
export const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL ?? "text-embedding-3-small";
export const EMBEDDING_DIM = Number(process.env.EMBEDDING_DIM ?? "1536");

export const MILVUS_ADDRESS = process.env.MILVUS_ADDRESS ?? "http://localhost:19530";
export const MILVUS_TOKEN = process.env.MILVUS_TOKEN ?? "root:Milvus";
export const COLLECTION = process.env.COLLECTION ?? "policy_chunks";
```

咱们这个课程的知识库叫 `policy_chunks`，字段设计延续 2.4 节的元数据。新建 `rag/store.ts`：

```ts
// rag/store.ts —— Milvus 建表 / 写入 / 检索 / 删除（全课程统一）
import {
  DataType,
  FunctionType,
  MilvusClient,
  type FieldType,
  type FunctionObject,
} from "@zilliz/milvus2-sdk-node";

import { COLLECTION, EMBEDDING_DIM, MILVUS_ADDRESS, MILVUS_TOKEN } from "./config";

export { COLLECTION } from "./config";          // 其他文件统一从 rag/store 取 COLLECTION

// 如果你的服务端版本不支持 BM25 Function，把它改成 false（先跑通稠密检索，2.7 节再切回 true）
export const WITH_BM25 = (process.env.WITH_BM25 ?? "true").toLowerCase() === "true";

export const OUTPUT_FIELDS = ["chunk_id", "doc_id", "title", "text", "heading",
  "dept", "version", "status", "acl", "source"];

export function getClient(): MilvusClient {
  return new MilvusClient({ address: MILVUS_ADDRESS, token: MILVUS_TOKEN });
}

export function buildSchema(withBm25: boolean = WITH_BM25): FieldType[] {
  const fields: FieldType[] = [
    { name: "chunk_id", data_type: DataType.VarChar, max_length: 64, is_primary_key: true },
    { name: "doc_id", data_type: DataType.VarChar, max_length: 64 },
    { name: "title", data_type: DataType.VarChar, max_length: 128 },
    { name: "heading", data_type: DataType.VarChar, max_length: 128 },
    // 关键：enable_analyzer 为 true 才能做 BM25；type "chinese" 才会按中文分词
    { name: "text", data_type: DataType.VarChar, max_length: 4000,
      enable_analyzer: true, analyzer_params: { type: "chinese" } },
    { name: "dense", data_type: DataType.FloatVector, dim: EMBEDDING_DIM },
    { name: "chunk_idx", data_type: DataType.Int32 },
    { name: "dept", data_type: DataType.VarChar, max_length: 32 },
    { name: "version", data_type: DataType.VarChar, max_length: 32 },
    { name: "effective_from", data_type: DataType.VarChar, max_length: 32 },
    { name: "status", data_type: DataType.VarChar, max_length: 16 },
    { name: "acl", data_type: DataType.JSON },                    // ["public"] / ["dept:cs", ...]
    { name: "source", data_type: DataType.VarChar, max_length: 256 },
    { name: "doc_hash", data_type: DataType.VarChar, max_length: 64 },
    { name: "updated_at", data_type: DataType.VarChar, max_length: 32 },
  ];
  if (withBm25) {
    // 稀疏向量字段由 BM25 Function 自动填充，插入时不要自己传
    fields.push({ name: "sparse", data_type: DataType.SparseFloatVector });
  }
  return fields;
}

export function buildFunctions(withBm25: boolean = WITH_BM25): FunctionObject[] {
  if (!withBm25) {
    return [];
  }
  return [
    {
      name: "text_bm25",
      type: FunctionType.BM25,
      input_field_names: ["text"],
      output_field_names: ["sparse"],
      params: {},
    },
  ];
}

export function buildIndexParams(withBm25: boolean = WITH_BM25): Array<{
  field_name: string;
  index_type: string;
  metric_type: string;
  params: Record<string, string | number>;
}> {
  const indexParams = [
    { field_name: "dense", index_type: "HNSW", metric_type: "COSINE",
      params: { M: 16, efConstruction: 200 } as Record<string, string | number> },
  ];
  if (withBm25) {
    indexParams.push({
      field_name: "sparse", index_type: "SPARSE_INVERTED_INDEX", metric_type: "BM25",
      params: { inverted_index_algo: "DAAT_MAXSCORE", bm25_k1: 1.2, bm25_b: 0.75 },
    });
  }
  return indexParams;
}

export async function createCollection(client: MilvusClient, dropIfExists: boolean = false): Promise<void> {
  if (dropIfExists && (await client.hasCollection({ collection_name: COLLECTION })).value) {
    await client.dropCollection({ collection_name: COLLECTION });
  }
  if ((await client.hasCollection({ collection_name: COLLECTION })).value) {
    console.log(`collection ${COLLECTION} 已存在，跳过创建`);
    return;
  }
  await client.createCollection({
    collection_name: COLLECTION,
    schema: buildSchema(),
    functions: buildFunctions(),
    index_params: buildIndexParams(),
    // 刚写入就查的场景（比如同步后的自检）可以改成 "Strong"
    consistency_level: "Bounded",
  });
  // JS SDK 在带了 index_params 时会自动建索引并 load 集合，这里不需要再手动 loadCollection
  console.log(`collection ${COLLECTION} 创建完成`);
}
```

和 Python 版的 `create_schema()/add_field()/prepare_index_params()` 那套 builder 不同，JS SDK 的 `createCollection` 直接接收字段对象数组 `schema`、`functions` 数组和 `index_params` 数组，所以这里拆成了 `buildSchema()`、`buildFunctions()`、`buildIndexParams()` 三个纯函数，写法上更接近声明式。

几个字段选择的理由，顺带说一下：

- **主键用 `chunk_id`（VARCHAR，非自增）**，而不是自增整数。因为更新时要按 `doc_id` 删、再按同样的 `chunk_id` 插回去，主键可预测才能保证幂等。VARCHAR 主键的查询性能比 INT64 稍差，要极致性能可以把 `chunk_id` 的 hash 存成 INT64 做主键，但本课程不折腾这个。
- **`text` 字段开了 `analyzer_params: { type: "chinese" }`**。Milvus 默认的 standard analyzer 按空格和标点分词，中文会被整句当成一个词，BM25 基本失效。中文文档必须显式指定 chinese analyzer（服务端内置的中文分词器）。
- **`acl` 用 JSON 数组**。比“逗号分隔字符串 + LIKE 模糊匹配”精确，后面 2.12 节用 `json_contains_any(acl, [...])` 做权限过滤。
- **`sparse` 字段不在插入数据里出现**，它由 Milvus 服务端根据 `text` 自动生成。你手动传了反而会报错。

## 写入、检索、过滤、删除：一份完整脚本

接着写一小段调用代码，把 `data/chunks.jsonl` 灌进去，然后做四种操作：

```ts
// demo-milvus.ts
import fs from "node:fs";

import { createCollection, getClient, COLLECTION, OUTPUT_FIELDS } from "./rag/store";
import { embedQuery, embedTexts } from "./rag/embedding";

const client = getClient();
await createCollection(client, true);

// ---------- 1) 写入 ----------
const chunks = fs.readFileSync("data/chunks.jsonl", "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
const vectors = await embedTexts(chunks.map((c) => c.text));
const rows = chunks.map((c, i) => ({
  chunk_id: c.chunk_id, doc_id: c.doc_id, title: c.title, heading: c.heading,
  text: c.text, dense: vectors[i], chunk_idx: c.chunk_idx, dept: c.dept,
  version: c.version, effective_from: c.effective_from, status: c.status,
  acl: c.acl, source: c.source, doc_hash: c.doc_hash, updated_at: c.updated_at,
}));                                                   // 注意：没有 sparse 字段
const insertRes = await client.insert({ collection_name: COLLECTION, data: rows });
console.log("insert:", insertRes.insert_cnt, "条");
await client.flush({ collection_names: [COLLECTION] });   // 演示用：强制落盘，让数据立刻可查

const stats = await client.getCollectionStats({ collection_name: COLLECTION });
console.log("行数:", stats.data.row_count);

// ---------- 2) 纯向量检索 ----------
function show(title: string, res: { results: unknown }): void {
  console.log(`\n== ${title} ==`);
  // 单条查询（nq=1）时，JS SDK 的 results 已经是命中数组，字段直接挂在每条结果上
  for (const h of res.results as Array<Record<string, any>>) {
    console.log(`  ${Number(h.score).toFixed(4)}  ${String(h.chunk_id).padEnd(22)} ${String(h.text).slice(0, 34)}…`);
  }
}

const qv = await embedQuery("退款多久能到账");
const searchBase = {
  collection_name: COLLECTION,
  data: [qv],
  anns_field: "dense",
  params: { metric_type: "COSINE", params: { ef: 64 } },
  limit: 3,
  output_fields: OUTPUT_FIELDS,
};
let searchRes = await client.search(searchBase);
show("无条件检索 top3", searchRes);

// ---------- 3) 带过滤条件的检索 ----------
searchRes = await client.search({ ...searchBase, filter: 'dept == "财务部" AND status == "active"' });
show('filter: dept == "财务部" 且 status == "active"', searchRes);

searchRes = await client.search({ ...searchBase, filter: 'json_contains_any(acl, ["dept:cs", "public"])' });
show("filter: 客服部可见（acl 含 dept:cs 或 public）", searchRes);

// ---------- 4) 按条件查询与删除 ----------
const queryRes = await client.query({
  collection_name: COLLECTION, filter: 'doc_id == "refund-sop-v2"', output_fields: ["chunk_id"],
});
console.log("\nrefund-sop-v2 的块:", queryRes.data.map((r) => r.chunk_id));

await client.delete({ collection_name: COLLECTION, filter: 'doc_id == "special-cases-v2"' });
await client.flush({ collection_names: [COLLECTION] });
const statsAfter = await client.getCollectionStats({ collection_name: COLLECTION });
console.log("删除后行数:", statsAfter.data.row_count);
```

运行后输出大致是：

```text
collection policy_chunks 创建完成
insert: 11 条
行数: 11

== 无条件检索 top3 ==
  0.7012  refund-rules-v3#2   3. 到账时效
退款原路退回：银行卡 1-7 个工作日到账，微信…
  0.5233  special-cases-v2#1  2. 跨境订单
跨境订单退款由跨境业务部处理，到账时间为 7-15 个…
  0.4418  refund-rules-v3#1   2. 审核权限
退款金额不超过 2000 元由系统自动审核；超过 2000 元…

== filter: dept == "财务部" 且 status == "active" ==
  0.7012  refund-rules-v3#2   3. 到账时效
  ...

== filter: 客服部可见（acl 含 dept:cs 或 public） ==
  0.7012  refund-rules-v3#2   3. 到账时效
  0.5233  special-cases-v2#1  2. 跨境订单
  ...

refund-sop-v2 的块: [ 'refund-sop-v2#0', 'refund-sop-v2#1', 'refund-sop-v2#2', 'refund-sop-v2#3' ]
删除后行数: 8
```

重点看第二段结果：加上 `dept == "财务部"` 之后，`special-cases-v2#1`（归口客服部）就消失了，说明过滤确实生效了。第三段里 `special-cases-v2#1` 又回来了，因为它的 acl 里有 `dept:cs`。

PS：`json_contains_any` 需要 Milvus 2.5 及以上；如果报函数不存在，先确认你的服务端版本（`await client.getVersion()` 返回的 `version`）。另外 `getCollectionStats` 返回的 `row_count` 是近似值，刚删除完可能还没刷新，别拿它当精确账本。

## 常见坑与调优

**坑 1：维度不匹配。** 换 embedding 模型后忘了改 `EMBEDDING_DIM`，建表时是 1536，插入的向量是 1024，报错信息通常是 `the dim of field(dense) is not equal to the dim of the vector`。改 `.env` 之后一定要 `drop` 掉旧 collection 重建，因为 schema 改不了。

**坑 2：metric_type 两边不一致。** 索引建的是 COSINE，查询时 `params.metric_type` 写了 L2，会直接报错；如果非要换度量，只能重建索引。另外记住 2.3 节说的：COSINE/IP 下 `distance` 越大越相似。

**坑 3：插入数据里带了 `sparse` 字段。** 有 BM25 Function 时，sparse 由服务端生成，你传了会报错或者写入异常。同理，`schema` 里的 `text` 字段如果忘了 `enable_analyzer: true`，加 Function 时会直接失败。

**坑 4：collection 没 load 就检索。** 报错 `collection not loaded`。`createCollection` 带 `index_params` 时会自动建索引并 load，但服务重启或手动 release 之后，要重新 `await client.loadCollection({ collection_name: COLLECTION })`。

**坑 5：插入后立刻查不到。** 默认 `Bounded` 一致性，写入到可见有延迟。脚本里可以 `flush`，或者建表时用 `consistency_level: "Strong"`（延迟更高）；线上别为了这个把一致性调成 Strong，用“写完等 1 秒再查”或者重试更划算。

**坑 6：VARCHAR 的 `max_length` 是字节长度的坑。** Milvus 的 `max_length` 按 UTF-8 字节算，中文一个字 3 字节。`max_length=4000` 实际只能放约 1300 个汉字。按 2.4 节 400 字一块来算，4000 够用；但如果你把块调成 800 字，就要把 `max_length` 提到 8000 以上，不然插入会报超长。

**坑 7：服务端版本不支持 BM25 Function。** 报错通常跟 Function、analyzer 或 “field sparse not found” 相关。先看 `await client.getVersion()` 返回的版本号，Milvus 2.5 及以上才支持 BM25；如果确实不支持，把 `WITH_BM25=false`，或者升级/换 Standalone 重来。

**调优建议**：

- 给经常过滤的标量字段建倒排索引：`await client.createIndex({ collection_name: COLLECTION, field_name: "doc_id", index_type: "INVERTED" })`，`status`、`dept`、`tenant_id` 同理。
- 过滤条件的选择性和召回质量要一起看：如果过滤后只剩几十条，可以调小 `ef` 提速；如果过滤条件很宽松，`ef` 要给足（64~128）。
- 多租户场景优先考虑 `partition key`（schema 里给 `tenant_id` 加 `is_partition_key: true`），Milvus 会按租户自动分区，比单靠 filter 性能更稳；租户数少的时候用 partition 也行，但租户数一多分区数量管理会很麻烦。
- 生产上给 collection 建别名（`client.createAlias({ collection_name, alias })`），更新文档时切换别名做蓝绿切换；不过本课程为了简单，更新采用“按 doc_id 删除重建”的策略。
- 监控要盯四个数：QPS、P99 延迟、内存占用、`row_count`。Milvus 自带 Prometheus 指标，Standalone 默认暴露在 9091 端口。

## 本节小结

- 内存 + 原生数组只能撑原型；向量数据库解决的是索引、标量过滤、增删改、持久化、扩展和混合检索这一整套工程问题。
- Milvus 是存算分离架构：Proxy 接入、Coordinator 调度、Query/Data/Index 节点各管一摊，底层是对象存储 + 消息队列 + etcd；数据以 segment 为单位加载和建索引。
- 本地开发统一用 Docker 起的 Standalone（支持 BM25 全文检索），Distributed 面向超大规模，Zilliz Cloud 免运维且 API 完全兼容；Node 的 JS SDK 没有 Python 生态那种嵌入式 Milvus Lite 本地文件模式。
- 本课程统一 collection `policy_chunks`，主键 `chunk_id`，字段包含 `doc_id/text/dense/sparse/dept/version/status/acl/source` 等；`text` 必须开 chinese analyzer，`sparse` 由 BM25 Function 自动生成，插入时不要手传。
- 高频坑：维度不匹配、metric 不一致、没 load、插入后不可见、`max_length` 按字节算、服务端版本不支持 BM25；这些都能靠报错信息和本节清单快速定位。
- 标量字段加 INVERTED 索引、合理设置 `ef`、多租户用 partition key，是这一层最实用的三个调优手段。
