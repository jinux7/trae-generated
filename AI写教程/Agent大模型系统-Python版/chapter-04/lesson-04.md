# 4.4 Agent Runtime：运行状态、执行预算与终止条件
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

先讲个挺吓人的真事。

以前写过一版比较糙的 Agent，提示词没写清楚，`while` 循环只写了一句 `while True`，想着“模型总会停的”。测试时跑得好好的，上线第二天账单来了——有个用户的问题触发了模型的死循环，它把同一个查询工具调了三百多次，每次输入上下文都在涨，Token 费用直接干到平时一天的十倍。更骚的是，接口没报错，日志里一片岁月静好。

从那天起我就认准一个理：**没有预算的 Agent 就是一台烧钱机器，还是一个接了全自动加油枪的烧钱机器。**

这一节咱们把 Agent 的“操作系统”搭起来，也就是 Runtime。它不管模型说什么，只负责四件事：**看状态、算预算、防打转、到点就停**。

## Runtime 到底要管什么

如果你把 Agent 看成一个一直在转的循环，那 Runtime 就是它的调度器。调度器不参与思考，它只做四类决策：

1. **现在能不能进下一步？**（状态是否合法、预算还够不够、有没有超时）
2. **这一步该不该放行？**（有没有重复、需不需要人工确认）
3. **什么时候必须停？**（正常结束、预算用尽、检测到死循环、被取消）
4. **停下来之后状态存哪、能不能接着跑？**（checkpoint、恢复）

### 一、状态机：别让 Agent 只有“跑着”和“没跑”

最小骨架里状态只有 `IDLE / RUNNING / DONE / FAILED`。真实一点还要加两个：`WAITING_APPROVAL`（等人工确认）和 `CANCELLED`（用户取消或系统主动中断）。状态转换画出来是这样：

```text
                   收到任务
      ┌────────┐ ───────────────▶ ┌──────────┐
      │  IDLE  │                  │ RUNNING  │◀─────────────┐
      └────────┘                  └──┬───┬───┘              │
                                   │   │   │ 人工批准/恢复     │
                       给出最终答案 │   │   │                │
                                   ▼   │   ▼                │
                             ┌──────┐  │ ┌──────────────────┴─┐
                             │ DONE │  │ │ WAITING_APPROVAL   │
                             └──────┘  │ └────────┬───────────┘
                          预算耗尽/     │          │ 拒绝/取消
                          死循环/超时   ▼          ▼
                             ┌────────┐     ┌───────────┐
                             │ FAILED │     │ CANCELLED │
                             └────────┘     └───────────┘
```

状态机的好处很实在：**每一步都先检查“当前状态允不允许干下一步”**。比如 `WAITING_APPROVAL` 状态下绝不能再发模型请求把操作继续做下去；`DONE` 之后不能因为超时回调又进去跑一轮。bug 往往就藏在这种状态乱跳里。

### 二、预算：四本账一起记

预算不能只有“步数”这一本账，至少要看四个维度：

| 预算 | 单位 | 典型设置 | 超了怎么办 |
| --- | --- | --- | --- |
| 步数 | 轮次 | 6~10 | 停止，如实告知用户没做完 |
| Token | 输入+输出 Token 总数 | 3 万~10 万 | 停止，或者先压缩上下文再继续 |
| 费用 | 元 / 美元 | 按任务定价 | 停止，绝不能只靠步数兜底 |
| 时间 | 秒（deadline） | 30~120 秒 | 停止，排队类任务给用户“处理中”回执 |

为什么步数够了还会超费用？因为步数和 Token 不是线性关系。第一步输入 1000 Token，第二步是 3000，第三步是 5000……每次请求都会把前面的工具结果重新发一遍，累计输入是平方级增长的。咱们算一笔简单的账：

- 假设每步平均输入 4000 Token，输出 300 Token；
- 10 步的累计输入约 4 万 Token，输出 3000 Token；
- 按一个假设价：输入 2 元/百万 Token、输出 8 元/百万 Token；
- 单个任务约 0.04 × 2 + 0.003 × 8 ≈ 0.10 元；
- 一天 5 万次任务 ≈ 5000 元；如果某个任务打转 100 步，成本就是 10 倍起步。

