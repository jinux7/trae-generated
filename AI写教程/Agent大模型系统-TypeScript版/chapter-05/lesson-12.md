# 5.12 LangChain createAgent 源码：ToolNode 与工具执行循环
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

模型说“我要调 `query_order`”，这句话到数据库真的被查了一遍，中间发生了什么？

咱们手写循环的时候，这一步就是三行代码：取 `tool_calls`、找到工具、`invoke(args)`，然后拼一条消息塞回去。到了 `createAgent` 里，这三行变成了 `ToolNode` 这个类，源码在 `node_modules/langchain/dist/agents/nodes/ToolNode.js`（导入方式是 `import { ToolNode } from "langchain"`），写作时版本有 380 行左右。

别被行数吓到。它的大部分代码在处理三类“脏活”：**运行时注入、错误处理、返回格式归一化**。核心的执行路径其实和手写版一一对应。这一节咱们就按“一次工具调用从进入 ToolNode 到返回 ToolMessage”的顺序走一遍，最后和 4.2 的手写循环逐行对照。

PS：以下基于 langchain 1.x（写作时版本 1.6.16，`dist/agents/nodes/ToolNode.js`）。源码细节随版本变化，请以你本地安装的版本为准。

## 先看它怎么被“叫起来”

上一节说过，模型节点的条件边在有工具调用时，返回的不是一个节点名，而是一组 `Send`：

```ts
// ReactAgent.js 里的 #createAfterModelRouter（简化）
// 先算出“还没被回答”的调用
const toolMessages = messages.filter((m) => ToolMessage.isInstance(m));
const answeredIds = new Set(toolMessages.map((m) => m.tool_call_id));
const pendingToolCalls = lastAiMessage?.tool_calls?.filter((call) => !answeredIds.has(call.id));

if (pendingToolCalls && pendingToolCalls.length > 0) {
  // 默认 v2：每个待执行调用一个 Send 任务；结构化输出工具不派发
  return pendingToolCalls
    .filter((call) => !call.name.startsWith("extract-"))
    .map((call) => new Send(TOOLS_NODE_NAME, { lg_tool_call: call }));
}
```

这句话信息量很大，咱们拆开来说。

**第一，每个待执行的调用是一个独立的 `Send` 任务。** 模型一次要调三个工具，就是三个任务并发跑，不是排着队一个个跑。这就是“并行工具调用”的实现方式——不是 `ToolNode` 自己开的线程池，而是 LangGraph 的 `Send` 调度。

**第二，“待执行”的判断是 `id` 还没被回答。** 如果某次调用已经有对应的 `ToolMessage`（比如人工审批中间件已经替它生成了“拒绝”的 `ToolMessage`），它就不会再被派发。所以 5.6 里的权限拦截返回 `ToolMessage` 之后，是**不会**再真去执行工具的——因为拦截发生在 `wrapToolCall` 里，handler 没被调用，而审批类中间件则在更早的地方就填好了结果。注意版本差异：走 `afterModel` 分支时会显式按 `tool_call_id` 过滤；没有 `afterModel` 时，`#createModelRouter` 只过滤 `extract-` 结构化工具调用。

**第三，结构化输出工具被排除在外。** 名字以 `extract-` 开头的调用不会进 `tools` 节点，它们在模型节点里被直接解析成 `structuredResponse`。

**第四，`Send` 里的载荷只有 `{ lg_tool_call }`，没有整个 state。** 这是较新版本的优化：以前会把整个 state 塞进 `Send`，消息一多载荷就爆炸；现在 ToolNode 在真正执行时，再通过 `config.configurable.__pregel_read` 从 channel 里把 state 读出来（构造函数里传的 `stateKeys` 就是读哪几个 key）。

## ToolNode 内部：从 `run` 到一次执行

### 入口：`run`

`ToolNode` 继承自 `RunnableCallable`，节点函数就是 `run`。它们做四件事：

