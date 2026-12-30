# 1.3 大语言模型如何生成内容
> 第 1 章 · 大语言模型与 AI 应用基础

先问你几个问题，看看你有没有留意过：

- 同一个问题，问两遍，为什么回答不一样？有时候连语气都变了。
- 模型为什么能"一个字一个字往外蹦"，而不是等想好了整段再一次性吐出来？
- 为什么让它做算术容易翻车，写起散文却一套一套的？
- 账单上的"输出 token"到底是怎么算出来的？

这些问题的答案，其实是同一件事：**大语言模型是一台"下一个 token 预测机"**。

这一节咱们不背概念，先自己动手写一台迷你"接龙机"，看看"预测下一个词"是怎么回事、温度参数是怎么改变它的；然后把这台接龙机放大一万倍，就得到了真正的大语言模型。看明白了这一节，后面 temperature、top_p、流式输出、长度限制这些词，你就不会再觉得玄乎。

## 先做个不用大模型的"接龙机"

假设咱们只有一小段语料：

```text
我 很 喜欢 吃 苹果
我 很 喜欢 写 代码
我 很 开心
他 很 喜欢 吃 苹果
他 很 开心
今天 天气 很 好
今天 天气 不 好
```

规则很简单：统计"每个词后面跟了什么词"，算出概率；然后给定开头，每次按概率挑下一个词，拼上去，再挑下一个，直到接不下去。

代码如下，不依赖任何第三方库，随手就能跑：

```ts
// 1.3 迷你“接龙机”：用二元语法（bigram）演示解码策略

const CORPUS = [
  "我 很 喜欢 吃 苹果",
  "我 很 喜欢 写 代码",
  "我 很 开心",
  "他 很 喜欢 吃 苹果",
  "他 很 开心",
  "今天 天气 很 好",
  "今天 天气 不 好",
];

// 1) 统计“每个词后面跟了什么词”，得到一张转移次数表
const bigram = new Map<string, Map<string, number>>();
for (const line of CORPUS) {
  const words = line.split(" ");
  for (let i = 0; i + 1 < words.length; i++) {
    const a = words[i];
    const b = words[i + 1];
    if (!bigram.has(a)) bigram.set(a, new Map());
    const next = bigram.get(a)!;
    next.set(b, (next.get(b) ?? 0) + 1);
  }
}

const counts = bigram.get("很")!;
const total = [...counts.values()].reduce((s, v) => s + v, 0);
const base = new Map<string, number>([...counts].map(([k, v]) => [k, v / total] as [string, number]));
const round3 = (dist: Map<string, number>) =>
  Object.fromEntries([...dist].map(([k, v]) => [k, Number(v.toFixed(3))]));
console.log("“很”后面出现过的词：", JSON.stringify(Object.fromEntries(counts)));
console.log("换算成概率：", JSON.stringify(round3(base)));


function withTemperature(dist: Map<string, number>, T: number): Map<string, number> {
  // T=0 时退化成贪心：只留概率最大的那个
  if (T === 0) {
    const top = [...dist].sort((a, b) => b[1] - a[1])[0];
    return new Map([[top[0], 1.0]]);
  }
  // 对概率取 1/T 次方再归一化：T<1 更尖，T>1 更平
  const scaled = new Map([...dist].map(([k, v]) => [k, Math.exp(Math.log(v) / T)] as [string, number]));
  const s = [...scaled.values()].reduce((a, b) => a + b, 0);
  return new Map([...scaled].map(([k, v]) => [k, v / s] as [string, number]));
}


function withTopP(dist: Map<string, number>, p: number): Map<string, number> {
  // 按概率从高到低累加，凑够 p 就停，剩下的全丢掉，再归一化
  const kept = new Map<string, number>();
  let acc = 0.0;
  for (const [k, v] of [...dist].sort((a, b) => b[1] - a[1])) {
    kept.set(k, v);
    acc += v;
    if (acc >= p) break;
  }
  const s = [...kept.values()].reduce((a, b) => a + b, 0);
  return new Map([...kept].map(([k, v]) => [k, v / s] as [string, number]));
}

// 固定种子的伪随机数生成器，保证每次运行都能复现同样的结果
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

for (const T of [0, 0.5, 1.0, 2.0]) {
  const d = withTemperature(base, T);
  const rng = mulberry32(42);
  const hits = new Map<string, number>();
  for (let i = 0; i < 1000; i++) {          // 模拟 1000 次采样，看看实际挑出来的分布
    const r = rng();
    let acc = 0.0;
    for (const [k, v] of d) {
      acc += v;
      if (r <= acc) {
        hits.set(k, (hits.get(k) ?? 0) + 1);
        break;
      }
    }
  }
  console.log(`T=${T}: 概率=${JSON.stringify(round3(d))}  1000 次采样=${JSON.stringify(Object.fromEntries(hits))}`);
}

for (const p of [0.9, 0.8, 0.5]) {
  console.log(`top_p=${p}:`, JSON.stringify(round3(withTopP(base, p))));
}
```

