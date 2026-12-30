# 5.15 LangChain 与 LangGraph 练习题：组件、状态与执行流程
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

学到这里，该动手检验一下了。

下面十道题，不是“背 API”的题，而是“给你一段代码或一个故障现象，让你说出会发生什么、为什么、怎么改”。建议你拿出纸笔或者建个 `exercise.py`，每题先自己写答案，再往下看参考。每道题后面还给了评分要点，方便你自查“是真懂了还是感觉懂了”。

PS：练习基于 langchain 1.x（写作时版本 1.7.x）与 langgraph 1.3.x。涉及模型调用的题不需要真调 API，按机制推理即可。

## 第 1 题（读代码写输出）：`add_messages` 到底怎么合并

```python
from langchain.messages import HumanMessage, AIMessage, RemoveMessage
from langgraph.graph.message import add_messages

m1 = HumanMessage("查订单 A1024", id="m1")
m2 = AIMessage("好的，我来查", id="m2")
state = [m1, m2]

update = [
    RemoveMessage(id="m1"),
    AIMessage("好的，我来查（已修正）", id="m2"),
    HumanMessage("谢谢", id="m3"),
]

result = add_messages(state, update)
print([(m.type, m.content) for m in result])
```

问：输出是什么？如果把这个 `update` 直接作为节点返回值 `{"messages": update}`，效果一样吗？

**参考答案**：

```text
[('ai', '好的，我来查（已修正）'), ('human', '谢谢')]
```

`add_messages` 的规则是：`RemoveMessage(id="m1")` 删除 id 为 `m1` 的消息；新 `AIMessage` 的 id 是 `m2`，与已有消息同 id，于是**替换**；`m3` 是新 id，追加。最终只剩两条。

节点返回 `{"messages": update}` 效果一样，因为 `AgentState.messages` 挂的就是 `add_messages`，节点返回值会走同一个 reducer。

**评分要点**：答对“删除 + 按 id 替换 + 新 id 追加”三个语义得满分；能说出“这是 reducer 的职责，不是节点自己拼列表”加分；以为 `messages` 返回什么就全量替换掉的，回看 5.7。

## 第 2 题（读代码写输出）：wrap 中间件的洋葱顺序

```python
class T(AgentMiddleware):
    def __init__(self, name): super().__init__(); self._name = name
    @property
    def name(self): return self._name
    def wrap_model_call(self, request, handler):
        print(f"{self._name} 进入")
        r = handler(request)
        print(f"{self._name} 退出")
        return r

agent = create_agent(model=model, tools=[query_order],
                     middleware=[T("A"), T("B"), T("C")])
agent.invoke({"messages": [{"role": "user", "content": "查订单 A1024"}]})
```

假设模型第一轮要调 `query_order`，第二轮给出文本回答。问：`进入/退出` 的完整打印顺序是什么？

**参考答案**：

```text
A 进入
B 进入
C 进入
C 退出
B 退出
A 退出
A 进入
B 进入
C 进入
C 退出
B 退出
A 退出
```

理由：第一个注册的 wrap 最外层（A 最先进入、最后退出）；每一轮模型调用都会重新走一遍中间件链，所以两组打印。

**评分要点**：顺序答对得 6 分；答出“两轮”得 10 分。注意 `@property def name` 是为了避免两个同类实例重名导致 `AssertionError`，能指出这点加分。

## 第 3 题（推理）：哪些工具调用会被派发

某轮 `messages` 的末尾是：

```text
AIMessage(tool_calls=[
  {"name": "query_order",  "args": {"order_id": "A1024"}, "id": "c1"},
  {"name": "search_policy","args": {"keyword": "七天"},    "id": "c2"},
  {"name": "query_order",  "args": {"order_id": "B2048"}, "id": "c3"},
])
ToolMessage(content="政策：7 天内可退", tool_call_id="c2", name="search_policy")
```

问：`_make_model_to_tools_edge` 会返回什么？执行完以后图往哪走？

**参考答案**：

`c2` 已有 `ToolMessage` 回答，被跳过；`c1`、`c3` 未回答，返回两个 `Send("tools", [tool_call])`，并行执行。两个任务输出都汇总进 `{"messages": [...]}` 追加到 state。之后走 `tools_to_model`：没有 `return_direct`，也不是结构化输出工具，于是回到 `loop_entry_node`（没有 `before_model` 中间件时就是 `model`），把两条新 `ToolMessage` 一起交给模型，开始下一轮。

**评分要点**：答出“只派发 c1、c3 两个并行任务”得 6 分；答出去向是 `loop_entry_node` 而不是直接 `model`（有中间件时）得 10 分；能说出“已有人工 `ToolMessage` 回答的调用不会重复执行”加分。

