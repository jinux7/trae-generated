# 1.4 Token 是什么？大模型如何处理文本
> 第 1 章 · 大语言模型与 AI 应用基础

先看三个挺常见的小困惑：

- 你给模型发了一段 800 字的中文，账单上显示输入了 520 个 token，怎么算都对不上字数；
- 你问"strawberry 里有几个 r"，它信誓旦旦说 2 个；
- 同一个需求，用中文写和用英文写，花掉的钱不一样。

这三个现象背后是同一个东西：**Token（词元）**。

上一节咱们说模型每次预测"下一个 token"，但一直没说 token 到底是什么、怎么来的。这一节就把这件事讲清楚。别小看它：不理解 token，你就没法估算成本、没法管理上下文、也没法理解为什么模型"数数"总是出错。

## 模型眼里没有"字"，只有 Token 编号

大语言模型不认识汉字，也不认识英文字母。它只认识整数。

一段文本要先经过 **Tokenizer（分词器）**，切成一个个 token，每个 token 对应词表里的一个整数编号（ID）；模型处理的是一串整数；生成时，模型输出的是下一个 token 的 ID，再通过分词器解码回文字。

```text
"退款金额 3000 元"
      │
      ▼
  Tokenizer（按词表切分 + 查编号）
      │
      ▼
[8796, 12345, 367, 2026, 2843]     ← 模型真正看到的东西
      │
      ▼
  模型输出下一个 token 的 ID，比如 99
      │
      ▼
  Detokenizer 转回文本 → "，"
```

所以"token"不等于"字"，也不等于"词"。它可能是：

- 一个完整的常见词，比如 `apple`、`退款`；
- 一个词的一部分，比如 `un`、`believ`、`able`；
- 一个单字，比如生僻的汉字；
- 一个标点、一个空格、甚至一个空格加上后面的词（比如 ` world`）；
- 一个 emoji 可能需要好几个 token。

一句话里到底切几块，取决于这个模型的词表里有没有现成的"块"。

## BPE：高频的拼起来，低频的拆开

现在的模型基本都用**子词（subword）**分词，最常见的方法是 **BPE（Byte Pair Encoding，字节对编码）**。

为什么非要用子词？两个极端都不好：

- 按字 / 字符切：词表小，但序列会变得很长，模型要处理更多 token，成本高、还难学语义；
- 按词切：词表会爆炸，而且遇到没见过的词（人名、新词、拼写错误）就没法处理。

BPE 的思路很朴素：**从字符开始，反复把语料里最高频的相邻组合并成一个新单元**，合并够 N 次就停，得到一个固定大小的词表。这样常见组合会变成一整块，不常见的组合自然被拆成几个小块。

咱们写个迷你版，看一眼合并过程：

```ts
// 1.4 迷你 BPE：从字符开始反复合并最高频的相邻对

type Word = { tokens: string[]; freq: number };
const corpus: Record<string, number> = { low: 5, lower: 2, newest: 6, widest: 3 };
const words = new Map<string, Word>(
  Object.entries(corpus).map(([w, f]) => [w, { tokens: [...w, "</w>"], freq: f }]),
);


function getPairs(vocab: Map<string, Word>): Map<string, number> {
  const pairs = new Map<string, number>();
  for (const item of vocab.values()) {
    const tokens = item.tokens;
    for (let i = 0; i + 1 < tokens.length; i++) {
      // 用 \u0000 把相邻对拼成一个 key，避免嵌套 Map
      const key = `${tokens[i]}\u0000${tokens[i + 1]}`;
      pairs.set(key, (pairs.get(key) ?? 0) + item.freq); // 统计相邻对出现次数（按词频加权）
    }
  }
  return pairs;
}


for (let step = 0; step < 10; step++) {
  const pairs = getPairs(words);
  let bestKey = "";
  let bestFreq = -1;
  for (const [key, freq] of pairs) {
    if (freq > bestFreq) { // 找最高频的相邻对，频率相同取先出现的
      bestKey = key;
      bestFreq = freq;
    }
  }
  const [a, b] = bestKey.split("\u0000");
  console.log(`第 ${step + 1} 次合并：(${a}, ${b}) 出现 ${bestFreq} 次 -> ${a + b}`);
  for (const item of words.values()) {
    const tokens = item.tokens;
    const newTokens: string[] = [];
    let i = 0;
    while (i < tokens.length) {
      if (i < tokens.length - 1 && tokens[i] === a && tokens[i + 1] === b) {
        newTokens.push(a + b); // 命中相邻对，合并
        i += 2;
      } else {
        newTokens.push(tokens[i]);
        i += 1;
      }
    }
    item.tokens = newTokens;
  }
}

console.log("\n最终切分：");
for (const [w, item] of words) {
  console.log(w, "->", JSON.stringify(item.tokens));
}
```

