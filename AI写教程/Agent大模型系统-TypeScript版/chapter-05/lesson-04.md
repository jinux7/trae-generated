# 5.4 LangChain createAgent 原理：执行循环与流式输出
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

上一节结尾，咱们留了个尾巴：手写的“查订单 → 再让模型给结论”是写死两轮的，如果模型第一轮不想调工具、或者第一轮想连续查三次，手写代码就得改。

正常的做法是写一个循环：只要模型还在要工具，就一直转下去。

那问题来了——这个循环，LangChain 已经帮我们写好了，它叫 `createAgent`。但“直接用”和“知道它在干嘛”是两码事。这一节咱们做三件事：先把它跑起来，再把它和咱们手写的循环逐行对上号，最后学会用流式输出把中间过程“看见”。

PS：以下基于 langchain 1.x（写作时版本 1.6.x）。`createAgent` 直接从 `"langchain"` 导入；老版本里的 `@langchain/langgraph/prebuilt` 下的 `createReactAgent` 已经标记弃用（类型注释里写着已迁到 `langchain` 包），官方建议迁到 `createAgent`。

## 先把售后助手搭起来

沿用上一节的假数据，咱们把数据、工具和模型分到三个文件里：`data.ts`、`tools.ts`、`agent-demo.ts`，后面十几节都用它们。

`data.ts`：

```ts
export interface Order {
  amount: number;
  days_since_delivery: number;
  category: string;
  status: string;
}

// 假数据：订单号 -> 订单详情（内存“假数据库”，不用真连 MySQL）
export const ORDERS: Record<string, Order> = {
  A1024: { amount: 399, days_since_delivery: 3, category: "小家电", status: "已完成" },
  B2048: { amount: 2600, days_since_delivery: 12, category: "数码", status: "已完成" },
  C4096: { amount: 89, days_since_delivery: 1, category: "生鲜", status: "运输中" },
};

// 订单号 -> 租户 ID：5.5 做越权校验时要用它
export const ORDER_TENANT: Record<string, string> = {
  A1024: "tenant_a",
  B2048: "tenant_b",
  C4096: "tenant_a",
};
```

`tools.ts`：

```ts
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { ORDERS } from "./data";

export const queryOrder = tool(
  ({ order_id }) => {
    const order = ORDERS[order_id];
    if (!order) {
      return JSON.stringify({ error: `订单 ${order_id} 不存在` });
    }
    return JSON.stringify({ order_id, ...order });
  },
  {
    name: "query_order",
    description: "根据订单号查询订单详情。用户提到订单号或追问订单情况时使用。",
    schema: z.object({
      order_id: z.string().describe("订单编号，例如 A1024"),
    }),
  },
);

export const searchPolicy = tool(
  ({ keyword }) => {
    const policies: Record<string, string> = {
      "七天": "普通商品签收 7 天内支持无理由退款。",
      "生鲜": "生鲜类商品不支持无理由退款，质量问题需人工核实。",
      "审核": "退款金额超过 2000 元需要人工审核。",
    };
    const hits = Object.entries(policies)
      .filter(([k]) => keyword.includes(k))
      .map(([, v]) => v);
    return hits.join("\n") || "未找到相关政策。";
  },
  {
    name: "search_policy",
    description: "查询售后政策。涉及“能不能退”“多久内可退”“生鲜怎么处理”等问题时使用。",
    schema: z.object({
      keyword: z.string().describe("政策关键词，例如“七天”“生鲜”“审核”"),
    }),
  },
);
```

注意 `queryOrder` 返回的是 JSON 字符串而不是普通对象。两种都行（返回对象会被自动序列化），但显式 `JSON.stringify(...)` 有个好处：`JSON.stringify` 默认就不转义中文，模型读起来更顺，调试打印也好看。

`agent-demo.ts`：

```ts
import { createAgent } from "langchain";
import { ChatOpenAI } from "@langchain/openai";
import { queryOrder, searchPolicy } from "./tools";

const model = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: "sk-你的key",
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0,
});

const agent = createAgent({
  model,
  tools: [queryOrder, searchPolicy],
  systemPrompt:
    "你是售后分诊助手。涉及订单的问题必须先查订单；涉及规则的问题必须先查政策；最后给出结论和依据。",
});

const result = await agent.invoke({
  messages: [{ role: "user", content: "订单 B2048 我不想要了，能退吗？" }],
});

for (const msg of result.messages) {
  console.log(msg.constructor.name, "|", msg.text.slice(0, 80));
}
```