运行结果：

```text
“很”后面出现过的词： {"喜欢":3,"开心":2,"好":1}
换算成概率： {"喜欢":0.5,"开心":0.333,"好":0.167}
T=0: 概率={"喜欢":1}  1000 次采样={"喜欢":1000}
T=0.5: 概率={"喜欢":0.643,"开心":0.286,"好":0.071}  1000 次采样={"喜欢":642,"开心":288,"好":70}
T=1: 概率={"喜欢":0.5,"开心":0.333,"好":0.167}  1000 次采样={"开心":340,"喜欢":480,"好":180}
T=2: 概率={"喜欢":0.418,"开心":0.341,"好":0.241}  1000 次采样={"开心":369,"好":237,"喜欢":394}
top_p=0.9: {"喜欢":0.5,"开心":0.333,"好":0.167}
top_p=0.8: {"喜欢":0.6,"开心":0.4}
top_p=0.5: {"喜欢":1}
```

停一下，好好看看这几行输出，它已经把大模型的几个核心机制全演了一遍：

- **T=0（贪心）**：每次都挑概率最大的"喜欢"，结果永远是同一个。
- **T=0.5**：分布变尖了，"喜欢"从 0.5 涨到 0.643；1000 次里大约 642 次选它。
- **T=2.0**：分布变平了，"好"从 0.167 涨到 0.241；1000 次里有 237 次选了"好"——胆子明显变大。
- **top_p=0.8**：先按概率排好队（0.5、0.333、0.167），累加到 0.8 就停，于是"好"被踢出候选，剩下的再归一化成 0.6 和 0.4。
- **top_p=0.5**：只留下"喜欢"，直接变成贪心。

**注意一个小细节：** 采样出来的频率和理论概率不会完全相等（比如 T=1.0 时"喜欢"是 0.5，1000 次采到 480 次），这是随机采样的正常波动。模型每次生成的随机性，就来自这里。

## 从"接龙机"到大语言模型：自回归生成

把上面的接龙机放大一万倍，就是大语言模型在做的事，只是它用的不是"前一个词"这么短的上下文，而是整段序列，而且背后是几十上百亿个参数，不是一张统计表。

这个过程有个正式名字：**自回归（Autoregressive）生成**。写成公式就是：

```text
P(第 1 个 token … 第 n 个 token) = P(token₁) × P(token₂ | token₁) × … × P(tokenₙ | token₁…tokenₙ₋₁)
```

翻译成人话：**每次只预测下一个 token，然后把预测出来的 token 追加到输入末尾，再预测下一个**，循环往复。

```text
你的问题 + 历史
      │
      ▼
 [token 化] → [模型前向计算] → [下一个 token 的概率分布]
                                      │
                                      ▼
                              按规则挑一个 token
                                      │
                 ┌────────────────────┴───────────────────┐
                 │ 遇到结束条件？（EOS / stop / 长度上限） │
                 └────────────────────┬───────────────────┘
                     否 │                       │ 是
                        ▼                       ▼
              把新 token 拼回输入末尾         输出整段结果
                        │
                        └──────── 回到模型，继续预测下一个
```

这就解释了一件事：为什么模型"写出来的东西"无法撤销。它每一个 token 都是基于"前面已经写出来的内容"继续往下预测的，前面写歪了，后面只能硬着头皮接着圆。

### 为什么模型会"抽风"和"翻车"

同理，模型对每个 token 只保证"在给定前文时，它比较合理"，不保证整段话在事实层面正确。所以：

- 前文里一个词选岔了，后面可能越编越离谱；
- 数字、日期、人名这类需要精确记忆的细节，它只是"看起来该这么写"，就容易错。

这也是上一节说的幻觉的底层来源之一。1.7 会展开讲。

## 概率是怎么来的：logits 与 softmax

模型内部算出来的其实是一组原始分数，叫 **logits**。比如词表里某个位置上有三个候选，logits 是 `[2.0, 1.0, 0.1]`。要把它变成概率，要过一层 softmax：

