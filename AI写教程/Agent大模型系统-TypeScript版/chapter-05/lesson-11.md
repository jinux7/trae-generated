# 5.11 LangChain createAgent 源码：模型调用与 Middleware 执行
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

前两节咱们把图搭好了。现在图已经能跑，就以 `model_request` 节点为起点，跟着一次模型调用从头走到尾。

你可能会以为 `model_request` 节点就是一句 `model.invoke(messages)`。翻开源码你会发现，光是“调一次模型”这件事，它干了七件事：检查上一轮的收尾条件、构造请求、判断要不要走中间件、决定结构化输出策略、绑定工具、拼系统提示、处理模型输出。这一节咱们按执行顺序逐个看，最后写一段能跑的自定义中间件，把真实的执行顺序打印出来验证。

PS：以下基于 langchain 1.x（写作时版本 1.6.16，`node_modules/langchain/dist/agents/nodes/AgentNode.js` 的 `#run` / `#invokeModel` / `baseHandler`）。

## 全景：一次模型调用的调用栈

先看全景图，心里有个数：

```text
AgentNode.#run(state, config)
 │
 ├── 1. 上一轮是 returnDirect 工具且成功？          是就直接收尾，不再调模型
 ├── 2. #invokeModel(state, config)
 │      ├── 构造 initialRequest（普通对象）
 │      │     { model, messages, systemPrompt, systemMessage,
 │      │       tools, responseFormat, state, runtime }
 │      ├── 有没有 wrapModelCall 中间件？
 │      │      ├─ 没有 ─▶ baseHandler(request)
 │      │      └─ 有   ─▶ wrappedHandler(request)
 │      │                   ├── M1.wrapModelCall（最外层）
 │      │                   │    └── handlerWithValidation → M2.wrapModelCall
 │      │                   │         └── baseHandler
 │      │                   │              ├── validateLLMHasNoBoundTools
 │      │                   │              ├── #getResponseFormat（选策略）
 │      │                   │              ├── #bindTools（绑工具 + tool_choice）
 │      │                   │              ├── 拼 systemMessage
 │      │                   │              ├── modelWithTools.invoke(messages)
 │      │                   │              └── 解析结构化输出
 │      │                   │         ◀── 返回 AIMessage / Command
 │      │                   │    ◀── 返回 AIMessage / Command
 │      │                   └── 汇总（lastAiMessage + collectedCommands）
 ├── 3. 结构化输出分支：直接返回 { messages, structuredResponse }
 └── 4. 否则组装 commands: Command[] 返回
```

注意第 4 步：**`model_request` 节点的返回值是 `Command[]`，不是普通对象**。因为中间件的 `wrapModelCall` 也可能返回 `Command`，多条 Command 一起返回，由 LangGraph 逐个走 reducer 应用。

## 第 1 步：先看上一轮是不是“直出”工具

```ts
// 【简化源码】AgentNode.#run 开头
const lastMessage = state.messages.at(-1);
// 上一轮调的是 returnDirect 工具、而且成功了 → 这一轮不再调模型，直接收尾
if (
  lastMessage &&
  ToolMessage.isInstance(lastMessage) &&
  lastMessage.name &&
  lastMessage.status !== "error" &&
  this.#options.shouldReturnDirect.has(lastMessage.name)
) {
  return [new Command({ update: { messages: [] } })];
}

const { response, lastAiMessage, collectedCommands } = await this.#invokeModel(state, config);
```

这里要跟你说清楚一个实现差异：**Node 版的模型节点没有“修补坏消息”这一步**。有些实现（比如 Python 版）会在节点开头调用 `_patch_invalid_tool_calls`，扫一遍历史，给那些“参数被截断、缺工具名”的 `invalid_tool_calls` 补一条 `status: "error"` 的 `ToolMessage`；Node 版不做这件事，`invalid_tool_calls` 会原样留在消息里。

那结论还成立吗？成立，而且更得你自己上心：模型的请求对“调用与结果”的配对要求非常严格，只要有一个 `tool_call_id` 没有对应的 `ToolMessage`，很多接口会直接报 400（因为“你说要调工具，怎么后面没有对应的工具结果”）。有些实现帮你补，Node 版不补——所以 5.5 那句“`ToolMessage` 的 `tool_call_id` 一个都不能错”，在 Node 这边是**必须**遵守的硬规矩，尤其是在 `wrapToolCall` 里自己造 `ToolMessage` 的时候。

