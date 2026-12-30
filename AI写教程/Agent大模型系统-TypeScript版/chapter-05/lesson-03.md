# 5.3 LangChain 核心组件：模型、消息、工具与 Runnable
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

咱们先写一行最简单的代码。不装架子，不搞封装，就是让模型说句话：

```ts
import { initChatModel } from "langchain/chat_models/universal";

const llm = await initChatModel("deepseek-chat", {
  modelProvider: "openai",
  apiKey: "sk-你的key",
  configuration: { baseURL: "https://api.deepseek.com" },
});
const reply = await llm.invoke("用一句话说明什么是售后工单");
console.log(reply.text);
```

跑起来以后你会看到一段普通文本。然后你可能会想：就这？这不就是调了个 API、加了一层包吗？

别急。这一节的价值恰恰藏在“这层包”里。你把 `await llm.invoke(...)` 换成 `await llm.stream(...)`、`await llm.batch([...])`，它全都能用；你在它前面加个提示词模板，用 `.pipe()` 串起来，它还是一个能 `.invoke()` 的东西；你把工具 `bindTools` 上去，它返回的消息里就多了 `tool_calls`。

**为什么这一套东西都能用同一种方式调用？** 这就是咱们这一节要弄明白的核心问题。答案叫 Runnable。而 Runnable 能成立，靠的是三个基本零件：统一的模型接口、统一的消息格式、统一的工具协议。

咱们一个一个拆。

PS：以下代码与接口基于 langchain 1.x（写作时版本 1.6.x），模型统一走 DeepSeek 的 OpenAI 兼容接口。

## 一、模型：为什么要 `initChatModel` 这一层

直接调 `new OpenAI()` 不行吗？行。但你会发现，一旦你想换模型供应商，或者想临时换一个支持结构化输出的模型，代码里到处都是 `client.chat.completions.create(...)` 这种调用，改一次要动十处。

LangChain 的做法是抽一个 `BaseChatModel` 基类，规定所有聊天模型都长一个样：

| 你要做的事 | 统一方法 | 返回什么 |
| --- | --- | --- |
| 问一次 | `await model.invoke(messages)` | `Promise<AIMessage>` |
| 流式输出 | `await model.stream(messages)` | `Promise`，resolve 出一个逐块吐出 `AIMessageChunk` 的异步流 |
| 批量问 | `await model.batch([messages1, messages2])` | `Promise<AIMessage[]>` |
| 异步版 | Node 里这几个方法本身就是异步的（都返回 Promise），统一 `await` 即可 | 同上 |
| 绑定工具 | `model.bindTools([...])` | 一个新的、带工具声明的模型 |
| 绑定参数 | `model.bind({ temperature: 0 })` | 一个新的、带固定参数的模型 |

注意最后两行。`bindTools` 和 `bind` 返回的**不是**“调用的结果”，而是“配置好的一次性模型对象”。这是函数式编程里很常见的思路：先把参数绑好，拿到一个“随时可以调用的东西”，最后再 `.invoke()` 触发。

用 `initChatModel` 的好处是它能把不同供应商的差异统一掉。比如同样是 DeepSeek，你可以换一种更显式的写法，直接实例化 `ChatOpenAI`：

```ts
import { ChatOpenAI } from "@langchain/openai";

const model = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: "sk-你的key",
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0,
  timeout: 30_000, // 毫秒，相当于 30 秒
});
```

这两种写法等价，`initChatModel` 更“通用”，`ChatOpenAI` 更“显式”。咱们后面统一用 `ChatOpenAI`，因为参数看得清楚，出问题好查。

有个细节要提醒：`temperature` 这种参数，在需要结构化判断、要稳定输出的时候，建议直接设成 0。你不希望同一个订单问两遍，一遍说要人工审核、一遍说不用吧。

## 二、消息：AI 应用里的“通用语言”

模型接口统一了，那传给模型的东西也得统一。LangChain 把对话内容统一成 `BaseMessage` 的几个子类：

| 类 | 谁说的 | 常见用途 |
| --- | --- | --- |
| `SystemMessage` | 系统 | 角色设定、规则、输出格式要求 |
| `HumanMessage` | 用户 | 用户输入，或者“外部喂进来的问题” |
| `AIMessage` | 模型 | 模型的文本回复、`tool_calls`、思考内容 |
| `ToolMessage` | 工具 | 工具执行结果，必须带 `tool_call_id` 对应哪次调用 |