运行结果：

```text
第 1 次合并：(e, s) 出现 9 次 -> es
第 2 次合并：(es, t) 出现 9 次 -> est
第 3 次合并：(est, </w>) 出现 9 次 -> est</w>
第 4 次合并：(l, o) 出现 7 次 -> lo
第 5 次合并：(lo, w) 出现 7 次 -> low
第 6 次合并：(n, e) 出现 6 次 -> ne
第 7 次合并：(ne, w) 出现 6 次 -> new
第 8 次合并：(new, est</w>) 出现 6 次 -> newest</w>
第 9 次合并：(low, </w>) 出现 5 次 -> low</w>
第 10 次合并：(w, i) 出现 3 次 -> wi

最终切分：
low -> ["low</w>"]
lower -> ["low","e","r","</w>"]
newest -> ["newest</w>"]
widest -> ["wi","d","est</w>"]
```

看最终切分：

- 出现 5 次的 `low`、出现 6 次的 `newest`，都成了整块；
- 只出现 2 次的 `lower`，被拆成 `low + e + r + </w>`；
- 出现 3 次的 `widest`，拆成 `wi + d + est</w>`，但它的后缀 `est` 因为和 `newest` 共享，已经被合并成一块了。

这就是 BPE 的核心：**高频的拼起来，低频的拆开；共享的部分还能复用。**

> 说明：这是教学简化版。真实的 tokenizer（比如 GPT 系列、DeepSeek 用的）通常是在字节层面做 BPE，这样任何文本都能编码，不会出现"词表里没有这个字"的情况；中文经过 UTF-8 编码后是 3 个字节，再通过合并规则变成一个个"字块"或"词块"。所以中文的切分粒度，取决于词表对中文的覆盖程度。

## 中英文 Token 差异：为什么中文更"贵"

一个很实用的经验值来自 DeepSeek 官方文档：

| 语言 | 换算比例 |
| --- | --- |
| 英文 | 1 个英文字符 ≈ 0.3 个 token |
| 中文 | 1 个中文字符 ≈ 0.6 个 token |

也就是说，1000 个中文字符大约要 600 个 token；而 1000 个英文字符（大概 180~200 个英文单词）只要 300 个 token 左右。

为什么会这样？主要是词表偏向：

- 主流分词器的训练语料里，英文和代码占比很高，常见英文单词基本都是整块；
- 中文常用词虽然也有很多被合并成块了，但覆盖率、合并效率普遍不如英文；
- 繁简体、生僻字、专业术语、新词，很多只能拆成单字甚至字节片段；
- 长度相当的情况下，中文的信息密度更高，token 数自然更多。

**这会带来什么实际影响？**

1. **计费更贵。** 同一份内容，中文请求的输入 token 更多。
2. **占用更多上下文。** 同样的窗口，中文能放的内容更少。
3. **模型"数数"更容易错。** 你问 strawberry 里有几个 r，模型看到的可能是 `str`、`aw`、`berry` 这样的块，不是 7 个字母。它没有"逐字母数"的天然能力，只能靠训练里见过类似模式。要让它精确处理字符级任务，通常得靠代码拆开算，或者把字母之间加空格。
4. **数字也常被切碎。** 很多 tokenizer 会把长数字按 1~3 位一组切开，比如 `2026` 常常变成 `202` + `6`。这也是模型做多位数字运算容易翻车的原因之一——它看到的不是"一个数"，而是几个碎片。

另外提一句：多模态输入也会折算成 token。比如 DeepSeek 的图像理解文档里说，每张图片会根据尺寸折算成 token，单张图片消耗的 token 数有上限（当前文档写的是 1024 个），会和文本 token 一起计费。

## 特殊 Token 与对话模板

除了普通文本切出来的 token，词表里还有一批**特殊 token（special tokens）**，比如：

- 序列开始 / 结束标记（BOS、EOS）；
- 填充标记（PAD）；
- 对话模板用的角色标记，比如 ChatML 风格的 `<|im_start|>`、`<|im_end|>`；
- 工具调用、思考过程等结构用的控制标记。

