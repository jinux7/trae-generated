# 8.2 Deep Agents 入门：为什么复杂任务需要 Agent Harness
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

上一节咱们把“一句话写游戏”为什么会翻车拆了个底朝天，结论就一句话：长任务缺的不是聪明，是脚手架。

这一节咱们先把脚手架这个东西讲清楚，然后直接上手 LangChain 官方的脚手架库——`deepagents`。

先给你交个底：这一节结束时，你会拥有一个能自己列待办、自己读写文件、必要时还会“叫小弟”的 Agent。代码只有二十来行，但行为比 `createAgent` 复杂得多。咱们先跑起来，再回头看它到底帮你塞了什么东西进去。

## Agent Harness 到底是个啥

“Harness”这个词，如果你写过测试，可能会想到 `test harness`——测试夹具，把被测代码架起来跑的那套东西。在 Agent 语境里，它的意思很接近：

> **Harness 是围在模型外面的一整套运行时结构和约定，让模型能在一个真实环境里稳定地完成多步骤任务。**

再打个比方。模型本身像一匹很有劲的马，但它只会跑直线。你要它把货从 A 拉到 B，需要马具（缰绳、挽具）、车（装货的地方）、路标（别跑偏）、车夫（谁来决定走哪条路）。马具这一整套，就是 Harness。

现在大家嘴里常说的“Agent 框架”，其实处在不同的层次上，你得分清：

```text
┌──────────────────────────────────────────────────────┐
│  你的应用、业务逻辑、评测、部署                        │
├──────────────────────────────────────────────────────┤
│  Deep Agents（Harness）                              │
│  规划 / 文件系统 / 子 Agent / 技能 / 记忆 / 摘要       │
├──────────────────────────────────────────────────────┤
│  LangChain（Agent 构建层）                            │
│  createAgent、中间件、工具、消息、结构化输出            │
├──────────────────────────────────────────────────────┤
│  LangGraph（图运行时）                                │
│  状态、节点、条件边、checkpoint、中断、流式              │
└──────────────────────────────────────────────────────┘
```

你可以这么记：**LangGraph 管“怎么跑”，LangChain 管“怎么搭一个 Agent”，Deep Agents 管“搭一个能扛复杂任务的 Agent 时，那些通用的脏活累活我帮你干了”。**

“脏活累活”具体是哪些？列一下你就明白了：

| 你在长任务里一定会遇到的麻烦 | 自己手搓要写的代码 | Harness 里对应能力 |
| --- | --- | --- |
| 做到一半忘了计划，东一榔头西一棒槌 | 设计一个 todo 工具 + 状态字段 + 提示词约束 | 任务规划（`write_todos`，通过 `todoListMiddleware()` 开启） |
| 工具返回一大坨内容，上下文瞬间爆掉 | 自己写“写到文件、读文件、改文件”的工具，还要防路径越界 | 虚拟文件系统（`ls/read_file/write_file/edit_file/glob/grep`） |
| 子任务把主线程上下文搞脏 | 自己实现“开一个新的 Agent 实例、只把结果带回来” | 子 Agent（`task` 工具 + `subagents` 配置） |
| 对话太长要压缩、旧工具结果要丢弃 | 写摘要中间件、写裁剪逻辑 | 自动摘要与上下文卸载 |
| 每次会话都要重新讲一遍项目约定 | 手动拼系统提示 | 记忆（`AGENTS.md`，通过 `memory` 参数常驻加载） |
| 某些方法论太长了，不想每次都塞进提示词 | 自己搞一套“先看目录再按需读”的加载器 | Skills（`skills` 参数，渐进式披露） |
| 敏感文件不想让模型碰 | 在每个工具里写路径判断 | 权限规则（`permissions`） |

看到这儿你应该有感觉了：这些东西**单拎出来都不难，难的是每做一个项目你都得重写一遍，而且每一处都有坑**。Deep Agents 的价值，就是把这些坑替你踩过一遍。

## Deep Agents 的核心能力，一条一条过

咱们不背参数表，按“你会在什么时候用到它”来讲。

### 一、内置文件系统：模型能读写“文件”

只要你创建了一个 Deep Agent，模型手里就多了一组文件工具：

