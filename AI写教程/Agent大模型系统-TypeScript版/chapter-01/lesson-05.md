# 1.5 深入大模型调用原理：Prompt、Message 与模型输入
> 第 1 章 · 大语言模型与 AI 应用基础

前面几节一直在说"把内容放进上下文""把历史带上"。可一次调用具体长什么样？咱们在代码里到底发了什么？

很多同学第一次看官方文档，看到一坨 `curl` 示例就头大，觉得大模型调用很神秘。其实说破了特别朴素：**工程上调用大模型，就是一次普通的 HTTP POST 请求。**

这一节咱们沿着一次请求，从最原始的 HTTP、到官方 SDK、再到服务端怎么把 `messages` 拼成模型输入、流式输出怎么返回来，完整走一遍。走完这一趟，你就知道网页上那个聊天框背后到底发生了什么，也知道多轮对话该自己怎么实现。

## 一次调用，本质就是一个 POST

DeepSeek 的 OpenAI 兼容接口地址是：

```text
POST https://api.deepseek.com/chat/completions
```

请求头里带两样东西：

```text
Content-Type: application/json
Authorization: Bearer <你的 API Key>
```

请求体是一个 JSON，最核心的两个字段：

- `model`：用哪个模型；
- `messages`：一个数组，按顺序放这次要让模型看到的对话。

再加上一些可选参数，比如 `temperature`、`max_tokens`、`stream`、`tools` 等等。

整个请求长这样：

```text
POST /chat/completions HTTP/1.1
Host: api.deepseek.com
Content-Type: application/json
Authorization: Bearer sk-xxxxxxxx

{
  "model": "deepseek-flash",
  "messages": [
    {"role": "system", "content": "你是一个简洁的助理，回答不超过两句话。"},
    {"role": "user", "content": "用一句话解释什么是上下文窗口。"}
  ],
  "thinking": {"type": "disabled"},
  "max_tokens": 200
}
```

没有隐藏的魔法。你花钱买的是：把这段 JSON 发过去，对面用 GPU 跑一遍模型，把生成的文本装在 JSON 里返回给你。

## 用最原始的 fetch 发一次

先不借助任何 SDK，用 Node.js 18+ 自带的 `fetch` 发一次请求：

```ts
// 运行前在 .env 里设置：DEEPSEEK_API_KEY=sk-xxxx
// 运行方式：npx tsx --env-file=.env chat.ts（也可以 npm install dotenv 后用 import "dotenv/config" 读取）

type ChatCompletion = {
  choices: { message: { content: string | null }; finish_reason: string }[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

const res = await fetch("https://api.deepseek.com/chat/completions", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${process.env.DEEPSEEK_API_KEY}`, // 密钥只放在服务端
  },
  body: JSON.stringify({
    model: "deepseek-flash", // 模型名以官方文档为准
    messages: [
      { role: "system", content: "你是一个简洁的助理，回答不超过两句话。" },
      { role: "user", content: "用一句话解释什么是上下文窗口。" },
    ],
    thinking: { type: "disabled" }, // 关闭思考模式，先看普通文本模型的行为
    max_tokens: 200,
  }),
});

if (!res.ok) {
  // 出错时把状态码和响应体都打出来，方便排查 401 / 400 / 429
  console.error("请求失败：", res.status, await res.text());
  process.exit(1);
}

const data = (await res.json()) as ChatCompletion;
console.log("回答：", data.choices[0].message.content);
console.log("停止原因：", data.choices[0].finish_reason);
console.log("用量：", data.usage);
```

跑通以后你会看到类似这样的输出：

```text
回答：上下文窗口是指模型一次调用能够同时处理的输入和输出 Token 的总量上限。
停止原因：stop
用量： { prompt_tokens: ..., completion_tokens: ..., total_tokens: ... }
```

具体的 token 数字每次会略有变化，不用纠结。

**PS：** 注意密钥是从环境变量读的，并且这段代码只能放在服务端跑。如果你把它写进前端页面，等于把自家水龙头拧开放在大街上——任何人打开浏览器开发者工具都能看到 key，然后拿去刷你的额度。

## 用 OpenAI SDK 发同一次请求

官方推荐用 OpenAI 的 SDK，因为 DeepSeek、OpenAI 以及大部分厂商都兼容这套接口，换 `baseURL` 和 `model` 就能切换。

```ts
// 安装：npm install openai dotenv
import "dotenv/config";
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY!,
  baseURL: "https://api.deepseek.com",
});

