# 4.7 AI 编程 Agent 实战（中）：ReAct、任务计划与执行控制
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

上一节的 MiniCode 只读版已经能“看懂”一个仓库了：列目录、搜关键字、读代码，最后给出结论。

但用户要的不是一个只会念代码的助手。真正的诉求是：“这个 bug 帮我修了，测试也帮我跑一下。”——从“看懂”到“动手改”，要补的东西不少，而且每一块都对应前面讲过的一个原理：

- **ReAct 循环**：4.7 继续沿用 `runAgent()` 的循环格式，只是把工具从 3 个扩到 7 个；
- **任务计划**：接入 `todo_write`，让模型先列 3~6 步计划，边做边勾；
- **上下文组织**：文件不是整本读，而是目录树 → 搜索 → 片段，历史工具结果要压缩；
- **执行控制**：步数、Token 预算、重复动作检测、流式打印。

这一节咱们把这些全部接进 MiniCode，让它真正修好那个 `finalPrice` 的 bug。

## 系统提示：把“工作纪律”写进 Prompt

很多人写编程 Agent，系统提示就一句“你是一个优秀的程序员”。这句话除了让模型自信，没有任何作用。

编程 Agent 的系统提示得写成**岗位说明书 + 操作规范**。咱们新建 `agent/prompts.ts`：

```ts
// agent/prompts.ts —— MiniCode 系统提示
export const SYSTEM_PROMPT = `你是 MiniCode，一个在本地工作区里工作的 AI 编程助手。

工作流程：
1. 接到任务后先调用 todo_write 列出 3~6 步计划；每完成一步立即更新 todo_write。
2. 先了解现状：用 list_files 看结构，用 search_text 定位，再用 read_file 读关键片段。
3. 修改任何文件之前，必须先读取过对应内容；禁止凭记忆编写补丁。
4. 修改优先使用 apply_patch：old 必须逐字复制文件中的连续多行，new 只写必要改动，保持原有缩进与风格。
5. 修改后必须用 run_command 运行测试或类型检查；失败要分析输出并继续修复。
6. 任务完成或确认无法完成时，用简短中文汇报：做了什么、改了哪些文件、验证结果如何。

约束：
- 所有路径都是相对工作区的路径，不能访问工作区以外的内容；
- 不要编造文件、行号、测试输出，一切以工具返回为准；
- 不要执行白名单之外的命令，不要用写文件的方式绕过 apply_patch 做整文件重写；
- 总步数有限，同一工具同一参数不要重复调用。`;
```

为什么要这么啰嗦？因为提示词就是 Agent 的“行为准则”。你在里面写“必须查证”，模型就多一次工具调用；写“先读后改”，它就不容易闭着眼睛乱改。尤其第 3 条和第 4 条，直接对应咱们后面要讲的代码修改策略。

## 工具 Schema：新增四个

4.6 的三个只读工具不动，咱们往注册表里追加四个：

| 工具 | 参数 | 何时用 | 关键约束 |
| --- | --- | --- | --- |
| `todo_write` | `items: [{id, title, status}]` | 任务开始列计划、每完成一步更新 | 全量覆盖，`status` 只能是 pending / in_progress / done |
| `apply_patch` | `path`, `old`, `new` | 修改已有代码 | `old` 必须逐字匹配且只出现 1 次 |
| `write_file` | `path`, `content` | 仅新建文件或整文件重写 | 覆盖已有文件要谨慎，4.8 接入确认 |
| `run_command` | `command` | 跑测试、类型检查 | 只允许白名单命令，带 60s 超时 |

`apply_patch` 的“唯一匹配”是整个改动策略的核心。如果 `old` 在文件里出现 0 次，说明模型记错了内容；出现多次，说明定位不够精确。这两种情况都不能硬改，必须返回错误，让模型读更多上下文再来。

`todo_write` 为什么要求全量覆盖？因为增量更新（`add`、`complete`）会让状态和模型脑内的清单慢慢对不上，而全量覆盖每次都是一份完整的、可校验的清单，模型不容易“忘了自己还有一步没做”。

