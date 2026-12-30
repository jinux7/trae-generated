# 8.3 Agent Workspace：复杂任务为何需要文件化上下文？
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

上一节咱们让 Deep Agent 写了份创作计划，你会发现它的行为和普通聊天机器人不太一样：它先去翻文件，然后把结果写进文件，最后才给你回话。

为什么要这么绕？直接把内容放在对话里不好吗？

这一节咱们就把“文件化上下文”这件事讲透：为什么长任务必须有一个工作区，工作区里该放什么、怎么命名、怎么防止 Agent 乱翻文件，最后手写一套最小的文件工具，自己感受一下。

## 上下文窗口的“尴尬”

先回忆一下模型是怎么“记住”东西的：它没有记忆，只有上下文窗口。你每一轮发给它的所有消息——系统提示、历史对话、工具返回——全都会重新喂进去一遍。它能看到什么，完全取决于这一次请求里塞了什么。

这就带来两个尴尬：

**第一个尴尬：窗口装不下。**

《雾港来信》做到第二章时，世界观 2000 字、三个角色卡各 800 字、第一章场景 JSON 6000 字、大纲 1500 字、审核报告 1000 字……这还没算中间过程里模型自己的推理和工具返回。一次性全塞进去，要么超限报错，要么模型开始“注意力涣散”——明明设定里有“林晚不吃海鱼”，写到第三个场景还是让她点了一份烤鱼。

**第二个尴尬：装下了也“记不稳”。**

就算你窗口够大，全塞进去了，效果也不一定好。有研究（比如 Chroma 的“context rot”实验）发现，上下文越长，模型对中间信息的利用能力越差。大家私下管这种状态叫“变笨区”。你塞进去的 6000 字第一章，模型可能只对开头和结尾敏感，中间那句关键伏笔直接当没看见。

所以咱们需要一个东西，把“大量信息”从上下文里挪出去，只保留“当前需要的那个索引”和“按需读取的能力”。

这个东西就是**工作区（Workspace）**。

## 文件即记忆：工作区到底是什么

一句话定义：

> **工作区是 Agent 的持久化外部记忆和产物仓库，它由文件系统、目录约定、文件契约三部分组成。**

拆开看：

- **文件系统**：真实磁盘上的一个目录（也可能是虚拟后端、对象存储、数据库），Agent 通过工具读写它；
- **目录约定**：什么东西放哪个目录，谁有权限写；
- **文件契约**：每个文件里长什么样，字段叫什么，什么算合格。

为什么是“文件”，而不是数据库、向量库、一条条消息？

因为文件有三个别的形态比不了的优点：

1. **可读**：你作为工程师，用记事本就能打开看，不用写查询语句；
2. **可 diff**：改前改后一对比，哪一行动了清清楚楚，天然适合做审查和回滚；
3. **可引用**：Subagent 委派任务时，你只要说“读 `world.md`，把结果写到 `characters/shen-zhou.md`”，双方就有共同语言，不用把内容再抄一遍。

这就是咱们上一节说的那句：**文件才是事实源，聊天记录只是过程。**

咱们对比一下两种做法：

| | 全部塞消息里 | 文件化工作区 |
| --- | --- | --- |
| 信息存放 | 对话历史，越滚越长 | 磁盘文件，按需读 |
| 一致性 | 模型“记得多少算多少” | 以文件当前内容为准 |
| 审查 | 翻聊天记录，靠肉眼 | 读文件、跑校验脚本 |
| 修改 | 重发一大段，容易覆盖对的 | `edit_file` 局部替换，有 diff |
| 委派 | 把上下文整段粘贴 | 给路径 + 验收标准 |
| 回滚 | 基本做不到 | 复制一份 revisions，随时回 |
| 成本 | 每轮都重算全部历史 token | 只读需要的文件 |

看最后一行：**上下文是要花钱的，而且是每轮都花。** 工作区不仅让 Agent 更稳，还直接省钱。

