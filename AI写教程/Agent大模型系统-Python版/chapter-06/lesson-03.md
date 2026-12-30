# 6.3 Agent 上下文压缩：消息裁剪、自动摘要与 Context Compaction
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

上一节咱们把会话存进了 SQLite，重启也能接着聊。但有个问题还没解决：**聊得越久，checkpoint 越胖，每次发给模型的东西越多。**

AI 面试教练一场完整模拟，往往有 15–25 轮，每轮包含：教练出题、用户作答、教练点评、可能的追问。再加上工具调用（抽题、评估、查题库），一场下来 `messages` 轻松过百条。到了第 20 轮，你每次调用模型都在为前 19 轮重复买单；而且模型还得在几万字里翻找「我一开始说的目标岗位是啥」。

这一节解决「上下文太长」这件事。行业里管这套操作叫 **Context Engineering** 里的「压缩」环节，具体有三板斧：

- **裁剪（Trim）**：不要的直接删，保留最近 N 条；
- **摘要（Summarize）**：把旧消息交给模型压缩成一段摘要，原文丢掉；
- **压缩 / Context Compaction**：更广义的说法，包括摘要、清理旧的工具输出、手动触发的一次性压缩。

先把预期说清楚：压缩一定会丢东西，问题不是「会不会丢」，而是「**丢的是不是可以丢的**」。所以这一节除了教你三种手段，还会给你一套「关键事实不丢」的验证方法。

## 先算预算：多久会撑不住

咱们先定一个「上下文预算」，而不是等它撞墙了再救火。DeepSeek 这类模型的窗口动辄 64K、128K，但**能装下不等于该装满**：token 就是钱，长上下文就是延迟，中间的信息还会被稀释。

给面试教练定一个偏保守的预算表：

| 组成 | 预算（token） | 来源 | 说明 |
| --- | --- | --- | --- |
| system：角色 + 规则 + 输出格式 | 500–800 | 程序性记忆 | 每轮固定 |
| 用户画像摘录 | 150–300 | Store（6.4） | 岗位、偏好、薄弱点 |
| 召回的相关记忆 | ≤ 400 | Store + 召回（6.7） | 3–5 条带编号 |
| 历史摘要 | ≤ 300 | 摘要（本节） | 早期对话的浓缩 |
| 最近 N 轮原文 | ≤ 2500 | 短期记忆 | 通常最近 6–10 条消息 |
| RAG 证据片段 | ≤ 1500 | 题库检索（6.8） | 按需出现 |
| 本轮用户输入 | ≤ 500 | 用户 | |
| 给输出留的空间 | 800–1500 | | 点评 + 追问 |

加起来 6000–8000 token 左右。也就是说，**一场 25 轮的面试，我们希望每轮输入稳定在 8K 以内，而不是线性涨到 4 万**。这就是压缩要达成的目标。

PS：预算不是拍脑袋定的，按你的成本上限和延迟要求倒推。咱们这里给的是教学用的典型值，真实项目要配合 6.11 的 token 统计来校准。

## 手段一：裁剪——最便宜，也最容易闯祸

裁剪的思路很直接：保留最近 N 条消息，把更早的删掉。它不需要额外调模型，零成本、零延迟。

但有两个细节，很多人生硬地写 `messages[-10:]` 就翻车了。

### 细节一：删除要用 `RemoveMessage`，不是切片返回

`AgentState.messages` 上挂了 `add_messages` 这个 reducer，它把新消息**追加**到旧列表后面。所以你在 `before_model` 里 `return {"messages": messages[-10:]}` 并不会「替换成最近 10 条」，而是把最近 10 条又追加了一遍，历史反而翻倍了。

正确的删法是发「删除指令」：

```python
from langchain.messages import RemoveMessage

return {"messages": [RemoveMessage(id=m.id) for m in dropped]}
```

`RemoveMessage` 认的是 `message.id`，所以每条消息都得有 id——`add_messages` 会给没有 id 的消息自动生成，一般不用操心。

### 细节二：别把 tool call 和 tool 结果拆散

模型发起的工具调用是这样的结构：

```text
AIMessage(tool_calls=[{"name": "pick_question", "id": "call_1", "args": {...}}])   ← 发起
ToolMessage(tool_call_id="call_1", content="题面……")                              ← 结果
AIMessage(content="第一题：……")                                                    ← 基于结果回答
```

