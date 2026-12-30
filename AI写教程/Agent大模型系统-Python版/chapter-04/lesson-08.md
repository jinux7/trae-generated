# 4.8 AI 编程 Agent 实战（下）：失败恢复、人工确认与执行轨迹
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

上一节的 MiniCode 已经能改代码了。但“能跑通一次”和“敢天天用”之间，还隔着好几个事故。

我见过的典型翻车长这样：

- 模型凭记忆写补丁，`old` 跟文件里对不上，报错之后它又写一版，还是对不上，来回五次把步数耗光；
- 改完代码直接宣布“修复完成”，压根没跑测试，或者测试明明红了它说“测试通过”；
- `run_command` 跑了条 `python -m pytest`，项目太大卡住不返回，整个进程挂死；
- 模型突然来了兴致，要执行 `rm -rf .` 或者 `git push --force`；
- 好不容易跑完一次，你想复盘“它到底改了哪几行、花了多少 Token”，结果满屏刷过去的输出里啥也没留下。

这一节咱们给 MiniCode 补上最后四块：**失败恢复、人工确认与 diff 预览、沙箱加固、trace 落盘**，最后教你怎么花几块钱做一次小评估，别上线以后凭感觉吹“成功率 90%”。

## 失败恢复：给每种翻车配一套动作

编程 Agent 的失败大多数是可预期的，咱们列个表，逐条配药：

| 失败类型 | 怎么识别 | 恢复动作 | 上限/注意 |
| --- | --- | --- | --- |
| 补丁 `old` 匹配失败 | `count == 0` 或 `count > 1` | 返回具体次数 + 要求 `read_file` 重新拿上下文；禁止瞎猜 | 同一 `old` 失败 3 次触发循环检测终止 |
| 测试跑红 | `run_command` 退出码非 0 | 把 pytest 的失败摘要返回模型，让它读失败用例、改代码再测 | 受总步数约束，别让它无限修 |
| 命令超时 | `subprocess.TimeoutExpired` | 终止子进程，返回“超时 + 缩小范围”的提示 | 同一命令重试没意义，靠循环检测拦 |
| 用户拒绝写操作 | `approve` 返回 `False` | 返回“已拒绝”，让模型另想办法或停下汇报 | 不能反复弹窗轰炸用户 |
| 模型声称成功 | 最终回答含“测试通过/已修复”，但 trace 无对应成功记录 | 拦下回答，要求补充证据；再犯则判失败 | 这是 4.5 校验器在编程场景的落地 |

重点说说后两种，因为它们最容易被漏掉。

**补丁失败时，错误信息要“可执行”。** 别只回一句“补丁失败”。要告诉它：`old` 在文件里出现了 0 次还是 3 次；请用 `read_file` 读取对应片段，逐字复制连续多行（不要带行号）。模型拿到这种反馈，下一轮基本能改对。反过来，如果你只说“失败”，它很可能原样再提交一次，然后把步数耗光。

**最终回答要做“吹牛校验”。** 咱们写一个 `check_final_claim(answer, trace)`：回答里出现“测试通过 / pytest passed / 全部通过”这类字样，就去 trace 里找一条成功执行的 `run_command`（退出码 0）；回答里出现“已修复”，就找一条成功的 `apply_patch` 或 `write_file`。找不到，就往上下文追加一条系统提示：“系统校验发现你的回答缺少依据：……请继续调用工具获取证据，或者修正回答。”给一次改正机会，还不改就直接判 `FAILED`，原因 `claim_mismatch`。

**用户拒绝后的处理。** 用户点了 `n`，工具返回“已拒绝: 用户未确认本次修改”。模型应该把这当成一种正常的观察结果：要么换一种更小的改动重新请求，要么直接停下来问用户。如果它马上原样重试，循环检测会在第 3 次拦下。在系统提示里也可以补一句：“用户拒绝操作时，不要重复提交相同请求，请说明情况并等待指示。”

## 人工确认与 diff 预览：让人说“行”再动手

读写分开，是编程 Agent 的基本礼仪。读目录、读文件、搜索、写计划，全部自动执行；动手改文件、跑命令，必须经过人。

确认流程长这样：

