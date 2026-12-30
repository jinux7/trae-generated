# 5.8 LangChain × LangGraph 分层编排：组合确定性流程与自主 Agent
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

咱们先把上一节留下的问题摆到桌面上。

你现在手里有两样东西：一个是 `create_agent` 编出来的“自主 Agent”，模型自己决定调什么工具、转几轮；另一个是 LangGraph 手搭的“确定性图”，哪一步走哪里全写在代码里。

那真实项目到底用哪个？

我的经验是：**大多数上线项目，两个都要用，而且要用在不同的层级上**。这句话听着像和稀泥，但工程上确实如此。你看售后工单这个场景：

- “先解析工单、再查订单、再查政策”，这是流程，顺序是业务规定的，不能让模型自由发挥；
- “根据用户描述判断该查哪些资料、要不要查物流、怎么组织结论”，这是判断，交给 Agent 更合适；
- “金额超过 2000 必须人工审批”，这是合规红线，必须是代码里的条件分支；
- “审批通过后发退款、生成回复”，这是流程收尾。

所以架构就变成了：**外层是确定性图，里面嵌一个自主 Agent 节点**。这一节咱们就把这个“分层的售后工单图”搭出来。

## 先给个判断标准：什么时候别让 Agent 自主

每次有人问我“这一步该不该交给 Agent”，我都会反问他四个问题：

| 问题 | 如果答案是“是” | 结论 |
| --- | --- | --- |
| 这一步的步骤是不是每次固定？ | 先查 A 再查 B，顺序不能乱 | 用图节点，别用 Agent |
| 这一步有没有合规/审计要求？ | 必须留痕、必须按规则判断 | 用代码和图，别交给模型 |
| 这一步会不会重复做同一个决策？ | 每次都要判断同一套规则 | 写成纯函数，图里调 |
| 这一步的信息够不够做决策？ | 需要模型自己探索、查资料、试错 | 交给 Agent |

反过来说，什么时候把这一步交给 Agent：**输入信息不完整、需要模型自己决定“接下来查什么”、子任务可以独立完成、结果可以用一个结构化 schema 约束**。

注意最后半句。“结果可以用结构化 schema 约束”——这是分层能成立的关键。如果子 Agent 吐出来的是一段自由文本，外层图就没法可靠地根据它做分支。所以咱们必须给 Agent 一个**结果契约**。

## 两种嵌法：节点函数 vs 子图

把 Agent 放进图里，有两种写法，各有用处。

### 写法一：Agent 作为节点函数里的一个调用

```python
def triage_node(state: TicketState) -> dict:
    sub_result = triage_agent.invoke({
        "messages": [{"role": "user", "content": build_triage_prompt(state)}]
    })
    data = sub_result["structured_response"]   # 约定的结构化结果
    return {
        "category": data.category,
        "need_human": data.need_human,
        "triage_reason": data.reason,
    }
```

这种写法像“在节点里调一个外部服务”。好处是隔离干净：子 Agent 内部的消息、工具调用不会污染外层图的状态，你只取你要的字段。适合“一次性分析、只要结论”的场景。

缺点是：外层 `stream(stream_mode="updates")` 只能看到 `triage_node` 这一步完成了，看不到子 Agent 内部调了哪些工具。想看内部过程，要么自己打日志，要么用写法二。

### 写法二：Agent 作为子图直接挂到图上

`create_agent` 返回的是个 `CompiledStateGraph`，它本身就能当节点：

```python
agent = create_agent(
    model=model,
    tools=[query_order, search_policy],
    system_prompt="你是售后分诊助手，负责判断订单是否可退以及是否需要人工审核。",
    response_format=TriageDecision,     # 结构化输出，作为结果契约
    name="triage_agent",                # 起个名，子图更好辨认
)

builder.add_node("triage", agent)
```

这里有几个必须注意的约束：

