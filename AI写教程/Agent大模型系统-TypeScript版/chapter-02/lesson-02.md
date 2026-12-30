# 2.2 Embedding 实战：用向量实现 RAG 语义检索
> 第 2 章 · RAG 原理、向量数据库、混合检索与 Rerank

上一节的几十行版本里，有个问题挺刺眼：用户问“东西不想要了，几天内能退”，程序直接回了一句“知识库中没有相关规定”。

可知识库里明明写着“普通商品签收后 7 天内可申请无理由退款”。

意思一模一样，就因为用户没说“7 天”、没说“无理由”，关键词匹配就瞎了。这一节咱们就把这个坑填上，用 Embedding 做语义检索。

## 先复现一下关键词检索是怎么瞎的

把上一节 `bigrams` 检索单独拿出来跑：

```ts
// keyword-only.ts
const question = "东西不想要了，几天内能退";
const chunk = "普通商品签收后 7 天内可申请无理由退款。";

function bigrams(text: string): Set<string> {
  const clean = [...text].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).join("");
  const grams = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) {
    grams.add(clean.slice(i, i + 2));
  }
  return grams;
}

const common = new Set([...bigrams(question)].filter((g) => bigrams(chunk).has(g)));   // 交集
console.log(common);
console.log(common.size);
```

输出：

```text
Set(1) { '天内' }        # 取决于具体切法，大致就这些
1
```

交集只有一两个几乎没信息量的词，甚至还可能是空集。用户的话和文档的话，字面上共享的信息太少，这不是调阈值能解决的，因为**两句话表达的是同一个意思，但用的不是同一批字**。

要解决它，得换一种表示方式：不看字面，看意思。

## Embedding 到底在做什么

Embedding 干的事情一句话能说完：**把一段文字变成一串固定长度的数字，让意思相近的文字，数字也相近。**

比如“怎么退款”和“退款的流程是什么”这两个句子，字面几乎不重叠，但经过 embedding 模型之后，会变成两个 1536 维的向量，它们在空间里的夹角很小；而“怎么退款”和“今天天气不错”的向量，夹角就很大。

```text
                     ▲ 维度 2
                     │
        “今天天气不错”●
                     │
                     │        ●“退款的流程是什么”
                     │       ●“怎么退款”
                     │      ●“几天内能退吗”
                     └────────────────────────► 维度 1
                 意思相近的句子，在向量空间里挤在一起
```

注意，这跟“模型懂了这句话的意思”不完全一样。更准确的说法是：embedding 模型在大量文本对上做过训练，它学到的是“哪些句子经常在相似语境里出现”。所以它给“7 天内无理由退款”和“东西不想要了几天内能退”打了接近的分数，是因为训练数据里这类表达经常一起出现。

知道这一点很重要，它能帮你理解后面所有的坑：

- 换个领域的黑话，通用 embedding 模型可能就分不清了，需要领域微调或换模型。
- 模型对数字、编号这类“无语义”的东西不敏感，“订单 A1024”和“订单 A1025”在向量空间里几乎重合，这正好是关键词检索的强项（2.6 节会讲混合检索）。
- 绝不能拿两个不同 embedding 模型算出来的向量互相比。它们的坐标轴根本不是一个坐标系。

## 维度、归一化，和“两个模型不是一回事”

**维度**：`text-embedding-3-small` 输出 1536 维，`text-embedding-3-large` 输出 3072 维。维度越高，能编码的细节越多，但存储和计算也越贵。v3 系列支持用 `dimensions` 参数把向量截短（比如 `dimensions=512`），这就是所谓的 Matryoshka 表示：前面的维度信息密度更高，砍掉后面一段，效果掉得不多，但检索能快好几倍。后面 2.3 节咱们会真的砍一次，看看召回率掉多少。

**归一化**：把一个向量的长度缩放到 1，方向不变。为什么要做这件事？因为余弦相似度只关心夹角：

```text
cosine(a, b) = (a · b) / (|a| × |b|)
```

如果 a、b 都归一化了，`|a| = |b| = 1`，公式就退化成简单的点积 `a · b`。这一下省掉了除法和开根号，向量库内部就能直接拿内积索引来算余弦。OpenAI 的 embedding 接口返回的向量本身已经归一化，但你自己换模型、或者手动拼接向量时，最好还是显式归一化一次，不费什么事。

**两个模型不是一回事**：这一点必须说清楚，否则很多人会问“我用 DeepSeek 生成答案，是不是也得用 DeepSeek 的 embedding？”