```text
p_i = exp(z_i / T) / Σ_j exp(z_j / T)
```

其中 `z_i` 是 logits，`T` 就是 **temperature**。你看，温度并不是什么玄学开关，它就是写在 softmax 里的一个除数：

| T | 概率分布 | 效果 |
| --- | --- | --- |
| 0.5 | `[0.864, 0.117, 0.019]` | 更尖，第一名更稳 |
| 1.0 | `[0.659, 0.242, 0.099]` | 原始分布 |
| 2.0 | `[0.502, 0.304, 0.194]` | 更平，低概率候选也有机会 |

> 说明：这里的 `T=0` 是一个特殊约定，直接取最大概率那个，严格来说公式里 `T` 不能为 0。

所以 temperature 控制的是**分布的"平坦程度"**，也就是"敢不敢选冷门 token"。

## 解码策略：怎么从概率里挑出下一个 token

拿到概率分布以后，怎么挑？这就是"解码策略"。

### 1. 贪心（Greedy）

每次选概率最大的那个。确定、可复现，但容易重复、呆板，也容易陷入"最安全但最无聊"的表达。API 里一般用 `temperature=0` 近似实现。

DeepSeek 官方文档给过一张建议表，挺实用：

| 场景 | 建议 temperature |
| --- | --- |
| 代码生成 / 数学解题 | 0.0 |
| 数据抽取 / 分析 | 1.0 |
| 通用对话 | 1.3 |
| 翻译 | 1.3 |
| 创意类写作 / 诗歌创作 | 1.5 |

默认值是 `1.0`。你可以直接照着调，但记住这个表是 DeepSeek 给自家模型的建议，换模型、换任务要自己测。

### 2. 温度采样（Temperature Sampling）

按 softmax 之后的概率随机抽。T 越低越保守，T 越高越天马行空。

**注意：temperature 高不等于"更聪明"**，它只是让低概率的 token 更容易被选中。创意写作可能更有惊喜，但代码、数学、事实类任务会更容易出错。

### 3. Top-p（核采样 / Nucleus Sampling）

不再对全部词表采样，而是把概率从高到低排队，累加到刚好超过 `p` 为止，只在这几个词里抽，再重新归一化。咱们刚才的实验里，`top_p=0.8` 就把"好"踢掉了。

`top_p` 越小候选越少，通常取 0.9、0.95 这种值；取 0.1 就极端保守了。

### 4. Top-k

只保留概率最高的 k 个候选。开源模型（vLLM、llama.cpp 之类）里很常见，OpenAI 和 DeepSeek 的 Chat Completions 接口没有暴露这个参数。知道概念就行。

### 调参建议：别同时改两个

DeepSeek 文档明确建议：`temperature` 和 `top_p` 改一个就行，不建议同时改。这俩一个改分布形状、一个改候选集合，同时改你很难判断是哪个起的作用。

### 两个容易被忽略的 API 事实

不同模型、不同模式下，这些参数的生不生效是不一样的。咱们查一下 DeepSeek 当前的文档（以官方为准）：

- 默认是思考模式开启，而且 `temperature` 在思考模式下**不生效**——文档说设置它不会报错，但也不会起作用；
- `deepseek-flash` 在非思考模式下 `top_p` 恒为 1.0，传进去会被忽略；思考模式下有效范围是 0.95~1.0；
- 另一个偏推理的模型 `deepseek-v4-pro` 在思考模式下忽略 `top_p`（启用工具调用时固定为 0.95），非思考模式下才生效；
- 所以如果你想做"温度实验"，记得先把思考模式关掉。

这也就提醒咱们：**看文档不要只看参数表，要看"这个参数在当前模型/模式下是否生效"**。很多同学调了半天 temperature 没反应，就是因为它压根没生效。

## 模型怎么知道"该停了"？

如果模型永远有"下一个 token"，它会不会一直写下去？不会。停止条件通常有这么几个：

| 停止方式 | 说明 |
| --- | --- |
| 生成结束符（EOS） | 词表里特殊的"结束"token，模型预测出它就停 |
| 命中 `stop` 序列 | 你在请求里传的停止词，比如 `["\n\n", "###"]` |
| 达到 `max_tokens` | 硬上限。DeepSeek 当前默认：非思考模式 8K、思考模式 64K，可设范围 1~384K |
| 工具调用 | 模型决定调用工具，本轮先停，由应用执行后继续 |
| 被内容审核打断 | 触发过滤 |