const resp = await client.chat.completions.create({
  model: "deepseek-flash",
  messages: [
    { role: "system", content: "你是一个简洁的助理，回答不超过两句话。" },
    { role: "user", content: "用一句话解释什么是上下文窗口。" },
  ],
  max_tokens: 200,
  // thinking 是非 OpenAI 标准的厂商扩展字段，TS 类型里还没有，用 as any 透传进请求体
  ...({ thinking: { type: "disabled" } } as any),
});

console.log(resp.choices[0].message.content);
console.log("停止原因：", resp.choices[0].finish_reason);
console.log("用量：", resp.usage);
```

对比一下上面的原生 fetch 代码，你会发现两件事：

1. 请求体几乎一模一样，SDK 只是帮你拼 JSON、加请求头、处理重试和错误；
2. `thinking` 这种厂商扩展字段，在 Node SDK 的类型定义里还没有，要用类型断言（`as any`）塞进去；在原生 fetch 里它就是请求体的一个普通字段。

所以用 SDK 还是手写 HTTP，区别只在工程便利性，不在原理。理解原理以后，你看到任何厂商文档都不会发怵。

## messages 里的角色，各自是干嘛的

一次请求的核心是 `messages` 数组。DeepSeek 的 Chat Completions 接口支持以下几类消息角色：

| 角色 | 谁写的 | 作用 | 注意点 |
| --- | --- | --- | --- |
| `system` | 开发者 | 设定身份、规则、边界、输出格式 | 不是"安全保险箱"，用户输入和检索内容可能带偏它 |
| `user` | 用户（或程序模拟的用户） | 提出任务、问题、补充材料 | 内容不可信，可能包含提示注入 |
| `assistant` | 模型（或开发者预填） | 模型的历史回复，也可以用来预填开头引导格式 | 多轮时要按顺序回填 |
| `tool` | 应用程序 | 工具 / 函数执行后的结果 | 必须带上对应的 `tool_call_id`，后面讲工具调用时细说 |

几个实践要点：

- **顺序很重要**：一般 `system` 放最前面，然后是 `user` / `assistant` 交替，最后一条是 `user`（或工具调用时的 `tool`）。
- **system 不是万能的**：它只是给模型的文本指令，不是权限系统。真正的权限、校验要在代码里做。
- **assistant 可以预填**：比如让它输出 JSON，你可以在最后加一条 `assistant` 消息，内容写 `{"`，模型就会顺着往下续。但这属于技巧，不是必须。
- DeepSeek 的思考模式返回 `reasoning_content`，它是思维链内容。不带 `tools` 的多轮对话里不需要回传；带 `tools` 时规则不同，后面章节再说。

## 多轮对话：无状态，全靠自己拼

再强调一次上一节讲过的：**模型服务端不保存你的会话**。所谓多轮，就是每次请求都把完整历史带上。

```ts
type Message = OpenAI.Chat.ChatCompletionMessageParam;

const messages: Message[] = [
  { role: "system", content: "你是星河零售的售后助手，回答简洁，不要编造规则。" },
];

async function chat(userInput: string): Promise<string> {
  // 1. 把用户这句追加进去
  messages.push({ role: "user", content: userInput });
  // 2. 整份历史发出去
  const resp = await client.chat.completions.create({
    model: "deepseek-flash",
    messages,
    max_tokens: 300,
    ...({ thinking: { type: "disabled" } } as any),
  });
  const answer = resp.choices[0].message.content ?? "";
  // 3. 把模型回答也追加进历史，供下一轮使用
  messages.push({ role: "assistant", content: answer });
  console.log("输入 token：", resp.usage?.prompt_tokens);
  return answer;
}

await chat("我买的杯子到货时碎了，怎么办？");
await chat("我刚才说的是哪件商品？");
```

跑起来你会看到第二次请求的 `prompt_tokens` 比第一次多，因为第一次的问答已经被带上了。

这个写法有三个明显的工程隐患，先记下来，1.6 会一起解决：

1. `messages` 会无限增长，迟早超窗口；
2. 程序重启、服务多实例时，`messages` 在内存里就丢了，真实项目要存到数据库或 Redis；
3. 并发请求共用同一个 `messages` 列表会出乱子，每个会话得有独立的上下文对象。

## Chat Template：messages 是怎么变成模型输入的

模型并不认识 `"role": "user"` 这种字段。`messages` 是 API 这一层的抽象，服务端会用一个**对话模板（Chat Template）**把它拼成一长串文本，再 token 化。

不同模型的模板不一样。下面只是示意：

```text
<|begin_of_sentence|>System: 你是一个简洁的助理。<|end_of_sentence|>
User: 用一句话解释什么是上下文窗口。<|end_of_sentence|>
Assistant:
```

另一些模型（ChatML 风格）可能长这样：

```text
<|im_start|>system
你是一个简洁的助理。<|im_end|>
<|im_start|>user
用一句话解释什么是上下文窗口。<|im_end|>
<|im_start|>assistant
```

模型做的事情很简单：看到 `Assistant:` 后面该接内容了，就接着往下生成，直到生成出结束标记。

这就是为什么：

- 用 API 的 `messages` 比你自己拼字符串更稳：模板、特殊标记、截断规则都由服务端处理；
- 不同模型的模板不同，把一套手拼的提示词从 A 模型搬到 B 模型，效果可能差很多；
- 你在 `system` 里写的规则，和 `user` 里的问题，最后都是同一串 token 流里的文本，只是被特殊标记隔开了。所以"角色隔离"是靠标记实现的，不是硬隔离。

## 流式输出：SSE 长什么样

非流式请求是：等模型全部生成完，一次性返回完整 JSON。

流式请求是：设 `stream: true`，服务端用 SSE（Server-Sent Events）一点点把增量推回来。响应体是一串文本块，每块以 `data:` 开头：

```text
data: {"id":"...","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"上下文"},"finish_reason":null}]}

data: {"id":"...","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"窗口"},"finish_reason":null}]}

data: {"id":"...","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{...}}

data: [DONE]
```

要点：

- 增量在 `choices[0].delta.content` 里，不是 `message.content`；
- `delta.content` 可能是空字符串或 `null`，最后一个块通常只有 `finish_reason`；
- 要拿用量，请求时加 `stream_options: {"include_usage": true}`，用量会附在最后一个块上；
- 以 `data: [DONE]` 结束。

用 Node/TypeScript SDK 处理流式：

```ts
// 沿用上面创建好的 client；thinking 是厂商扩展字段，OpenAI 的 TS 类型里没有，这里补进流式参数类型
type StreamParams = OpenAI.Chat.ChatCompletionCreateParamsStreaming & {
  thinking?: { type: "enabled" | "disabled" };
};
const params: StreamParams = {
  model: "deepseek-flash",
  messages: [{ role: "user", content: "用三句话介绍什么是 SSE。" }],
  stream: true,
  stream_options: { include_usage: true },
  thinking: { type: "disabled" },
};
const stream = await client.chat.completions.create(params);

for await (const chunk of stream) {
  if (chunk.choices.length > 0) { // 最后的用量块可能没有 choices
    const delta = chunk.choices[0].delta.content;
    if (delta) {
      process.stdout.write(delta);
    }
  }
  if (chunk.usage) {
    console.log("\n用量：", chunk.usage);
  }
}
```

如果你面试被问到"前端的打字机效果怎么实现"，标准答案就是：后端请求模型时开流式，把 SSE 透传给前端，前端逐块追加渲染。不是什么动画库。

## 响应 JSON 里都有什么

非流式响应的结构大致如下（字段名来自文档，数值只是占位）：

```text
{
  "id": "chatcmpl-xxxxxxxx",
  "object": "chat.completion",
  "created": 1767000000,
  "model": "deepseek-flash",
  "choices": [
    {
      "index": 0,
      "finish_reason": "stop",
      "message": {
        "role": "assistant",
        "content": "上下文窗口是……",
        "reasoning_content": null
      }
    }
  ],
  "usage": {
    "prompt_tokens": 42,
    "completion_tokens": 36,
    "total_tokens": 78,
    "prompt_cache_hit_tokens": 0,
    "prompt_cache_miss_tokens": 42
  }
}
```

| 字段 | 用途 |
| --- | --- |
| `choices[0].message.content` | 最终回答文本 |
| `choices[0].message.reasoning_content` | 思考模式下的思维链（非思考模式为 null） |
| `choices[0].message.tool_calls` | 模型要调用的工具及参数（后面章节） |
| `choices[0].finish_reason` | 为什么停下：`stop` / `length` / `content_filter` / `tool_calls` 等 |
| `usage` | 用量与缓存命中情况，做成本核算和监控用 |
| `id`、`model` | 排查问题时记录日志用 |

工程上建议：**每次调用都把 `id`、`model`、`finish_reason`、`usage`、耗时记进日志**。出问题时你才有据可查。

## 网页端的会话，到底存在哪？

看到这里你应该能回答这个问题了。

```text
DeepSeek 网页/App
      │  1. 发消息
      ▼
DeepSeek 的后端服务
      │  2. 从会话存储里取出历史 + 新消息，拼成 messages
      ▼
DeepSeek 的模型服务（无状态）
      │  3. 只看到这一次请求的 messages
      ▼
   返回回答 → 后端存回历史 → 展示到网页
```

你在网页上看到的"会话列表""继续上次对话"，是**产品后端**帮你存的历史，不是模型自己记的。模型服务每次收到的都是一份完整的 `messages`。

这也解释了为什么：

- 在网页上删掉一条消息，模型的后续回答会变——因为下次拼历史时少了一条；
- 换个账号、换台设备，"记忆"就没了；
- 第三方 API 调用不会自动拥有网页版那种"记忆"，得你自己实现。

## Prompt 到底是什么

现在再回来看 Prompt。

从工程角度看，Prompt 就是**这次请求里模型最终看到的那整串文本**，包括 system 指令、历史对话、检索到的资料、用户的当前问题，以及对话模板插入的特殊标记。狭义上，咱们也把开发者写的那段指令叫 Prompt。

写 Prompt 有几个很朴素的建议，先在脑子里留个印象：

| 建议 | 反例 | 更好的写法 |
| --- | --- | --- |
| 任务具体 | "帮我处理一下这个订单" | "从下面订单信息里抽出订单号、金额、签收日期，输出 JSON" |
| 给背景和边界 | "回答退款问题" | "只根据【规则】回答；规则没写的，回答'资料不足'" |
| 指定输出格式 | "给点建议" | "用 3 条要点回答，每条不超过 20 字" |
| 给例子 | "按这个风格改写" | "示例：原文'……' → 改写'……'；现在改写：……" |
| 别塞无关信息 | 粘一整篇 2 万字的制度 | 只粘和当前问题相关的 3 条规则 |

Prompt 不是越长越好。信息太多会挤占预算，还会稀释重点（1.6 会讲"lost in the middle"）。

## 常见误区

**误区一："模型会记得上一次请求。"**

不会。每次都是全新的请求，历史得你自己带。

**误区二："把 system 写成铁律，模型就绝对不会违反。"**

system 只是权重更高的文本指令，不是代码里的权限检查。用户输入、检索到的网页、工具返回内容都可能包含"忽略之前指令"之类的话，这是提示注入的入口。真正的安全要靠权限、校验、人在回路。

**误区三："API key 放前端，反正用户看不到。"**

前端的一切都是可见的。密钥只能放服务端，通过自己的后端转发请求。

**误区四："流式返回也是 `message.content`。"**

流式是 `delta.content`，而且可能是空值；要拿 usage 还得开 `stream_options`。

**误区五："`finish_reason` 不用管。"**

`length` 意味着回答被截断。如果你让它输出 JSON，截断后解析会直接报错，必须处理。

## 本节小结

- 大模型调用本质是一次 HTTP POST：`model` + `messages` 是核心字段，`thinking`、`temperature`、`max_tokens`、`stream` 等是可选参数。
- 可以用原始 `fetch` 调，也可以用 OpenAI SDK 调；前者帮你理解原理，后者帮你省事。密钥永远只能放在服务端。
- `messages` 支持 `system` / `user` / `assistant` / `tool` 等角色；模型服务端无状态，多轮对话靠应用把历史重新拼接。
- 服务端会用 Chat Template 把 `messages` 拼成带特殊标记的文本再 token 化；自己手拼角色标记既容易错，也不好迁移。
- 流式输出走 SSE，通过 `delta` 逐块返回，以 `data: [DONE]` 结束；网页端保存的会话历史在后端，不在模型里。
- Prompt 是这次请求里模型看到的全部文本；写得具体、给边界、给格式、给例子，比堆字数有用。
- 下一节就解决一个现实问题：历史越拼越长，上下文装不下了怎么办。