如果你切在中间，保留下来的第一条是 `ToolMessage`，但它的 `tool_call_id` 对应的 `AIMessage` 被删了，模型接口会直接报 400 错误（类似 `messages with role 'tool' must be a response to a preceding message with 'tool_calls'`）。所以裁剪边界落在 `ToolMessage` 上时，要往前多保留一条，把发起调用的 `AIMessage` 一起带上。

### 写一个可复用的裁剪中间件

```python
# lesson03_trim.py
from langchain.agents.middleware import before_model
from langchain.messages import RemoveMessage

SUMMARY_MARK = "【历史摘要】"


def safe_keep_tail(messages, keep_last: int):
    """从末尾保留 keep_last 条；如果切口落在 ToolMessage 上，往前扩到对应的 AIMessage。"""
    n = len(messages)
    if n == 0 or keep_last <= 0:
        return []
    keep_from = max(0, n - keep_last)
    while keep_from > 0 and getattr(messages[keep_from], "type", None) == "tool":
        keep_from -= 1
    return messages[keep_from:]


def trim_plan(messages, keep_last: int):
    """返回要删除的区间 [drop_start, drop_end)。保留摘要锚点，不动它。"""
    n = len(messages)
    keep_from = n - len(safe_keep_tail(messages, keep_last))
    drop_start = 0
    if keep_from > 1 and SUMMARY_MARK in str(messages[0].content):
        drop_start = 1                      # 首条是摘要锚点，跳过不删
    return drop_start, keep_from


@before_model
def trim_history(state, runtime):
    messages = state["messages"]
    drop_start, drop_end = trim_plan(messages, keep_last=10)
    to_drop = messages[drop_start:drop_end]
    if not to_drop:
        return None
    print(f"[trim] {len(messages)} 条 → {len(messages) - len(to_drop)} 条")
    return {"messages": [RemoveMessage(id=m.id) for m in to_drop]}
```

把它塞进 `create_agent(..., middleware=[trim_history])` 就生效了。注意打印只是演示用，生产里应该写成日志或指标。

这个中间件有两个好习惯值得抄：**摘要消息当作锚点不删**（首条内容带 `【历史摘要】` 标记，6.3 后面摘要生成的正文就加这个前缀），**工具调用配对不会被切碎**。

## 手段二：摘要——花点小钱，留住早期信息

裁剪的问题是「删了就没了」。第一轮用户说的「我面的是后端开发，不是算法」如果被裁掉，模型后面就可能给人家出机器学习题。而这类早期的关键信息，恰恰是最值钱的。

摘要就是解法：把要被丢掉的那一段交给一个便宜模型（或者同一个模型、关掉思考模式），让它输出一份简短摘要，再把摘要塞回历史最前面。

```text
压缩前：
[U1][A1][U2][A2] [U3][A3][U4][A4] [U5][A5][U6][A6][U7][A7][U8][A8]
 └──────────────┘ └──────────────┘ └────────────────────────────────┘
   第一段（最早）      第二段              最近原文（保留不动）
        │
        ▼  摘要模型
   [摘要消息] + [U7][A7][U8][A8]
压缩后：
```

### 什么时候触发

触发条件有两类，常用组合：

- **按 token**：历史估算超过阈值（如 3000 token）就触发。最贴近成本，但计数有误差；
- **按消息条数**：历史超过 N 条（如 12 条）就触发。简单、可预测，适合教学和测试；
- **按上下文占比**：达到窗口的某个比例（如 0.6）。

### 摘要该保留什么

这是摘要质量的关键。别丢一句「请总结一下这段对话」给模型——它会把寒暄、客套、重复的点评都保留下来，真正的关键事实反而压没了。面试教练的摘要提示词可以这么写：

```python
SUMMARY_PROMPT = """你是对话摘要器，要把 AI 面试教练与候选人的历史对话压缩成一份「面试状态摘要」。
必须保留以下信息，对话里没提到的写「未提及」：
1. 候选人目标岗位、目标城市、目标面试时间
2. 背景：在职/在校、年限、技术栈
3. 已暴露的薄弱点，写明证据（哪道题、答错了什么）
4. 用户的偏好与明确要求（回答风格、提示程度）
5. 已经问过的题目与得分
6. 双方约定但尚未完成的事项
不要保留寒暄、客套、重复解释和长篇点评原文。输出 250 字以内的中文要点列表。

{messages}

摘要："""
```