| 工具 | 干什么 |
| --- | --- |
| `ls` | 列目录 |
| `read_file` | 读文件（带行号，支持 offset/limit 分段读） |
| `write_file` | 写文件（新建或覆盖） |
| `edit_file` | 精确字符串替换（局部修改） |
| `glob` / `grep` | 按文件名模式找、按内容搜 |
| `delete` | 删文件（取决于后端是否支持） |

这些“文件”存在哪里？这就涉及 **backend（后端）** 的概念。默认是 `StateBackend`——文件存在当前 LangGraph 线程的状态里，跟着 checkpoint 走，换了线程就没了。这很适合当草稿纸，但对咱们的剧情游戏项目来说，产物得落在硬盘上，所以要换成 `new FilesystemBackend({ rootDir: ... })`，把某个目录真实地暴露给 Agent。

PS：`read_file` 还支持读图片（png/jpg 等）并作为多模态内容返回，这是后来版本加的能力，你的版本没有也不影响本章内容。

### 二、规划：todo 清单（注意，新版本默认关了）

模型做长任务容易跑偏，一个很朴素的办法是让它先把计划写下来，每做一步更新一次状态：`pending` → `in_progress` → `completed`。

这个能力由 `langchain` 导出的 `todoListMiddleware()` 提供，模型因此多了一个 `write_todos` 工具。

**注意一个版本差异**：在 Deep Agents 0.7 之前，规划中间件是默认包含的；从 0.7 开始，官方评测发现“关掉 todo 反而成绩略好、成本更低”，于是把它改成了**显式开启**（JS 版 1.18 沿用同一默认值）。所以你要用 todo，得自己在 `middleware` 参数里加：

```ts
import { todoListMiddleware } from "langchain";
import { createDeepAgent } from "deepagents";

const agent = await createDeepAgent({
  model,
  middleware: [todoListMiddleware()],
});
```

那咱们这个项目还用不用它？**用。** 官方博客也说了它在这几种情况下仍然划算：步骤特别多、模型能力偏弱需要约束、或者你要把进度展示给用户看。咱们的剧情制作流程三样都占：步骤多、要盯进度、还要在界面上告诉用户“现在在写第 2 章”。

### 三、子 Agent：分工与上下文隔离

主 Agent 手里会多一个 `task` 工具。它调用 `task(subagent_type="xxx", description="……")`（JS 版字段名是 `subagent_type` 和 `description`），就会启动一个 Subagent，Subagent 在自己的上下文里把活干完，最后只给主 Agent 返回一段最终结果——中间那几十次工具调用、几万 token 的中间内容，主 Agent 完全看不到。

这就叫**上下文隔离**。它的好处咱们 8.5 和 8.9 会反复讲，这里先记住一句话：**Subagent 是用来“隔离脏活”的，不是用来“显得架构高级”的。**

另外，Deep Agents 会自动带一个通用 Subagent，名字叫 `general-purpose`，能力跟主 Agent 一样。你可以直接用它做纯隔离，也可以自己定义专才 Subagent 覆盖它。

### 四、Skills、记忆与中间件

- `skills: ["/skills/"]`：传入技能目录，Agent 启动时只读每个 `SKILL.md` 的 `name` 和 `description`，需要用到时再读正文——这就是“渐进式披露”，8.4 细讲。注意 JS 版这里的路径是**相对 backend 根目录的 POSIX 路径**，用正斜杠。
- `memory: ["/AGENTS.md"]`：把项目约定常驻加载进系统提示，每轮都在，适合放“必须一直遵守”的规则。路径同样相对 backend 根目录。
- `middleware: [...]`：可以加任意 LangChain 中间件，也可以传一个同名的中间件实例去**替换**默认的那个（0.7 之后支持，JS 版同样按“同名后者覆盖前者”合并）。这是 Harness 可扩展的关键：默认给你一套，不满意就换零件。

## 最小可运行例子：让 Deep Agent 写一份“雾港来信”的创作计划

光说不练不行。咱们写一个最小任务：**让 Agent 在工作区里创建一个 `notes/plan.md`，写一份《雾港来信》第一章的创作计划，并把过程记进 todo**。

