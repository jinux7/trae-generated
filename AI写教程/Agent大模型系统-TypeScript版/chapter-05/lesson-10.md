# 5.10 LangChain createAgent 源码（中）：Middleware 与图编译
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

上一节读到 `createAgent` 把工具收完、把状态 schema 合并完，源码接着就开始“create graph, add nodes”。接下来这一大段，就是整个工厂函数最核心的部分：**中间件怎么变成图上的节点和包装器，边怎么连，最后怎么编译**。

学完这一节，你脑子里应该能自动把任意一个中间件列表，翻译成一张图。这个能力在面试时非常加分——很多人只会说“中间件可以拦截”，你说得出来“它到底被编译成了什么”，档次不一样。

PS：以下基于 langchain 1.x（写作时版本 1.6.16，`node_modules/langchain/dist/agents/ReactAgent.js`）。源码细节会随版本变化，请以你本地安装的版本为准。

## 两类中间件，两种落地方式

先把结论放这儿，再去看代码：

| 中间件类型 | 钩子 | 在图上变成什么 |
| --- | --- | --- |
| 节点式 | `beforeAgent` / `beforeModel` / `afterModel` / `afterAgent` | **真实的图节点**，名字是 `{中间件名}.{钩子名}` |
| 包装式 | `wrapModelCall` / `wrapToolCall` | **不是节点**，而是被串成一条函数链，塞进 `model_request` 节点或 `ToolNode` 的内部 |

这个区别非常关键。它解释了你在 5.6 看到的现象：

- 为什么 `beforeModel` 每一轮循环都会重新执行？因为它是节点，`tools` 执行完的条件边指的是“第一个 `beforeModel` 节点”，而不是直接指 `model_request`；
- 为什么 `wrapModelCall` 看起来“包住了模型调用”却不在 `updates` 流里单独出现？因为它被合成一个大函数，在 `model_request` 节点的内部执行，你在流里只能看到 `model_request` 这一节点；
- 为什么“第一个注册的 wrap 最外层”？`AgentNode` 里组装包装链的循环是从数组末尾往前包的，源码注释写得很清楚：`Build composed handler from last to first so first middleware becomes outermost`。

## 先把包装器串起来

源码收集包装式钩子的时候，套路是这样的：

```ts
// 【简化源码】ReactAgent 构造函数 + AgentNode.#invokeModel
const wrapModelCallHookMiddleware = [];
for (const m of middleware) {
  // 节点式钩子建节点，包装式只登记，不进图
  if (m.wrapModelCall) wrapModelCallHookMiddleware.push(m);
}

// 交给 AgentNode 之后：从后往前包，构建嵌套的 handler 链
const wrapperMiddleware = this.#options.wrapModelCallHookMiddleware ?? [];
let wrappedHandler = baseHandler;                       // 最内层：真正调模型
for (let i = wrapperMiddleware.length - 1; i >= 0; i--) {
  const innerHandler = wrappedHandler;
  const m = wrapperMiddleware[i];
  wrappedHandler = async (request) => {
    // 每个中间件都能拿到自己的 state 切片和 runtime
    const stateSlice = m.stateSchema
      ? interopParse(toPartialZodObject(m.stateSchema), state)  // 只取自己声明的字段
      : {};
    const requestWithStateAndRuntime = {
      ...request,
      state: { ...stateSlice, messages: state.messages },
      runtime: Object.freeze({ context, store: config.store, configurable: config.configurable, signal: config.signal }),
    };
    return m.wrapModelCall!(requestWithStateAndRuntime, innerHandler);
  };
}
```

三件事：

1. **用“有没有这个属性”来判断中间件是否实现了钩子**。`createMiddleware({...})` 返回的是一个普通对象，没写的钩子就是 `undefined`，所以 `if (m.wrapModelCall)` 一句就够了——不用像面向对象的写法那样去跟基类的空实现比身份。
2. **JS 版没有给包装钩子自动包 `traceable`**：`wrapModelCall` 只在 `model_request` 节点的 run 之内执行，追踪面板上看到的是节点 span，看不到“某个中间件自己的 span”。想单独观测，自己用 `traceable` 包一层，或者在钩子里写日志。
3. **从后往前包 = 第一个注册的在最外层**。循环里 `innerHandler` 先指向 baseHandler，然后被前一个中间件包住，如此类推；等循环结束时，`wrappedHandler` 的最外层就是数组第一个元素。

