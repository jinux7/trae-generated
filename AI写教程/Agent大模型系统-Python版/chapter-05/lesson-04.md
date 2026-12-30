# 5.4 LangChain createAgent 原理：执行循环与流式输出
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

上一节结尾，咱们留了个尾巴：手写的“查订单 → 再让模型给结论”是写死两轮的，如果模型第一轮不想调工具、或者第一轮想连续查三次，手写代码就得改。

正常的做法是写一个循环：只要模型还在要工具，就一直转下去。

那问题来了——这个循环，LangChain 已经帮我们写好了，它叫 `create_agent`。但“直接用”和“知道它在干嘛”是两码事。这一节咱们做三件事：先把它跑起来，再把它和咱们手写的循环逐行对上号，最后学会用流式输出把中间过程“看见”。

PS：以下基于 langchain 1.x（写作时版本 1.7.x）。`create_agent` 从 `langchain.agents` 导入；老版本里的 `langgraph.prebuilt.create_react_agent` 已经标记弃用，官方建议迁到 `create_agent`。

## 先把售后助手搭起来

沿用上一节的假数据，咱们把工具和模型放到两个文件里，后面十几节都用它。

`data.py`：

```python
ORDERS = {
    "A1024": {"amount": 399, "days_since_delivery": 3, "category": "小家电", "status": "已完成"},
    "B2048": {"amount": 2600, "days_since_delivery": 12, "category": "数码", "status": "已完成"},
    "C4096": {"amount": 89, "days_since_delivery": 1, "category": "生鲜", "status": "运输中"},
}
```

`tools.py`：

```python
import json
from langchain.tools import tool
from data import ORDERS

@tool
def query_order(order_id: str) -> str:
    """根据订单号查询订单详情。用户提到订单号或追问订单情况时使用。"""
    if order_id not in ORDERS:
        return json.dumps({"error": f"订单 {order_id} 不存在"}, ensure_ascii=False)
    return json.dumps({"order_id": order_id, **ORDERS[order_id]}, ensure_ascii=False)

@tool
def search_policy(keyword: str) -> str:
    """查询售后政策。涉及“能不能退”“多久内可退”“生鲜怎么处理”等问题时使用。"""
    policies = {
        "七天": "普通商品签收 7 天内支持无理由退款。",
        "生鲜": "生鲜类商品不支持无理由退款，质量问题需人工核实。",
        "审核": "退款金额超过 2000 元需要人工审核。",
    }
    return "\n".join(v for k, v in policies.items() if k in keyword) or "未找到相关政策。"
```

注意 `query_order` 返回的是 JSON 字符串而不是 dict。两种都行（返回 dict 会被自动序列化），但显式 `json.dumps(..., ensure_ascii=False)` 有个好处：中文保持原样，模型读起来更顺，调试打印也好看。

`agent_demo.py`：

```python
from langchain.agents import create_agent
from langchain_openai import ChatOpenAI
from tools import query_order, search_policy

model = ChatOpenAI(
    model="deepseek-chat",
    base_url="https://api.deepseek.com",
    api_key="sk-你的key",
    temperature=0,
)

agent = create_agent(
    model=model,
    tools=[query_order, search_policy],
    system_prompt="你是售后分诊助手。涉及订单的问题必须先查订单；涉及规则的问题必须先查政策；最后给出结论和依据。",
)

result = agent.invoke({"messages": [{"role": "user", "content": "订单 B2048 我不想要了，能退吗？"}]})

for msg in result["messages"]:
    print(type(msg).__name__, "|", msg.content[:80])
```

跑起来，你会看到 `result["messages"]` 里有一串消息，大概长这样：

```text
HumanMessage | 订单 B2048 我不想要了，能退吗？
AIMessage |                       ← 带 tool_calls，content 为空
ToolMessage | {"order_id": "B2048", "amount": 2600, ...}
AIMessage |                       ← 可能又带了 search_policy 的 tool_calls
ToolMessage | ...
AIMessage | 订单 B2048 金额 2600 元，已签收 12 天……
```

注意到了吗？我们只调了一次 `agent.invoke`，但中间发生了好几轮“模型 → 工具 → 模型”。这个循环，就是 `create_agent` 帮我们转起来的。

## 执行循环：它和手写 ReAct 到底哪里对应

先看一张图，这是 `create_agent` 编译出来的图在“没有中间件”时的骨架：

