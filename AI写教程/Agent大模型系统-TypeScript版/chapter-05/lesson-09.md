# 5.9 LangChain createAgent 源码（上）：初始化与状态 Schema
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

到这儿，框架该会的都会用了。接下来四节咱们要把 `createAgent` 拆开看。

先给你吃颗定心丸：源码不难，它长，是因为“杂事多”——参数得校验、模型得标准化、工具得收集、中间件得分类、状态 schema 得合并。这些事单拎出来每一件都只有几行到几十行，难的是你要知道它们**按什么顺序发生**，以及每一段产出的东西后面谁在用。

这一节看前半段：函数从入口进来，到把状态 schema 和图对象准备好为止。下一节看中间件怎么组装、图怎么编译。后两节看运行时节点内部。

PS：以下基于 langchain 1.x（写作时版本 1.6.16，编译产物 `node_modules/langchain/dist/agents/ReactAgent.js`，对应源码 `src/agents/ReactAgent.ts`）。npm 包里发布的是打包后的 JS 加 `.d.ts`，行号和细节会随版本变化，请以本地安装版本为准。下面的“简化源码”都是伪代码，只保留骨架和顺序，别当成原文背。

## 第一步：让自己能看见源码

哲学上讲“看见”比“听说”可靠，工程上也一样。Node 里没有“直接对函数对象取源码”这种能力，但定位和读文件都是标准库的活：`createRequire` 找到包的入口，再从同一个目录里读 `dist/agents/ReactAgent.js`。打开你的终端，敲这几行：

```ts
/** lesson-09-inspect.ts —— 定位并打印 createAgent 的源码 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const entry = require.resolve("langchain");          // …/node_modules/langchain/dist/index.js
const sourcePath = join(dirname(entry), "agents/ReactAgent.js");

const src = readFileSync(sourcePath, "utf8");
console.log(sourcePath);                             // 源码文件路径
console.log(src.split("\n").length, "行");            // 写作时约 760 行（dist/agents 下还有 90 多个文件）
console.log(src.slice(0, 2000));                     // 先看开头：import 列表 + JSDoc
```

更舒服的方式是把源码导出来用编辑器看：

```ts
/** lesson-09-dump.ts —— 把打包后的源码导出来，用编辑器慢慢看 */
import { createRequire } from "node:module";
import { dirname, join, basename } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const distDir = dirname(require.resolve("langchain"));

// 三个最值得读的文件：工厂、模型节点、工具节点
const files = ["agents/ReactAgent.js", "agents/nodes/AgentNode.js", "agents/nodes/ToolNode.js"];
for (const file of files) {
  writeFileSync(`src-${basename(file)}`, readFileSync(join(distDir, file), "utf8"), "utf8");
}
```

然后按顺序做两件事：先读**类型声明和构造函数签名**（`dist/agents/types.d.ts` 里的 `CreateAgentParams`，那是唯一一份“官方签名”，运行时没有重载），再读**构造函数体**。读函数体时，我的建议是拿荧光笔的思路把下面这几类语句标出来：

- 以 `if (!options.xxx)` 开头的参数校验（`model` 必填、已绑工具要抛错……）；
- `filter` / `flatMap` / `map`（`middlewareTools`、`clientTools`、`shouldReturnDirect` 这些，全是在给工具和中间件分类）；
- `addNode` / `addEdge` / `addConditionalEdges`（在拼图）；
- 最后的 `workflow.compile({...})`。

标完你会发现，七百多行被切成四块，每块看二十分钟就够了。

## 入口签名：参数是怎么被“标准化”的

JS 版没有位置参数，也没有“关键字参数”的概念，入口收的是一个 options 对象。把类型声明里的字段列出来（写作时版本）：