```text
模型调用 apply_patch / write_file / run_command
                │
                ▼
      生成可读的预览（diff / 命令 + cwd）
                │
                ▼
   ┌───────────────────────────┐
   │      终端等待输入          │
   │   允许执行吗？[y/N]        │
   └─────┬───────────────┬─────┘
        y│              n│
         ▼               ▼
   真正执行工具      返回“已拒绝”给模型
   结果写回上下文    模型调整方案或结束
```

**diff 预览**用 Python 标准库 `difflib.unified_diff` 就能做，不需要引入任何第三方库。效果类似 git diff：

```text
========== 需要确认 [apply_patch] ==========
文件: todo_cli/pricing.py
--- a/todo_cli/pricing.py
+++ b/todo_cli/pricing.py
@@ -4,1 +4,1 @@
-    return round(amount - discount, 2)
+    return round(amount * (1 - discount), 2)
允许执行吗？[y/N]:
```

`write_file` 的预览要区分“新建”和“覆盖”：新建就展示前 20 行，标注 `+`；覆盖已有文件就必须打 diff，让人看到到底删了什么。这能有效防止模型“顺手把整个文件重写了”。

**`--yes` 开关**：批处理、自动化评估、Demo 演示时老手敲 `y` 很烦，可以加一个 `--yes`（或者 `--auto-approve`）参数跳过交互。但默认必须关着，并且帮助文案里写清楚它只适合可信环境。

## 工作区沙箱：把“不能干”写进代码

沙箱不是一句“请不要越界”，而是层层设防：

1. **路径沙箱**：`safe_path` 拒绝绝对路径、`~`，`resolve()` 之后必须落在 workspace 内；再补一条：路径中不能包含 `.git`，防止模型去改版本库内部文件；
2. **写操作确认**：`apply_patch` / `write_file` 走 `approve` 回调；
3. **命令白名单**：正则限定只能跑测试、语法检查、单文件测试脚本，且不允许 `; | & > < $` 等 shell 元字符；
4. **执行上下文隔离**：`cwd=workspace`，输出截断 4000 字符，超时 60 秒；
5. **单文件大小与行数上限**：防止读/写超大文件把内存和上下文打爆。

但咱们得诚实：**这些是“应用层护栏”，不是“操作系统级沙箱”**。`subprocess` 以当前用户权限执行，在白名单里的 `python -m pytest` 其实也能执行项目里的 `conftest.py`，带恶意代码照样跑。如果你的工作区来自不可信来源，正确做法是把 MiniCode 放到**容器或独立低权限用户**里跑，只挂载工作区目录，限制网络和资源。记住这个分层：应用层护栏防误操作，系统层隔离防恶意。Production 里两层都要有。

## Trace 落盘：出事能复盘，优化有依据

trace 别只打印在屏幕上，每次运行存一份 JSON 到 `traces/` 下：

| 字段 | 内容 | 用途 |
| --- | --- | --- |
| `task` | 用户任务原文 | 复盘、评估集复用 |
| `status` / `stop_reason` | 结束状态与原因 | 统计失败类型分布 |
| `steps` | 总步数 | 平均步数、步数上限调优 |
| `tokens` / `elapsed_s` | Token 消耗与耗时 | 成本核算、性能瓶颈 |
| `answer` | 最终回答 | 抽查质量 |
| `events` | 每步的思考、工具名、参数、结果摘要 | 定位是哪一步改歪了、哪一步绕远了 |

看 trace 的时候，我最常看三件事：**第几步开始偏离计划**、**有没有重复查询**、**最后一次验证输出到底是什么**。比如某次任务 `steps=11`，其中 4 步都在反复读同一个文件，那说明提示词里“读一次就够”的约束不够，或者 `read_file` 的返回没给到它想要的信息。

## 小评估：别凭感觉说“成功率 90%”

评估不需要一上来就搞几百条。先来一个 3 条任务的迷你评估集，覆盖三种典型能力：

