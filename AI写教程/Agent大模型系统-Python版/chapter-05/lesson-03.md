# 5.3 LangChain 核心组件：模型、消息、工具与 Runnable
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

咱们先写一行最简单的代码。不装架子，不搞封装，就是让模型说句话：

```python
from langchain.chat_models import init_chat_model

llm = init_chat_model(
    "deepseek-chat",
    model_provider="openai",
    base_url="https://api.deepseek.com",
    api_key="sk-你的key",
)
print(llm.invoke("用一句话说明什么是售后工单").content)
```

跑起来以后你会看到一段普通文本。然后你可能会想：就这？这不就是调了个 API、加了一层包吗？

别急。这一节的价值恰恰藏在“这层包”里。你把 `llm.invoke(...)` 换成 `llm.stream(...)`、`llm.batch([...])`，它全都能用；你在它前面加个提示词模板，中间加个 `|`，它还是一个能 `.invoke()` 的东西；你把工具 `bind_tools` 上去，它返回的消息里就多了 `tool_calls`。

**为什么这一套东西都能用同一种方式调用？** 这就是咱们这一节要弄明白的核心问题。答案叫 Runnable。而 Runnable 能成立，靠的是三个基本零件：统一的模型接口、统一的消息格式、统一的工具协议。

咱们一个一个拆。

PS：以下代码与接口基于 langchain 1.x（写作时版本 1.7.x），模型统一走 DeepSeek 的 OpenAI 兼容接口。

## 一、模型：为什么要 `init_chat_model` 这一层

直接调 `openai.OpenAI()` 不行吗？行。但你会发现，一旦你想换模型供应商，或者想临时换一个支持结构化输出的模型，代码里到处都是 `client.chat.completions.create(...)` 这种调用，改一次要动十处。

LangChain 的做法是抽一个 `BaseChatModel` 基类，规定所有聊天模型都长一个样：

| 你要做的事 | 统一方法 | 返回什么 |
| --- | --- | --- |
| 问一次 | `model.invoke(messages)` | `AIMessage` |
| 流式输出 | `model.stream(messages)` | 一串 `AIMessageChunk` |
| 批量问 | `model.batch([messages1, messages2])` | `AIMessage` 列表 |
| 异步版 | `ainvoke` / `astream` / `abatch` | 同上 |
| 绑定工具 | `model.bind_tools([...])` | 一个新的、带工具声明的模型 |
| 绑定参数 | `model.bind(temperature=0)` | 一个新的、带固定参数的模型 |

注意最后两行。`bind_tools` 和 `bind` 返回的**不是**“调用的结果”，而是“配置好的一次性模型对象”。这是函数式编程里很常见的思路：先把参数绑好，拿到一个“随时可以调用的东西”，最后再 `.invoke()` 触发。

用 `init_chat_model` 的好处是它能把不同供应商的差异统一掉。比如同样是 DeepSeek，你可以这么写：

```python
from langchain_openai import ChatOpenAI

model = ChatOpenAI(
    model="deepseek-chat",
    base_url="https://api.deepseek.com",
    api_key="sk-你的key",
    temperature=0,
    timeout=30,
)
```

这两种写法等价，`init_chat_model` 更“通用”，`ChatOpenAI` 更“显式”。咱们后面统一用 `ChatOpenAI`，因为参数看得清楚，出问题好查。

有个细节要提醒：`temperature` 这种参数，在需要结构化判断、要稳定输出的时候，建议直接设成 0。你不希望同一个订单问两遍，一遍说要人工审核、一遍说不用吧。

## 二、消息：AI 应用里的“通用语言”

模型接口统一了，那传给模型的东西也得统一。LangChain 把对话内容统一成 `BaseMessage` 的几个子类：

| 类 | 谁说的 | 常见用途 |
| --- | --- | --- |
| `SystemMessage` | 系统 | 角色设定、规则、输出格式要求 |
| `HumanMessage` | 用户 | 用户输入，或者“外部喂进来的问题” |
| `AIMessage` | 模型 | 模型的文本回复、`tool_calls`、思考内容 |
| `ToolMessage` | 工具 | 工具执行结果，必须带 `tool_call_id` 对应哪次调用 |

这些类可以从 `langchain.messages` 导入。它们看起来就是几个 `dataclass`，但有三个设计点特别重要，直接决定了你后面写 Agent 顺不顺。

**第一，消息不只是字符串，而是内容块（content blocks）。**

`message.content` 可以是字符串，也可以是一组内容块，用来表示图片、文本、工具调用、推理内容等：

```python
from langchain.messages import HumanMessage

msg = HumanMessage(content=[
    {"type": "text", "text": "看看这张照片，外壳是不是破了"},
    {"type": "image_url", "image_url": {"url": "https://example.com/a.jpg"}},
])

# 用标准化视图读内容块，不同供应商的格式差异会被抹平
for block in msg.content_blocks:
    print(block["type"])
```