```text
        START
          │
          ▼
      ┌────────┐   tool_calls 为空      ┌──────┐
      │ model  │ ─────────────────────▶ │ END  │
      └────────┘                        └──────┘
          ▲                                 ▲
          │ 有待执行 tool_call              │
          │                                 │
      ┌────────┐   执行完所有工具，回填     │
      │ tools  │ ─────────────────────────┘
      └────────┘   ToolMessage 后就回到 model
```

只有两个业务节点：`model` 和 `tools`。它们之间靠条件边连接。如果你有中间件，图上还会多出 `xxx.before_model`、`xxx.after_model` 之类的节点，位置在 `model` 前后；有 `tools` 时，`model` 后面先经过 `after_model` 再决定去向。这些 5.10 会细讲。

现在咱们把手写版和 `create_agent` 版逐行对照：

| 手写循环里的动作 | `create_agent` 里谁在做 | 对应源码位置（1.7.x） |
| --- | --- | --- |
| 把 system prompt 和 messages 拼起来 | `model_node` 里的 `_execute_model_sync`：先 `_get_bound_model`，再把 `system_message` 放在消息列表最前 | `langchain/agents/factory.py` |
| 把工具声明塞给模型 | `bind_tools(final_tools, ...)`，并处理结构化输出工具和 `tool_choice` | `factory.py` 的 `_get_bound_model` |
| 调用模型 | `model_.invoke(messages)` | `_execute_model_sync` |
| 判断有没有 `tool_calls` | 条件边 `_make_model_to_tools_edge`：没有 `tool_calls` 就去 `END` | `factory.py` 末尾 |
| 执行工具、构造 `ToolMessage` | `ToolNode`，通过 `_pending_tool_call_sends` 用 `Send("tools", [tool_call])` 把每个待执行的调用作为独立任务派发 | `langgraph/prebuilt/tool_node.py` |
| 把结果塞回消息列表 | `ToolMessage` 作为节点输出写回 state 的 `messages` 通道，`add_messages` reducer 负责追加 | `langgraph/graph/message.py` |
| 回到模型、继续循环 | 条件边 `_make_tools_to_model_edge`：默认回到 `loop_entry_node`（通常是 `before_model` 或 `model`） | `factory.py` 末尾 |
| 防止无限循环 | 编译后的图用 `.with_config({"recursion_limit": 9999})` 设置了递归上限，你可以在调用时覆盖 | `factory.py` 的 `create_agent` 末尾 |

你看，`create_agent` 没有变魔法。它做的事情，就是把手写循环里的 `if / while`，变成了图里的**节点和条件边**；把“执行工具”这件事，变成了一个独立的 `ToolNode`；把“消息追加”这件事，交给 `messages` 通道上的 reducer。

多做的那部分，是咱们手写版里没写、但迟早要写的：

- 工具名不存在、参数不合法、工具抛异常时，自动变成 `status="error"` 的 `ToolMessage` 还给模型，而不是让程序崩掉；
- 多个 `tool_calls` 会被拆成多个任务并行执行；
- 支持 `return_direct=True` 的工具，执行完直接结束，不再回模型；
- 支持工具直接返回 `Command`，可以更新状态、跳转节点；
- 支持在 `model` 前后插入中间件节点；
- 支持 checkpointer 持久化，对话可以跨请求继续。

这些能力咱们会在 5.5 到 5.12 一个个拆开。

## 终止条件：循环什么时候停

这是初学最常见的困惑：“它会不会一直转下去？”咱们把出口列清楚：

1. **模型不再要工具**：最后一条 `AIMessage` 的 `tool_calls` 为空，条件边直接去 `END`。这是最正常的出口。
2. **工具设置了 `return_direct=True`**：工具执行完，`_make_tools_to_model_edge` 发现这次执行的所有工具都是直返，直接去结束节点。适合“调用完就结束”的终端动作。
3. **用了结构化输出且已拿到结果**：`structured_response` 非空时会结束循环（5.9 讲结构化输出时会再提）。
4. **中间件跳转 `jump_to="end"`**：比如调用次数超限、敏感词拦截，可以主动结束。
5. **递归上限**：图默认 `recursion_limit` 是 9999（`create_agent` 显式设的），超过就抛 `GraphRecursionError`。生产环境建议主动调低，比如 25，配合调用次数中间件。

