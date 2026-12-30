# 5.9 LangChain createAgent 源码（上）：初始化与状态 Schema
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

到这儿，框架该会的都会用了。接下来四节咱们要把 `create_agent` 拆开看。

先给你吃颗定心丸：源码不难，它长，是因为“杂事多”——参数得校验、模型得标准化、工具得收集、中间件得分类、状态 schema 得合并。这些事单拎出来每一件都只有几行到几十行，难的是你要知道它们**按什么顺序发生**，以及每一段产出的东西后面谁在用。

这一节看前半段：函数从入口进来，到把状态 schema 和图对象准备好为止。下一节看中间件怎么组装、图怎么编译。后两节看运行时节点内部。

PS：以下基于 langchain 1.x（写作时版本 1.7.1，模块文件 `langchain/agents/factory.py`）。源码迭代很快，你本地装到的版本行号和细节可能不同，请以 `inspect.getsource` 为准。下面的“简化源码”都是伪代码，只保留骨架和顺序，别当成原文背。

## 第一步：让自己能看见源码

哲学上讲“看见”比“听说”可靠，工程上也一样。打开你的 Python 终端，敲这几行：

```python
import inspect
from langchain.agents import create_agent

print(inspect.getsourcefile(create_agent))   # 源码文件路径
src = inspect.getsource(create_agent)
print(len(src.splitlines()), "行")            # 写作时约 1050 行（整个 factory.py 约 1985 行）
print(src[:2000])                              # 先看开头：签名 + docstring
```

更舒服的方式是把源码导出来用编辑器看：

```python
from pathlib import Path
Path("create_agent_src.py").write_text(inspect.getsource(create_agent), encoding="utf-8")
```

然后按顺序做两件事：先读**签名和 `@overload`**（一堆重载声明，只为了类型提示，运行时只有一个实现），再读**函数体**。读函数体时，我的建议是拿荧光笔的思路把下面这几类语句标出来：

- 以 `if` 开头的参数标准化（`isinstance(model, str)`、`response_format is None`……）；
- 列表推导式（`middleware_w_before_model = [...]` 这种，全是在给中间件分类）；
- `graph.add_node` / `graph.add_edge` / `graph.add_conditional_edges`（在拼图）；
- 最后的 `graph.compile(...)`。

标完你会发现，一千行被切成四块，每块看二十分钟就够了。

## 入口签名：参数是怎么被“标准化”的

把 `@overload` 去掉，只看真正的实现，参数列表是（写作时版本）：

```python
def create_agent(
    model: str | BaseChatModel,
    tools: Sequence[BaseTool | Callable | dict] | None = None,
    *,
    system_prompt: str | SystemMessage | None = None,
    middleware: Sequence[AgentMiddleware] = (),
    response_format: ResponseFormat | type | dict | None = None,
    state_schema: type[AgentState] | None = None,
    context_schema: type | None = None,
    checkpointer: Checkpointer | None = None,
    store: BaseStore | None = None,
    interrupt_before: list[str] | None = None,
    interrupt_after: list[str] | None = None,
    debug: bool = False,
    name: str | None = None,
    cache: BaseCache | None = None,
    transformers: Sequence | None = None,
):
```

注意，除了 `model` 和 `tools`，其余全是“关键字参数”。这不是随手写的，是为了让你调用时一眼看清每个选项在干嘛。

接下来是初始化流程的第一步：**把各种“方便写法”统一成“内部标准形态”**。这段逻辑在源码里是挨着写的，顺序大致如下：

```python
# 【简化源码】仅保留顺序与骨架，对应 factory.py 中 create_agent 开头约 220 行
if isinstance(model, str):
    model = init_chat_model(model)              # "deepseek-chat" 这类字符串 → 模型实例

if system_prompt is not None:
    system_message = (system_prompt if isinstance(system_prompt, SystemMessage)
                      else SystemMessage(content=system_prompt))

if tools is None:
    tools = []

# 结构化输出：裸 Pydantic 类 → 包成 AutoStrategy，稍后根据模型能力决定用工具模式还是原生模式
if response_format is None:
    initial_response_format = None
elif isinstance(response_format, (ToolStrategy, ProviderStrategy, AutoStrategy)):
    initial_response_format = response_format
else:
    initial_response_format = AutoStrategy(schema=response_format)
```

这段代码告诉你三个事实：