这些类统一从 `@langchain/core/messages` 导入。它们就是几个普通的类（`BaseMessage` 的子类），构造时既可以只传字符串，也可以传一个带字段的对象；但背后有三个设计点特别重要，直接决定了你后面写 Agent 顺不顺。

**第一，消息不只是字符串，而是内容块（content blocks）。**

`message.content` 可以是字符串，也可以是一组内容块，用来表示图片、文本、工具调用、推理内容等：

```ts
import { HumanMessage } from "@langchain/core/messages";

const msg = new HumanMessage({
  content: [
    { type: "text", text: "看看这张照片，外壳是不是破了" },
    { type: "image_url", image_url: { url: "https://example.com/a.jpg" } },
  ],
});

// 用标准化视图读内容块，不同供应商的格式差异会被抹平
for (const block of msg.contentBlocks) {
  console.log(block.type);
}
```

`contentBlocks` 是 1.x 里推荐的内容读取方式。它会把 OpenAI 的 `image_url`、Anthropic 的 `image`、模型返回的 `reasoning` 之类统一成一套类型（`text`、`image`、`tool_call`、`reasoning` 等）。你以后写中间件要处理消息，优先操作 `contentBlocks`，而不是硬啃原始对象。

**第二，`AIMessage.tool_calls` 是模型“想调工具”的唯一信号。**

模型返回的 `AIMessage` 如果带 `tool_calls`，长这样：

```ts
// 模型返回的 AIMessage 如果带 tool_calls，它的形状就是：
const aiMsg = new AIMessage({
  content: "",
  tool_calls: [{ name: "query_order", args: { order_id: "A1024" }, id: "call_abc123" }],
});
console.log(aiMsg.tool_calls);
// [{ name: 'query_order', args: { order_id: 'A1024' }, id: 'call_abc123' }]
```

注意几个点：`args` 是模型给的参数，在 JS 版里是一个普通对象（`Record<string, unknown>`，实际用起来按 `{ order_id: string }` 处理）；`id` 是这次调用的唯一编号；`content` 很可能是空字符串（模型光顾着要工具，没说话）。咱们 5.4 要写的执行循环，判断“要不要继续循环”就是看 `tool_calls` 是否为空。

**第三，`ToolMessage` 必须带上 `tool_call_id`。**

```ts
import { ToolMessage } from "@langchain/core/messages";

const tm = new ToolMessage({
  content: '{"order_id": "A1024", "amount": 399}',
  tool_call_id: "call_abc123",
  name: "query_order",
});
```

为什么非要这个 id？因为模型可能一次并行发起三个工具调用。你回给它的三条结果，靠顺序猜是不可靠的，必须靠 `tool_call_id` 一一对应。少传这个字段，或者在多工具调用时对错了 id，模型会认为“结果不全”，要么重复调用，要么瞎答。

PS：`ToolMessage` 还有 `status` 字段，成功默认 `"success"`，工具出错时是 `"error"`。这个字段在 5.12 讲 ToolNode 出错处理时会再见面。

## 三、工具：给模型一张“菜单”

模型自己不会查数据库。它只能从你给的“菜单”里点菜：菜单上写着菜名（name）、说明（description）、配料选项（参数 schema）。模型点完，真正下厨的是你。

用 `tool()` 定义一个工具，最短可以这么写：

```ts
import { tool } from "@langchain/core/tools";
import { z } from "zod";

const queryOrder = tool(
  ({ order_id }) => `订单 ${order_id}：金额 399 元，已签收 3 天，状态=已完成`,
  {
    name: "query_order",
    description: "根据订单号查询订单详情。order_id 是订单编号，例如 A1024。",
    schema: z.object({
      order_id: z.string().describe("订单编号，例如 A1024"),
    }),
  },
);
```

这里有三件事就定下来了：

1. **工具名由 `name` 决定**：模型看到的就是 `query_order`。JS 版没有装饰器那种“函数名自动变工具名”的语法糖，`name` 必须显式写，并且要和后面 `createAgent` 里用的名字一致；
2. **`description` 就是工具描述**：模型是靠这段描述决定“什么时候该用你”的，所以写清楚“什么时候用、参数是什么”比写实现还重要，原来写在函数 docstring 里的那些说明，现在写进 `description` 或参数上的 `.describe()`；
3. **Zod schema 变参数 schema**：`z.object({ order_id: z.string() })` 会变成 JSON Schema 里的 `{"order_id": {"type": "string"}}`，默认必填；`.describe("...")` 会成为字段说明。