## 工作区里该有什么：四类文件

咱们把工作区里的文件分成四类，每一类有不同的职责。

### 第一类：规则与需求（人写给 Agent 看的）

- `AGENTS.md`：项目约定/工作规则，**常驻**加载。比如“所有产物用中文”“不知道就写待定”“不要改 brief.md”。
- `brief.md`：需求单，用户输入的结构化记录。它是“用户到底要什么”的唯一凭据，Agent 只能读不能改。
- `README.md`：给人看的项目说明。AGENTS.md 是给 Agent 的，README 是给同事的，不用混在一起。

注意 `AGENTS.md` 这个名字不是随便起的，它是目前编码 Agent 生态里通用的约定（https://agents.md/ ），Deep Agents 的 `memory: ["/AGENTS.md"]` 直接支持它。

### 第二类：设定与事实（创作类任务的“圣经”）

- `world.md`：世界观——地点、规则、时间线、关键道具。
- `characters/*.md`：角色卡，一个角色一个文件。
- `outline.md`：章节大纲、伏笔表、结局规划。
- `state/flags.json`：变量定义与结局条件。

这类文件的特点是：**它们是“对账”的依据**。审核角色时，Reviewer 会拿着 `characters/lin-wan.md` 去对剧情里的行为；校验分支时，校验脚本会拿着 `state/flags.json` 去对场景里的变量名。

### 第三类：产物（要交付的东西）

- `scenes/chapter-01.json`：结构化场景，唯一可信产物。
- `build/index.html`：构建出来的可玩版本。
- 以后还可以有 `scenes/chapter-02.json`……

产物类文件要遵守**契约**：字段固定、类型固定、能被脚本校验。这是 8.6 和 8.10 的重点。

### 第四类：过程留痕（出了问题好查）

- `reviews/`：审核报告。
- `revisions/`：返工历史，每次大改留一份。
- `notes/`：计划、草稿之类的临时文件。

过程留痕不是摆设。没有它，你遇到“第二章怎么把许伯写死了”这种问题，只能抓瞎；有了它，翻一眼 `revisions/`，就知道是哪一轮改坏的。

## 目录布局与命名约定

来，看完整的布局（跟 8.1 保持一致）：

```text
workspace/
├── AGENTS.md
├── brief.md
├── README.md
├── world.md
├── outline.md
├── state/
│   └── flags.json
├── characters/
│   ├── lin-wan.md
│   ├── shen-zhou.md
│   └── xu-bo.md
├── scenes/
│   ├── chapter-01.json
│   └── chapter-01.md          # 可选：给人看的可读稿
├── reviews/
│   └── chapter-01.review.json
├── revisions/
│   └── chapter-01.r1.json
├── notes/
│   └── plan.md
├── build/
│   └── index.html
└── skills/
    ├── interactive-narrative/SKILL.md
    └── character-consistency/SKILL.md
```

命名上定几个死规矩，能省很多事：

- **全小写 + 连字符**：`lin-wan.md`，别写 `林晚.md`，也别写 `LinWan.md`。文件名带中文在跨平台、URL 编码、命令行里都容易出幺蛾子。
- **章节编号两位数**：`chapter-01.json`、`chapter-02.json`，不要 `chapter-1`，排序会乱。
- **一个角色一个文件，文件名就是角色 ID**：角色卡里的 `id` 跟文件名一致，代码好做映射。
- **产物名带上章节号**：`chapter-01.review.json`，一眼知道审的是谁。
- **扩展名跟内容类型对齐**：结构化数据 `.json`，给人读的 `.md`，不要用 `.txt` 装 JSON。

再强调一遍 `AGENTS.md` 里该写什么、不该写什么：

**该写（常驻规则）：**

- 语言、编码、风格要求；
- 目录约定（什么放哪）；
- 硬性禁止事项（不许改 `brief.md`，不许删 `revisions/`）；
- 工作流程（先读后写，写完自检）。