`content_blocks` 是 1.x 里推荐的内容读取方式。它会把 OpenAI 的 `image_url`、Anthropic 的 `image`、模型返回的 `reasoning` 之类统一成一套类型（`text`、`image`、`tool_call`、`reasoning` 等）。你以后写中间件要处理消息，优先操作 `content_blocks`，而不是硬啃原始 dict。

**第二，`AIMessage.tool_calls` 是模型“想调工具”的唯一信号。**

模型返回的 `AIMessage` 如果带 `tool_calls`，长这样：

```python
AIMessage(
    content="",
    tool_calls=[
        {"name": "query_order", "args": {"order_id": "A1024"}, "id": "call_abc123"}
    ],
)
```

注意几个点：`args` 是模型给的参数，类型是 dict；`id` 是这次调用的唯一编号；`content` 很可能是空字符串（模型光顾着要工具，没说话）。咱们 5.4 要写的执行循环，判断“要不要继续循环”就是看 `tool_calls` 是否为空。

**第三，`ToolMessage` 必须带上 `tool_call_id`。**

```python
from langchain.messages import ToolMessage

tm = ToolMessage(
    content='{"order_id": "A1024", "amount": 399}',
    tool_call_id="call_abc123",
    name="query_order",
)
```

为什么非要这个 id？因为模型可能一次并行发起三个工具调用。你回给它的三条结果，靠顺序猜是不可靠的，必须靠 `tool_call_id` 一一对应。少传这个字段，或者在多工具调用时对错了 id，模型会认为“结果不全”，要么重复调用，要么瞎答。

PS：`ToolMessage` 还有 `status` 字段，成功默认 `"success"`，工具出错时是 `"error"`。这个字段在 5.12 讲 ToolNode 出错处理时会再见面。

## 三、工具：给模型一张“菜单”

模型自己不会查数据库。它只能从你给的“菜单”里点菜：菜单上写着菜名（name）、说明（description）、配料选项（参数 schema）。模型点完，真正下厨的是你。

用 `@tool` 定义一个工具，最短可以这么写：

```python
from langchain.tools import tool

@tool
def query_order(order_id: str) -> str:
    """根据订单号查询订单详情。

    Args:
        order_id: 订单编号，例如 A1024。
    """
    return f"订单 {order_id}：金额 399 元，已签收 3 天，状态=已完成"
```

这里有三件事被自动做了：

1. **函数名变工具名**：`query_order`；
2. **docstring 变工具描述**：模型是靠这段描述决定“什么时候该用你”的，所以写清楚“什么时候用、参数是什么”比写实现还重要；
3. **类型注解变参数 schema**：`order_id: str` 会变成 JSON Schema 里的 `{"order_id": {"type": "string"}}`，并自动做成必填。

你可以检查一下：

```python
print(query_order.name)          # query_order
print(query_order.description)   # 一段说明
print(query_order.args_schema.model_json_schema())
```

如果参数多、有枚举、有默认值、要写字段描述，推荐用 Pydantic 模型来定义参数：

```python
from pydantic import BaseModel, Field
from typing import Literal
from langchain.tools import tool

class RefundArgs(BaseModel):
    order_id: str = Field(description="要退款的订单编号")
    amount: int = Field(gt=0, description="退款金额（元），必须大于 0")
    reason: Literal["质量问题", "七天无理由", "其他"] = Field(description="退款原因")

@tool(args_schema=RefundArgs)
def create_refund(order_id: str, amount: int, reason: str) -> dict:
    """为指定订单发起退款。金额大于 0 才会被执行。"""
    return {"ok": True, "order_id": order_id, "refunded": amount}
```

注意这里我顺手用了一个很实用的技巧：**把一个真实的约束写进 schema**（`gt=0`、`Literal`）。模型经常给出不合法的参数，schema 越严格，它第一次就传对的概率越高。反过来，如果你的工具参数全写成 `str`，模型就可能把 `"399元"` 当成金额传进来，最后还得你在函数里兜底。

工具拿到手，怎么执行？用 `.invoke()`：

```python
result = query_order.invoke({"order_id": "A1024"})
print(result, type(result))
```

再注意一个坑：如果工具返回的是 `dict` 或 `list`，LangChain 在把它变成 `ToolMessage` 之前，会用 JSON 序列化把它转成字符串（`ensure_ascii=False`，中文不会变乱码）。所以你在工具里直接 `return {"amount": 399}` 是没问题的，但别返回自定义对象，模型看不懂。

## 四、提示词模板：别再做字符串拼接

手写提示词最难看的地方就是拼接：

```python
prompt = "你是客服助手。用户叫" + name + "，他的问题是：" + question
```

字符串拼接的毛病是：容易漏空格、没法复用、做少样本示例时一堆转义。