各层中间件除了能改请求、能短路，还能顺带写状态：它们可以返回 `Command`。而模型节点自身的主输出也是一条 `Command`，所以返回值得按“一条主命令 + 若干中间件命令”来组装：

```ts
// 【简化源码】AgentNode.#run 的返回值
const commands = [];
if (aiMessage) commands.push(new Command({ update: { messages: [aiMessage] } }));  // ① 模型主输出
if (isCommand(response) && !collectedCommands.includes(response)) commands.push(response);
commands.push(...collectedCommands);   // ② 中间件返回的 Command，内层在前、外层在后
return commands;
```

注意注释里那句“外层赢”：当多个中间件的 Command 更新同一个非 reducer 字段时，后应用的（也就是外层的）覆盖前面的。而对于 `messages` 这种有 reducer 的字段，因为是逐条 Command 走 reducer，效果是“追加”，不会互相覆盖。

另外有个例外要记住：**结构化输出的场景不走 Command**。`structuredResponse` 用的是 `UntrackedValue`（一个超步只允许写一次），所以那条分支直接返回一个普通状态更新对象 `{ messages, structuredResponse }`，而不是 Command 列表。

`wrapToolCall` 的组装逻辑同理，用的函数叫 `chainToolCallHandlers`（`dist/agents/utils.js`），最后作为 `wrapToolCall:` 参数传进 `ToolNode` 的构造函数。区别是它只管工具的包装，而且 `ToolNode` 里的错误处理（`handleToolErrors`）会兜住包装器抛出的异常，把它转成错误 `ToolMessage`。

## 再把钩子节点连起来

接下来是源码里最长的一段：`addNode` 和 `addEdge`。它的策略是“先给每个实现了钩子的中间件建节点，再按规则连环”。

```ts
// 【简化源码】逐个中间件建节点
const nodeOptions = (m) => ({
  input: derivePrivateState(m.stateSchema),   // 节点能看到的输入状态（私有字段补成可选）
  tracePolicy: m.tracePolicy,
});

for (const m of middleware) {
  if (middlewareNames.has(m.name)) throw new Error(`Middleware ${m.name} is defined multiple times`);
  middlewareNames.add(m.name);

  if (m.beforeAgent) workflow.addNode(`${m.name}.before_agent`, new BeforeAgentNode(m), nodeOptions(m));
  if (m.beforeModel) workflow.addNode(`${m.name}.before_model`, new BeforeModelNode(m), nodeOptions(m));
  if (m.afterModel)  workflow.addNode(`${m.name}.after_model`,  new AfterModelNode(m),  nodeOptions(m));
  if (m.afterAgent)  workflow.addNode(`${m.name}.after_agent`,  new AfterAgentNode(m),  nodeOptions(m));
}

// 模型节点的名字是常量 AGENT_NODE_NAME = "model_request"
workflow.addNode(AGENT_NODE_NAME, this.#agentNode);
```

每个中间件节点类都只做一件事：把 `(state, runtime)` 传给你的钩子函数，再把返回值当成状态更新交给图；`nodeOptions.input` 用 `derivePrivateState`，是为了让节点能拿到自己 schema 声明的字段（`_` 开头的私有字段会被补成可选）。另外注意那句重名检查——两个中间件同名会直接抛错，这就是 5.6 里“每个实例要有唯一 name”的来源。

节点建完，开始选“几个关键位置”：

```ts
// 【简化源码】选入口、循环入口、出口
let entryNode;
if (beforeAgentNodes.length > 0) entryNode = beforeAgentNodes[0].name;        // 第一个 before_agent
else if (beforeModelNodes.length > 0) entryNode = beforeModelNodes[0].name;   // 否则第一个 before_model
else entryNode = AGENT_NODE_NAME;                                             // 否则直接是模型

// 每轮循环回到哪：第一个 before_model，没有就是模型本身
const loopEntryNode = beforeModelNodes.length > 0 ? beforeModelNodes[0].name : AGENT_NODE_NAME;

// 往哪出：最后一个 after_agent，没有就是 END
const exitNode = afterAgentNodes.length > 0 ? afterAgentNodes.at(-1).name : END;

workflow.addEdge(START, entryNode);
```

