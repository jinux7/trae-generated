# 5.11 LangChain createAgent 源码：模型调用与 Middleware 执行
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

前两节咱们把图搭好了。现在图已经能跑，就以 `model` 节点为起点，跟着一次模型调用从头走到尾。

你可能会以为 `model` 节点就是一句 `model.invoke(messages)`。翻开源码你会发现，光是“调一次模型”这件事，它干了七件事：修坏的工具调用、构造请求、判断要不要走中间件、决定结构化输出策略、绑定工具、拼系统提示、处理模型输出。这一节咱们按执行顺序逐个看，最后写一段能跑的自定义中间件，把真实的执行顺序打印出来验证。

PS：以下基于 langchain 1.x（写作时版本 1.7.1，`langchain/agents/factory.py` 的 `model_node` 与 `_execute_model_sync`）。

## 全景：一次模型调用的调用栈

先看全景图，心里有个数：

```text
model_node(state, runtime)
 │
 ├── 1. _patch_invalid_tool_calls(state["messages"])      修坏掉的工具调用
 ├── 2. ModelRequest(model, tools, system_message,       打包这一次请求
 │                  response_format, messages, state, runtime)
 ├── 3. 有没有 wrap_model_call 中间件？
 │      ├─ 没有 ─▶ _execute_model_sync(request)
 │      └─ 有   ─▶ wrap_model_call_handler(request, _execute_model_sync)
 │                   ├── M1.wrap_model_call（最外层）
 │                   │    └── M2.wrap_model_call
 │                   │         └── _execute_model_sync
 │                   │              ├── _get_bound_model(request)   选策略 + 绑工具
 │                   │              ├── 拼 system_message
 │                   │              ├── model_.invoke(messages)     真正调用
 │                   │              └── _handle_model_output(...)   解析结构化输出
 │                   │         ◀── 返回 ModelResponse
 │                   │    ◀── 返回 ModelResponse / ExtendedModelResponse
 │                   └── 汇总成 _ComposedExtendedModelResponse(model_response, commands)
 ├── 4. _build_commands(model_response, middleware_commands, ...)   组装要写回的 Command
 └── return [Command(update={"messages": [...]}), ...]
```

注意第 4 步：**`model` 节点的返回值是 `list[Command]`，不是 dict**。因为中间件的 `ExtendedModelResponse` 也可能携带 `Command`，多个 Command 一起返回，由 LangGraph 逐个走 reducer 应用。

## 第 1 步：先修坏掉的消息

```python
messages = _patch_invalid_tool_calls(state["messages"])
```

为什么要修？模型偶尔会输出“不合法的工具调用”，比如参数 JSON 被截断、缺少工具名。这些会落在 `AIMessage.invalid_tool_calls` 里，而不是正常的 `tool_calls`。如果就这么发给模型供应商，很多接口会直接报 400（因为“你说要调工具，怎么后面没有对应的工具结果”）。

`_patch_invalid_tool_calls` 的做法是：扫一遍历史，凡是某个 `invalid_tool_calls` 的 id 还没有对应 `ToolMessage` 的，就补一条状态为 `error` 的 `ToolMessage`，内容大意是“这个调用参数格式错误或已截断，未能执行”。

这也解释了 5.5 为什么说 `ToolMessage` 的 `tool_call_id` 一个都不能错——模型的请求对“调用与结果”的配对要求很严格，缺一条它就拒绝回答。

补完之后，如果消息列表真的变了，`_build_commands` 会传入 `repaired_messages`，此时 model 节点会返回一个带 `RemoveMessage(id=REMOVE_ALL_MESSAGES)` 的命令，先把消息通道清空再写回修补后的历史加新回复。这是写作时版本的一个防重复机制：避免修补出来的工具消息在下一轮又被追加一遍。

## 第 2 步：打包 `ModelRequest`

```python
request = ModelRequest(
    model=model,
    tools=default_tools,
    system_message=system_message,
    response_format=initial_response_format,
    messages=messages,
    tool_choice=None,
    state=state,
    runtime=runtime,
)
```

这里有两件事得记牢：

**一、`messages` 里不含系统消息。** 系统消息单独放在 `system_message`，直到真正调模型时才拼到最前面。所以你在 `wrap_model_call` 里看到的 `request.messages` 是不带系统提示的；要改系统提示，改 `request.system_message`（用 `request.override(...)`）。`@dynamic_prompt` 就是这么干的。

**二、`default_tools` 是“初始的可见工具列表”。** 它来自 `ToolNode` 里转换好的 `BaseTool` 加上供应商内置工具（dict）。中间件可以在 `wrap_model_call` 里 `request.override(tools=[...])` 来过滤它，从而实现“按用户权限动态暴露工具”：比如普通客服只给 `query_order`，管理员才给 `create_refund`。

