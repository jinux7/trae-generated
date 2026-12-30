# 1.6 大模型上下文管理：Context Window 与 Context Budget
> 第 1 章 · 大语言模型与 AI 应用基础

上一节咱们实现了一个能多轮对话的小程序：每来一条新消息，就把历史全部拼进 `messages`，再发给模型。

跑几轮没问题。但如果一个客服机器人上线跑一个月呢？

- 一个用户聊了 90 轮，每轮都全量重发，账单会变成什么样？
- 历史越拼越长，模型会不会开始"忘事"、答非所问？
- 系统提示、工具说明、检索资料、图片也在抢位置，到底该怎么分？

这一节就讲清楚两件事：**Context Window（上下文窗口）**是什么，以及**Context Budget（上下文预算）**该怎么管。最后咱们写一个能跑的 Token 预算管理器，把"估算成本、分配预算、裁剪历史"一次做出来。

## Context Window 到底是什么

先给定义：

> **上下文窗口**：模型在一次生成里，能够同时处理的 token 总量上限。它包括这次请求的输入 token，也包括模型这次要生成的输出 token。

注意两个关键词：

- **一次生成**：窗口只描述"这一次调用"。调用结束，内容就没了，下一次调用重新开始。
- **token 总量**：不是字数，不是消息条数，而是 tokenizer 处理之后的 token 数。

所以有一个很实用、但经常被忽略的公式：

```text
上下文窗口 ≥ 输入 token（system + 工具 + 历史 + 检索 + 问题） + 输出 token（含思考过程）
```

拿它算一笔账：假设某个模型的窗口是 8,000 token，你的输入已经占了 7,600，那留给模型输出的就只剩 400 token。模型写一段稍微长点的回答，就可能被硬生生截断，`finish_reason` 变成 `length`。

不同模型的窗口差别很大，而且这几年一直在涨。以 DeepSeek 当前文档为例：

| 项目 | 当前文档标称 |
| --- | --- |
| 上下文长度 | 1M token |
| 最大输出长度 | 384K token |
| 默认 `max_tokens`（非思考模式） | 8K |
| 默认 `max_tokens`（思考模式） | 64K（`reasoning_effort=max` 时为 128K） |

其他厂商的主流模型大多在 128K 到 1M 之间，具体以各家文档为准。窗口大了是好事，但**不代表你可以随便塞**——原因往下看。

## 为什么上下文既要钱、又要时间

### 成本：历史是全量重发的

还记不记得上一节那张图：每次请求都要把历史完整带上。意思是：

- 第 1 轮，输入里只有第 1 轮的问题；
- 第 2 轮，输入里有第 1 轮问答 + 第 2 轮问题；
- 第 90 轮，输入里有前 89 轮问答 + 第 90 轮问题。

如果每轮新增 350 token 的历史，固定输入（system + 工具 + 检索 + 当前问题）算 1,960 token，那么第 k 轮的输入大约是 `1960 + (k - 1) × 350`。假设窗口无限大、不做任何裁剪，90 轮累计输入是：

```text
90 × 1960 + 350 × (0 + 1 + … + 89)
= 176,400 + 1,401,750
= 1,578,150 token
```

差不多 158 万 token。按 deepseek-flash 缓存未命中、高峰时段输入 2 元/百万 token 粗算，光这一个会话就约 3.16 元。如果每天有 1,000 个这样的长会话，一天输入成本就是 3,000 多块——而这还只是输入。

所以上下文管理的第一个理由很直白：**不管理，账单会教你管理。**

先认识一下当前的单价（单位：元 / 百万 token，截至写作时官方价格页）：

| 模型 | 输入（缓存命中） | 输入（缓存未命中） | 输出 |
| --- | --- | --- | --- |
| deepseek-flash | 0.02（空闲）/ 0.04（高峰） | 1（空闲）/ 2（高峰） | 4（空闲）/ 8（高峰） |
| deepseek-v4-pro | 0.15（空闲）/ 0.3（高峰） | 4.5（空闲）/ 9（高峰） | 13.5（空闲）/ 27（高峰） |

高峰时段是北京时间周一至周五（不含法定节假日）的 9:00–12:00 和 14:00–18:00，其余时间算空闲。价格会调整，写代码时别把数字写死，读官方页面确认。

### 延迟：注意力的计算量随长度涨得更快

模型处理输入不是"读一遍"就完事。Transformer 的自注意力要计算 token 与 token 之间的关系，序列长度翻倍，注意力计算量大约变成 4 倍（复杂度是 O(n²)，1.9 会讲）。输入从 4K 涨到 64K，不只是多了 16 倍的数据，模型处理起来会明显更慢、更贵。长上下文还可能让首 token 延迟变高，用户体感就是"怎么半天不吭声"。

