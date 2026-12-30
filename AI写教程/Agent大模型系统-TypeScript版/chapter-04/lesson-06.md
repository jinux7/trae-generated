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

假设你本地有个小项目 `todo-cli`，里面有 `pricing.ts`，写了一个打折函数，还配了测试。测试跑不过，你想让 MiniCode 帮你修：

```bash
cd minicode
npx tsx main.ts "pricing.ts 里的 finalPrice 算错了，先看代码和测试，修复它并跑通测试"
```

一个最终版的 MiniCode 会这样干活（这是咱们 4.8 会跑出来的形态，先混个脸熟）：

```text
[计划] 1. 阅读 pricing.ts 和 pricing.test.ts，定位问题
        2. 修改 finalPrice 的计算逻辑
        3. 运行测试验证修复
[step 1] 思考: 先列目录、再读两个文件。
[step 1] 工具: list_files({"path": "todo-cli"})
[step 1] 观察: todo-cli/README.md  (86B) | todo-cli/pricing.ts  (243B) | todo-cli/pricing.test.ts  (312B)
[step 2] 工具: read_file({"path": "todo-cli/pricing.ts"})
[step 2] 观察:    7:   return Math.round((amount - discount) * 100) / 100;
[step 3] 工具: read_file({"path": "todo-cli/pricing.test.ts"})
[step 3] 观察:    6:   assert.equal(finalPrice(100, 0.1), 90);
[step 4] 思考: discount 是折扣率，应该用 amount * (1 - discount)。
[step 4] 工具: apply_patch({"path": "todo-cli/pricing.ts",
             "old": "  return Math.round((amount - discount) * 100) / 100;",
             "new": "  return Math.round(amount * (1 - discount) * 100) / 100;"})
[step 4] 观察: 补丁已应用: todo-cli/pricing.ts 第 7 行更新（53 字符 -> 57 字符）
[step 5] 工具: run_command({"command": "npx tsx --test todo-cli/pricing.test.ts"})
[step 5] 观察: 退出码: 0 | TAP version 13 | ok 1 - 按折扣率计算最终价格 | ok 2 - 非法折扣率应当抛错 | # pass 2 | # fail 0
[step 6] 回答: 已修复 pricing.ts 中 finalPrice 的折扣计算错误，改为 amount * (1 - discount)，测试 2 项全部通过。
```

你看这个流程：看目录 → 读代码 → 读测试 → 定位 → 打补丁 → 跑测试 → 汇报。每一步都对应咱们前面讲过的概念：ReAct 循环是骨架，todo 是计划，预算是刹车，测试结果是校验，补丁之前还有人工确认。

## 需求与边界：先想清楚“不许它干什么”

写编程 Agent 最容易犯的错，是上来就猛加能力：能改文件、能跑命令、还能联网……然后某一天它把你的主分支删了。

动手前，先把边界写死：

| 边界 | 具体要求 | 实现手段 |
| --- | --- | --- |
| 只操作工作区 | 所有路径必须在指定 workspace 内 | 路径规范化后校验前缀，拒绝绝对路径和 `..` 越界 |
| 写操作可控 | 默认只读；写文件、改补丁、跑命令要分级 | 工具带风险等级，写/执行类先预览再由用户确认 |
| 命令白名单 | 只允许测试、类型检查等只读或可预期的命令 | 正则/前缀白名单 + 危险命令黑名单 + 超时 |
| 资源有上限 | 单文件大小、读取行数、命令时长、总步数、总 Token | Runtime 预算 + 工具内部截断 + `spawnSync` 超时 |
| 过程可回溯 | 每一步的思考、工具、参数、结果、耗时都有记录 | 结构化 trace 落盘成 JSON |

**为什么只读模式值得单独做一版？** 两个原因。一是它实现了“理解代码库”这件事的全部核心：列目录、读文件、搜文本；没有写操作，你可以放心大胆地让它对着任何仓库跑，先建立体感。二是它是后续加写操作的地基——路径沙箱、工具注册表、循环、trace 都在只读版里定型了，后面只是往里添工具。

## 工具清单：先设计，再实现

一个编程 Agent 的工具不需要多，六个就够用一辈子：

