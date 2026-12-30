# 5.7 LangGraph 状态图执行模型：State Channel、节点调度与条件分支
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

咱们先把话说开：前面几节用 `create_agent` 很爽，一行代码一个 Agent。但你有没有觉得哪里不对劲？

比如售后助手，业务同学说：“用户投诉里如果提到‘赔偿’，这一步必须走人工；没提就是普通流程，直接自动回复。”这种“固定规则的路由”，你用提示词让模型自己判断，它可能十次对八次；你写成 `if`，它十次对十次。

再比如“先查订单、再查政策、再把两个结果合并，最后让模型总结”，这个顺序是业务规定的，不是模型决定的。这时候你要的不是“自主”，而是“可控”。

**LangGraph 就是为可控而生的**。它把流程画成一张状态图：节点是干活的函数，边是流程的走向，状态是在节点之间流动的数据。这一节咱们手搭一个图，把它的四个核心概念（State Channel、reducer、节点与边、循环与跳转）弄明白。5.8 再把 `create_agent` 塞进图里，完成分层编排。

PS：以下基于 langgraph 1.3.x（写作时版本），API 从 `langgraph.graph`、`langgraph.types` 导入。

## 为什么 Agent 本质上是状态机 / 图

抛开框架，一个多步骤 Agent 运行起来是这样的：

```text
收到用户消息 → 判断意图 → 调用工具 → 拿到结果 → 再判断 → 生成回答
                  ↑                            │
                  └──────── 不满意就再来一轮 ←──┘
```

每一步都有“现在处于什么状态”；每一步都在做一些决策，决定下一步去哪儿；有些步骤会绕回去形成循环。这不就是状态机吗？再加上“状态可以存下来、可以恢复到某一步、可以并行跑几条分支”，就成了状态图。

所以别把 LangGraph 当成另一个神秘框架。它做的事情非常朴素：

1. 定义一张图，图上有一组**状态通道（Channel）**；
2. 每个**节点**是一个普通 Python 函数，读状态、返回“我要更新哪些字段”；
3. **边**决定下一个节点是谁，可以是固定的，也可以是根据状态算出来的；
4. 运行时按“超步（super-step）”推进：当前这一批节点执行完，把它们的更新按 reducer 合并进状态，再决定下一批节点。

## State Channel 与 reducer：状态更新的两条铁律

图的第一个定义是 State Schema。怎么写？用 `TypedDict`：

```python
from typing import Annotated, TypedDict
from langchain_core.messages import AnyMessage
from langgraph.graph.message import add_messages

class ChatState(TypedDict):
    messages: Annotated[list[AnyMessage], add_messages]   # 追加
    route: str                                              # 覆盖
    policy_hits: Annotated[list[str], operator.add]        # 拼接
```

这里藏着一个最重要的概念：**每个字段是一个独立的 channel，channel 怎么更新由它自己的 reducer 决定**。

- 没有 reducer 的字段（比如 `route: str`），默认行为是**覆盖**：这次返回 `{"route": "policy"}`，旧值就被替掉。
- 挂了 reducer 的字段，行为是**合并**：`messages` 挂了 `add_messages`，返回 `{"messages": [msg]}` 是“追加一条”，而不是把整个列表换掉；`policy_hits` 挂了 `operator.add`，两个列表会拼起来。

`add_messages` 比普通 `operator.add` 聪明一点，它能识别几种特殊情况：

- 新消息和老消息 `id` 相同 → 用新的替换旧的（更新某条消息）；
- 传入 `RemoveMessage(id=...)` → 删除对应消息；
- 传入的 dict 这种消息字面量 → 自动转成 `HumanMessage` / `AIMessage` 等。

第二件必须知道的事：**同一超步里，多个节点往同一个无 reducer 的 channel 写值，会报错**（`InvalidUpdateError`）。因为框架没法替你决定听谁的。要么加 reducer，要么别让它们并行写同一个字段。

```python
import operator

class CountState(TypedDict):
    logs: Annotated[list[str], operator.add]

def node_a(state) -> dict:
    return {"logs": ["A 完成"]}   # 追加，不是替换
```