### 稳定性：越长越容易"走神"

这是最容易被忽略的一点。

2023 年有一篇挺有名的论文《Lost in the Middle: How Language Models Use Long Contexts》，研究了模型怎么使用长上下文。结论用大白话说：**信息放在开头或结尾，模型用得比较好；放在中间，模型容易忽略。** 整体上呈现一个"U 形"的效果——开头和结尾高，中间低。

这说明什么？模型窗口能装 1M token，不等于它能均匀地、可靠地利用这 1M token。你把一份 80 万字的手册全塞进去，然后问一个细节问题，模型未必能找到；反倒不如先用检索把最相关的 3 段找出来，放在显眼的位置。

所以工程上的态度是：**窗口是上限，不是目标。** 够用就好，越聚焦越好。

## 窗口里到底都塞了什么

一次请求的上下文，很少只有"用户的问题"。真实 Agent 里通常是这样的：

```text
┌──────────┬──────────┬──────────────┬──────────────────┬──────────┬──────────────┐
│ system   │ 工具定义  │ 检索到的资料  │ 历史对话（多轮）  │ 当前问题  │ 留给输出      │
│ 人设规则  │ schema   │ RAG 片段      │ user / assistant │          │ + 思考过程    │
└──────────┴──────────┴──────────────┴──────────────────┴──────────┴──────────────┘
      固定                  每次可能变化                   一定变化              必须预留
```

| 组成部分 | 谁产生 | 会不会变 | 优化手段 |
| --- | --- | --- | --- |
| system 提示 | 开发者 | 基本不变 | 精简、固定放最前面（利于命中缓存） |
| 工具定义（tools schema） | 开发者 | 基本不变 | 按需挂载工具，别把所有工具都塞进去 |
| 检索资料 | 检索模块 | 每次变 | 控制 top-k 和单段长度、重排序、去重 |
| 历史对话 | 会话存储 | 越聊越长 | 裁剪、摘要、关键信息结构化 |
| 当前问题 | 用户 | 每轮变 | 必要时先改写、拆解 |
| 输出 + 思考 | 模型 | 每轮变 | 预留足够的 `max_tokens`，思考模式要留更多 |

很多同学的预算只算了历史，忘了工具定义和系统提示也是每次都发的。一个挂了几十个工具的 Agent，光工具 schema 就可能吃掉好几千 token。

## 三种基本策略：裁剪、摘要、检索

历史太长怎么办？工程上基本就这三板斧，很多时候是混着用。

### 1. 裁剪（Truncation）

最简单粗暴：丢掉最旧的消息，保留 system 和最近的 N 轮。

- **优点**：实现简单、没有额外调用成本、延迟低、行为可预测。
- **缺点**：会丢信息。用户第 3 轮说的订单号、第 5 轮改的需求，可能直接被裁掉。
- **注意点**：
  - 按"轮"裁，别按单条消息裁，避免出现开头是 `assistant` 的孤儿消息；
  - 千万不要把 `assistant` 的 `tool_calls` 和对应的 `tool` 结果拆开，否则请求可能直接报错；
  - system 永远保留；当前问题永远保留；
  - 可以做一个"关键信息槽位"（订单号、金额、用户诉求），把早先轮次里的关键事实抽成结构化字段永远保留，这比单纯丢消息靠谱得多。

### 2. 摘要（Summarization）

把旧对话交给模型，压缩成一段 200～400 字的摘要，替换掉原始历史。

- **优点**：能保留较长时间跨度的信息，比硬删更温和。
- **缺点**：有损，容易丢数字、日期、编号；摘要本身也要花钱；多一次模型调用，延迟增加；摘要摘要再摘要，误差会累积。
- **适用场景**：闲聊型长对话、客服工单进展总结、长任务的状态记录。

### 3. 检索（Retrieval / RAG）

历史或知识库不全放进上下文，存起来，等需要的时候再找相关的片段放进去。

- **优点**：上下文最省、可扩展性最好，知识可以无限大。
- **缺点**：召回不一定准，检索不到就等于没有；需要切块、索引、向量化、重排等一整套工程；有延迟。
- **适用场景**：企业知识库、产品文档问答、海量历史工单。

三种方案对比：

| 策略 | 额外成本 | 信息损失 | 实现难度 | 适合场景 |
| --- | --- | --- | --- | --- |
| 裁剪 | 无 | 高（看裁多少） | 低 | 短期会话、闲聊、上下文要求不强的任务 |
| 摘要 | 每次摘要一次调用 | 中 | 中 | 长对话、长任务进展、工单跟进 |
| 检索 | 索引 + 检索 + 重排 | 低（如果召回准） | 高 | 知识问答、海量文档、历史归档 |