这六条不是随便列的，它们对应了「后面几轮还需要的状态」：接下来要出什么题（薄弱点、已问过）、怎么点评（偏好）、要不要复测（约定）。**摘要的字段清单，应该由下游怎么用倒推。**

### 用官方中间件：`SummarizationMiddleware`

自己写摘要中间件当然可以，但 LangChain 1.x 已经内置了 `SummarizationMiddleware`，处理了摘要写回、AI/Tool 配对、触发判断这些杂活，咱们直接用。

它在当前文档里的核心参数是：

| 参数 | 说明 |
| --- | --- |
| `model` | 用来生成摘要的模型，传 `BaseChatModel` 实例或 `"provider:model"` 字符串。建议用便宜、快的模型 |
| `trigger` | 触发条件。元组 `("tokens", 4000)` / `("messages", 12)` / `("fraction", 0.8)`；也可以传列表（满足任一），或字典 `{"tokens": 4000, "messages": 10}`（全部满足） |
| `keep` | 压缩后保留多少最近上下文，同样支持 `messages` / `tokens` / `fraction`，默认 `("messages", 20)` |
| `token_counter` | 自定义计数函数，默认按字符估算 |
| `summary_prompt` | 自定义摘要提示词，**必须包含 `{messages}` 占位符** |
| `trim_tokens_to_summarize` | 生成摘要前，最多把多少 token 的待摘要历史送进摘要模型，默认 4000 |

PS：老版本里参数叫 `max_tokens_before_summary` 和 `messages_to_keep`，现在文档标注为已弃用，分别对应 `trigger=("tokens", ...)` 和 `keep=("messages", ...)`。如果你看到教程里写的是老名字，知道它对应新名字就行；具体以 `inspect.signature(SummarizationMiddleware)` 为准。

跑一个能看见效果的例子：

```python
# lesson03_middleware.py
import os
from langchain.agents import create_agent
from langchain.agents.middleware import SummarizationMiddleware
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver

llm = ChatOpenAI(model="deepseek-chat", base_url="https://api.deepseek.com",
                 api_key=os.environ["DEEPSEEK_API_KEY"], temperature=0.3)
summary_llm = ChatOpenAI(model="deepseek-chat", base_url="https://api.deepseek.com",
                         api_key=os.environ["DEEPSEEK_API_KEY"], temperature=0)

SUMMARY_PROMPT = """把下面的面试教练对话压缩成不超过 200 字的中文摘要。
必须保留：目标岗位、目标城市、面试时间、背景、薄弱点及证据、用户偏好、已问题目与得分、未完成约定。
不要保留寒暄和客套。

{messages}

摘要："""

agent = create_agent(
    model=llm,
    tools=[],
    system_prompt="你是 AI 面试教练，正在做后端开发岗模拟面试。每次只问一个问题，点评不超过三句话。",
    middleware=[
        SummarizationMiddleware(
            model=summary_llm,
            trigger=("messages", 8),      # 消息达到 8 条就触发，方便观察
            keep=("messages", 4),         # 压缩后保留最近 4 条
            summary_prompt=SUMMARY_PROMPT,
        ),
    ],
    checkpointer=InMemorySaver(),
)

config = {"configurable": {"thread_id": "s_compress_001"}}
turns = [
    "你好，我在准备 6 月 15 日的后端开发面试，目标城市上海，我叫小林，在职两年，写 Python 和 FastAPI。",
    "我希望点评先给结论再展开，提示的时候点到为止就行。我们开始吧，先来一道数据库的。",
    "联合索引 (user_id, status, created_at) 应该能命中 WHERE status=1 AND user_id=42 吧？",
    "啊，顺序说反了……那第二题呢？",
    "Redis 的 RDB 和 AOF 我总是搞混，你帮我区分一下。",
    "好，那下次你先从联合索引开始考我，再练 Redis 持久化。",
]

for i, text in enumerate(turns, 1):
    resp = agent.invoke({"messages": [{"role": "user", "content": text}]}, config)
    msgs = resp["messages"]
    print(f"--- 第 {i} 轮：历史共 {len(msgs)} 条，首条类型={msgs[0].type}")

final_msgs = agent.invoke({"messages": [{"role": "user", "content": "我们继续。"}]}, config)["messages"]
print("\n[压缩后历史结构]")
for m in final_msgs:
    print(f"  {m.type:6s} {len(str(m.content)):4d} 字  {str(m.content)[:36]!r}")
```