```ts
// 【简化源码】ToolNode.run
async run(state, config) {
  let outputs;

  if (isSendInput(state)) {
    // ① Send 派发来的紧凑载荷：{ lg_tool_call, ...可能被展开的 state }
    let toolState = state;
    if (Object.keys(state).length === 0 && this.options?.stateKeys) {
      const read = config.configurable?.__pregel_read;   // 由 LangGraph 注入的读状态回调
      toolState = read(this.options.stateKeys, true);     // 从 channel 里把 state 读回来
    }
    outputs = [await this.runTool(state.lg_tool_call, config, toolState)];
  } else {
    // ② 普通图状态或消息数组：自己扫最后一条 AIMessage
    const messages = Array.isArray(state) ? state : state.messages;
    const answered = new Set(
      messages.filter((m) => m.getType() === "tool").map((m) => m.tool_call_id),
    );
    const aiMessage = [...messages].reverse().find((m) => AIMessage.isInstance(m));

    outputs = await Promise.all(
      aiMessage.tool_calls
        .filter((call) => call.id == null || !answered.has(call.id))   // 已答过的跳过
        .map((call) => this.runTool(call, config, state)),
    );
  }

  // ③ 无 Command：消息数组输入还回数组，状态输入包成 { messages }
  if (!outputs.some(isCommand)) return Array.isArray(state) ? outputs : { messages: outputs };
  return this.#combineCommands(outputs, state);                 // ④ 有 Command：逐项展开
}
```

注意几个点：

- **`run` 要吃掉两种输入形态**：`Send` 派发来的 `{ lg_tool_call }` 紧凑载荷，以及带 `messages` 的普通状态（或者直接一个消息数组）。这就是为什么你单测 ToolNode 时传 `{ messages: [...] }` 或直接传消息数组都能跑。
- **每个调用单独构造一个 `runtime`**。这是 5.5 里工具能拿到 `runtime.context`、`runtime.state`、`runtime.configurable`、`runtime.store` 的地方；`toolCall.id` 还会被塞进 config 的 metadata（`lc_tool_call_id`），追踪时能对上具体是哪次调用。
- **并行在这一层也有**：`Promise.all` 一次把所有待执行调用发出去。虽然 `createAgent` 已经用 `Send` 把每个调用拆开了，但如果你单独用 ToolNode、一次传给它多个调用，它自己也会并行。
- **`#combineCommands` 只是讲课用的名字**：真实源码里收尾这段 Command 合并逻辑是内联写在 `run` 末尾的，没有单独的方法名，你按这一节的思路去 `dist/agents/nodes/ToolNode.js` 末尾就能对上号。

### 单个调用：`runTool` 与包装器

```ts
// 【简化源码】ToolNode.runTool
async runTool(call, nodeConfig, state) {
  const config = mergeConfigs(nodeConfig, { metadata: { lc_tool_call_id: call.id } });
  const runtime = {
    context: config.context, store: config.store, configurable: config.configurable,
    writer: config.writer, interrupt: config.interrupt, signal: config.signal,
  };

  const registeredTool = this.tools.find((t) => t.name === call.name);   // 未注册就是 undefined
  const request = { toolCall: call, tool: registeredTool, state, runtime };

  if (this.wrapToolCall) {
    try {
      return await this.wrapToolCall(request, baseHandler);              // 走中间件链
    } catch (e) {
      return this.#handleError(e, call, true);                          // 中间件抛的错
    }
  }

  if (!registeredTool) {
    // 没中间件又没这个工具：给一条“工具不存在”的错误消息，而不是抛异常
    return new ToolMessage({
      content: getInvalidToolError(call.name, this.tools.map((t) => t.name)),
      tool_call_id: call.id, name: call.name, status: "error",
    });
  }
  return baseHandler(request);
}
```

重点看这几个行为：

1. **`tool` 允许是 `undefined`**。未注册的工具名不会在查找阶段就报错，而是把 `tool: undefined` 放进请求交给包装器。这样做是为了让 `wrapToolCall` 中间件能“接住”动态工具——源码注释写得很清楚：中间件可以在 `wrapToolCall` 里用 `request.tool` 覆盖实现，自己执行、自己返回结果。
2. **包装器拿到 `handler` 回调**，调几次都行。调一次是正常执行，调多次是重试，一次不调是短路。每次调用是独立的、无状态的（`baseHandler` 每次都从请求重新算）。
3. **包装器抛异常会被 `#handleError` 兜住**，转成 `status: "error"` 的 `ToolMessage` 返回。但**图中断（`isGraphInterrupt`，比如工具里调 `interrupt()`）和 drain（`isGraphDrained`）永远往上抛**，不会被吞掉——不然人工审核就废了。

### 真正执行：`baseHandler` 的五个动作

