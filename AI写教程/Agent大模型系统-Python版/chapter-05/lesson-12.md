# 5.12 LangChain createAgent 源码：ToolNode 与工具执行循环
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

模型说“我要调 `query_order`”，这句话到数据库真的被查了一遍，中间发生了什么？

咱们手写循环的时候，这一步就是三行代码：取 `tool_calls`、找到函数、`fn(**args)`，然后拼一条消息塞回去。到了 `create_agent` 里，这三行变成了 `ToolNode` 这个类，源码在 `langgraph/prebuilt/tool_node.py`（导入方式是 `from langgraph.prebuilt import ToolNode`），写作时版本有 1900 多行。

别被行数吓到。它的大部分代码在处理三类“脏活”：**参数注入、错误处理、返回格式归一化**。核心的执行路径其实和手写版一一对应。这一节咱们就按“一次工具调用从进入 ToolNode 到返回 ToolMessage”的顺序走一遍，最后和 4.2 的手写循环逐行对照。

PS：以下基于 langgraph 1.3.x（写作时版本 1.3.6，`langgraph/prebuilt/tool_node.py`）。源码细节随版本变化，请以 `inspect.getsource(ToolNode)` 为准。

## 先看它怎么被“叫起来”

上一节说过，`model` 节点的条件边在有工具调用时，返回的不是一个节点名，而是一组 `Send`：

```python
# factory.py 里的 _pending_tool_call_sends（简化）
answered_ids = {m.tool_call_id for m in tool_messages}
return [
    Send("tools", [tool_call])
    for tool_call in last_ai_message.tool_calls
    if tool_call["id"] not in answered_ids and tool_call["name"] not in structured_output_tools
]
```

这句话信息量很大，咱们拆开来说。

**第一，每个待执行的调用是一个独立的 `Send` 任务。** 模型一次要调三个工具，就是三个任务并发跑，不是排着队一个个跑。这就是“并行工具调用”的实现方式——不是 `ToolNode` 自己开的线程池，而是 LangGraph 的 `Send` 调度。

**第二，“待执行”的判断是 `id` 还没被回答。** 如果某次调用已经有对应的 `ToolMessage`（比如人工审批中间件已经替它生成了“拒绝”的 `ToolMessage`），它就不会再被派发。所以 5.6 里的权限拦截返回 `ToolMessage` 之后，是**不会**再真去执行工具的——因为拦截发生在 `wrap_tool_call` 里，handler 没被调用，而审批类中间件则在更早的地方就填好了结果。

**第三，结构化输出工具被排除在外。** `structured_output_tools` 的名字不会进 `tools` 节点，它们在 `_handle_model_output` 里被直接解析成 `structured_response`。

**第四，`Send` 里的 payload 只有 `[tool_call]`，没有整个 state。** 这是较新版本的优化：以前会把整个 state 塞进 `Send`，消息一多 payload 就爆炸；现在 ToolNode 在真正执行时，再从 channel 里把 state 读出来（源码里 `_extract_state` 通过 config 里的读状态回调取）。

## ToolNode 内部：从 `_func` 到一次执行

### 入口：`_func` / `_afunc`

`ToolNode` 继承自 LangGraph 的 `RunnableCallable`，节点函数就是 `_func`（异步是 `_afunc`）。它们做四件事：

```python
# 【简化源码】
def _func(self, input, config, runtime):
    tool_calls, input_type = self._parse_input(input)

    tool_runtimes = []
    for call, cfg in zip(tool_calls, configs):
        state = self._extract_state(input, cfg)
        tool_runtimes.append(ToolRuntime(
            state=state, tool_call_id=call["id"], config=cfg,
            context=runtime.context, store=runtime.store,
            stream_writer=runtime.stream_writer,
            tools=list(self.tools_by_name.values()),
            execution_info=runtime.execution_info, server_info=runtime.server_info,
        ))

    with get_executor_for_config(config) as executor:
        outputs = list(executor.map(self._run_one, tool_calls, [input_type]*n, tool_runtimes))

    return self._combine_tool_outputs(outputs, input_type)
```

注意几个点：

- **`_parse_input`** 要吃掉四种可能的输入形态：以 `type="tool_call"` dict 结尾的列表（`Send` 派发来的）、`{"__type": "tool_call_with_context", ...}`（旧的、内联 state 的 Send 载荷）、带 `messages` key 的 dict（普通图状态）、以及带 `messages` 属性的 Pydantic 对象。这就是为什么你单测 ToolNode 时传 `{"messages": [...]}` 或传 `[{"type": "tool_call", ...}]` 都能跑。
- **每个调用单独构造一个 `ToolRuntime`**。这就是 5.5 里工具能拿到 `runtime.context`、`runtime.state`、`runtime.tool_call_id`、`runtime.store`、`runtime.stream_writer` 的地方。你写 `def get_balance(runtime: ToolRuntime[UserContext])` 时，拿到的就是这玩意儿。
- **同步版用 `get_executor_for_config(config)` 的线程池 map，异步版用 `asyncio.gather`**。所以“并行”在 ToolNode 这一层也有体现——虽然 `create_agent` 已经用 `Send` 把每个调用拆开了，但如果你单独用 ToolNode、一次传给它多个调用，它自己也会并行。