预期现象（措辞因模型而异，结构是稳定的）：

```text
--- 第 1 轮：历史共 2 条，首条类型=human
--- 第 2 轮：历史共 4 条，首条类型=human
--- 第 3 轮：历史共 6 条，首条类型=human
--- 第 4 轮：历史共 8 条，首条类型=human     ← 达到 8 条，下一次调模型前触发摘要
--- 第 5 轮：历史共 6 条，首条类型=human     ← 旧消息被压成「1 条摘要 + 最近 4 条」再追加本轮，约 6~7 条
--- 第 6 轮：历史共 8 条，首条类型=human

[压缩后历史结构]
  human   xxx 字  '以下是之前对话的摘要：\n- 目标岗位：后端开发...'
  human   xxx 字  '好，那下次你先从联合索引开始考我，再练 Redis 持久化。'
  ai      xxx 字  '记下了：下次先复测联合索引...'
  human   xxx 字  '我们继续。'
```

看到第 4 轮之后历史条数不增反降了吗？那就是摘要生效了。摘要以一条新消息插在最前面，旧的 4 条被移除。注意首条确实是摘要消息，而不是什么系统消息——`create_agent` 的 `system_prompt` 不走 `messages`，而是调模型时单独拼上去的（第 5 章讲过），所以你在 `messages` 里看不到它。**这也意味着裁剪的时候不用担心误删 system prompt**，但反过来，你自己往 messages 里塞的业务约束（比如「当前处于复测模式」）是会被裁掉的，要放在 system/prompt 或结构化 state 里。

## 手段三：Context Compaction 与清理工具输出

「Compaction」这个词在不同框架里含义略有差别，但大体是同一件事：**在上下文快满的时候，做一次主动压缩**。它可以是自动的（中间件），也可以是手动的（按钮、命令、会话结束时的收尾）。

除了摘要和裁剪，还有一个特别适合 Agent 的技巧：**清理旧的工具输出**。

面试教练调 `search_interview_kb` 查题库，每次返回 3 条题目，每条带参考答案，动辄一两千 token。一场面试查 6 次，就是上万 token 的工具结果躺在历史里，而其中 5 次的结果后面再也用不到了。LangChain 提供了 `ContextEditingMiddleware` 配 `ClearToolUsesEdit`，专门干这个：达到阈值后，把较早的 `ToolMessage` 内容替换成占位符（默认 `[cleared]`），保留最近 N 次结果，还可以指定某些工具不清（比如 `evaluate_answer` 的评分结果你要留着做报告）。

```python
from langchain.agents.middleware import ContextEditingMiddleware, ClearToolUsesEdit

agent = create_agent(
    model=llm,
    tools=[...],
    middleware=[
        ContextEditingMiddleware(
            edits=[
                ClearToolUsesEdit(
                    trigger=6000,                 # 总 token 超过 6000 才开始清理（int，不是元组）
                    keep=3,                       # 保留最近 3 次工具结果
                    exclude_tools=("evaluate_answer", "finish_interview"),
                    placeholder="[该次题库检索结果已清理，如需请重新检索]",
                )
            ],
            token_count_method="approximate",     # 近似计数；"model" 更准但更慢
        )
    ],
)
```

PS：`ClearToolUsesEdit` 里 `trigger` 是个整数 token 阈值（`clear_at_least` 是最少回收多少 token，默认 0），跟 `SummarizationMiddleware` 的 `trigger=("tokens", 4000)` 元组写法不一样，别记混。以你本地 `inspect.signature(ClearToolUsesEdit)` 为准。

至于**手动压缩**，在面试教练里有两个很自然的时机：