跑起来，你会看到 `result.messages` 里有一串消息，大概长这样：

```text
HumanMessage | 订单 B2048 我不想要了，能退吗？
AIMessage |                       ← 带 tool_calls，content 为空
ToolMessage | {"order_id":"B2048","amount":2600,...}
AIMessage |                       ← 可能又带了 search_policy 的 tool_calls
ToolMessage | ...
AIMessage | 订单 B2048 金额 2600 元，已签收 12 天……
```

注意到了吗？我们只调了一次 `agent.invoke`，但中间发生了好几轮“模型 → 工具 → 模型”。这个循环，就是 `createAgent` 帮我们转起来的。

## 执行循环：它和手写 ReAct 到底哪里对应

先看一张图，这是 `createAgent` 编译出来的图在“没有中间件”时的骨架：

```text
                    START
                      │
                      ▼
              ┌──────────────┐  tool_calls 为空    ┌──────┐
              │ model_request│ ──────────────────▶ │ END  │
              └──────────────┘                     └──────┘
                  ▲                                   ▲
                  │ 有待执行 tool_call                │
                  │                                   │
              ┌────────┐   执行完所有工具，回填        │
              │ tools  │ ────────────────────────────┘
              └────────┘   ToolMessage 后就回到 model_request
```

只有两个业务节点：`model_request` 和 `tools`。它们之间靠条件边连接。如果你有中间件，图上还会多出 `xxx.before_model`、`xxx.after_model` 之类的节点，位置在 `model_request` 前后；有 `tools` 时，`model_request` 后面先经过 `after_model` 再决定去向。这些 5.10 会细讲。

现在咱们把手写版和 `createAgent` 版逐行对照：

| 手写循环里的动作 | JS 版 `createAgent` 里谁在做 | 对应源码位置（1.6.x，路径都在 `node_modules` 下） |
| --- | --- | --- |
| 把 system prompt 和 messages 拼起来 | `AgentNode` 先把 `systemPrompt` 规范成 `SystemMessage`，为空就不放；非空时拼在 `request.messages` 最前面 | `langchain/dist/agents/nodes/AgentNode.js` |
| 把工具声明塞给模型 | `AgentNode` 调 `agents/utils.js` 里的 `bindTools(...)`，并处理结构化输出与 `tool_choice` | `langchain/dist/agents/nodes/AgentNode.js`、`langchain/dist/agents/utils.js` |
| 调用模型 | `modelWithTools.invoke(messages, { ...config, signal })` | `langchain/dist/agents/nodes/AgentNode.js` |
| 判断有没有 `tool_calls` | 条件边 `#createModelRouter`：没有 `tool_calls` 就去 `END`（有中间件时先去 `after_model`） | `langchain/dist/agents/ReactAgent.js` |
| 执行工具、构造 `ToolMessage` | 独立的 `ToolNode`；默认 `version: "v2"` 下，每个待执行的 tool_call 用 LangGraph 的 `Send` 派发成独立任务 | `@langchain/langgraph/dist/prebuilt/tool_node.js` |
| 把结果塞回消息列表 | `ToolMessage` 写回 state 的 `messages` 通道，由 `messagesStateReducer` 负责追加 | `@langchain/langgraph/dist/graph/messages_reducer.js` |
| 回到模型、继续循环 | `tools` 节点执行完回到 `loopEntryNode`：有 `before_model` 节点就回到第一个 `before_model`，否则回到 `model_request`；只有存在 `returnDirect` 工具时才走条件边 `#createToolsRouter` | `langchain/dist/agents/ReactAgent.js` |
| 防止无限循环 | 沿用 `@langchain/langgraph` 默认的 `recursionLimit`（25）；调用时可传 `recursionLimit` 覆盖，或用 `agent.withConfig({ recursionLimit })` 改默认值 | `@langchain/langgraph/dist/pregel/utils/config.js` |

