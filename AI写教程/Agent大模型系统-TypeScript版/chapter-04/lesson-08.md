# 4.8 AI 编程 Agent 实战（下）：失败恢复、人工确认与执行轨迹
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

上一节的 MiniCode 已经能改代码了。但“能跑通一次”和“敢天天用”之间，还隔着好几个事故。

我见过的典型翻车长这样：

- 模型凭记忆写补丁，`old` 跟文件里对不上，报错之后它又写一版，还是对不上，来回五次把步数耗光；
- 改完代码直接宣布“修复完成”，压根没跑测试，或者测试明明红了它说“测试通过”；
- `run_command` 跑了条 `npx tsx --test`，项目太大卡住不返回，整个进程挂死；
- 模型突然来了兴致，要执行 `rm -rf .` 或者 `git push --force`；
- 好不容易跑完一次，你想复盘“它到底改了哪几行、花了多少 Token”，结果满屏刷过去的输出里啥也没留下。

这一节咱们给 MiniCode 补上最后四块：**失败恢复、人工确认与 diff 预览、沙箱加固、trace 落盘**，最后教你怎么花几块钱做一次小评估，别上线以后凭感觉吹“成功率 90%”。

## 失败恢复：给每种翻车配一套动作

编程 Agent 的失败大多数是可预期的，咱们列个表，逐条配药：

| 失败类型 | 怎么识别 | 恢复动作 | 上限/注意 |
| --- | --- | --- | --- |
| 补丁 `old` 匹配失败 | `count === 0` 或 `count > 1` | 返回具体次数 + 要求 `read_file` 重新拿上下文；禁止瞎猜 | 同一 `old` 失败 3 次触发循环检测终止 |
| 测试跑红 | `run_command` 退出码非 0 | 把测试的失败摘要返回模型，让它读失败用例、改代码再测 | 受总步数约束，别让它无限修 |
| 命令超时 | `spawnSync` 的 `error.code === "ETIMEDOUT"` | 终止子进程，返回“超时 + 缩小范围”的提示 | 同一命令重试没意义，靠循环检测拦 |
| 用户拒绝写操作 | `approve` 返回 `false` | 返回“已拒绝”，让模型另想办法或停下汇报 | 不能反复弹窗轰炸用户 |
| 模型声称成功 | 最终回答含“测试通过/已修复”，但 trace 无对应成功记录 | 拦下回答，要求补充证据；再犯则判失败 | 这是 4.5 校验器在编程场景的落地 |

重点说说后两种，因为它们最容易被漏掉。

**补丁失败时，错误信息要“可执行”。** 别只回一句“补丁失败”。要告诉它：`old` 在文件里出现了 0 次还是 3 次；请用 `read_file` 读取对应片段，逐字复制连续多行（不要带行号）。模型拿到这种反馈，下一轮基本能改对。反过来，如果你只说“失败”，它很可能原样再提交一次，然后把步数耗光。

**最终回答要做“吹牛校验”。** 咱们写一个 `checkFinalClaim(answer, trace)`：回答里出现“测试通过 / 全部通过 / pass”这类字样，就去 trace 里找一条成功执行的 `run_command`（退出码 0）；回答里出现“已修复”，就找一条成功的 `apply_patch` 或 `write_file`。找不到，就往上下文追加一条系统提示：“系统校验发现你的回答缺少依据：……请继续调用工具获取证据，或者修正回答。”给一次改正机会，还不改就直接判 `FAILED`，原因 `claim_mismatch`。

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

**diff 预览**自己手写几十行 LCS（最长公共子序列）diff 就能做，不需要引入任何第三方库。效果类似 git diff：

```text
========== 需要确认 [apply_patch] ==========
文件: todo-cli/pricing.ts
--- a/todo-cli/pricing.ts
+++ b/todo-cli/pricing.ts
@@ -1,1 +1,1 @@
-  return Math.round((amount - discount) * 100) / 100;
+  return Math.round(amount * (1 - discount) * 100) / 100;
允许执行吗？[y/N]:
```