`run_command` 的白名单咱们用正则写死：

```text
允许：npx tsx --test ... / npx tsx xxx.test.ts / npx tsc --noEmit / node --test ...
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

但就算这样，多轮之后上下文还是会涨。所以 Runtime 在每次调模型前要做一次**历史观察压缩**：保留最近 6 条工具结果原文，更早的只留前 300 个字符加一句“已压缩”。这就是 `trimContext` 函数：

```ts
export function trimContext(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  keepRecentTools = 6,
): OpenAI.Chat.ChatCompletionMessageParam[] {
  // 把较早的工具结果压缩成摘要，最近 keepRecentTools 条保留原文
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
```

注意，压缩只针对 `tool` 消息，`system` 和所有 `assistant` 的思考、工具调用参数都保留——模型需要知道自己曾经调过什么，避免重复调用。

## 代码修改策略：先读后改、小步 diff、保留原格式

这是编程 Agent 和“普通问答 Agent”最大的区别。代码是有格式的、有上下文的，改错一个缩进就可能让整个文件跑不起来。咱们的策略总结成四句话：

**第一，先读后改。** 系统提示写死：修改前必须读过对应片段。`apply_patch` 的 `old` 只能来自模型读到的内容，这比任何“请不要乱改”的提示都管用。

**第二，小步 diff。** 一次只改一处，能用 `apply_patch` 改两行就绝不 `write_file` 整个重写。小补丁的好处：模型写错的概率低；失败了容易定位；审查 diff 一眼就能看懂；不会把文件里无关的代码格式搞乱。

**第三，保留原格式。** `old` 从 `read_file` 的输出里逐字复制，要注意去掉行号前缀；`new` 保持相同的缩进、引号风格、换行习惯。`read_file` 返回的是 `   7:   return Math.round(...)` 这种带行号的格式，模型如果直接把行号也复制进去，补丁就会失败——所以提示里强调“逐字复制文件中的连续多行”，代码里返回错误时也会带上 `old` 出现 0 次/多次的提示，让它自己纠正。

**第四，改完必须验证。** 改完不跑测试，等于没改。`run_command` 的输出（退出码 + stdout + stderr）会作为观察结果回到上下文，模型看到 `# pass 2` 才算真正完成；看到 `# fail 1` 就继续修。

## 流式打印与执行控制

最后一块是“体感”和安全阀。

**流式打印**：调用模型时加 `stream: true`，模型吐一个字咱们打一个字，用户不用盯着黑屏干等。工具调用的参数是分片返回的，需要按 `index` 把 `name` 和 `arguments` 拼完整，等流结束后再统一执行。

**预算与终止**：MiniCode 的 `Budget` 保留步数（默认 12）和 Token（默认 8 万）两个硬上限；加上一条**重复动作检测**：同一工具 + 同一参数出现第 3 次，立刻以 `loop_detected` 停止。4.8 还会给它加上费用、超时、取消和更细的恢复逻辑。

## 核心代码

先更新 `agent/llm.ts`，把返回值统一成咱们自己的 `LLMResponse`，这样流式和非流式、工具调用分片拼装都收口在一处：

```ts
// agent/llm.ts —— v1：统一返回 LLMResponse，支持流式打印与工具调用分片拼装
import "dotenv/config";
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY ?? "sk-placeholder",
  baseURL: "https://api.deepseek.com",
});
export const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  estimated?: boolean;
}

// 统一后的工具调用结构：分片拼装完整后再交给 Runtime
export class ToolCall {
  id: string;
  name: string;
  arguments: string;

  constructor(id: string, name: string, argumentsText: string) {
    this.id = id;
    this.name = name;
    this.arguments = argumentsText;
  }

  // 转回接口要求的 tool_calls 结构，写回 assistant 消息时用
  toDict(): OpenAI.Chat.ChatCompletionMessageFunctionToolCall {
    return {
      id: this.id,
      type: "function",
      function: { name: this.name, arguments: this.arguments },
    };
  }
}

export interface LLMResponse {
  content: string;
  toolCalls: ToolCall[];
  usage: ChatUsage;
}

// 接口没返回 usage 时的兜底估算：粗略按 2 字符 ≈ 1 Token
function estimateUsage(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  content: string,
): ChatUsage {
  const promptChars = JSON.stringify(messages).length;
  return {
    prompt_tokens: Math.floor(promptChars / 2),
    completion_tokens: Math.max(1, Math.floor(content.length / 2)),
    estimated: true,
  };
}

export async function chatStream(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools?: OpenAI.Chat.ChatCompletionTool[],
): Promise<LLMResponse> {
  const stream = await client.chat.completions.create({
    model: MODEL,
    messages,
    temperature: 0,
    stream: true,
    stream_options: { include_usage: true }, // 最后一块会带 usage
    ...(tools && tools.length > 0 ? { tools } : {}),
  });

  const contentParts: string[] = [];
  const slots = new Map<number, { id: string; name: string; argsText: string }>();
  let usage: ChatUsage | null = null;

  for await (const chunk of stream) {
    if (chunk.usage) {
      usage = {
        prompt_tokens: chunk.usage.prompt_tokens ?? 0,
        completion_tokens: chunk.usage.completion_tokens ?? 0,
      };
    }
    if (!chunk.choices || chunk.choices.length === 0) {
      continue;
    }
    const delta = chunk.choices[0].delta;
    if (delta?.content) {
      // 文本增量实时打印
      contentParts.push(delta.content);
      process.stdout.write(delta.content);
    }
    for (const tc of delta?.tool_calls ?? []) {
      // 工具调用参数是分片到达的，按 index 拼到同一个槽位
      const slot = slots.get(tc.index) ?? { id: "", name: "", argsText: "" };
      if (tc.id) {
        slot.id = tc.id;
      }
      if (tc.function?.name) {
        slot.name += tc.function.name;
      }
      if (tc.function?.arguments) {
        slot.argsText += tc.function.arguments;
      }
      slots.set(tc.index, slot);
    }
  }

  const content = contentParts.join("");
  const toolCalls = [...slots.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, s]) => new ToolCall(s.id || `call_${idx}`, s.name, s.argsText || "{}"));
  return {
    content,
    toolCalls,
    usage: usage ?? estimateUsage(messages, content),
  };
}
```

接着在 `agent/tools.ts` 末尾追加四个工具（只读那三个和前文的 `ToolRegistry`、`safePath` 保持不变）：

```ts
// agent/tools.ts（4.7 追加部分）
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const ALLOWED_COMMAND_PATTERNS: RegExp[] = [
  /^npx\s+tsx\s+--test\b/,
  /^npx\s+tsx\s+[\w./-]+\.test\.ts$/,
  /^npx\s+tsc\s+--noEmit\b/,
  /^node\s+--test\b/,
];
export const MAX_PATCH_BYTES = 200_000;
export const MAX_CMD_OUTPUT = 4000;
export const COMMAND_TIMEOUT = 60; // 单位：秒

// 4.8 会传入真正的终端确认回调；这里约定成“问一句，回答 true / false”
export type ApproveFn = (kind: string, detail: string) => boolean | Promise<boolean>;

export function buildFullRegistry(workspace: string, approve?: ApproveFn): ToolRegistry {
  // 只读工具 + 计划工具 + 写工具 + 受控命令执行
  const root = path.resolve(workspace);
  const registry = buildReadonlyRegistry(root);
  const ask = approve ?? (() => true); // 4.7 默认放行；4.8 换成人工确认回调
  let todos: Array<Record<string, any>> = [];

  function todoWrite(args: Record<string, any>): string {
    const items = args["items"];
    if (!Array.isArray(items) || items.length === 0) {
      return "ERROR: items 必须是非空列表";
    }
    for (const item of items as Array<Record<string, any>>) {
      if (!["pending", "in_progress", "done"].includes(String(item["status"]))) {
        return `ERROR: 非法状态 ${item["status"]}`;
      }
    }
    todos = items as Array<Record<string, any>>;
    const marks: Record<string, string> = { done: "x", in_progress: ">", pending: " " };
    const lines = todos.map((i) => `[${marks[String(i["status"])]}] ${i["id"]}. ${i["title"]}`);
    return "当前计划已更新:\n" + lines.join("\n");
  }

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
    if (statSync(abs).size > MAX_PATCH_BYTES) {
      return "ERROR: 文件过大，不适合用 apply_patch，请改用更精确的小文件修改";
    }
    const text = readFileSync(abs, "utf-8");
    const count = text.split(oldText).length - 1;
    if (count !== 1) {
      return (
        `ERROR: old 片段在 ${args["path"]} 中出现 ${count} 次，必须恰好出现 1 次。` +
        "请用 read_file 读取更多上下文后，逐字复制连续多行（不要带行号）。"
      );
    }
    if (!(await ask("apply_patch", `${args["path"]}\n--- old\n${oldText}\n+++ new\n${newText}`))) {
      return "已拒绝: 用户未确认本次修改";
    }
    // 只有恰好一处命中，替换第一处即可
    const lineNo = text.slice(0, text.indexOf(oldText)).split("\n").length;
    writeFileSync(abs, text.replace(oldText, newText), "utf-8");
    return `补丁已应用: ${args["path"]} 第 ${lineNo} 行更新（${oldText.length} 字符 -> ${newText.length} 字符）`;
  }

  async function writeFileCmd(args: Record<string, any>): Promise<string> {
    const abs = safePath(root, String(args["path"] ?? ""));
    const content = String(args["content"] ?? "");
    const action = existsSync(abs) ? "覆盖已有文件" : "新建文件";
    if (!(await ask("write_file", `${args["path"]}（${action}，约 ${content.length} 字符）`))) {
      return "已拒绝: 用户未确认本次写入";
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
    if (!(await ask("run_command", command))) {
      return "已拒绝: 用户未确认执行命令";
    }
    const proc = spawnSync(command, {
      shell: true,
      cwd: root,
      encoding: "utf-8",
      timeout: COMMAND_TIMEOUT * 1000, // spawnSync 的 timeout 单位是毫秒
    });
    if (proc.error && (proc.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      return `ERROR: 命令执行超时（>${COMMAND_TIMEOUT}s）: ${command}`;
    }
    let output = `${proc.stdout ?? ""}${proc.stderr ?? ""}`.trim();
    if (output.length > MAX_CMD_OUTPUT) {
      output = output.slice(0, MAX_CMD_OUTPUT) + "\n... [输出已截断]";
    }
    return `退出码: ${proc.status ?? -1}\n${output || "(无输出)"}`;
  }

  registry.register({
    name: "todo_write",
    description: "创建或更新任务计划清单。开始任务时先列出 3~6 步，每完成一步立即全量更新状态。",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "integer" },
              title: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "done"] },
            },
            required: ["id", "title", "status"],
          },
        },
      },
      required: ["items"],
    },
    func: todoWrite,
    risk: "plan",
  });
  registry.register({
    name: "apply_patch",
    description:
      "对已有文件做精确文本替换：old 必须与文件中某段内容完全一致且只出现一次，new 为替换后的内容。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old: { type: "string" },
        new: { type: "string" },
      },
      required: ["path", "old", "new"],
    },
    func: applyPatch,
    risk: "write",
  });
  registry.register({
    name: "write_file",
    description:
      "写入整个文件，仅用于新建文件或确需整体重写的场景；修改已有文件请优先用 apply_patch。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
    func: writeFileCmd,
    risk: "write",
  });
  registry.register({
    name: "run_command",
    description: "在工作区执行白名单内的命令，用于运行测试（npx tsx --test ...）或类型检查。",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
    func: runCommandCmd,
    risk: "exec",
  });
  return registry;
}
```

然后是改造后的 `agent/runtime.ts`：

```ts
// agent/runtime.ts —— v1：ReAct + todo + 上下文压缩 + 预算 + 重复检测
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
}

export class Budget {
  maxSteps: number;
  maxTokens: number;
  stepsUsed = 0;
  tokensUsed = 0;

  constructor(options: BudgetOptions = {}) {
    this.maxSteps = options.maxSteps ?? 12;
    this.maxTokens = options.maxTokens ?? 80_000;
  }

  exceeded(): string | null {
    if (this.stepsUsed >= this.maxSteps) {
      return "max_steps";
    }
    if (this.tokensUsed >= this.maxTokens) {
      return "max_tokens";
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

export async function runAgent(
  task: string,
  registry: ToolRegistry,
  budget: Budget = new Budget(),
): Promise<AgentState> {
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

    console.log(`\n[step ${state.step}] ---- 模型思考 ----`);
    const resp = await chatStream(state.messages, registry.schemas());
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

      console.log(`\n[step ${state.step}] 工具调用: ${call.name}(${call.arguments})`);
      const result = await registry.run(call.name, call.arguments);
      const preview = result.slice(0, 400).replace(/\n/g, " | ");
      console.log(`[step ${state.step}] 工具结果: ${preview}`);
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

`main.ts` 只需要改两行：把 `buildReadonlyRegistry` 换成 `buildFullRegistry`，预算改用 `new Budget({ maxSteps, maxTokens })`。为了完整起见，改完的入口长这样：

```ts
// main.ts —— MiniCode 入口（v1：可读写）
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { Budget, runAgent } from "./agent/runtime";
import { buildFullRegistry } from "./agent/tools";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    workspace: { type: "string", default: process.env.MINICODE_WORKSPACE ?? "./workspace" },
    "max-steps": { type: "string", default: "12" },
    "max-tokens": { type: "string", default: "80000" },
  },
});