### 单个调用：`_run_one` 与包装器

```python
# 【简化源码】
def _run_one(self, call, input_type, tool_runtime):
    tool = self.tools_by_name.get(call["name"])            # 未注册就是 None
    request = ToolCallRequest(tool_call=call, tool=tool,
                              state=tool_runtime.state, runtime=tool_runtime)

    if self._wrap_tool_call is None:
        return self._execute_tool_sync(request, input_type, tool_runtime.config)

    def execute(req):
        return self._execute_tool_sync(req, input_type, tool_runtime.config)

    try:
        return self._wrap_tool_call(request, execute)
    except GraphBubbleUp:
        raise
    except Exception as e:
        if not self._handle_tool_errors:
            raise
        return ToolMessage(content=_handle_tool_error(e, self._handle_tool_errors),
                           name=call["name"], tool_call_id=call["id"], status="error")
```

重点看这几个行为：

1. **`tool` 允许是 `None`**。未注册的工具名不会在查找阶段就报错，而是把 `tool=None` 放进 `ToolCallRequest` 交给包装器。这样做是为了让 `wrap_tool_call` 中间件能“接住”动态工具——源码注释写得很清楚：“当 tool 为 None 时，拦截器可以不经过校验直接处理这个请求”。
2. **包装器拿到 `execute` 回调**，调几次都行。调一次是正常执行，调多次是重试，一次不调是短路。每次调用是独立的、无状态的（`_execute_tool_sync` 每次都从 request 重新算）。
3. **包装器抛异常会被 `_handle_tool_errors` 兜住**，转成 `status="error"` 的 `ToolMessage` 返回。但 `GraphBubbleUp`（比如工具里调用 `interrupt()` 触发的图中断）永远往上抛，不会被吞掉——不然人工审核就废了。

### 真正执行：`_execute_tool_sync` 的五步

```python
# 【简化源码】
def _execute_tool_sync(self, request, input_type, config):
    call, tool = request.tool_call, request.tool
    if tool is None:
        if invalid := self._validate_tool_call(call):
            return invalid                       # 1) 工具名不存在 → 错误 ToolMessage

    injected_call = self._inject_tool_args(call, request.runtime, tool)   # 2) 注入参数
    call_args = {**injected_call, "type": "tool_call"}

    try:
        try:
            response = tool.invoke(call_args, config)        # 3) 执行
        except ValidationError as exc:
            raise ToolInvocationError(...)                   # 4) 参数校验失败
        return self._normalize_tool_response(response, call, input_type)   # 5) 归一化
    except GraphBubbleUp:
        raise
    except Exception as e:
        if self._handle_tool_errors and isinstance(e, handled_types):
            return ToolMessage(content=_handle_tool_error(e, ...), name=call["name"],
                               tool_call_id=call["id"], status="error")
        raise
```

逐个说。

**第 1 步：工具名不存在。** `_validate_tool_call` 会返回一条错误 `ToolMessage`，内容模板里列出“你请求的工具不存在，可用工具有：a, b, c”。这比抛异常好得多：模型看到可用工具列表，下一轮就能改对。

**第 2 步：`_inject_tool_args` 是安全核心。** 回忆 5.5，它做三件事：

- 查这个工具声明了哪些注入参数（`InjectedState` / `InjectedStore` / `ToolRuntime`）；
- 从工具调用的 `args` 里**把这些名字全部剥掉**（防止模型伪造），再把可信值填进去；
- 顺便标出哪些参数是“隐藏的”，后面参数校验报错时要把这些字段的错误信息过滤掉，免得模型看到一个自己从没填过的字段报错，越改越乱。

源码注释原话的意思是：剥掉调用方给注入参数传的值，只加回可信值，防止 LLM 通过 `ToolCall.args` 伪造隐藏的注入字段。这就是 5.5 那句“框架在底层兜了一道”的出处。

**第 3 步：`tool.invoke(call_args, config)`。** 注意传的是 `{"...args": ..., "type": "tool_call"}`，这样工具内部如果需要 `InjectedToolCallId`（拿到本次调用 id）也能拿到。同步工具走 `invoke`，异步工具走 `ainvoke`；如果工具只有同步实现但你在异步上下文里，LangChain 会负责调度。