你可以检查一下：

```ts
console.log(queryOrder.name);          // query_order
console.log(queryOrder.description);   // 一段说明
console.log(z.toJSONSchema(queryOrder.schema)); // 参数的 JSON Schema（zod 4 自带 z.toJSONSchema）
```

如果参数多、有枚举、有默认值、要写字段描述，推荐用 Zod schema 把参数定义完整（`zod` 是独立依赖，`npm install zod`；LangChain 1.x 自己也依赖 zod 4）：

```ts
import { tool } from "@langchain/core/tools";
import { z } from "zod";

const createRefund = tool(
  async ({ order_id, amount, reason }) => {
    // 真实业务里会在这里校验权限、写退款单；这里只演示参数 schema 与返回值
    return { ok: true, order_id, refunded: amount, reason };
  },
  {
    name: "create_refund",
    description: "为指定订单发起退款。金额大于 0 才会被执行。",
    schema: z.object({
      order_id: z.string().describe("要退款的订单编号"),
      amount: z.number().int().positive().describe("退款金额（元），必须大于 0"),
      reason: z.enum(["质量问题", "七天无理由", "其他"]).describe("退款原因"),
    }),
  },
);
```

注意这里我顺手用了一个很实用的技巧：**把一个真实的约束写进 schema**（`.positive()`、`z.enum([...])`）。模型经常给出不合法的参数，schema 越严格，它第一次就传对的概率越高。反过来，如果你的工具参数全写成 `z.string()`，模型就可能把 `"399元"` 当成金额传进来，最后还得你在函数里兜底。

工具拿到手，怎么执行？用 `.invoke()`：

```ts
const result = await queryOrder.invoke({ order_id: "A1024" });
console.log(result, typeof result);
```

再注意一个坑：如果工具返回的是普通对象或数组，LangChain 在把它变成 `ToolMessage` 之前，会用 `JSON.stringify` 把它转成字符串（默认就不转义中文，中文不会变乱码）。所以你在工具里直接 `return { amount: 399 }` 是没问题的，但别返回 `BigInt`、函数、循环引用对象这类 `JSON.stringify` 处理不了的东西，模型看不懂。

## 四、提示词模板：别再做字符串拼接

手写提示词最难看的地方就是拼接：

```ts
const prompt = `你是客服助手。用户叫${name}，他的问题是：${question}`;
```

字符串拼接的毛病是：容易漏空格、没法复用、做少样本示例时一堆转义。

LangChain 的 `ChatPromptTemplate` 把提示词变成“带变量占位符的消息列表”：

```ts
import { ChatPromptTemplate } from "@langchain/core/prompts";

const prompt = ChatPromptTemplate.fromMessages([
  ["system", "你是售后客服助手。今天是 {today}。回答要简洁、给出依据。"],
  ["human", "用户诉求：{question}"],
]);

const messages = await prompt.invoke({ today: "2026-12-29", question: "咖啡机坏了要退款" });
console.log(messages.toMessages());
```

多个轮次的对话历史，用 `MessagesPlaceholder` 插进去：

```ts
import { ChatPromptTemplate, MessagesPlaceholder } from "@langchain/core/prompts";

const prompt = ChatPromptTemplate.fromMessages([
  ["system", "你是售后客服助手。"],
  new MessagesPlaceholder("history"),
  ["human", "{question}"],
]);
```

模板本身也是 Runnable：能 `.invoke()`，能 `.batch()`，也能用 `.pipe()` 连到模型后面。这就是下一节要讲的。

## 五、Runnable 与 LCEL：为什么 `.invoke()` 能一路穿透

现在回答开头那个问题。

LangChain 里几乎所有的东西——模型、提示词模板、输出解析器、工具、甚至一段普通函数——都实现了同一个协议，叫 **Runnable**。这个协议只规定了几件事：

- `invoke(input)`：给一个输入，返回一个 `Promise`，resolve 出输出；
- `batch(inputs)`：给一批输入，返回一批输出（默认并发执行）；
- `stream(input)`：给一个输入，返回一个异步可迭代流，逐块吐出结果；
- 上面三个方法在 JS 里本身就是异步的（没有额外一套 `ainvoke` / `astream` 命名），统一用 `await` / `for await` 消费；
- 以及 `withRetry`、`withFallbacks` 之类的配置能力。