const task = positionals[0];
if (!task) {
  console.error('用法: npx tsx main.ts "<任务>" [--max-steps 12] [--max-tokens 80000]');
  process.exit(1);
}

const workspace = path.resolve(String(values.workspace));
if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
  console.error(`工作区不存在: ${workspace}`);
  process.exit(1);
}

const registry = buildFullRegistry(workspace); // 4.7 默认自动放行；4.8 改为交互确认
const budget = new Budget({
  maxSteps: Number(values["max-steps"]),
  maxTokens: Number(values["max-tokens"]),
});
const state = await runAgent(task, registry, budget);

console.log("\n===== 回答 =====");
console.log(state.answer);
console.log(
  `\n状态: ${state.status} | 停止原因: ${state.stopReason} | ` +
    `步数: ${state.step} | Token: ${budget.tokensUsed}`,
);
```

## 完整跑一次：修复 finalPrice 的 bug

```bash
npx tsx main.ts "pricing.ts 里 finalPrice 算错了，先看代码和测试，修复它并跑通测试"
```

一次正常的运行 trace 长这样（模型措辞会有差异，流程基本一致）：

```text
[step 1] ---- 模型思考 ----
先看看项目结构和计划。
[step 1] 工具调用: todo_write({"items": [
  {"id": 1, "title": "阅读 pricing.ts 与 pricing.test.ts，定位折扣计算问题", "status": "in_progress"},
  {"id": 2, "title": "用 apply_patch 修复 finalPrice 的计算逻辑", "status": "pending"},
  {"id": 3, "title": "运行测试验证通过", "status": "pending"}]})