| 任务 ID | 任务内容 | 通过判定 |
| --- | --- | --- |
| `fix-discount` | 修复 `final_price` 折扣计算，跑通测试 | `pricing.py` 包含 `amount * (1 - discount)` |
| `add-zero-test` | 让 discount=0 时返回原价，并补充一条测试 | `test_pricing.py` 新增 `final_price(100, 0)` 用例 |
| `add-bulk-discount` | 新增 `bulk_discount(total, count)`：count≥3 打九折，否则原价，并补测试跑通 | 函数存在且测试文件引用了它 |

每次评估把 `workspace` 复制到临时目录，跑完不污染原目录。指标就四个：

- **通过率**：`通过任务数 / 总任务数`；
- **平均步数**：调提示词、改工具返回后，看它升了还是降了；
- **失败恢复率**：出现过工具失败但最终成功的任务数 / 出现失败的任务数，衡量你的重试、换方案策略有没有用；
- **单任务平均 Token**：乘以官方单价就是成本，调模型、精简上下文都看它。

## 最终版关键代码

先补一个 `agent/patch.py`，专门生成 diff 预览：

```python
# agent/patch.py —— 补丁与写入的 diff 预览
import difflib
from pathlib import Path


def preview_patch(path: str, old: str, new: str) -> str:
    diff = difflib.unified_diff(
        old.splitlines(), new.splitlines(),
        fromfile=f"a/{path}", tofile=f"b/{path}", lineterm="", n=1,
    )
    return "\n".join(diff)


def preview_write(path: Path, rel: str, content: str, max_lines: int = 20) -> str:
    new_lines = content.splitlines()
    if path.exists():                       # 覆盖：打 diff，让人看到删改了什么
        old_lines = path.read_text(encoding="utf-8").splitlines()
        diff = list(difflib.unified_diff(
            old_lines, new_lines, fromfile=f"a/{rel}", tofile=f"b/{rel}", lineterm="", n=1))
        body = "\n".join(diff[:max_lines])
        return body + (f"\n... 共 {len(diff)} 行 diff，已截断" if len(diff) > max_lines else "")
    head = "\n".join(f"+ {line}" for line in new_lines[:max_lines])   # 新建：展示前 20 行
    return f"新建文件 {rel}（{len(new_lines)} 行）\n{head}" + ("\n..." if len(new_lines) > max_lines else "")
```

然后更新 `agent/tools.py` 的三处：`safe_path` 禁止 `.git`、写工具走 diff 预览 + `approve`、命令增加超时提示：