价格数字你按 DeepSeek 官方定价填就行（https://api-docs.deepseek.com/zh-cn/ ），重点是**把计费做成代码里的硬约束**，而不是靠事后看账单。

### 三、循环检测：认脸，别等模型自己醒悟

上一节说的“原地打转”“重复调用”，靠模型自觉是没用的。最土也最有效的办法：给每一次工具调用算个**签名**，记在一个滑动窗口里。

```text
签名 = 工具名 + 规范化后的参数 JSON（key 排序、去空格）
```

比如 `get_order({"order_id":"A1024"})` 连调三次，签名一模一样，出现第 3 次时直接判定为循环。有的模型会换着词查同一个东西（`"退款手续费"` → `"退款手续费规定"`），这种需要更宽泛的规则，比如同一工具名 + 相似度高的参数、或者窗口内总调用次数超过阈值。最基础的，先抓精确重复，能挡掉八成事故。

检测到之后怎么办？不是非要立刻失败不可，可以分级处理：

- 第一次：往上下文里追加一条系统提醒：“你刚刚已经调用过完全相同的工具且结果相同，请不要重复调用”；
- 第二次：强制终止，状态 `FAILED`，终止原因 `LOOP_DETECTED`，把 trace 交给人工看。

### 四、超时、取消与恢复

**超时**分两层：整体任务 deadline（Runtime 管），以及单次工具调用超时（工具执行器管，4.5 细讲）。整体超时判断很简单，每圈都算一下 `time.monotonic() - started_at`。

**取消**：Web 服务里用户关了页面、点了“停止”，得让循环快点退出。最简单的办法是传一个 `threading.Event` 进来，每圈检查 `cancel_event.is_set()`，是就置 `CANCELLED` 退出。

**恢复**：状态全部可序列化，存成 JSON（比如存到 Redis 或数据库）。恢复时分两种：预算耗尽的“续跑”（可以给更多预算），以及 `WAITING_APPROVAL` 的“等批复后续跑”。恢复的关键是**已经执行过的写操作不能重新执行**，这一点 4.5 讲幂等时会展开。

## 代码：把预算和终止条件织进 Runtime

咱们在最小骨架的基础上重写运行循环，文件叫 `runtime.py`。为了让你不配 API Key 也能看到循环检测的效果，我把“调用模型”抽成了一个可注入的函数 `llm`，默认用 DeepSeek，演示时换成假模型。