```ts
// 【简化源码】baseHandler
const tool = request.tool ?? this.tools.find((t) => t.name === request.toolCall.name);

// 1) 工具不存在 → 错误 ToolMessage（列出可用工具名）
if (tool === undefined) return new ToolMessage({ content: getInvalidToolError(...), status: "error", ... });

try {
  // 2) 执行：把整个 tool_call 扩进参数，config 里塞运行时信息
  const output = await tool.invoke(
    { ...toolCall, type: "tool_call" },
    { ...config, config, toolCallId: toolCall.id, state, signal },
  );

  // 3) 已经是 ToolMessage / Command 就原样返回
  if (ToolMessage.isInstance(output) || isCommand(output)) return output;

  // 4) 其他类型统一包成 ToolMessage（字符串直接用，对象 JSON 序列化）
  return new ToolMessage({
    name: tool.name,
    content: typeof output === "string" ? output : JSON.stringify(output),
    tool_call_id: toolCall.id,
  });
} catch (e) {
  // 5) 参数校验失败（Zod 解析没过）→ 包装成 ToolInvocationError 交给上层错误处理
  if (e instanceof ToolInputParsingException) throw new ToolInvocationError(e, toolCall);
  throw e;
}
```

逐个说。

**第 1 步：工具名不存在。** 返回一条错误 `ToolMessage`，内容模板里列出“你请求的工具不存在，可用工具有：a, b, c”。这比抛异常好得多：模型看到可用工具列表，下一轮就能改对。

**第 2 步：执行，同时把运行时信息从参数通道里摘出来。** 这是 JS 版和“参数注入式”实现最大的结构差异，也是安全性的来源：

- 有的实现会把运行时信息当成“注入参数”塞进工具入参：先查工具声明了哪些注入字段，再从 `args` 里把这些名字剥掉、填回可信值；
- **JS 版没有参数注入这一步**，因为运行时对象根本不走 `args`——它是作为 `invoke` 的**第二个参数**（config）传进去的，工具函数拿到的是 `(input, runtime)` 两个参数。模型能看到、能伪造的只有 `input`；
- 那模型硬要在 `args` 里塞一个 `runtime` 或者 `user_id` 呢？`tool()` 用 Zod schema 校验入参，schema 里没声明的字段会被剥掉（默认 strip 行为），所以那些字段到不了工具函数里。

结论和 5.5 一样：**注入参数是模型碰不到的**，只是 JS 版靠“通道分离 + schema 校验”实现，而不是靠“剥名字再填值”。这就是那句“框架在底层兜了一道”的出处。

**第 3 步：`tool.invoke({ ...toolCall, type: "tool_call" }, config)`。** 注意传的是完整调用对象（带 `id` 和 `type`），这样工具内部如果需要本次调用 id 也能拿到。返回 `ToolMessage` 或 `Command` 就原样往上传。

**第 4 步：返回格式归一化。** 只有三种返回值被认可：

| 工具返回 | 后果 |
| --- | --- |
| 字符串 / 对象 / 数组（普通数据） | 字符串直接当 `ToolMessage.content`；其他内容 `JSON.stringify` 后作为 `content` |
| `ToolMessage` | 直接使用，不改内容 |
| `Command` | 原样返回给图，由 LangGraph 处理状态更新和跳转 |
| 其他奇怪类型（比如函数、类实例） | 会被 `JSON.stringify` 成不完整内容或直接报错，别这么写 |

**第 5 步：参数校验失败。** Zod 校验没过会抛 `ToolInputParsingException`，这里把它包装成 `ToolInvocationError` 再交给统一的错误处理，最终变成一条 `status: "error"` 的 `ToolMessage`，内容类似“调用 query_order 时参数错误：order_id 应为字符串……请修正后重试”。模型拿到这个反馈，往往下一轮就能传对。

为什么 `Command` 必须自带一条 `ToolMessage`？因为 `Command` 是“工具主动更新状态并跳转”的用法（比如工具查出高风险标记，直接 `new Command({ update: { risk_level: "high", messages: [toolMessage] }, goto: "human_review" })`）。但模型那边的调用也必须被“回答”，否则历史不合法。所以你自己造 `Command` 时，一定记得把 `ToolMessage` 一起放进 `update.messages`。

### 汇总：Command 与 ToolMessage 怎么混排