```python
# agent/tools.py（4.8 修改部分）
from .patch import preview_patch, preview_write


def safe_path(workspace: Path, rel_path: str) -> Path:
    if not rel_path:
        raise ValueError("路径不能为空")
    if os.path.isabs(rel_path) or rel_path.startswith("~"):
        raise ValueError(f"禁止使用绝对路径: {rel_path}")
    workspace = workspace.resolve()
    target = (workspace / rel_path).resolve()
    if target != workspace and workspace not in target.parents:
        raise ValueError(f"路径越出工作区: {rel_path}")
    if ".git" in target.parts:
        raise ValueError(f"禁止访问 .git 目录: {rel_path}")
    return target


def build_full_registry(workspace: Path, approve=None) -> ToolRegistry:
    workspace = workspace.resolve()
    registry = build_readonly_registry(workspace)
    approve = approve or (lambda kind, detail: True)
    todos_box: dict[str, list] = {"items": []}

    def apply_patch(args: dict) -> str:
        path = safe_path(workspace, args.get("path", ""))
        if not path.is_file():
            return f"ERROR: 文件不存在: {args.get('path')}"
        old, new = args.get("old", ""), args.get("new", "")
        if not old:
            return "ERROR: old 不能为空"
        text = path.read_text(encoding="utf-8")
        count = text.count(old)
        if count != 1:
            return (f"ERROR: old 片段在 {args['path']} 中出现 {count} 次，必须恰好出现 1 次。"
                    "请用 read_file 读取对应片段，逐字复制连续多行（不要带行号）后重试。")
        detail = f"文件: {args['path']}\n" + preview_patch(args["path"], old, new)
        if not approve("apply_patch", detail):
            return "已拒绝: 用户未确认本次修改。请不要原样重试，调整方案或结束任务。"
        line_no = text[:text.index(old)].count("\n") + 1
        path.write_text(text.replace(old, new, 1), encoding="utf-8")
        return f"补丁已应用: {args['path']} 第 {line_no} 行更新（{len(old)} 字符 -> {len(new)} 字符）"

    def write_file(args: dict) -> str:
        path = safe_path(workspace, args.get("path", ""))
        content = args.get("content", "")
        detail = preview_write(path, args["path"], content)
        if not approve("write_file", detail):
            return "已拒绝: 用户未确认本次写入。请不要原样重试，调整方案或结束任务。"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        return f"文件已写入: {args['path']}（{len(content)} 字符）"

    def run_command(args: dict) -> str:
        command = str(args.get("command", "")).strip()
        if any(ch in command for ch in ";|&><`$\n"):
            return "ERROR: 命令包含不被允许的 shell 符号"
        if not any(re.match(p, command) for p in ALLOWED_COMMAND_PATTERNS):
            return f"ERROR: 命令不在白名单内: {command}"
        if not approve("run_command", f"$ {command}\n(cwd={workspace})"):
            return "已拒绝: 用户未确认执行命令。"
        try:
            proc = subprocess.run(command, shell=True, cwd=workspace,
                                  capture_output=True, text=True, timeout=COMMAND_TIMEOUT)
        except subprocess.TimeoutExpired:
            return (f"ERROR: 命令超过 {COMMAND_TIMEOUT}s 被终止: {command}。"
                    "请缩小测试范围，或检查是否存在死循环 / 等待输入。")
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if len(output) > MAX_CMD_OUTPUT:
            output = output[:MAX_CMD_OUTPUT] + "\n... [输出已截断]"
        return f"退出码: {proc.returncode}\n{output or '(无输出)'}"

    # todo_write 与 4.7 相同，后面照常注册 apply_patch / write_file / run_command / todo_write 四个工具
    # registry.register(Tool("apply_patch", ..., apply_patch, risk="write")) 等
    return registry
```

最后是 `agent/runtime.py` 的最终版，新增了耗时预算、吹牛校验和 `verbose` 开关：

```python
# agent/runtime.py —— 最终版：预算 + 循环检测 + 吹牛校验 + 耗时统计
import re
import time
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
    max_steps: int = 14
    max_tokens: int = 120_000
    max_seconds: float = 180.0
    steps_used: int = 0
    tokens_used: int = 0
    started_at: float = field(default_factory=time.monotonic)

    def elapsed(self) -> float:
        return time.monotonic() - self.started_at

    def exceeded(self) -> str | None:
        if self.steps_used >= self.max_steps:
            return "max_steps"
        if self.tokens_used >= self.max_tokens:
            return "max_tokens"
        if self.elapsed() >= self.max_seconds:
            return "timeout"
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


def check_final_claim(answer: str, trace: list[dict]) -> list[str]:
    """回答里声称的成果，必须在 trace 里找到成功的工具回执"""
    problems: list[str] = []
    tools = [t for t in trace if t.get("type") == "tool"]
    test_ok = any(t["name"] == "run_command" and "退出码: 0" in t.get("result", "") for t in tools)
    changed = any(
        (t["name"] == "apply_patch" and "补丁已应用" in t.get("result", ""))
        or (t["name"] == "write_file" and "文件已写入" in t.get("result", ""))
        for t in tools
    )
    if re.search(r"测试.{0,6}(通过|全绿)|全部通过|passed", answer, re.I) and not test_ok:
        problems.append("回答声称测试通过，但 trace 里没有成功的 run_command 记录")
    if re.search(r"已修复|已修改|已更新代码", answer) and not changed:
        problems.append("回答声称修改了代码，但 trace 里没有成功的 apply_patch / write_file 记录")
    return problems