| 工具 | 作用 | 风险等级 | 从哪一节引入 |
| --- | --- | --- | --- |
| `list_files` | 列出工作区内的文件（带大小，忽略 `.git`、`node_modules` 等） | 只读 | 4.6 |
| `read_file` | 按行号读取文件片段，单次有行数和字符上限 | 只读 | 4.6 |
| `search_text` | 在工作区内搜索关键字，返回 `路径:行号: 内容` | 只读 | 4.6 |
| `write_file` | 覆盖写入整个文件（只用于新建或整文件重写） | 写 | 4.7 |
| `apply_patch` | 用 `old → new` 的精确替换做小改动，支持 diff 预览 | 写 | 4.7 |
| `run_command` | 执行白名单内的命令（`npx tsx --test`、`npx tsc --noEmit` 等），带超时 | 执行 | 4.7/4.8 |

注意 `write_file` 和 `apply_patch` 是两种不同粒度的修改方式。为什么不只用 `write_file`？因为让模型把整个文件重新吐一遍，既贵又容易改坏没碰过的代码；`apply_patch` 只改那几行，失败影响面小，也方便人工审 diff。这就像你给同事提 PR，大家更愿意看小改动。

`run_command` 是风险最高的工具，它让 Agent 能验证自己改得对不对（跑测试），也能闯祸（删文件、装奇怪的包）。所以它必须配白名单和超时，4.8 还会把危险命令的确认机制补上。

## 项目结构

最终版的目录长这样（4.6 先搭出前四个和示例工作区）：

```text
minicode/
├── main.ts                  # 命令行入口：参数解析、启动 Agent
├── agent/
│   ├── llm.ts               # DeepSeek 客户端封装 + usage 统计
│   ├── tools.ts             # 工具定义、路径沙箱、风险等级
│   ├── runtime.ts           # Budget、AgentState、runAgent 主循环
│   ├── prompts.ts           # 系统提示词（4.7 拆出来）
│   └── patch.ts             # diff 预览与补丁应用（4.7/4.8）
├── traces/                  # 每次运行的 trace JSON（4.8）
└── workspace/
    └── todo-cli/            # 示例待修项目
        ├── README.md
        ├── pricing.ts
        └── pricing.test.ts
```

配置只用一个环境变量：

```bash
export DEEPSEEK_API_KEY="你的 key"
# 可选：export DEEPSEEK_MODEL="deepseek-chat"
# 可选：export MINICODE_WORKSPACE="./workspace"
```

Windows PowerShell 里第一行写成 `$env:DEEPSEEK_API_KEY="你的 key"`。

依赖只有 `openai` 和 `dotenv`，加上开发依赖 `tsx`、`typescript`、`@types/node`；示例项目的测试直接跑 Node 内置的 `node:test`，不需要额外测试框架。

```bash
mkdir minicode; cd minicode
mkdir agent, workspace/todo-cli, traces
npm init -y                     # 记得在 package.json 里加 "type": "module"
npm install openai dotenv
npm install -D tsx typescript @types/node
```

示例项目 `workspace/todo-cli` 咱们放一个故意写错的小函数，后面三节都拿它练手。

`workspace/todo-cli/pricing.ts`：

```ts
// 订单金额计算小模块
export function finalPrice(amount: number, discount: number): number {
  // discount 是折扣率：0.1 表示减价 10%
  if (!(discount >= 0 && discount <= 1)) {
    throw new RangeError("discount 必须在 0 到 1 之间");
  }
  return Math.round((amount - discount) * 100) / 100; // BUG: 折扣率不该直接相减
}
```

`workspace/todo-cli/pricing.test.ts`：

```ts
// 用 Node 内置测试运行器：npx tsx --test todo-cli/pricing.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";

import { finalPrice } from "./pricing";

test("按折扣率计算最终价格", () => {
  assert.equal(finalPrice(100, 0.1), 90);
  assert.equal(finalPrice(200, 0.25), 150);
});

test("非法折扣率应当抛错", () => {
  assert.throws(() => finalPrice(100, 1.5), RangeError);
});
```

## 最小可运行版本：只读版 MiniCode

先写 `agent/llm.ts`，把模型调用固定成一个函数，后面所有地方都用它：