这些 token 平时你是看不到的。你在网页上输入"你好"，服务端把 `system`、`user`、`assistant` 这些消息按模型规定的对话模板拼成一长串文本，中间插入这些特殊标记，再交给 tokenizer。

模型就是靠这些标记知道："哦，这句是系统规则""这句轮到 assistant 了""这里该结束了"。所以：

- **不要自己手动拼角色标记**，用 API 的 `messages` 让服务端按模板处理；
- 也不要把特殊 token 当普通文本塞进 prompt 里，有些接口会直接拒绝，有些会当作普通文本处理，行为不可预期；
- 下一节 1.5 会把 Chat Template 展开看。

## Tokenizer 和模型是绑定的，千万别混用

这是很多人踩的坑：**每个模型有自己训练时定好的词表，tokenizer 必须跟着模型走。**

- GPT 系列用 `tiktoken`（OpenAI 开源的官方分词库，Node 生态里对应 `js-tiktoken`），不同代模型对应不同编码：`cl100k_base` 对应 GPT-3.5 / GPT-4 那一代，`o200k_base` 对应 GPT-4o 及之后；
- DeepSeek 在文档的"Token 用量"页面提供了离线 tokenizer 压缩包，可以下载下来自己算；
- Qwen、Llama、GLM 等各有各的 tokenizer。

如果你拿 GPT 的 tokenizer 去估算 DeepSeek 或 Qwen 的 token 数，结果只能算个毛估。反过来，用 DeepSeek 的 tokenizer 去算 GPT 的账单也一样不准。

所以工程上有两条原则：

> 能拿到官方 usage 的，以 `usage` 为准；需要离线预估的，用对应模型的 tokenizer，或者用经验公式并留足余量。

## 计费与上下文占用：哪些东西算 token

| 内容 | 计入哪边 | 说明 |
| --- | --- | --- |
| 系统提示（system） | 输入 | 每次请求都会重新计费；如果放前面且不变，可能命中缓存 |
| 历史消息（user / assistant） | 输入 | 多轮对话会不断累积 |
| 检索到的资料 | 输入 | 越长越贵，通常占大头 |
| 工具定义（tools schema） | 输入 | 每个工具的 name、description、parameters 都算 token |
| 图片 | 输入 | 按尺寸折算，单张有上限 |
| 模型答案（content） | 输出 | 输出单价通常比输入贵 |
| 思考过程（reasoning_content） | 输出 | 也算在 `completion_tokens` 里 |
| 工具调用参数（tool_calls arguments） | 输出 | 是模型生成的，一般也算输出 token |

DeepSeek 的 `usage` 字段挺全，值得认识一下：

| 字段 | 含义 |
| --- | --- |
| `prompt_tokens` | 本次输入 token 总数，等于 hit + miss |
| `completion_tokens` | 本次模型生成的 token 总数 |
| `total_tokens` | 两者之和 |
| `prompt_cache_hit_tokens` | 输入里命中上下文缓存的部分 |
| `prompt_cache_miss_tokens` | 输入里没命中缓存的部分 |
| `completion_tokens_details.reasoning_tokens` | 思考模式产生的思维链 token 数 |

注意：**缓存命中只是输入单价打折，不是不算钱**；而且缓存是按前缀匹配的，后面 1.6 会讲怎么利用它。

## 写代码数一数

### 用 js-tiktoken 看 GPT 系列怎么切

```ts
// 先安装：npm install js-tiktoken
import { getEncoding } from "js-tiktoken";

const enc = getEncoding("cl100k_base"); // GPT-3.5 / GPT-4 时代常用的编码

const texts = [
  "Hello, world!",
  "你好，世界！",
  "2026-12-29 退款金额 3000 元",
  "strawberry",
];

for (const text of texts) {
  const ids = enc.encode(text);
  const pieces = ids.map((i) => enc.decode([i])); // 把每个 id 还原成片段，方便肉眼观察
  console.log(`${JSON.stringify(text)} -> ${ids.length} 个 token: ${JSON.stringify(pieces)}`);
}
```

你运行后大概会看到这样的现象（具体切分以你机器上的结果为准）：

```text
"Hello, world!" -> 4 个 token: ["Hello",","," world","!"]
"你好，世界！" -> 若干个 token，中文常常被拆成多个片段，标点也可能被拆
"2026-12-29 退款金额 3000 元" -> 数字、中文、标点混合，长度明显比字数短
"strawberry" -> 被切成 2~3 个片段，而不是 7 个字母
```

这就直观解释了：为什么 `"Hello, world!"` 看起来 13 个字符，只有 4 个 token；为什么模型数不清 strawberry 里的 r。