```ts
// 【简化签名】真实定义见 node_modules/langchain/dist/agents/types.d.ts 的 CreateAgentParams
type CreateAgentParams = {
  model: string | AgentLanguageModelLike;              // 唯一必填项
  tools?: (ServerTool | ClientTool)[];
  systemPrompt?: string | SystemMessage;
  middleware?: readonly AnyAgentMiddleware[];
  responseFormat?: ResponseFormatInput;
  stateSchema?: StateDefinitionInit;
  contextSchema?: AnyAnnotationRoot | InteropZodObject;
  checkpointer?: BaseCheckpointSaver | boolean;
  store?: BaseStore;
  name?: string;
  description?: string;
  includeAgentName?: "inline";
  signal?: AbortSignal;
  version?: "v1" | "v2";                               // 工具派发策略，默认 "v2"
  streamTransformers?: ReadonlyArray<() => StreamTransformer<unknown>>;
};
```

注意，除了 `model`，其余全是可选项。这不是随手写的，是为了让你调用时一眼看清每个选项在干嘛；也正因为是对象，类型提示能直接标出每个字段的含义。

接下来是初始化流程的第一步：**把各种“方便写法”统一成“内部标准形态”**。这段逻辑在构造函数里是挨着写的，顺序大致如下：

```ts
// 【简化源码】仅保留顺序与骨架，对应 ReactAgent 构造函数开头约 60 行
if (!options.model) throw new Error("`model` option is required to create an agent.");
// 已经 bindTools 过的模型会被拒绝，避免“工具来源”有两处
if (typeof options.model !== "string") validateLLMHasNoBoundTools(options.model);

// 字符串模型名不在这里解析：先原样存进 AgentNode，真正调用时再 initChatModel
this.#agentNode = new AgentNode({
  model: options.model,
  // 字符串 → SystemMessage；没传就造一个空的 SystemMessage("")
  systemMessage: normalizeSystemPrompt(options.systemPrompt),
  responseFormat: options.responseFormat,
  middleware: options.middleware,
  toolClasses,
  shouldReturnDirect,
  signal: options.signal,
  wrapModelCallHookMiddleware,
});

// 结构化输出：裸 Zod schema 先不决定策略，真正绑模型时按模型能力选
const hasDynamicStructuredResponse = Boolean(options.middleware?.some((m) => m.wrapModelCall));
const { state, input, output } = createAgentState(
  options.responseFormat !== undefined || hasDynamicStructuredResponse,
  options.stateSchema,
  options.middleware,
);
```

这段代码告诉你三个事实：

1. **“传字符串模型名”只是语法糖，而且解析发生得很晚。** JS 版直到 `AgentNode.#deriveModel()` 才调 `initChatModel(model)`，它要求 `"provider:model"` 这种格式（比如 `"openai:gpt-4o"`）。这也解释了为什么传 `"deepseek-chat"` 会报错找不到 provider——而且是等到 `invoke` 时才炸，不是创建时。用 DeepSeek 这种兼容接口，老老实实自己 `new ChatOpenAI({ model, apiKey, configuration: { baseURL } })` 传实例，最稳。
2. **`systemPrompt` 会被转成 `SystemMessage`**（`normalizeSystemPrompt`），而且注意：它不是被塞进 `messages` 数组，而是作为 AgentNode 里的 `systemMessage` 单独存着，在真正调模型时才拼到最前面（5.11 会看到）。这也是为什么“消息里没有系统消息但模型确实收到了系统提示”。顺带一提：没传系统提示时，内部拿到的是一个**空的** `SystemMessage("")`，方便后面 `concat` 往上追加。
3. **结构化输出有两种策略对象，外加一个“按模型自动选”的函数**：`ToolStrategy`（把 schema 当成一个工具让模型调用）、`ProviderStrategy`（用模型原生的 JSON schema 输出能力）。JS 版没有单独的 `AutoStrategy` 类——自动选择是 `transformResponseFormat(responseFormat, options, model)` 的行为：它读模型的 profile，支持 JSON schema 输出就走 `ProviderStrategy`，否则包成 `ToolStrategy`。工具式策略生成的工具名默认是 `extract-<序号>`，这个前缀后面在路由里会被用到。

