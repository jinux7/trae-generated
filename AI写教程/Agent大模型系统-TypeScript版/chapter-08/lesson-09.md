# 8.9 AI 剧情游戏 Agent 实战（中二）：Subagent 任务委派
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

上一节，主 Agent 一个人把世界观、三张角色卡、四章大纲全写完了。能干是能干，但你仔细看它的工作过程，会发现两个隐患：

第一，**它的上下文正在变脏**。读三个角色卡、写世界观、改大纲、自检……这些中间内容全留在一条对话线程里，等它接下来写第一章时，前面那一大堆设定草稿还在占用注意力。

第二，**它没有“专业分工”**。世界观、角色、写作、审核，四种活儿用同一套提示词、同一个温度。审核时它要扮演严格的审稿人，写作时它要扮演有文采的写手——一个人分饰多角，最容易“自己审自己，越审越满意”。

这一节，咱们把四个专才 Subagent 定义出来，委派给主 Agent，并亲眼看一次完整的委派日志。

## 先想清楚：哪些活该派出去

按 8.5 的结论，拆 Subagent 的正当理由有三个：上下文隔离、专业分工、并行。对应到咱们项目：

| 子任务 | 为什么派出去 | 它读什么 | 它写什么 |
| --- | --- | --- | --- |
| 世界观设定 | 需要读需求单、产出结构化设定，内容多、上下文重 | `brief.md` | `world.md`、`notes/world-draft.md` |
| 角色设计 | 需要逐个对照世界观，产出统一格式的角色卡 | `world.md`、`brief.md` | `characters/*.md` |
| 章节写作 | 要读大量设定和大纲，中间校验、返工很多轮，最容易污染主上下文 | `world.md`、`characters/`、`outline.md`、`state/flags.json` | `scenes/chapter-XX.json` |
| 一致性审核 | 需要中立视角、低温度、只读权限，不能被写手的上下文带偏 | `scenes/`、`characters/`、`outline.md` | 审核报告（由代码落盘） |

而“拆任务、排顺序、写汇报、决定要不要返工”这些活，**不派**——它们需要全局视角，本来就该主 Agent 干。

记住这个边界：**主 Agent 管“做什么、谁来做、做到什么程度”；Subagent 管“这一摊具体怎么做”。**

## 四个 Subagent 的定义

`app/subagents.ts` 是这一节的核心。先看结构，再看每个角色的提示词。

`REVIEWER_PROMPT` 放在 `app/prompts.ts` 里（跟 `MAIN_PROMPT` 一处），因为 8.10 的审核闭环要单独建审核 Agent、也要用它；剩下三个子 Agent 的提示词跟着 `subagents.ts` 走。

```ts
// app/prompts.ts —— 审核员提示词（与 MAIN_PROMPT 放一处，8.10 的审核闭环也要用）
export const REVIEWER_PROMPT = `你是《雾港来信》的一致性审核员，立场中立、严格、只读。

你可以读取工作区里的任何文件，但不得修改任何文件。