```python
# runtime.py —— 带状态机、预算、循环检测、超时/取消的 Agent Runtime
import json
import os
import time
from collections import deque
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Callable

from openai import OpenAI

from minimal_agent import ToolRegistry, Tool, build_registry   # 复用 4.1 的结构与订单工具

client = OpenAI(api_key=os.environ.get("DEEPSEEK_API_KEY", "sk-placeholder"),
                base_url="https://api.deepseek.com")
MODEL = os.getenv("DEEPSEEK_MODEL", "deepseek-chat")


class AgentStatus(str, Enum):
    IDLE = "IDLE"
    RUNNING = "RUNNING"
    WAITING_APPROVAL = "WAITING_APPROVAL"
    DONE = "DONE"
    FAILED = "FAILED"
    CANCELLED = "CANCELLED"


class StopReason(str, Enum):
    NONE = "NONE"
    FINAL_ANSWER = "FINAL_ANSWER"
    MAX_STEPS = "MAX_STEPS"
    TOKEN_BUDGET = "TOKEN_BUDGET"
    COST_BUDGET = "COST_BUDGET"
    TIMEOUT = "TIMEOUT"
    LOOP_DETECTED = "LOOP_DETECTED"
    CANCELLED = "CANCELLED"
    NEED_APPROVAL = "NEED_APPROVAL"


@dataclass
class Budget:
    max_steps: int = 8
    max_tokens: int = 30_000
    max_cost_yuan: float = 0.5
    max_seconds: float = 60.0
    input_price_per_1m: float = 2.0       # 元 / 百万输入 Token，按官方价格改
    output_price_per_1m: float = 8.0      # 元 / 百万输出 Token
    steps_used: int = 0
    tokens_used: int = 0
    cost_used: float = 0.0
    started_at: float = field(default_factory=time.monotonic)

    def charge(self, prompt_tokens: int, completion_tokens: int) -> None:
        self.tokens_used += prompt_tokens + completion_tokens
        self.cost_used += (prompt_tokens / 1_000_000 * self.input_price_per_1m
                           + completion_tokens / 1_000_000 * self.output_price_per_1m)

    def elapsed(self) -> float:
        return time.monotonic() - self.started_at

    def exceeded(self) -> StopReason | None:
        # 先查步数，再查 Token、费用、时间，返回第一个超限原因
        if self.steps_used >= self.max_steps:
            return StopReason.MAX_STEPS
        if self.tokens_used >= self.max_tokens:
            return StopReason.TOKEN_BUDGET
        if self.cost_used >= self.max_cost_yuan:
            return StopReason.COST_BUDGET
        if self.elapsed() >= self.max_seconds:
            return StopReason.TIMEOUT
        return None

    def snapshot(self) -> dict:
        return {"steps": self.steps_used, "tokens": self.tokens_used,
                "cost_yuan": round(self.cost_used, 6), "elapsed_s": round(self.elapsed(), 2)}


class LoopDetector:
    """滑动窗口内的重复动作检测"""

    def __init__(self, window: int = 6, repeat_limit: int = 3) -> None:
        self.window = deque(maxlen=window)
        self.repeat_limit = repeat_limit

    @staticmethod
    def signature(name: str, arguments: str) -> str:
        try:
            args = json.dumps(json.loads(arguments or "{}"), sort_keys=True, ensure_ascii=False)
        except json.JSONDecodeError:
            args = arguments or ""
        return f"{name}:{args}"

    def is_loop(self, name: str, arguments: str) -> tuple[bool, str]:
        sig = self.signature(name, arguments)
        self.window.append(sig)
        count = list(self.window).count(sig)
        return count >= self.repeat_limit, sig


@dataclass
class AgentState:
    messages: list[dict] = field(default_factory=list)
    step: int = 0
    status: AgentStatus = AgentStatus.IDLE
    trace: list[dict] = field(default_factory=list)
    answer: str | None = None
    stop_reason: StopReason = StopReason.NONE


SYSTEM_PROMPT = """你是一个订单售后助手。
规则：先查订单再决定；退款金额必须等于订单金额；信息足够后直接答复，不要再调工具。"""


def deepseek_llm(messages: list[dict], tools: list[dict]):
    """默认的模型调用：返回 (消息对象, usage 字典)"""
    resp = client.chat.completions.create(
        model=MODEL, messages=messages, tools=tools, temperature=0,
    )
    usage = resp.usage
    return resp.choices[0].message, {
        "prompt_tokens": usage.prompt_tokens if usage else 0,
        "completion_tokens": usage.completion_tokens if usage else 0,
    }


def run_agent(
    task: str,
    registry: ToolRegistry,
    budget: Budget | None = None,
    cancel_event=None,
    llm: Callable = deepseek_llm,
) -> AgentState:
    budget = budget or Budget()
    state = AgentState(messages=[
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": task},
    ])
    state.status = AgentStatus.RUNNING
    detector = LoopDetector(window=6, repeat_limit=3)

    while True:
        # 1) 退出前检查：取消、预算、超时
        if cancel_event is not None and cancel_event.is_set():
            state.stop_reason = StopReason.CANCELLED
            break
        exceeded = budget.exceeded()
        if exceeded is not None:
            state.stop_reason = exceeded
            break

        # 2) 计一步，调模型，记账
        budget.steps_used += 1
        state.step = budget.steps_used
        msg, usage = llm(state.messages, registry.schemas())
        budget.charge(usage["prompt_tokens"], usage["completion_tokens"])
        print(f"[step {state.step}] usage={usage} budget={budget.snapshot()}")

        thought = (msg.content or "").strip()
        assistant_msg: dict[str, Any] = {"role": "assistant", "content": msg.content or ""}
        if msg.tool_calls:
            assistant_msg["tool_calls"] = [c.model_dump() for c in msg.tool_calls]
        state.messages.append(assistant_msg)

        # 3) 没有工具调用 = 正常终止
        if not msg.tool_calls:
            state.status = AgentStatus.DONE
            state.stop_reason = StopReason.FINAL_ANSWER
            state.answer = thought
            state.trace.append({"step": state.step, "type": "final", "content": thought})
            break

        # 4) 执行工具，同时做循环检测
        for call in msg.tool_calls:
            name, args_text = call.function.name, call.function.arguments or "{}"
            looped, sig = detector.is_loop(name, args_text)
            if looped:
                state.trace.append({"step": state.step, "type": "loop", "signature": sig})
                state.status = AgentStatus.FAILED
                state.stop_reason = StopReason.LOOP_DETECTED
                state.answer = f"检测到重复调用同一工具（{name}），为避免死循环已终止。"
                return state
            result = registry.run(name, args_text)
            state.trace.append({"step": state.step, "type": "tool", "name": name,
                                "args": args_text, "result": result[:300]})
            print(f"[step {state.step}] ACTION {name}({args_text}) -> {result[:120]}")
            state.messages.append({"role": "tool", "tool_call_id": call.id, "content": result[:2000]})

    # 5) 非正常退出：根据 stop_reason 设置最终状态和给用户的说法
    if state.stop_reason == StopReason.CANCELLED:
        state.status = AgentStatus.CANCELLED
        state.answer = "任务已取消。"
    elif state.stop_reason != StopReason.FINAL_ANSWER:
        state.status = AgentStatus.FAILED
        state.answer = f"任务未完成，已按预算/保护策略停止（原因：{state.stop_reason.value}）。"
    return state


# ---------- 离线演示：假模型每次都调同一个工具，看 Runtime 怎么刹车 ----------
class FakeFunction:
    def __init__(self, name: str, arguments: str):
        self.name, self.arguments = name, arguments


class FakeCall:
    def __init__(self, idx: int, name: str, arguments: str):
        self.id, self.type = f"call_{idx}", "function"
        self.function = FakeFunction(name, arguments)

    def model_dump(self) -> dict:
        return {"id": self.id, "type": self.type,
                "function": {"name": self.function.name, "arguments": self.function.arguments}}


class FakeMessage:
    def __init__(self, content: str, tool_calls: list[FakeCall]):
        self.content, self.tool_calls = content, tool_calls


def fake_looping_llm(messages, tools):
    """每轮都返回同一个调用：get_order(A1024)"""
    return FakeMessage("思考：再查一次订单。", [FakeCall(0, "get_order", '{"order_id": "A1024"}')]), \
        {"prompt_tokens": 800, "completion_tokens": 60}


if __name__ == "__main__":
    reg = build_registry()

    print("===== 演示 1：用假模型验证循环检测 =====")
    s1 = run_agent("帮我查订单 A1024 并退款", reg, budget=Budget(max_steps=10), llm=fake_looping_llm)
    print("状态:", s1.status.value, "| 终止原因:", s1.stop_reason.value, "| 步数:", s1.step)
    print("trace 最后一条:", s1.trace[-1])
    print("给用户:", s1.answer)

    print("\n===== 演示 2：真实调用 DeepSeek，小预算跑通正常任务 =====")
    s2 = run_agent(
        "帮我查一下订单 A1024，如果符合条件就直接退款。",
        reg,
        budget=Budget(max_steps=5, max_tokens=20_000, max_cost_yuan=0.2, max_seconds=30),
    )
    print("状态:", s2.status.value, "| 终止原因:", s2.stop_reason.value, "| 步数:", s2.step)
    print("最终答案:", s2.answer)
```