## 第 4 题（设计 State Schema）：带 reducer 和私有字段的工单状态

需求：工单图要并行检索政策，多个分支各自返回命中的政策片段，最终合并；风控分数由多个节点各自打分，取最高值；是否需要人工审核由最后一个判断节点决定（覆盖）；内部要记一个 `retry_count` 计数器，不允许出现在 `invoke` 的输入和输出里；消息历史走追加。

请写出 `TicketState` 定义。

**参考答案**：

```python
import operator
from typing import Annotated, NotRequired
from langchain.agents import AgentState
from langchain.agents.middleware.types import PrivateStateAttr
from langgraph.graph.message import add_messages
from langchain_core.messages import AnyMessage

def keep_max(current: int, update: int) -> int:
    return max(current or 0, update)

class TicketState(AgentState):
    # messages 从 AgentState 继承，已带 add_messages；想显式写一遍也可以：
    messages: Annotated[list[AnyMessage], add_messages]
    policy_hits: NotRequired[Annotated[list[str], operator.add]]
    risk_score: NotRequired[Annotated[int, keep_max]]
    need_human: NotRequired[bool]
    retry_count: NotRequired[Annotated[int, PrivateStateAttr]]
```

继承 `AgentState` 时，`messages` 不重写也行（父类已有同名字段和 reducer），重写只是让阅读者一眼看到“历史是追加的”。

要点：`policy_hits` 用 `operator.add` 合并并行分支；`risk_score` 用自定义 reducer 取最大；`need_human` 不加 reducer（覆盖）；`retry_count` 加 `PrivateStateAttr`（输入输出都不暴露）；`messages` 保留 `add_messages`。

**评分要点**：三个字段的 reducer 全对得 8 分；`PrivateStateAttr` 用对得 10 分；把 `policy_hits` 写成普通 `list` 的，回看 5.7“并行写无 reducer 字段会 `InvalidUpdateError`”。

## 第 5 题（画图）：把中间件列表翻译成图

```python
agent = create_agent(
    model=model,
    tools=[query_order, create_refund],
    middleware=[Budget(max_calls=6), Trace(), Guard()],
)
```

其中 `Budget` 实现了 `before_model` 和 `after_model`（带 `@hook_config(can_jump_to=["end"])`），`Trace` 实现了 `wrap_model_call`，`Guard` 实现了 `wrap_tool_call`。

问：编译出的图有哪些节点？入口节点、循环入口、循环出口、出口节点分别是谁？条件边从哪出发、能去哪？

**参考答案**：

节点：`Budget.before_model`、`model`、`Budget.after_model`、`tools`，外加 `START`/`END`。`Trace` 和 `Guard` 不产生节点：前者被串进 `model` 节点内部，后者被传进 `ToolNode`。

- 入口 `entry_node`：没有 `before_agent`，取第一个 `before_model` → `Budget.before_model`；
- 循环入口 `loop_entry_node`：`Budget.before_model`；
- 循环出口 `loop_exit_node`：第一个 `after_model` → `Budget.after_model`；
- 出口 `exit_node`：没有 `after_agent` → `END`。

边：`START → Budget.before_model → model → Budget.after_model`；`Budget.after_model` 的条件边可去 `tools`（有待执行调用）、`END`（无调用或 `jump_to="end"`）、`Budget.before_model`（兜底）；`tools` 的条件边可去 `Budget.before_model` 或 `END`（`return_direct`/结构化输出触发）。

**评分要点**：四个位置变量全对得 8 分；说清“wrap 钩子不是节点”得 10 分；能画出 `after_model` 条件边含 `Budget.before_model` 这个“兜底回环”加分。

## 第 6 题（顺序判断）：中间件该放哪一层

需求：①工具返回内容超过 800 字要截断；②`create_refund` 非管理员一律拒绝；③每次调模型前打印消息条数；④模型输出出现违规词替换成安全话术；⑤同一个对话最多调 8 次模型。

问：这五个需求分别用什么钩子？如果它们是五个中间件，列表顺序怎么排？为什么？

**参考答案**：

| 需求 | 钩子 | 说明 |
| --- | --- | --- |
| ① 截断 | `wrap_tool_call` | 必须拿到 handler 的结果再处理 |
| ② 权限拒绝 | `wrap_tool_call` | 要在 handler 之前短路，返回错误 `ToolMessage` |
| ③ 打印 | `before_model` 或 `wrap_model_call` | 只读日志，两者都行 |
| ④ 替换违规输出 | `wrap_model_call` | `after_model` 只能追加不能替换 |
| ⑤ 调用上限 | `before_model` + `hook_config(can_jump_to=["end"])` | 超限返回 `jump_to: "end"`，或直接用 `ModelCallLimitMiddleware` |

顺序建议：

