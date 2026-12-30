# 4.2 ReAct Agent 原理：推理、行动、观察与工具调用
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

上一节咱们把最小骨架跑起来了：调模型、看有没有 `tool_calls`、有就执行、没有就结束。

但那个骨架有个问题：**模型是“闷头做”的**。它拿到任务后，第一轮就想好要调什么工具，拿到结果第二轮再想下一步。遇到简单任务没问题，遇到稍微绕一点的任务，它很容易忘了自己为什么走到这一步，然后开始乱调工具。

举个真实会翻车的例子：

任务：“算一下订单 A1024 退款 3000 元，按公司手续费规定扣掉之后，按今天的美元汇率换成美元，用户能拿多少？”

一个没有引导的模型可能直接调 `calculator("3000 * 0.015")`，算完手续费，发现还差汇率，又去调 `get_exchange_rate`，再算一遍。看起来也能跑，但它**从来没有先查手续费规定**，“1.5%”是它自己拍脑袋假设的。

为什么？因为它的“推理”是隐藏在调用背后的，模型没有显式地先想清楚“我需要先知道什么”。

这一节要讲的 ReAct，就是为了解决这个问题。

## ReAct 到底是个什么思想

ReAct 来自 2022 年的一篇论文《ReAct: Synergizing Reasoning and Acting in Language Models》，预印本地址是 https://arxiv.org/abs/2210.03629 。翻成人话就是：**让语言模型把“推理（Reasoning）”和“行动（Acting）”结合起来，交替进行**。

流程极其朴素：

```text
Thought（想） → Action（做） → Observation（看结果） → Thought（再想） → ...
```

每一圈，模型先写一句“我现在要干什么、为什么”，然后发起一个动作，环境执行完把结果丢回来，模型看到结果再决定下一步。直到某一圈它觉得可以给最终答案了，循环结束。

咱们对比三种模式，你就明白差别在哪了：

| 模式 | 过程 | 优点 | 致命缺点 |
| --- | --- | --- | --- |
| 纯 CoT（思维链） | 一口气想完，再给答案 | 推理连贯，适合数学、逻辑题 | 全程不接触外部事实，想得越细、编得越像真的 |
| 纯 Act（只调工具） | 直接选工具、执行、再选工具 | 简单直接 | 没有显式推理，容易选错工具、漏步骤 |
| ReAct | 想一句做一步，看结果再想 | 推理被外部事实校正，可解释、可排查 | 上下文增长快，需要防打转 |

纯 CoT 的问题咱们前面讲幻觉的时候已经很熟了：模型闭着眼睛把“手续费 1.5%”编出来，然后围着这个错误前提算了三段，最后给你一个精确到分、但完全是假的数字。

ReAct 的好处在哪？**每一步推理后都强制接一个外部观察**。模型说“手续费是 1.5%”，下一秒它得去 `search_kb` 查规定；查回来发现其实是“退款手续费 2%，电子品类减半”，它就被打脸了，下一轮只能改正。这个“被打脸”的机制，就是外部事实对模型幻觉的纠偏。

PS：这里的 Thought 不是模型的“内部意识”，只是一段写给上下文看的普通文本。它真正的价值是**让模型把隐式的推理外显出来**，既方便它自己往下接，也方便咱们排查它到底在哪一步想歪了。

## 两种手写姿势：文本协议 vs 原生 tool_calls

手写 ReAct，工程上有两条路。

**第一条，文本协议。** 在系统提示里规定输出格式：

```text
你可以用以下格式反复思考：
思考：我需要先做什么
动作：工具名
动作输入：{"参数": "值"}

当你准备回答用户时，输出：
最终答案：...
```

然后代码用正则从模型输出里抠出 `动作` 和 `动作输入`，执行工具，把 `观察：<结果>` 拼进上下文。这种方式最接近论文原味，好处是**任何能出文本的模型都能用**，不依赖 function calling 能力，日志也特别像人话。

但坑也不少：模型可能输出 `动作:` 用中文冒号、可能在工具名后面加解释、可能 JSON 少个引号、可能一不留神自己把“观察”也编了。解析器写起来全是脏活。

**第二条，原生 tool_calls。** 就是上一节用的方式：把工具 schema 通过 `tools` 传进去，模型返回结构化的 `tool_calls`，参数是 JSON 字符串，代码几乎不用解析自然语言。

这条路稳得多，也是咱们整章的主线。但缺点也明显：`Thought` 这一层被工具调用结构“吃掉”了，有些模型返回的 `content` 是空的，你看不到它为什么选这个工具。

所以咱们的做法是**二合一**：用原生 `tool_calls` 保证执行稳定，同时在系统提示里要求模型在调用工具前，先在 `content` 里用一句话写清“思考”。这样既有结构化调用，又保留了 ReAct 的可读推理链。

