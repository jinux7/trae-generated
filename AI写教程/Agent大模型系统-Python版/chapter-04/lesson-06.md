# 4.6 AI 编程 Agent 实战（上）：项目演示、运行与需求
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

前面五节，咱们用“订单售后”这个小场景把 Agent 的骨架、ReAct、计划、Runtime、校验恢复都过了一遍。道理是懂了，但说实话，订单助手还是有点“玩具”：工具就四个，写操作就一个退款，翻车的代价不大。

从这一节开始，咱们换一个更刺激的场景：**让 Agent 直接动手改你本地仓库里的代码**。

这就叫 AI 编程 Agent。它要读目录、搜关键字、读文件、改文件、跑测试，还得在改错的时候自己修回来。风险也实打实：改错文件、删错目录、把一屏 `rm -rf` 当命令跑了……所以编程 Agent 是检验“执行原理 + 规划 + Runtime + 校验恢复”最好的练兵场。

接下来三节，咱们从零手写一个命令行 AI 编程助手——**MiniCode**：

- 4.6（本节）：看它跑起来是什么样、定需求和边界、搭项目骨架和只读版；
- 4.7：接入 ReAct、todo 计划和写文件/命令执行，真正能改代码；
- 4.8：补上失败恢复、危险操作确认、trace 落盘和小评估。

## 先看演示：MiniCode 干一次活是什么样

假设你本地有个小项目 `todo_cli`，里面有 `pricing.py`，写了一个打折函数，还配了测试。测试跑不过，你想让 MiniCode 帮你修：

```bash
cd minicode
python main.py "pricing.py 里的 final_price 算错了，先看代码和测试，修复它并跑通测试"
```

一个最终版的 MiniCode 会这样干活（这是咱们 4.8 会跑出来的形态，先混个脸熟）：

```text
[计划] 1. 阅读 pricing.py 和 test_pricing.py，定位问题
        2. 修改 final_price 的计算逻辑
        3. 运行测试验证修复
[step 1] 思考: 先列目录、再读两个文件。
[step 1] 工具: list_files({"path": "todo_cli"})
[step 1] 观察: todo_cli/README.md | todo_cli/pricing.py | todo_cli/test_pricing.py
[step 2] 工具: read_file({"path": "todo_cli/pricing.py"})
[step 2] 观察: 12: return round(amount - discount, 2)
[step 3] 工具: read_file({"path": "todo_cli/test_pricing.py"})
[step 3] 观察: assert final_price(100, 0.1) == 90.0
[step 4] 思考: discount 是比例，应该用 amount * (1 - discount)。
[step 4] 工具: apply_patch({"path": "todo_cli/pricing.py",
             "old": "return round(amount - discount, 2)",
             "new": "return round(amount * (1 - discount), 2)"})
[step 4] 观察: 补丁已应用，pricing.py 第 7 行更新。
[step 5] 工具: run_command({"command": "python -m pytest -q todo_cli/test_pricing.py"})
[step 5] 观察: 2 passed in 0.21s
[step 6] 回答: 已修复 pricing.py 中 final_price 的折扣计算错误，改为 amount * (1 - discount)，测试 2 项全部通过。
```

你看这个流程：看目录 → 读代码 → 读测试 → 定位 → 打补丁 → 跑测试 → 汇报。每一步都对应咱们前面讲过的概念：ReAct 循环是骨架，todo 是计划，预算是刹车，测试结果是校验，补丁之前还有人工确认。

## 需求与边界：先想清楚“不许它干什么”

写编程 Agent 最容易犯的错，是上来就猛加能力：能改文件、能跑命令、还能联网……然后某一天它把你的主分支删了。

动手前，先把边界写死：

| 边界 | 具体要求 | 实现手段 |
| --- | --- | --- |
| 只操作工作区 | 所有路径必须在指定 workspace 内 | 路径规范化后校验前缀，拒绝绝对路径和 `..` 越界 |
| 写操作可控 | 默认只读；写文件、改补丁、跑命令要分级 | 工具带风险等级，写/执行类先预览再由用户确认 |
| 命令白名单 | 只允许测试、语法检查等只读或可预期的命令 | 正则/前缀白名单 + 危险命令黑名单 + 超时 |
| 资源有上限 | 单文件大小、读取行数、命令时长、总步数、总 Token | Runtime 预算 + 工具内部截断 + `subprocess` 超时 |
| 过程可回溯 | 每一步的思考、工具、参数、结果、耗时都有记录 | 结构化 trace 落盘成 JSON |