1. **状态要能对上**。子图读写的状态里都有 `messages`，所以外层 `TicketState` 也必须有一个 `messages` 通道，而且 reducer 要和 `add_messages` 兼容。外层收到的用户消息会直接流进子图，子图里模型和工具产生的消息也会写回外层（只要外层 redis 也是 `add_messages`）。
2. **子图用 `structured_response` 存结论**。外层 state 里要有对应字段才能接住它；或者干脆在一个节点里读 `state["structured_response"]`（前提是你给外层 state 也定义了它，或者直接用 `AgentState` 作为外层基类）。
3. **用 `name=` 命名**。不然多 Agent 场景下，图里会出现一堆 `model`、`tools` 节点，谁也分不清是谁的。

写法二的好处是**状态共享、流式可见**：用 `stream(..., subgraphs=True)` 时，子图内部的步骤也能被流出来；checkpoint 也会按命名空间存下子图的进度。代价是状态耦合更紧：子图往 `messages` 里写的东西会留在外层，外层得考虑“这些中间消息要不要展示给用户”。

咱们下面的完整示例用**写法二**，因为它最能体现“分层”的含义；你在实际项目里如果只想拿结论、不想共享消息，可以退回写法一。

## 结果契约：让子 Agent 的输出能被图消费

所谓契约，就是“外层图期望从 Agent 那里拿到什么”。咱们定义成 Pydantic 模型：

```python
from typing import Literal
from pydantic import BaseModel, Field

class TriageDecision(BaseModel):
    category: Literal["退货", "换货", "仅退款", "咨询"] = Field(description="工单类别")
    need_human: bool = Field(description="是否需要人工审核")
    reason: str = Field(description="一句话依据，必须引用订单或政策事实")
```

然后告诉 `create_agent`：`response_format=TriageDecision`。运行时，当模型认为信息够了，它会以“调用一个结构化输出工具”的形式给出符合 schema 的参数，LangChain 把参数解析成 `TriageDecision` 对象，写进 `structured_response` 字段。

这样外层图就可以放心地写条件边：

```python
def route_after_triage(state: TicketState) -> str:
    return "human_review" if state.get("need_human_flag") else "execute"
```

注意这行代码有个伏笔：外层 condition 里读的是 `need_human_flag` 而不是直接读 `structured_response.need_human`。为什么？因为——这就是下面示例里要处理的一个细节：**子图输出的 `structured_response` 会写到外层状态里，但字段名不一定是你想要的那个**，所以咱们在 `after_triage` 这个节点里把它“翻译”成外层自己的字段，再决定路由。

## 完整示例：售后工单处理图

```text
START
  │
  ▼
intake（解析工单：订单号、诉求、金额）
  │
  ▼
lookup（确定性：查订单 + 查政策，写进 state）
  │
  ▼
triage（子图：create_agent，自主决定还要不要补充查询，输出 TriageDecision）
  │
  ▼
normalize（把 structured_response 翻成外层字段 need_human_flag / category / reason）
  │
  ├── need_human = True ──▶ human_review（interrupt 等待人工审批）
  │                              │
  │                              ▼
  │                          execute（执行退款/生成回复）
  │                              │
  └──────────────┐               │
                 ▼               ▼
              finalize ◀─────────┘
                 │
                 ▼
                END
```

代码分几块，先看状态和节点：