反过来说，如果你自己写 reducer，它就是一个 `(旧值, 新值) -> 合并值` 的函数，比如“取最大值”“按 key 合并字典”都行：

```python
def keep_max(current: int, update: int) -> int:
    return max(current or 0, update)

class RiskState(TypedDict):
    risk_score: Annotated[int, keep_max]
```

咱们后面要用的 `AgentState` 其实就是一个普通的 State Schema：`messages` 挂 `add_messages`，其余字段各有标注。你理解了 channel 和 reducer，再看 5.9 的源码就顺了。

## 节点、普通边、条件边

节点就是一个函数，签名是 `(state) -> dict`（也可以返回 `None` 表示不改状态，或者返回 `Command` 表示既改状态又跳转）。**节点不需要声明自己读哪些字段，也不需要返回全量状态，只返回要改的部分**。

普通边是固定走向：执行完 A 一定去 B。条件边是“路由函数”：

```python
from langgraph.graph import StateGraph, START, END

builder = StateGraph(ChatState)
builder.add_node("classify", classify)
builder.add_node("retrieve", retrieve)
builder.add_node("direct_answer", direct_answer)
builder.add_node("merge", merge)

builder.add_edge(START, "classify")

builder.add_conditional_edges(
    "classify",
    lambda state: state["route"],           # 路由函数：读状态，返回一个 key
    {"policy": "retrieve", "direct": "direct_answer"},   # key → 目标节点
)

builder.add_edge("retrieve", "merge")
builder.add_edge("direct_answer", "merge")
builder.add_edge("merge", END)

graph = builder.compile()
```

看清楚这三个要点：

1. `START` 和 `END` 是两个特殊常量，代表图的入口和出口，**不是节点**；
2. 条件边的路由函数返回的是一个“选择”，可以在第三个参数里映射成节点名，也可以直接返回节点名（或者返回 `END`）；
3. 所有分支最终要能走到 `END`，否则会走进死胡同（编译时可能不报错，运行时才发现某条路径没出口）。

## 循环与递归上限：图不怕绕，怕的是停不下来

条件边可以指回前面的节点，这就是循环。LangGraph 用一个叫 **递归上限（recursion limit）** 的东西来兜底：图的默认 `recursion_limit` 是 25 个超步，超过就抛 `GraphRecursionError`。

```python
result = graph.invoke(
    {"messages": [{"role": "user", "content": "我要退单"}]},
    config={"recursion_limit": 10},
)
```

注意“超步”这个概念。假设某个超步里同时跑了 3 个并行节点，它只算一步，不算三步。所以如果你的图里有并行分支，上限要给得比“节点数”宽松一点。

还有一个细节：递归上限管的是“图走了多少步”，和调用了几次模型是两回事。这点前面提过，面试也爱问。

## Command：既更新状态，又指定去哪

除了“节点返回 dict，边决定去哪”，还有一种写法：节点直接返回 `Command`，把“更新状态”和“跳转”打包在一个返回值里：

```python
from langgraph.types import Command

def classify(state) -> Command:
    q = state["messages"][-1].content
    if any(k in q for k in ["退", "换", "生鲜"]):
        return Command(goto="retrieve", update={"route": "policy", "policy_hits": []})
    return Command(goto="direct_answer", update={"route": "direct"})
```

用了 `Command` 以后，你就不用在 `add_conditional_edges` 里写路由了，图在节点返回时直接按 `goto` 走。两种写法都能达成目的，区别是：

| 对比 | 条件边 `add_conditional_edges` | 节点返回 `Command` |
| --- | --- | --- |
| 路由逻辑写在哪 | 独立的函数，读 state | 节点函数内部 |
| 图结构可见性 | 编译前就能一眼看出所有分支 | 分支藏在节点代码里，画图时看不到明显的边 |
| 适合场景 | 路由逻辑简单、想统一管理 | 节点本身已经算出了结论，顺带跳转最自然 |
| 配合中间件 | 中间件用 `jump_to` 走条件边 | 工具返回 `Command` 很常见（比如转人工） |