`write_file` 的预览要区分“新建”和“覆盖”：新建就展示前 20 行，标注 `+`；覆盖已有文件就必须打 diff，让人看到到底删了什么。这能有效防止模型“顺手把整个文件重写了”。

**`--yes` 开关**：批处理、自动化评估、Demo 演示时老手敲 `y` 很烦，可以加一个 `--yes`（或者 `--auto-approve`）参数跳过交互。但默认必须关着，并且帮助文案里写清楚它只适合可信环境。

## 工作区沙箱：把“不能干”写进代码

沙箱不是一句“请不要越界”，而是层层设防：

1. **路径沙箱**：`safePath` 拒绝绝对路径、`~`，`path.resolve()` 之后必须落在 workspace 内；再补一条：路径中不能包含 `.git`，防止模型去改版本库内部文件；
2. **写操作确认**：`apply_patch` / `write_file` 走 `approve` 回调；
3. **命令白名单**：正则限定只能跑测试、类型检查、单文件测试脚本，且不允许 `; | & > < $` 等 shell 元字符；
4. **执行上下文隔离**：`cwd` 设为 workspace，输出截断 4000 字符，超时 60 秒；
5. **单文件大小与行数上限**：防止读/写超大文件把内存和上下文打爆。

但咱们得诚实：**这些是“应用层护栏”，不是“操作系统级沙箱”**。`spawnSync` 以当前用户权限执行，在白名单里的 `npx tsx --test` 其实也会加载项目里的配置和测试代码，带恶意代码照样跑。如果你的工作区来自不可信来源，正确做法是把 MiniCode 放到**容器或独立低权限用户**里跑，只挂载工作区目录，限制网络和资源。记住这个分层：应用层护栏防误操作，系统层隔离防恶意。Production 里两层都要有。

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
| `fix-discount` | 修复 `finalPrice` 折扣计算，跑通测试 | `pricing.ts` 包含 `amount * (1 - discount)` |
| `add-zero-test` | 让 discount=0 时返回原价，并补充一条测试 | `pricing.test.ts` 新增 `finalPrice(100, 0)` 用例 |
| `add-bulk-discount` | 新增 `bulkDiscount(total, count)`：count≥3 打九折，否则原价，并补测试跑通 | 函数存在且测试文件引用了它 |

每次评估把 `workspace` 复制到临时目录，跑完不污染原目录。指标就四个：

- **通过率**：`通过任务数 / 总任务数`；
- **平均步数**：调提示词、改工具返回后，看它升了还是降了；
- **失败恢复率**：出现过工具失败但最终成功的任务数 / 出现失败的任务数，衡量你的重试、换方案策略有没有用；
- **单任务平均 Token**：乘以官方单价就是成本，调模型、精简上下文都看它。

## 最终版关键代码

先补一个 `agent/patch.ts`，专门生成 diff 预览：