```python
"""ticket_graph.py"""
import operator
from typing import Annotated, Literal, TypedDict
from langchain_core.messages import AnyMessage, AIMessage, HumanMessage
from langgraph.graph import StateGraph, START, END
from langgraph.graph.message import add_messages
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import interrupt, Command

from data import ORDERS, ORDER_TENANT
from tools import query_order, search_policy
from agent import triage_agent          # 上面用 create_agent 建好的子图

class TicketState(TypedDict):
    messages: Annotated[list[AnyMessage], add_messages]
    ticket_id: str
    order_id: str | None
    amount: int | None
    need_human_flag: bool
    category: str
    triage_reason: str
    approved: bool | None
    reply: str

def intake(state: TicketState) -> dict:
    """确定性解析：从用户消息里抽订单号，抽不到就置 None。"""
    text = state["messages"][-1].content
    order_id = next((oid for oid in ORDERS if oid in text), None)
    return {"order_id": order_id, "ticket_id": f"T-{order_id or 'UNKNOWN'}"}

def lookup(state: TicketState) -> dict:
    """确定性查数：只能查当前租户的订单，查不到就交给 triage 兜底。"""
    oid = state.get("order_id")
    if not oid or ORDERS.get(oid) is None:
        return {"amount": None}
    return {"amount": ORDERS[oid]["amount"]}

def build_triage_input(state: TicketState) -> str:
    facts = f"工单信息：订单号={state.get('order_id')}, 金额={state.get('amount')}"
    return (
        "请对以下售后工单做分诊，先自行补充查询必要信息，再给出结论。\n"
        f"{facts}\n用户原话：{state['messages'][-1].content}"
    )

def call_triage(state: TicketState) -> dict:
    """子图调用。注意：子图有自己的 messages，这里单独喂一份输入。"""
    result = triage_agent.invoke({"messages": [HumanMessage(build_triage_input(state))]})
    decision = result["structured_response"]      # TriageDecision 实例
    return {
        "category": decision.category,
        "triage_reason": decision.reason,
        "need_human_flag": decision.need_human,
    }

def human_review(state: TicketState) -> Command:
    """人工审批：interrupt 暂停，等外部 resume 后继续。"""
    verdict = interrupt({
        "ticket_id": state["ticket_id"],
        "category": state.get("category"),
        "amount": state.get("amount"),
        "reason": state.get("triage_reason"),
        "question": "是否批准该售后申请？",
    })
    approved = bool(verdict.get("approved")) if isinstance(verdict, dict) else bool(verdict)
    return Command(goto="execute", update={"approved": approved})

def execute(state: TicketState) -> dict:
    if state.get("need_human_flag") and state.get("approved") is False:
        return {"reply": f"很抱歉，工单 {state['ticket_id']} 的人工审核未通过。依据：{state.get('triage_reason')}"}
    return {"reply": f"已为您登记处理（{state.get('category')}），工单号 {state['ticket_id']}。依据：{state.get('triage_reason')}"}

def finalize(state: TicketState) -> dict:
    msg = AIMessage(state["reply"])
    return {"reply": state["reply"], "messages": [msg]}

def route_after_triage(state: TicketState) -> str:
    return "human_review" if state.get("need_human_flag") else "execute"
```

再看建图和编译：

```python
builder = StateGraph(TicketState)
builder.add_node("intake", intake)
builder.add_node("lookup", lookup)
builder.add_node("triage", call_triage)      # 这里用节点函数包了一层，便于控制输入
builder.add_node("human_review", human_review)
builder.add_node("execute", execute)
builder.add_node("finalize", finalize)

builder.add_edge(START, "intake")
builder.add_edge("intake", "lookup")
builder.add_edge("lookup", "triage")
builder.add_conditional_edges(
    "triage",
    route_after_triage,
    {"human_review": "human_review", "execute": "execute"},
)
builder.add_edge("execute", "finalize")
builder.add_edge("finalize", END)

ticket_graph = builder.compile(checkpointer=InMemorySaver())
```

跑一次普通工单（不需要人工审核）：

```python
config = {"configurable": {"thread_id": "ticket-001"}}
result = ticket_graph.invoke(
    {"messages": [HumanMessage("订单 A1024 的咖啡机坏了，我要退货")]},
    config=config,
)
print(result["category"], result["need_human_flag"], result["reply"])
```

跑一次需要人工审批的大额工单：

```python
config = {"configurable": {"thread_id": "ticket-002"}}
out = ticket_graph.invoke(
    {"messages": [HumanMessage("订单 B2048 不想要了，退款 2600 元")]},
    config=config,
)

# 图在 human_review 的 interrupt 处停下，invoke 返回已执行到的状态
# 你从返回值的 "__interrupt__" 里能看到待审批内容（不同版本表现形式略有差异，打印出来看看最准）
print(out.get("__interrupt__"))

# 人工审批通过，从断点继续
final = ticket_graph.invoke(Command(resume={"approved": True}), config=config)
print(final["reply"])
```