## 把 ReAct 循环写出来

咱们沿用上一节的 `ToolRegistry`、`AgentState`、`trace` 和订单业务，再补两个工具，凑一个真正需要“多步思考”的任务。新建 `react_agent.py`：

```python
# react_agent.py —— 原生 tool_calls + 显式 Thought 的 ReAct Agent
import json
import os
from dataclasses import dataclass, field
from typing import Any, Callable

from openai import OpenAI

client = OpenAI(
    api_key=os.environ["DEEPSEEK_API_KEY"],
    base_url="https://api.deepseek.com",
)
MODEL = os.getenv("DEEPSEEK_MODEL", "deepseek-chat")

MAX_OBSERVATION_CHARS = 2000   # 单条工具结果最长保留多少字符，防止上下文爆炸


@dataclass
class Tool:
    name: str
    description: str
    parameters: dict
    func: Callable[[dict], str]


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, Tool] = {}

    def register(self, tool: Tool) -> None:
        self._tools[tool.name] = tool

    def schemas(self) -> list[dict]:
        return [
            {"type": "function", "function": {
                "name": t.name, "description": t.description, "parameters": t.parameters,
            }}
            for t in self._tools.values()
        ]

    def run(self, name: str, arguments: str) -> str:
        tool = self._tools.get(name)
        if tool is None:
            return f"ERROR: 未知工具 {name}"
        try:
            args = json.loads(arguments or "{}")
            return tool.func(args)
        except Exception as exc:
            return f"ERROR: {type(exc).__name__}: {exc}"


@dataclass
class AgentState:
    messages: list[dict] = field(default_factory=list)
    step: int = 0
    status: str = "IDLE"
    trace: list[dict] = field(default_factory=list)
    answer: str | None = None


# ---------------- 业务工具 ----------------
ORDERS = {
    "A1024": {"order_id": "A1024", "amount": 3000, "status": "已签收", "days": 3, "category": "数码"},
}


def get_order(args: dict[str, Any]) -> str:
    order = ORDERS.get(args.get("order_id", ""))
    return json.dumps(order, ensure_ascii=False) if order else "ERROR: 订单不存在"


def search_kb(args: dict[str, Any]) -> str:
    """模拟一个公司制度知识库"""
    query = args.get("query", "")
    knowledge = {
        "退款手续费": "退款手续费标准：普通品类收取 3%，数码品类减半为 1.5%，生鲜品类免收。",
        "美元汇率": "汇率请调用 get_exchange_rate 查询实时值，知识库里的汇率可能过期。",
    }
    hits = [v for k, v in knowledge.items() if k in query]
    return "\n".join(hits) if hits else "没有检索到相关规定。"


def calculator(args: dict[str, Any]) -> str:
    expr = str(args.get("expression", ""))
    if not all(ch in "0123456789+-*/().% " for ch in expr):
        return "ERROR: 表达式包含非法字符"
    try:
        value = eval(expr.replace("%", "/100"), {"__builtins__": {}}, {})  # 演示用，生产请换安全求值
        return json.dumps({"expression": expr, "value": round(float(value), 4)}, ensure_ascii=False)
    except Exception as exc:
        return f"ERROR: 计算失败 {exc}"


def get_exchange_rate(args: dict[str, Any]) -> str:
    rates = {"USD": 7.10, "EUR": 7.75, "JPY": 0.047}
    cur = str(args.get("currency", "")).upper()
    if cur not in rates:
        return f"ERROR: 不支持的币种 {cur}"
    return json.dumps({"currency": cur, "cny_per_unit": rates[cur], "as_of": "2026-12-29"}, ensure_ascii=False)


def build_registry() -> ToolRegistry:
    reg = ToolRegistry()
    reg.register(Tool("get_order", "根据订单号查询订单金额、状态、签收天数、品类。",
                      {"type": "object", "properties": {"order_id": {"type": "string"}}, "required": ["order_id"]},
                      get_order))
    reg.register(Tool("search_kb", "检索公司内部制度知识库，例如退款手续费规定。",
                      {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]},
                      search_kb))
    reg.register(Tool("calculator", "计算四则运算表达式，支持括号和百分号。",
                      {"type": "object", "properties": {"expression": {"type": "string"}}, "required": ["expression"]},
                      calculator))
    reg.register(Tool("get_exchange_rate", "查询指定币种兑人民币的实时汇率。",
                      {"type": "object", "properties": {"currency": {"type": "string"}}, "required": ["currency"]},
                      get_exchange_rate))
    return reg


SYSTEM_PROMPT = """你是一个严谨的售后结算助手，遵循 ReAct 工作方式：
1. 每次调用工具前，先在正文里用一句“思考：...”说明你为什么要做这件事；
2. 事实必须来自工具结果，禁止凭记忆假设费率、汇率、金额；
3. 拿不准时就调用工具查证，不要猜；
4. 信息齐全后直接输出最终答案，不要再调用工具。"""


def run_react(task: str, registry: ToolRegistry, max_steps: int = 8) -> AgentState:
    state = AgentState(messages=[
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": task},
    ])
    state.status = "RUNNING"

    while state.step < max_steps:
        state.step += 1
        resp = client.chat.completions.create(
            model=MODEL, messages=state.messages, tools=registry.schemas(), temperature=0,
        )
        msg = resp.choices[0].message
        thought = (msg.content or "").strip()

        assistant_msg: dict[str, Any] = {"role": "assistant", "content": msg.content or ""}
        if msg.tool_calls:
            assistant_msg["tool_calls"] = [c.model_dump() for c in msg.tool_calls]
        state.messages.append(assistant_msg)

        if not msg.tool_calls:
            state.status = "DONE"
            state.answer = thought
            state.trace.append({"step": state.step, "thought": thought, "action": None, "observation": None})
            print(f"[step {state.step}] THOUGHT: {thought}")
            print(f"[step {state.step}] FINAL  : 任务结束")
            return state

        for call in msg.tool_calls:
            name, args_text = call.function.name, call.function.arguments or "{}"
            result = registry.run(name, args_text)
            result = result[:MAX_OBSERVATION_CHARS]      # 截断过长结果
            print(f"[step {state.step}] THOUGHT: {thought or '（模型未给出思考）'}")
            print(f"[step {state.step}] ACTION : {name}({args_text})")
            print(f"[step {state.step}] OBSERVE: {result[:200]}")
            state.trace.append({"step": state.step, "thought": thought, "action": name,
                                "action_input": args_text, "observation": result})
            state.messages.append({"role": "tool", "tool_call_id": call.id, "content": result})

    state.status = "FAILED"
    state.answer = "抱歉，我在限定步数内没能得出结论，已停止。"
    return state


if __name__ == "__main__":
    reg = build_registry()
    task = ("订单 A1024 签收了，要退款。请按公司手续费规定算出实际退款金额，"
            "再按今天的汇率换算成美元，告诉用户能拿到多少美元。")
    state = run_react(task, reg, max_steps=8)
    print("\n===== ReAct Trace =====")
    for item in state.trace:
        print(f"step={item['step']} action={item['action']} "
              f"args={item.get('action_input')} obs_len={len(item['observation'] or '')}")
    print(f"状态={state.status} 步数={state.step} 最终答案={state.answer}")
```