```ts
// agent/patch.ts —— 补丁与写入的 diff 预览（手写 LCS diff，不依赖第三方库）
import { existsSync, readFileSync } from "node:fs";

type DiffOp = { op: " " | "-" | "+"; text: string };

// 最长公共子序列：算出逐行差异
function diffLines(oldLines: string[], newLines: string[]): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] =
        oldLines[i] === newLines[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ op: " ", text: oldLines[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      ops.push({ op: "-", text: oldLines[i] });
      i++;
    } else {
      ops.push({ op: "+", text: newLines[j] });
      j++;
    }
  }
  while (i < n) {
    ops.push({ op: "-", text: oldLines[i] });
    i++;
  }
  while (j < m) {
    ops.push({ op: "+", text: newLines[j] });
    j++;
  }
  return ops;
}

// 按 context 行上下文切 hunk，拼成 unified diff 文本
function formatUnified(ops: DiffOp[], fromFile: string, toFile: string, context: number): string {
  const changed = ops.map((o, idx) => (o.op === " " ? -1 : idx)).filter((idx) => idx >= 0);
  if (changed.length === 0) {
    return "";
  }
  const lines: string[] = [`--- ${fromFile}`, `+++ ${toFile}`];
  let k = 0;
  while (k < changed.length) {
    const start = Math.max(0, changed[k] - context);
    let end = changed[k];
    let p = k;
    // 相邻改动间距不超过 2*context+1 行时，合并进同一个 hunk
    while (p + 1 < changed.length && changed[p + 1] - changed[p] <= context * 2 + 1) {
      p++;
      end = changed[p];
    }
    end = Math.min(ops.length - 1, end + context);

    let oldStart = 1;
    let newStart = 1;
    for (let idx = 0; idx < start; idx++) {
      if (ops[idx].op !== "+") oldStart++;
      if (ops[idx].op !== "-") newStart++;
    }
    const body = ops.slice(start, end + 1);
    const oldCount = body.filter((o) => o.op !== "+").length;
    const newCount = body.filter((o) => o.op !== "-").length;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const o of body) {
      lines.push(`${o.op}${o.text}`);
    }
    k = p + 1;
  }
  return lines.join("\n");
}

export function previewPatch(relPath: string, oldText: string, newText: string): string {
  return formatUnified(
    diffLines(oldText.split("\n"), newText.split("\n")),
    `a/${relPath}`,
    `b/${relPath}`,
    1,
  );
}

export function previewWrite(absPath: string, relPath: string, content: string, maxLines = 20): string {
  const newLines = content.split("\n");
  if (existsSync(absPath)) {
    // 覆盖：打 diff，让人看到删改了什么
    const oldLines = readFileSync(absPath, "utf-8").split("\n");
    const diff = formatUnified(diffLines(oldLines, newLines), `a/${relPath}`, `b/${relPath}`, 1).split("\n");
    const body = diff.slice(0, maxLines).join("\n");
    return body + (diff.length > maxLines ? `\n... 共 ${diff.length} 行 diff，已截断` : "");
  }
  // 新建：展示前 20 行
  const head = newLines
    .slice(0, maxLines)
    .map((line) => `+ ${line}`)
    .join("\n");
  return (
    `新建文件 ${relPath}（${newLines.length} 行）\n${head}` +
    (newLines.length > maxLines ? "\n..." : "")
  );
}
```

然后更新 `agent/tools.ts` 的三处：`safePath` 禁止 `.git`、写工具走 diff 预览 + `approve`、命令增加超时提示：