```ts
// agent/llm.ts —— DeepSeek 客户端封装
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
}

export interface ChatResult {
  message: OpenAI.Chat.ChatCompletionMessage;
  usage: ChatUsage; // usage 里至少有 prompt_tokens / completion_tokens
}

// 只保留函数型工具调用（本章接的都是 function 工具）
export function functionToolCalls(
  msg: OpenAI.Chat.ChatCompletionMessage,
): OpenAI.Chat.ChatCompletionMessageFunctionToolCall[] {
  return (msg.tool_calls ?? []).filter(
    (c): c is OpenAI.Chat.ChatCompletionMessageFunctionToolCall => c.type === "function",
  );
}

export async function chat(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools?: OpenAI.Chat.ChatCompletionTool[],
): Promise<ChatResult> {
  const resp = await client.chat.completions.create({
    model: MODEL,
    messages,
    temperature: 0,
    ...(tools && tools.length > 0 ? { tools } : {}),
  });
  const usage = resp.usage;
  return {
    message: resp.choices[0].message,
    usage: {
      prompt_tokens: usage?.prompt_tokens ?? 0,
      completion_tokens: usage?.completion_tokens ?? 0,
    },
  };
}
```

接着是 `agent/tools.ts`。这里最关键的不是三个工具本身，而是 `safePath` 这个**路径沙箱**——后面所有读写工具都必须过它这一关：