LangChain 的 `ChatPromptTemplate` 把提示词变成“带变量占位符的消息列表”：

```python
from langchain_core.prompts import ChatPromptTemplate

prompt = ChatPromptTemplate.from_messages([
    ("system", "你是售后客服助手。今天是 {today}。回答要简洁、给出依据。"),
    ("human", "用户诉求：{question}"),
])

messages = prompt.invoke({"today": "2026-12-29", "question": "咖啡机坏了要退款"})
print(messages.to_messages())
```

多个轮次的对话历史，用 `MessagesPlaceholder` 插进去：

```python
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder

prompt = ChatPromptTemplate.from_messages([
    ("system", "你是售后客服助手。"),
    MessagesPlaceholder("history"),
    ("human", "{question}"),
])
```

模板本身也是 Runnable：能 `.invoke()`，能 `.batch()`，也能用 `|` 连到模型后面。这就是下一节要讲的。

## 五、Runnable 与 LCEL：为什么 `.invoke()` 能一路穿透

现在回答开头那个问题。

LangChain 里几乎所有的东西——模型、提示词模板、输出解析器、工具、甚至一段普通函数——都实现了同一个协议，叫 **Runnable**。这个协议只规定了几件事：

- `invoke(input)`：给一个输入，返回一个输出；
- `batch(inputs)`：给一批输入，返回一批输出（默认用线程池并发）；
- `stream(input)`：给一个输入，流式返回多个块；
- 上面三个的异步版本：`ainvoke` / `abatch` / `astream`；
- 以及一个 `with_retry`、`with_fallbacks` 之类的配置能力。

只要对象实现了这几件事，就可以被 `|` 连起来。`a | b` 的意思是“把 a 的输出交给 b 当输入”，连出来的东西叫 `RunnableSequence`，它自己也是一个 Runnable。于是 `a | b | c | d` 可以一路连下去，你在末尾 `.invoke()`，数据就从最左边滚到最右边。

```python
from langchain_core.runnables import RunnableLambda

add_tax = RunnableLambda(lambda price: {"price": price, "total": round(price * 1.13, 2)})
format_text = RunnableLambda(lambda d: f"含税总价：{d['total']} 元")

chain = add_tax | format_text
print(chain.invoke(399))
# 含税总价：451.62 元
```

这就是 **LCEL（LangChain Expression Language）**，名字很唬人，本质就是“用 `|` 组管道”。

它真正的好处不是语法好看，而是**资源调度会贯穿整条管道**：

- 你调用 `chain.stream(x)`，只要某个环节支持流式，它就会把块逐个往后传，不用等全部生成完；
- 你调用 `chain.batch([...])`，并发控制、重试策略会应用到整条链路上；
- 你调用 `chain.ainvoke(x)`，只要每个环节都支持异步，整条链就异步跑。

但如果只有一个组件，Runnable 的接口就显得有点“多余”。别急，等你后面用了 `create_agent`，会发现模型节点、工具节点、中间件钩子，全都是“接收输入、返回输出”的 Runnable 风格，你早就习惯这个思路了。

一个小提醒：`|` 连起来的东西，**只在 `.invoke()` 的时候才真正执行**。写十行链条代码，不调 `.invoke()`，是不会发任何请求的。这点跟 `bind_tools` 一样，属于“只是在搭建，还没开火”。

## 六、输出解析与结构化输出

模型输出的是文本。如果你想要一个 Python 对象，最省事的办法不是正则，而是让模型直接按 schema 输出。

LangChain 有两条路。

**第一条，解析文本**：用 `StrOutputParser` 取纯文本，或者用 `PydanticOutputParser` 让模型按指定格式吐 JSON。前者适合聊天展示，后者现在是“老办法”，需要你在提示词里塞格式说明，模型偶尔不听话。

**第二条，结构化输出**：用 `model.with_structured_output(Schema)`：

```python
from pydantic import BaseModel

class Triage(BaseModel):
    order_id: str
    need_human_review: bool
    reason: str

model = ChatOpenAI(model="deepseek-chat", base_url="https://api.deepseek.com",
                   api_key="sk-你的key", temperature=0)
structured = model.with_structured_output(Triage)

result = structured.invoke("订单 A1024，退款金额 2600 元，超过 2000 元阈值。请判断是否需要人工审核。")
print(type(result))            # <class 'Triage'>
print(result.need_human_review)
```

`with_structured_output` 背后通常是“函数调用”模式：它把一个符合 Schema 的工具塞给模型，强制模型按参数格式输出，然后把参数解析成 Pydantic 对象。对 DeepSeek 这种支持函数调用的模型来说，这条链路是通的。

它还有一个更“严格”的用途，是咱们后面讲 `response_format` 会讲的：在 Agent 里，你既可以让模型调用业务工具，又可以让它最后给你一个结构化的结论，这俩是可以并存的。

