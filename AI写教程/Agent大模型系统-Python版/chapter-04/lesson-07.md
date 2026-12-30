# 4.7 AI 编程 Agent 实战（中）：ReAct、任务计划与执行控制
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

上一节的 MiniCode 只读版已经能“看懂”一个仓库了：列目录、搜关键字、读代码，最后给出结论。

但用户要的不是一个只会念代码的助手。真正的诉求是：“这个 bug 帮我修了，测试也帮我跑一下。”——从“看懂”到“动手改”，要补的东西不少，而且每一块都对应前面讲过的一个原理：

- **ReAct 循环**：4.7 继续沿用 `run_agent()` 的循环格式，只是把工具从 3 个扩到 8 个；
- **任务计划**：接入 `todo_write`，让模型先列 3~6 步计划，边做边勾；
- **上下文组织**：文件不是整本读，而是目录树 → 搜索 → 片段，历史工具结果要压缩；
- **执行控制**：步数、Token 预算、重复动作检测、流式打印。

这一节咱们把这些全部接进 MiniCode，让它真正修好那个 `final_price` 的 bug。

## 系统提示：把“工作纪律”写进 Prompt

很多人写编程 Agent，系统提示就一句“你是一个优秀的程序员”。这句话除了让模型自信，没有任何作用。

编程 Agent 的系统提示得写成**岗位说明书 + 操作规范**。咱们新建 `agent/prompts.py`：

```python
# agent/prompts.py —— MiniCode 系统提示
SYSTEM_PROMPT = """你是 MiniCode，一个在本地工作区里工作的 AI 编程助手。

工作流程：
1. 接到任务后先调用 todo_write 列出 3~6 步计划；每完成一步立即更新 todo_write。
2. 先了解现状：用 list_files 看结构，用 search_text 定位，再用 read_file 读关键片段。
3. 修改任何文件之前，必须先读取过对应内容；禁止凭记忆编写补丁。
4. 修改优先使用 apply_patch：old 必须逐字复制文件中的连续多行，new 只写必要改动，保持原有缩进与风格。
5. 修改后必须用 run_command 运行测试或语法检查；失败要分析输出并继续修复。
6. 任务完成或确认无法完成时，用简短中文汇报：做了什么、改了哪些文件、验证结果如何。

约束：
- 所有路径都是相对工作区的路径，不能访问工作区以外的内容；
- 不要编造文件、行号、测试输出，一切以工具返回为准；
- 不要执行白名单之外的命令，不要用写文件的方式绕过 apply_patch 做整文件重写；
- 总步数有限，同一工具同一参数不要重复调用。"""
```

为什么要这么啰嗦？因为提示词就是 Agent 的“行为准则”。你在里面写“必须查证”，模型就多一次工具调用；写“先读后改”，它就不容易闭着眼睛乱改。尤其第 3 条和第 4 条，直接对应咱们后面要讲的代码修改策略。

## 工具 Schema：新增四个

4.6 的三个只读工具不动，咱们往注册表里追加四个：

| 工具 | 参数 | 何时用 | 关键约束 |
| --- | --- | --- | --- |
| `todo_write` | `items: [{id, title, status}]` | 任务开始列计划、每完成一步更新 | 全量覆盖，`status` 只能是 pending / in_progress / done |
| `apply_patch` | `path`, `old`, `new` | 修改已有代码 | `old` 必须逐字匹配且只出现 1 次 |
| `write_file` | `path`, `content` | 仅新建文件或整文件重写 | 覆盖已有文件要谨慎，4.8 接入确认 |
| `run_command` | `command` | 跑测试、语法检查 | 只允许白名单命令，带 60s 超时 |

`apply_patch` 的“唯一匹配”是整个改动策略的核心。如果 `old` 在文件里出现 0 次，说明模型记错了内容；出现多次，说明定位不够精确。这两种情况都不能硬改，必须返回错误，让模型读更多上下文再来。