API 返回的 `finish_reason` 会告诉你停在哪儿：

| `finish_reason` | 含义 |
| --- | --- |
| `stop` | 正常结束，或命中了 `stop` 序列 |
| `length` | 达到了 `max_tokens` 或上下文上限，**内容可能被截断** |
| `content_filter` | 输出被内容过滤 |
| `tool_calls` | 模型要调用工具 |
| `insufficient_system_resource` | 系统资源不足，生成被中断 |
| `aborted` | 生成被中断 |

写工程代码时，看到 `length` 一定要当回事：回答缺一截，往往就是这里。尤其是 JSON 输出被截断，解析肯定报错。

## 思考模式：先写"草稿"再答题

DeepSeek 当前的模型默认开启思考模式：在最终回答之前，模型会先输出一段思维链，通过 `message.reasoning_content` 返回，最终答案在 `message.content` 里。这段思维链也会计入 `completion_tokens`，在 `usage` 里还能看到 `completion_tokens_details.reasoning_tokens`。

所以你会观察到两个现象：

- 同一个问题，思考模式下更慢、更贵，但多步骤问题通常更稳；
- 不带 `tools` 的普通多轮对话里，思维链不需要回传，传了也会被忽略（带 `tools` 时规则不同，后面讲工具调用再说）。

这也解释了一个常见困惑："我 temperature 明明设了 0，怎么没效果？"——因为你没关思考模式。

## 流式输出：不是"生成完再发"，而是"边生成边发"

前面说了，模型是一个 token 一个 token 生成的。等整段生成完再返回，用户要盯着转圈好几秒；流式输出就是：**每生成一小块，就立刻推给客户端**。

协议上通常走 SSE（Server-Sent Events），响应本身是一条条文本流，每条以 `data:` 开头，最后以 `data: [DONE]` 结束：

```text
data: {"id":"...","choices":[{"index":0,"delta":{"content":"上下文"},"finish_reason":null}]}

data: {"id":"...","choices":[{"index":0,"delta":{"content":"窗口"},"finish_reason":null}]}

data: {"id":"...","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{...}}

data: [DONE]
```

注意几点：

- 流式返回里是 `delta`，不是完整的 `message`；
- `delta.content` 可能是空字符串或 `null`（比如最后一个只带 `finish_reason` 的块），代码里要判空；
- 想要在流式模式下也拿到用量，需要显式打开 `stream_options`；
- 前端看到的"打字机效果"，本质是模型本来就在一个字一个字地生成，不是动画特效。

用 OpenAI 兼容的 Node/TypeScript SDK 写起来大概是这样：

```ts
import "dotenv/config";
import OpenAI from "openai";

const client = new OpenAI({ apiKey: process.env.DEEPSEEK_API_KEY!, baseURL: "https://api.deepseek.com" });

// DeepSeek 的 thinking 是厂商扩展字段，OpenAI 的 TS 类型里没有，这里补进流式参数类型
type StreamParams = OpenAI.Chat.ChatCompletionCreateParamsStreaming & {
  thinking?: { type: "enabled" | "disabled" };
};
const params: StreamParams = {
  model: "deepseek-flash",
  messages: [{ role: "user", content: "用三句话解释什么是自回归生成。" }],
  stream: true,
  stream_options: { include_usage: true }, // 让最后一个块带上用量
  thinking: { type: "disabled" },          // 关掉思考，输出更直接
};
const stream = await client.chat.completions.create(params);

for await (const chunk of stream) {
  if (chunk.choices.length > 0) {                 // 最后的 usage 块可能没有 choices
    const delta = chunk.choices[0].delta.content;
    if (delta) {
      process.stdout.write(delta);
    }
  }
  if (chunk.usage) {                              // 最后一个块里才有完整用量
    console.log("\n本次用量：", chunk.usage);
  }
}
```

## 为什么同一个问题两次回答不一样？

现在你应该能自己回答了：

1. **采样本身带随机性。** 只要 temperature > 0，每次都是从概率分布里抽，抽到的序列就可能不同。
2. **思考模式下思维链也会变。** 思考过程不是固定的，后面的答案自然跟着变。
3. **工程层面的非确定性。** 即使 temperature=0，服务端的批处理、浮点运算顺序、GPU 非确定性、模型版本更新，都可能让输出出现细微差别。所以"完全一模一样"不能当作可靠保证。