你看，`createAgent` 没有变魔法。它做的事情，就是把手写循环里的 `if / while`，变成了图里的**节点和条件边**；把“执行工具”这件事，变成了一个独立的 `ToolNode`；把“消息追加”这件事，交给 `messages` 通道上的 reducer。

多做的那部分，是咱们手写版里没写、但迟早要写的：

- 工具名不存在、参数不合法、工具抛异常时，自动变成 `status: "error"` 的 `ToolMessage` 还给模型，而不是让程序崩掉；
- 多个 `tool_calls` 会被拆成多个任务并行执行；
- 支持在 `tool()` 里配 `returnDirect: true` 的工具，执行完直接结束，不再回模型；
- 支持工具直接返回 `Command`，可以更新状态、跳转节点；
- 支持在 `model_request` 前后插入中间件节点；
- 支持 checkpointer 持久化，对话可以跨请求继续。

这些能力咱们会在 5.5 到 5.12 一个个拆开。

## 终止条件：循环什么时候停

这是初学最常见的困惑：“它会不会一直转下去？”咱们把出口列清楚：

1. **模型不再要工具**：最后一条 `AIMessage` 的 `tool_calls` 为空，条件边（`#createModelRouter`）直接去 `END`。这是最正常的出口。
2. **工具设置了 `returnDirect: true`**：工具执行完，`#createToolsRouter` 发现这次执行命中了 `shouldReturnDirect` 集合，直接去结束节点。适合“调用完就结束”的终端动作。
3. **用了结构化输出且已拿到结果**：`structuredResponse` 非空时会结束循环（5.9 讲结构化输出时会再提）。
4. **中间件跳转 `jumpTo: "end"`**：比如调用次数超限、敏感词拦截，可以主动结束。
5. **递归上限**：超出 `recursionLimit` 就抛 `GraphRecursionError`。JS 版的 `createAgent` 没有改写这个默认值，沿用 `@langchain/langgraph` 的 **25**（见 `@langchain/langgraph/dist/pregel/utils/config.js` 里的 `DEFAULT_RECURSION_LIMIT`），稍微复杂一点的多步任务就可能撞上。

对第 5 条要多说一句：递归上限是“防止无限循环”的保险丝，不是帮你控成本的开关。需要更长的循环时，要么在创建时用 `agent.withConfig({ recursionLimit: 100 })` 放宽默认值，要么在调用时传：

```ts
const result = await agent.invoke(
  { messages: [{ role: "user", content: "..." }] },
  { recursionLimit: 25 },
);
```

真正想控制成本，用 5.6 要讲的 `modelCallLimitMiddleware`。

## 流式输出：把中间过程“看见”

`invoke` 的问题是：它把所有步骤跑完才一次性返回。用户在界面上盯着空白屏幕十秒钟，体验很差。而且你调试的时候，也不知道模型到底调了什么工具。

用 `stream` 就能看到过程。JS 版里 `agent` 是 `ReactAgent` 实例，内部包着一张编译好的 `CompiledStateGraph`（可以从 `agent.graph` 拿到）；`agent.stream(input, config)` 把 `streamMode` 放在第二个参数里传，常用的有这几种：

| `streamMode` | 每次吐出什么 | 用来干嘛 |
| --- | --- | --- |
| `"updates"` | `{节点名: 该节点的状态更新}` | 看每一步谁跑了、产出了什么 |
| `"values"` | 当前完整的 state 快照 | 想看全量状态时用，输出比较大 |
| `"messages"` | `[消息块, 元数据]` 二元组 | 做打字机效果，逐 token 输出模型文本 |
| `"custom"` | 节点或工具里用 `getWriter()` 写出去的自定义数据 | 工具执行进度条之类 |
| `"tasks"` / `"checkpoints"` / `"debug"` | 任务起止、检查点、调试事件 | 排查问题时用 |
| `"tools"` | 工具调用开始/结束之类的事件 | 只想盯工具执行时用 |

先看 `updates`，它最直观，也是这一章调试时最常用的：