工作流程：
1. 先调用 validate_scene 拿到确定性校验结果；
2. 读 characters/*.md、world.md、outline.md，再逐场景读 scenes/<chapter>.json；
3. 按六个维度审查：character（角色）、setting（设定）、timeline（时间线）、branch（分支）、
   foreshadow（伏笔）、playability（可玩性）；
4. 每条问题必须写清 location、dimension、severity、desc（引用原文）、fix；
5. 按 ReviewReport 返回：scores 每维 1~5 分，verdict 只能是 approve 或 revise。

判定尺度：
- blocker：违背角色底线/核心事实、分支断裂、引用未声明变量、正文严重超长；
- major：语言风格明显不符、选项差异过小、伏笔漏埋、场景拖沓；
- minor：可放行的细节瑕疵。
不确定的问题标 minor 并在 desc 里说明不确定，不要凭想象判 blocker。
`;
```

```ts
// app/subagents.ts
import { type SubAgent } from "deepagents";
import { z } from "zod";

import { getChatModel } from "./llm";
import { REVIEWER_PROMPT } from "./prompts";
import { validateScene } from "./tools";

// ---------- 结构化回报 ----------

export const WriterReportSchema = z.object({
  chapter_id: z.string().describe("章节 id，例如 chapter-01"),
  revision: z.number().int().describe("写入的 revision 号"),
  scene_count: z.number().int().describe("场景数量"),
  ending_count: z.number().int().describe("可达结局数量"),
  validate_passed: z.boolean().describe("是否已通过 validate_scene 且无 blocker"),
  unresolved: z.array(z.string()).default([]).describe("未解决的问题，没有就空列表"),
});
export type WriterReport = z.infer<typeof WriterReportSchema>;

export const ReviewIssueSchema = z.object({
  location: z.string().describe("场景 id 或 root"),
  dimension: z.enum([
    "character",
    "setting",
    "timeline",
    "branch",
    "foreshadow",
    "playability",
    "prose",
  ]),
  severity: z.enum(["blocker", "major", "minor"]),
  desc: z.string().describe("问题描述，引用原文"),
  fix: z.string().describe("具体修改建议"),
});
export type ReviewIssue = z.infer<typeof ReviewIssueSchema>;

export const ReviewReportSchema = z.object({
  chapter_id: z.string(),
  revision: z.number().int(),
  verdict: z.enum(["approve", "revise"]),
  scores: z
    .record(z.string(), z.number().int())
    .describe("六个维度 1~5 分：character/setting/timeline/branch/foreshadow/playability"),
  issues: z.array(ReviewIssueSchema).default([]),
  summary: z.string().describe("两三句话总评"),
});
export type ReviewReport = z.infer<typeof ReviewReportSchema>;

// ---------- 提示词 ----------

const WORLDSMITH_PROMPT = `你是《雾港来信》的世界观设定师。
任务边界：
- 只读 brief.md（以及任务里指定给你的其他文件）；
- 只写 world.md 和 notes/ 下的草稿；
- 不改 characters/、scenes/、state/、brief.md。

world.md 必须包含四节：
1. 地点：2~4 个核心地点，每个一句话定位；
2. 规则：雾季/误投信件的规则，写清“会怎样、不会怎样”；
3. 时间线：1998、2022、现在三个时间锚点；
4. 关键道具：2~4 件，每件一句话说明作用与首次出现位置。

写法要求：克制、具体、有感官细节；不解释主题；不写角色对话。总字数 400~800 字。
确认不与 brief.md 的题材、基调、禁用内容冲突后，再写文件。
完成后回报：写入路径、字数、四节是否齐全、遗留问题。
`;

const CHARACTER_PROMPT = `你是《雾港来信》的角色设计师。

任务边界：
- 先读 world.md 和任务里指定的角色需求；
- 只写 characters/<角色id>.md；
- 不改 world.md、scenes/、state/、brief.md。

每张角色卡严格遵守格式：
- 第一行必须是 # 角色姓名（H1，姓名不能带括号或后缀）；
- 下面用无序列表写七项：角色ID（小写连字符，与文件名一致）、身份、核心欲望、核心恐惧、
  说话方式（要具体到句式和口头习惯）、底线（一条绝对不能做的事）、已知信息（在这个时间点知道什么）、人物弧光；
- 每项不超过 60 字。

可参考 character-consistency 技能里关于“行为边界”和“禁用表达”的写法。
完成后回报：写了哪几个文件、每个文件的角色姓名、与世界观是否有冲突。
`;

const WRITER_PROMPT = `你是《雾港来信》的章节写手。

任务边界：
- 只读任务里指定的输入文件（world.md、characters/ 下的角色卡、outline.md、state/flags.json）；
- 只写 scenes/<chapter>.json；返工时只改被指出的场景，其余保持原样；
- 不改设定文件、不改 brief.md、不新增未声明变量。

工作流程：
1. 读 outline.md 与 state/flags.json，确认本章目标、伏笔、可用变量；
2. 按 interactive-narrative 技能的流程设计场景骨架 → 填选项 → 落变量；
3. 写完后调用 validate_scene("scenes/<chapter>.json")，有 blocker 逐条修到通过；
4. 按 WriterReport 结构返回汇报。

铁律：
- speaker 只能是 narrator 或 characters/ 里登记过的姓名；
- effects/requires 只能用 flags.json 里声明过的变量；
- 每个非结局场景 2~4 个选项，每个选项的 next 必须存在；
- 正文 150~220 字，标题不超过 14 字，选项不超过 24 字。
`;

// ---------- Subagent 配置 ----------

export const worldsmith: SubAgent = {
  name: "worldsmith",
  description:
    "世界观设定师。根据 brief.md 撰写或修订 world.md（地点、规则、时间线、关键道具）。当需要新建或调整世界观设定时委派给它。",
  systemPrompt: WORLDSMITH_PROMPT,
  tools: [validateScene],
  model: getChatModel(0.4),
};

export const characterDesigner: SubAgent = {
  name: "character-designer",
  description:
    "角色设计师。根据 world.md 与角色需求撰写 characters/<id>.md 角色卡。当需要新建角色卡、补充角色行为边界或修订人设时委派给它。",
  systemPrompt: CHARACTER_PROMPT,
  tools: [validateScene],
  skills: ["/skills/character-consistency/"],
  model: getChatModel(0.5),
};

export const sceneWriter: SubAgent = {
  name: "scene-writer",
  description:
    "章节写手。根据 world.md、characters/、outline.md 与 state/flags.json 撰写 scenes/chapter-XX.json，校验通过后按契约回报。当需要新写章节或按审核意见返工时委派给它。",
  systemPrompt: WRITER_PROMPT,
  tools: [validateScene],
  skills: ["/skills/interactive-narrative/"],
  model: getChatModel(0.7),
  responseFormat: WriterReportSchema,
};

export const consistencyReviewer: SubAgent = {
  name: "consistency-reviewer",
  description:
    "一致性审核员（只读）。检查章节 JSON 的角色、设定、时间线、分支、伏笔与可玩性，输出结构化问题清单与评分。当章节写完或返工后需要复审时委派给它。",
  systemPrompt: REVIEWER_PROMPT,
  tools: [validateScene],
  skills: ["/skills/character-consistency/"],
  model: getChatModel(0.1),
  responseFormat: ReviewReportSchema,
  // 权限是对象数组：把写操作在整个工作区 deny 掉
  permissions: [{ operations: ["write"], paths: ["/**"], mode: "deny" }],
};

export const SUBAGENTS: SubAgent[] = [
  worldsmith,
  characterDesigner,
  sceneWriter,
  consistencyReviewer,
];
```

这一段里藏着好几个前面埋下的知识点，咱们一个个点出来：

**一、每个 Subagent 有独立的 `model` 和 `temperature`。**

写手 0.7 要创意，审核员 0.1 要稳定，设定师 0.4 要克制。这是 Subagent 最被低估的价值：**不同岗位可以配不同模型**——审核这种“判断型”任务，甚至可以换成更强的推理模型，写手用便宜的快模型，成本立马降下来。

**二、`description` 写的是“什么时候派给它”。**

主 Agent 选谁，全看这段描述。你看 `scene-writer` 的 description 里明确写了“新写章节或按审核意见返工”，`consistency-reviewer` 写了“章节写完或返工后复审”。含糊的描述会让主 Agent 派错人，或者干脆自己干了。

**三、`skills` 要单独配。**

世界观师没配技能，写手配了 `interactive-narrative`，审核员配了 `character-consistency`，角色设计师配了 `character-consistency`（用来写“行为边界/禁用表达”）。8.4 说过：自定义 Subagent **默认不继承**主 Agent 的 skills，必须在这里单独写。

**四、审核员是只读的。**

`permissions` 把所有写操作 deny 掉，审核员只能读、只能返回报告，**没能力改稿**。这是治理上的关键设计：审核和修改是两种权限，不能让审核员“顺手帮你改了”，否则你永远不知道原来的问题有多严重。

**五、写手和审核员都用 `responseFormat` 返回结构化结果。**

主 Agent 收到的不是一个长段落，而是一个 JSON：`WriterReport` 里有 `validate_passed`、`scene_count`；`ReviewReport` 里有 `verdict`、`scores`、`issues`。主 Agent 一眼就能判断“过没过、几处问题”，不需要自己去解析散文。

PS：老版本的 deepagents 可能对 `responseFormat` 或 `skills` 字段支持不完整。如果你那边报参数错误，先去掉这两个字段跑通基础委派，再把结构化汇报改成“让子 Agent 把报告写到指定文件、主 Agent 用 `read_file` 读”，效果等价。

## 把 Subagent 挂到主 Agent 上

回到 `app/agent.ts`，加一行 `subagents: SUBAGENTS`：

```ts
// app/agent.ts（8.9 更新）
import { createDeepAgent, FilesystemBackend } from "deepagents";
import { todoListMiddleware } from "langchain";

import { WORKSPACE } from "./config";
import { getChatModel } from "./llm";
import { MAIN_PROMPT } from "./prompts";
import { SUBAGENTS } from "./subagents";
import { buildGame, validateScene } from "./tools";

export function buildMainAgent() {
  return createDeepAgent({
    model: getChatModel(0.5),
    systemPrompt: MAIN_PROMPT,
    tools: [validateScene, buildGame],
    subagents: SUBAGENTS,
    skills: ["/skills/"],
    memory: ["/AGENTS.md"],
    backend: new FilesystemBackend({ rootDir: WORKSPACE, virtualMode: true }),
    middleware: [todoListMiddleware()],
    name: "producer",
  });
}
```

主 Agent 手里就多了一个 `task` 工具。它会像这样调用：

```json
{
  "name": "task",
  "args": {
    "description": "【目标】...\n【输入文件】...\n【输出路径】...\n【验收标准】...\n【禁止事项】...",
    "subagent_type": "scene-writer"
  }
}
```

注意 `task` 工具 JS 版的参数就是 `subagent_type` + `description` 两个（以你装的版本为准，打印一下工具 schema 就知道）。但调用习惯是一样的：**专才名字 + 任务描述**。

另外，主 Agent 的 `tools` 里仍然保留 `validate_scene` 和 `build_game`，但别忘了 8.6 讲的“工具最小化”：子 Agent 只给 `validate_scene`，`build_game` 是“发布动作”，只有主 Agent 能调。

## 主 Agent 怎么“派活”：把委派模板用起来

Subagent 的提示词写得再好，主 Agent 如果只说“去写第一章”，它也接不住。所以 `MAIN_PROMPT` 里要加一段（8.8 的版本里已经埋了委派模板规则，这里补上具体派法）：

```text
## 委派规则（必须遵守）
1. 每次调用 task 工具，任务描述必须包含六项：
   【目标】【输入文件】【输出路径】【验收标准】【禁止事项】【返回格式】。
2. 同一轮里互相独立的子任务，可以在同一轮发起多个 task 调用并行执行
   （例如三张角色卡可以同时派给 character-designer）。
3. 有依赖关系的子任务必须串行：
   world.md → characters/*.md → outline.md → scenes/chapter-XX.json → 审核。
4. 收到子 Agent 的回报后，检查它是否满足验收标准；不满足就带着具体缺口重新委派，
   同一子任务最多重新委派 2 次，仍不行就自己接手或报告给用户。
5. 不要替子 Agent 完成它的工作；也不要把子 Agent 的产出原文整段抄回自己的回答。
```

第 2 条和第 3 条就是“并行与串行策略”：

```text
第一轮（并行）
  ├─ task(worldsmith)        → world.md
  └─ （等 world.md 完成后）
第二轮（并行）
  ├─ task(character-designer) × 3  → lin-wan.md / shen-zhou.md / xu-bo.md
第三轮（串行）
  └─ task(scene-writer)      → scenes/chapter-01.json
第四轮（串行）
  └─ task(consistency-reviewer) → ReviewReport（通过或问题清单）
```

判断能不能并行的标准很简单：**两个子任务之间有没有“你写的东西我要读”的依赖**。三张角色卡彼此独立，可以并行；写章节要读角色卡，必须等；审核要读章节，必须等。

## 一次完整的委派日志

来，跑一次，看看日志长什么样。用 `stream({ streamMode: "updates", subgraphs: true })` 把主 Agent 和 Subagent 的事件都打出来：

```ts
// app/delegate-demo.ts
import { buildMainAgent } from "./agent";

const agent = buildMainAgent();

const taskText = [
  "请完成第一章制作：",
  "1. 若 world.md、characters/ 已齐备就直接使用；若缺少，先委派对应 Subagent 补齐；",
  "2. 委派 scene-writer 撰写 scenes/chapter-01.json；",
  "3. 委派 consistency-reviewer 审核 chapter-01；",
  "4. 汇总写手回报与审核结论，告诉我通过了没有、还剩什么问题。",
  "注意：每次委派都要用完整委派模板，不要自己代写。",
].join("\n");

/** 消息内容可能是字符串，也可能是内容块数组，统一取成文本。 */
function textOf(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

const stream = await agent.stream(
  { messages: [{ role: "user", content: taskText }] },
  { streamMode: "updates", subgraphs: true, recursionLimit: 40 },
);

// subgraphs: true 时，每个事件是 [命名空间, 更新内容]
for await (const event of stream as unknown as AsyncIterable<[string[], Record<string, any>]>) {
  const [namespace, update] = event;
  const who = namespace.length === 0 ? "main" : ["main", ...namespace].join(" > ");

  for (const [node, payload] of Object.entries(update ?? {})) {
    const messages: any[] = (payload as any)?.messages ?? [];
    for (const m of messages) {
      if (m.type === "ai") {
        const toolCalls: any[] = m.tool_calls ?? [];
        if (toolCalls.length > 0) {
          console.log(`[${who}] ${node} 调用工具: ${JSON.stringify(toolCalls.map((tc) => tc.name))}`);
          for (const tc of toolCalls) {
            if (tc.name === "task") {
              console.log(
                `   └─ 委派: ${tc.args?.subagent_type ?? tc.args?.name} | ${String(
                  tc.args?.description ?? "",
                ).slice(0, 40)}`,
              );
            }
          }
        }
      } else if (m.type === "tool") {
        const content = textOf(m.content).replaceAll("\n", " ");
        console.log(`[${who}] 工具 ${m.name ?? "?"} 返回: ${content.slice(0, 110)}`);
      }
    }
  }
}
```

跑：

```bash
npx tsx app/delegate-demo.ts
```

一次真实的运行日志大概是这样（节选，模型不同会有出入）：

```text
[main] model_request 调用工具: ["ls"]
[main] tools 工具 ls 返回: ["/AGENTS.md", "/brief.md", "/characters/...", ...]
[main] model_request 调用工具: ["read_file", "write_todos"]
[main] tools 工具 read_file 返回: # 需求单：雾港来信 ...
[main] model_request 调用工具: ["task"]
   └─ 委派: scene-writer | 撰写《雾港来信》第一章场景 JSON
[main > task:scene-writer] model_request 调用工具: ["read_file", "read_file", "read_file", "read_file"]
[main > task:scene-writer] tools 工具 read_file 返回: # 雾港来信 · 世界观 ...
[main > task:scene-writer] model_request 调用工具: ["write_file"]
[main > task:scene-writer] tools 工具 write_file 返回: Updated file /scenes/chapter-01.json
[main > task:scene-writer] model_request 调用工具: ["validate_scene"]
[main > task:scene-writer] tools 工具 validate_scene 返回: BLOCKER  [branch] c1_s07: 非结局场景选项数 1，应为 2~4 → 补充或合并选项
[main > task:scene-writer] model_request 调用工具: ["edit_file"]
[main > task:scene-writer] tools 工具 edit_file 返回: Updated file /scenes/chapter-01.json
[main > task:scene-writer] model_request 调用工具: ["validate_scene"]
[main > task:scene-writer] tools 工具 validate_scene 返回: ✅ 校验通过，没有发现问题。
[main] tools 工具 task 返回: {"chapter_id":"chapter-01","revision":1,"scene_count":10,"ending_count":3,"validate_passed":true,"unresolved":[]}
[main] model_request 调用工具: ["task"]
   └─ 委派: consistency-reviewer | 审核 chapter-01
[main > task:consistency-reviewer] model_request 调用工具: ["validate_scene", "read_file", "read_file"]
[main > task:consistency-reviewer] tools 工具 task 返回: {"chapter_id":"chapter-01","revision":1,"verdict":"revise","scores":{"character":4,"setting":4,"timeline":3,"branch":4,"foreshadow":3,"playability":4},"issues":[{"location":"c1_s06","dimension":"timeline","severity":"major","desc":"……","fix":"……"}],"summary":"……"}
[main] model_request 调用工具: ["write_file"]
[main] tools 工具 write_file 返回: Updated file /notes/chapter-01-handover.md
[main] model_request 调用工具: （无）
```

从这段日志里你能看出三件事：

**第一，Subagent 的几百行中间过程，主 Agent 只收到一个 `task` 返回的 JSON。**

看 `[main > task:scene-writer]` 那几行——读四个文件、写文件、校验失败、改文件、再校验——全发生在子 Agent 自己的上下文里。主 Agent 看到的只是最后那个 `{chapter_id, revision, scene_count, ...}`。这就是**上下文隔离**：如果这些事都让主 Agent 自己做，它的上下文里会多出四份设定文件、两次校验报告、一次失败重试的记录。

**第二，子 Agent 自己会用工具闭环。**

写手不是“写完就交”，它自己会调 `validate_scene`，发现 blocker 自己改。这就是在子 Agent 提示词里写清工作流程的价值。

**第三，`task` 的返回值是结构化的。**

`validate_passed: true`、`verdict: "revise"`、`issues` 数组——主 Agent 可以据此做判断，而不是读一段“我觉得写得挺好但有一点点小问题”的散文。

## 上下文隔离到底省了多少？算笔账

咱们粗算一下（数字是估算，你用 LangSmith 或打印 token 用量能看到真实值）：

| 环节 | 主 Agent 自己干（预估 token） | 委派给 Subagent（主 Agent 只见结果） |
| --- | --- | --- |
| 读 world.md + 3 张角色卡 + 大纲 + flags | ~5000 | 0（子 Agent 读） |
| 写 10 个场景 + 2 轮校验返工 | ~12000 | 0 |
| 收回报 | 0 | ~300 |
| 审核过程 | ~8000 | ~400 |
| 合计进入主上下文的增量 | ~25000 | ~700 |

省下来的不是模型调用的总 token（子 Agent 那些照样要花），而是**主 Agent 每一轮都要重复发送的历史长度**。主 Agent 上下文越短，它每一轮的输入 token 越少、注意力越集中、越不容易在长对话里“变傻”。

所以，如果你的主 Agent 需要跑很多轮（比如要连写四章），委派几乎是必须的；如果只做一次性的小任务，委派的收益就不明显。

## 常见坑

**坑一：Subagent 不干活，主 Agent 全自己写了。**

最常见的原因是 `description` 写得太虚，或者主 Agent 的提示词里没有“必须委派”的强约束。两个办法一起上：description 写清“什么时候用它”，主 Agent 提示词里明确“世界观/角色卡/章节/审核四类工作必须委派，不得自己代写”。另外确认 `subagents` 已经传进 `createDeepAgent`，可以打印 `agent` 的工具列表确认 `task` 在不在。

**坑二：Subagent 说“读不了文件”。**

检查两点：一是 `backend` 是不是同一个 `FilesystemBackend`（子 Agent 共享主 Agent 的 backend）；二是如果你在 subagent 里显式写了 `tools: [...]`，在某些版本里可能会覆盖掉内置文件工具。真遇到这种情况，把 subagent 的 `tools` 字段去掉、让它继承即可，或者给它的 `middleware` 里单独放一个文件系统中间件。

**坑三：`responseFormat` 让主 Agent 收到的是 JSON 字符串，不是对象。**

主 Agent 拿到的是 `ToolMessage`，内容是 JSON 文本，它得自己读。这没问题，但在主 Agent 的提示词里要说明“task 返回的是 JSON，请据此判断是否通过，不要凭感觉”。

**坑四：审核员被要求“顺便改一下”。**

8.6 说过，审核和修改要分开。你已经把审核员设成只读了，主 Agent 提示词里也要写“审核员只返回问题，不修改文件”。返工是写手的活。

**坑五：并行委派写同一个文件。**

三张角色卡并行没问题，因为它们各写各的文件。但如果你让两个写手并行改同一个 `chapter-01.json`，一定会出现覆盖丢改动。**并行的前提是写集合不相交**，这条规则写进 `AGENTS.md`。

**坑六：串行链条断了。**

比如没等 `world.md` 写完就派角色设计，子 Agent 读不到文件，只能自己编。主 Agent 提示词里把依赖顺序写死，或者干脆在 8.10 的流程代码里分阶段调用，不让模型自己决定顺序。

## 本节小结

- 四个 Subagent 分工：`worldsmith`（world.md）、`character-designer`（characters/*.md，挂 character-consistency 技能）、`scene-writer`（scenes/*.json，挂 interactive-narrative 技能，返回 WriterReport）、`consistency-reviewer`（只读、挂 character-consistency 技能、返回 ReviewReport）。
- Subagent 配置要点：description 写“什么时候用”，systemPrompt 自带流程与铁律，tools 只给 `validate_scene`，`build_game` 只留给主 Agent，审核员用 `permissions` 禁止写，各自配独立 `model`/`temperature`。
- 主 Agent 通过 `task` 工具委派（参数是 `subagent_type` + `description`），任务描述必须带六项委派模板；独立子任务同轮并行、有文件依赖的串行（world → characters → outline → scenes → review）。
- 上下文隔离的价值：子 Agent 读文件、写文件、校验、返工的几千 token 中间过程全部留在它自己的窗口，主 Agent 只收到一个结构化结果；用 `stream({ subgraphs: true })` 能看到 `main > task:xxx` 这样的命名空间层级。
- 常见坑：不委派、读不了文件、JSON 回报、审核员越权修改、并行写同一文件、串行链条断掉。