咱们的推荐是：**路由规则简单清晰就用条件边，节点计算结果天然决定去向就用 `Command`**，别在一个图里两套混着用，容易乱。

这里还有个小坑：`Command.update` 里返回的字段同样要过 reducer。比如 `update={"messages": [AIMessage(...)]}` 是追加，不是替换。

## Send：把一条路拆成并行几条路

前面的例子都是“一条路往前走”。现实里还有“把一个列表拆开，每个元素派一个任务并行处理，最后汇总”的场景。

比如用户一条消息里同时问了三个政策：“七天无理由、生鲜、大额审核分别怎么规定？”这时候可以并行查三次，而不是排队查三次。

`Send` 就是干这个的。它出现在条件边（或 `Command.goto`）的返回值里：

```python
from langgraph.types import Send

POLICY_KEYWORDS = ["七天", "生鲜", "审核"]

def fan_out(state):
    q = state["messages"][-1].content
    targets = [k for k in POLICY_KEYWORDS if k in q] or ["七天"]
    return [Send("retrieve_one", {"keyword": k}) for k in targets]

def retrieve_one(state: dict) -> dict:
    # 注意：被 Send 派发的节点，收到的是 Send 里传的 payload，而不是完整图状态
    return {"policy_hits": [search_policy_text(state["keyword"])]}

builder.add_conditional_edges("classify", fan_out, ["retrieve_one"])
builder.add_edge("retrieve_one", "merge")
```

几个要点：

- `Send("节点名", payload)` 里的 payload 会成为那个节点收到的“局部状态”，它通常只带自己需要的字段，而不是全量状态；
- 如果多个 `Send` 派发到同一个节点，它们会**并行执行**，输出通过 channel 的 reducer 合并（所以 `policy_hits` 必须有 `operator.add`，不然就撞车了）；
- 并行分支汇合到 `merge` 时，`merge` 会等所有分支都跑完才执行。

## 完整跑一遍：分类 → 检索 / 直接回答 → 合并

把上面的零件拼起来，写一个能跑的脚本。为了让你专注在图上，分类和检索先用规则函数，不调模型：

```python
import operator
from typing import Annotated, TypedDict
from langchain_core.messages import AnyMessage, AIMessage
from langgraph.graph import StateGraph, START, END
from langgraph.graph.message import add_messages

POLICIES = {
    "七天": "普通商品签收 7 天内支持无理由退款。",
    "生鲜": "生鲜类商品不支持无理由退款，质量问题需人工核实。",
    "审核": "退款金额超过 2000 元需要人工审核。",
}

class ChatState(TypedDict):
    messages: Annotated[list[AnyMessage], add_messages]
    route: str
    policy_hits: Annotated[list[str], operator.add]
    answer: str

def classify(state: ChatState) -> dict:
    q = state["messages"][-1].content
    route = "policy" if any(k in q for k in POLICIES) else "direct"
    print(f"[classify] 路由 = {route}")
    return {"route": route}

def retrieve(state: ChatState) -> dict:
    q = state["messages"][-1].content
    hits = [v for k, v in POLICIES.items() if k in q]
    print(f"[retrieve] 命中政策 {len(hits)} 条")
    return {"policy_hits": hits}

def direct_answer(state: ChatState) -> dict:
    print("[direct_answer] 生成固定回复")
    return {"answer": "您好，我在的。请告诉我订单号或您的具体问题。"}

def merge(state: ChatState) -> dict:
    if state.get("policy_hits"):
        answer = "根据售后政策：" + "；".join(state["policy_hits"])
    else:
        answer = state.get("answer") or "抱歉，我没有找到相关依据。"
    print("[merge] 汇总完成")
    return {"answer": answer, "messages": [AIMessage(answer)]}

builder = StateGraph(ChatState)
builder.add_node("classify", classify)
builder.add_node("retrieve", retrieve)
builder.add_node("direct_answer", direct_answer)
builder.add_node("merge", merge)
builder.add_edge(START, "classify")
builder.add_conditional_edges(
    "classify",
    lambda s: "policy" if s["route"] == "policy" else "direct",
    {"policy": "retrieve", "direct": "direct_answer"},
)
builder.add_edge("retrieve", "merge")
builder.add_edge("direct_answer", "merge")
builder.add_edge("merge", END)

graph = builder.compile()

for chunk in graph.stream(
    {"messages": [{"role": "user", "content": "生鲜签收了还能退吗？金额 2600 要不要审核？"}]},
    stream_mode="updates",
):
    print(chunk)
```