### 动手实验：采样 + 看 logprob

**实验 A：同一问题多问几次**

```ts
import "dotenv/config";
import OpenAI from "openai";

const client = new OpenAI({ apiKey: process.env.DEEPSEEK_API_KEY!, baseURL: "https://api.deepseek.com" });

const question: OpenAI.Chat.ChatCompletionMessageParam[] = [
  { role: "user", content: "给一款降噪耳机写一句 20 字以内的广告语。" },
];

for (const T of [0.0, 1.3]) {
  console.log(`\n===== temperature=${T} =====`);
  for (let i = 0; i < 3; i++) {
    const resp = await client.chat.completions.create({
      model: "deepseek-flash",
      messages: question,
      temperature: T,
      max_tokens: 60,
      ...({ thinking: { type: "disabled" } } as any), // 关键：非思考模式下 temperature 才生效
    });
    console.log(`[${i + 1}]`, resp.choices[0].message.content?.trim());
  }
}
```

**预期现象：** T=0 的三次，结果高度相似甚至完全相同；T=1.3 的三次，措辞明显不同。注意每次结果不同是正常的，别拿某一次的措辞当"标准答案"。

**实验 B：看看模型当时最想选哪些 token**

```ts
const resp = await client.chat.completions.create({
  model: "deepseek-flash",
  messages: [{ role: "user", content: "用一句话解释什么是 Token。" }],
  temperature: 0,
  max_tokens: 30,
  logprobs: true,
  top_logprobs: 3,                                // 每个位置返回概率最高的 3 个候选
  ...({ thinking: { type: "disabled" } } as any),
});

for (const pos of resp.choices[0].logprobs?.content?.slice(0, 5) ?? []) { // 只看前 5 个 token
  const candidates = (pos.top_logprobs ?? []).map((t) => [t.token, Number(t.logprob.toFixed(2))]);
  console.log(`选中的 token：${JSON.stringify(pos.token)}  候选：${JSON.stringify(candidates)}`);
}
```

`logprob` 是对数概率，比如 `-0.02` 约等于 98%，`-2.3` 约等于 10%。这个实验能让你直观看到：模型每一步都在一组候选里"犹豫"，最后挑了一个。

**PS：** 别把 logprob 当成"事实可信度"。模型完全可能对一个错误答案给出很高的概率，它只是"很确定自己会这么写"，不代表写得对。

## 几个常见误区

**误区一："temperature=0 就一定每次一模一样。"**

不一定。API 文档一般会说明不保证完全确定性。temperature=0 只是"尽量选最大概率"，工程上仍可能有微小差异。

**误区二："temperature 调高，模型会更聪明。"**

恰恰相反，它只是更随机。需要稳定、准确的场景，应该往低调；需要发散创意的场景，才往高调。而且推理、代码、数学这类任务，现在主流做法是用思考模式，而不是调高温度。

**误区三："模型是想好了整段再输出。"**

不是。它是逐 token 生成，后一个 token 依赖前面已经生成的 token。流式输出不是把成品切碎发，而是生成过程本身就这样。

**误区四："流式只是前端动画，不影响结果。"**

结果内容基本一致，但流式模式下要自己处理分块、判空、`finish_reason` 和 `usage`；另外流式一出错不好重试，需要额外的错误处理。这些是工程上要操心的。

**误区五："top_p 和 temperature 一起调，效果叠加更好。"**

官方建议只调一个。两个一起改，出了问题你都不知道该归因给谁。做实验时固定一个、只变一个，这也是调参的基本素养。

## 本节小结

- 大语言模型是自回归的：每次根据前文预测下一个 token 的概率分布，采样一个 token 拼回输入，再预测下一个，直到遇到停止条件。
- 模型输出的是 logits，经 softmax 变成概率；temperature 就是 softmax 里的除数，T 越小分布越尖、越保守，T 越大越平、越随机。
- 常见解码策略有贪心（约等于 T=0）、温度采样、top-p、top-k；temperature 和 top_p 建议只调一个，且要确认在当前模型和模式下是否生效。
- 停止条件包括 EOS、`stop` 序列、`max_tokens`、工具调用等，`finish_reason` 会告诉你停在哪；看到 `length` 要检查是否被截断。
- 流式输出走 SSE，逐块返回 `delta`，需要用 `stream_options` 才会在最后给出用量。
- 同一个问题两次回答不同，主要是采样随机性 + 思考模式 + 工程上的非确定性；temperature=0 也不能保证绝对一致。