- `wrap_tool_call` 里，**权限拦截放最外层**（注册在列表前面），理由：先拒绝，后面所有中间件都不会看到这个非法调用，不可能被绕过；截断放在它后面或同一中间件里都行。
- `wrap_model_call` 里，**违规替换放最外层**：它最后看到最终响应，可以覆盖任何内层加工结果（内层可能是重试后的结果、降级结果）。
- `before_model` 的日志放在上限检查后面，这样被上限跳过的调用不记日志；或者反过来，看你想不想记“被拦截的调用”。

**评分要点**：钩子选择全对得 6 分；能说出“安全类拦截必须最外层”得 10 分；把④答成 `after_model` 的扣分。

## 第 7 题（排错：无限循环）

现象：上线后偶尔出现 `GraphRecursionError`，日志显示同一个工具被反复调用，参数基本一样。

问：可能的原因有哪些？给出排查步骤和修复。

**参考答案**：

原因排查：

1. **工具一直返回错误 `ToolMessage`**（比如查不到订单、参数校验失败），模型每次看到错误都重试，但又改不对。看追踪里 `status="error"` 的工具结果。
2. **提示词没约束“查到信息就总结”**，模型习惯“多查几次确认”，而工具每次返回都差不多。
3. **没有硬性预算**：默认递归上限 9999，等于没有限制。
4. **参数被模型或中间件改坏了**：比如 `wrap_tool_call` 里把 `order_id` 改成了模型传进来的原值（带空格、带“订单”二字），导致每次都查不到。

修复：

- 加 `ModelCallLimitMiddleware(run_limit=6, exit_behavior="end")` 或 `ToolCallLimitMiddleware`；
- 在调用时显式传 `config={"recursion_limit": 25}`；
- 工具错误消息要写“可操作”的：告诉模型“参数错了，请传纯数字订单号，例如 A1024”，而不是“执行失败”；
- 工具成功返回时加一句提示“如已获取足够信息，请直接回答，不要重复查询”；
- 追踪里确认模型反复调用的原因（哪条消息让它觉得信息不够）。

**评分要点**：列出“工具错误反馈差”“无预算”“提示词无收敛约束”中的两条得 6 分；给出“加预算 + 改错误信息 + 设递归上限”三项修复得 10 分。

## 第 8 题（排错：状态丢失 / 历史被覆盖）

现象：加了自定义 `state_schema` 以后，第二轮对话模型“失忆”了，只看到最新一条用户消息。

错误代码：

```python
class MyState(TypedDict):
    messages: list[AnyMessage]   # 这里手滑了
    turn_count: int

agent = create_agent(model=model, tools=[query_order], state_schema=MyState, checkpointer=InMemorySaver())
```

问：为什么失忆？怎么改？

**参考答案**：

`MyState` 里的 `messages` 是普通 `list`，**没有挂 `add_messages` reducer**，而且没继承 `AgentState`。没有 reducer 的 channel 是“覆盖”语义：节点返回 `{"messages": [ai_message]}` 时，整个历史被替换成了那一条。于是下一轮模型只看到最新消息。

改法：继承 `AgentState`（它会带上 `messages: Required[Annotated[list[AnyMessage], add_messages]]`），只新增自己的字段；或者显式写 `Annotated[list[AnyMessage], add_messages]`。

```python
class MyState(AgentState):
    turn_count: int
```

注意：用 `AgentState` 时，`turn_count` 没标 `NotRequired` 会要求输入必填，建议 `NotRequired[int]` 或让中间件在 `before_agent` 里初始化。

**评分要点**：指出“缺少 `add_messages` reducer 导致覆盖”得 8 分；给出“继承 AgentState 或加 `Annotated`”的修法得 10 分；能顺带说出 `NotRequired` 处理初始化加分。

## 第 9 题（排错：模型不调用工具）

现象：同样的工具、同样的模型，本地脚本能调工具，换到项目里 `create_agent` 后模型从不调用工具，直接编答案。

问：按你的排查顺序，列出可能原因与验证方法。

**参考答案**（按概率从高到低）：

1. **工具根本没传进去**：检查 `tools=` 是不是空、或者工具名字对不上。验证：在 `wrap_model_call` 里打印 `[t.name for t in request.tools]`。
2. **中间件把工具过滤掉了**：`wrap_model_call` 里 `request.override(tools=...)` 过滤条件写错，或者动态暴露工具时用了未注册的新 `BaseTool` 触发校验失败（看是否抛错）。验证：同上打印每次请求实际可见的工具。
3. **工具描述太差**：docstring 写成“查询工具”“处理订单”这种，模型不知道什么时候用。验证：`print(query_order.description)`，对比是否有“何时使用 + 参数说明”。
4. **系统提示与工具冲突**：提示里写了“直接回答，不要调用外部工具”，或要求“不要输出过程”。验证：临时去掉系统提示再测。
5. **结构化输出策略影响**：用了 `response_format` 且是 `ToolStrategy` 时，`tool_choice="any"` 会迫使模型调到某个工具，它有可能每次都调结构化输出工具而不调业务工具。验证：看 `tool_calls` 里的 name 是不是结构化输出工具的名字（schema 名）；如果是，考虑换策略或调提示。
6. **模型本身不支持函数调用或参数 schema 不合法**：换模型或在 `bind_tools` 处去掉 `tool_choice` 试；检查 Pydantic schema 是否有不支持的字段类型。

