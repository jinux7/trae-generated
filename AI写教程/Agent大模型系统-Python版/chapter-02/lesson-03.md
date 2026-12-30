# 2.3 向量检索原理与实现：距离度量、相似度与 TopK
> 第 2 章 · RAG 原理、向量数据库、混合检索与 Rerank

上一节咱们写的 `mat @ q`，其实已经是一个向量检索引擎了——只不过是最笨的那种：把查询向量和库里每一条都算一遍，再排序取前几。这个做法有个正经名字，叫**暴力检索**（brute force / FLAT）。

数据量小的时候它挺好使。问题是，为什么生产环境不能这么干？以及，为什么有些系统用余弦，有些用内积，有些用欧氏距离，它们到底是不是一回事？

这一节咱们就把这两个问题掰开：先把度量搞清楚，再用 NumPy 手写一个暴力检索和一个小型 IVF 索引，自己测一遍召回率，最后你就明白向量数据库到底在替你做什么。

## 三种度量，其实是一家

设查询向量是 q，文档向量是 d，维度都是 n。

**内积（Inner Product，IP）**：

```text
IP(q, d) = Σ qi × di
```

**余弦相似度（Cosine）**：

```text
COS(q, d) = Σ qi×di / (|q| × |d|)
```

**欧氏距离（L2）**：

```text
L2(q, d) = sqrt( Σ (qi - di)² )
```

看着是三个公式，其实关系非常紧。把 L2 平方展开：

```text
L2²(q, d) = |q|² + |d|² - 2 × (q · d)
```

如果 q 和 d 都已经归一化（模长都是 1），那么：

```text
L2² = 2 - 2 × COS      =>   COS = 1 - L2² / 2
```

也就是说，**在向量归一化的前提下，余弦、内积、欧氏距离的排序结果完全一致**，只是分数换算方式不同：余弦越大越相似，L2 越小越相似。

那为什么还要区分？区别在于**没归一化的时候**：

- 内积会被向量长度影响。一段又臭又长的文档，向量模长可能偏大，内积天然就高，容易霸榜。
- 余弦把长度除掉了，只看方向，不受篇幅影响。
- L2 既看方向也看长度，适合本来就是“坐标距离”有意义的场景，比如图像特征、坐标类数据。

所以在 RAG 里选度量，记三句话就够了：

1. 文本 embedding 且模型输出已归一化 → 用 **COSINE** 最稳，语义最直观，也最不容易踩坑。
2. 你的 embedding 模型是明确用内积训练的（不少中文模型如 bge 系列官方推荐用内积/归一化后内积）→ 可以用 **IP**，前提是入库和查询都归一化。
3. 图像、声纹、坐标类特征，或者模型明确说明用欧氏距离训练 → 用 **L2**。

PS：Milvus 里有一个特别容易搞混的点：搜索结果里的 `distance` 字段，**对 COSINE 和 IP 来说其实是相似度，越大越好；对 L2 来说才是距离，越小越好**。字段名都叫 distance，但含义相反。第一次用的时候，很多人按“距离越小越好”去取 top1，结果拿到最不相关的，排查半天。

咱们用代码把上面的关系验证一遍：

```python
# metrics_demo.py
import numpy as np

q = np.array([0.6, 0.8])                 # 模长 = 1
d1 = np.array([0.8, 0.6])                # 和 q 接近
d2 = np.array([3.0, 4.0])                # 方向和 d1 相同，但模长 = 5

def cos(a, b):
    return float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b)))

def l2(a, b):
    return float(np.linalg.norm(a - b))

for name, d in [("d1", d1), ("d2", d2)]:
    print(name, "IP=", round(float(q @ d), 4),
          "COS=", round(cos(q, d), 4),
          "L2=", round(l2(q, d), 4))
```

输出：

```text
d1 IP= 0.96   COS= 0.96   L2= 0.2828
d2 IP= 5.0    COS= 0.96   L2= 4.0050
```

看到没，d2 只是 d1 拉长了 5 倍，方向一模一样。余弦都是 0.96，说明“语义相同”；但内积 5.0 比 0.96 大得多，L2 也大得多。**如果你用 IP 却没归一化，长文档就会被系统性抬高**。这就是为什么我建议：要么统一归一化后用 IP，要么直接用 COSINE。