这几个名字起得极好，你最好记住（JS 版是三个变量，“循环出口”没有单独变量，见下）：

- `entryNode`：整张图从哪儿进，只跑一次；
- `loopEntryNode`：每次循环回到哪儿，**工具执行完就回这里**；
- `exitNode`：往哪儿出，只跑一次；
- 循环出口（有的实现里叫 `loop_exit_node`）：JS 版没单独存变量——**有 `afterModel` 时它是第一个 `afterModel` 节点，没有时就是 `model_request` 节点自己**，条件边挂在这个节点身上。

然后连边，规则是：

```text
START ──▶ entryNode
before_agent[0] ─▶ before_agent[1] ─▶ ... ─▶ loopEntryNode
before_model[0] ─▶ before_model[1] ─▶ ... ─▶ model_request
model_request ─▶ after_model[最后一个] ─▶ ... ─▶ after_model[第一个] ─▶ (条件边)
after_agent[最后一个] ─▶ ... ─▶ after_agent[第一个] ─▶ END
```

画成图，假设有两个中间件 M1、M2，都实现了全部四个钩子：

```text
                    ┌──────────────┐
                    │ before_agent │  M1 → M2（只跑一次）
                    └──────┬───────┘
                           ▼
   ┌────────────────────────────────────────────────┐
   │  M1.before_model → M2.before_model → model_request │  ← 循环入口 = M1.before_model
   │        ▲                                   │   │
   │        │                            M2.after_model
   │        │                                   ▼   │
   │        │                            M1.after_model  ← 循环出口（条件边从这里出发）
   │        │                                   │   │
   │        │            有 tool_calls           │   │
   │        │        ┌──────────────────────────┘   │
   │        │        ▼                              │
   │        │      tools ──(全执行完，默认)──────────┘   （回到 M1.before_model）
   │        │        │
   │        │        └──(returnDirect / 结构化输出)──▶ 出口
   │        │                                      │
   └────────┼──────────────────────────────────────┘
            │  无 tool_calls / jumpTo: "end"
            ▼
     M2.after_agent → M1.after_agent → END
```

注意 `afterModel` 的顺序：`model_request` 先连到**最后一个** `afterModel`，然后逐个往前，最后一个是第一个 `afterModel` 节点，条件边从这个“最外层”的 afterModel 出发。Emmmm，这里容易绕，你记住“前正后反”四个字就行：`before` 正序、`after` 反序，跟 5.6 的实测顺序完全一致。

还有一个小细节：源码里 `afterModel` 的链不是靠 `addConditionalEdges` 串的，而是直接 `workflow.addEdge(AGENT_NODE_NAME, lastAfterModelNode.name)`，再依次把 `M_i` 连到 `M_{i-1}`；而是否用条件边取决于 `getHookConstraint(hook)` 读到的 `canJumpTo`——**声明了就加条件边，没声明就用普通边**。这就是 5.6 里“不声明 `canJumpTo` 就不能跳转”的机制来源。

## 条件边：循环怎么转、怎么停

拼图的最后一块，是模型节点后面和 `tools` 后面的条件边。写作时版本里这段逻辑抽成了几个工厂方法（`#createModelRouter`、`#createAfterModelRouter`、`#createToolsRouter`）：

```ts
// 【简化源码】
if (hasToolsAvailable) {
  const toolReturnTarget = loopEntryNode;
  if (shouldReturnDirect.size > 0) {
    // 有 returnDirect 工具：工具节点后面才有“去出口”的可能
    workflow.addConditionalEdges(
      TOOLS_NODE_NAME,
      this.#createToolsRouter(shouldReturnDirect, exitNode, toolReturnTarget),
      [toolReturnTarget, exitNode],
    );
  } else {
    workflow.addEdge(TOOLS_NODE_NAME, toolReturnTarget);   // 默认：永远回循环入口
  }
}

// 有 after_model：模型先连最后一个 after_model，条件边在第一个 after_model 上
if (afterModelNodes.length > 0) workflow.addEdge(AGENT_NODE_NAME, afterModelNodes.at(-1).name);
// 没有 after_model：条件边直接挂在模型节点自己身上
else workflow.addConditionalEdges(AGENT_NODE_NAME, this.#createModelRouter(exitNode), destinations);
```