不必。**embedding 模型只负责把文本变成向量，生成模型只负责看资料写答案，它们是完全独立的两套模型，可以来自不同供应商。** 咱们这套课程里统一这么配：

| 角色 | 模型 | 调用地址 | 说明 |
| --- | --- | --- | --- |
| 生成 | DeepSeek 对话模型 | `https://api.deepseek.com` | 负责写最终答案 |
| Embedding | `text-embedding-3-small` | `https://api.openai.com/v1` | 负责把文本变向量 |

如果你用的是别的供应商（通义、智谱、硅基流动、Jina、本地部署的 bge-m3 等），只要它兼容 OpenAI 的 embeddings 接口，改三个环境变量就能替换：

```bash
# .env
DEEPSEEK_API_KEY=sk-xxxx
GEN_MODEL=deepseek-chat              # 按你账号里可用的模型名替换
EMBEDDING_API_KEY=sk-xxxx
EMBEDDING_BASE_URL=https://api.openai.com/v1
EMBEDDING_MODEL=text-embedding-3-small
EMBEDDING_DIM=1536                   # 必须和模型真实输出维度一致！
```

PS：`EMBEDDING_DIM` 是这个课程里最容易出事的一个变量。换模型时忘了改它，后面建表会直接报“维度不匹配”。2.5 节会专门讲这个错。

## 写一个能复用的 Embedding 客户端

咱们把调用封装成一个文件，后面每一节都复用它。新建 `rag/embedding.ts`：

```ts
// rag/embedding.ts —— 统一的 embedding 调用封装
import "dotenv/config";
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.EMBEDDING_API_KEY,
  baseURL: process.env.EMBEDDING_BASE_URL ?? "https://api.openai.com/v1",
});

export const MODEL = process.env.EMBEDDING_MODEL ?? "text-embedding-3-small";
export const DIM = Number(process.env.EMBEDDING_DIM ?? "1536");

/** 批量文本 -> 向量。按批发送，避免一次请求过大。 */
export async function embedTexts(texts: string[], batchSize = 64): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    // 注意：有些模型对单条输入有 token 上限（text-embedding-3 系列是 8191），
    // 超长文本请先在 2.4 节的分块阶段截断，不要指望这里兜底
    const resp = await client.embeddings.create({ model: MODEL, input: batch });
    // 返回结果按 index 排序更稳，别假设一定和输入同序
    const batchVecs = [...resp.data].sort((a, b) => a.index - b.index).map((d) => d.embedding as number[]);
    vectors.push(...batchVecs);
  }
  return vectors;
}

/** 单条查询向量。单独拎出来，是为了以后能换成带指令的查询 embedding。 */
export async function embedQuery(text: string): Promise<number[]> {
  const [vec] = await embedTexts([text]);
  return vec;
}
```

装一下依赖，再写个小脚本看看向量的样子：

```bash
npm install openai dotenv
```

```ts
// peek-vector.ts
import { embedTexts, DIM } from "./rag/embedding";

const vecs = await embedTexts(["怎么退款", "退款的流程是什么", "今天天气不错"]);
console.log("维度:", vecs[0].length, "配置维度:", DIM);
console.log("前 5 个值:", vecs[0].slice(0, 5).map((x) => Number(x.toFixed(4))));

function norm(v: number[]): number {
  return Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
}

function dot(a: number[], b: number[]): number {
  return a.reduce((sum, x, i) => sum + x * b[i], 0);
}

console.log("模长:", vecs.map((v) => Number(norm(v).toFixed(4))));            // 一般都非常接近 1
console.log("前两句的余弦:", Number(dot(vecs[0], vecs[1]).toFixed(4)));
console.log("第1句和第3句的余弦:", Number(dot(vecs[0], vecs[2]).toFixed(4)));
```

输出类似：

```text
维度: 1536 配置维度: 1536
前 5 个值: [ 0.0121, -0.0283, 0.0455, -0.0071, 0.0318 ]
模长: [ 1, 1, 1 ]
前两句的余弦: 0.8321
第1句和第3句的余弦: 0.1846
```

两个说明：

- 数值每次调用可能略有不同，不同模型版本之间也会有变化，看相对大小就行，别记具体数字。
- 模长正好是 1，说明向量已经归一化了。注意：如果你换成别的供应商的模型，模长可能不是 1，那时候必须自己除以模长，或者在建索引时老老实实用 COSINE 度量。

## 手写余弦检索：把“语义相近”变成可排序的分数

现在把知识库里的段落全都向量化，查询时也算一个向量，挨个算余弦，取分数最高的几条。这段代码先存在内存里，1 万条以内都够用；等数据量大了再说向量库的事。