先看演示 1 的输出（完全离线，不耗 Token）：

```text
===== 演示 1：用假模型验证循环检测 =====
[step 1] usage={'prompt_tokens': 800, 'completion_tokens': 60} budget={'steps': 1, 'tokens': 860, 'cost_yuan': 0.00208, 'elapsed_s': 0.0}
[step 1] ACTION get_order({"order_id": "A1024"}) -> {"order_id": "A1024", ...}
[step 2] usage={'prompt_tokens': 800, 'completion_tokens': 60} budget={'steps': 2, 'tokens': 1720, ...}
[step 2] ACTION get_order({"order_id": "A1024"}) -> {"order_id": "A1024", ...}
[step 3] usage={'prompt_tokens': 800, 'completion_tokens': 60} budget={'steps': 3, 'tokens': 2580, ...}
状态: FAILED | 终止原因: LOOP_DETECTED | 步数: 3
trace 最后一条: {'step': 3, 'type': 'loop', 'signature': 'get_order:{"order_id": "A1024"}'}
给用户: 检测到重复调用同一工具（get_order），为避免死循环已终止。
```

模型第三次发起同样的调用时，Runtime 直接拦住，状态 `FAILED`，原因写得明明白白。**真正兜底的不是模型良心，是这段检测代码。**

演示 2 就是正常的真实调用，能看到每步的 `usage` 和累计费用，任务跑完 `status=DONE`、`stop_reason=FINAL_ANSWER`。如果某一步把 `max_cost_yuan` 设成 0.001，你会看到它在第 1 步后就以 `COST_BUDGET` 停下——这就是硬预算的威力。