跑起来：

```bash
python react_agent.py
```

一次典型的运行过程长这样（措辞会有波动，步骤顺序基本稳定）：

```text
[step 1] THOUGHT: 思考：我需要先确认订单金额和品类，才能确定手续费率。
[step 1] ACTION : get_order({"order_id": "A1024"})
[step 1] OBSERVE: {"order_id": "A1024", "amount": 3000, "status": "已签收", "days": 3, "category": "数码"}
[step 2] THOUGHT: 思考：订单是数码品类、3000 元，我需要查公司退款手续费规定。
[step 2] ACTION : search_kb({"query": "退款手续费"})
[step 2] OBSERVE: 退款手续费标准：普通品类收取 3%，数码品类减半为 1.5%，生鲜品类免收。
[step 3] THOUGHT: 思考：数码品类手续费 1.5%，先算实际退款金额 3000 * (1 - 0.015)。
[step 3] ACTION : calculator({"expression": "3000 * (1 - 0.015)"})
[step 3] OBSERVE: {"expression": "3000 * (1 - 0.015)", "value": 2955.0}
[step 4] THOUGHT: 思考：实际退款 2955 元，还需要今天的美元汇率。
[step 4] ACTION : get_exchange_rate({"currency": "USD"})
[step 4] OBSERVE: {"currency": "USD", "cny_per_unit": 7.1, "as_of": "2026-12-29"}
[step 5] THOUGHT: 思考：用 2955 除以 7.10 得到美元金额。
[step 5] ACTION : calculator({"expression": "2955 / 7.1"})
[step 5] OBSERVE: {"expression": "2955 / 7.1", "value": 416.1972}
[step 6] THOUGHT: 订单 A1024 退款 3000 元，扣除 1.5% 手续费 45 元，实际退款 2955 元；按 7.10 汇率折合约 416.20 美元。
状态=DONE 步数=6 最终答案=...
```

注意看 step 2：模型没有直接假设费率，而是被系统提示逼着去查了知识库。这就是 ReAct 里“Thought → Action”那层的价值——**把“我需要什么信息”显式说出来，然后立刻去拿**。如果它跳过这步直接算，你在 trace 里一眼就能看出来。