```ts
// semantic-search.ts —— 用余弦相似度做语义检索
import { embedTexts, embedQuery } from "./rag/embedding";

// 沿用企业售后/退款政策知识库，和后续章节保持一致
const CHUNKS = [
  { id: "refund-rules#0", text: "普通商品签收后 7 天内可申请无理由退款。生鲜、定制商品不支持无理由退款。" },
  { id: "refund-rules#1", text: "退款金额不超过 2000 元由系统自动审核；超过 2000 元需转财务部人工审核，1 个工作日内出结果。" },
  { id: "refund-rules#2", text: "退款原路退回：银行卡 1-7 个工作日到账，微信、支付宝 1-3 个工作日到账。" },
  { id: "refund-rules#3", text: "因质量问题退货的，运费由商家承担；非质量问题退货，运费由买家承担。" },
  { id: "warranty#0", text: "整机质保 1 年，主要部件质保 2 年；延保服务需在购买后 30 天内购买。" },
  { id: "invoice#0", text: "订单退款后，已开发票需做红冲处理，电子发票 3 个工作日内开具红字信息表。" },
  { id: "special#0", text: "大促期间（618、双 11）退款时效延长至 15 天；跨境订单退款由跨境业务部处理，7-15 个工作日到账。" },
];

// (N, D)：用 Float32Array 存每一行，单精度浮点，省内存
const docMatrix: Float32Array[] = (await embedTexts(CHUNKS.map((c) => c.text))).map((v) => Float32Array.from(v));

// 余弦 = 点积 / (模长乘积)。这里显式归一化，防止换模型后向量没归一化
function normalize(v: Float32Array): Float32Array {
  let length = 0;
  for (const x of v) length += x * x;
  length = Math.sqrt(length);
  return length === 0 ? v : v.map((x) => x / length);
}

const normalizedDocs = docMatrix.map(normalize);                 // 入库侧先归一化，查询时就不用反复算

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];          // 一次点积 = D 次乘加
  return sum;
}

async function search(question: string, topK = 3) {
  const q = normalize(Float32Array.from(await embedQuery(question)));          // (D,)
  // 逐个和库里的向量算余弦，等价于一次矩阵乘向量，只是用循环手写
  const scores = normalizedDocs.map((doc) => dot(doc, q));
  return scores
    .map((score, i) => ({ score, i }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map(({ score, i }) => ({ id: CHUNKS[i].id, score, text: CHUNKS[i].text }));
}

for (const question of ["东西不想要了，几天内能退", "退款多久能到账", "发票怎么处理", "公司年会什么时候开"]) {
  console.log("Q:", question);
  for (const hit of await search(question)) {
    console.log(`  ${hit.score.toFixed(4)}  ${hit.id}  ${hit.text.slice(0, 28)}…`);
  }
  console.log("-".repeat(70));
}
```

预期输出（分数会随模型版本略有浮动）：

```text
Q: 东西不想要了，几天内能退
  0.6742  refund-rules#0  普通商品签收后 7 天内可申请无理由退款。生鲜、定制商品…
  0.4103  refund-rules#2  退款原路退回：银行卡 1-7 个工作日到账，微信、支付宝…
  0.3328  special#0  大促期间（618、双 11）退款时效延长至 15 天；跨境订单…

Q: 退款多久能到账
  0.6289  refund-rules#2  退款原路退回：银行卡 1-7 个工作日到账，微信、支付宝…
  0.4711  refund-rules#1  退款金额不超过 2000 元由系统自动审核；超过 2000 元需转…
  0.3890  special#0  大促期间（618、双 11）退款时效延长至 15 天；跨境订单…

Q: 发票怎么处理
  0.6015  invoice#0  订单退款后，已开发票需做红冲处理，电子发票 3 个工作日内…
  ...

Q: 公司年会什么时候开
  0.2810  warranty#0  整机质保 1 年，主要部件质保 2 年；延保服务需在购买后…
  ...
```

重点看第一个问题。用户问“东西不想要了，几天内能退”，字面上一个“退款”的字样都没有，但 top1 直接命中了“7 天内无理由退款”。这就是语义检索的价值。

再看最后一个问题：“公司年会什么时候开”。知识库里根本没有年会，但向量检索**不会返回空**，它仍然会硬塞给你三条最“不那么不相关”的段落，分数 0.28 左右。这是向量检索的天性——它是一个排序器，永远能排出一个第一名。**所以拒答不能靠检索返回空来判断，必须靠阈值和生成阶段的约束**，这两件事咱们分别在 2.3 和 2.10 节处理。