**不该写（常驻规则里别放的）：**

- 具体某章剧情（太长了，应该放文件里，用的时候读）；
- 方法论细节（那是 Skill 的事，按需加载）；
- 临时任务（那是用户消息的事）。

一句话：**`AGENTS.md` 放“每次都该遵守的”，Skill 放“用到时才看的方法”，`world.md` 放“这个世界的事实”。**

## 路径隔离与安全：别让 Agent 把家拆了

给 Agent 文件权限，跟给一个实习生服务器账号一样，得先把围栏扎好。

最基础的一招叫**根目录约束**。Agent 传来的所有路径，都不能直接拼上去用，必须规范化之后再检查是不是还在根目录下面：

```ts
import path from "node:path";

const ROOT = path.resolve("workspace");

function safePath(relPath: string): string {
  // 去掉开头的斜杠，统一当作相对路径
  const p = path.resolve(ROOT, relPath.replace(/^\/+/, ""));
  if (p !== ROOT && !p.startsWith(ROOT + path.sep)) {
    throw new Error(`路径越界：${relPath}`);
  }
  return p;
}
```

这几行拦住的是 `../../.env`、`/etc/passwd`、`C:\Windows\...` 这类路径穿越。

再往上，还有几层可以加：

| 层级 | 做法 | 防什么 |
| --- | --- | --- |
| 路径规范化 | `path.resolve()` + 前缀判断（`startsWith(ROOT + path.sep)`） | 路径穿越 |
| 符号链接 | 解析后判断，必要时用 `fs.realpathSync()` 再确认一次 | 链接跳出去 |
| 读写分离 | 规则表控制哪些目录只读 | Agent 改坏输入文件 |
| 敏感文件 | `.env`、密钥、`.git` 显式 deny | 泄漏凭据 |
| 后端沙箱 | 沙箱后端跑 shell | 命令注入、误删 |

Deep Agents 里对应的是 `new FilesystemBackend({ rootDir, virtualMode: true })` 加上 `permissions: [...]`。权限规则是个数组，每条包含 `operations`（`"read"` / `"write"`）、`paths`（以 `/` 开头的 glob 模式）、`mode`（`"allow"` / `"deny"`，默认 allow），**从上往下匹配，先命中先生效**，没有命中默认允许。比如咱们可以这样写：

```ts
import { createDeepAgent, FilesystemBackend } from "deepagents";
import type { FilesystemPermission } from "deepagents";

const permissions: FilesystemPermission[] = [
  { operations: ["read", "write"], paths: ["/brief.md"], mode: "deny" },
  { operations: ["write"], paths: ["/revisions/**"], mode: "deny" },
  { operations: ["read", "write"], paths: ["/**"], mode: "allow" },
];

const agent = await createDeepAgent({
  model,
  backend: new FilesystemBackend({ rootDir: WORKSPACE, virtualMode: true }),
  permissions,
});
```

这段的意思是：`brief.md` 谁都别动；`revisions/` 只准看不准写（留痕文件由代码来维护）；其余路径允许读写。

PS：JS 版里没有 `FilesystemPermission` 这个类，每条规则就是普通对象，`FilesystemPermission` 只是一个类型（`import type { FilesystemPermission } from "deepagents"`）。当前 `deepagents@1.18` 的 `createDeepAgent` 已经原生支持 `permissions` 参数；字段或行为在不同小版本里可能略有调整，如果类型对不上，以 `node_modules/deepagents` 里的 `FilesystemPermission` 定义和官方文档为准。顺序很重要：**先 deny 敏感路径，再 allow 其余**，因为规则是“先命中先生效”，把所有 allow 写在前面会让后面的 deny 永远轮不到。

## 手写一套最小 Workspace 工具集

好，原理讲完了，咱们自己动手写一套。为什么手写？两个原因：一是能让你彻底明白“文件工具”到底是什么东西；二是有些老项目没上 Deep Agents，就是几十行 `tool(fn, { name, description, schema })` 自己搭的，你得看得懂。