## 第 2 步：打包请求对象

```ts
// 【简化源码】#invokeModel 里的 initialRequest
const initialRequest: ModelRequest = {
  model,
  responseFormat: this.#options.responseFormat,
  systemPrompt: currentSystemMessage?.text,   // 字符串视图，方便中间件直接读
  systemMessage: currentSystemMessage,        // 真正的 SystemMessage
  messages: state.messages,
  tools: this.#options.toolClasses,           // 初始可见工具列表
  state,
  runtime: Object.freeze({
    context: config?.context,
    store: config.store,
    configurable: config.configurable,
    writer: config.writer,
    interrupt: config.interrupt,
    signal: config.signal,
  }),
};
```

这里有两件事得记牢：

**一、`messages` 里不含系统消息。** 系统消息单独放在 `systemMessage`（`systemPrompt` 只是它的字符串视图，标了 `@deprecated`），直到真正调模型时才拼到最前面。所以你在 `wrapModelCall` 里看到的 `request.messages` 是不带系统提示的；要改系统提示，用展开语法造一份新请求：`handler({ ...request, systemMessage: request.systemMessage.concat("……") })`。`dynamicSystemPromptMiddleware` 就是这么干的。

**二、`tools` 是“初始的可见工具列表”。** 它来自构造函数里收好的 `toolClasses`（客户端工具 + 中间件工具 + ServerTool）。中间件可以在 `wrapModelCall` 里过滤它，从而实现“按用户权限动态暴露工具”：比如普通客服只给 `query_order`，管理员才给 `create_refund`。

注意，这里有个源码层面的校验：`handlerWithValidation` 会把 `request.tools` 和注册的工具比对，分成两类——**新增**（名字不在静态工具列表里）和**替换**（同名但换了实例）。新增工具必须同时有 `wrapToolCall` 中间件来执行，否则抛错；替换工具一律拒绝（保留 ToolNode 的执行身份）。所以“动态暴露工具”请用**过滤已有工具**的方式（`request.tools` 里挑子集），不要凭空造一个新的工具塞进去，除非你在 `wrapToolCall` 里自己执行它。

## 第 3 步：`wrapModelCall` 的洋葱顺序

如果没有任何 `wrapModelCall`，模型节点直接调 `baseHandler(request)`。

如果有，就走前面组装好的 `wrappedHandler`：列表第一个中间件在最外层。

举个具体的例子，中间件列表是 `[M1, M2, M3]`，执行顺序是：

```text
M1 的处理器开始执行
  └─ 调 handler(request)  → 实际上是 M2
       └─ M2 开始
            └─ 调 handler(request) → 实际上是 M3
                 └─ M3 开始
                      └─ 调 handler(request) → 其实是 baseHandler
                           └─ 调模型，返回 AIMessage
                 ◀─ M3 拿到响应，可以改、可以重试、可以短路
            ◀─ M2 拿到响应
       ◀─ M1 拿到响应
最终返回（lastAiMessage + 各层收集的 commands）
```

所以你在 M1 里能做的事最“全局”：它能决定“后面所有层加模型这次到底跑不跑”——比如发现缓存命中，直接返回一条 `AIMessage`，不调 handler，连模型 API 都不会发。而 M3 最靠近模型，适合做“请求参数的最后一道修改”或“模型报错的第一次重试”。

还要注意两点：

- **返回 `AIMessage` 是允许的**：`isInternalModelResponse` 会校验，`AIMessage` 会被当作“这次模型的结果”，同时记进 `lastAiMessage`；
- **返回 `Command` 也允许**：它会被塞进 `collectedCommands`，最终和主输出一起作为节点返回值。多个中间件的 Command 是“内层在前、外层在后”，`messages` 走追加，其他字段外层覆盖内层。

顺带说一句：**JS 版的 `ModelRequest` 是普通对象，没有 `override()` 方法**。改请求就是 `handler({ ...request, ...改动 })`，框架从展开后的字段里读值。另外，`systemPrompt` 和 `systemMessage` 不能同时改（会抛 `Cannot change both systemPrompt and systemMessage in the same request.`），改一个就行。

## `baseHandler` 内部：绑定模型和解析输出

这是“真正碰模型”的地方，代码不长，但信息密度高：