## 上下文是怎么一圈圈涨起来的

这是新手最容易忽略的东西。ReAct 每转一圈，`state.messages` 都会多出至少两条：

```text
system        固定
user          固定
assistant     第1轮：thought + tool_calls
tool          第1轮：观察结果
assistant     第2轮：thought + tool_calls
tool          第2轮：观察结果
...
```

10 步就是 20 多条消息，每轮请求都要把全部历史重发一遍。这里面有两笔账：

- **延迟账**：每轮输入 Token 数在涨，首字延迟和总耗时跟着涨；
- **费用账**：输入 Token 是累计重复计费的。第 10 步那一次请求，前面 9 步的全部内容都要重新算钱。

更麻烦的是，如果某个工具返回了一整页 HTML、一份 2 万字的文档，上下文瞬间就被撑爆，要么超模型窗口，要么把真正重要的指令“冲淡”，模型开始走神。

所以 ReAct 生产化的第一步，就是给观察结果做**截断或摘要**，代码里的 `MAX_OBSERVATION_CHARS = 2000` 就是这个意思。再往细做，还可以只保留最近 N 轮的原文，把更早的轮次压缩成摘要（第 5 章会专门讲上下文工程）。

## ReAct 的四种典型翻车方式

手写 ReAct 跑上几十次，你一定会见到下面这些画面。咱们先认脸，4.4 再动手治。

**一、原地打转。** 模型反复在同一个问题上来回问：

```text
step 3 ACTION search_kb("退款手续费")  → 返回 1.5%
step 4 ACTION search_kb("退款手续费规定") → 返回 1.5%
step 5 ACTION search_kb("手续费 退款 比例") → 返回 1.5%
```

它要么没看懂，要么觉得结果不够“权威”，于是换着词查。没有检测的话，它能一直查到步数用完。

**二、重复调用同一个工具。** 同一个 `get_order({"order_id": "A1024"})` 被执行三遍，结果完全一样。模型可能是忘了自己刚查过。这本质上也是打转，只是参数一字不差，最好识别。

**三、工具选错。** 该用 `get_exchange_rate` 的时候去调 `search_kb`，或者把 `calculator` 的参数写成 `{"expr": "..."}`。参数名不对，工具立刻报错，模型看到 `ERROR` 后再改——多花一步，还算能自愈；最怕的是它拿着错误里的“提示”继续选错。

**四、上下文膨胀。** 工具输出滚雪球，到第 8 步输入已经几万 Token。表现是：越来越慢、越来越贵、模型开始忘掉系统提示里的规则，比如突然直接编一个汇率而不查工具。

这四种问题，根子都在同一件事上：**ReAct 只有“走一步看一步”的局部视野，没有全局预算，也没有循环检测**。所以咱们下一节先给它补“全局视野”——先列计划；再下一节补“刹车”——预算和终止条件。

## 常见坑

**坑一：不给模型任何输出格式约束。** 系统提示里不写“先思考再调工具”，很多模型返回的 `content` 是空的，你的 trace 里只剩一串 `action`，排查时抓瞎。

**坑二：把工具结果原封不动塞回上下文。** 读文件、网页抓取这类工具返回可能几万字，不截断必翻车。截断时记得留开头和结尾，或者返回结构化摘要。

**坑三：把 `eval` 这种演示代码带上线。** 上面 `calculator` 里用 `eval` 只是为了让 30 行示例跑得动，生产环境要么用 `ast` 安全求值，要么直接调成熟的表达式库。工具是模型能触发的代码，安全边界必须由你来守。

**坑四：以为 Thought 是模型“真的想清楚了”。** 它只是生成的一段文本，有时候模型会先决定调什么工具，再补一句听起来很有道理的“思考”。别把 thought 当成可靠依据，最终还是要看工具返回的事实。

## 本节小结

1. ReAct 的核心是 Thought → Action → Observation 交替循环，用外部观察不断校正模型的推理，论文见 https://arxiv.org/abs/2210.03629 。
2. 纯 CoT 闷头想、容易被幻觉带偏；纯 Act 只会调工具、缺乏解释；ReAct 两者兼顾，还留下可排查的推理链。
3. 手写时推荐“原生 tool_calls + 正文写一句思考”的组合：执行稳定，日志可读。
4. 每一轮都要把 assistant（含 tool_calls）和 tool 两条消息按顺序写回 `messages`，上下文会逐轮累积，必须截断观察结果。
5. ReAct 的四大翻车点：原地打转、重复调用、工具选错、上下文膨胀。它们要靠 4.3 的规划和 4.4 的预算与循环检测来治。