1. **会话中场**：用户说「我们聊太久了，你整理一下再继续」，模型调用一个 `compact_history` 工具，或者前端直接触发一次「摘要 + 裁剪」；
2. **会话结束**：生成报告的同时，把整场对话压成 `session.summary` 存进 Store——它会在 6.11 的复测里作为「上次表现」被召回。

手动压缩还有一个隐藏的好处：**摘要内容和时机是你控制的**，比自动触发的随机性小，出问题也更好查。

## 压缩会丢什么，怎么验证没丢

咱们先说清楚代价。压缩会丢：

- **数字和细节**：具体分数（「第 3 题 4 分」被压成「表现一般」）、具体题目编号；
- **用户原话**：摘要会改写语气，而有些需求藏在语气里（「别太严厉」）；
- **指代关系**：「就按刚才那个思路」里的「刚才那个」；
- **工具返回的原文**：清掉之后如果还要引用，只能重查；
- **负反馈细节**：用户说「别给我出算法题」，摘要可能写成「用户倾向后端」，味道就弱了。

所以别凭感觉说「摘要效果不错」。给你一套可操作的验证方法，分两层。

### 第一层：关键事实清单（便宜、可自动跑）

在会话开始前或测试脚本里，预置一组「压缩后必须还在」的事实，压缩后逐条检查是否还能在摘要或保留的近期消息里找到。命中率低于 100%，说明摘要提示词还得加约束。

```python
KEY_FACTS = {
    "目标岗位": ["后端开发"],
    "目标城市": ["上海"],
    "面试时间": ["6 月 15", "6月15"],
    "薄弱点-联合索引": ["联合索引", "最左前缀"],
    "薄弱点-Redis": ["Redis", "AOF", "RDB", "持久化"],
    "回答偏好": ["先结论", "结论再展开"],
    "下次约定": ["复测"],
}

def check_facts(text: str, facts=KEY_FACTS):
    rows = []
    for name, kws in facts.items():
        hit = any(k.lower() in text.lower() for k in kws)
        rows.append((name, hit))
    return rows
```

### 第二层：探针提问（贵一点，但更真实）

压缩之后，用几个「答案藏在早期」的问题去问 Agent，看它答不答得出：

- 「我目标面什么岗位、目标城市是哪里？」
- 「我上次说我最容易混的是哪两块？」
- 「我们约定下次先做什么？」

这三个问题，如果压缩后答错，说明摘要没兜住，或者回答时根本没把摘要喂给模型。

### 把两层合起来跑：裁剪 vs 摘要的对比

下面这段脚本不调模型（除了生成摘要那一次），纯本地构造 30 条消息，就能清楚看到两种策略的差别。你可以把它接在 `lesson03_trim.py` 后面跑。