```ts
// 【简化源码】baseHandler
validateLLMHasNoBoundTools(request.model);                       // ① 再查一遍：模型不能自带工具

const structuredResponseFormat = await this.#getResponseFormat(request.model, request.responseFormat); // ② 选策略
const modelWithTools = await this.#bindTools(request.model, request, structuredResponseFormat);        // ③ 绑工具

// ④ 拼系统提示：空字符串就不加，避免多一条空系统消息
const messages = [...(currentSystemMessage.text === "" ? [] : [currentSystemMessage]), ...request.messages];

const response = await raceWithSignal(
  modelWithTools.invoke(messages, { ...config, signal }),         // ⑤ 真正调用
  signal,
);
lastAiMessage = response;

// ⑥ 原生结构化输出：解析成功就直接带 structuredResponse 返回
if (structuredResponseFormat?.type === "native") {
  const structuredResponse = structuredResponseFormat.strategy.parse(response);
  if (structuredResponse) return { structuredResponse, messages: [response] };
  // 没有 tool_calls 又解析不出来 → 直接抛错，别静默返回 undefined
  if (!response.tool_calls || response.tool_calls.length === 0) {
    throw new StructuredOutputParsingError(schemaTitle, ["Model output did not satisfy the provided response schema."], response);
  }
  return response;
}

if (!structuredResponseFormat || !response.tool_calls) return response;   // ⑦ 没有结构化要求就直接回
return this.#handleSingleStructuredOutput(response, toolCalls[0], structuredResponseFormat, options.lastMessage);
```

### `#getResponseFormat` + `#bindTools`：策略怎么选

这是这一段最值得看的地方。两件事：

1. **确定结构化输出策略**：`transformResponseFormat(responseFormat, undefined, resolvedModel)` 读模型 profile，支持 JSON schema 输出（OpenAI 系列）就走 `ProviderStrategy`；不支持就走 `ToolStrategy`（把 schema 包装成一个工具，名字默认 `extract-<序号>`）。你显式传的 `ToolStrategy` / `ProviderStrategy`，它不改。
2. **`#bindTools` 把工具和参数一起绑上去**：`allTools = [...request.tools, ...structuredTools]`，然后 `bindTools(model, allTools, { ...options, ...request.modelSettings, tool_choice: toolChoice })`，返回一个“每调用一次都会带着这些工具声明”的模型对象。原生 JSON schema 分支还会额外塞 `response_format` / `outputConfig` / `responseSchema` 这些厂商各自的参数。

注意一个小细节：`toolChoice = request.toolChoice || (structuredTools.length > 0 ? "any" : undefined)`，也就是**强制模型必须调某个工具**。这是为了让结构化输出的调用稳定发生——否则模型可能光回一段文字，你的 `structuredResponse` 就永远是 `undefined`。

还有一个细节在原生分支里：`strict` 默认取 `true`（`PROVIDER_STRATEGY_DEFAULT_STRICT`），可用 `modelSettings.strict` 覆盖。你用的是 DeepSeek 这种兼容接口，一般会走到 `ToolStrategy`，所以不用太在意，但看到 `strict` 这个词时知道它从哪来的就行。

### 拼系统提示，然后调用

`[...(currentSystemMessage.text === "" ? [] : [currentSystemMessage]), ...request.messages]` 这一行就是“系统提示永远在最前面”的兑现。之后 `modelWithTools.invoke(messages)` 发请求（外面还套了 `raceWithSignal`，好让 `AbortSignal` 能真正打断请求）。如果 `createAgent` 时传了 `name`，输出消息的 `name` 也会被写上去，方便多 Agent 场景区分是谁说的。

### 结构化输出的三种结局

这段代码把模型输出分成几种情况处理：

**情况 A：`ProviderStrategy`**。模型原生返回了结构化内容，就解析成 schema 对象，返回 `{ messages: [output], structuredResponse: parsed }`；解析失败且模型没有 `tool_calls` 时抛 `StructuredOutputParsingError`。

**情况 B：`ToolStrategy` 且模型调了结构化工具**。它会从 `tool_calls` 里挑出名字属于结构化工具（`extract-` 前缀）的调用：