```ts
// agent/tools.ts —— v0：只读工具 + 路径沙箱
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type OpenAI from "openai";

export const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".next", ".idea", "coverage"]);
export const MAX_FILE_BYTES = 512_000;
export const MAX_READ_CHARS = 8000;

export type ToolRisk = "read" | "plan" | "write" | "exec";

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  func: (args: Record<string, any>) => string | Promise<string>;
  risk: ToolRisk; // read / plan / write / exec
}

export class ToolRegistry {
  readonly workspace: string;
  private tools = new Map<string, Tool>();

  constructor(workspace: string) {
    this.workspace = path.resolve(workspace);
  }

  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
  }

  schemas(): OpenAI.Chat.ChatCompletionTool[] {
    return [...this.tools.values()].map((t) => ({
      type: "function" as const,
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }

  // run 是异步的：4.8 的确认回调需要 await 用户输入
  async run(name: string, argumentsText: string): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) {
      return `ERROR: 未知工具 ${name}`;
    }
    let args: Record<string, any>;
    try {
      args = JSON.parse(argumentsText || "{}");
    } catch (exc) {
      return `ERROR: 参数不是合法 JSON: ${(exc as Error).message}`;
    }
    try {
      return await tool.func(args);
    } catch (exc) {
      const err = exc as Error;
      return `ERROR: ${err.name}: ${err.message}`;
    }
  }
}

// 把相对路径限制在 workspace 内，越界直接报错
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
  return target;
}

// 统一用 POSIX 风格展示相对路径，跨平台输出一致
function toRel(workspace: string, absPath: string): string {
  return path.relative(workspace, absPath).split(path.sep).join("/");
}

export function buildReadonlyRegistry(workspace: string): ToolRegistry {
  const root = path.resolve(workspace);
  const registry = new ToolRegistry(root);

  function listFiles(args: Record<string, any>): string {
    const base = safePath(root, String(args["path"] ?? "."));
    if (!existsSync(base) || !statSync(base).isDirectory()) {
      return `ERROR: 目录不存在: ${args["path"]}`;
    }
    const depth = Math.max(1, Number(args["depth"] ?? 3));
    const level0 = path.relative(root, base).split(path.sep).filter(Boolean).length;
    const lines: string[] = [];

    // 返回 false 表示已经攒够 300 条，提前收工
    const walk = (dir: string, level: number): boolean => {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name) || level >= depth) {
            continue;
          }
          if (!walk(abs, level + 1)) {
            return false;
          }
        } else if (entry.isFile()) {
          let size: number;
          try {
            size = statSync(abs).size;
          } catch {
            continue;
          }
          lines.push(`${toRel(root, abs)}  (${size}B)`);
          if (lines.length >= 300) {
            return false;
          }
        }
      }
      return true;
    };

    if (!walk(base, level0)) {
      return lines.join("\n") + "\n... [文件过多，已截断]";
    }
    return lines.length > 0 ? lines.join("\n") : "(空目录)";
  }

  function readFileCmd(args: Record<string, any>): string {
    const abs = safePath(root, String(args["path"] ?? ""));
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      return `ERROR: 文件不存在: ${args["path"]}`;
    }
    if (statSync(abs).size > MAX_FILE_BYTES) {
      return `ERROR: 文件超过 ${MAX_FILE_BYTES} 字节，请用 search_text 定位后按行读取`;
    }
    let text: string;
    try {
      text = readFileSync(abs, "utf-8");
    } catch (exc) {
      return `ERROR: 文件读取失败: ${(exc as Error).message}`;
    }
    if (text.includes("\u0000")) {
      return "ERROR: 疑似二进制文件，跳过";
    }
    const lines = text.split(/\r?\n/);
    const start = Math.max(1, Number(args["start_line"] ?? 1));
    const end = Math.min(lines.length, Number(args["end_line"] ?? start + 199));
    if (start > lines.length) {
      return `ERROR: start_line=${start} 超过文件总行数 ${lines.length}`;
    }
    const numbered: string[] = [];
    for (let i = start; i <= end; i++) {
      numbered.push(`${String(i).padStart(4)}: ${lines[i - 1]}`);
    }
    let body = numbered.join("\n");
    if (body.length > MAX_READ_CHARS) {
      body = body.slice(0, MAX_READ_CHARS) + "\n... [内容过长，已截断]";
    }
    return `文件 ${args["path"]}（共 ${lines.length} 行，显示 ${start}-${end} 行）\n${body}`;
  }

  function searchText(args: Record<string, any>): string {
    const query = String(args["query"] ?? "").trim();
    if (!query) {
      return "ERROR: query 不能为空";
    }
    const base = safePath(root, String(args["path"] ?? "."));
    const needle = query.toLowerCase();
    const hits: string[] = [];

    const walk = (dir: string): boolean => {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) {
            continue;
          }
          if (!walk(abs)) {
            return false;
          }
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        let text: string;
        try {
          if (statSync(abs).size > MAX_FILE_BYTES) {
            continue;
          }
          text = readFileSync(abs, "utf-8");
        } catch {
          continue;
        }
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            hits.push(`${toRel(root, abs)}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
            if (hits.length >= 50) {
              return false;
            }
          }
        }
      }
      return true;
    };

    const finished = walk(base);
    if (hits.length === 0) {
      return "没有找到匹配内容。";
    }
    return hits.join("\n") + (finished ? "" : "\n... [命中过多，已截断]");
  }

  registry.register({
    name: "list_files",
    description: "列出工作区内的文件路径和大小，自动忽略 .git、node_modules 等目录。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对工作区的目录，默认 ." },
        depth: { type: "integer", description: "遍历深度，默认 3" },
      },
    },
    func: listFiles,
    risk: "read",
  });
  registry.register({
    name: "read_file",
    description: "按行号读取文本文件内容，一次最多 200 行。修改文件前必须先读。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对工作区的文件路径" },
        start_line: { type: "integer", description: "起始行，从 1 开始" },
        end_line: { type: "integer", description: "结束行（含）" },
      },
      required: ["path"],
    },
    func: readFileCmd,
    risk: "read",
  });
  registry.register({
    name: "search_text",
    description: "在工作区文本文件中搜索关键字（不区分大小写），返回 路径:行号: 内容。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "要搜索的关键字" },
        path: { type: "string", description: "限定目录，默认整个工作区" },
      },
      required: ["query"],
    },
    func: searchText,
    risk: "read",
  });
  return registry;
}
```

最后是只读版的主循环 `agent/runtime.ts` 和入口 `main.ts`：

```ts
// agent/runtime.ts —— v0：最小可运行循环（步数 + Token 预算）
import type OpenAI from "openai";

import { chat, functionToolCalls } from "./llm";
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
    this.maxSteps = options.maxSteps ?? 8;
    this.maxTokens = options.maxTokens ?? 40_000;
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