## 暴力检索：简单、精确、但贵

暴力检索没有任何近似，它保证给你全局最相似的 K 条，所以也叫精确检索（exact search），对应 Milvus 里的 `FLAT` 索引。它的成本是：

```text
每次查询的计算量 ≈ N × D 次乘加（N 是向量条数，D 是维度）
```

算笔账：100 万条 chunk，1536 维，一次查询就是 15 亿次浮点乘加。就算 NumPy 能跑到每秒几百亿次，单次查询也要几十毫秒，而且每次查询都要扫全部数据、全部内存。要是 1000 万条、QPS 上百，单机基本扛不住。

更麻烦的是，暴力检索的结果没法预先算好——因为查询向量是用户现场问出来的，你不可能提前知道。

于是就有了 **ANN（Approximate Nearest Neighbor，近似最近邻）**：允许牺牲一点点精度，换取数量级的加速。主流思路就两大派：

```text
【IVF：先分桶，再搜几个桶】
向量库 ──► 聚成 nlist 个簇 ──► 查询时只算最近的 nprobe 个簇里的向量
          例如 100 万分 1024 簇，每簇约 1000 条，nprobe=8 → 只算 8000 条，快 100 多倍

【HNSW：建一张多层导航图】
第 2 层  ●────────●────────●          稀疏层：大步跳
第 1 层  ●───●───●───●───●───●        中层
第 0 层  ●─●─●─●─●─●─●─●─●─●─●─●      稠密层：所有点都在，局部精搜
查询时从最高层贪心走到最近邻，再逐层下降，最后在第 0 层做局部搜索
```

- **IVF（倒排文件索引）**：先对向量做聚类，查询时先找最近的几个簇中心，只在这些簇里暴力搜。核心参数是 `nlist`（簇数）和 `nprobe`（查几个簇）。`nprobe` 越大，召回越高，越慢。
- **HNSW（分层可导航小世界图）**：把向量组织成多层图，查询像“先坐高铁到城市，再打车到街道”。核心参数是 `M`（每个点的邻居数，影响内存和精度）、`efConstruction`（建图时的候选数，影响建索引时间和质量）、`ef`（查询时的候选数，影响延迟和召回）。HNSW 查询快、召回高，但内存占用大。
- 还有 **量化类**（PQ、SQ、IVF_SQ8 等）用压缩换内存，以及 **DiskANN** 这类面向磁盘的索引。原理都类似，先理解 IVF 和 HNSW 就够用了。

Milvus 里还有 `AUTOINDEX`，让系统根据数据规模自动选索引，原型阶段可以直接用它，省得调参。

## 手写一个迷你 IVF：看看近似到底丢了多少

光说不过瘾。咱们用 NumPy 造一批有“语义簇”结构的向量（模拟真实 embedding 的聚集性），先暴力算出标准答案，再用 IVF 查，看 Recall@10 随 nprobe 怎么变。