咱们要写四个工具：`ws_ls`、`ws_read`、`ws_write`、`ws_edit`。放在 `app/workspace.ts` 里：

```ts
// app/workspace.ts
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { tool } from "@langchain/core/tools";
import { z } from "zod";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "workspace");

/** 把 Agent 给的相对路径规范成 ROOT 下的绝对路径，越界直接拒绝。 */
function safePath(relPath: string): string {
  const p = path.resolve(ROOT, relPath.replace(/^\/+/, ""));
  if (p !== ROOT && !p.startsWith(ROOT + path.sep)) {
    throw new Error(`路径越界，拒绝访问：${relPath}`);
  }
  return p;
}

export const wsLs = tool(
  async ({ path: relPath = "." }) => {
    const target = safePath(relPath);
    if (!fs.existsSync(target)) {
      return `[错误] 目录不存在：${relPath}`;
    }
    if (!fs.statSync(target).isDirectory()) {
      return `[错误] 不是目录：${relPath}`;
    }
    const rows: string[] = [];
    const names = fs.readdirSync(target).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      const item = path.join(target, name);
      // 统一用 POSIX 风格的正斜杠展示路径
      const rel = path.relative(ROOT, item).split(path.sep).join("/");
      if (fs.statSync(item).isDirectory()) {
        rows.push(`${rel}/`);
      } else {
        rows.push(`${rel}  (${fs.statSync(item).size} bytes)`);
      }
    }
    return rows.length > 0 ? rows.join("\n") : "（空目录）";
  },
  {
    name: "ws_ls",
    description: "列出工作区某个目录下的文件和子目录。path 用相对路径，默认根目录。",
    schema: z.object({
      path: z.string().default(".").describe("相对工作区根目录的目录路径，默认根目录"),
    }),
  },
);

export const wsRead = tool(
  async ({ path: relPath, offset = 0, limit = 200 }) => {
    const target = safePath(relPath);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return `[错误] 文件不存在：${relPath}`;
    }
    const lines = fs.readFileSync(target, "utf-8").split(/\r?\n/);
    const chunk = lines.slice(offset, offset + limit);
    const numbered = chunk.map((line, i) => `${String(i + offset + 1).padStart(4)} | ${line}`);
    const tail = offset + limit < lines.length ? `\n...（共 ${lines.length} 行，已截断）` : "";
    return numbered.join("\n") + tail;
  },
  {
    name: "ws_read",
    description: "读取工作区里的文本文件。offset 是起始行号（从 0 开始），limit 是最多读多少行。",
    schema: z.object({
      path: z.string().describe("相对工作区根目录的文件路径"),
      offset: z.number().int().default(0).describe("起始行号，从 0 开始"),
      limit: z.number().int().default(200).describe("最多读取多少行"),
    }),
  },
);

export const wsWrite = tool(
  async ({ path: relPath, content }) => {
    const target = safePath(relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
    return `已写入 ${relPath}，共 ${content.length} 字符。`;
  },
  {
    name: "ws_write",
    description: "把内容写入工作区文件（新建或覆盖）。父目录不存在会自动创建。",
    schema: z.object({
      path: z.string().describe("相对工作区根目录的文件路径"),
      content: z.string().describe("要写入的完整文本内容"),
    }),
  },
);

export const wsEdit = tool(
  async ({ path: relPath, old: oldStr, new: newStr, replace_all = false }) => {
    const target = safePath(relPath);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return `[错误] 文件不存在：${relPath}`;
    }
    let text = fs.readFileSync(target, "utf-8");
    const count = text.split(oldStr).length - 1;
    if (count === 0) {
      return "[错误] 没找到要替换的内容，请先用 ws_read 确认原文。";
    }
    if (count > 1 && !replace_all) {
      return `[错误] 匹配到 ${count} 处，请提供更长的上下文或设置 replace_all=true。`;
    }
    text = replace_all
      ? text.split(oldStr).join(newStr)
      : text.replace(oldStr, () => newStr);
    fs.writeFileSync(target, text, "utf-8");
    return `已修改 ${relPath}，替换 ${replace_all ? count : 1} 处。`;
  },
  {
    name: "ws_edit",
    description: "在文件里做精确字符串替换。old 必须唯一匹配，除非 replace_all=true。",
    schema: z.object({
      path: z.string().describe("相对工作区根目录的文件路径"),
      old: z.string().describe("要被替换的原文，必须精确匹配"),
      new: z.string().describe("替换后的新文本"),
      replace_all: z.boolean().default(false).describe("是否替换全部匹配项，默认 false"),
    }),
  },
);
```