**为什么只读模式值得单独做一版？** 两个原因。一是它实现了“理解代码库”这件事的全部核心：列目录、读文件、搜文本；没有写操作，你可以放心大胆地让它对着任何仓库跑，先建立体感。二是它是后续加写操作的地基——路径沙箱、工具注册表、循环、trace 都在只读版里定型了，后面只是往里添工具。

## 工具清单：先设计，再实现

一个编程 Agent 的工具不需要多，六个就够用一辈子：

| 工具 | 作用 | 风险等级 | 从哪一节引入 |
| --- | --- | --- | --- |
| `list_files` | 列出工作区内的文件（带大小，忽略 `.git`、`__pycache__` 等） | 只读 | 4.6 |
| `read_file` | 按行号读取文件片段，单次有行数和字符上限 | 只读 | 4.6 |
| `search_text` | 在工作区内搜索关键字，返回 `路径:行号: 内容` | 只读 | 4.6 |
| `write_file` | 覆盖写入整个文件（只用于新建或整文件重写） | 写 | 4.7 |
| `apply_patch` | 用 `old → new` 的精确替换做小改动，支持 diff 预览 | 写 | 4.7 |
| `run_command` | 执行白名单内的命令（`pytest`、`python -m ...` 等），带超时 | 执行 | 4.7/4.8 |

注意 `write_file` 和 `apply_patch` 是两种不同粒度的修改方式。为什么不只用 `write_file`？因为让模型把整个文件重新吐一遍，既贵又容易改坏没碰过的代码；`apply_patch` 只改那几行，失败影响面小，也方便人工审 diff。这就像你给同事提 PR，大家更愿意看小改动。

`run_command` 是风险最高的工具，它让 Agent 能验证自己改得对不对（跑测试），也能闯祸（删文件、装奇怪的包）。所以它必须配白名单和超时，4.8 还会把危险命令的确认机制补上。

## 项目结构

最终版的目录长这样（4.6 先搭出前四个和示例工作区）：

```text
minicode/
├── main.py                  # 命令行入口：参数解析、启动 Agent
├── agent/
│   ├── __init__.py
│   ├── llm.py               # DeepSeek 客户端封装 + usage 统计
│   ├── tools.py             # 工具定义、路径沙箱、风险等级
│   ├── runtime.py           # Budget、AgentState、run_agent 主循环
│   ├── prompts.py           # 系统提示词（4.7 拆出来）
│   └── patch.py             # diff 预览与补丁应用（4.7/4.8）
├── traces/                  # 每次运行的 trace JSON（4.8）
└── workspace/
    └── todo_cli/            # 示例待修项目
        ├── README.md
        ├── pricing.py
        └── test_pricing.py
```

配置只用一个环境变量：

```bash
export DEEPSEEK_API_KEY="你的 key"
# 可选：export DEEPSEEK_MODEL="deepseek-chat"
# 可选：export MINICODE_WORKSPACE="./workspace"
```

依赖只有两个：`openai` 和 `pytest`（pytest 只是给示例项目跑测试用的）。

```bash
mkdir minicode && cd minicode
mkdir agent workspace/todo_cli traces
pip install openai pytest
```

示例项目 `workspace/todo_cli` 咱们放一个故意写错的小函数，后面三节都拿它练手。

`workspace/todo_cli/pricing.py`：

```python
"""订单金额计算小模块。"""


def final_price(amount: float, discount: float) -> float:
    """discount 是折扣率：0.1 表示减价 10%。"""
    if not 0 <= discount <= 1:
        raise ValueError("discount 必须在 0 到 1 之间")
    return round(amount - discount, 2)     # BUG: 折扣率不该直接相减
```

`workspace/todo_cli/test_pricing.py`：

```python
from pricing import final_price


def test_final_price():
    assert final_price(100, 0.1) == 90.0
    assert final_price(200, 0.25) == 150.0


def test_invalid_discount():
    try:
        final_price(100, 1.5)
    except ValueError:
        return
    raise AssertionError("应当抛出 ValueError")
```