真实系统里常见组合是：**system 固定 + 最近 N 轮原文 + 更早历史的滚动摘要 + 按需检索的资料**。四层各管一段，既保留了细节，又控制了长度。

## 动手：写一个 Token 预算管理器

光说不练不行。咱们写一个纯 TypeScript 的小工具，不调用模型，负责：

1. 估算各部分的 token；
2. 算历史还剩多少预算；
3. 从最新消息往前保留，装不下就停；
4. 估算单次成本。

```ts
// 1.6 Token 预算管理器：不联网，纯本地估算

function isCjk(ch: string): boolean {
  return ch >= "\u4e00" && ch <= "\u9fff";
}

function estimateTokens(text: string): number {
  // 按中文 0.6、其他 0.3 token/字符粗估（正式项目请用官方 tokenizer 或 usage）
  let cjk = 0;
  for (const ch of text) {
    if (isCjk(ch)) cjk++;
  }
  const other = text.length - cjk;
  return Math.max(1, Math.trunc(cjk * 0.6 + other * 0.3 + 0.999));
}

type ChatMessage = { role: string; content: string };
type Plan = {
  fixed: { system: number; tools: number; retrieval: number; question: number };
  available: number;
  history_tokens: number;
  kept: number;
  dropped: number;
  input_tokens: number;
  cost: number;
};

class ContextBudget {
  window: number;        // 上下文窗口
  reserveOutput: number; // 给输出（含思考）预留的 token
  priceIn: number;       // 输入单价：元 / 百万 token
  priceOut: number;      // 输出单价：元 / 百万 token

  constructor(window = 4096, reserveOutput = 1024, priceIn = 2.0, priceOut = 8.0) {
    this.window = window;
    this.reserveOutput = reserveOutput;
    this.priceIn = priceIn;
    this.priceOut = priceOut;
  }

  plan(system: string, history: ChatMessage[], question: string, retrieval = "", toolsSchema = ""): Plan {
    const fixed = {
      system: estimateTokens(system),
      tools: estimateTokens(toolsSchema),
      retrieval: estimateTokens(retrieval),
      question: estimateTokens(question),
    };
    const fixedTotal = fixed.system + fixed.tools + fixed.retrieval + fixed.question;
    // 历史能用的预算 = 窗口 - 输出预留 - 固定部分
    const available = this.window - this.reserveOutput - fixedTotal;
    const kept: ChatMessage[] = [];
    let used = 0;
    for (let i = history.length - 1; i >= 0; i--) { // 从最新的一条往前加
      const msg = history[i];
      const cost = estimateTokens(msg.content) + 4; // +4 粗略模拟每条消息的模板开销
      if (used + cost > available) break;           // 装不下就停，更旧的都丢掉
      kept.push(msg);
      used += cost;
    }
    kept.reverse();
    const dropped = history.length - kept.length;
    const inputTokens = fixedTotal + used;
    const cost = (inputTokens / 1e6) * this.priceIn + (this.reserveOutput / 1e6) * this.priceOut;
    return {
      fixed,
      available,
      history_tokens: used,
      kept: kept.length,
      dropped,
      input_tokens: inputTokens,
      cost: Number(cost.toFixed(4)),
    };
  }
}

const system = "你是客服助手，只根据资料回答，资料不足时回答“资料不足，无法回答”。";
const toolsSchema = "get_order(order_id): 查询订单状态，返回 JSON。";
const retrieval = "退款规则：普通商品签收 7 天内可申请无理由退款；生鲜不支持无理由退款；金额超过 2000 元需人工审核。".repeat(3);
const question = "订单 A1024 签收 3 天，能退吗？";
const history: ChatMessage[] = [];
for (let i = 0; i < 90; i++) { // 模拟 90 轮历史
  history.push({ role: "user", content: `第 ${i + 1} 轮：我想问一下订单 A${i} 的物流到哪了，顺便问一下发票什么时候开。` });
  history.push({
    role: "assistant",
    content: "您好，已帮您查询到订单当前状态：包裹已到达您所在城市的转运中心，预计明天下午送达。发票将在签收后 3 个工作日内开具，请留意短信通知。",
  });
}

const plan = new ContextBudget(4096, 1024).plan(system, history, question, retrieval, toolsSchema);
console.log("固定占用：", plan.fixed);
console.log("历史可用 token：", plan.available, "实际历史占用：", plan.history_tokens);
console.log("保留消息数：", plan.kept, "丢弃消息数：", plan.dropped);
console.log("输入 token：", plan.input_tokens, "输出预留：1024", "总占用：", plan.input_tokens + 1024, "/ 4096");
console.log("单次成本（元）：", plan.cost);
```