- 调了一个：解析 `toolCall.args`，成功则返回 `{ messages: [response, ToolMessage, AIMessage], structuredResponse: parsed }`。注意它还会补一条 `ToolMessage`，内容默认是 `Returning structured response: ...`——因为模型调了工具，历史里必须有一条工具结果，不然下一轮请求不合法；
- 调用失败（参数不符合 schema）：看 `ToolStrategy` 的 `handleError` 配置。`undefined` 或 `true` 就补一条包含错误信息的 `ToolMessage` 并 `goto: "model_request"`，让模型下一轮重试；`false` 直接抛异常；还能传字符串或函数自定义提示语；
- 调了多个结构化工具：抛 `MultipleStructuredOutputsError`，再按同样规则决定重试还是抛错。

**情况 C：其他**。就是普通的 `AIMessage`，然后由条件边决定去 `tools` 还是结束。

这也解释了 5.8 里为什么子 Agent 的结论会出现在 `result.structuredResponse`：`ToolStrategy` 的解析结果被写进了 AgentState 的这个字段，而 `invoke` 的返回就是最终状态。

## 流式输出是怎么透传的

你可能会问：`baseHandler` 里明明是 `modelWithTools.invoke(messages)`，一次拿到完整 `AIMessage`，那 `streamMode: "messages"` 的逐 token 输出是哪来的？

答案是：**模型节点没有“变成流式函数”，是 LangGraph 的流机制在下层拦截了模型调用**。当你在 `agent.stream(..., { streamMode: "messages" })` 打开消息流时，运行时会通过回调/流式通道把模型产生的 chunk 实时吐出来，同时带上 metadata（包括 `langgraph_node` 等）。所以你不需要在节点里写 `for await (const chunk of model.stream(...))`，该用 `invoke` 还是 `invoke`。

这件事有两个直接推论，你写中间件时要知道：

1. **中间件短路不调 handler，就不会有 token 流**。比如你在 `wrapModelCall` 里直接返回缓存的 `AIMessage`，`streamMode: "messages"` 里就不会有这次模型调用的 token——因为模型根本没被调用。前端会“没反应直接出结果”，这不是 bug。
2. **中间件自己额外调模型（比如摘要、改写）产生的消息，不一定出现在消息流里**。JS 版对“主循环之外的模型调用”没有专门的上报机制，原则是：**只有主循环里的模型调用会稳定地出现在 `messages` 流里**。如果你在自研中间件里调模型，又想让前端看到，建议用 `streamMode: "custom"` 配合 `config.writer` 自己写事件。

## 动手验证：打印中间件执行顺序

光看源码不够踏实，咱们写一段能跑的代码，用 `wrapModelCall` 和 `wrapToolCall` 打印顺序。

```ts
/** lesson-11-order-demo.ts */
import "dotenv/config";
import { createAgent, createMiddleware } from "langchain";
import { ToolMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import { queryOrder, searchPolicy } from "./tools";

// 模型调用包装器：进/出各打一行，顺便量耗时
const traceModel = (label: string) =>
  createMiddleware({
    name: `TraceModel_${label}`, // 同名中间件实例化多次时不撞名
    wrapModelCall: async (request, handler) => {
      const toolNames = request.tools.map((t) => (t as { name?: string }).name).join(",");
      console.log(
        `[${label}] 进入 wrapModelCall，消息 ${request.messages.length} 条，` +
          `工具 ${toolNames}，系统提示=${request.systemMessage.text !== ""}`,
      );
      const t0 = performance.now();
      const response = await handler(request);
      console.log(`[${label}] 退出 wrapModelCall，耗时 ${(performance.now() - t0).toFixed(0)}ms`);
      return response;
    },
  });

// 工具调用包装器：调之前打参数，调之后打状态
const traceTool = createMiddleware({
  name: "TraceTool",
  wrapToolCall: async (request, handler) => {
    console.log(`[tool] 准备调用 ${request.toolCall.name} 参数=${JSON.stringify(request.toolCall.args)}`);
    const result = await handler(request);
    const status = result instanceof ToolMessage ? result.status : "command";
    console.log(`[tool] 调用完成 ${request.toolCall.name} status=${status}`);
    return result;
  },
});

const model = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: process.env.DEEPSEEK_API_KEY,
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0,
});

const agent = createAgent({
  model,
  tools: [queryOrder, searchPolicy],
  systemPrompt: "你是售后助手。涉及订单先查订单，涉及规则先查政策。",
  middleware: [traceModel("M1"), traceModel("M2"), traceTool],
});

const stream = await agent.stream(
  { messages: [{ role: "user", content: "订单 A1024 能退吗？" }] },
  { streamMode: "updates" },
);
for await (const chunk of stream) {
  console.log("updates >>>", Object.keys(chunk));
}
```