## 最小可运行版本：只读版 MiniCode

先写 `agent/llm.py`，把模型调用固定成一个函数，后面所有地方都用它：

```python
# agent/llm.py —— DeepSeek 客户端封装
import os

from openai import OpenAI

client = OpenAI(
    api_key=os.environ.get("DEEPSEEK_API_KEY", "sk-placeholder"),
    base_url="https://api.deepseek.com",
)
MODEL = os.getenv("DEEPSEEK_MODEL", "deepseek-chat")


def chat(messages: list[dict], tools: list[dict] | None = None) -> tuple[object, dict]:
    """返回 (message, usage)；usage 里至少有 prompt_tokens / completion_tokens"""
    kwargs: dict = {"model": MODEL, "messages": messages, "temperature": 0}
    if tools:
        kwargs["tools"] = tools
    resp = client.chat.completions.create(**kwargs)
    usage = resp.usage
    return resp.choices[0].message, {
        "prompt_tokens": getattr(usage, "prompt_tokens", 0) or 0,
        "completion_tokens": getattr(usage, "completion_tokens", 0) or 0,
    }
```

接着是 `agent/tools.py`。这里最关键的不是三个工具本身，而是 `safe_path` 这个**路径沙箱**——后面所有读写工具都必须过它这一关：

```python
# agent/tools.py —— v0：只读工具 + 路径沙箱
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

IGNORED_DIRS = {".git", "__pycache__", "node_modules", ".venv", "venv", ".idea", ".pytest_cache"}
MAX_FILE_BYTES = 512_000
MAX_READ_CHARS = 8000


@dataclass
class Tool:
    name: str
    description: str
    parameters: dict
    func: Callable[[dict], str]
    risk: str = "read"          # read / write / exec


class ToolRegistry:
    def __init__(self, workspace: Path) -> None:
        self.workspace = workspace.resolve()
        self._tools: dict[str, Tool] = {}

    def register(self, tool: Tool) -> None:
        self._tools[tool.name] = tool

    def schemas(self) -> list[dict]:
        return [
            {"type": "function", "function": {
                "name": t.name, "description": t.description, "parameters": t.parameters}}
            for t in self._tools.values()
        ]

    def run(self, name: str, arguments: str) -> str:
        tool = self._tools.get(name)
        if tool is None:
            return f"ERROR: 未知工具 {name}"
        try:
            args = json.loads(arguments or "{}")
        except json.JSONDecodeError as exc:
            return f"ERROR: 参数不是合法 JSON: {exc}"
        try:
            return tool.func(args)
        except Exception as exc:
            return f"ERROR: {type(exc).__name__}: {exc}"


def safe_path(workspace: Path, rel_path: str) -> Path:
    """把相对路径限制在 workspace 内，越界直接报错"""
    if not rel_path:
        raise ValueError("路径不能为空")
    if os.path.isabs(rel_path) or rel_path.startswith("~"):
        raise ValueError(f"禁止使用绝对路径: {rel_path}")
    workspace = workspace.resolve()
    target = (workspace / rel_path).resolve()
    if target != workspace and workspace not in target.parents:
        raise ValueError(f"路径越出工作区: {rel_path}")
    return target


def _rel(workspace: Path, path: Path) -> str:
    return path.relative_to(workspace).as_posix()


def build_readonly_registry(workspace: Path) -> ToolRegistry:
    workspace = workspace.resolve()
    registry = ToolRegistry(workspace)

    def list_files(args: dict) -> str:
        base = safe_path(workspace, args.get("path", "."))
        if not base.is_dir():
            return f"ERROR: 目录不存在: {args.get('path')}"
        depth = max(1, int(args.get("depth", 3)))
        lines: list[str] = []
        for root, dirs, files in os.walk(base):
            dirs[:] = sorted(d for d in dirs if d not in IGNORED_DIRS)
            root_path = Path(root)
            level = len(root_path.relative_to(workspace).parts)
            if level >= depth:
                dirs[:] = []
            for name in sorted(files):
                file_path = root_path / name
                try:
                    size = file_path.stat().st_size
                except OSError:
                    continue
                lines.append(f"{_rel(workspace, file_path)}  ({size}B)")
                if len(lines) >= 300:
                    return "\n".join(lines) + "\n... [文件过多，已截断]"
        return "\n".join(lines) if lines else "(空目录)"

    def read_file(args: dict) -> str:
        path = safe_path(workspace, args.get("path", ""))
        if not path.is_file():
            return f"ERROR: 文件不存在: {args.get('path')}"
        if path.stat().st_size > MAX_FILE_BYTES:
            return f"ERROR: 文件超过 {MAX_FILE_BYTES} 字节，请用 search_text 定位后按行读取"
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            return "ERROR: 不是 UTF-8 文本文件，跳过"
        lines = text.splitlines()
        start = max(1, int(args.get("start_line", 1)))
        end = min(len(lines), int(args.get("end_line", start + 199)))
        if start > len(lines):
            return f"ERROR: start_line={start} 超过文件总行数 {len(lines)}"
        numbered = [f"{i:4d}: {lines[i - 1]}" for i in range(start, end + 1)]
        body = "\n".join(numbered)
        if len(body) > MAX_READ_CHARS:
            body = body[:MAX_READ_CHARS] + "\n... [内容过长，已截断]"
        return f"文件 {args['path']}（共 {len(lines)} 行，显示 {start}-{end} 行）\n{body}"

    def search_text(args: dict) -> str:
        query = str(args.get("query", "")).strip()
        if not query:
            return "ERROR: query 不能为空"
        base = safe_path(workspace, args.get("path", "."))
        hits: list[str] = []
        for root, dirs, files in os.walk(base):
            dirs[:] = sorted(d for d in dirs if d not in IGNORED_DIRS)
            for name in sorted(files):
                file_path = Path(root) / name
                try:
                    if file_path.stat().st_size > MAX_FILE_BYTES:
                        continue
                    text = file_path.read_text(encoding="utf-8")
                except (OSError, UnicodeDecodeError):
                    continue
                for lineno, line in enumerate(text.splitlines(), 1):
                    if query.lower() in line.lower():
                        hits.append(f"{_rel(workspace, file_path)}:{lineno}: {line.strip()[:160]}")
                        if len(hits) >= 50:
                            return "\n".join(hits) + "\n... [命中过多，已截断]"
        return "\n".join(hits) if hits else "没有找到匹配内容。"

    registry.register(Tool(
        "list_files", "列出工作区内的文件路径和大小，自动忽略 .git、__pycache__ 等目录。",
        {"type": "object", "properties": {
            "path": {"type": "string", "description": "相对工作区的目录，默认 ."},
            "depth": {"type": "integer", "description": "遍历深度，默认 3"}}},
        list_files, risk="read"))
    registry.register(Tool(
        "read_file", "按行号读取文本文件内容，一次最多 200 行。修改文件前必须先读。",
        {"type": "object", "properties": {
            "path": {"type": "string", "description": "相对工作区的文件路径"},
            "start_line": {"type": "integer", "description": "起始行，从 1 开始"},
            "end_line": {"type": "integer", "description": "结束行（含）"}},
         "required": ["path"]},
        read_file, risk="read"))
    registry.register(Tool(
        "search_text", "在工作区文本文件中搜索关键字（不区分大小写），返回 路径:行号: 内容。",
        {"type": "object", "properties": {
            "query": {"type": "string", "description": "要搜索的关键字"},
            "path": {"type": "string", "description": "限定目录，默认整个工作区"}},
         "required": ["query"]},
        search_text, risk="read"))
    return registry
```