这段代码里，你能看到分层编排的四个标准动作：

1. **确定性前置**：`intake`、`lookup` 用代码解析和查数，不依赖模型；
2. **自主子任务**：`call_triage` 调用 `create_agent` 子图，让模型自己决定查什么、怎么判断；
3. **结果契约**：子图用 `response_format=TriageDecision` 输出结构化结果，外层把它翻成 `need_human_flag`、`category` 等字段；
4. **确定性分支与人工闸门**：`need_human_flag` 决定是否走 `interrupt` 的人工审批，审批结果用 `Command(resume=...)` 送回。

注意一个细节：`call_triage` 里没有把外层 `state["messages"]` 原样丢给子图，而是重新拼了一条 `HumanMessage`。为什么？因为外层的消息里可能已经混进了上一轮的工具结果、系统提示的摘要，直接丢给子图会让它“看到不该看的”。**跨层传数据时，显式构造输入比共享历史更安全**，这也是数据隔离思路在分层编排里的延续。

PS：如果你用写法二（`add_node("triage", triage_agent)`）直接挂子图，就要保证外层和子图的状态 schema 兼容，并且想清楚子图产生的消息要不要留在外层。两种写法没有绝对对错，关键看你要“隔离”还是“共享”。

## 分层的收益和复杂度成本

分层编排不是天上掉馅饼的事。咱们把账算清楚：

| 收益 | 具体是什么 |
| --- | --- |
| 可控性 | 关键步骤顺序、合规分支由代码保证，不依赖模型“自觉” |
| 可测性 | 确定性节点可以写单测；Agent 子任务可以单独评测 |
| 可恢复 | checkpointer 让整张图支持断点续跑、人工审批跨天也能接着走 |
| 可审计 | 每一步状态变化都有记录，出了问题能定位到节点 |
| 可替换 | 把 Agent 子图换成 v2 版本、或者换成别的模型，外层图不动 |
| 职责清楚 | 流程归图，判断归 Agent，规则归代码 |

| 成本 | 具体是什么 |
| --- | --- |
| 概念更多 | 要同时懂 State、reducer、条件边、interrupt、子图状态 |
| 状态设计难 | 什么放 messages、什么放业务字段、什么放 context，一开始就要想清楚 |
| 调试链路长 | 子图里出问题，要看嵌套的流、checkpoint 命名空间、父图状态 |
| 消息污染风险 | 子图消息写回父图、父子共用 messages，容易把中间过程暴露给用户 |
| 过度设计风险 | 三步就能搞定的事，画十个节点的图，维护成本远高于收益 |

我自己的经验是：**当流程里有“必须这样走”“必须人工点头”“必须留痕”的环节时，分层是划算的；当流程就是“问一句、查一次、答一句”时，直接用 `create_agent` 就够了，别画图**。

## 本节小结

- 判断标准：步骤固定、有合规审计要求、规则可枚举的，用图节点或纯函数；信息不全、需自主探索、可用 schema 约束结果的，交给 Agent 节点。
- 两种嵌法：在节点函数里调 `agent.invoke(...)` 取结论（隔离好、内部不可见），或把 `create_agent` 的编译产物直接 `add_node` 当子图（状态共享、流式可见、需状态 schema 兼容）。
- 结果契约用 `response_format=PydanticModel`，子图输出落到 `structured_response`，外层再翻译成自己的业务字段，避免直接依赖子图内部结构。
- 售后工单图的分层是：确定性前置（intake / lookup）→ 自主子图（triage）→ 规范化字段 → 确定性分支与 `interrupt` 人工审批 → 执行与收尾；恢复时用 `Command(resume=...)`。
- 跨层传输入要显式构造，不要把外层全部消息原样丢给子图；分层的收益是可控、可测、可恢复、可审计，成本是概念多、调试链路长，简单流程别过度设计。