```ts
// agent/tools.ts（4.8 修改部分）
import { previewPatch, previewWrite } from "./patch";

export function safePath(workspace: string, relPath: string): string {
  if (!relPath) {
    throw new Error("路径不能为空");
  }
  if (path.isAbsolute(relPath) || relPath.startsWith("~")) {
    throw new Error(`禁止使用绝对路径: ${relPath}`);
  }
  const root = path.resolve(workspace);
  const target = path.resolve(root, relPath);
  const rel = path.relative(root, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`路径越出工作区: ${relPath}`);
  }
  if (target.split(path.sep).includes(".git")) {
    throw new Error(`禁止访问 .git 目录: ${relPath}`);
  }
  return target;
}

export function buildFullRegistry(workspace: string, approve?: ApproveFn): ToolRegistry {
  const root = path.resolve(workspace);
  const registry = buildReadonlyRegistry(root);
  const ask = approve ?? (() => true);
  let todos: Array<Record<string, any>> = [];

  async function applyPatch(args: Record<string, any>): Promise<string> {
    const abs = safePath(root, String(args["path"] ?? ""));
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      return `ERROR: 文件不存在: ${args["path"]}`;
    }
    const oldText = String(args["old"] ?? "");
    const newText = String(args["new"] ?? "");
    if (!oldText) {
      return "ERROR: old 不能为空";
    }
    const text = readFileSync(abs, "utf-8");
    const count = text.split(oldText).length - 1;
    if (count !== 1) {
      return (
        `ERROR: old 片段在 ${args["path"]} 中出现 ${count} 次，必须恰好出现 1 次。` +
        "请用 read_file 读取对应片段，逐字复制连续多行（不要带行号）后重试。"
      );
    }
    const detail = `文件: ${args["path"]}\n` + previewPatch(String(args["path"]), oldText, newText);
    if (!(await ask("apply_patch", detail))) {
      return "已拒绝: 用户未确认本次修改。请不要原样重试，调整方案或结束任务。";
    }
    const lineNo = text.slice(0, text.indexOf(oldText)).split("\n").length;
    writeFileSync(abs, text.replace(oldText, newText), "utf-8");
    return `补丁已应用: ${args["path"]} 第 ${lineNo} 行更新（${oldText.length} 字符 -> ${newText.length} 字符）`;
  }

  async function writeFileCmd(args: Record<string, any>): Promise<string> {
    const abs = safePath(root, String(args["path"] ?? ""));
    const content = String(args["content"] ?? "");
    const detail = previewWrite(abs, String(args["path"]), content);
    if (!(await ask("write_file", detail))) {
      return "已拒绝: 用户未确认本次写入。请不要原样重试，调整方案或结束任务。";
    }
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf-8");
    return `文件已写入: ${args["path"]}（${content.length} 字符）`;
  }

  async function runCommandCmd(args: Record<string, any>): Promise<string> {
    const command = String(args["command"] ?? "").trim();
    if ([...command].some((ch) => ";|&><`$\n".includes(ch))) {
      return "ERROR: 命令包含不被允许的 shell 符号";
    }
    if (!ALLOWED_COMMAND_PATTERNS.some((p) => p.test(command))) {
      return `ERROR: 命令不在白名单内: ${command}`;
    }
    if (!(await ask("run_command", `$ ${command}\n(cwd=${root})`))) {
      return "已拒绝: 用户未确认执行命令。";
    }
    const proc = spawnSync(command, {
      shell: true,
      cwd: root,
      encoding: "utf-8",
      timeout: COMMAND_TIMEOUT * 1000,
    });
    if (proc.error && (proc.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      return (
        `ERROR: 命令超过 ${COMMAND_TIMEOUT}s 被终止: ${command}。` +
        "请缩小测试范围，或检查是否存在死循环 / 等待输入。"
      );
    }
    let output = `${proc.stdout ?? ""}${proc.stderr ?? ""}`.trim();
    if (output.length > MAX_CMD_OUTPUT) {
      output = output.slice(0, MAX_CMD_OUTPUT) + "\n... [输出已截断]";
    }
    return `退出码: ${proc.status ?? -1}\n${output || "(无输出)"}`;
  }

  // todo_write 与 4.7 相同，后面照常注册 apply_patch / write_file / run_command / todo_write 四个工具
  // registry.register({ name: "apply_patch", ..., func: applyPatch, risk: "write" }) 等
  return registry;
}
```

最后是 `agent/runtime.ts` 的最终版，新增了耗时预算、吹牛校验和 `verbose` 开关：

```ts
// agent/runtime.ts —— 最终版：预算 + 循环检测 + 吹牛校验 + 耗时统计
import type OpenAI from "openai";

import { chatStream } from "./llm";
import { SYSTEM_PROMPT } from "./prompts";
import type { ToolRegistry } from "./tools";

export const Status = {
  RUNNING: "RUNNING",
  DONE: "DONE",
  FAILED: "FAILED",
} as const;
export type Status = (typeof Status)[keyof typeof Status];

export interface BudgetOptions {
  maxSteps?: number;
  maxTokens?: number;
  maxSeconds?: number;
}

export class Budget {
  maxSteps: number;
  maxTokens: number;
  maxSeconds: number;
  stepsUsed = 0;
  tokensUsed = 0;
  readonly startedAt = Date.now(); // 毫秒时间戳，用来算整体耗时

  constructor(options: BudgetOptions = {}) {
    this.maxSteps = options.maxSteps ?? 14;
    this.maxTokens = options.maxTokens ?? 120_000;
    this.maxSeconds = options.maxSeconds ?? 180;
  }

  elapsed(): number {
    return (Date.now() - this.startedAt) / 1000;
  }

  exceeded(): string | null {
    if (this.stepsUsed >= this.maxSteps) {
      return "max_steps";
    }
    if (this.tokensUsed >= this.maxTokens) {
      return "max_tokens";
    }
    if (this.elapsed() >= this.maxSeconds) {
      return "timeout";
    }
    return null;
  }
}