### 用真实 API 看 usage

```ts
import "dotenv/config";
import OpenAI from "openai";

const client = new OpenAI({ apiKey: process.env.DEEPSEEK_API_KEY!, baseURL: "https://api.deepseek.com" });

const resp = await client.chat.completions.create({
  model: "deepseek-flash",
  messages: [
    { role: "system", content: "你是一个简洁的助理。" },
    { role: "user", content: "用一句话解释什么是 Token。" },
  ],
  max_tokens: 100,
  ...({ thinking: { type: "disabled" } } as any),
});

const u = resp.usage!;
// 缓存命中 / 未命中是 DeepSeek 的扩展字段，OpenAI 的标准字段里没有
const extra = u as typeof u & { prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?: number };
console.log("输入 token：", u.prompt_tokens);
console.log("输出 token：", u.completion_tokens);
console.log("合计：", u.total_tokens);
console.log("缓存命中：", extra.prompt_cache_hit_tokens ?? null);
console.log("缓存未命中：", extra.prompt_cache_miss_tokens ?? null);
console.log("内容：", resp.choices[0].message.content);
```

**注意：** 这里的 `prompt_tokens` 里不只有你看到的那两句 user / system 文本，还包括模板里插入的特殊标记、每条消息的固定开销。所以你自己用文本 tokenizer 数出来的数，往往比 `usage` 略小，这是正常的。做预算时按 `usage` 为准，或者预留 10%~20% 的余量。

### 离线估算函数（粗糙但够用）

在没有网络、没有对应 tokenizer 的场景，可以用经验公式先估个大概：

```ts
function roughTokens(text: string): number {
  // 按 DeepSeek 文档的经验比例粗估：中文 0.6 token/字，其他 0.3 token/字符
  let cjk = 0;
  for (const ch of text) {
    if (ch >= "\u4e00" && ch <= "\u9fff") cjk++;
  }
  const other = text.length - cjk;
  return Math.max(1, Math.trunc(cjk * 0.6 + other * 0.3 + 0.999)); // 向上取整，至少 1 个
}

console.log(roughTokens("你好，世界！"));     // 中文为主
console.log(roughTokens("Hello, world!"));  // 英文为主
console.log(roughTokens("退款金额 3000 元")); // 中英混合
```

再说一遍：这只能用来做容量规划、预算上限的粗算；对账、计费、严格限长，一定要看接口返回的 `usage` 或官方 tokenizer。

## 常见误区

**误区一："1 个 token 就是 1 个汉字 / 1 个英文单词。"**

不对。英文一个单词常常是 1 个 token，但长词会拆；中文常见是 1 个字 1 个 token 左右，也可能两个字合成一个，也可能一个字拆成多个字节片段。`max_tokens` 限制的是 token 数，不是字数。

**误区二："所有模型都能用同一个办法估 token。"**

不能。词表不同，同一段文本的 token 数可能差出不少。跨模型估算只能当参考。

**误区三："输入只有我写的这句话。"**

还有 system、历史、检索资料、工具定义、图片，甚至对话模板里的特殊标记。很多人做成本估算，只算了用户那一句话，上线一看账单吓一跳。

**误区四："token 只是计费单位，跟模型能力没关系。"**

有关系。切分方式会影响模型对字符、数字、拼写的处理能力；也会影响它看中文长文档时的"有效注意力"。

**误区五："缓存命中的 token 不要钱。"**

要钱，只是单价低。而且缓存是"尽力而为"，不保证 100% 命中。

## 本节小结

- 模型处理的是 token ID 序列，不是文字。Tokenizer 负责文本与 token 之间的双向转换；token 可能是词、子词、单字、标点或字节片段。
- BPE 是主流子词分词方法：从字符开始，反复合并高频相邻对，常见组合成整块，低频组合被拆开。
- 中文一般比英文更耗 token（DeepSeek 文档给的参考是英文 1 字符 ≈ 0.3 token、中文 1 字符 ≈ 0.6 token），这直接影响计费、上下文占用和模型对字符级任务的处理。
- 特殊 token 和对话模板由服务端处理，不要手拼；归档、预算、限长都要把 system、历史、工具定义、图片、思考 token 算进去。
- Tokenizer 与模型绑定，不能跨模型混用；能拿到 `usage` 就以 `usage` 为准，离线估算要留余量。
- 下一节咱们就沿着一次请求，看 `messages` 是怎么被拼成 token 序列，再发给模型的。