```python
# lesson03_compare.py
from langchain.messages import AIMessage, HumanMessage, ToolMessage

def long(text, pad="补充说明：这里还有一些铺垫和解释性的内容，用来模拟真实对话的长度。"):
    return text + pad * 2

def build_history():
    """模拟 14 轮 + 2 次工具调用 = 30 条消息。"""
    msgs = []
    msgs += [HumanMessage(long("你好，我在准备 6 月 15 日的后端开发面试，目标城市上海，叫我小林。在职两年，主要写 Python 和 FastAPI。")),
             AIMessage(long("好的小林，记下了。你希望我怎么点评？"))]
    msgs += [HumanMessage(long("点评先结论再展开，提示点到为止就行。")),
             AIMessage(long("收到：先结论后展开、提示只给一点。我们开始。"))]
    msgs += [HumanMessage(long("先从数据库开始吧。")),
             AIMessage(content="", tool_calls=[{"name": "pick_question", "args": {"topic": "sql_index"}, "id": "call_q1", "type": "tool_call"}]),
             ToolMessage(content=long("题面：orders 表联合索引 (user_id, status, created_at)，判断 WHERE status=1 AND user_id=42 能否命中。"), tool_call_id="call_q1", name="pick_question"),
             AIMessage(long("第一题：联合索引 (user_id, status, created_at)，WHERE status=1 AND user_id=42 能命中吗？"))]
    msgs += [HumanMessage(long("能吧，三个字段都在索引里。")),
             AIMessage(long("方向对了一半：最左前缀要求先从 user_id 开始用，你顺序说反了。这题 4 分。"))]
    msgs += [HumanMessage(long("Redis 的 RDB 和 AOF 我总是混。")),
             AIMessage(long("先记结论：RDB 是某一时刻的快照，AOF 是追加写日志。等会儿单独考你。"))]
    msgs += [HumanMessage(long("好，那下次你先从联合索引开始考我，再练 Redis 持久化。")),
             AIMessage(long("记下了：下次先复测联合索引，再练 Redis 持久化。"))]
    for i in range(7, 13):           # 第 7–12 轮：围绕 Redis 持久化的连续问答
        msgs += [HumanMessage(long(f"关于 Redis 持久化，我还有个疑问（第 {i} 轮）。")),
                 AIMessage(long(f"RDB 和 AOF 的取舍再看一遍（第 {i} 轮）：快照恢复快，日志丢得少。"))]
    msgs += [HumanMessage(long("再考我一道 Redis 的题。")),
             AIMessage(content="", tool_calls=[{"name": "pick_question", "args": {"topic": "redis_persist"}, "id": "call_q2", "type": "tool_call"}]),
             ToolMessage(content=long("题面：AOF 重写期间 Redis 会阻塞吗？为什么？"), tool_call_id="call_q2", name="pick_question"),
             AIMessage(long("第二题：AOF 重写期间会阻塞吗？为什么？"))]
    msgs += [HumanMessage(long("应该不会吧，是后台线程做的。")),
             AIMessage(long("答对一半：重写由子进程完成，但 fsync 策略会影响阻塞，得看 always/everysec/no。"))]
    msgs += [HumanMessage(long("明白了。")),
             AIMessage(long("那我们今天先到这儿，下次继续练。"))]
    return msgs

def to_text(messages):
    role = {"human": "候选人", "ai": "教练", "tool": "工具"}.get
    out = []
    for m in messages:
        c = m.content if isinstance(m.content, str) else str(m.content)
        if getattr(m, "tool_calls", None):
            c += " [调用工具:" + ",".join(t["name"] for t in m.tool_calls) + "]"
        out.append(f"{role(m.type, m.type)}: {c}")
    return "\n".join(out)
```

把前面写的 `trim_plan`、`safe_keep_tail`、`estimate_tokens`、`KEY_FACTS`、`check_facts` 放进同一个工具模块（比如 `compress_utils.py`）再 import 进来：

```python
history = build_history()
full_text = to_text(history)

# 策略 A：只裁剪，保留最近 6 条（会触发工具调用配对修正）
tail = safe_keep_tail(history, keep_last=6)
trimmed_text = to_text(tail)

# 策略 B：摘要（早期 23 条）+ 最近 6 条（复用裁剪边界）
from langchain.messages import HumanMessage

def summarize(messages) -> str:
    prompt = SUMMARY_PROMPT.format(messages=to_text(messages))
    return llm.invoke([HumanMessage(prompt)]).content

summary = summarize(history[:23])           # 只调一次 DeepSeek
compressed = [HumanMessage(content="【历史摘要】\n" + summary)] + tail
compressed_text = to_text(compressed)

print(f"全量     ：{len(history):>3} 条，约 {estimate_tokens(history):>5} tokens")
print(f"仅裁剪   ：{len(tail):>3} 条，约 {estimate_tokens(tail):>5} tokens")
print(f"摘要+近期：{len(compressed):>3} 条，约 {estimate_tokens(compressed):>5} tokens\n")

print(f"{'检查项':<16}{'全量':>6}{'仅裁剪':>8}{'摘要+近期':>10}")
full_rows = dict(check_facts(full_text))
trim_rows = dict(check_facts(trimmed_text))
comp_rows = dict(check_facts(compressed_text))
for name in KEY_FACTS:
    mark = lambda v: "✓" if v else "✗"     # noqa: E731
    print(f"{name:<16}{mark(full_rows[name]):>6}{mark(trim_rows[name]):>8}{mark(comp_rows[name]):>10}")
```

预期输出（摘要质量好的情况下）：