export interface AgentState {
  messages: OpenAI.Chat.ChatCompletionMessageParam[];
  step: number;
  status: Status;
  trace: Array<Record<string, any>>;
  answer: string | null;
  stopReason: string;
}

export function trimContext(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  keepRecentTools = 6,
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const toolIndexes = messages.map((m, i) => (m.role === "tool" ? i : -1)).filter((i) => i >= 0);
  const toCompress = new Set(toolIndexes.slice(0, Math.max(0, toolIndexes.length - keepRecentTools)));
  return messages.map((m, i) => {
    if (toCompress.has(i) && m.role === "tool") {
      return {
        role: "tool",
        tool_call_id: m.tool_call_id,
        content: String(m.content ?? "").slice(0, 300) + "\n... [历史观察已压缩]",
      };
    }
    return m;
  });
}

// 回答里声称的成果，必须在 trace 里找到成功的工具回执
export function checkFinalClaim(answer: string, trace: Array<Record<string, any>>): string[] {
  const problems: string[] = [];
  const tools = trace.filter((t) => t.type === "tool");
  const testOk = tools.some((t) => t.name === "run_command" && String(t.result ?? "").includes("退出码: 0"));
  const changed = tools.some(
    (t) =>
      (t.name === "apply_patch" && String(t.result ?? "").includes("补丁已应用")) ||
      (t.name === "write_file" && String(t.result ?? "").includes("文件已写入")),
  );
  if (/测试.{0,6}(通过|全绿)|全部通过|passed/i.test(answer) && !testOk) {
    problems.push("回答声称测试通过，但 trace 里没有成功的 run_command 记录");
  }
  if (/已修复|已修改|已更新代码/.test(answer) && !changed) {
    problems.push("回答声称修改了代码，但 trace 里没有成功的 apply_patch / write_file 记录");
  }
  return problems;
}

export async function runAgent(
  task: string,
  registry: ToolRegistry,
  budget: Budget = new Budget(),
  verbose = true,
): Promise<AgentState> {
  const log = verbose ? console.log : () => {};
  const state: AgentState = {
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: task },
    ],
    step: 0,
    status: Status.RUNNING,
    trace: [],
    answer: null,
    stopReason: "",
  };
  const seen = new Map<string, number>();
  let claimNudged = false;

  while (true) {
    const reason = budget.exceeded();
    if (reason !== null) {
      state.status = Status.FAILED;
      state.stopReason = reason;
      state.answer = `任务已停止（原因：${reason}）。`;
      return state;
    }

    budget.stepsUsed += 1;
    state.step = budget.stepsUsed;
    state.messages = trimContext(state.messages);

    log(`\n[step ${state.step}] ---- 模型思考 ----`);
    const resp = await chatStream(state.messages, registry.schemas(), verbose);
    budget.tokensUsed += resp.usage.prompt_tokens + resp.usage.completion_tokens;

    const thought = resp.content.trim();
    const assistantMsg: OpenAI.Chat.ChatCompletionAssistantMessageParam = {
      role: "assistant",
      content: resp.content,
    };
    if (resp.toolCalls.length > 0) {
      assistantMsg.tool_calls = resp.toolCalls.map((c) => c.toDict());
    }
    state.messages.push(assistantMsg);

    if (resp.toolCalls.length === 0) {
      // 最终回答先过“吹牛校验”
      const problems = checkFinalClaim(thought, state.trace);
      if (problems.length > 0 && !claimNudged) {
        claimNudged = true;
        log(`\n[guard] 回答与 trace 不一致: ${problems.join("; ")}，要求模型补充证据`);
        state.messages.push({
          role: "system",
          content:
            "系统校验发现你的回答缺少依据：" +
            problems.join("；") +
            "。请继续调用工具获取证据，或者修正回答，不要声称未完成的操作。",
        });
        continue;
      }
      if (problems.length > 0) {
        state.status = Status.FAILED;
        state.stopReason = "claim_mismatch";
        state.answer = "未通过结果校验：" + problems.join("；");
        return state;
      }
      state.status = Status.DONE;
      state.stopReason = "final_answer";
      state.answer = thought;
      state.trace.push({ step: state.step, type: "final", content: thought });
      return state;
    }

    for (const call of resp.toolCalls) {
      const sig = `${call.name}:${call.arguments}`;
      const times = (seen.get(sig) ?? 0) + 1;
      seen.set(sig, times);
      if (times >= 3) {
        state.status = Status.FAILED;
        state.stopReason = "loop_detected";
        state.answer = `检测到重复调用 ${call.name} 且参数相同，已停止执行。`;
        return state;
      }

      log(`\n[step ${state.step}] 工具调用: ${call.name}(${call.arguments})`);
      const result = await registry.run(call.name, call.arguments);
      log(`[step ${state.step}] 工具结果: ${result.slice(0, 400).replace(/\n/g, " | ")}`);
      state.trace.push({
        step: state.step,
        type: "tool",
        name: call.name,
        args: call.arguments.slice(0, 500),
        result: result.slice(0, 2000),
      });
      state.messages.push({ role: "tool", tool_call_id: call.id, content: result.slice(0, 6000) });
    }
  }
}
```

配套的 `chatStream` 增加 `verbose: boolean = true` 参数，`if (verbose && delta?.content)` 时才打印增量；其余逻辑不变。

新增 `agent/trace.ts`：

```ts
// agent/trace.ts —— 运行轨迹落盘
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentState, Budget } from "./runtime";