只要对象实现了这几件事，就可以被 `.pipe()` 连起来。JS 没有运算符重载，LCEL 的管道在 JS 里统一写成 `.pipe()` 方法：`a.pipe(b)` 的意思是“把 a 的输出交给 b 当输入”，连出来的东西叫 `RunnableSequence`，它自己也是一个 Runnable。于是 `a.pipe(b).pipe(c).pipe(d)` 可以一路连下去，你在末尾 `await ...invoke()`，数据就从最左边滚到最右边。

```ts
import { RunnableLambda } from "@langchain/core/runnables";

const addTax = RunnableLambda.from((price: number) => ({
  price,
  total: Math.round(price * 1.13 * 100) / 100,
}));
const formatText = RunnableLambda.from(
  (d: { price: number; total: number }) => `含税总价：${d.total} 元`,
);

const chain = addTax.pipe(formatText);
console.log(await chain.invoke(399));
// 含税总价：450.87 元
```

这就是 **LCEL（LangChain Expression Language）**，名字很唬人，本质就是“用 `.pipe()` 组管道”。

它真正的好处不是语法好看，而是**资源调度会贯穿整条管道**：

- 你调用 `chain.stream(x)`，只要某个环节支持流式，它就会把块逐个往后传，不用等全部生成完；
- 你调用 `chain.batch([...])`，并发控制、重试策略会应用到整条链路上；
- 你调用 `chain.invoke(x)`，每个环节返回的都是 Promise，整条链自然是异步跑的。

但如果只有一个组件，Runnable 的接口就显得有点“多余”。别急，等你后面用了 `createAgent`，会发现模型节点、工具节点、中间件钩子，全都是“接收输入、返回输出”的 Runnable 风格，你早就习惯这个思路了。

一个小提醒：`.pipe()` 连起来的东西，**只在 `.invoke()`（或 `.stream()`）的时候才真正执行**。写十行链条代码，不调 `.invoke()`，是不会发任何请求的。这点跟 `bindTools` 一样，属于“只是在搭建，还没开火”。

## 六、输出解析与结构化输出

模型输出的是文本。如果你想要一个类型明确的对象，最省事的办法不是正则，而是让模型直接按 schema 输出。

LangChain 有两条路。

**第一条，解析文本**：用 `StrOutputParser` 取纯文本，或者用 `StructuredOutputParser`（配 Zod schema）让模型按指定格式吐 JSON。前者适合聊天展示，后者现在是“老办法”，需要你在提示词里塞格式说明，模型偶尔不听话。

**第二条，结构化输出**：用 `model.withStructuredOutput(schema)`：

```ts
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";

const TriageSchema = z.object({
  order_id: z.string(),
  need_human_review: z.boolean(),
  reason: z.string(),
});

const model = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: "sk-你的key",
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0,
});
const structured = model.withStructuredOutput(TriageSchema);

const result = await structured.invoke("订单 A1024，退款金额 2600 元，超过 2000 元阈值。请判断是否需要人工审核。");
console.log(typeof result);            // object
console.log(result.need_human_review); // boolean，类型由 Zod schema 自动推导出来
```

`withStructuredOutput` 背后通常是“函数调用”模式：它把一个符合 Schema 的工具塞给模型，强制模型按参数格式输出，然后把参数解析成普通 JS 对象（类型由 Zod schema 推导）。对 DeepSeek 这种支持函数调用的模型来说，这条链路是通的。

它还有一个更“严格”的用途，是咱们后面讲 `responseFormat` 会讲的：在 Agent 里，你既可以让模型调用业务工具，又可以让它最后给你一个结构化的结论，这俩是可以并存的。

## 七、把零件拼起来：售后订单分诊小例子

现在咱们用这一节的所有零件，写个能跑的小例子：用户用一句话描述售后诉求，流程是“模型先查订单 → 拿到订单数据 → 模型给出结构化分诊结论”。

先准备假数据 `data.ts`：

```ts
export interface Order {
  amount: number;
  days_since_delivery: number;
  category: string;
  status: string;
}

// 假数据：订单号 -> 订单详情
export const ORDERS: Record<string, Order> = {
  A1024: { amount: 399, days_since_delivery: 3, category: "小家电", status: "已完成" },
  B2048: { amount: 2600, days_since_delivery: 12, category: "数码", status: "已完成" },
};
```

然后是主脚本：