`todo_write` 为什么要求全量覆盖？因为增量更新（`add`、`complete`）会让状态和模型脑内的清单慢慢对不上，而全量覆盖每次都是一份完整的、可校验的清单，模型不容易“忘了自己还有一步没做”。

`run_command` 的白名单咱们用正则写死：

```text
允许：python -m pytest ... / pytest ... / python -m py_compile xxx.py / python test_xxx.py
拒绝：任何包含 ; | & > < ` $ 换行 的命令
```

先用白名单拦住绝大多数危险操作，4.8 再加人工确认做第二道闸门。

## 上下文怎么组织：目录树 → 搜索 → 片段

一个中等项目几十个文件、几千行代码，不可能全读。MiniCode 的上下文策略是漏斗形的：

```text
第一层 list_files（depth=2）      → 几百字符，看全局结构
        ▼ 模型判断哪个目录相关
第二层 search_text("关键字")       → 只返回 路径:行号: 内容，最多 50 条
        ▼ 锁定文件与行号
第三层 read_file(path, start, end) → 只读关键片段，最多 200 行 / 8000 字符
        ▼ 修改与验证
```

举个具体数字：一个 20 个文件、每文件 150 行的项目，全读是 3000 行、大约 12 万字符，光输入就能吃掉几万 Token；而“列目录 + 搜函数名 + 读 2 个文件”通常只用到 3000 字符左右。**搜索优先，读取次之**，是编程 Agent 省 Token 的第一准则。

但就算这样，多轮之后上下文还是会涨。所以 Runtime 在每次调模型前要做一次**历史观察压缩**：保留最近 6 条工具结果原文，更早的只留前 300 个字符加一句“已压缩”。这就是 `trim_context` 函数：

```python
def trim_context(messages: list[dict], keep_recent_tools: int = 6) -> list[dict]:
    """把较早的工具结果压缩成摘要，最近 keep_recent_tools 条保留原文"""
    tool_indices = [i for i, m in enumerate(messages) if m["role"] == "tool"]
    to_compress = set(tool_indices[:-keep_recent_tools]) if len(tool_indices) > keep_recent_tools else set()
    trimmed = []
    for i, m in enumerate(messages):
        if i in to_compress:
            m = {"role": "tool", "tool_call_id": m["tool_call_id"],
                 "content": m["content"][:300] + "\n... [历史观察已压缩]"}
        trimmed.append(m)
    return trimmed
```

注意，压缩只针对 `tool` 消息，`system` 和所有 `assistant` 的思考、工具调用参数都保留——模型需要知道自己曾经调过什么，避免重复调用。

## 代码修改策略：先读后改、小步 diff、保留原格式

这是编程 Agent 和“普通问答 Agent”最大的区别。代码是有格式的、有上下文的，改错一个缩进就可能让整个文件跑不起来。咱们的策略总结成四句话：

**第一，先读后改。** 系统提示写死：修改前必须读过对应片段。`apply_patch` 的 `old` 只能来自模型读到的内容，这比任何“请不要乱改”的提示都管用。

**第二，小步 diff。** 一次只改一处，能用 `apply_patch` 改两行就绝不 `write_file` 整个重写。小补丁的好处：模型写错的概率低；失败了容易定位；审查 diff 一眼就能看懂；不会把文件里无关的代码格式搞乱。

**第三，保留原格式。** `old` 从 `read_file` 的输出里逐字复制，要注意去掉行号前缀；`new` 保持相同的缩进、引号风格、换行习惯。`read_file` 返回的是 `   7: return round(...)` 这种带行号的格式，模型如果直接把行号也复制进去，补丁就会失败——所以提示里强调“逐字复制文件中的连续多行”，代码里返回错误时也会带上 `old` 出现 0 次/多次的提示，让它自己纠正。

**第四，改完必须验证。** 改完不跑测试，等于没改。`run_command` 的输出（退出码 + stdout + stderr）会作为观察结果回到上下文，模型看到 `2 passed` 才算真正完成；看到 `FAILED` 就继续修。

## 流式打印与执行控制

最后一块是“体感”和安全阀。

**流式打印**：调用模型时加 `stream=True`，模型吐一个字咱们打一个字，用户不用盯着黑屏干等。工具调用的参数是分片返回的，需要按 `index` 把 `name` 和 `arguments` 拼完整，等流结束后再统一执行。

**预算与终止**：MiniCode 的 `Budget` 保留步数（默认 12）和 Token（默认 8 万）两个硬上限；加上一条**重复动作检测**：同一工具 + 同一参数出现第 3 次，立刻以 `loop_detected` 停止。4.8 还会给它加上费用、超时、取消和更细的恢复逻辑。

## 核心代码

先更新 `agent/llm.py`，把返回值统一成咱们自己的 `LLMResponse`，这样流式和非流式、工具调用分片拼装都收口在一处：

```python
# agent/llm.py —— v1：统一返回 LLMResponse，支持流式打印与工具调用分片拼装
import json
import os
from dataclasses import dataclass, field