## 恢复：把状态存下来，下次接着跑

`AgentState` 里全是普通数据结构，直接 `json.dumps` 就能落盘。有两个注意点：

1. **枚举要转字符串**：`status` 和 `stop_reason` 是 `str, Enum`，序列化时用 `.value`，反序列化时再转回去；
2. **确认写操作用了幂等键**：恢复后模型可能重新发起退款调用，所以 `apply_refund` 必须根据 `order_id` 做幂等——同一个订单已经退过，就直接返回上次的退款结果，而不是再退一次。这一步 4.5 详细写。

```python
def save_state(state: AgentState, path: str) -> None:
    data = {
        "messages": state.messages, "step": state.step,
        "status": state.status.value, "stop_reason": state.stop_reason.value,
        "answer": state.answer, "trace": state.trace,
    }
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
```

## 常见坑

**坑一：只在循环开始判断预算，忘了工具执行后也会超时。** 一次 `run_command` 跑 60 秒，deadline 早过了，模型还在下一轮。单工具超时和整体 deadline 都要设。

**坑二：循环检测用原始参数字符串。** `{"order_id":"A1024"}` 和 `{"order_id": "A1024"}` 键顺序不同就判成两个调用，检测直接失效。必须先 `json.loads` 再 `sort_keys` 规范化。

**坑三：把 TOKEN 预算当摆设。** `usage` 偶尔会缺字段或估算不准，拿不到就按 0 记，等于没记账。稳妥做法是设个默认估算值兜底，宁可多算不要少算。

**坑四：取消信号用 `asyncio`/线程里的变量但没有跨线程可见性。** 简单项目用 `threading.Event` 最稳，全章都是同步代码。

**坑五：把“超预算”直接当成程序报错抛异常。** 它是正常业务结果，应该返回一个明确状态和用户可读的解释，而不是 500。

## 本节小结

1. Agent Runtime 负责状态、预算、循环检测、超时取消与恢复；它不参与思考，只负责让循环安全地转、及时地停。
2. 状态机至少包含 IDLE、RUNNING、WAITING_APPROVAL、DONE、FAILED、CANCELLED，状态转换要写进代码约束里。
3. 预算要同时记四本账：步数、Token、费用、时间；Token 随轮次近似平方增长，只盯步数会漏掉烧钱的大头。
4. 循环检测用“工具名 + 规范化参数”的签名做滑动窗口统计，命中就提醒或终止，别指望模型自觉。
5. 状态可序列化成 JSON 落盘，恢复时配合幂等写操作避免重复执行——如果说计划给 Agent 装了眼睛，预算和 Runtime 就是刹车和保险。