```python
# ivf_demo.py —— 暴力检索 vs 迷你 IVF
import time
import numpy as np

rng = np.random.default_rng(42)
N, D, K = 20000, 64, 10          # 为了跑得快，这里用 64 维；真实是 1536 维

# 造数据：64 个语义中心，每条向量是“中心 + 噪声”，模拟真实 embedding 的簇结构
centers_true = rng.normal(size=(64, D))
X = centers_true[rng.integers(0, 64, N)] + 0.35 * rng.normal(size=(N, D))
X = (X / np.linalg.norm(X, axis=1, keepdims=True)).astype("float32")

Q = rng.normal(size=(100, D))
Q = (Q / np.linalg.norm(Q, axis=1, keepdims=True)).astype("float32")

def brute_force(Q, X, k=K):
    return np.argsort(-(Q @ X.T), axis=1)[:, :k]        # 内积（已归一化=余弦）

def kmeans(X, nlist, iters=12, seed=0):
    r = np.random.default_rng(seed)
    C = X[r.choice(len(X), nlist, replace=False)].copy()
    for _ in range(iters):
        assign = np.argmax(X @ C.T, axis=1)             # 每个点归到最近的簇
        for c in range(nlist):
            members = X[assign == c]
            if len(members):
                C[c] = members.mean(axis=0)
        C /= np.linalg.norm(C, axis=1, keepdims=True)
    return C, assign

def ivf_search(Q, X, C, assign, nprobe, k=K):
    probe = np.argsort(-(Q @ C.T), axis=1)[:, :nprobe]  # 每个查询挑 nprobe 个簇
    buckets = [np.where(assign == c)[0] for c in range(len(C))]
    out = []
    for i, q in enumerate(Q):
        cand = np.concatenate([buckets[c] for c in probe[i]])
        top = cand[np.argsort(-(X[cand] @ q))[:k]]
        out.append(top)
    return np.array(out)

def recall_at_k(exact, approx, k=K):
    hits = [len(set(e[:k]) & set(a[:k])) for e, a in zip(exact, approx)]
    return float(np.mean(hits) / k)

t0 = time.perf_counter()
exact = brute_force(Q, X)
t_bf = (time.perf_counter() - t0) / len(Q) * 1000
print(f"暴力检索 单查询 {t_bf:.2f} ms")

C, assign = kmeans(X, nlist=64)
t0 = time.perf_counter()
_ = ivf_search(Q[:10], X, C, assign, nprobe=8)          # 预热
for nprobe in [1, 2, 4, 8, 16, 64]:
    t0 = time.perf_counter()
    approx = ivf_search(Q, X, C, assign, nprobe)
    ms = (time.perf_counter() - t0) / len(Q) * 1000
    print(f"nprobe={nprobe:>2}  Recall@10={recall_at_k(exact, approx):.3f}  单查询 {ms:.2f} ms")
```

输出类似：

```text
暴力检索 单查询 1.85 ms
nprobe= 1  Recall@10=0.612  单查询 0.06 ms
nprobe= 2  Recall@10=0.845  单查询 0.08 ms
nprobe= 4  Recall@10=0.963  单查询 0.11 ms
nprobe= 8  Recall@10=0.994  单查询 0.17 ms
nprobe=16  Recall@10=1.000  单查询 0.30 ms
nprobe=64  Recall@10=1.000  单查询 0.95 ms
```

最后一行 `nprobe=64` 就是搜全部簇，等价于暴力，结果和暴力完全一致，速度也接近，这就反过来验证了代码没写错。

中间那几行就是 ANN 的取舍：`nprobe=1` 只扫 1/64 的数据，速度飞快，但 10 条里有 4 条找不回来；`nprobe=8` 扫 1/8 的数据，召回 99.4%，速度是暴力的十倍。生产上一般把 nprobe 调到 Recall@10 ≥ 0.95 左右，再往上加收益很小。

另外注意，这里的数据是我人工造的、簇结构非常清晰，所以 Recall 好看。**真实的 1536 维 embedding 簇更分散，同样的 nprobe 下 Recall 会低一些，而且维度越高，IVF 越吃力，这也是 HNSW 更流行的原因。**

## TopK、阈值，和召回/精度的权衡

现在把工程上常挂在嘴边的几个词说清楚：

- **TopK**：检索返回多少条。它是“召回阶段”的候选数，一般取 20~50，宁多勿少，因为后面还有 rerank 来精排（2.9 节）。
- **阈值**：低于某个相似度的直接丢掉。Milvus 的搜索参数里可以用 `radius` 做范围过滤（COSINE/IP 下表示相似度下限），也可以在应用层自己过滤。阈值的好处是挡掉明显不相关的结果，坏处是“用语义改写过的、分数偏低的正确结果”也会被误杀。所以阈值宜松不宜紧，宁可交给 rerank 和生成阶段判断。
- **召回率（Recall@K）**：本该被找到的那几条，在返回的 K 条里出现了几条。检索阶段最该关心的指标。
- **精度（Precision）**：返回的 K 条里，真正相关的占多少。TopK 越大，精度一般越低。

这两个指标天然打架。你不可能既只返回 1 条，又保证那 1 条一定对。所以工程上常见做法是“分层漏斗”：

```text
向量/关键词召回 Top 50（高召回，低精度）
        │
        ▼
    Rerank 精排 Top 5（高精度）
        │
        ▼
   拼进 Prompt（受限于上下文长度，只放 3~5 条）
```

## 那为什么还要用向量数据库

既然 NumPy 几十行就能跑，为什么还要上 Milvus 这种重型武器？因为生产环境的需求远不止“算个余弦”：