**第 4 步：参数校验失败。** Pydantic 校验没过会抛 `ValidationError`，这里把它包装成 `ToolInvocationError`（过滤掉注入参数相关的错误）再交给统一的错误处理，最终变成一条 `status="error"` 的 `ToolMessage`，内容类似“调用 query_order 时参数错误：order_id 应为字符串……请修正后重试”。模型拿到这个反馈，往往下一轮就能传对。

**第 5 步：返回格式归一化。** `_normalize_tool_response` 只接受三种返回值：

| 工具返回 | 后果 |
| --- | --- |
| 字符串 / dict / list（普通数据） | 在 `BaseTool.run` 那一层就被处理：非字符串内容用 `_stringify` 转成 JSON 字符串（`ensure_ascii=False`），最终作为 `ToolMessage.content` |
| `ToolMessage` | 直接使用，只对 `content` 做一次规范化 |
| `Command` | 走 `_validate_tool_command`，校验它必须带一条与 `tool_call_id` 对应的 `ToolMessage`，否则报错 |
| `Command` / `ToolMessage` 组成的列表 | 走 `_validate_tool_command_list`，要求整个列表里**恰好有一条**匹配本次调用 id 的终止 `ToolMessage` |
| 其他类型（比如自定义对象） | 抛 `TypeError: Tool ... returned unexpected type` |

为什么 `Command` 必须自带一条 `ToolMessage`？因为 `Command` 是“工具主动更新状态并跳转”的用法（比如工具查出高风险标记，直接 `Command(update={"risk_level": "high", "messages": [ToolMessage(...)]}, goto="human_review")`）。但模型那边的调用也必须被“回答”，否则历史不合法。源码强制要求这一点，就是防止你写了 `Command` 却忘了回填消息。

### 汇总：`_combine_tool_outputs`

```python
# 【简化源码】
def _combine_tool_outputs(self, outputs, input_type):
    flat = 把 outputs 里嵌套的 list 铺平
    if 没有任何 Command:
        return flat if input_type == "list" else {"messages": flat}
    # 有 Command：逐个放，非 Command 的 ToolMessage 按 input_type 包成 dict
    # 对 graph=Command.PARENT 且 goto 全是 Send 的父命令做合并
    ...
```

没有 `Command` 时，它就把所有 `ToolMessage` 放进 `{"messages": [...]}` 返回，由 `add_messages` reducer 追加进状态。有 `Command` 时，它原样返回一个列表，LangGraph 会逐个处理（`Command` 的 update 写状态、goto 跳转；普通 `ToolMessage` 包成 dict 写 messages）。

`Command(graph=Command.PARENT, ...)` 的合并是给子图 / 多 Agent 用的：子 Agent 的工具可以把一组 `Send` 往上抛给父图，实现“交接到父图里的别的节点”。这部分属于多 Agent 编排的内容，知道有这个机制就行。

## 回到模型：`tools_to_model` 怎么决定

执行完所有工具，条件边 `_make_tools_to_model_edge` 决定下一步：

```python
# 【简化源码】
def tools_to_model(state):
    last_ai, tool_messages = 找到最后一条 AIMessage 及其后的 ToolMessage
    if last_ai is None: return loop_entry_node
    executed = [...本次实际执行的客户端工具名...]
    if executed and 所有 executed 工具都 return_direct: return exit_node
    if 有结构化输出工具成功执行: return exit_node
    return loop_entry_node          # 默认：回到模型，让它消化工具结果
```

默认情况下回 `loop_entry_node`（通常是第一个 `before_model` 节点，没有就是 `model`），于是新一轮循环开始：中间件重新走一遍，模型重新看完整历史（包括刚追加的 `ToolMessage`），决定还要不要继续调工具，或者直接回答。

## 和 4.2 手写循环逐步对照

把咱们手写的老版本循环摆在旁边，一行一行对：

| 步骤 | 手写循环（4.2） | ToolNode + 图 |
| --- | --- | --- |
| 1. 拿到要调用的工具 | `for call in ai_msg.tool_calls` | `Send("tools", [tool_call])` 逐调用派发，由 LangGraph 并行调度 |
| 2. 查工具函数 | `TOOLS[call["name"]]` | `self.tools_by_name.get(...)`，找不到不崩而是回错误消息 |
| 3. 参数校验 | 自己写 try/except 或不管，错了就崩 | `_inject_tool_args` + Pydantic 校验，失败转错误 `ToolMessage` 给模型重试 |
| 4. 执行 | `fn(**call["args"])` | `tool.invoke(call_args, config)`，支持同步/异步、线程池/`asyncio.gather` |
| 5. 包装结果 | `ToolMessage(content=str(result), tool_call_id=..., name=...)` | `_normalize_tool_response` + `_combine_tool_outputs`，自动 JSON 序列化、校验 `Command` |
| 6. 异常处理 | 整个程序挂掉 | 默认 `handle_tool_errors` 捕获异常 → `status="error"` 的 `ToolMessage` |
| 7. 写回状态 | `messages.append(tool_msg)` | 返回 `{"messages": [...]}`，`add_messages` reducer 追加 |
| 8. 回到模型 | `while True` 下一轮 | 条件边 `tools → loop_entry_node`，循环由图的边驱动 |
| 9. 提前结束 | 自己写 `if` 判断 | 工具 `return_direct=True`，条件边直接去出口 |
| 10. 人工审批 | 自己搞状态机 | 工具或中间件 `interrupt()` + `Command`，checkpointer 断点恢复 |