from openai import OpenAI

client = OpenAI(api_key=os.environ.get("DEEPSEEK_API_KEY", "sk-placeholder"),
                base_url="https://api.deepseek.com")
MODEL = os.getenv("DEEPSEEK_MODEL", "deepseek-chat")


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: str

    def model_dump(self) -> dict:
        return {"id": self.id, "type": "function",
                "function": {"name": self.name, "arguments": self.arguments}}


@dataclass
class LLMResponse:
    content: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    usage: dict = field(default_factory=lambda: {"prompt_tokens": 0, "completion_tokens": 0})


def _estimate_usage(messages: list[dict], content: str) -> dict:
    """接口没返回 usage 时的兜底估算：粗略按 2 字符 ≈ 1 Token"""
    prompt_chars = len(json.dumps(messages, ensure_ascii=False))
    return {"prompt_tokens": prompt_chars // 2,
            "completion_tokens": max(1, len(content) // 2), "estimated": True}


def chat_stream(messages: list[dict], tools: list[dict] | None = None) -> LLMResponse:
    kwargs: dict = {"model": MODEL, "messages": messages, "temperature": 0,
                    "stream": True, "stream_options": {"include_usage": True}}
    if tools:
        kwargs["tools"] = tools

    content_parts: list[str] = []
    calls: dict[int, dict] = {}
    usage: dict | None = None

    for chunk in client.chat.completions.create(**kwargs):
        if getattr(chunk, "usage", None):                      # 最后一块会带 usage
            usage = {"prompt_tokens": chunk.usage.prompt_tokens or 0,
                     "completion_tokens": chunk.usage.completion_tokens or 0}
        if not chunk.choices:
            continue
        delta = chunk.choices[0].delta
        if delta and delta.content:                            # 文本增量实时打印
            content_parts.append(delta.content)
            print(delta.content, end="", flush=True)
        for tc in (delta.tool_calls or []) if delta else []:   # 工具调用分片按 index 拼装
            slot = calls.setdefault(tc.index, {"id": "", "name": "", "arguments": ""})
            if tc.id:
                slot["id"] = tc.id
            if tc.function and tc.function.name:
                slot["name"] += tc.function.name
            if tc.function and tc.function.arguments:
                slot["arguments"] += tc.function.arguments

    content = "".join(content_parts)
    tool_calls = [ToolCall(id=s["id"] or f"call_{i}", name=s["name"], arguments=s["arguments"] or "{}")
                  for i, s in sorted(calls.items())]
    return LLMResponse(content=content, tool_calls=tool_calls,
                       usage=usage or _estimate_usage(messages, content))
```

接着在 `agent/tools.py` 末尾追加四个工具（只读那三个和前文的 `ToolRegistry`、`safe_path` 保持不变）：

```python
# agent/tools.py（4.7 追加部分）
import re
import subprocess

ALLOWED_COMMAND_PATTERNS = [
    r"^python\s+-m\s+pytest\b",
    r"^pytest\b",
    r"^python\s+-m\s+py_compile\s+\S+$",
    r"^python\s+test_[\w\-]+\.py$",
]
MAX_PATCH_BYTES = 200_000
MAX_CMD_OUTPUT = 4000
COMMAND_TIMEOUT = 60


def build_full_registry(workspace: Path, approve=None) -> ToolRegistry:
    """只读工具 + 计划工具 + 写工具 + 受控命令执行"""
    workspace = workspace.resolve()
    registry = build_readonly_registry(workspace)
    approve = approve or (lambda kind, detail: True)   # 4.7 默认放行；4.8 换成人工确认回调
    todos_box: dict[str, list] = {"items": []}

    def todo_write(args: dict) -> str:
        items = args.get("items", [])
        if not isinstance(items, list) or not items:
            return "ERROR: items 必须是非空列表"
        for item in items:
            if item.get("status") not in ("pending", "in_progress", "done"):
                return f"ERROR: 非法状态 {item.get('status')}"
        todos_box["items"] = items
        marks = {"done": "x", "in_progress": ">", "pending": " "}
        lines = [f"[{marks[i['status']]}] {i['id']}. {i['title']}" for i in items]
        return "当前计划已更新:\n" + "\n".join(lines)

    def apply_patch(args: dict) -> str:
        path = safe_path(workspace, args.get("path", ""))
        if not path.is_file():
            return f"ERROR: 文件不存在: {args.get('path')}"
        old, new = args.get("old", ""), args.get("new", "")
        if not old:
            return "ERROR: old 不能为空"
        if path.stat().st_size > MAX_PATCH_BYTES:
            return "ERROR: 文件过大，不适合用 apply_patch，请改用更精确的小文件修改"
        text = path.read_text(encoding="utf-8")
        count = text.count(old)
        if count != 1:
            return (f"ERROR: old 片段在 {args['path']} 中出现 {count} 次，必须恰好出现 1 次。"
                    "请用 read_file 读取更多上下文后，逐字复制连续多行（不要带行号）。")
        if not approve("apply_patch", f"{args['path']}\n--- old\n{old}\n+++ new\n{new}"):
            return "已拒绝: 用户未确认本次修改"
        line_no = text[:text.index(old)].count("\n") + 1
        path.write_text(text.replace(old, new, 1), encoding="utf-8")
        return f"补丁已应用: {args['path']} 第 {line_no} 行更新（{len(old)} 字符 -> {len(new)} 字符）"

    def write_file(args: dict) -> str:
        path = safe_path(workspace, args.get("path", ""))
        content = args.get("content", "")
        action = "覆盖已有文件" if path.exists() else "新建文件"
        if not approve("write_file", f"{args['path']}（{action}，约 {len(content)} 字符）"):
            return "已拒绝: 用户未确认本次写入"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        return f"文件已写入: {args['path']}（{len(content)} 字符）"

    def run_command(args: dict) -> str:
        command = str(args.get("command", "")).strip()
        if any(ch in command for ch in ";|&><`$\n"):
            return "ERROR: 命令包含不被允许的 shell 符号"
        if not any(re.match(p, command) for p in ALLOWED_COMMAND_PATTERNS):
            return f"ERROR: 命令不在白名单内: {command}"
        if not approve("run_command", command):
            return "已拒绝: 用户未确认执行命令"
        try:
            proc = subprocess.run(command, shell=True, cwd=workspace,
                                  capture_output=True, text=True, timeout=COMMAND_TIMEOUT)
        except subprocess.TimeoutExpired:
            return f"ERROR: 命令执行超时（>{COMMAND_TIMEOUT}s）: {command}"
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if len(output) > MAX_CMD_OUTPUT:
            output = output[:MAX_CMD_OUTPUT] + "\n... [输出已截断]"
        return f"退出码: {proc.returncode}\n{output or '(无输出)'}"

    registry.register(Tool(
        "todo_write", "创建或更新任务计划清单。开始任务时先列出 3~6 步，每完成一步立即全量更新状态。",
        {"type": "object", "properties": {"items": {"type": "array", "items": {
            "type": "object", "properties": {
                "id": {"type": "integer"}, "title": {"type": "string"},
                "status": {"type": "string", "enum": ["pending", "in_progress", "done"]}},
            "required": ["id", "title", "status"]}}}, "required": ["items"]},
        todo_write, risk="plan"))
    registry.register(Tool(
        "apply_patch", "对已有文件做精确文本替换：old 必须与文件中某段内容完全一致且只出现一次，new 为替换后的内容。",
        {"type": "object", "properties": {
            "path": {"type": "string"}, "old": {"type": "string"}, "new": {"type": "string"}},
         "required": ["path", "old", "new"]},
        apply_patch, risk="write"))
    registry.register(Tool(
        "write_file", "写入整个文件，仅用于新建文件或确需整体重写的场景；修改已有文件请优先用 apply_patch。",
        {"type": "object", "properties": {
            "path": {"type": "string"}, "content": {"type": "string"}},
         "required": ["path", "content"]},
        write_file, risk="write"))
    registry.register(Tool(
        "run_command", "在工作区执行白名单内的命令，用于运行测试（python -m pytest ...）或语法检查。",
        {"type": "object", "properties": {"command": {"type": "string"}}, "required": ["command"]},
        run_command, risk="exec"))
    return registry
```

然后是改造后的 `agent/runtime.py`：

```python
# agent/runtime.py —— v1：ReAct + todo + 上下文压缩 + 预算 + 重复检测
from collections import Counter
from dataclasses import dataclass, field
from enum import Enum

from .llm import chat_stream
from .prompts import SYSTEM_PROMPT
from .tools import ToolRegistry


class Status(str, Enum):
    RUNNING = "RUNNING"
    DONE = "DONE"
    FAILED = "FAILED"


@dataclass
class Budget:
    max_steps: int = 12
    max_tokens: int = 80_000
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


def trim_context(messages: list[dict], keep_recent_tools: int = 6) -> list[dict]:
    tool_indices = [i for i, m in enumerate(messages) if m["role"] == "tool"]
    to_compress = set(tool_indices[:-keep_recent_tools]) if len(tool_indices) > keep_recent_tools else set()
    trimmed = []
    for i, m in enumerate(messages):
        if i in to_compress:
            m = {"role": "tool", "tool_call_id": m["tool_call_id"],
                 "content": m["content"][:300] + "\n... [历史观察已压缩]"}
        trimmed.append(m)
    return trimmed


def run_agent(task: str, registry: ToolRegistry, budget: Budget | None = None) -> AgentState:
    budget = budget or Budget()
    state = AgentState(messages=[
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": task},
    ])
    seen: Counter[str] = Counter()

    while True:
        reason = budget.exceeded()
        if reason:
            state.status = Status.FAILED
            state.stop_reason = reason
            state.answer = f"任务已停止（原因：{reason}）。"
            return state

        budget.steps_used += 1
        state.step = budget.steps_used
        state.messages = trim_context(state.messages)

        print(f"\n[step {state.step}] ---- 模型思考 ----")
        resp = chat_stream(state.messages, registry.schemas())
        budget.tokens_used += resp.usage["prompt_tokens"] + resp.usage["completion_tokens"]

        thought = resp.content.strip()
        assistant_msg: dict = {"role": "assistant", "content": resp.content}
        if resp.tool_calls:
            assistant_msg["tool_calls"] = [c.model_dump() for c in resp.tool_calls]
        state.messages.append(assistant_msg)

        if not resp.tool_calls:
            state.status = Status.DONE
            state.stop_reason = "final_answer"
            state.answer = thought
            state.trace.append({"step": state.step, "type": "final", "content": thought})
            return state

        for call in resp.tool_calls:
            sig = f"{call.name}:{call.arguments}"
            seen[sig] += 1
            if seen[sig] >= 3:
                state.status = Status.FAILED
                state.stop_reason = "loop_detected"
                state.answer = f"检测到重复调用 {call.name} 且参数相同，已停止执行。"
                return state

            print(f"\n[step {state.step}] 工具调用: {call.name}({call.arguments})")
            result = registry.run(call.name, call.arguments)
            preview = result[:400].replace("\n", " | ")
            print(f"[step {state.step}] 工具结果: {preview}")
            state.trace.append({"step": state.step, "type": "tool", "name": call.name,
                                "args": call.arguments[:500], "result": result[:2000]})
            state.messages.append({"role": "tool", "tool_call_id": call.id, "content": result[:6000]})
```

`main.py` 只需要改两行：把 `build_readonly_registry` 换成 `build_full_registry`，预算改用 `Budget(max_steps=args.max_steps, max_tokens=args.max_tokens)`。为了完整起见，改完的入口长这样：

```python
# main.py —— MiniCode 入口（v1：可读写）
import argparse
import os
from pathlib import Path

from agent.runtime import Budget, run_agent
from agent.tools import build_full_registry


def main() -> None:
    parser = argparse.ArgumentParser(description="MiniCode：命令行 AI 编程助手")
    parser.add_argument("task", help="交给 Agent 的任务")
    parser.add_argument("--workspace", default=os.getenv("MINICODE_WORKSPACE", "./workspace"))
    parser.add_argument("--max-steps", type=int, default=12)
    parser.add_argument("--max-tokens", type=int, default=80_000)
    args = parser.parse_args()

    workspace = Path(args.workspace).resolve()
    if not workspace.is_dir():
        raise SystemExit(f"工作区不存在: {workspace}")

    registry = build_full_registry(workspace)          # 4.7 默认自动放行；4.8 改为交互确认
    budget = Budget(max_steps=args.max_steps, max_tokens=args.max_tokens)
    state = run_agent(args.task, registry, budget=budget)

    print("\n===== 回答 =====")
    print(state.answer)
    print(f"\n状态: {state.status.value} | 停止原因: {state.stop_reason} | "
          f"步数: {state.step} | Token: {budget.tokens_used}")


if __name__ == "__main__":
    main()
```

## 完整跑一次：修复 final_price 的 bug

```bash
python main.py "pricing.py 里 final_price 算错了，先看代码和测试，修复它并跑通测试"
```

一次正常的运行 trace 长这样（模型措辞会有差异，流程基本一致）：

```text
[step 1] ---- 模型思考 ----
先看看项目结构和计划。
[step 1] 工具调用: todo_write({"items": [
  {"id": 1, "title": "阅读 pricing.py 与 test_pricing.py，定位折扣计算问题", "status": "in_progress"},
  {"id": 2, "title": "用 apply_patch 修复 final_price 的计算逻辑", "status": "pending"},
  {"id": 3, "title": "运行 pytest 验证测试通过", "status": "pending"}]})
[step 1] 工具结果: 当前计划已更新: | [>] 1. 阅读 pricing.py 与 test_pricing.py，定位折扣计算问题 | [ ] 2. ...

[step 2] ---- 模型思考 ----
先读两个文件确认问题。
[step 2] 工具调用: read_file({"path": "todo_cli/pricing.py"})
[step 2] 工具结果: 文件 todo_cli/pricing.py（共 8 行，显示 1-8 行） |    1: """订单金额计算小模块。""" ...
[step 2] 工具调用: read_file({"path": "todo_cli/test_pricing.py"})
[step 2] 工具结果: 文件 todo_cli/test_pricing.py（共 15 行...） | 5: assert final_price(100, 0.1) == 90.0 ...

[step 3] ---- 模型思考 ----
discount 是折扣率，应该是 amount * (1 - discount)。更新计划并打补丁。
[step 3] 工具调用: todo_write({"items": [
  {"id": 1, "title": "...", "status": "done"},
  {"id": 2, "title": "用 apply_patch 修复 final_price 的计算逻辑", "status": "in_progress"},
  {"id": 3, "title": "运行 pytest 验证测试通过", "status": "pending"}]})
[step 3] 工具调用: apply_patch({"path": "todo_cli/pricing.py",
  "old": "    return round(amount - discount, 2)",
  "new": "    return round(amount * (1 - discount), 2)"})
[step 3] 工具结果: 补丁已应用: todo_cli/pricing.py 第 7 行更新（37 字符 -> 49 字符）

[step 4] ---- 模型思考 ----
[step 4] 工具调用: run_command({"command": "python -m pytest -q todo_cli/test_pricing.py"})
[step 4] 工具结果: 退出码: 0 | .. [100%] | 2 passed in 0.18s

[step 5] ---- 模型思考 ----
已修复 todo_cli/pricing.py 中的 final_price：折扣率应按比例扣减，改为 amount * (1 - discount)。
已运行 pytest，2 项测试全部通过。
[step 5] 工具调用: todo_write({"items": [
  {"id": 1, "title": "...", "status": "done"},
  {"id": 2, "title": "...", "status": "done"},
  {"id": 3, "title": "运行 pytest 验证测试通过", "status": "done"}]})

===== 回答 =====
已修复 todo_cli/pricing.py 中的 final_price：...
状态: DONE | 停止原因: final_answer | 步数: 6 | Token: 5230
```

你可以故意把任务改难一点，比如“把 final_price 的折扣校验改成接受 0~100 的百分数”，看模型会不会先读测试、改函数、同步改测试，再看它有没有把 todo 每一步都勾掉。

## 常见坑

**坑一：流式拿不到 usage 就按 0 算。** 那样 Token 预算形同虚设。代码里的 `_estimate_usage` 是兜底，宁可估高不要记 0。

**坑二：工具调用分片没按 `index` 合并。** 模型一次并行调两个工具时，两个调用的参数片段会交错到达，直接 append 会把参数拼串。必须用 `index` 做槽位。

**坑三：`read_file` 的行号被模型复制进了 `old`。** 表现是补丁反复报“old 出现 0 次”。别在代码里帮它偷偷去行号，让错误信息里带清楚提示，模型第二次通常能改对——这也是“观察结果驱动修正”的一部分。

**坑四：`trim_context` 把 `assistant` 的 tool_calls 也删了。** 只压缩 `tool` 消息内容，保留所有 assistant 消息，否则会出现 `tool_call_id` 找不到对应调用，接口直接报 400。

**坑五：允许模型直接 `write_file` 覆盖已有文件。** 整文件重写一次，原本没问题的代码可能被它“顺手重构”掉。提示里写清优先 `apply_patch`，`write_file` 只用来新建文件。

**坑六：以为白名单够安全了。** 4.7 的 `approve` 默认全部放行，只是方便你先跑通。真到用的时候，写文件和跑命令必须经过人，这就是下一节要补的。

## 本节小结

1. 从只读到能改，核心是四件事：系统提示写清工作纪律、工具补齐计划与写操作、上下文漏斗式组织、执行控制兜底。
2. 系统提示是行为准则：先 todo_write 列计划、先读后改、apply_patch 小步 diff、改完必须跑测试、不编造输出。
3. 上下文按“目录树 → 搜索 → 文件片段”逐层收敛，并用 `trim_context` 压缩较早的工具结果，只保留所有 assistant 消息。
4. `apply_patch` 的“唯一匹配”是安全网，old 出现 0 次或多次都必须报错重来；改完用 `run_command` 跑白名单内的测试完成闭环。
5. 流式打印注意按 index 拼装工具调用分片；预算、重复检测这些刹车要在循环里，而不是写在文档里。