注意，这里有个源码层面的校验：`_get_bound_model` 里检查 `request.tools` 时，只看客户端工具在不在 `ToolNode` 里，如果不在且**没有** `wrap_tool_call` 中间件，就会抛错（就是那段很长的 `DYNAMIC_TOOL_ERROR_TEMPLATE`）。所以“动态暴露工具”请用**过滤已有工具**的方式（`request.tools` 里挑子集），不要凭空造一个新的 `BaseTool` 塞进去，除非你在 `wrap_tool_call` 里自己执行它。

## 第 3 步：`wrap_model_call` 的洋葱顺序

如果没有任何 `wrap_model_call`，`model_node` 直接调 `_execute_model_sync(request)`。

如果有，就调 `wrap_model_call_handler(request, _execute_model_sync)`。这个 handler 是 5.10 讲的 `_chain_model_call_handlers` 组合出来的函数：列表第一个中间件在最外层。

举个具体的例子，中间件列表是 `[M1, M2, M3]`，执行顺序是：

```text
M1 的处理器开始执行
  └─ 调 handler(request)  → 实际上是 M2
       └─ M2 开始
            └─ 调 handler(request) → 实际上是 M3
                 └─ M3 开始
                      └─ 调 handler(request) → 其实是 _execute_model_sync
                           └─ 调模型，返回 ModelResponse
                 ◀─ M3 拿到响应，可以改、可以重试、可以短路
            ◀─ M2 拿到响应
       ◀─ M1 拿到响应
最终返回（model_response + 各层 commands）
```

所以你在 M1 里能做的事最“全局”：它能决定“后面所有层加模型这次到底跑不跑”——比如发现缓存命中，直接返回 `ModelResponse(...)`，不调 handler，连模型 API 都不会发。而 M3 最靠近模型，适合做“请求参数的最后一道修改”或“模型报错的第一次重试”。

还要注意两点：

- **返回 `AIMessage` 是允许的**：`_normalize_to_model_response` 会自动把它包装成 `ModelResponse(result=[ai_message])`；
- **返回 `ExtendedModelResponse(model_response=..., command=...)`** 可以顺带写状态，最终由 `_build_commands` 放到 model 节点的返回值里。多个中间件的 Command 是“内层在前、外层在后”，`messages` 走追加，其他字段外层覆盖内层。

## `_execute_model_sync` 内部：绑定模型和解析输出

这是“真正碰模型”的地方，代码不长，但信息密度高：

```python
# 【简化源码】
model_, effective_response_format = _get_bound_model(request)

messages = request.messages
if request.system_message:
    messages = [request.system_message, *messages]

output = model_.invoke(messages)
if name:
    output.name = name

handled = _handle_model_output(output, effective_response_format)
return ModelResponse(result=handled["messages"],
                     structured_response=handled.get("structured_response"))
```

### `_get_bound_model`：三种策略怎么选

这是这一段最值得看的地方。它做四件事：

1. **校验工具**（前面说的那个检查）；
2. **确定结构化输出策略**：如果 `response_format` 是 `AutoStrategy`，就看 `_supports_provider_strategy(request.model, tools=request.tools)`。支持原生结构化输出的模型（比如 OpenAI 系列）走 `ProviderStrategy`；不支持的就走 `ToolStrategy`（把 schema 包装成一个工具）。如果是你显式传的 `ToolStrategy` / `ProviderStrategy`，它不改；
3. **把结构化工具加进 `final_tools`**：`ToolStrategy` 情况下，把预先建好的结构化输出工具（`OutputToolBinding.tool`）追加到工具列表末尾；
4. **`bind_tools`**：把工具、`tool_choice`、`model_settings` 一起绑到模型上，返回一个“每调用一次都会带着这些工具声明”的模型对象。

注意一个小细节：`ToolStrategy` 时 `tool_choice = "any" if structured_output_tools else request.tool_choice`，也就是**强制模型必须调某个工具**。这是为了让结构化输出的调用稳定发生——否则模型可能光回一段文字，你的 `structured_response` 就永远是 `None`。

还有一个细节在 `ProviderStrategy` 分支里：对 OpenAI 兼容模型（`_is_openai_compatible_model`）会额外塞 `strict=True`，这是兼容旧版本 `langchain-openai` 的做法。你用的是 DeepSeek 这种兼容接口，一般会走到 `ToolStrategy`，所以不用太在意，但看到 `strict` 这个词时知道它从哪来的就行。

### 拼系统提示，然后调用