对第 5 条要多说一句：9999 是“给你别随便断”的保险丝，不是给你的循环加保险。真正想控制成本，用 5.6 要讲的 `ModelCallLimitMiddleware`，或者调用时传：

```python
result = agent.invoke(
    {"messages": [{"role": "user", "content": "..."}]},
    config={"recursion_limit": 25},
)
```

## 流式输出：把中间过程“看见”

`invoke` 的问题是：它把所有步骤跑完才一次性返回。用户在界面上盯着空白屏幕十秒钟，体验很差。而且你调试的时候，也不知道模型到底调了什么工具。

用 `stream` 就能看到过程。`CompiledStateGraph`（也就是 `agent`）的 `stream` 支持 `stream_mode` 参数，常用的有这几种：

| `stream_mode` | 每次吐出什么 | 用来干嘛 |
| --- | --- | --- |
| `"updates"` | `{节点名: 该节点的状态更新}` | 看每一步谁跑了、产出了什么 |
| `"values"` | 当前完整的 state 快照 | 想看全量状态时用，输出比较大 |
| `"messages"` | `(消息块, 元数据)` | 做打字机效果，逐 token 输出模型文本 |
| `"custom"` | 工具或节点用 `stream_writer` 写的自定义数据 | 工具执行进度条之类 |
| `"tasks"` / `"checkpoints"` / `"debug"` | 任务起止、检查点、调试事件 | 排查问题时用 |

先看 `updates`，它最直观，也是这一章调试时最常用的：

```python
inputs = {"messages": [{"role": "user", "content": "订单 C4096 是生鲜，还在运输中，能退吗？"}]}

for chunk in agent.stream(inputs, stream_mode="updates"):
    for node_name, update in chunk.items():
        print(f"\n===== 节点：{node_name} =====")
        for msg in update.get("messages", []):
            if getattr(msg, "tool_calls", None):
                print("  想调工具：", [(c["name"], c["args"]) for c in msg.tool_calls])
            else:
                print(" ", type(msg).__name__, ":", str(msg.content)[:120])
```

输出大概长这样：

```text
===== 节点：model =====
  想调工具： [('query_order', {'order_id': 'C4096'})]

===== 节点：tools =====
  ToolMessage : {"order_id": "C4096", "amount": 89, "days_since_delivery": 1, "category": "生鲜", "status": "运输中"}

===== 节点：model =====
  想调工具： [('search_policy', {'keyword': '生鲜'})]

===== 节点：tools =====
  ToolMessage : 生鲜类商品不支持无理由退款，质量问题需人工核实。

===== 节点：model =====
  AIMessage : 订单 C4096 是生鲜且仍在运输中，按政策不支持无理由退款……
```

一眼就能看出：模型先查了订单，再查了生鲜政策，最后才回答。这个“分了三次模型调用、两次工具调用”的过程，在 `invoke` 的返回里是看不出来的（你只能看到消息列表变长了）。

如果要做“打字机”效果，就用 `messages` 模式。它会把每个 token 块和元数据一起吐出来：

```python
for chunk, metadata in agent.stream(inputs, stream_mode="messages"):
    if chunk.content:
        print(chunk.content, end="", flush=True)
```

注意 `messages` 模式下，工具返回的 `ToolMessage` 也会作为一条“消息”被吐出来，所以通常会看到 `metadata["langgraph_node"]` 是 `"model"` 还是 `"tools"`，据此决定要不要打印：

```python
for chunk, metadata in agent.stream(inputs, stream_mode="messages"):
    if metadata.get("langgraph_node") == "model" and chunk.content:
        print(chunk.content, end="", flush=True)
```

你还可以同时开多个模式，此时每个输出是 `(mode, payload)` 二元组：

```python
for mode, payload in agent.stream(inputs, stream_mode=["updates", "messages"]):
    if mode == "updates":
        print("\n[update]", list(payload.keys()))
```

注意一个容易踩的坑：**`stream` 是同步生成器，如果你在 FastAPI 这类异步框架里，要用 `astream`**，配合 `async for`，否则会阻塞事件循环。

## 常见参数一览：先认个脸

`create_agent` 的签名不算短，咱们先把常用参数认一遍，后面用到哪个再细讲哪个：