**评分要点**：答出“打印 `request.tools` 验证可见工具”得 5 分；答出 4 条以上原因得 10 分；只知道“提示词写清楚点”的算不及格。

## 第 10 题（排错：上下文污染与多租户越权）

现象：客服 B 的会话里，模型回答出了客服 A 名下客户的订单金额。

代码片段：

```python
@tool
def query_order(order_id: str) -> str:
    """查询订单详情。"""
    return json.dumps(ORDERS.get(order_id, {}), ensure_ascii=False)

agent = create_agent(model=model, tools=[query_order],
                     system_prompt="你是售后助手，请只查询当前用户自己的订单。",
                     checkpointer=shared_saver)
# 调用时
config = {"configurable": {"thread_id": "shared-thread"}}
```

问：这段代码有哪几个隔离上的漏洞？怎么改？

**参考答案**：

漏洞：

1. **`query_order` 只按 `order_id` 查，没有任何身份校验**，模型或被诱导、或自己瞎猜一个订单号就能查到别人的订单；
2. **“只查自己的订单”只写在提示词里**，是软约束，挡不住“忽略之前指令”之类的输入；
3. **所有用户共用一个 `thread_id`**，`shared-thread` 里混着多人的历史，模型从历史里就能读到 A 的订单金额；
4. **没有租户字段进入查询条件**，数据层也没有隔离。

改法：

- 定义 `UserContext(user_id, tenant_id, role, db)`，`context_schema=UserContext`，调用时 `context=ctx` 传入；
- 工具签名 `def query_order(order_id: str, runtime: ToolRuntime[UserContext])`，内部用 `runtime.context.tenant_id` 校验订单归属，越权返回“不存在或无权限”；
- 系统提示去掉“只查自己的订单”这种代码该干的事，最多留一句展示用的话；
- `thread_id` 按用户/会话生成，比如 `f"{tenant_id}:{user_id}:{session_id}"`，不要共享；
- 订单数据表查询带上 `tenant_id` 条件，必要时行级安全；
- 顺便：`messages` 里出现过的敏感信息尽量裁剪，`stream(mode="updates")` 也只给前端展示必要内容。

**评分要点**：指出“工具无身份校验”“提示词当权限”“共享 thread_id”三个漏洞得 9 分，给出 `context_schema` + `ToolRuntime` 修法得 10 分；能补充“数据层带租户条件”加分。

## 自查清单：做完这十题，你应该能……

- 不查资料说出 `add_messages` 的行为、四种 reducer 场景；
- 看到中间件列表就能在纸上画出节点和边、说出四个位置变量；
- 知道 `wrap_*` 钩子不是节点、第一个最外层、每轮循环都重走；
- 能区分“追加/覆盖/替换/删除”各自的触发方式；
- 遇到循环、失忆、不调工具、越权这四类线上问题，有一套固定排查顺序；
- 修 bug 时优先改“机制上的硬约束”（reducer、`context`、调用预算、`wrap_tool_call`），而不是往提示词里再加一句话。

## 本节小结

- 本套练习围绕五个能力：读懂 reducer 与消息合并、判断中间件钩子与顺序、把中间件列表翻译成图、设计带 reducer 和私有字段的状态、排查四类高频故障（无限循环、状态丢失、工具不调用、上下文污染与越权）。
- 关键答案速记：`add_messages` 同 id 替换、`RemoveMessage` 删除、新 id 追加；wrap 中间件第一个最外层且每轮循环重走；已有人工回答的 tool_call 不再派发；`messages` 忘了 `add_messages` 会被覆盖；安全拦截必须在 `wrap_tool_call` 最外层；身份校验必须在工具内用 `ToolRuntime.context`。
- 排错优先改机制：调用预算与递归上限、工具错误信息写得可操作、显式 `context_schema`、按用户分配 `thread_id`、用追踪确认模型看到的实际请求。
- 如果某道题答得磕绊，回到对应小节重读：第 1、4、8 题对应 5.5/5.7，第 2、5、6 题对应 5.6/5.10，第 3、9 题对应 5.4/5.11/5.12，第 7、10 题对应 5.5/5.6。