const TRACES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "traces");

// 生成 20261229-143012 这种时间戳，方便按时间排序 trace 文件
function stamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export function saveTrace(task: string, state: AgentState, budget: Budget, workspace: string): string {
  mkdirSync(TRACES_DIR, { recursive: true });
  const record = {
    task,
    workspace,
    status: state.status,
    stop_reason: state.stopReason,
    steps: state.step,
    tokens: budget.tokensUsed,
    elapsed_s: Math.round(budget.elapsed() * 1000) / 1000,
    answer: state.answer,
    events: state.trace,
  };
  const file = path.join(TRACES_DIR, `run-${stamp()}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2), "utf-8");
  return file;
}
```

最终版 `main.ts`：

```ts
// main.ts —— MiniCode 入口（最终版：人工确认 + trace 落盘）
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import { Budget, runAgent } from "./agent/runtime";
import { buildFullRegistry, type ApproveFn } from "./agent/tools";
import { saveTrace } from "./agent/trace";

// 整个进程共用一个终端输入流
const rl = createInterface({ input: process.stdin, output: process.stdout });

function makeConsoleApprover(autoYes: boolean): ApproveFn {
  return async (kind, detail) => {
    console.log(`\n========== 需要确认 [${kind}] ==========`);
    console.log(detail);
    if (autoYes) {
      console.log("（--yes 已开启，自动允许）");
      return true;
    }
    try {
      const answer = (await rl.question("允许执行吗？[y/N]: ")).trim().toLowerCase();
      return answer === "y" || answer === "yes";
    } catch {
      // Ctrl+C / 输入流关闭（EOF），按拒绝处理
      return false;
    }
  };
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    workspace: { type: "string", default: process.env.MINICODE_WORKSPACE ?? "./workspace" },
    "max-steps": { type: "string", default: "14" },
    "max-tokens": { type: "string", default: "120000" },
    "max-seconds": { type: "string", default: "180" },
    yes: {
      type: "boolean",
      default: false,
      // 自动同意写操作与命令（仅用于评估 / 可信环境）
    },
  },
});

const task = positionals[0];
if (!task) {
  console.error('用法: npx tsx main.ts "<任务>" [--yes] [--max-steps 14]');
  process.exit(1);
}

const workspace = path.resolve(String(values.workspace));
if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
  console.error(`工作区不存在: ${workspace}`);
  process.exit(1);
}

const budget = new Budget({
  maxSteps: Number(values["max-steps"]),
  maxTokens: Number(values["max-tokens"]),
  maxSeconds: Number(values["max-seconds"]),
});
const registry = buildFullRegistry(workspace, makeConsoleApprover(Boolean(values.yes)));
const state = await runAgent(task, registry, budget);
rl.close();

const tracePath = saveTrace(task, state, budget, workspace);
console.log("\n===== 回答 =====");
console.log(state.answer);
console.log(
  `\n状态: ${state.status} | 停止原因: ${state.stopReason} | 步数: ${state.step} | ` +
    `Token: ${budget.tokensUsed} | 耗时: ${budget.elapsed().toFixed(1)}s`,
);
console.log(`trace: ${tracePath}`);
```

再写一个小评估脚本 `run-eval.ts`：

```ts
// run-eval.ts —— 3 个任务的迷你评估：通过率、平均步数、Token 消耗
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Budget, Status, runAgent } from "./agent/runtime";
import { buildFullRegistry } from "./agent/tools";

function readText(ws: string, rel: string): string {
  return readFileSync(path.join(ws, rel), "utf-8");
}

function checkFix(ws: string): boolean {
  return readText(ws, "todo-cli/pricing.ts").includes("amount * (1 - discount)");
}

function checkZero(ws: string): boolean {
  return /finalPrice\(100,\s*0(\.0)?\)/.test(readText(ws, "todo-cli/pricing.test.ts"));
}

function checkBulk(ws: string): boolean {
  return (
    readText(ws, "todo-cli/pricing.ts").includes("function bulkDiscount") &&
    readText(ws, "todo-cli/pricing.test.ts").includes("bulkDiscount")
  );
}

const TASKS = [
  {
    id: "fix-discount",
    task: "pricing.ts 中 finalPrice 的折扣计算有 bug，修复并让现有测试通过。",
    check: checkFix,
  },
  {
    id: "add-zero-test",
    task: "确认 finalPrice 在 discount 为 0 时返回原价，并补充一条覆盖该情况的测试，运行测试确认通过。",
    check: checkZero,
  },
  {
    id: "add-bulk-discount",
    task:
      "在 pricing.ts 新增 bulkDiscount(total: number, count: number): number：" +
      "count >= 3 时打九折，否则返回原价；补充测试并运行测试确认通过。",
    check: checkBulk,
  },
];

const baseWs = path.resolve("./workspace");
const results: Array<Record<string, any>> = [];

for (const item of TASKS) {
  const tmp = mkdtempSync(path.join(tmpdir(), "minicode-eval-"));
  try {
    const ws = path.join(tmp, "workspace");
    cpSync(baseWs, ws, { recursive: true }); // 每次用干净副本，互不污染
    const registry = buildFullRegistry(ws, () => true);
    const budget = new Budget({ maxSteps: 14, maxTokens: 120_000 });
    const started = Date.now();
    const state = await runAgent(item.task, registry, budget, false);
    const elapsed = (Date.now() - started) / 1000;
    results.push({
      id: item.id,
      passed: state.status === Status.DONE && item.check(ws),
      steps: state.step,
      tokens: budget.tokensUsed,
      elapsed_s: Math.round(elapsed * 10) / 10,
      stop_reason: state.stopReason,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const n = results.length;
console.log("\n===== 评估结果 =====");
for (const r of results) {
  console.log(r);
}
const passed = results.filter((r) => r.passed).length;
const avgSteps = results.reduce((sum, r) => sum + r.steps, 0) / n;
const totalTokens = results.reduce((sum, r) => sum + r.tokens, 0);
console.log(
  `通过率: ${Math.round((passed / n) * 100)}% | ` +
    `平均步数: ${avgSteps.toFixed(1)} | 总 Token: ${totalTokens}`,
);
```

## 运行命令与验收清单

动手验证：

```bash
# 1) 交互式修 bug，注意观察 diff 预览和确认提示
npx tsx main.ts "pricing.ts 里的 finalPrice 算错了，先看代码和测试，修复它并跑通测试"

# 2) 故意拒绝一次补丁，看模型是否改成说明情况而不是原样重试
#    在提示 “允许执行吗？[y/N]” 时输入 n

# 3) 自动模式跑通全流程并落盘 trace
npx tsx main.ts "给 pricing.ts 加一个 bulkDiscount 函数并补测试" --yes

# 4) 跑 3 条任务的迷你评估（注意：会真实消耗一点 Token）
npx tsx run-eval.ts

# 5) 查看 trace
ls traces/
```

评估结果大概长这样（具体数字每次会有波动）：

```text
===== 评估结果 =====
{ id: 'fix-discount', passed: true, steps: 6, tokens: 6180, elapsed_s: 12.4, stop_reason: 'final_answer' }
{ id: 'add-zero-test', passed: true, steps: 7, tokens: 7450, elapsed_s: 15.1, stop_reason: 'final_answer' }
{ id: 'add-bulk-discount', passed: false, steps: 14, tokens: 18760, elapsed_s: 41.8, stop_reason: 'max_steps' }
通过率: 67% | 平均步数: 9.0 | 总 Token: 32390
```

看到第 3 条 `max_steps` 了吗？这就是评估的价值——它告诉你“加功能+补测试”这类任务 14 步不够，或者模型绕远了。去翻对应的 trace，看是哪一步开始打转，再决定是加步数、改提示还是改工具。

验收清单，逐条对照：

- [ ] `safePath` 拦住 `../`、绝对路径、`.git`，越界返回 `ERROR` 而不是崩溃；
- [ ] 只读工具自动执行，`apply_patch` / `write_file` / `run_command` 默认弹 diff 预览等待 `[y/N]`；
- [ ] 输入 `n` 后工具返回“已拒绝”，模型不会原样重试三次（会被循环检测拦下）；
- [ ] 白名单外的命令（如 `rm -rf .`、`curl http://...`）直接返回 `ERROR: 命令不在白名单内`；
- [ ] 补丁 `old` 不唯一时返回出现次数和修复建议；
- [ ] 模型没跑测试却说“测试通过”时，被吹牛校验拦下并要求补证据；
- [ ] 每次运行在 `traces/` 下生成一份 JSON，包含 task、steps、tokens、elapsed_s、events；
- [ ] `npx tsx run-eval.ts` 能产出通过率、平均步数、总 Token 三个指标。

## 常见坑

**坑一：approve 回调里抛异常。** 用户 Ctrl+C 或者输入流关闭，`ToolRegistry.run` 会把它包成 `ERROR: Error: ...`，模型以为工具坏了。在主流程里捕获，转成“已拒绝”。

**坑二：认为 `--yes` 可以在生产开。** 它只适合评估和可信环境。真实使用默认必须人工确认，尤其是 `run_command`。

**坑三：用 `spawnSync(..., { timeout })` 就以为杀干净了。** `shell: true` 在 Windows 上杀掉的往往只是 `cmd.exe` 本身，真正的子进程可能还在；复杂项目请用 `detached` + 进程组、`taskkill /T`，或者直接上容器。

**坑四：评估只看通过率。** 通过率 100% 但平均 Token 翻倍、步数翻倍，说明任务变贵了，等于隐性退步。四个指标一起看。

**坑五：评估任务和示例工作区混在一起。** 一定要复制临时目录再跑，否则第一次的任务把文件改了，后面的评估全失真。

**坑六：trace 里存了完整文件内容或密钥。** trace 只存摘要（结果前 2000 字），别把 API Key、`.env` 内容写进去。

## 本节小结

1. 编程 Agent 的失败恢复要按类型配动作：补丁不匹配给出可执行提示，测试失败回传失败摘要，命令超时终止不重试，用户拒绝就换方案或汇报。
2. 模型最终回答必须和 trace 对齐，`checkFinalClaim` 拦截“没跑测试却说测试通过、没改代码却说已修复”，先提醒一次，再犯直接判失败。
3. 人工确认是写操作的最后一道闸门：`apply_patch` / `write_file` 用手写 LCS diff 打预览，`run_command` 展示命令与 cwd，默认等 `[y/N]`，`--yes` 只用于评估。
4. 沙箱分两层：应用层的路径校验（含 `.git`）、命令白名单、超时、输出截断；系统层的容器或低权限用户隔离，防恶意任务不能只靠应用层。
5. trace 落盘 + 迷你评估闭环：用通过率、平均步数、失败恢复率、单任务 Token 四个指标说话，照着 `stop_reason` 和 trace 调提示词与工具，而不是凭感觉。