```ts
// 【简化源码】ToolNode.run 的收尾
if (!outputs.some(isCommand)) return { messages: outputs };   // 全是 ToolMessage：直接交回去

const combinedOutputs = [];
let parentCommand = null;
for (const output of outputs) {
  if (isCommand(output)) {
    // 子图往父图抛的一组 Send：合并成一条 parent command
    if (output.graph === Command.PARENT && Array.isArray(output.goto) && output.goto.every((s) => s instanceof Send)) {
      if (parentCommand) parentCommand.goto.push(...output.goto);
      else parentCommand = new Command({ graph: Command.PARENT, goto: output.goto });
    } else combinedOutputs.push(output);
  } else combinedOutputs.push({ messages: [output] });
}
if (parentCommand) combinedOutputs.push(parentCommand);
return combinedOutputs;
```

没有 `Command` 时，它就把所有 `ToolMessage` 放进 `{ messages: [...] }` 返回，由 `messages` 通道的 reducer 追加进状态。有 `Command` 时，它返回一个混合列表，LangGraph 会逐个处理（`Command` 的 update 写状态、goto 跳转；普通 `ToolMessage` 包成 `{ messages: [...] }` 写 messages）。

`Command({ graph: Command.PARENT, goto: [Send, ...] })` 的合并是给子图 / 多 Agent 用的：子 Agent 的工具可以把一组 `Send` 往上抛给父图，实现“交接到父图里的别的节点”。这部分属于多 Agent 编排的内容，知道有这个机制就行。

## 回到模型：`tools` 之后怎么走

执行完所有工具，条件边 `#createToolsRouter` 决定下一步：

```ts
// 【简化源码】ReactAgent.#createToolsRouter
(state) => {
  const messages = state.messages;
  const lastMessage = messages[messages.length - 1];
  // 最后一个工具是 returnDirect 且没报错 → 出口（有结构化输出要求时先回模型收口）
  if (
    ToolMessage.isInstance(lastMessage) &&
    lastMessage.name &&
    lastMessage.status !== "error" &&
    shouldReturnDirect.has(lastMessage.name)
  ) {
    return this.options.responseFormat ? toolReturnTarget : exitNode;
  }
  return toolReturnTarget;   // 默认：回 loopEntryNode，让模型消化结果
}
```

默认情况下回 `loopEntryNode`（通常是第一个 `beforeModel` 节点，没有就是 `model_request`），于是新一轮循环开始：中间件重新走一遍，模型重新看完整历史（包括刚追加的 `ToolMessage`），决定还要不要继续调工具，或者直接回答。

## 和 4.2 手写循环逐步对照

把咱们手写的老版本循环摆在旁边，一行一行对：

| 步骤 | 手写循环（4.2） | ToolNode + 图 |
| --- | --- | --- |
| 1. 拿到要调用的工具 | `for (const call of aiMsg.tool_calls)` | `new Send("tools", { lg_tool_call })` 逐调用派发，由 LangGraph 并行调度 |
| 2. 查工具函数 | `TOOLS.find((t) => t.name === call.name)` | `this.tools.find(...)`，找不到不崩而是回错误消息 |
| 3. 参数校验 | 自己写 try/catch 或不管，错了就崩 | `tool()` 的 Zod schema 校验，失败转错误 `ToolMessage` 给模型重试 |
| 4. 执行 | `await tool.invoke(call.args)` | `tool.invoke({ ...toolCall, type: "tool_call" }, config)`，支持同步/异步、`Promise.all` |
| 5. 包装结果 | `new ToolMessage({ content: String(result), tool_call_id, name })` | `content: typeof output === "string" ? output : JSON.stringify(output)`，并校验 `Command` |
| 6. 异常处理 | 整个程序挂掉 | 默认 `handleToolErrors` 捕获异常 → `status: "error"` 的 `ToolMessage` |
| 7. 写回状态 | `messages.push(toolMsg)` | 返回 `{ messages: [...] }`，走 `messages` 通道 reducer 追加 |
| 8. 回到模型 | `while (true)` 下一轮 | 条件边 `tools → loopEntryNode`，循环由图的边驱动 |
| 9. 提前结束 | 自己写 `if` 判断 | 工具 `returnDirect: true`，条件边直接去出口 |
| 10. 人工审批 | 自己搞状态机 | 工具或中间件 `interrupt()` + `Command`，checkpointer 断点恢复 |

看完这张表，你应该对“手写循环 → 框架循环”的映射没有任何疑问了。框架没干什么玄学，它只是把你在生产环境迟早要写的十件事，一件不少地提前写好了，而且写得更健壮。