```ts
import { tool } from "@langchain/core/tools";
import { SystemMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";
import { ORDERS } from "./data";

// 本地工具：查订单
const queryOrder = tool(
  ({ order_id }) => {
    const order = ORDERS[order_id];
    if (!order) {
      return { error: `订单 ${order_id} 不存在` };
    }
    return { order_id, ...order };
  },
  {
    name: "query_order",
    description: "根据订单号查询订单详情。用户提到订单号时使用。",
    schema: z.object({
      order_id: z.string().describe("订单编号，例如 A1024"),
    }),
  },
);

const model = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: "sk-你的key",
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0,
});

// 1) 绑定工具，让模型知道有“查订单”这件事
const modelWithTools = model.bindTools([queryOrder]);

// 2) 第一轮：模型决定要不要调工具
const messages: BaseMessage[] = [
  new SystemMessage("你是售后分诊助手。涉及订单的问题必须先查订单，再下结论。"),
  new HumanMessage("订单 B2048 我不想要了，帮我看看能不能退。"),
];
const aiMsg = await modelWithTools.invoke(messages);
messages.push(aiMsg);
console.log("第一轮 tool_calls:", aiMsg.tool_calls);

// 3) 真有工具调用，就执行它，并把结果塞回去（这就是手写循环的最小一步）
for (const call of aiMsg.tool_calls ?? []) {
  if (call.name === "query_order") {
    const result = await queryOrder.invoke(call.args as { order_id: string });
    messages.push(
      new ToolMessage({
        content: JSON.stringify(result),
        tool_call_id: call.id ?? "",
        name: call.name,
      }),
    );
  }
}

// 4) 第二轮：把工具结果交给模型，让它按结构输出结论
const Triage = z.object({
  order_id: z.string().describe("订单号"),
  decision: z.enum(["可退", "需人工审核", "不可退"]).describe("分诊结论"),
  reason: z.string().describe("一句话依据"),
});

const structured = model.withStructuredOutput(Triage);
const decision = await structured.invoke(messages);
console.log(decision);
```

跑通以后你大概会看到：

```text
第一轮 tool_calls: [
  {
    name: 'query_order',
    args: { order_id: 'B2048' },
    id: 'call_0_xxx'
  }
]
{
  order_id: 'B2048',
  decision: '需人工审核',
  reason: '订单 B2048 金额 2600 元，签收已 12 天，超过七天无理由期限，需人工审核处理'
}
```

具体文字会因模型版本不同而略有差异，但结构应该是对的：`decision` 一定是那三个值之一，`order_id` 是 `B2048`。

回头看这个例子，你会发现它其实已经包含了 Agent 的全部要素：模型、工具、消息回填、循环（这里只有一轮）、结构化输出。唯一缺的是“循环自动判断”——现在第一轮和第二轮是我们手写死的。

下一节，咱们把这段手写逻辑交给 `createAgent`，看看它给我们省掉的到底是什么，以及它在背后还补了哪些我们没写的东西。

## 本节小结

- ChatModel 提供统一接口：`invoke` / `stream` / `batch`（JS 版全都返回 Promise），`bindTools` 和 `bind` 返回“绑好配置的新模型对象”，不触发调用。
- 消息分 `SystemMessage`、`HumanMessage`、`AIMessage`、`ToolMessage`，统一从 `@langchain/core/messages` 导入；`AIMessage.tool_calls` 是模型要调工具的信号，`ToolMessage.tool_call_id` 必须与调用 id 一一对应；读取多模态/推理内容优先用 `contentBlocks`。
- 工具用 `tool(fn, { name, description, schema })` 定义：名字和描述显式给出，参数 schema 用 Zod 写；复杂参数把枚举、范围等约束写进去（`.positive()`、`z.enum([...])`）能显著减少模型的无效调用。
- `ChatPromptTemplate` 用占位符和 `MessagesPlaceholder` 代替字符串拼接；模板本身就是 Runnable。
- Runnable 是 `.invoke()` 能一路穿透的原因：模型、模板、解析器、普通函数都实现了同一套接口，`.pipe()` 把它们组成 `RunnableSequence`，`invoke`/`stream`/`batch` 的能力会贯穿整条链路。
- 结构化输出用 `withStructuredOutput(schema)`；本节示例用“模型 + 工具 + 结构化输出”完成了售后订单分诊的第一步，下一步就是把它交给 `createAgent` 自动跑循环。