```ts
import type { BaseMessage } from "@langchain/core/messages";

const inputs = {
  messages: [{ role: "user" as const, content: "订单 C4096 是生鲜，还在运输中，能退吗？" }],
};

for await (const chunk of await agent.stream(inputs, { streamMode: "updates" })) {
  for (const [nodeName, update] of Object.entries(chunk as Record<string, { messages?: BaseMessage[] }>)) {
    console.log(`\n===== 节点：${nodeName} =====`);
    for (const msg of update.messages ?? []) {
      const toolCalls = (msg as { tool_calls?: { name: string; args: unknown }[] }).tool_calls ?? [];
      if (toolCalls.length > 0) {
        console.log("  想调工具：", toolCalls.map((c) => [c.name, c.args]));
      } else {
        console.log(" ", msg.constructor.name, ":", msg.text.slice(0, 120));
      }
    }
  }
}
```

输出大概长这样：

```text
===== 节点：model_request =====
  想调工具： [ [ 'query_order', { order_id: 'C4096' } ] ]

===== 节点：tools =====
  ToolMessage : {"order_id":"C4096","amount":89,"days_since_delivery":1,"category":"生鲜","status":"运输中"}

===== 节点：model_request =====
  想调工具： [ [ 'search_policy', { keyword: '生鲜' } ] ]

===== 节点：tools =====
  ToolMessage : 生鲜类商品不支持无理由退款，质量问题需人工核实。

===== 节点：model_request =====
  AIMessage : 订单 C4096 是生鲜且仍在运输中，按政策不支持无理由退款……
```

一眼就能看出：模型先查了订单，再查了生鲜政策，最后才回答。这个“分了三次模型调用、两次工具调用”的过程，在 `invoke` 的返回里是看不出来的（你只能看到消息列表变长了）。

如果要做“打字机”效果，就用 `messages` 模式。它会把每个 token 块和元数据一起吐出来：

```ts
for await (const [chunk, metadata] of await agent.stream(inputs, { streamMode: "messages" })) {
  if (chunk.content) {
    process.stdout.write(String(chunk.content));
  }
}
```

注意 `messages` 模式下，工具返回的 `ToolMessage` 也会作为一条“消息”被吐出来，所以通常会看到 `metadata.langgraph_node` 是 `"model_request"` 还是 `"tools"`，据此决定要不要打印：

```ts
for await (const [chunk, metadata] of await agent.stream(inputs, { streamMode: "messages" })) {
  if (metadata.langgraph_node === "model_request" && chunk.content) {
    process.stdout.write(String(chunk.content));
  }
}
```

你还可以同时开多个模式，此时每个输出是 `[mode, payload]` 二元组：

```ts
for await (const [mode, payload] of await agent.stream(inputs, {
  streamMode: ["updates", "messages"],
})) {
  if (mode === "updates") {
    console.log("\n[update]", Object.keys(payload as Record<string, unknown>));
  }
}
```

注意一个容易踩的坑：JS 版的 `agent.stream(...)` 返回的是一个 Promise，必须先 `await` 拿到异步可迭代流，再用 `for await ... of` 消费；在 Express / Fastify 这类服务端框架里它天然是非阻塞的，但做 SSE 推流时记得每个 chunk 立刻 `res.write(...)` 发出去，别等循环结束再一次性返回，否则流式就白做了。

## 常见参数一览：先认个脸

`createAgent` 的参数不算少，咱们先把常用参数认一遍，后面用到哪个再细讲哪个（JS 版参数名是 camelCase，完整字段以 `node_modules/langchain/dist/agents/types.d.ts` 里的 `CreateAgentParams` 为准）：

| 参数 | 作用 | 咱们在哪节细讲 |
| --- | --- | --- |
| `model` | 模型实例或 `"provider:model"` 字符串，字符串会走 `initChatModel` | 本节 |
| `tools` | 工具数组，放 `tool()` 造出来的工具 | 本节 |
| `systemPrompt` | 字符串或 `SystemMessage`，每次调模型时放在最前面 | 本节、5.6 |
| `middleware` | 中间件列表，1.x 最重要的扩展点 | 5.6、5.10 |
| `responseFormat` | 结构化输出策略或 Zod schema | 5.9 |
| `stateSchema` | 扩展 Agent 状态（比如加个计数器） | 5.5、5.9 |
| `contextSchema` | 运行时上下文类型（用户、租户、数据库连接） | 5.5 |
| `checkpointer` | 持久化，配合 `thread_id` 做多轮记忆 | 本节、5.13 |
| `store` | 跨线程的长期存储 | 5.13 |
| `name` / `description` | 给 Agent 起名、写描述，用作子图或交给 supervisor 时方便识别 | 5.8 |