## 关键词 vs 向量：到底差在哪

咱们拿同一个知识库，跑同一批问题，把两种方式摆在一起对比：

| 查询 | 关键词（字符 bigram） | 向量（余弦 top1） | 谁赢 |
| --- | --- | --- | --- |
| 东西不想要了，几天内能退 | 交集为零，检索为空 | `refund-rules#0`，0.67 | 向量 |
| 钱什么时候能退回来 | 只命中“什么”“时候”这类碎片，噪声大 | `refund-rules#2`，0.63 | 向量 |
| 订单 A1024 退款到哪张卡 | 能精确命中“A1024” | 编号信息被语义平均掉，可能排不到 | 关键词 |
| 生鲜能退吗 | 命中“生鲜”“退” | `refund-rules#0`，0.58 | 平手 |
| 大促退款时限 | 命中“大促”“退款” | `special#0`，0.61 | 平手 |

结论很清楚：**两者不是替代关系，是互补关系。** 语义检索擅长“换个说法还能找到”，关键词检索擅长“编号、专有名词、精确短语”。所以成熟系统基本都做混合检索，这也是 2.6、2.7 节的主题。

顺便说一句，你也可以用向量检索来做“语义相似度去重”。比如同一份政策有两版措辞不同的文档，算两两余弦，高于 0.95 的基本就是重复内容，可以互相替代。这个技巧在 2.4 节清洗、2.9 节上下文压缩时都会用到。

## 常见坑与调优

**坑 1：查询和文档用了不同的 embedding 模型。** 最典型的场景是：入库时用 `text-embedding-3-small`，后来想升级到 `text-embedding-3-large`，只改了查询侧。结果全是垃圾。换 embedding 模型等于换了一套坐标系，**必须全量重建索引**，不能只换一半。

**坑 2：查询向量和入库向量预处理不一致。** 入库时归一化了，查询时忘了；入库时截断了 500 字，查询时没截；入库时清掉了 HTML 标签，查询时没清。两边处理不一致，检索质量会莫名下降，而且很难查出来。建议把“文本预处理”写成一个函数，入库和查询共用。

**坑 3：以为 top-k 越大越好。** top-k 从 3 加到 20，召回率会涨，但拼进 prompt 的噪声也涨，模型更容易被不相关的段落带偏，成本也上去了。正确做法是：检索多召回（top20），然后交给 rerank 精排截断到 top5（2.9 节）。

**坑 4：忽略 max token。** embedding 模型有输入长度上限，`text-embedding-3-small` 是 8191 token。超过会直接报错，或者有的兼容实现会静默截断，导致长文档后半段根本没进向量。所以文档必须先切块，而且单块要明显小于上限。

**坑 5：完全用相似度阈值来判断“找到了”。** 就像刚才“公司年会”那个例子，向量检索永远有结果，而且不相关问题的最高分有时也能到 0.4 以上。阈值可以作为一个粗筛（比如低于 0.25 直接拒答），但更要靠生成阶段说“资料里没有”。

**调优建议**：

- 中文场景如果对效果要求高，可以对比一下 `bge-m3`、`text-embedding-3-small`、通义 embedding 系列，用你自己的 50 条标注问题测一下 Recall@5，别拍脑袋选。
- 向量维度能用 1024/1536 就别上 3072，存储和检索成本差一倍，收益往往没那么多；Matryoshka 截断是个不错的折中。
- 用缓存：同一段文本重复 embedding 是浪费钱，按 `hash(model + text)` 缓存，文档更新时还能顺便判断“这段没变，向量可以直接复用”。
- 别在 prompt 里塞原始向量，向量是给机器算的，给人看的还得是文本。

## 本节小结

- Embedding 把文本映射成定长向量，语义相近的文本在向量空间中距离更近；这是语义检索能处理“换个说法”的根本原因。
- 调用 embedding 只需一个 OpenAI 兼容的 embeddings 接口，与生成模型相互独立，可以来自不同供应商；换模型必须全量重建索引。
- 余弦相似度只关心夹角，向量归一化后等价于点积；`text-embedding-3-small` 默认输出 1536 维且已归一化。
- 手写余弦检索用一次遍历点积就能在内存里完成，适合几千到一万条的小规模验证，但面对不相关的问题它仍然会返回结果，拒答要靠阈值和生成约束。
- 语义检索和关键词检索各有盲区，前者怕编号和精确短语，后者怕同义改述，这正是后面要做混合检索的原因。