### 第一步：建目录

沿用上一节的项目结构：

```text
mist-harbor-agent/
├── .env
├── app/
│   └── llm.ts
└── workspace/
    ├── AGENTS.md
    └── brief.md
```

`workspace/AGENTS.md` 放工作区规则，先写个最小版：

```markdown
# 雾港来信 · 工作区规则

- 所有产物一律用中文写作，文件统一 UTF-8 编码。
- 新增文件前先 `ls` 看看目录里已经有什么，不要重复造。
- 计划类草稿放 `notes/`；正式设定放 `world.md`、`characters/`；章节产物放 `scenes/`。
- 不知道的事就写“待定”，不要编造设定。
```

`workspace/brief.md` 放需求单：

```markdown
# 需求单：雾港来信

- 题材：都市悬疑，带一点轻奇幻
- 基调：克制、潮湿、慢热，结尾留余味
- 平台：浏览器，单文件 HTML，手机可看
- 篇幅：4 章，每章 8~12 个场景，3~5 个结局
- 主角：林晚，雾港邮局夜班分拣员
```

### 第二步：写代码

```ts
// app/deep-demo.ts
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDeepAgent, FilesystemBackend } from "deepagents";
import { todoListMiddleware } from "langchain";

import { getChatModel } from "./llm";

// 用 import.meta.url 拿到本文件所在目录，再拼出 workspace 的绝对路径
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(HERE, "..", "workspace");

const agent = await createDeepAgent({
  model: getChatModel(0.4),
  systemPrompt:
    "你是互动剧情游戏的制作统筹。你负责把需求拆成可执行的小步骤，" +
    "并把结论落成工作区里的文件，而不是只在对话里说。",
  backend: new FilesystemBackend({ rootDir: WORKSPACE, virtualMode: true }),
  memory: ["/AGENTS.md"],
  middleware: [todoListMiddleware()],
});

const result = await agent.invoke({
  messages: [
    {
      role: "user",
      content:
        "先读 brief.md，然后在 notes/plan.md 写一份第一章的创作计划：" +
        "列出 3~5 个步骤，说明每一步要产出什么文件。" +
        "做完后用一两句话汇报。",
    },
  ],
});

const last = result.messages.at(-1);
console.log(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content));
```

### 第三步：跑起来

```bash
npx tsx app/deep-demo.ts
```

跑的时候你会看到终端安静一会儿，然后吐出一句类似下面的话：

```text
计划已写入 notes/plan.md。第一章计划分 5 步：确认主线钩子 → 定开场场景 →
设计 3 个关键选择 → 安排第二章伏笔 → 生成可校验的 JSON。详见 notes/plan.md。
```

工作区里现在多了两样东西：

```text
workspace/
├── AGENTS.md
├── brief.md
└── notes/
    └── plan.md
```

打开 `notes/plan.md`，内容差不多长这样：

```markdown
# 第一章《雾中来信》创作计划

1. 确认主线钩子：林晚在夜班收到一封 1998 年旧邮戳、收件人写着自己名字的信。
2. 定开场场景：码头雾起，邮局只剩林晚一人，写 200 字内的环境与心理。
3. 设计 3 个关键选择：退回 / 交给许伯 / 偷偷拆开，每个选择写清后果与变量变化。
4. 安排伏笔：姐姐林秋留下的无收件人信件，在第一章只露一角。
5. 转化为 scenes/chapter-01.json，并通过 schema 与分支可达性校验。
```

你看，它没有直接在对话里噼里啪啦写一大段计划然后结束，而是**先读文件、再写文件、最后汇报**。这就是 Harness 带来的行为变化。

### 想看清楚每一步？用 stream

`invoke` 只在最后给你结果。调试的时候我更推荐 `stream`，能看到每一步的更新：