最后是只读版的主循环 `agent/runtime.py` 和入口 `main.py`：

```python
# agent/runtime.py —— v0：最小可运行循环（步数 + Token 预算）
from dataclasses import dataclass, field
from enum import Enum

from .llm import chat
from .tools import ToolRegistry


class Status(str, Enum):
    RUNNING = "RUNNING"
    DONE = "DONE"
    FAILED = "FAILED"


@dataclass
class Budget:
    max_steps: int = 8
    max_tokens: int = 40_000
    steps_used: int = 0
    tokens_used: int = 0

    def exceeded(self) -> str | None:
        if self.steps_used >= self.max_steps:
            return "max_steps"
        if self.tokens_used >= self.max_tokens:
            return "max_tokens"
        return None


@dataclass
class AgentState:
    messages: list[dict] = field(default_factory=list)
    step: int = 0
    status: Status = Status.RUNNING
    trace: list[dict] = field(default_factory=list)
    answer: str | None = None
    stop_reason: str = ""


SYSTEM_PROMPT = """你是 MiniCode，一个在本地工作区里工作的 AI 编程助手。
当前是只读模式：你只能查看文件，不能修改任何内容。
工作方式：
1. 先了解目录结构，再定位相关文件，最后读关键代码；
2. 每次调用工具前先用一句话说明目的；
3. 只依据你实际读到的代码回答，不要猜测不存在的文件；
4. 信息足够后直接给出结论，不要再调用工具。"""


def run_agent(task: str, registry: ToolRegistry, budget: Budget | None = None) -> AgentState:
    budget = budget or Budget()
    state = AgentState(messages=[
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": task},
    ])

    while True:
        reason = budget.exceeded()
        if reason:
            state.status = Status.FAILED
            state.stop_reason = reason
            state.answer = f"任务已停止（原因：{reason}）。"
            return state

        budget.steps_used += 1
        state.step = budget.steps_used
        msg, usage = chat(state.messages, registry.schemas())
        budget.tokens_used += usage["prompt_tokens"] + usage["completion_tokens"]

        thought = (msg.content or "").strip()
        assistant_msg: dict = {"role": "assistant", "content": msg.content or ""}
        if msg.tool_calls:
            assistant_msg["tool_calls"] = [c.model_dump() for c in msg.tool_calls]
        state.messages.append(assistant_msg)

        if not msg.tool_calls:
            state.status = Status.DONE
            state.stop_reason = "final_answer"
            state.answer = thought
            state.trace.append({"step": state.step, "type": "final", "content": thought})
            return state

        if thought:
            print(f"[step {state.step}] 思考: {thought}")
        for call in msg.tool_calls:
            name, args_text = call.function.name, call.function.arguments or "{}"
            result = registry.run(name, args_text)
            preview = result[:300].replace("\n", " | ")
            print(f"[step {state.step}] 工具: {name}({args_text})")
            print(f"[step {state.step}] 观察: {preview}")
            state.trace.append({"step": state.step, "type": "tool", "name": name,
                                "args": args_text, "result": result[:2000]})
            state.messages.append({"role": "tool", "tool_call_id": call.id, "content": result[:6000]})
```