## 工具收集：三类工具，两个变量

紧接着，源码开始收工具。这里要分清三种来源：

| 来源 | 代码里长什么样 | 存在哪 |
| --- | --- | --- |
| 用户传的工具 | `tools: [queryOrder, ...]`，可以是 `ClientTool`（`tool()` 创建的 Runnable）或 `ServerTool`（纯对象，供应商内置工具） | 分两类：`clientTools` 进 ToolNode；ServerTool 只绑给模型 |
| 中间件自带的工具 | 每个中间件的 `middleware.tools` 属性 | 合进 `toolClasses` |
| 结构化输出工具 | 由 `responseFormat` 的 `ToolStrategy` 自动生成 | 不进 `toolClasses`，绑模型时追加到工具列表末尾 |

源码里大概是这么处理的：

```ts
// 【简化源码】
const middlewareTools = this.options.middleware?.filter((m) => m.tools).flatMap((m) => m.tools) ?? [];
const toolClasses = [...options.tools ?? [], ...middlewareTools];

// isClientTool 的实现就是 Runnable.isRunnable(tool)
const clientTools = toolClasses.filter(isClientTool);
const shouldReturnDirect = new Set(
  clientTools.filter((tool) => "returnDirect" in tool && tool.returnDirect).map((tool) => tool.name),
);

const hasWrapToolCallMiddleware = middleware.some((m) => m.wrapToolCall);
if (clientTools.length > 0 || hasWrapToolCallMiddleware) {
  const toolNode = new ToolNode(clientTools, {
    signal: options.signal,
    wrapToolCall: wrapToolCall(middleware),   // 把各中间件的 wrapToolCall 串成一条链
    stateKeys: Object.keys(workflow.channels).filter((key) => key !== "jumpTo"),
  });
  workflow.addNode(TOOLS_NODE_NAME, toolNode);
}
```

有三个点值得你停下来想一想。

**第一，客户端工具的判定是“是不是 Runnable”。** 你在 `addNode("tools", toolNode)` 之前看到 `clientTools`，其实已经是 `tool()` 包装好的对象了——JS 版**不会**在 ToolNode 里把普通函数转成工具，所以别把裸函数塞进 `tools`（要么 `tool(fn, {...})`，要么写成一个 `{ type: "function", function: {...} }` 的 ServerTool 交给供应商执行）。

**第二，“没有工具”会改变图的形状。** `clientTools.length === 0` 且没有 `wrapToolCall` 时，根本没有 `tools` 节点，也就不会有 `model_request ↔ tools` 的循环，图退化成“模型 → 结束”（除非有 `afterModel` 中间件）。这就是 5.4 里“实验一：把工具去掉，只有模型一个节点”的源码解释。

**第三，`wrapToolCall` 中间件会强制创建 ToolNode。** 哪怕你一个工具都没传，只要有中间件写了 `wrapToolCall`，也会造一个 `ToolNode`。因为中间件可能自己处理“动态注册的工具”——它在 `wrapToolCall` 里可以拦截一个未注册的工具调用，自己执行、自己返回结果。源码里那段报错信息（`You have added a new tool in "wrapModelCall" ... unless a middleware provides a "wrapToolCall" handler`）就是给这种场景兜底的。

## 状态 Schema：AgentState 并不是玄学

现在进入这一节的重点。做完工具收集，源码开始拼状态 schema：