看 `#createModelRouter` 的决策顺序（5.12 还会细看）：

1. 最后一条消息不是 `AIMessage`，或者根本没有 `tool_calls` → 去出口（`exitNode`）；
2. 所有 `tool_calls` 的名字都以 `extract-` 开头（也就是只调了结构化输出工具）→ 去出口；
3. 其余情况：把“普通工具调用”逐个派发成 `new Send("tools", { lg_tool_call })`，每个调用是一个并行任务。

看 `#createAfterModelRouter`（有 `afterModel` 时用）：

1. 如果 state 里有 `jumpTo`，先按它跳（`end` / `model_request` / `tools`），跳转目标要过 `canJumpTo` 白名单；
2. 最后一条 `AIMessage` 没有 `tool_calls` → 去出口；
3. 有还没被回答的 `tool_calls`（按 `tool_call_id` 比对已有 `ToolMessage`）→ 逐个派发 `Send`；
4. 本轮已经产出了 `structuredResponse` 而模型没再调工具 → 回 `model_request` 收口；
5. 有 `tool_calls` 但全被回答了（人工审批里拒绝会生成人工的 ToolMessage）→ 回模型，让它看结果再说话。

看 `#createToolsRouter`：

1. 最后一条消息是 `ToolMessage`、名字在 `shouldReturnDirect` 里、而且 `status !== "error"` → 去出口（有 `responseFormat` 时先回模型收口）；
2. 其他情况 → 回 `loopEntryNode`（循环）。

这两段代码其实就是 5.4 那张图的文字版。你现在应该有种感觉：**所谓 Agent 执行引擎，真的就是“几个 if 加一条回边”**。

## 编译与收尾：checkpointer、store、默认 config

最后几行源码：

```ts
// 【简化源码】构造函数开头：默认 config
this.#defaultConfig = mergeConfigs(defaultConfig ?? {}, {
  metadata: { ls_integration: "<包内固定标记>" },   // 固定字符串，LangSmith 里能认出这是 createAgent 建的
  configurable: { ls_agent_type: "root" },
});
if (options.name) this.#defaultConfig = mergeConfigs(this.#defaultConfig, { metadata: { lc_agent_name: options.name } });

// 构造函数结尾：编译
const compileTransformers = [
  createToolCallTransformer([]),
  createSubagentTransformer([]),
  ...(options.middleware ?? []).flatMap((m) => m.streamTransformers ?? []),
  ...options.streamTransformers ?? [],
];

this.#graph = workflow.compile({
  checkpointer: options.checkpointer,
  store: options.store,
  name: options.name,
  description: options.description,
  transformers: compileTransformers,
});
// 静态默认 config 通过 withConfig 挂到图上（invoke 时再跟运行时 config 合并）
this.#graph = this.#graph.withConfig(toGraphDefaultConfig(this.#defaultConfig));
```

几个点解释一下：

- **`checkpointer` 和 `store` 是编译期注入的**，不是运行时你从外面塞的。所以“能不能持久化”在 `createAgent` 那一刻就定了，运行时的 `config` 只负责告诉它用哪个 `thread_id` 去存取。
- **JS 版没有 `interruptBefore` / `interruptAfter` 这两个参数**，也没有 `debug`、`cache`。图级中断在 JS 里统一走“工具/节点里调 `interrupt()`”这条路（依赖 checkpointer），而 `debug` 由 `LANGCHAIN_DEBUG` 之类的环境变量或 `streamMode: "debug"` 替代。
- **递归上限没有写死**：JS 版不设 `recursionLimit`，用的是 LangGraph 的默认值（25）。要放宽就在调用时传 `agent.invoke(input, { recursionLimit: 100 })`，或者创建后 `agent.withConfig({ recursionLimit: 100 })`。
- **`name` 会写进 metadata**（`lc_agent_name`），同时传给 `compile({ name })`，在子图场景下节点名和追踪里更好辨认。
- **`transformers` 那一堆跟流式事件有关**，写作时版本里相关参数已经标记为弃用。你看到代码里有 `createToolCallTransformer`、`createSubagentTransformer` 不用慌，它们不影响这一章的核心执行逻辑；新代码建议用 `config.writer` 配 `streamMode: "custom"` 自己写事件。