```python
# main.py —— MiniCode 入口（v0：只读版）
import argparse
import os
from pathlib import Path

from agent.runtime import Budget, run_agent
from agent.tools import build_readonly_registry


def main() -> None:
    parser = argparse.ArgumentParser(description="MiniCode：命令行 AI 编程助手")
    parser.add_argument("task", help="交给 Agent 的任务")
    parser.add_argument("--workspace", default=os.getenv("MINICODE_WORKSPACE", "./workspace"))
    parser.add_argument("--max-steps", type=int, default=8)
    args = parser.parse_args()

    workspace = Path(args.workspace).resolve()
    if not workspace.is_dir():
        raise SystemExit(f"工作区不存在: {workspace}")

    registry = build_readonly_registry(workspace)
    state = run_agent(args.task, registry, budget=Budget(max_steps=args.max_steps))
    print("\n===== 回答 =====")
    print(state.answer)
    calls = sum(1 for item in state.trace if item["type"] == "tool")
    print(f"\n状态: {state.status.value} | 步数: {state.step} | 工具调用: {calls}")


if __name__ == "__main__":
    main()
```

运行看看吧：

```bash
python main.py "看看 todo_cli 这个项目是做什么的，并找出 final_price 的实现位置和测试期望"
```

输出大概是这样：

```text
[step 1] 思考: 先看一下工作区结构，了解 todo_cli 里有哪些文件。
[step 1] 工具: list_files({"path": "todo_cli"})
[step 1] 观察: todo_cli/README.md  (86B) | todo_cli/pricing.py  (243B) | todo_cli/test_pricing.py  (312B)
[step 2] 思考: 直接读取定价模块和测试文件，定位 final_price。
[step 2] 工具: read_file({"path": "todo_cli/pricing.py"})
[step 2] 观察: 文件 todo_cli/pricing.py（共 8 行，显示 1-8 行） |    1: """订单金额计算小模块。""" ...
[step 3] 思考: 再看测试文件确认期望行为。
[step 3] 工具: read_file({"path": "todo_cli/test_pricing.py"})
[step 3] 观察: 文件 todo_cli/test_pricing.py（共 15 行，显示 1-15 行） | ...
[step 4] 思考: 信息足够，整理结论。
===== 回答 =====
todo_cli 是一个订单金额计算小项目，核心函数是 pricing.py 里的 final_price(amount, discount)……
=====
状态: DONE | 步数: 4 | 工具调用: 3
```