## 七、把零件拼起来：售后订单分诊小例子

现在咱们用这一节的所有零件，写个能跑的小例子：用户用一句话描述售后诉求，流程是“模型先查订单 → 拿到订单数据 → 模型给出结构化分诊结论”。

先准备假数据 `data.py`：

```python
ORDERS = {
    "A1024": {"amount": 399, "days_since_delivery": 3, "category": "小家电", "status": "已完成"},
    "B2048": {"amount": 2600, "days_since_delivery": 12, "category": "数码", "status": "已完成"},
}
```

然后是主脚本：

```python
import json
from typing import Literal
from pydantic import BaseModel, Field
from langchain.tools import tool
from langchain.messages import SystemMessage, HumanMessage, ToolMessage
from langchain_openai import ChatOpenAI
from data import ORDERS

@tool
def query_order(order_id: str) -> dict:
    """根据订单号查询订单详情。用户提到订单号时使用。"""
    if order_id not in ORDERS:
        return {"error": f"订单 {order_id} 不存在"}
    return {"order_id": order_id, **ORDERS[order_id]}

model = ChatOpenAI(
    model="deepseek-chat",
    base_url="https://api.deepseek.com",
    api_key="sk-你的key",
    temperature=0,
)

# 1) 绑定工具，让模型知道有“查订单”这件事
model_with_tools = model.bind_tools([query_order])

# 2) 第一轮：模型决定要不要调工具
messages = [
    SystemMessage(content="你是售后分诊助手。涉及订单的问题必须先查订单，再下结论。"),
    HumanMessage(content="订单 B2048 我不想要了，帮我看看能不能退。"),
]
ai_msg = model_with_tools.invoke(messages)
messages.append(ai_msg)
print("第一轮 tool_calls:", ai_msg.tool_calls)

# 3) 真有工具调用，就执行它，并把结果塞回去（这就是手写循环的最小一步）
for call in ai_msg.tool_calls:
    if call["name"] == "query_order":
        result = query_order.invoke(call["args"])
        messages.append(ToolMessage(
            content=json.dumps(result, ensure_ascii=False),
            tool_call_id=call["id"],
            name=call["name"],
        ))

# 4) 第二轮：把工具结果交给模型，让它按结构输出结论
class Triage(BaseModel):
    order_id: str = Field(description="订单号")
    decision: Literal["可退", "需人工审核", "不可退"] = Field(description="分诊结论")
    reason: str = Field(description="一句话依据")

structured = model.with_structured_output(Triage)
decision = structured.invoke(messages)
print(decision)
```

跑通以后你大概会看到：

```text
第一轮 tool_calls: [{'name': 'query_order', 'args': {'order_id': 'B2048'}, 'id': 'call_0_xxx'}]
order_id='B2048' decision='需人工审核' reason='订单 B2048 金额 2600 元，签收已 12 天，超过七天无理由期限，需人工审核处理'
```

具体文字会因模型版本不同而略有差异，但结构应该是对的：`decision` 一定是那三个值之一，`order_id` 是 `B2048`。

回头看这个例子，你会发现它其实已经包含了 Agent 的全部要素：模型、工具、消息回填、循环（这里只有一轮）、结构化输出。唯一缺的是“循环自动判断”——现在第一轮和第二轮是我们手写死的。

下一节，咱们把这段手写逻辑交给 `create_agent`，看看它给我们省掉的到底是什么，以及它在背后还补了哪些我们没写的东西。

## 本节小结

- ChatModel 提供统一接口：`invoke` / `stream` / `batch` 及其异步版本，`bind_tools` 和 `bind` 返回“绑好配置的新模型对象”，不触发调用。
- 消息分 `SystemMessage`、`HumanMessage`、`AIMessage`、`ToolMessage`；`AIMessage.tool_calls` 是模型要调工具的信号，`ToolMessage.tool_call_id` 必须与调用 id 一一对应；读取多模态/推理内容优先用 `content_blocks`。
- 工具用 `@tool` 定义：函数名是工具名，docstring 是描述，类型注解是参数 schema；复杂参数用 Pydantic `args_schema`，把枚举、范围等约束写进去能显著减少模型的无效调用。
- `ChatPromptTemplate` 用占位符和 `MessagesPlaceholder` 代替字符串拼接；模板本身就是 Runnable。
- Runnable 是 `.invoke()` 能一路穿透的原因：模型、模板、解析器、普通函数都实现了同一套接口，`|` 把它们组成 `RunnableSequence`，`invoke`/`stream`/`batch` 的能力会贯穿整条链路。
- 结构化输出用 `with_structured_output(Schema)`；本节示例用“模型 + 工具 + 结构化输出”完成了售后订单分诊的第一步，下一步就是把它交给 `create_agent` 自动跑循环。