const SYSTEM_PROMPT = `你是 MiniCode，一个在本地工作区里工作的 AI 编程助手。
当前是只读模式：你只能查看文件，不能修改任何内容。
工作方式：
1. 先了解目录结构，再定位相关文件，最后读关键代码；
2. 每次调用工具前先用一句话说明目的；
3. 只依据你实际读到的代码回答，不要猜测不存在的文件；
4. 信息足够后直接给出结论，不要再调用工具。`;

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
    const { message, usage } = await chat(state.messages, registry.schemas());
    budget.tokensUsed += usage.prompt_tokens + usage.completion_tokens;

    const thought = (message.content ?? "").trim();
    const toolCalls = functionToolCalls(message);
    const assistantMsg: OpenAI.Chat.ChatCompletionAssistantMessageParam = {
      role: "assistant",
      content: message.content ?? "",
    };
    if (toolCalls.length > 0) {
      assistantMsg.tool_calls = toolCalls.map((c) => ({
        id: c.id,
        type: "function" as const,
        function: { name: c.function.name, arguments: c.function.arguments },
      }));
    }
    state.messages.push(assistantMsg);

    if (toolCalls.length === 0) {
      state.status = Status.DONE;
      state.stopReason = "final_answer";
      state.answer = thought;
      state.trace.push({ step: state.step, type: "final", content: thought });
      return state;
    }

    if (thought) {
      console.log(`[step ${state.step}] 思考: ${thought}`);
    }
    for (const call of toolCalls) {
      const argsText = call.function.arguments || "{}";
      const result = await registry.run(call.function.name, argsText);
      const preview = result.slice(0, 300).replace(/\n/g, " | ");
      console.log(`[step ${state.step}] 工具: ${call.function.name}(${argsText})`);
      console.log(`[step ${state.step}] 观察: ${preview}`);
      state.trace.push({
        step: state.step,
        type: "tool",
        name: call.function.name,
        args: argsText,
        result: result.slice(0, 2000),
      });
      state.messages.push({ role: "tool", tool_call_id: call.id, content: result.slice(0, 6000) });
    }
  }
}
```

```ts
// main.ts —— MiniCode 入口（v0：只读版）
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { Budget, runAgent } from "./agent/runtime";
import { buildReadonlyRegistry } from "./agent/tools";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    workspace: { type: "string", default: process.env.MINICODE_WORKSPACE ?? "./workspace" },
    "max-steps": { type: "string", default: "8" },
  },
});

const task = positionals[0];
if (!task) {
  console.error('用法: npx tsx main.ts "<任务>" [--workspace ./workspace] [--max-steps 8]');
  process.exit(1);
}

const workspace = path.resolve(String(values.workspace));
if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
  console.error(`工作区不存在: ${workspace}`);
  process.exit(1);
}

const registry = buildReadonlyRegistry(workspace);
const budget = new Budget({ maxSteps: Number(values["max-steps"]) });
const state = await runAgent(task, registry, budget);