1. **“传字符串模型名”只是语法糖**，入口第一件事就是用 `init_chat_model` 把它变成实例。这也解释了为什么传 `"deepseek-chat"` 会报错找不到 provider——`init_chat_model` 需要 `"provider:model"` 格式，或者你事先配好 `model_provider`。用 DeepSeek 这种兼容接口，老老实实自己 `ChatOpenAI(base_url=...)` 传实例，最稳。
2. **`system_prompt` 会被转成 `SystemMessage`**，而且注意：它不是被塞进 `messages` 列表，而是作为独立的 `system_message` 存在 `ModelRequest` 里，在真正调模型时才拼到最前面（5.11 会看到）。这也是为什么“消息里没有系统消息但模型确实收到了系统提示”。
3. **结构化输出有三种策略对象**：`ToolStrategy`（把 schema 当一个工具让模型调用）、`ProviderStrategy`（用模型原生的结构化输出能力）、`AutoStrategy`（先不决定，运行时按模型能力自动选）。你传一个裸类，入口先包成 `AutoStrategy`；同时预先按 `ToolStrategy` 的方式把结构化工具建好，等到真正绑定模型时再决定用哪个策略。

## 工具收集：三类工具，两个变量

紧接着，源码开始收工具。这里要分清三种来源：

| 来源 | 代码里长什么样 | 存在哪 |
| --- | --- | --- |
| 用户传的工具 | `tools=[query_order, ...]`，可以是 `BaseTool`、普通函数或 dict | 分两类：dict 当“供应商内置工具”，其余是“客户端工具” |
| 中间件自带的工具 | 每个中间件的 `middleware.tools` 属性 | `middleware_tools` |
| 结构化输出工具 | 由 `response_format` 自动生成 | `structured_output_tools`，不放进普通工具列表 |

源码里大概是这么处理的：

```python
# 【简化源码】
middleware_tools = [t for m in middleware for t in getattr(m, "tools", [])]
built_in_tools = [t for t in tools if isinstance(t, dict)]
regular_tools  = [t for t in tools if not isinstance(t, dict)]
available_tools = middleware_tools + regular_tools

tool_node = ToolNode(tools=available_tools,
                     wrap_tool_call=wrap_tool_call_wrapper,
                     awrap_tool_call=awrap_tool_call_wrapper) \
            if (available_tools or wrap_tool_call_wrapper or awrap_tool_call_wrapper) else None

default_tools = list(tool_node.tools_by_name.values()) + built_in_tools if tool_node else list(built_in_tools)
```

有三个点值得你停下来想一想。

**第一，普通函数是在 `ToolNode` 里被转成 `BaseTool` 的。** 你在 `add_node("tools", tool_node)` 之前看到 `tool_node.tools_by_name.values()`，其实已经是转换后的 `BaseTool` 集合了。所以后面做结构化输出或中间件过滤时，面对的都是统一的 `BaseTool`。

**第二，“没有工具”会改变图的形状。** `tool_node is None` 时，后面连边逻辑会走另一条分支：没有 `tools` 节点，就不会有 `model ↔ tools` 的循环，图退化成“模型 → 结束”（除非有 `after_model` 中间件）。这就是 5.4 里“实验一：把工具去掉，只有 model 一个节点”的源码解释。

**第三，`wrap_tool_call` 中间件会强制创建 `ToolNode`。** 哪怕你一个工具都没传，只要有中间件写了 `wrap_tool_call`，也会造一个 `ToolNode`。因为中间件可能自己处理“动态注册的工具”——它在 `wrap_tool_call` 里可以拦截一个未注册的工具调用，自己执行、自己返回结果。源码里有一个 `DYNAMIC_TOOL_ERROR_TEMPLATE` 的错误信息，专门解释这种场景。

## 状态 Schema：AgentState 并不是玄学

现在进入这一节的重点。做完工具收集，源码开始拼状态 schema：

```python
# 【简化源码】
base_state = state_schema if state_schema is not None else AgentState
state_schemas = [*(m.state_schema for m in middleware), base_state]
resolved_state_schema, input_schema, output_schema = _resolve_schemas(state_schemas)

graph = StateGraph(
    state_schema=resolved_state_schema,
    input_schema=input_schema,
    output_schema=output_schema,
    context_schema=context_schema,
)
```

就这么四行，浓缩了三个关键设计。咱们逐个拆。

### 设计一：`state_schema` 是你显式扩展状态的口子

如果你不传，`base_state` 就是 `AgentState`。它的定义在 `langchain/agents/middleware/types.py`，一共三个字段：

```python
class AgentState(TypedDict, Generic[ResponseT]):
    messages: Required[Annotated[list[AnyMessage], add_messages]]
    jump_to: NotRequired[Annotated[JumpTo | None, EphemeralValue, PrivateStateAttr]]
    structured_response: NotRequired[Annotated[ResponseT, OmitFromInput]]
```

回忆 5.7 讲的 channel 和 reducer，这里每一个标注都有具体作用：

- `messages` 挂 `add_messages`：**追加语义**，所以模型节点返回 `{"messages": [AIMessage(...)]}` 不会把历史冲掉。如果忘了这个 reducer，多轮对话第一步就崩了。
- `jump_to` 挂 `EphemeralValue` + `PrivateStateAttr`：它是中间件给条件边看的“临时指令”，不是持久业务数据，所以不会是输入输出字段的一部分。
- `structured_response` 挂 `OmitFromInput`：用户输入里不允许填这个字段，它是模型/工具产出后写进去的“结论”，不是让你自己传的。