[step 1] 工具结果: 当前计划已更新: | [>] 1. 阅读 pricing.ts 与 pricing.test.ts，定位折扣计算问题 | [ ] 2. ...

[step 2] ---- 模型思考 ----
先读两个文件确认问题。
[step 2] 工具调用: read_file({"path": "todo-cli/pricing.ts"})
[step 2] 工具结果: 文件 todo-cli/pricing.ts（共 8 行，显示 1-8 行） |    1: // 订单金额计算小模块 ...
[step 2] 工具调用: read_file({"path": "todo-cli/pricing.test.ts"})
[step 2] 工具结果: 文件 todo-cli/pricing.test.ts（共 14 行...） |    6:   assert.equal(finalPrice(100, 0.1), 90); ...

[step 3] ---- 模型思考 ----
discount 是折扣率，应该是 amount * (1 - discount)。更新计划并打补丁。
[step 3] 工具调用: todo_write({"items": [
  {"id": 1, "title": "...", "status": "done"},
  {"id": 2, "title": "用 apply_patch 修复 finalPrice 的计算逻辑", "status": "in_progress"},
  {"id": 3, "title": "运行测试验证通过", "status": "pending"}]})
[step 3] 工具调用: apply_patch({"path": "todo-cli/pricing.ts",
  "old": "  return Math.round((amount - discount) * 100) / 100;",
  "new": "  return Math.round(amount * (1 - discount) * 100) / 100;"})