```ts
// 【简化源码】dist/agents/annotation.js 的 createAgentState
const stateFields = { jumpTo: new UntrackedValue() };   // 中间件跳转指令，先放进去
const inputFields = {};
const outputFields = {};

applySchema(options.stateSchema);                       // ① 先合用户传的 stateSchema
for (const m of middleware) applySchema(m.stateSchema); // ② 再合各中间件的 stateSchema
if (hasStructuredResponse) outputFields.structuredResponse = new UntrackedValue();

const state = new StateSchema({ messages: MessagesValue, ...stateFields });
const input = new StateSchema({ messages: MessagesValue, ...inputFields });
const output = new StateSchema({ messages: MessagesValue, ...outputFields });

// 三套 schema 一起交给 StateGraph，contextSchema 单独走 context 通道
const workflow = new StateGraph(state, { input, output, context: options.contextSchema });
```

就这么十几行，浓缩了三个关键设计。咱们逐个拆。

### 设计一：`stateSchema` 是你显式扩展状态的口子

如果你不传，内部状态就是“内置三件套”——定义在 `dist/agents/annotation.js` 里，核心是 `messages` 和 `jumpTo`，外加结构化输出场景的 `structuredResponse`：

```ts
// 简化示意：真实定义见 node_modules/langchain/dist/agents/annotation.js
const AgentState = new StateSchema({
  messages: MessagesValue,      // 消息通道，挂的是“追加 + 按 id 替换/删除”的 reducer
  jumpTo: new UntrackedValue(), // 中间件跳转指令，不落盘、不对外
});
// 另外，结构化输出场景下 output 里会多一个 structuredResponse 通道：
// output = new StateSchema({ messages: MessagesValue, ..., structuredResponse: new UntrackedValue() })
```

回忆 5.7 讲的 channel 和 reducer，这里每一个定义都有具体作用：

- `messages` 用 `MessagesValue`：**追加语义**，所以模型节点返回 `{ messages: [aiMessage] }` 不会把历史冲掉；同一个 id 的消息会替换、`RemoveMessage` 会删除。如果忘了这个 reducer（比如自己在 `stateSchema` 里又声明了一遍 `messages`），多轮对话第一步就崩了。
- `jumpTo` 用 `UntrackedValue`：它是中间件给条件边看的“临时指令”，不是持久业务数据，所以既不会进输入/输出 schema，也不会被当成状态值来回搬。
- `structuredResponse` 只加进 `outputFields`：用户输入里不允许填这个字段，它是模型/工具产出后写进去的“结论”，不是让你自己传的；而且它用 `UntrackedValue`，一个超步只允许写一次。

### 设计二：中间件的 `stateSchema` 会和你的一起合并

`applySchema` 的合并规则有两条，都很关键：

1. **顺序是“你的在前、中间件的在后”**，而写入时是 `if (!(key in stateFields))` 才写——也就是**先出现的赢**。所以同名冲突时，你的 `stateSchema` 覆盖中间件声明的同名字段（注意顺序别记反）。
2. **支持两种 schema**：Zod 对象（`z.object({...})`）和 LangGraph 的 `StateSchema`（可以带 `ReducedValue` 自定义 reducer）。走 Zod 时如果有 `reducer` 元信息，会被包成 `ReducedValue`，此时输入和输出可以用不同的 schema（`inputSchema` / `valueSchema`）。

这就是 5.6 里“计数器中间件”能工作的原因：中间件声明 `stateSchema: z.object({ model_calls: z.number().default(0) })`，`createAgent` 自动把 `model_calls` 合进最终状态里，你不需要手动改自己的 State 定义。顺便提醒一句：中间件 `stateSchema` 里的必填字段**必须给默认值**（`.default()` 或 `.optional()`），否则第一次 `invoke` 就会报“Middleware ... has required state fields that must be initialized”。

### 设计三：一个 State 变出三个 schema

仔细看 `createAgentState` 的返回值，是三个 schema，不是四个：

| 返回的 schema | 怎么来的 | 作用 |
| --- | --- | --- |
| `state`（内部完整状态） | 全部字段 | 节点之间传递的完整状态 |
| `input`（输入 schema） | 剔除了“私有字段”的字段 | `invoke()` 时允许你传哪些字段 |
| `output`（输出 schema） | 剔除了“私有字段”的字段，但补了 `structuredResponse` | `invoke()` 返回给你哪些字段 |