## 用 `wrapToolCall` 拦截：一个重试的例子

5.6 写过权限拦截和结果裁剪，这里再补一个“重试 + 审计”的例子，让你看到包装器拿到 `handler` 之后的完整能力：

```ts
import { createMiddleware } from "langchain";
import { ToolMessage } from "@langchain/core/messages";
import type { UserContext } from "./context";

const retryAndAuditTool = (maxAttempts = 2) =>
  createMiddleware({
    name: "RetryAndAuditTool",
    wrapToolCall: async (request, handler) => {
      const name = request.toolCall.name;
      const ctx = request.runtime.context as UserContext;
      let lastResult: Awaited<ReturnType<typeof handler>> | undefined;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const result = await handler(request);
          const ok = !(result instanceof ToolMessage && result.status === "error");
          console.log(`[audit] ${name} 第 ${attempt} 次执行，成功=${ok}，用户=${ctx.user_id}`);
          if (ok) return result;
          lastResult = result;
        } catch (error) {
          // 包装器里也可以兜异常
          console.log(`[audit] ${name} 第 ${attempt} 次抛异常：${String(error)}，用户=${ctx.user_id}`);
          if (attempt === maxAttempts) {
            return new ToolMessage({
              content: `工具 ${name} 暂时不可用，请稍后重试。`,
              tool_call_id: request.toolCall.id ?? "",
              name,
              status: "error",
            });
          }
        }
      }
      return lastResult ?? new ToolMessage({
        content: `工具 ${name} 多次重试仍失败。`,
        tool_call_id: request.toolCall.id ?? "",
        name,
        status: "error",
      });
    },
  });
```

这里有三个知识点：

1. **`handler` 可以被调用多次**，每次执行都是独立的；
2. **成功与否要看 `ToolMessage.status`**，`status: "error"` 说明工具内部报错被兜住了（没抛出来），所以“捕获异常”和“检查 status”两种判断都要有；
3. **最终一定要返回 `ToolMessage` 或 `Command`**，不能返回 `undefined`，否则 ToolNode 会校验失败（`Invalid response from "wrapToolCall" ...`）。

还有一点：如果你在 `wrapToolCall` 里自己构造了要返回的 `ToolMessage`，**`tool_call_id` 必须用 `request.toolCall.id`**，`name` 用 `request.toolCall.name`。这两个字段错了，模型会认为这一轮工具结果缺失，最轻是重复调用，最重是接口直接报错（JS 版不会帮你补）。

## 本节小结

- 模型的待执行工具调用由 `new Send("tools", { lg_tool_call })` 逐个派发，每个调用是一个并行任务；已有人工审批 `ToolMessage` 回答过的调用和 `extract-` 开头的结构化输出工具不会被派发。
- `ToolNode.run` 解析两种输入形态（`Send` 紧凑载荷 / `messages` 状态）、为每个调用构造 `runtime`（提供 `context`/`store`/`configurable`/`writer`/`interrupt`，并把 `tool_call_id` 写进 metadata）、用 `Promise.all` 并行执行、最后汇总成 `{ messages: [...] }` 或混合了 `Command` 的列表。
- 单个调用经过 `runTool`（构建 `{ toolCall, tool, state, runtime }`，交给 `wrapToolCall` 包装链）→ `baseHandler`（工具查找 → `invoke` 执行 → `ToolInputParsingException` 转 `ToolInvocationError` → 返回格式归一化）。
- 安全靠“通道分离 + schema 校验”：运行时对象走 `invoke` 第二个参数，不在 `args` 里；模型塞进来的多余字段被 Zod 剥掉。JS 版没有“把注入参数从 args 里剥掉再填回”这一套处理，因为那些值根本不经过 args。
- 错误处理很关键：工具不存在、参数校验失败、工具抛异常，默认都会变成 `status: "error"` 的 `ToolMessage` 回给模型让它重试，而不是让程序崩溃；图中断（`isGraphInterrupt`）和 drain 永远向上传播。
- 返回 `Command` 的工具必须自带一条匹配本次 `tool_call_id` 的 `ToolMessage`；执行完默认回到 `loopEntryNode` 继续循环，除非工具 `returnDirect: true` 或成功执行了结构化输出工具。
- 与 4.2 手写循环一一对应，只是框架把运行时注入、校验、错误处理、并行、状态回写这十件事都提前做扎实了。