[step 3] 工具结果: 补丁已应用: todo-cli/pricing.ts 第 7 行更新（53 字符 -> 57 字符）

[step 4] ---- 模型思考 ----
[step 4] 工具调用: run_command({"command": "npx tsx --test todo-cli/pricing.test.ts"})
[step 4] 工具结果: 退出码: 0 | TAP version 13 | ok 1 - 按折扣率计算最终价格 | ok 2 - 非法折扣率应当抛错 | # pass 2 | # fail 0

[step 5] ---- 模型思考 ----
已修复 todo-cli/pricing.ts 中的 finalPrice：折扣率应按比例扣减，改为 amount * (1 - discount)。
已运行测试，2 项全部通过。
[step 5] 工具调用: todo_write({"items": [
  {"id": 1, "title": "...", "status": "done"},
  {"id": 2, "title": "...", "status": "done"},
  {"id": 3, "title": "运行测试验证通过", "status": "done"}]})

===== 回答 =====
已修复 todo-cli/pricing.ts 中的 finalPrice：...
状态: DONE | 停止原因: final_answer | 步数: 6 | Token: 5230
```

你可以故意把任务改难一点，比如“把 finalPrice 的折扣校验改成接受 0~100 的百分数”，看模型会不会先读测试、改函数、同步改测试，再看它有没有把 todo 每一步都勾掉。

## 常见坑

**坑一：流式拿不到 usage 就按 0 算。** 那样 Token 预算形同虚设。代码里的 `estimateUsage` 是兜底，宁可估高不要记 0。

**坑二：工具调用分片没按 `index` 合并。** 模型一次并行调两个工具时，两个调用的参数片段会交错到达，直接 push 会把参数拼串。必须用 `index` 做槽位。

**坑三：`read_file` 的行号被模型复制进了 `old`。** 表现是补丁反复报“old 出现 0 次”。别在代码里帮它偷偷去行号，让错误信息里带清楚提示，模型第二次通常能改对——这也是“观察结果驱动修正”的一部分。

**坑四：`trimContext` 把 `assistant` 的 tool_calls 也删了。** 只压缩 `tool` 消息内容，保留所有 assistant 消息，否则会出现 `tool_call_id` 找不到对应调用，接口直接报 400。

**坑五：允许模型直接 `write_file` 覆盖已有文件。** 整文件重写一次，原本没问题的代码可能被它“顺手重构”掉。提示里写清优先 `apply_patch`，`write_file` 只用来新建文件。

**坑六：以为白名单够安全了。** 4.7 的 `ask` 默认全部放行，只是方便你先跑通。真到用的时候，写文件和跑命令必须经过人，这就是下一节要补的。

## 本节小结

1. 从只读到能改，核心是四件事：系统提示写清工作纪律、工具补齐计划与写操作、上下文漏斗式组织、执行控制兜底。
2. 系统提示是行为准则：先 todo_write 列计划、先读后改、apply_patch 小步 diff、改完必须跑测试、不编造输出。
3. 上下文按“目录树 → 搜索 → 文件片段”逐层收敛，并用 `trimContext` 压缩较早的工具结果，只保留所有 assistant 消息。
4. `apply_patch` 的“唯一匹配”是安全网，old 出现 0 次或多次都必须报错重来；改完用 `run_command` 跑白名单内的测试完成闭环。
5. 流式打印注意按 index 拼装工具调用分片；预算、重复检测这些刹车要在循环里，而不是写在文档里。