`if request.system_message: messages = [request.system_message, *messages]` 这一行就是“系统提示永远在最前面”的兑现。之后 `model_.invoke(messages)` 发请求。如果 `create_agent` 时传了 `name`，还会给输出消息打个 `output.name = name`，方便多 Agent 场景区分是谁说的。

### `_handle_model_output`：结构化输出的三种结局

这段代码把模型输出分成几种情况处理：

**情况 A：`ProviderStrategy`**。模型原生返回了结构化内容，就解析成 schema 对象，返回 `{"messages": [output], "structured_response": parsed}`；解析失败抛 `StructuredOutputValidationError`。

**情况 B：`ToolStrategy` 且模型调了结构化工具**。它会从 `output.tool_calls` 里挑出名字属于 `structured_output_tools` 的调用：

- 调了一个：拿 `args` 去解析，成功则返回 `{"messages": [output, ToolMessage(...)], "structured_response": parsed}`。注意它还会补一条 `ToolMessage`，内容默认是 “Returning structured response: ...”——因为模型调了工具，历史里必须有一条工具结果，不然下一轮请求不合法；
- 调用失败（参数不符合 schema）：看 `ToolStrategy.handle_errors` 的配置。是 `True` 就补一条包含错误信息的 `ToolMessage`，让模型下一轮重试；是 `False` 就直接抛异常；`handle_errors` 还能传字符串或函数自定义提示语，甚至传异常类型做选择性重试；
- 调了多个结构化工具：抛 `MultipleStructuredOutputsError` 或按同样规则让模型重试。

**情况 C：其他**。就是普通的 `{"messages": [output]}`，然后由条件边决定去 `tools` 还是结束。

这也解释了 5.8 里为什么子 Agent 的结论会出现在 `result["structured_response"]`：`ToolStrategy` 的解析结果被写进了 AgentState 的这个字段，而 `invoke` 的返回就是最终状态。

## 流式输出是怎么透传的

你可能会问：`_execute_model_sync` 里明明是 `model_.invoke(messages)`，一次拿到完整 `AIMessage`，那 `stream_mode="messages"` 的逐 token 输出是哪来的？

答案是：**模型节点没有“变成流式函数”，是 LangGraph 的流机制在下层拦截了模型调用**。当你在 `agent.stream(..., stream_mode="messages")` 打开消息流时，运行时会通过回调/流式通道把模型产生的 chunk 实时吐出来，同时带上 `metadata`（包括 `langgraph_node` 等）。所以你不需要在节点里写 `for chunk in model.stream(...)`，该用 `invoke` 还是 `invoke`。

这件事有两个直接推论，你写中间件时要知道：

1. **中间件短路不调 handler，就不会有 token 流**。比如你在 `wrap_model_call` 里直接返回缓存的 `ModelResponse`，`stream_mode="messages"` 里就不会有这次模型调用的 token——因为模型根本没被调用。前端会“没反应直接出结果”，这不是 bug。
2. **中间件自己额外调模型（比如摘要、改写）产生的消息，不一定出现在消息流里**。写作时版本对中间件内部调用有专门的处理机制（源码里能看到 `InternalCallTransformer`、`_subagent_transformer.py` 这类东西），细节随版本变化较大，原则是：**只有主循环里的模型调用会稳定地出现在 `messages` 流里，中间件内部调用的可见性要看版本实现**。如果你在自研中间件里调模型，又想让前端看到，建议用 `stream_mode="custom"` 配合 `runtime.stream_writer` 自己写事件。

## 动手验证：打印中间件执行顺序

光看源码不够踏实，咱们写一段能跑的代码，用 `wrap_model_call` 和 `wrap_tool_call` 打印顺序。

```python
"""lesson11_order_demo.py"""
import time
from langchain.agents import AgentState, create_agent
from langchain.agents.middleware import AgentMiddleware
from langchain.messages import ToolMessage
from langchain_openai import ChatOpenAI
from tools import query_order, search_policy

class TraceModelMiddleware(AgentMiddleware):
    def __init__(self, label: str):
        super().__init__()
        self._label = label

    @property
    def name(self) -> str:          # 同名类实例化多次时不撞名
        return f"TraceModel_{self._label}"

    def wrap_model_call(self, request, handler):
        print(f"[{self._label}] 进入 wrap_model_call，消息 {len(request.messages)} 条，"
              f"工具 {[t.name for t in request.tools]}，系统提示={bool(request.system_message)}")
        t0 = time.perf_counter()
        response = handler(request)
        print(f"[{self._label}] 退出 wrap_model_call，耗时 {(time.perf_counter()-t0)*1000:.0f}ms，"
              f"返回 {len(response.result)} 条消息")
        return response

class TraceToolMiddleware(AgentMiddleware):
    def wrap_tool_call(self, request, handler):
        print(f"[tool] 准备调用 {request.tool_call['name']} 参数={request.tool_call['args']}")
        result = handler(request)
        status = result.status if isinstance(result, ToolMessage) else "command"
        print(f"[tool] 调用完成 {request.tool_call['name']} status={status}")
        return result

model = ChatOpenAI(model="deepseek-chat", base_url="https://api.deepseek.com",
                   api_key="sk-你的key", temperature=0)

agent = create_agent(
    model=model,
    tools=[query_order, search_policy],
    system_prompt="你是售后助手。涉及订单先查订单，涉及规则先查政策。",
    middleware=[
        TraceModelMiddleware("M1"),
        TraceModelMiddleware("M2"),
        TraceToolMiddleware(),
    ],
)

for chunk in agent.stream(
    {"messages": [{"role": "user", "content": "订单 A1024 能退吗？"}]},
    stream_mode="updates",
):
    print("updates >>>", list(chunk.keys()))
```