| 参数 | 作用 | 咱们在哪节细讲 |
| --- | --- | --- |
| `model` | 模型实例或 `"provider:model"` 字符串，字符串会走 `init_chat_model` | 本节 |
| `tools` | 工具列表，可以是 `@tool` 工具、普通函数、dict | 本节 |
| `system_prompt` | 字符串或 `SystemMessage`，每次调模型时放在最前面 | 本节、5.6 |
| `middleware` | 中间件列表，1.x 最重要的扩展点 | 5.6、5.10 |
| `response_format` | 结构化输出策略或 Pydantic 类 | 5.9 |
| `state_schema` | 扩展 Agent 状态（比如加个计数器） | 5.5、5.9 |
| `context_schema` | 运行时上下文类型（用户、租户、数据库连接） | 5.5 |
| `checkpointer` | 持久化，配合 `thread_id` 做多轮记忆 | 本节、5.13 |
| `store` | 跨线程的长期存储 | 5.13 |
| `interrupt_before` / `interrupt_after` | 在指定节点前后暂停，做人工介入 | 5.8 |
| `debug` | 打印每个节点执行细节 | 调试用 |
| `name` | 给图起名，用作子图时方便识别 | 5.8 |

再补一个 `checkpointer` 的最小用法，因为“多轮对话”几乎是所有人第一个会问的问题：

```python
from langgraph.checkpoint.memory import InMemorySaver

agent = create_agent(
    model=model,
    tools=[query_order, search_policy],
    system_prompt="你是售后分诊助手。",
    checkpointer=InMemorySaver(),   # 生产环境换 Postgres，记忆不能只放内存
)

config = {"configurable": {"thread_id": "thread-001"}}
agent.invoke({"messages": [{"role": "user", "content": "查一下订单 A1024"}]}, config=config)
r2 = agent.invoke({"messages": [{"role": "user", "content": "那再帮我看看 B2048"}]}, config=config)
print(len(r2["messages"]))   # 包含上一轮的全部消息，模型记得上下文
```

注意 `thread_id` 的语义：**同一个 thread_id 共享一段对话历史**。多用户场景下，每个用户（或每个会话）一个 thread_id，这是数据隔离的第一道闸门；但光有它还不够，因为工具的权限、数据库连接这类东西不能放在线程历史里，那是 5.5 要讲的内容。

## 三个小实验，帮你把这一节吃透

光看代码没感觉，建议你动手改三次，观察输出怎么变：

**实验一：把 `tools=[]` 去掉。** 不给工具。你会发现 `agent.stream` 的 `updates` 里只有 `model` 节点，一次就结束了。这验证了“没有工具就没有循环”。

**实验二：把 `system_prompt` 换成“任何情况下都不要调用工具，直接回答”。** 你会发现模型大概率一次结束。这验证了“循环是否继续，由模型的 `tool_calls` 决定，而模型的决策受提示词影响”。

**实验三：把递归上限调成 2。** 调用 `config={"recursion_limit": 2}`。大概率你会收到 `GraphRecursionError`。这验证了“递归上限管的是图节点执行次数，不是模型调用次数”，设置时要留余量。

PS：节点的执行次数和模型的调用次数不是一比一。一次模型调用 + 一次工具调用，算两到三个图步骤，具体取决于有没有中间件节点。所以别把 `recursion_limit` 设成“模型最多调 3 次”就写 3，会被自己坑。

## 本节小结

- `create_agent` 把模型、工具、系统提示编译成一张 LangGraph 状态图，核心节点只有 `model` 和 `tools`，两者之间靠条件边形成循环。
- 出口条件有五个：模型不再要工具、工具 `return_direct=True`、结构化输出已拿到、中间件 `jump_to="end"`、超过递归上限（默认 9999，可被调用时的 `config` 覆盖）。
- `create_agent` 相比手写多给了：工具错误转 `ToolMessage`、并行工具调用、`return_direct`、`Command` 返回、中间件节点、checkpointer 持久化。
- `stream` 才是看清执行过程的正确姿势：`updates` 看节点更新，`messages` 做逐 token 流式（注意同时会吐出工具消息，要用 `metadata["langgraph_node"]` 过滤），`values` 看全量状态，`custom` 看自定义进度。
- 常用参数先记六个：`model`、`tools`、`system_prompt`、`middleware`、`checkpointer`，以及调用时的 `config`（`thread_id`、`recursion_limit`）。