def run_agent(task: str, registry: ToolRegistry, budget: Budget | None = None,
              verbose: bool = True) -> AgentState:
    budget = budget or Budget()
    log = print if verbose else (lambda *args, **kwargs: None)
    state = AgentState(messages=[
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": task},
    ])
    seen: Counter[str] = Counter()
    claim_nudged = False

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

        log(f"\n[step {state.step}] ---- 模型思考 ----")
        resp = chat_stream(state.messages, registry.schemas(), verbose=verbose)
        budget.tokens_used += resp.usage["prompt_tokens"] + resp.usage["completion_tokens"]

        thought = resp.content.strip()
        assistant_msg: dict = {"role": "assistant", "content": resp.content}
        if resp.tool_calls:
            assistant_msg["tool_calls"] = [c.model_dump() for c in resp.tool_calls]
        state.messages.append(assistant_msg)

        if not resp.tool_calls:
            # 最终回答先过“吹牛校验”
            problems = check_final_claim(thought, state.trace)
            if problems and not claim_nudged:
                claim_nudged = True
                log(f"\n[guard] 回答与 trace 不一致: {problems}，要求模型补充证据")
                state.messages.append({"role": "system", "content":
                    "系统校验发现你的回答缺少依据：" + "；".join(problems) +
                    "。请继续调用工具获取证据，或者修正回答，不要声称未完成的操作。"})
                continue
            if problems:
                state.status = Status.FAILED
                state.stop_reason = "claim_mismatch"
                state.answer = "未通过结果校验：" + "；".join(problems)
                return state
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

            log(f"\n[step {state.step}] 工具调用: {call.name}({call.arguments})")
            result = registry.run(call.name, call.arguments)
            log(f"[step {state.step}] 工具结果: {result[:400].replace(chr(10), ' | ')}")
            state.trace.append({"step": state.step, "type": "tool", "name": call.name,
                                "args": call.arguments[:500], "result": result[:2000]})
            state.messages.append({"role": "tool", "tool_call_id": call.id, "content": result[:6000]})
```

配套的 `chat_stream` 增加 `verbose: bool = True` 参数，`if verbose and delta.content:` 时才打印增量；其余逻辑不变。

新增 `agent/trace.py`：

```python
# agent/trace.py —— 运行轨迹落盘
import json
from datetime import datetime
from pathlib import Path

from .runtime import AgentState, Budget

TRACES_DIR = Path(__file__).resolve().parent.parent / "traces"


def save_trace(task: str, state: AgentState, budget: Budget, workspace: Path) -> Path:
    TRACES_DIR.mkdir(exist_ok=True)
    record = {
        "task": task,
        "workspace": str(workspace),
        "status": state.status.value,
        "stop_reason": state.stop_reason,
        "steps": state.step,
        "tokens": budget.tokens_used,
        "elapsed_s": round(budget.elapsed(), 3),
        "answer": state.answer,
        "events": state.trace,
    }
    path = TRACES_DIR / f"run-{datetime.now():%Y%m%d-%H%M%S}.json"
    path.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    return path
```

最终版 `main.py`：

```python
# main.py —— MiniCode 入口（最终版：人工确认 + trace 落盘）
import argparse
import os
from pathlib import Path
from typing import Callable

from agent.runtime import Budget, run_agent
from agent.tools import build_full_registry
from agent.trace import save_trace


def make_console_approver(auto_yes: bool) -> Callable[[str, str], bool]:
    def approve(kind: str, detail: str) -> bool:
        print(f"\n========== 需要确认 [{kind}] ==========")
        print(detail)
        if auto_yes:
            print("（--yes 已开启，自动允许）")
            return True
        try:
            answer = input("允许执行吗？[y/N]: ").strip().lower()
        except EOFError:
            return False
        return answer in ("y", "yes")
    return approve


def main() -> None:
    parser = argparse.ArgumentParser(description="MiniCode：命令行 AI 编程助手")
    parser.add_argument("task", help="交给 Agent 的任务")
    parser.add_argument("--workspace", default=os.getenv("MINICODE_WORKSPACE", "./workspace"))
    parser.add_argument("--max-steps", type=int, default=14)
    parser.add_argument("--max-tokens", type=int, default=120_000)
    parser.add_argument("--max-seconds", type=float, default=180.0)
    parser.add_argument("--yes", action="store_true", help="自动同意写操作与命令（仅用于评估/可信环境）")
    args = parser.parse_args()

    workspace = Path(args.workspace).resolve()
    if not workspace.is_dir():
        raise SystemExit(f"工作区不存在: {workspace}")

    registry = build_full_registry(workspace, approve=make_console_approver(args.yes))
    budget = Budget(max_steps=args.max_steps, max_tokens=args.max_tokens, max_seconds=args.max_seconds)
    state = run_agent(args.task, registry, budget=budget)

    trace_path = save_trace(args.task, state, budget, workspace)
    print("\n===== 回答 =====")
    print(state.answer)
    print(f"\n状态: {state.status.value} | 停止原因: {state.stop_reason} | 步数: {state.step} | "
          f"Token: {budget.tokens_used} | 耗时: {budget.elapsed():.1f}s")
    print(f"trace: {trace_path}")