### 设计二：中间件的 `state_schema` 会和你的一起合并

`state_schemas` 列表的顺序是：**先所有中间件的 schema，最后 `base_state`**。合并函数 `_resolve_schemas` 会用 `get_type_hints(schema, include_extras=True)` 把每个 TypedDict 的字段（连同 `Annotated` 里的元数据）读出来，逐个合并成新的 TypedDict。同名冲突时，后出现的赢——所以你的 `state_schema` 放最后，可以覆盖中间件声明的同名字段。

这就是 5.6 里 `ModelBudgetState` 能工作的原因：`CallBudgetMiddleware.state_schema = ModelBudgetState`，`create_agent` 自动把 `model_calls` 合进最终状态里，你不需要手动改自己的 State 定义。

### 设计三：一个 State 变出三个 schema

仔细看 `_resolve_schemas` 的返回值，是三个类型，不是四个：

| 返回的 schema | 由谁合并 | 作用 |
| --- | --- | --- |
| `StateSchema`（内部完整状态） | 全部字段 | 节点之间传递的完整状态 |
| `InputSchema`（输入 schema） | 剔除了 `OmitFromSchema(input=True)` 的字段 | `invoke()` 时允许你传哪些字段 |
| `OutputSchema`（输出 schema） | 剔除了 `OmitFromSchema(output=True)` 的字段 | `invoke()` 返回给你哪些字段 |

`OmitFromSchema` 有个 `input` 和 `output` 两个开关，`PrivateStateAttr` 等于两个都开。于是：

- `structured_response` 标了 `OmitFromInput`：输出里有、输入里没有；
- 中间件自己标了 `PrivateStateAttr` 的字段：输入输出都不露出来，只在内图流传。

这就像是给同一份数据发了三张不同的“视图”：内部全看，入口看不见私有字段，出口也看不见私有字段。好处是接口干净——用户不需要（也不应该）知道中间件内部的计数器，但 `invoke()` 的返回值里也不该冒出一堆内部字段干扰调用方。

`StateGraph` 拿到这三个 schema 之后，图就同时具备了“内部状态长什么样”“入口允许什么”“出口输出什么”的完整定义。`context_schema` 验证完之后是丢给 `StateGraph` 的，所以图运行时能知道 `runtime.context` 是什么类型；它和 State 完全无关，这也是 5.5 说“Context 不进 checkpoint”的结构性原因。

## 手写版的 State 与 AgentState 对照

咱们把自己在手写循环里用的状态，和 `AgentState` 摆在一起看：

| 维度 | 手写循环 | `create_agent` 的 AgentState |
| --- | --- | --- |
| 状态形态 | 一个 Python list：`messages = []` | 一个 TypedDict：多个 channel，各自带 reducer |
| 消息追加 | 手动 `messages.append(msg)` | 节点返回 `{"messages": [msg]}`，`add_messages` 自动追加 |
| 自定义字段 | 想加就加到外部的变量里 | 继承 `AgentState` 定义字段，走 channel 和 reducer |
| 流程控制 | `while` + `if`，状态在代码里 | `jump_to` 字段 + 条件边，状态在图里 |
| 结构化结论 | 自己存个变量 | `structured_response` 字段（默认不出现在输入） |
| 持久化 | 自己把 list 存库 | checkpointer 按 `thread_id` 存整个状态 |

看完这张表，你就明白为什么 5.5 要强调“什么放 messages、什么放 State、什么放 Context”：这不是风格问题，是这套 channel/reducer 机制的结构决定的。

## 本节小结

- 用 `inspect.getsource(create_agent)` 导出源码，重点看四类语句：参数标准化、列表推导式收集、加节点/加边、最后的 `compile`。
- 入口先标准化：字符串模型走 `init_chat_model`；`system_prompt` 转 `SystemMessage` 且独立于 messages；裸 schema 包成 `AutoStrategy`，并预建工具式结构化输出工具。
- 工具分三类来源：用户工具（dict 视为供应商内置）、中间件自带工具、结构化输出工具；普通函数在 `ToolNode` 初始化时被转成 `BaseTool`；没有工具图会退化成单节点，有 `wrap_tool_call` 中间件则会强制建 `ToolNode`。
- 状态 schema 的合并顺序是“中间件 schema 在前、用户 `state_schema`/`AgentState` 在后”，同名时后者覆盖；`_resolve_schemas` 产出内部状态、输入、输出三套 schema，`OmitFromSchema`/`PrivateStateAttr` 控制字段对外的可见性。
- `AgentState` 只有 `messages`（`add_messages` 追加）、`jump_to`（私有临时跳转指令）、`structured_response`（结论，输入不可填）三个字段；理解了 channel 和 reducer，就不再觉得它是玄学。