你运行以后，输出的顺序**应当**是这个样子（耗时和消息数会不同）：

```text
[M1] 进入 wrapModelCall，消息 1 条，工具 query_order,search_policy，系统提示=true
[M2] 进入 wrapModelCall，消息 1 条，工具 query_order,search_policy，系统提示=true
[M2] 退出 wrapModelCall，耗时 1830ms
[M1] 退出 wrapModelCall，耗时 1831ms
updates >>> [ 'model_request' ]
[tool] 准备调用 query_order 参数={"order_id":"A1024"}
[tool] 调用完成 query_order status=success
updates >>> [ 'tools' ]
[M1] 进入 wrapModelCall，消息 4 条，工具 query_order,search_policy，系统提示=true
[M2] 进入 wrapModelCall，消息 4 条，工具 query_order,search_policy，系统提示=true
[M2] 退出 wrapModelCall，...
[M1] 退出 wrapModelCall，...
updates >>> [ 'model_request' ]
```

这张“运行日志”验证了四件事：

1. **M1 先进入、最后退出**，M2 在后，证明“第一个注册的 wrap 在最外层”；
2. **系统提示 `true` 但消息只有 1 条**，证明系统消息不在 `request.messages` 里；
3. 第二轮 `wrapModelCall` 时消息变成 4 条（用户、AI 调工具、ToolMessage、可能还有一条），证明**每一轮循环都会重新走一遍中间件**；
4. `updates` 里只出现 `model_request` 和 `tools`，没有 `TraceModel_M1`，证明**wrap 钩子不是图节点**，而工具包装器也只在 `tools` 节点内部打印。

如果你想在 `wrapModelCall` 里做“只给管理员看 `create_refund`”，可以加几行：

```ts
// 按角色过滤可见工具：不是拒绝调用，而是让模型根本看不到
import { createMiddleware } from "langchain";
import type { UserContext } from "./context";

const guardTools = createMiddleware({
  name: "GuardTools",
  wrapModelCall: async (request, handler) => {
    const ctx = request.runtime.context as UserContext;
    if (ctx.role !== "admin") {
      const allowed = request.tools.filter((t) => (t as { name?: string }).name !== "create_refund");
      return handler({ ...request, tools: allowed });
    }
    return handler(request);
  },
});
```

这就是“动态暴露工具”的标准写法：不是拒绝调用，而是让模型根本看不到。模型看不到，就不会去调，也不会被用户话术诱导去试。

## 本节小结

- `model_request` 节点一次执行的顺序是：判断上一轮 returnDirect 工具（成功就直接收尾）→ 构造请求对象（系统消息独立存放）→ 有 wrap 中间件就走洋葱链、没有就直接 `baseHandler` → 结构化输出分支直接返回对象，其他情况组装 `Command[]` 返回。
- `wrapModelCall` 从数组末尾往前包，第一个注册的最外层；可以在其中过滤 `request.tools`、改 `systemMessage`、改 `modelSettings`、短路返回缓存、多次调 handler 做重试；返回 `AIMessage` 或 `Command` 都被接受；JS 版改请求用展开语法，没有 `override()`。
- `baseHandler` 的核心是 `#getResponseFormat` 与 `#bindTools`：前者按模型能力选 `ProviderStrategy` / `ToolStrategy`，后者绑工具并设置 `tool_choice`（工具模式下是 `"any"`）；解析失败时按 `handleError` 决定抛错、补错误 `ToolMessage` 并 `goto: "model_request"` 重试，或多结构化输出时报 `MultipleStructuredOutputsError`。
- 流式 token 不是模型节点改成流式函数产生的，而是 LangGraph 流机制在下层拦截；短路不调 handler 就没有 token 流，中间件内部自调模型的可见性不保证，要稳定可观测就用 `streamMode: "custom"` + `config.writer` 自己写事件。
- 打印日志验证的执行顺序：M1 进 → M2 进 → M2 出 → M1 出，然后 `updates` 出现 `model_request`；工具包装器在 `tools` 节点内部打印；每轮循环都会重新经过所有模型中间件。
- JS 版不修补 `invalid_tool_calls`，所以 `tool_call_id` 与 `ToolMessage` 的配对必须由你自己保证，尤其在 `wrapToolCall` 里手造 `ToolMessage` 时。