有两点要单独提一句：JS 版的 `createAgent` **没有** `interruptBefore` / `interruptAfter` 参数，人工介入要靠 `humanInTheLoopMiddleware` 或在中间件里调 `interrupt()`（5.6、5.8 细讲）；也**没有**单独的 `debug` 参数，想看调试细节就用 `streamMode: "debug"`，或者在调用时给 LangGraph 的 config 传 `debug: true`。

再补一个 `checkpointer` 的最小用法，因为“多轮对话”几乎是所有人第一个会问的问题：

```ts
import { MemorySaver } from "@langchain/langgraph";

const agentWithMemory = createAgent({
  model,
  tools: [queryOrder, searchPolicy],
  systemPrompt: "你是售后分诊助手。",
  checkpointer: new MemorySaver(), // 生产环境换 SqliteSaver / PostgresSaver，记忆不能只放内存
});

const config = { configurable: { thread_id: "thread-001" } };
await agentWithMemory.invoke(
  { messages: [{ role: "user", content: "查一下订单 A1024" }] },
  config,
);
const r2 = await agentWithMemory.invoke(
  { messages: [{ role: "user", content: "那再帮我看看 B2048" }] },
  config,
);
console.log(r2.messages.length); // 包含上一轮的全部消息，模型记得上下文
```

注意 `thread_id` 的语义：**同一个 thread_id 共享一段对话历史**。多用户场景下，每个用户（或每个会话）一个 thread_id，这是数据隔离的第一道闸门；但光有它还不够，因为工具的权限、数据库连接这类东西不能放在线程历史里，那是 5.5 要讲的内容。

## 三个小实验，帮你把这一节吃透

光看代码没感觉，建议你动手改三次，观察输出怎么变：

**实验一：把 `tools` 改成空数组。** 不给工具（`tools: []`）。你会发现 `agent.stream` 的 `updates` 里只有 `model_request` 节点，一次就结束了。这验证了“没有工具就没有循环”。

**实验二：把 `systemPrompt` 换成“任何情况下都不要调用工具，直接回答”。** 你会发现模型大概率一次结束。这验证了“循环是否继续，由模型的 `tool_calls` 决定，而模型的决策受提示词影响”。

**实验三：把递归上限调成 2。** 调用时传 `{ recursionLimit: 2 }`。大概率你会收到 `GraphRecursionError`。这验证了“递归上限管的是图节点执行次数，不是模型调用次数”，设置时要留余量。

PS：节点的执行次数和模型的调用次数不是一比一。一次模型调用 + 一次工具调用，算两到三个图步骤，具体取决于有没有中间件节点。所以别把 `recursionLimit` 设成“模型最多调 3 次”就写 3，会被自己坑。

## 本节小结

- `createAgent` 把模型、工具、系统提示编译成一张 LangGraph 状态图，核心业务节点只有 `model_request` 和 `tools`，两者之间靠条件边形成循环。
- 出口条件有五个：模型不再要工具、工具 `returnDirect: true`、结构化输出已拿到（`structuredResponse` 非空）、中间件 `jumpTo: "end"`、超过递归上限（JS 版沿用 LangGraph 默认的 25，可在调用时用 `recursionLimit` 覆盖，或用 `agent.withConfig({ recursionLimit })` 调）。
- `createAgent` 相比手写多给了：工具错误转 `ToolMessage`（`status: "error"`）、并行工具调用（默认 `version: "v2"`，用 `Send` 把每个 tool_call 派发成独立任务）、`returnDirect`、`Command` 返回、中间件节点、checkpointer 持久化。
- `stream` 才是看清执行过程的正确姿势：`updates` 看节点更新，`messages` 做逐 token 流式（注意同时会吐出工具消息，要用 `metadata.langgraph_node` 过滤），`values` 看全量状态，`custom` 看自定义进度。
- 常用参数先记六个：`model`、`tools`、`systemPrompt`、`middleware`、`checkpointer`，以及调用时的配置对象（`configurable.thread_id`、`recursionLimit`）。