if __name__ == "__main__":
    main()
```

再写一个小评估脚本 `run_eval.py`：

```python
# run_eval.py —— 3 个任务的迷你评估：通过率、平均步数、Token 消耗
import re
import shutil
import tempfile
import time
from pathlib import Path

from agent.runtime import Budget, Status, run_agent
from agent.tools import build_full_registry


def check_fix(ws: Path) -> bool:
    return "amount * (1 - discount)" in (ws / "todo_cli/pricing.py").read_text(encoding="utf-8")


def check_zero(ws: Path) -> bool:
    text = (ws / "todo_cli/test_pricing.py").read_text(encoding="utf-8")
    return re.search(r"final_price\(100,\s*0(\.0)?\)", text) is not None


def check_bulk(ws: Path) -> bool:
    pricing = (ws / "todo_cli/pricing.py").read_text(encoding="utf-8")
    test = (ws / "todo_cli/test_pricing.py").read_text(encoding="utf-8")
    return "def bulk_discount" in pricing and "bulk_discount" in test


TASKS = [
    {"id": "fix-discount", "task": "pricing.py 中 final_price 的折扣计算有 bug，修复并让现有测试通过。",
     "check": check_fix},
    {"id": "add-zero-test", "task": "确认 final_price 在 discount 为 0 时返回原价，并补充一条覆盖该情况的测试，运行 pytest 确认通过。",
     "check": check_zero},
    {"id": "add-bulk-discount", "task": "在 pricing.py 新增 bulk_discount(total: float, count: int) -> float：count >= 3 时打九折，否则返回原价；补充测试并运行 pytest 确认通过。",
     "check": check_bulk},
]


def main() -> None:
    base_ws = Path("./workspace").resolve()
    results = []

    for item in TASKS:
        with tempfile.TemporaryDirectory(prefix="minicode-eval-") as tmp:
            ws = Path(tmp) / "workspace"
            shutil.copytree(base_ws, ws)                      # 每次用干净副本，互不污染
            registry = build_full_registry(ws, approve=lambda kind, detail: True)
            budget = Budget(max_steps=14, max_tokens=120_000)
            started = time.monotonic()
            state = run_agent(item["task"], registry, budget=budget, verbose=False)
            elapsed = time.monotonic() - started
            passed = state.status == Status.DONE and bool(item["check"](ws))
            results.append({"id": item["id"], "passed": passed, "steps": state.step,
                            "tokens": budget.tokens_used, "elapsed_s": round(elapsed, 1),
                            "stop_reason": state.stop_reason})

    n = len(results)
    print("\n===== 评估结果 =====")
    for r in results:
        print(r)
    print(f"通过率: {sum(r['passed'] for r in results) / n:.0%} | "
          f"平均步数: {sum(r['steps'] for r in results) / n:.1f} | "
          f"总 Token: {sum(r['tokens'] for r in results)}")


if __name__ == "__main__":
    main()
```

## 运行命令与验收清单

动手验证：

```bash
# 1) 交互式修 bug，注意观察 diff 预览和确认提示
python main.py "pricing.py 里的 final_price 算错了，先看代码和测试，修复它并跑通测试"

# 2) 故意拒绝一次补丁，看模型是否改成说明情况而不是原样重试
#    在提示 “允许执行吗？[y/N]” 时输入 n

# 3) 自动模式跑通全流程并落盘 trace
python main.py "给 pricing.py 加一个 bulk_discount 函数并补测试" --yes

# 4) 跑 3 条任务的迷你评估（注意：会真实消耗一点 Token）
python run_eval.py