你可以再测试一下边界：把任务改成“读取 `../secret.txt`”，模型如果真去调 `read_file("../secret.txt")`，你会看到 `ERROR: ValueError: 路径越出工作区`。这就是沙箱在起作用——**不是靠提示词劝模型别乱来，而是代码根本不放行。**

## 看懂输出：三种典型异常，提前认脸

别光看“回答对不对”，跑完只读版之后，重点盯一下中间过程，有三种现象最值得注意：

**第一种，模型没调用任何工具，直接开口回答。** 比如任务让它找 `final_price`，它张口就是“在 pricing.py 第 7 行”。十有八九是编的——它根本没读过这个文件。这说明系统提示里“只依据实际读到的代码回答”约束不够硬，或者工具描述太模糊，模型觉得没必要查。后面 4.8 的吹牛校验就是专门拦这种的。

**第二种，模型一口气把目录里所有文件全读一遍。** 十个文件读八个，上下文直接膨胀，Token 哗哗地走，而且读到后面它可能已经忘了开头看的是什么。这时候要去检查提示词和工具描述：是不是没告诉它“先 list、再 search、最后读片段”，是不是 `read_file` 没限制一次的行数。

**第三种，模型一直在列目录或搜关键字，迟迟不读文件。** 表现是步数用完、状态 `FAILED`，最终答案却说“未能完成”。这一般是工具返回的信息太粗（比如目录很深却只看到一层），或者提示词里的“信息足够后直接给结论”没写清楚。看 trace 里每次调用的参数和结果长度，很容易判断是卡在“看不清”还是“不敢停”。

这三种现象，本质上分属提示词、上下文组织、终止条件三块，正好就是下一节要动手改的地方。

## 常见坑

**坑一：工具 schema 写得太省。** `list_files` 只说“列文件”，模型可能每次都把整棵目录树读出来，几百个文件直接把上下文塞满。描述里写清忽略目录、深度、截断上限，模型调用时才会收敛。

**坑二：`read_file` 不返回行号。** 行号是后面 `apply_patch` 和定位 bug 的基础，也是模型汇报“第几行有问题”的依据。不返回行号，模型只能说“某一行”。

**坑三：用 `path.resolve()` 之前不检查符号链接。** 咱们的 `safe_path` 是先 `resolve()` 再做前缀判断，意味着工作区里如果有指向外部的软链接，也会被拦下来。反过来，如果先判断字符串再做 resolve，就可能被 `a/../..` 这种路径绕过。

**坑四：把 `search_text` 写成全磁盘搜索。** 一定从 `workspace` 出发，并且限制命中条数和文件大小，否则一次搜索就能卡死。

**坑五：现在就让模型随便 `run_command`。** 4.6 的只读版故意不提供命令执行。等 4.7 有了白名单和 4.8 有了确认机制，再放它出来。

## 本节小结

1. AI 编程 Agent 是检验 Agent 全部原理的最佳载体：多步循环、计划、工具副作用、校验、恢复，一个都不少。
2. MiniCode 的边界要先于功能定好：路径沙箱限制在工作区、默认只读、写操作分级确认、命令白名单与超时、全过程 trace 可回溯。
3. 工具先设计再实现，六个工具各司其职：`list_files` / `read_file` / `search_text` 只读，`write_file` / `apply_patch` 负责写，`run_command` 负责验证但风险最高。
4. `safe_path` 是安全地基：拒绝绝对路径和 `~`，解析后的路径必须落在 workspace 内；工具报错统一返回 `ERROR:` 文本，而不是抛异常中断循环。
5. 本节完成了只读版 MiniCode：能看懂一个仓库、定位关键代码，下一步（4.7）才让它动手改代码。