JS 版判断“私有”的方式很朴素：**字段名以下划线开头**（`_retry_count` 这种）就不进 input/output。于是：

- `structuredResponse` 只进 output：输出里有、输入里没有；
- 中间件里 `_` 开头的字段：输入输出都不露出来，只在图内部流转。

这就像是给同一份数据发了三张不同的“视图”：内部全看，入口看不见私有字段，出口也看不见私有字段。好处是接口干净——用户不需要（也不应该）知道中间件内部的计数器，但 `invoke()` 的返回值里也不该冒出一堆内部字段干扰调用方。

`StateGraph` 拿到这三套 schema 之后，图就同时具备了“内部状态长什么样”“入口允许什么”“出口输出什么”的完整定义。`contextSchema` 是作为 `context` 通道单独传给 `StateGraph` 的，所以图运行时能知道 `runtime.context` 是什么类型；它和 State 完全无关，这也是 5.5 说“Context 不进 checkpoint”的结构性原因。

## 手写版的 State 与 AgentState 对照

咱们把自己在手写循环里用的状态，和 `AgentState` 摆在一起看：

| 维度 | 手写循环 | `createAgent` 的 AgentState |
| --- | --- | --- |
| 状态形态 | 一个普通对象：`{ messages: [] }` | 一个 `StateSchema`：多通道，各自带 channel/reducer |
| 消息追加 | 手动 `messages.push(msg)` | 节点返回 `{ messages: [msg] }`，`MessagesValue` 自动追加 |
| 自定义字段 | 想加就加到外部的变量里 | 用 `z.object({...})` 或 `StateSchema` 声明后传 `stateSchema` |
| 流程控制 | `while` + `if`，状态在代码里 | `jumpTo` 字段 + 条件边，状态在图里 |
| 结构化结论 | 自己存个变量 | `structuredResponse` 字段（默认不出现在输入） |
| 持久化 | 自己把数组存库 | checkpointer 按 `thread_id` 存整个状态 |

看完这张表，你就明白为什么 5.5 要强调“什么放 messages、什么放 State、什么放 Context”：这不是风格问题，是这套 channel/reducer 机制的结构决定的。

## 本节小结

- Node 里没有现成的“取函数源码”工具，用 `createRequire(import.meta.url).resolve("langchain")` 定位包，再读 `dist/agents/ReactAgent.js`，重点看四类语句：参数校验、`filter/flatMap` 收集、`addNode/addEdge/addConditionalEdges`、最后的 `compile`。
- 入口先标准化：`model` 必填且不接受已绑工具的模型；字符串模型名留到节点执行时走 `initChatModel("provider:model")`；`systemPrompt` 经 `normalizeSystemPrompt` 转成独立于 messages 的 `SystemMessage`；结构化输出不预判策略，交给 `transformResponseFormat` 按模型能力选 `ProviderStrategy` 或 `ToolStrategy`（工具名默认 `extract-<n>`）。
- 工具分三类来源：用户工具（`ClientTool` 进 ToolNode、`ServerTool` 只绑给模型）、中间件自带工具、结构化输出工具；没有工具时图会退化成单节点，有 `wrapToolCall` 中间件则会强制建 `ToolNode`。
- 状态 schema 的合并顺序是“用户 `stateSchema` 在前、中间件 schema 在后”，同名时先出现的赢；`createAgentState` 产出内部状态、输入、输出三套 schema，`_` 前缀的字段视为私有、只在内图流传。
- `AgentState` 只有 `messages`（`MessagesValue` 追加语义）、`jumpTo`（私有临时跳转指令）、`structuredResponse`（结论，输入不可填）三个字段；理解了 channel 和 reducer，就不再觉得它是玄学。