运行后输出大致是：

```text
[classify] 路由 = policy
{'classify': {'route': 'policy'}}
[retrieve] 命中政策 2 条
{'retrieve': {'policy_hits': ['生鲜类商品不支持无理由退款，质量问题需人工核实。', '退款金额超过 2000 元需要人工审核。']}}
[merge] 汇总完成
{'merge': {'answer': '根据售后政策：...', 'messages': [AIMessage(...)]}}
```

注意 `policy_hits` 走的是 `operator.add` 的合并语义：就算以后加上并行 `Send`，多个分支各返回一条，最终也会被 reducer 拼成完整列表。

你还可以把图打印出来看看长什么样：

```python
print(graph.get_graph().draw_mermaid())   # 生成 Mermaid 文本，贴到支持 Mermaid 的工具里就能看图
```

## 回头看看 create_agent 生成的图

现在把两件事放一起对照：

| 对比 | 咱们手搭的图 | `create_agent` 编译出的图 |
| --- | --- | --- |
| 节点 | `classify`、`retrieve`、`direct_answer`、`merge` | `model`、`tools`，以及中间件生成的 `xxx.before_model` / `xxx.after_model` 等 |
| 边 | 一个条件边（分类路由），其余固定边 | `model` → 条件边（有工具去 `tools` / 无工具去结束）；`tools` → 条件边（回 `model` 或结束） |
| 循环 | 一般没有（需要才加） | 天然是循环，靠 `tool_calls` 决定转不转 |
| State | 自定义字段，各带 reducer | `AgentState`：`messages` + `jump_to` + `structured_response` |
| 递归上限 | 默认 25 | `create_agent` 显式设成 9999 |
| 编译产物 | `CompiledStateGraph` | 同一个类型！ |

最后一行最值得记住：**`create_agent` 的返回值和你手写的 `graph` 是同一类东西**，都能 `.invoke()`、`.stream()`、`.compile` 之前长一样。所以 5.8 咱们可以毫不犹豫地把 Agent 当成一个节点或子图，塞进更大的图里。

PS：如果中间件写了 `before_model`，`create_agent` 会把图的入口设为第一个 `before_model` 节点，`tools` 执行完也回到第一个 `before_model` 节点，而不是直接回 `model`。这也是为什么“每轮循环都会重新走一遍 before_model”。5.10 会把这部分源码翻出来看。

## 本节小结

- LangGraph 用“状态通道 + 节点 + 边”描述流程：每个 state 字段是一个 channel，无 reducer 默认覆盖，挂 reducer（如 `add_messages`、`operator.add`）则合并；同一超步里多个节点写同一个无 reducer 的字段会报错。
- 节点是 `(state) -> dict` 的普通函数，只返回要更新的字段；普通边固定走向，条件边用路由函数从返回值映射到目标节点，`START`/`END` 是特殊常量。
- 图默认递归上限 25 个超步，可用 `config={"recursion_limit": ...}` 覆盖；并行节点只算一个超步。
- 节点可以返回 `Command(goto=..., update=...)` 把更新与跳转打包；条件边更适合集中管理路由。`Send("node", payload)` 用于把一个列表拆成多个并行任务，输出靠 reducer 合并。
- `create_agent` 生成的图只是“特定形状”的状态图：`model` 与 `tools` 两节点 + 条件边成环，默认递归上限 9999；两者的编译产物都是 `CompiledStateGraph`，因此可以互相嵌套。