看完这张表，你应该对“手写循环 → 框架循环”的映射没有任何疑问了。框架没干什么玄学，它只是把你在生产环境迟早要写的十件事，一件不少地提前写好了，而且写得更健壮。

## 用 `wrap_tool_call` 拦截：一个重试的例子

5.6 写过权限拦截和结果裁剪，这里再补一个“重试 + 审计”的例子，让你看到包装器拿到 `handler` 之后的完整能力：

```python
from langchain.agents.middleware import AgentMiddleware
from langchain.messages import ToolMessage

class RetryAndAuditToolMiddleware(AgentMiddleware):
    def __init__(self, max_attempts: int = 2):
        super().__init__()
        self.max_attempts = max_attempts

    def wrap_tool_call(self, request, handler):
        name = request.tool_call["name"]
        ctx = request.runtime.context
        last_result = None
        for attempt in range(1, self.max_attempts + 1):
            try:
                result = handler(request)
            except Exception as exc:                 # 包装器里也可以兜异常
                print(f"[audit] {name} 第 {attempt} 次抛异常：{exc!r}，用户={ctx.user_id}")
                if attempt == self.max_attempts:
                    return ToolMessage(content=f"工具 {name} 暂时不可用，请稍后重试。",
                                       tool_call_id=request.tool_call["id"],
                                       name=name, status="error")
                continue
            last_result = result
            ok = not (isinstance(result, ToolMessage) and result.status == "error")
            print(f"[audit] {name} 第 {attempt} 次执行，成功={ok}，用户={ctx.user_id}")
            if ok:
                return result
        return last_result
```

这里有三个知识点：

1. **`handler` 可以被调用多次**，每次执行都是独立的；
2. **成功与否要看 `ToolMessage.status`**，`status="error"` 说明工具内部报错被兜住了（没抛出来），所以“捕获异常”和“检查 status”两种判断都要有；
3. **最终一定要返回 `ToolMessage` 或 `Command`**，不能返回 `None`，否则状态更新会出问题。

还有一点：如果你在 `wrap_tool_call` 里自己构造了要返回的 `ToolMessage`，**`tool_call_id` 必须用 `request.tool_call["id"]`**，`name` 用 `request.tool_call["name"]`。这两个字段错了，模型会认为这一轮工具结果缺失，最轻是重复调用，最重是接口直接报错。

## 本节小结

- `model` 的待执行工具调用由 `Send("tools", [tool_call])` 逐个派发，每个调用是一个并行任务；已有人工审批 `ToolMessage` 回答过的调用和结构化输出工具不会被派发。
- `ToolNode` 入口 `_func` / `_afunc` 解析输入形态、为每个调用构造 `ToolRuntime`（提供 `state`/`context`/`store`/`stream_writer`/`tool_call_id`）、并行执行、再 `_combine_tool_outputs` 汇总成 `{"messages": [...]}` 或 `Command` 列表。
- 单个调用经过 `_run_one`（构建 `ToolCallRequest`，交给 `wrap_tool_call` 包装链）→ `_execute_tool_sync`（工具名校验 → `_inject_tool_args` 剥掉模型伪造的注入参数并填入可信值 → `tool.invoke` → `ValidationError`/异常转错误 `ToolMessage` → `_normalize_tool_response`）。
- 错误处理很关键：工具不存在、参数校验失败、工具抛异常，默认都会变成 `status="error"` 的 `ToolMessage` 回给模型让它重试，而不是让程序崩溃；`GraphBubbleUp`（如 `interrupt()`）永远向上传播。
- 返回 `Command` 的工具必须自带一条匹配本次 `tool_call_id` 的 `ToolMessage`；执行完默认回到 `loop_entry_node` 继续循环，除非工具 `return_direct=True` 或成功执行了结构化输出工具。
- 与 4.2 手写循环一一对应，只是框架把参数注入、校验、错误处理、并行、状态回写这十件事都提前做扎实了。