这四个工具函数有几个细节值得说一下：

1. **`safePath` 是每个工具的第一道闸**。任何工具在碰文件之前都得过这一关。
2. **`ws_read` 带行号、支持分页**。长文件不能一次全读进来，模型可以 `offset=200` 继续读。
3. **`ws_edit` 要求 `old` 唯一匹配**。这是局部修改的安全阀——匹配到多处就报错让模型给更长的上下文，避免“我以为改的是这一句，结果全改了”。
4. **报错返回字符串，不抛异常**。工具抛异常会让 Agent 循环直接中断；返回错误信息，模型还能自己纠正（比如换个路径重试）。

接下来把它接到 Agent 上。用 `createAgent` 就行：

```ts
// app/workspace-demo.ts
import { createAgent } from "langchain";
import { getChatModel } from "./llm";
import { wsEdit, wsLs, wsRead, wsWrite } from "./workspace";

const agent = createAgent({
  model: getChatModel(0.3),
  tools: [wsLs, wsRead, wsWrite, wsEdit],
  systemPrompt:
    "你是工作区助手。规则：\n" +
    "1) 动手前先 ws_ls 看目录，再 ws_read 读需要的文件；\n" +
    "2) 新建或覆盖文件用 ws_write，局部修改用 ws_edit；\n" +
    "3) 所有路径都用相对工作区根目录的路径，不要带盘符或前导斜杠；\n" +
    "4) 完成后汇报你改动了哪些文件。",
});

const out = await agent.invoke({
  messages: [
    {
      role: "user",
      content:
        "读一下 brief.md，然后在 notes/plan.md 写三条第一章的创作要点，" +
        "每条不超过 40 字。",
    },
  ],
});

const last = out.messages.at(-1);
console.log(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content));
```

跑：

```bash
npx tsx app/workspace-demo.ts
```

终端大概输出：

```text
已完成：
1. 读取 brief.md 确认题材、基调与篇幅要求；
2. 新建 notes/plan.md，写入三条第一章创作要点（开场雾中码头、旧邮戳信件、三选一分支）；
3. 未修改其他文件。
```

去 `workspace/notes/plan.md` 看一眼，确实写进去了。

再试一个“越界攻击”，看看围栏有没有用：

```ts
import { wsRead } from "./app/workspace";

try {
  console.log(await wsRead.invoke({ path: "../../.env" }));
} catch (err) {
  console.log("捕获到的错误：", (err as Error).message);
}
```

预期你会看到工具抛出 `Error: 路径越界，拒绝访问：../../.env`（在 Agent 的工具调用中，LangChain 会把异常转成一条 ToolMessage 报错返回给模型）。围栏是有效的。

PS：生产里别把抛出的 `Error` 原文直接甩给模型看，最好捕获后返回“该路径不允许访问”，同时记一条审计日志。

## 它跟 Deep Agents 的 backend 是什么关系

你可能会问：我手写了这套工具，那 Deep Agents 里的 `FilesystemBackend` 又是什么？

答案是：**它们是同一个思路的两个实现层次。**