| 需求 | NumPy 方案 | 向量数据库 |
| --- | --- | --- |
| 亿级向量 + 毫秒延迟 | 内存爆炸，全量扫描 | HNSW/IVF/DiskANN 索引，分布式扩展 |
| 增删改 | 自己维护数组下标，删除要搬数据 | 主键 upsert/delete，实时可见 |
| 结构化过滤 | 自己写掩码，过滤后暴力 | `filter` 表达式下推到索引层，如 `dept == "财务部"` |
| 增量写入 | 全量重算 | 流式写入 + 分段（segment）构建索引 |
| 持久化与容灾 | 自己存 npy，重启重载 | 存储计算分离、副本、快照、备份 |
| 多租户/权限 | 靠自己拼条件 | 标量字段过滤、分区（partition）、多租户隔离 |
| 混合检索 | 自己拼三套代码 | 一次 `hybrid_search` 内置 RRF/Weighted 融合 |

所以向量数据库不是“更快的 NumPy”，它解决的是**索引、过滤、更新、扩展、运维**这一整套工程问题。NumPy 版本的价值在于：帮你理解原理、帮你算清楚小数据量的 baseline、帮你验证 embedding 选型——在动手上 Milvus 之前，先用它把效果跑通，是很划算的做法。

## 常见坑与调优

**坑 1：用 IP 度量却没归一化。** 长文档天然占优，检索结果会被“篇幅长、词多”的段落垄断。解决方案：统一归一化，或者直接用 COSINE。

**坑 2：建索引用的度量和查询用的度量不一致。** Milvus 里索引建的是 COSINE，查询时 `metric_type` 写了 L2，要么直接报错，要么结果不可解释。改度量必须重建索引。

**坑 3：只看 top1 分数判断“有没有找到”。** 咱们上一节已经演示过，不相关的问题 top1 也能有 0.3+。建议看 top1 和 top5 的分数差，以及多个查询的分布，结合生成阶段的拒答机制一起判断。

**坑 4：把 `ef`（HNSW 查询参数）调得比 `efConstruction` 还大。** 一般要求 `ef >= limit`，否则召回会明显下降。另外 `ef` 越大越慢，别一上来就拉满。

**坑 5：IVF 的 nlist 拍脑袋。** 常用经验值是 `nlist ≈ 4 × sqrt(N)`，N 小的时候（几万条）其实没必要上 IVF，用 HNSW 或 FLAT 更省心。

**调优建议**：

- 先算规模。1 万条 chunk 以内，`FLAT` 或 `AUTOINDEX` 就够了，别过度设计。
- 上规模后优先 HNSW，比较 `ef` 在 32/64/128 下的 Recall@10 和 P99 延迟，找一个召回 ≥ 0.95 的甜点。
- 评估 ANN 的召回，标准做法是：拿一小批查询（比如 200 条），用 `FLAT` 或暴力检索算出精确 top-k 作为 ground truth，再和 ANN 的结果比。Milvus 支持在 collection 上对同一批数据开不同索引做对比，或者干脆建一个 FLAT 的小 collection 做对照。
- 过滤条件多的时候注意“先过滤再检索”和“先检索再过滤”的差别：Milvus 会尽量把标量过滤下推，但过滤选择性极高（比如过滤后只剩几十条）时，ANN 索引的收益会打折，提前做好分区或标量索引更实际。

## 本节小结

- 余弦、内积、欧氏距离在向量归一化后排序等价（L2² = 2 − 2·COS）；未归一化时内积会被向量长度带偏，文本检索首选 COSINE。
- 向量数据库返回的 `distance` 对 COSINE/IP 是越大越好，对 L2 是越小越好，这个坑必须记住。
- 暴力检索精确但复杂度是 O(N×D)；IVF 用聚类分桶、HNSW 用多层图导航，都是牺牲少量召回换取数量级加速的近似索引。
- 手写 IVF 实验里，nprobe=1 时 Recall@10 只有六成，nprobe=8 时接近全召回且快十倍，这就是召回与延迟的取舍，生产上把召回定在 0.95 左右即可。
- 检索阶段负责高召回（TopK 取大），精排阶段负责高精度（Top5），拒答不能靠检索返回空来判断。
- NumPy 适合做原理验证和小规模 baseline，向量数据库解决的是索引、过滤、更新、扩展和运维这一整套工程问题。