运行结果：

```text
固定占用： { system: 19, tools: 14, retrieval: 84, question: 9 }
历史可用 token： 2946 实际历史占用： 2946
保留消息数： 89 丢弃消息数： 91
输入 token： 3072 输出预留：1024 总占用： 4096 / 4096
单次成本（元）： 0.0143
```

怎么读这个结果：

- 窗口假设 4,096（一些老模型、小模型或自部署场景常见这个量级）；
- 固定部分（system + 工具 + 检索 + 问题）占了 126 token，输出必须预留 1,024，所以历史只剩 2,946 token；
- 90 轮共 180 条消息，最终只保留了最近的 89 条，丢掉了 91 条；
- 单次成本约 0.014 元。注意这只是一次调用的成本，90 轮的总成本要按每轮重复累加。

**这个 demo 有两个明显要改的地方，你在真实项目里一定得注意：**

1. **按消息裁剪会破坏对话结构。** 上面保留了 89 条消息，也就是开头可能是一条 `assistant` 消息，或者把一问一答拆开了。生产代码应该按"轮"（user + assistant 成对）裁剪，并且把 `tool_calls` 和对应的 `tool` 消息当作一个不可分割的组。
2. **估算误差。** 经验公式只能做规划，`estimateTokens` 和真实 `usage` 会有偏差（尤其英文、代码、数字多的时候）。限长、计费要以 `usage` 为准，预算时留 10%~20% 余量。

## 实际怎么配：几个参考方案

| 场景 | 窗口假设 | 输出预留 | 历史策略 | 备注 |
| --- | --- | --- | --- | --- |
| 电商客服问答 | 32K | 1K | 最近 6~10 轮原文 + 更早摘要 + 订单槽位 | 订单号、金额这类关键事实要单独存字段，不能只靠历史 |
| 长文档分析 | 128K 或更大 | 2K~4K | 文档放前面，问题放最后，不拼历史 | 文档太长先切块检索，别硬塞 |
| 多规则审核 | 32K | 2K~4K（思考模式要多留） | 规则固定 + 最近若干轮 + 本次订单信息 | 思考 token 也算输出，预留太少会截断 |
| 代码助手 Agent | 64K~128K | 4K | 最近若干步工具调用 + 文件摘要 + 检索代码片段 | 工具返回内容要截断，别把整份日志塞进去 |

最后强调一遍前面提过的事实：**上下文缓存是按前缀匹配的**。system、工具定义这些固定不变的内容放最前面，多轮之间保持前缀一致，命中缓存能省不少输入费用（deepseek-flash 命中后输入单价能降到 0.02~0.04 元/百万）。如果你每次都在 system 前面拼一个时间戳，缓存就废了——这种小细节，线上很值钱。

## 常见误区

**误区一："窗口有 1M，我就不用管上下文了。"**

能装下和能用好是两回事。成本、延迟、信息在中间被忽略，都是真实存在的。窗口越大，越需要检索和排序。

**误区二："只数用户说的话就够了。"**

system、工具定义、检索资料、历史、图片、思考 token 都要算。实操中经常是工具定义和检索资料占了大头。

**误区三："摘要之后信息不会丢。"**

摘要是有损压缩。数字、日期、订单号、否定词最容易丢。关键字段应该结构化存储，不依赖摘要。

**误区四："裁剪就是从头删，删到不超就行。"**

还要保证消息结构合法：别让开头出现孤立的 `assistant` 或 `tool`；别拆散 `tool_calls` 和 `tool` 结果；最新的用户问题不能被裁掉；system 不能被裁掉。

**误区五："输出不用预留，模型自己会控制。"**

不预留，`max_tokens` 一超过就 `length` 截断；思考模式下思维链更长，还要多留。留多少，取决于任务需要的回答长度和思考预算。

## 本节小结

- 上下文窗口是一次生成能处理的 token 总量上限，包含输入和输出；公式是"输入 + 输出 ≤ 窗口"。
- 多轮对话每轮都全量重发历史，成本和延迟会随轮数快速上升；长上下文还会出现"中间信息被忽略"的现象，窗口是上限不是目标。
- 上下文里除了历史，还有 system、工具定义、检索资料、当前问题和输出预留，预算要一起算。
- 三种基本策略：裁剪（简单但丢信息）、摘要（省 token 但有损）、检索（可扩展但要工程）；真实系统常常混合使用。
- 裁剪要按轮、保护 system 和当前问题、别拆散工具调用与结果；关键事实用结构化槽位保存，不要只靠历史。
- 固定内容放前面、保持前缀稳定，能吃到上下文缓存的折扣；限长和计费以 `usage` 为准。