```text
全量     ： 30 条，约  3910 tokens
仅裁剪   ：  7 条，约   900 tokens
摘要+近期：  8 条，约  1110 tokens

检查项                全量    仅裁剪   摘要+近期
目标岗位               ✓        ✗        ✓
目标城市               ✓        ✗        ✓
面试时间               ✓        ✗        ✓
薄弱点-联合索引         ✓        ✗        ✓
薄弱点-Redis           ✓        ✓        ✓
回答偏好               ✓        ✗        ✓
下次约定               ✓        ✗        ✓
```

这张表就是你想讲给面试官听的东西：**裁剪把上下文砍到 1/4，但早期事实丢了 6 个；摘要+近期只多花 200 token，7 个关键事实全保住。** 故事有了，数字也有了。

## 三种手段怎么选

| 手段 | 成本 | 保留早期信息 | 适用场景 | 风险 |
| --- | --- | --- | --- | --- |
| 裁剪 `RemoveMessage` | 0 | 差 | 会话短、早期信息不重要、工具结果冗长 | 丢关键约束；破坏 tool 配对；`messages[-N:]` 误用导致翻倍 |
| 摘要 `SummarizationMiddleware` | 1 次小模型调用 / 次 | 好 | 长对话、需要连续性（面试教练、客服、助教） | 摘要丢数字/细节；摘要模型写太长；摘要后不重算预算 |
| 清理工具输出 `ClearToolUsesEdit` | 0 | 中（只清工具结果） | 工具调用多、单次返回大（检索、网页、SQL 结果） | 清掉了后面要引用的证据；参数名随版本变 |

实战里三样一起上：**摘要兜早期，裁剪控近期，工具清理治大头**。再加一条：**关键状态别只存在 messages 里**。目标岗位、薄弱点、当前阶段这种结构化信息，放进自定义 state 字段（6.2/6.4 讲过）或 Store，摘要和裁剪怎么折腾都不影响它们——这是对抗压缩丢失最稳的兜底。

## 常见坑

- **摘要触发太晚**：有人把 `trigger` 设成窗口的 0.95，结果摘要调用本身就超上下文了（`ContextOverflowError`）。留够余量，比如 0.5–0.6 就触发，或者用绝对 token 数。
- **摘要模型和主模型一样贵**：摘要不是主任务，用便宜的、temperature=0 的模型。也不要在每次触发时把整段历史送进去——`trim_tokens_to_summarize` 限制一下。
- **摘要没有结构**：一句「请总结对话」会把寒暄都保留。按下游需要列字段清单（目标、事实、薄弱点、约定、未完成）。
- **摘要之后不检查**：以为中间件会自动「无损压缩」。跑一遍事实清单，看看丢没丢。
- **裁剪后模型「失忆」**：先看是不是把 system 之外的用户约定裁掉了；把长期约束迁到动态 system prompt（6.4 的画像注入）。
- **消息 id 被手写覆盖**：自己传 `{"role": "user", "content": ...}` 时框架会生成 id；如果你手动构造消息又要用 `RemoveMessage`，确保 id 存在且唯一。
- **摘要产生的消息又被当成新输入重新摘要**：一般中间件会处理，但如果你手写压缩逻辑，记得把摘要消息标出来，别反复「浓缩浓缩再浓缩」，越缩越糊。

## 本节小结

- 长对话的问题不是「窗口装不下」，而是成本、延迟和注意力稀释。给上下文定个预算（面试教练约 6–8K token/轮），而不是等它撞墙。
- 裁剪最便宜，但要用 `RemoveMessage` 删、用「摘要锚点 + 最近 N 条 + 工具调用配对」的安全边界，切片返回会让历史翻倍。
- 摘要用官方 `SummarizationMiddleware(model=..., trigger=..., keep=..., summary_prompt=...)`；摘要提示要按下游需要列字段清单，包含 `{messages}` 占位符；老参数 `max_tokens_before_summary` / `messages_to_keep` 已弃用。
- `ContextEditingMiddleware` + `ClearToolUsesEdit` 用来清理旧的、体积大的工具输出，保留最近若干次，排除关键工具。
- 压缩必然丢细节，要用「关键事实清单 + 探针提问」两层验证；对比实验里裁剪只剩 1/4 体积但丢了 6 个关键事实，摘要+近期多花约 200 token 全部保住。
- 最稳的兜底：把目标、薄弱点、阶段等结构化状态放进 state 字段或 Store，别只活在 messages 里。