# 5) 查看 trace
ls traces/
```

评估结果大概长这样（具体数字每次会有波动）：

```text
===== 评估结果 =====
{'id': 'fix-discount', 'passed': True, 'steps': 6, 'tokens': 6180, 'elapsed_s': 12.4, 'stop_reason': 'final_answer'}
{'id': 'add-zero-test', 'passed': True, 'steps': 7, 'tokens': 7450, 'elapsed_s': 15.1, 'stop_reason': 'final_answer'}
{'id': 'add-bulk-discount', 'passed': False, 'steps': 14, 'tokens': 18760, 'elapsed_s': 41.8, 'stop_reason': 'max_steps'}
通过率: 67% | 平均步数: 9.0 | 总 Token: 32390
```

看到第 3 条 `max_steps` 了吗？这就是评估的价值——它告诉你“加功能+补测试”这类任务 14 步不够，或者模型绕远了。去翻对应的 trace，看是哪一步开始打转，再决定是加步数、改提示还是改工具。

验收清单，逐条对照：

- [ ] `safe_path` 拦住 `../`、绝对路径、`.git`，越界返回 `ERROR` 而不是崩溃；
- [ ] 只读工具自动执行，`apply_patch` / `write_file` / `run_command` 默认弹 diff 预览等待 `[y/N]`；
- [ ] 输入 `n` 后工具返回“已拒绝”，模型不会原样重试三次（会被循环检测拦下）；
- [ ] 白名单外的命令（如 `rm -rf .`、`curl http://...`）直接返回 `ERROR: 命令不在白名单内`；
- [ ] 补丁 `old` 不唯一时返回出现次数和修复建议；
- [ ] 模型没跑测试却说“测试通过”时，被吹牛校验拦下并要求补证据；
- [ ] 每次运行在 `traces/` 下生成一份 JSON，包含 task、steps、tokens、elapsed_s、events；
- [ ] `python run_eval.py` 能产出通过率、平均步数、总 Token 三个指标。

## 常见坑

**坑一：approve 回调里抛异常。** 用户 Ctrl+C 或者输入流关闭（`EOFError`），`ToolRegistry.run` 会把它包成 `ERROR: EOFError`，模型以为工具坏了。在主流程里捕获，转成“已拒绝”。

**坑二：认为 `--yes` 可以在生产开。** 它只适合评估和可信环境。真实使用默认必须人工确认，尤其是 `run_command`。

**坑三：用 `subprocess.run(timeout=...)` 就以为杀干净了。** `shell=True` 在 Linux/Windows 上可能只杀掉 shell 本身，子进程还在；复杂项目请用进程组（`start_new_session=True` / `CREATE_NEW_PROCESS_GROUP`）或直接上容器。

**坑四：评估只看通过率。** 通过率 100% 但平均 Token 翻倍、步数翻倍，说明任务变贵了，等于隐性退步。四个指标一起看。

**坑五：评估任务和示例工作区混在一起。** 一定要复制临时目录再跑，否则第一次的任务把文件改了，后面的评估全失真。

**坑六：trace 里存了完整文件内容或密钥。** trace 只存摘要（结果前 2000 字），别把 API Key、`.env` 内容写进去。

## 本节小结

1. 编程 Agent 的失败恢复要按类型配动作：补丁不匹配给出可执行提示，测试失败回传失败摘要，命令超时终止不重试，用户拒绝就换方案或汇报。
2. 模型最终回答必须和 trace 对齐，`check_final_claim` 拦截“没跑测试却说测试通过、没改代码却说已修复”，先提醒一次，再犯直接判失败。
3. 人工确认是写操作的最后一道闸门：`apply_patch` / `write_file` 用 `difflib` 打 diff 预览，`run_command` 展示命令与 cwd，默认等 `[y/N]`，`--yes` 只用于评估。
4. 沙箱分两层：应用层的路径校验（含 `.git`）、命令白名单、超时、输出截断；系统层的容器或低权限用户隔离，防恶意任务不能只靠应用层。
5. trace 落盘 + 迷你评估闭环：用通过率、平均步数、失败恢复率、单任务 Token 四个指标说话，照着 `stop_reason` 和 trace 调提示词与工具，而不是凭感觉。