你运行以后，输出的顺序**应当**是这个样子（耗时和消息数会不同）：

```text
[M1] 进入 wrap_model_call，消息 1 条，工具 ['query_order', 'search_policy']，系统提示=True
[M2] 进入 wrap_model_call，消息 1 条，工具 ['query_order', 'search_policy']，系统提示=True
[M2] 退出 wrap_model_call，耗时 1830ms，返回 1 条消息
[M1] 退出 wrap_model_call，耗时 1831ms，返回 1 条消息
updates >>> ['model']
[tool] 准备调用 query_order 参数={'order_id': 'A1024'}
[tool] 调用完成 query_order status=success
updates >>> ['tools']
[M1] 进入 wrap_model_call，消息 4 条，工具 ['query_order', 'search_policy']，系统提示=True
[M2] 进入 wrap_model_call，消息 4 条，工具 ['query_order', 'search_policy']，系统提示=True
[M2] 退出 wrap_model_call，...
[M1] 退出 wrap_model_call，...
updates >>> ['model']
```

这张“运行日志”验证了四件事：

1. **M1 先进入、最后退出**，M2 在后，证明“第一个注册的 wrap 在最外层”；
2. **系统提示是 `True` 但消息只有 1 条**，证明系统消息不在 `request.messages` 里；
3. 第二轮 `wrap_model_call` 时消息变成 4 条（用户、AI 调工具、ToolMessage、可能还有一条），证明**每一轮循环都会重新走一遍中间件**；
4. `updates` 里只出现 `model` 和 `tools`，没有 `TraceModel_M1`，证明**wrap 钩子不是图节点**，而工具包装器也只在 `tools` 节点内部打印。

如果你想在 `wrap_model_call` 里做“只给管理员看 `create_refund`”，可以加几行：

```python
def wrap_model_call(self, request, handler):
    ctx = request.runtime.context
    if ctx.role != "admin":
        allowed = [t for t in request.tools if t.name != "create_refund"]
        request = request.override(tools=allowed)
    return handler(request)
```

这就是“动态暴露工具”的标准写法：不是拒绝调用，而是让模型根本看不到。模型看不到，就不会去调，也不会被用户话术诱导去试。

## 本节小结

- `model` 节点一次执行的顺序是：修 `invalid_tool_calls` → 构造 `ModelRequest`（系统消息独立存放）→ 有 wrap 中间件就走洋葱链、没有就直接执行 → `_build_commands` 组装 `Command` 列表返回。
- `wrap_model_call` 由 `_chain_model_call_handlers` 嵌套组合，第一个注册的最外层；可以在其中 `request.override(tools=...)` 过滤工具、改 `model_settings`、短路返回缓存、多次调 handler 做重试；返回 `AIMessage`、`ModelResponse` 或 `ExtendedModelResponse` 都被接受。
- `_execute_model_sync` 的核心是 `_get_bound_model` 与 `_handle_model_output`：前者按 `AutoStrategy`/`ToolStrategy`/`ProviderStrategy` 选结构化输出策略并 `bind_tools`（工具模式下 `tool_choice="any"`），后者在解析失败时按 `handle_errors` 决定抛错还是补一条错误 `ToolMessage` 让模型重试。
- 流式 token 不是模型节点改成流式函数产生的，而是 LangGraph 流机制在下层拦截；短路不调 handler 就没有 token 流，中间件内部自调模型的可见性随版本而定，要稳定可观测就用 `stream_mode="custom"` 自己写事件。
- 打印日志验证的执行顺序：M1 进 → M2 进 → M2 出 → M1 出，然后 `updates` 出现 `model`；工具包装器在 `tools` 节点内部打印；每轮循环都会重新经过所有模型中间件。