```text
        模型看到的工具名
   ls / read_file / write_file / edit_file / glob / grep
                     │
                     ▼
        Deep Agents 的 FilesystemMiddleware
                     │  统一处理权限、行号、错误格式、分页
                     ▼
              BackendProtocol（后端接口）
   ┌──────────┬──────────┬──────────────┬─────────────┐
   │State     │Filesystem│ Store        │ 自定义后端   │
   │Backend   │Backend   │ Backend      │（数据库/OSS）│
   └──────────┴──────────┴──────────────┴─────────────┘
```

- 你手写的 `ws_ls` 等，是**直接把“工具 → 文件操作”写死**；
- Deep Agents 把“工具”和“存储”拆开了：工具由 `FilesystemMiddleware` 提供，存储交给一个实现 `BackendProtocol` 的后端（JS 版里最新接口叫 `BackendProtocolV2`）。换个后端，工具照样用。

这个拆分有实际好处：

- 测试时用 `StateBackend`，不碰磁盘，跑得快；
- 生产时用 `new FilesystemBackend({ rootDir })`，产物落地；
- 想存到对象存储/数据库，自己实现 `ls/read/write/edit/glob/grep` 几个方法就行（JS 版里这些方法都返回 Promise）；
- 想让一部分路径写到本地、一部分写到长期存储，用 `CompositeBackend` 按前缀路由。

所以咱们的学习路径是：**先手写理解原理，再用 Deep Agents 的现成实现干活**。8.7 之后的项目代码，统一用 `FilesystemBackend`，不再手写文件工具。

## 常见坑

**坑一：把大文件整段读进上下文。**

`ws_read` 默认限制 200 行，就是这个原因。模型的上下文是预算，读 6000 字之前先想想是不是只需要其中一段。Deep Agents 的 `read_file` 也有 `offset/limit`，鼓励模型分段读。

**坑二：文件格式不统一，校验脚本没法写。**

同样是角色卡，一个写“姓名：林晚”，一个写“名字：林晚”，第三个写成了表格。审核脚本一跑就崩。**契约要在动笔前定死**，并且让 `AGENTS.md` 里写清楚。

**坑三：让 Agent 自己改 `brief.md` 和 `revisions/`。**

需求单是用户的原始输入，改了就没法对账；返工历史是审计证据，改了就回不去。这两类文件要么设为只读，要么只允许代码写。

**坑四：文件路径带中文或用空格。**

跨平台、命令行、URL 编码全都会出问题。统一 ASCII 小写 + 连字符，可读性靠文件内容里的中文标题解决。

**坑五：以为写了文件模型就“记住”了。**

模型不会主动记住自己写过什么。它下一轮要用的唯一方式，是**再用 `read_file` 读一遍**。所以提示词里一定要写“干活前先读对应文件”，而不是假设它记得。

## 本节小结

- 上下文窗口有两个尴尬：装不下、装下了也用不稳；工作区把大块信息挪到文件里，上下文只保留索引和按需读取的能力。
- 工作区 = 文件系统 + 目录约定 + 文件契约；文件比聊天记录更可读、可 diff、可引用、可回滚，而且更省钱。
- 文件分四类：规则需求（`AGENTS.md`、`brief.md`）、设定事实（`world.md`、`characters/`、`outline.md`、`state/flags.json`）、交付产物（`scenes/*.json`、`build/index.html`）、过程留痕（`reviews/`、`revisions/`、`notes/`）。
- 命名统一小写连字符、章节两位数、一个角色一个文件、产物名带章节号；`AGENTS.md` 放常驻规则，方法论放 Skill，世界事实放设定文件。
- 安全靠路径规范化（`path.resolve` + 前缀判断）加权限规则（先 deny 敏感路径再 allow），手写的 `ws_ls/ws_read/ws_write/ws_edit`（`app/workspace.ts` 里导出为 `wsLs/wsRead/wsWrite/wsEdit`）与 Deep Agents 的 `FilesystemBackend` 是同一思路的两个层次。