## 动手验证一下：把图打印出来

读完源码，最好的验证是打印图结构：

```ts
/** lesson-10-print-graph.ts */
import "dotenv/config";
import { createAgent, createMiddleware } from "langchain";
import { ChatOpenAI } from "@langchain/openai";
import { queryOrder } from "./tools";

const model = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: process.env.DEEPSEEK_API_KEY,
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0,
});

// 两个只挂节点式钩子的中间件，节点名会是 "A.before_model" / "A.after_model"
const tracer = (name: string) =>
  createMiddleware({
    name,
    beforeModel: () => undefined,
    afterModel: () => undefined,
  });

const agent = createAgent({ model, tools: [queryOrder], middleware: [tracer("A"), tracer("B")] });

const graph = agent.graph.getGraph();   // 编译后的图结构
console.log("节点：", Object.keys(graph.nodes));
console.log("边：");
for (const e of graph.edges) {
  console.log(`  ${e.source} -> ${e.target}`, e.conditional ? "（条件边）" : "");
}
```

你应该能看到 `__start__`、`A.before_model`、`B.before_model`、`model_request`、`B.after_model`、`A.after_model`、`tools`、`__end__` 这些节点，以及 `model_request → B.after_model → A.after_model` 的边顺序。如果节点名或边跟你预想的不一样，多半是版本差异——这时别怀疑自己的理解，去 `dist/agents/ReactAgent.js` 里对一下这一节讲的几个位置变量。

## 版本差异提醒

这一节的内容在 langchain 1.x 的早期版本里和 1.6 有几处不同，你读源码时以这三个特征判断你手上是哪一版：

1. 有没有 `jumpTo` / `canJumpTo` / `parseJumpToTarget`：有的话，说明中间件跳转已经做成条件边了；
2. `tools → model_request` 的边用的是普通的条件函数，还是 `new Send("tools", { lg_tool_call })` 逐调用派发：后者是较新的实现（`version: "v2"`，默认），支持并行工具调用和 HITL；`version: "v1"` 会把整条消息丢给 ToolNode 自己在内部 `Promise.all`；
3. `wrapModelCall` 返回的 `Command` 是怎么收集的：新版用 `collectedCommands` 数组攒起来、最后统一塞进模型节点返回值。

不管哪一版，“节点式钩子变节点、包装式钩子串成链、几个关键位置定入口出口、最后 `compile(...)` 再用 `withConfig` 挂默认配置”这个骨架是不变的。抓住骨架，细节随版本调整就好。

## 本节小结

- 节点式钩子（`beforeAgent`/`beforeModel`/`afterModel`/`afterAgent`）会变成名字为 `{中间件名}.{钩子名}` 的真实图节点；包装式钩子（`wrapModelCall`/`wrapToolCall`）不在图上单独出现，而是被串成嵌套的函数链塞进 `model_request` 节点或 `ToolNode`。
- 包装链从数组末尾往前包，第一个 wrap 成为最外层；各层返回的 `Command` 被 `collectedCommands` 收集，和模型主输出一起作为 model 节点的返回值（数组），冲突时外层赢、`messages` 走追加；结构化输出场景例外，直接返回 `{ messages, structuredResponse }`。
- 关键位置变量决定图的路由：`entryNode`（第一个 beforeAgent 优先）、`loopEntryNode`（第一个 beforeModel 优先）、`exitNode`（最后一个 afterAgent 优先）；循环出口在 JS 版由第一个 `afterModel` 节点或 `model_request` 自己承担，记住“前正后反”。
- 条件边函数决定了循环：`model_request → tools/END` 看 `jumpTo`、`tool_calls`、`extract-` 前缀和待执行调用；`tools → loopEntryNode/END` 看 `returnDirect` 和结构化输出。有 `canJumpTo` 才加条件边，否则只有普通边。
- checkpointer、store、name、description、transformers 都在 `compile({...})` 时注入；`ls_integration` / `lc_agent_name` 这些 metadata 和 `recursionLimit` 通过 `withConfig` 设上；JS 版没暴露图级中断参数，也没有写死 9999 的递归上限。