```ts
const stream = await agent.stream(
  { messages: [{ role: "user", content: "读 brief.md，写 notes/plan.md" }] },
  { streamMode: "updates" },
);

for await (const update of stream) {
  for (const [node, payload] of Object.entries(update as Record<string, any>)) {
    console.log(`== ${node} ==`);
    const msgs: any[] = payload?.messages ?? [];
    for (const m of msgs) {
      const kind: string = m.type ?? "?";
      if (kind === "ai") {
        const tools: string[] = (m.tool_calls ?? []).map((tc: any) => tc.name);
        console.log("  AI 想调用:", tools.length > 0 ? tools : "（无，直接回答）");
      } else if (kind === "tool") {
        const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        console.log(`  工具 ${m.name ?? "?"} 返回:`, content.slice(0, 120));
      }
    }
  }
}
```

输出大概长这样（工具名和顺序可能不同）：

```text
== model ==
  AI 想调用: ['ls']
== tools ==
  工具 ls 返回: ['/AGENTS.md', '/brief.md']
== model ==
  AI 想调用: ['write_todos']
== tools ==
  工具 write_todos 返回: Updated todo list ...
== model ==
  AI 想调用: ['read_file']
== tools ==
  工具 read_file 返回: # 需求单：雾港来信 ...
== model ==
  AI 想调用: ['write_file']
== tools ==
  工具 write_file 返回: Updated file /notes/plan.md
== model ==
  AI 想调用: ['write_todos']
...
== model ==
  AI 想调用: （无，直接回答）
```

**注意看 `write_todos` 这一步**：模型自己在第一步就把计划列出来了，后面每做完一项还要回去更新状态。这就是规划中间件的作用——不是模型突然变自律了，是它手里多了个工具，而且系统提示里告诉它该用。

## 跟 `createAgent` 到底差在哪

有同学肯定想问：`createAgent` 也能挂工具、也能加中间件，为什么不直接用？

咱们把两者放一起对比：

```ts
// 方案 A：createAgent，自己搭
import { createAgent } from "langchain";

const agentA = createAgent({
  model,
  tools: [mySearch, myWriteFile], // 文件工具要自己写
  systemPrompt: "……",
});
```

```ts
// 方案 B：createDeepAgent，默认带 harness
import { createDeepAgent, FilesystemBackend } from "deepagents";
import { todoListMiddleware } from "langchain";

const agentB = await createDeepAgent({
  model,
  systemPrompt: "……",
  backend: new FilesystemBackend({ rootDir: "./workspace" }),
  middleware: [todoListMiddleware()],
});
```

两边差在哪，列个表：

| 维度 | `createAgent` | `createDeepAgent` |
| --- | --- | --- |
| 本质 | 一个“模型 + 工具 + 中间件”的最小 Agent 循环 | 在 `createAgent` 之上预装了一整套 harness 中间件 |
| 文件能力 | 没有，要自己用 `tool(...)` 写 | 内置 `ls/read_file/write_file/edit_file/glob/grep` |
| 规划 | 没有 | `todoListMiddleware()`（需显式开启） |
| 子 Agent | 没有，要自己写或接子图 | 内置 `task` 工具 + `subagents` 配置，还送一个 `general-purpose` |
| 上下文压缩 | 要自己配 | 默认带摘要与工具结果卸载 |
| Skills / 记忆 | 没有 | `skills` / `memory` 参数 |
| 可定制性 | 完全白纸，想加什么加什么 | 中间件、后端、工具都可替换或追加 |
| 提示词开销 | 极小 | 大一些（工具定义 + harness 提示），0.7 已精简过 |
| 适用场景 | 简单任务、流程固定、对成本极敏感 | 步骤多、要读写文件、要委派、要长跑 |

一句话总结：**`createAgent` 是毛坯房，`createDeepAgent` 是精装房，但精装房也能拆墙。**

而且它俩不是对立的。Deep Agents 就是建在 LangChain 的 `createAgent` 之上的，你传给 `createDeepAgent` 的自定义工具、中间件，用法跟 `createAgent` 一模一样。你甚至可以把一张自己写的 LangGraph 图作为 `CompiledSubAgent` 塞给 Deep Agent 当子 Agent——分层组合，各取所需。

## 什么时候该用 Deep Agents，什么时候是杀鸡用牛刀

这是这一节最值钱的一段话，我建议你记住。

**适合用：**