console.log("\n===== 回答 =====");
console.log(state.answer);
const calls = state.trace.filter((item) => item.type === "tool").length;
console.log(`\n状态: ${state.status} | 步数: ${state.step} | 工具调用: ${calls}`);
```

运行看看吧：

```bash
npx tsx main.ts "看看 todo-cli 这个项目是做什么的，并找出 finalPrice 的实现位置和测试期望"
```

输出大概是这样：

```text
[step 1] 思考: 先看一下工作区结构，了解 todo-cli 里有哪些文件。
[step 1] 工具: list_files({"path": "todo-cli"})
[step 1] 观察: todo-cli/README.md  (86B) | todo-cli/pricing.ts  (243B) | todo-cli/pricing.test.ts  (312B)
[step 2] 思考: 直接读取定价模块和测试文件，定位 finalPrice。
[step 2] 工具: read_file({"path": "todo-cli/pricing.ts"})
[step 2] 观察: 文件 todo-cli/pricing.ts（共 8 行，显示 1-8 行） |    1: // 订单金额计算小模块 ...
[step 3] 思考: 再看测试文件确认期望行为。
[step 3] 工具: read_file({"path": "todo-cli/pricing.test.ts"})
[step 3] 观察: 文件 todo-cli/pricing.test.ts（共 14 行，显示 1-14 行） | ...
[step 4] 思考: 信息足够，整理结论。
===== 回答 =====
todo-cli 是一个订单金额计算小项目，核心函数是 pricing.ts 里的 finalPrice(amount, discount)……
=====
状态: DONE | 步数: 4 | 工具调用: 3
```

你可以再测试一下边界：把任务改成“读取 `../secret.txt`”，模型如果真去调 `read_file("../secret.txt")`，你会看到 `ERROR: Error: 路径越出工作区: ../secret.txt`。这就是沙箱在起作用——**不是靠提示词劝模型别乱来，而是代码根本不放行。**

## 看懂输出：三种典型异常，提前认脸

别光看“回答对不对”，跑完只读版之后，重点盯一下中间过程，有三种现象最值得注意：

**第一种，模型没调用任何工具，直接开口回答。** 比如任务让它找 `finalPrice`，它张口就是“在 pricing.ts 第 7 行”。十有八九是编的——它根本没读过这个文件。这说明系统提示里“只依据实际读到的代码回答”约束不够硬，或者工具描述太模糊，模型觉得没必要查。后面 4.8 的吹牛校验就是专门拦这种的。

**第二种，模型一口气把目录里所有文件全读一遍。** 十个文件读八个，上下文直接膨胀，Token 哗哗地走，而且读到后面它可能已经忘了开头看的是什么。这时候要去检查提示词和工具描述：是不是没告诉它“先 list、再 search、最后读片段”，是不是 `read_file` 没限制一次的行数。

**第三种，模型一直在列目录或搜关键字，迟迟不读文件。** 表现是步数用完、状态 `FAILED`，最终答案却说“未能完成”。这一般是工具返回的信息太粗（比如目录很深却只看到一层），或者提示词里的“信息足够后直接给结论”没写清楚。看 trace 里每次调用的参数和结果长度，很容易判断是卡在“看不清”还是“不敢停”。

这三种现象，本质上分属提示词、上下文组织、终止条件三块，正好就是下一节要动手改的地方。

## 常见坑

**坑一：工具 schema 写得太省。** `list_files` 只说“列文件”，模型可能每次都把整棵目录树读出来，几百个文件直接把上下文塞满。描述里写清忽略目录、深度、截断上限，模型调用时才会收敛。

**坑二：`read_file` 不返回行号。** 行号是后面 `apply_patch` 和定位 bug 的基础，也是模型汇报“第几行有问题”的依据。不返回行号，模型只能说“某一行”。

**坑三：用 `path.resolve()` 之前不做归一化。** 靠字符串 `startsWith` 判前缀，很容易被 `a/../..` 这种路径绕过：一定要先 `path.resolve()` 归一化，再判断相对路径是否以 `..` 开头。另外 `path.resolve()` 不会解析软链接，如果工作区里存在指向外部的软链接，还要用 `fs.realpathSync` 把真实路径解析出来再判一次。

**坑四：把 `search_text` 写成全磁盘搜索。** 一定从 `workspace` 出发，并且限制命中条数和文件大小，否则一次搜索就能卡死。

**坑五：现在就让模型随便 `run_command`。** 4.6 的只读版故意不提供命令执行。等 4.7 有了白名单和 4.8 有了确认机制，再放它出来。

## 本节小结

1. AI 编程 Agent 是检验 Agent 全部原理的最佳载体：多步循环、计划、工具副作用、校验、恢复，一个都不少。
2. MiniCode 的边界要先于功能定好：路径沙箱限制在工作区、默认只读、写操作分级确认、命令白名单与超时、全过程 trace 可回溯。
3. 工具先设计再实现，六个工具各司其职：`list_files` / `read_file` / `search_text` 只读，`write_file` / `apply_patch` 负责写，`run_command` 负责验证但风险最高。
4. `safePath` 是安全地基：拒绝绝对路径和 `~`，解析后的路径必须落在 workspace 内；工具报错统一返回 `ERROR:` 文本，而不是抛异常中断循环。
5. 本节完成了只读版 MiniCode：能看懂一个仓库、定位关键代码，下一步（4.7）才让它动手改代码。