- 任务要跑很多步（十来步以上），模型自己容易漏步跑偏；
- 中间会产生大量文本，必须落盘而不是全塞上下文（写报告、写剧本、读代码库）；
- 需要多个专才分工，或者需要把“脏活”隔离出去；
- 需要可复用的方法论（Skills）和常驻项目约定（记忆）；
- 需要一个可扩展的底座，后面还要接权限、人工审批、沙箱。

**不适合用（杀鸡用牛刀）：**

- “查一下订单 A1024 能不能退”——一步工具调用就完了，Deep Agent 反而会先列 todo、再读文件、再记录，慢且贵；
- 规则明确、流程固定的确定性任务——那应该用普通代码或 LangGraph 固定图，别让模型自由发挥；
- 对首字延迟极其敏感的实时客服——harness 的工具定义和系统提示会增加延迟与 token；
- 你连业务逻辑都还没跑通，就指望 harness 帮你兜底——它兜的是工程问题，不是需求问题。

我一般给团队的建议是：**先问自己三个问题**——这活要几步？中间内容会不会撑爆上下文？有没有需要隔离的脏活？三个都是“是”，上 Deep Agents；只要有一个“否”，先试试 `createAgent` 加几个工具。

## 常见坑

**坑一：路径写错，Agent 提示“文件不存在”。**

`new FilesystemBackend({ rootDir })` 里的 `rootDir` 建议传**绝对路径**。我见过很多人直接写 `rootDir: "./workspace"`，在不同工作目录启动脚本时就会指到别的地方。上面的代码里用 `path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "workspace")` 就是为了拿到确定的绝对路径。

另外 `skills`、`memory` 里的路径是**相对 backend 根目录**的，而且要用正斜杠。咱们写的是 `/AGENTS.md`、`/skills/`。如果你发现技能没加载、记忆没生效，先用 `ls` 让 Agent 看看根目录下有什么，确认路径没写偏。

**坑二：以为 todo 是默认开的。**

0.7 之后不加 `todoListMiddleware()` 就没有 `write_todos` 工具，模型不会自己列计划。别照着老博客抄了半天，然后纳闷“我的 Agent 怎么不写 todo”。

**坑三：一上来给模型一堆工具。**

`tools` 参数是“追加”，内置工具一直都在。你追加的工具越多，模型选错的概率越大、提示词也越长。咱们项目里主 Agent 只加必要的两三个（校验、构建），其余全部靠文件工具 + Subagent。

**坑四：不设 `virtualMode: true`。**

`FilesystemBackend` 默认也做了路径安全检查，但把 `virtualMode: true` 打开后，路径会被规范到 `rootDir` 下方，更省心。生产环境再加一层 `permissions` 规则，把 `.env` 这类敏感路径直接 deny 掉。

**坑五：把 `invoke` 的入参写成字符串。**

LangChain 1.x 里推荐传消息列表：`{ messages: [{ role: "user", content: "..." }] }`。传纯字符串某些版本能兼容，但别赌，统一用消息对象。

## 本节小结

- Agent Harness 是围在模型外面的运行时结构，解决规划、工作区、工具、分工、审查这五类工程问题；Deep Agents 是 LangChain 官方开源的 harness 实现，建在 LangChain 与 LangGraph 之上。
- `createDeepAgent` 默认带虚拟文件系统（`ls/read_file/write_file/edit_file/glob/grep`）和 `task` 子 Agent 工具；规划（`todoListMiddleware()`）、Skills（`skills`）、记忆（`memory`）、后端（`backend`）、权限（`permissions`）都需要你显式配置，其中 todo 在 0.7 之后是 opt-in（JS 版 1.18 同样需要显式开启）。
- 最小用法：`await createDeepAgent({ model, systemPrompt, backend: new FilesystemBackend({ rootDir: 绝对路径, virtualMode: true }), memory: ["/AGENTS.md"], middleware: [todoListMiddleware()] })`，用 `invoke` 或 `stream(..., { streamMode: "updates" })` 观察每一步工具调用。
- 与 `createAgent` 的区别：后者是毛坯房，前者是预装 harness 的精装房，且可拆改；简单任务别上 Deep Agents，判断标准是“步骤多不多、上下文会不会爆、有没有脏活要隔离”。
