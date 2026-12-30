# 8.8 AI 剧情游戏 Agent 实战（中一）：Workspace、Skills 与主 Agent
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

上一节咱们用单 Agent 把第一章啃下来了，能玩、能校验。

但你现在回头看那个 `MINIMAL_PROMPT`，是不是觉得有点别扭：世界观、角色、节奏、分支、审核标准……全塞在一段提示词里，还塞不全。模型每次写场景，都要靠一段几百字的“规矩”回忆写作方法；你想改方法，就得改提示词；别的项目想复用这套方法，得复制粘贴。

这一节做三件事，把“临时工”升级成“有工作规范的项目组”：

1. 把工作区初始化做扎实：`world.md`、`characters/`、`outline.md`、`state/flags.json` 各就各位；
2. 把“互动剧情设计”方法沉淀成 Skill，把“角色一致性检查”也沉淀成 Skill；
3. 写主 Agent 的系统提示与工具，让它先老老实实产出设定与大纲，并且自己检查一遍。

这一节先不引入 Subagent（8.9 才加），咱们先看清楚“工作区 + Skill + 主 Agent”这三件套自己能跑出什么效果。

## 第一步：把工作区初始化做成脚本

8.7 里咱们是手动放 `brief.md`、`flags.json`、角色卡的，这不工程。项目应该有一个初始化入口：目录不存在就建，初始文件不存在就写，已存在的不覆盖。

`app/bootstrap.ts`：

```ts
// app/bootstrap.ts
/** 工作区初始化：建目录、写初始文件（已存在的不覆盖）。 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  BUILD_DIR,
  REVIEWS_DIR,
  REVISIONS_DIR,
  SCENES_DIR,
  SKILLS_DIR,
  WORKSPACE,
} from "./config";

const DIRS = [
  SCENES_DIR,
  REVIEWS_DIR,
  REVISIONS_DIR,
  BUILD_DIR,
  SKILLS_DIR,
  path.join(WORKSPACE, "characters"),
  path.join(WORKSPACE, "state"),
  path.join(WORKSPACE, "notes"),
];

const INITIAL_FILES: Record<string, string> = {
  "brief.md": `# 需求单：雾港来信

- 作品名：雾港来信（mist-harbor）
- 题材：都市悬疑，带一点轻奇幻
- 基调：克制、潮湿、慢热，结尾留余味
- 平台：浏览器，单文件 HTML，手机可看
- 篇幅：4 章，每章 8~12 个场景，3~5 个结局
- 语言：简体中文
- 主角：林晚，24 岁，雾港邮局夜班分拣员
- 禁用内容：血腥细节、说教式旁白、网络流行语
`,
  "state/flags.json": `{
  "flags": {
    "has_letter": { "type": "bool", "default": false, "desc": "是否把旧邮戳的信带在身上" },
    "trust_shen": { "type": "int", "default": 0, "desc": "沈舟对林晚的信任度，0~3" },
    "read_sister_mail": { "type": "bool", "default": false, "desc": "是否拆开了姐姐留下的那封无收件人信件" },
    "asked_xubo": { "type": "bool", "default": false, "desc": "是否向许伯打听过 1998 年的事" }
  },
  "endings_planned": ["ending_keep", "ending_ask", "ending_truth"]
}
`,
  "AGENTS.md": `# 雾港来信 · 工作区规则

## 目录约定
- \`brief.md\`：用户需求单（只读，任何角色不得修改）
- \`world.md\`：世界观；\`characters/*.md\`：角色卡；\`outline.md\`：大纲与伏笔表
- \`state/flags.json\`：变量与结局定义；新增变量必须先在这里登记
- \`scenes/chapter-XX.json\`：章节产物（唯一可信场景数据）
- \`reviews/\`：审核报告；\`revisions/\`：返工留档；\`notes/\`：草稿；\`build/\`：可玩 HTML

## 硬性规则
1. 所有产物用简体中文，UTF-8 编码，禁止网络流行语与说教式旁白。
2. 场景里的 \`speaker\` 只能是 \`narrator\` 或 \`characters/\` 里登记过的角色姓名。
3. 任何 \`effects\`/\`requires\` 用到的变量必须在 \`state/flags.json\` 中声明。
4. 不得修改 \`brief.md\`、\`revisions/\`；修改设定文件必须写明理由。
5. 每次交付产物前，调用 \`validate_scene\` 自检，有 blocker 必须修完。

## 委派任务模板（派给 Subagent 时必须按此格式）
【目标】…… 【输入文件】…… 【输出路径】…… 【验收标准】…… 【禁止事项】…… 【返回格式】……
`,
};

export function initWorkspace(): string[] {
  const created: string[] = [];
  for (const dir of DIRS) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const [rel, content] of Object.entries(INITIAL_FILES)) {
    const target = path.join(WORKSPACE, rel);
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf-8");
      created.push(rel);
    }
  }
  return created;
}

// 直接运行本文件时初始化：npx tsx app/bootstrap.ts
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const created = initWorkspace();
  console.log("已初始化：", created.length > 0 ? created : "（文件均已存在，未覆盖）");
}
```

注意初始化只写“骨架文件”，**不写 `world.md` 和角色卡**——那两样是要主 Agent 根据 `brief.md` 创作出来的。你如果手写死了，Agent 就成了抄写员。

## 第二步：把方法沉淀成 Skill

8.4 已经讲过 Skill 的规范，这里直接把项目里要用的两个 Skill 写全。

### Skill 一：interactive-narrative

目录：

```text
workspace/skills/interactive-narrative/
├── SKILL.md
├── references/
│   ├── branch-patterns.md
│   └── pacing.md
├── scripts/
│   └── validate-scene.ts
└── assets/
    └── scene-template.json
```

`SKILL.md`：

```markdown
---
name: interactive-narrative
description: 设计互动剧情游戏的分支结构、场景节奏与玩家选项。当需要把章节大纲拆成可玩场景、编写分支与结局、设计有差异的选项、安排伏笔回收或检查可玩性时使用。适用于文字冒险、分支叙事、互动小说类创作。
---

# 互动剧情设计

## 适用场景
- 把章节大纲拆成一个个可玩场景；
- 为场景设计 2~4 个有意义的选择；
- 安排分支汇合与结局条件；
- 检查“玩起来是否有意思”。

不适用：世界观设定、角色卡、纯线性散文。

## 工作流程
1. **先读全局**：读 `outline.md`、`state/flags.json`、相关 `characters/*.md`，确认本章目标、出场角色、伏笔、可用变量。
2. **画场景骨架**：先写场景 id、标题、去向（`next`），确保从 `start_scene` 全部可达、非结局场景无死路。
3. **填选项**：每个场景 2~4 个选项，参考 `references/branch-patterns.md` 选分支模式；选项文字让玩家知道“我在做什么”，但不剧透后果。
4. **控节奏**：按 `references/pacing.md` 安排紧张与舒缓的比例，每章至少一处“安静时刻”。
5. **落变量**：选项后果必须写进 `effects`（`set`/`add`），变量名必须在 `state/flags.json` 中声明；条件选项用 `requires`。
6. **自检**：在项目根目录运行 `npx tsx workspace/skills/interactive-narrative/scripts/validate-scene.ts scenes/chapter-01.json`，或调用 `validate_scene` 工具；有 blocker 必须修完。

## 选项设计原则
- 差异要真实：三个选项不能只有文字不同、结果相同；每个选项至少影响一个变量或通向不同场景。
- 没有标准答案：选项体现态度与代价，不设“正确选项”。
- 信息对等：别让玩家一眼看出哪个是“好人选项”，但也不能骗人。
- 后果可感知：选择之后 1~2 个场景内，让玩家看到这个选择的痕迹。

## 检查清单
- [ ] 非结局场景至少 2 个选项，选项 id 唯一
- [ ] 每个 `next` 指向已存在的场景或某个 `ending.id`
- [ ] 从 `start_scene` 所有场景可达，非结局场景无死路
- [ ] 至少 2 个可达结局
- [ ] `effects` / `requires` 用到的变量都已在 `state/flags.json` 声明
- [ ] 本章埋下的伏笔在 `outline.md` 的伏笔表里登记

## 参考资源
- `references/branch-patterns.md`：四种分支结构（汇合型、假分支、蝴蝶效应、限时选择），决定分支形态时读。
- `references/pacing.md`：单章节奏安排与安静时刻写法，安排场景顺序时读。
- `scripts/validate-scene.ts`：场景 JSON 校验脚本（只用 Node 内置模块，无第三方依赖），写完必跑。
- `assets/scene-template.json`：场景 JSON 最小模板，新建章节时复制。
```

`references/branch-patterns.md`：

```markdown
# 四种常用分支结构

## 1. 汇合型
A → B/C → D。两条分支在 D 汇合，用变量记录玩家走过哪条。
适合：中段推进，保证主线不断。
风险：汇合后的文本至少要提一句来路，否则分支白做。

## 2. 假分支
A → B/C → B。两条路结果相同，只是描述不同。
适合：营造参与感的日常场景；每章最多 1 次。
风险：玩家识破后会觉得被耍。

## 3. 蝴蝶效应
早期小选择影响后期大节点甚至结局。
适合：第一章埋、第四章收的关键变量（如 trust_shen）。
风险：分支爆炸，同一章最多展开两个关键变量。

## 4. 限时选择
高张力场景里给 2 个（最多 3 个）选项，代价都很大。
适合：章节高潮。
风险：选项要好懂，不能考阅读理解。
```

`references/pacing.md`：

```markdown
# 单章节奏表（8~12 场景）

| 阶段 | 场景占比 | 任务 |
| --- | --- | --- |
| 起 | 前 2 个 | 建立场景与悬念，给玩家第一个选择 |
| 承 | 中间 3~5 个 | 推进信息、暴露代价，安排一处安静时刻 |
| 转 | 倒数 2~3 个 | 高潮或关键抉择，集中使用限时选择 |
| 合 | 最后 1 个 | 收束本章、留一个下一章的钩子 |

安静时刻：不推进主线、只写环境与人物小动作的场景，用来给玩家喘口气，也让后面的紧张更有效。
```

`scripts/validate-scene.ts` 是给 Skill 用的入口，真正规则只有一份，在 `app/contract.ts`：

```ts
// workspace/skills/interactive-narrative/scripts/validate-scene.ts
/**
 * 校验 scenes/*.json：结构、分支可达性、变量与角色引用。
 *
 * 用法（在项目根目录执行）：
 *   npx tsx workspace/skills/interactive-narrative/scripts/validate-scene.ts scenes/chapter-01.json
 *
 * 规则实现见 app/contract.ts。本脚本是给 Skill 调用的统一入口；若要把这个技能搬到别的项目，
 * 把 app/contract.ts 复制到本脚本同目录，并把下面的导入改成 ./contract 即可。
 */
import { main } from "../../../../app/contract";

process.exit(main(process.argv.slice(2)));
```

`assets/scene-template.json`：

```json
{
  "schema_version": "1.0",
  "chapter_id": "chapter-01",
  "title": "雾中来信",
  "revision": 1,
  "start_scene": "c1_s01",
  "scenes": [
    {
      "id": "c1_s01",
      "title": "分拣台上的旧邮戳",
      "speaker": "narrator",
      "text": "（150~220 字正文）",
      "effects": null,
      "choices": [
        { "id": "c1_s01_a", "text": "（选项文字，<=24 字）", "next": "c1_s02", "requires": null, "effects": { "set": { "has_letter": true } } },
        { "id": "c1_s01_b", "text": "（选项文字，<=24 字）", "next": "c1_s01", "requires": null, "effects": null }
      ],
      "ending": null
    }
  ]
}
```

### Skill 二：character-consistency

`workspace/skills/character-consistency/SKILL.md`：

```markdown
---
name: character-consistency
description: 检查剧情中的角色言行是否符合角色卡设定，发现人设崩坏、称呼混乱、信息越权与时间线冲突。当需要审核章节 JSON、复核角色台词，或在写角色卡时补充行为边界与禁用表达时使用。
---

# 角色一致性检查

## 输入
`characters/*.md`（角色设定）、`scenes/chapter-XX.json`（待审章节）、`outline.md`（时间线与伏笔表）。

## 检查步骤
1. 建角色索引：抽出每个角色的姓名、说话方式、底线、已知信息。
2. 逐场景扫描，按 `speaker` 与台词内容对照角色卡，重点抓四类：
   - 语言风格不符（如林晚说出长篇抒情句）；
   - 行为越界（做了角色卡里明确不会做的事）；
   - 称呼混乱（同一场景里对同一角色用了不一致的叫法）；
   - 信息越权（角色说出当前时间点不可能知道的事）。
3. 对照时间线：场景里的时间、天气、地点与 `outline.md` 核对。
4. 输出问题清单：每条写清 `location`（场景 id）、`severity`（blocker/major/minor）、`desc`、`fix`，不要只给结论。

## 严重级别
- blocker：直接违背角色底线或核心事实，必须改；
- major：语言风格或动机明显不符，建议改；
- minor：可解释的细节偏差，可放行。

完整评分表见 `references/review-checklist.md`。
```

`references/review-checklist.md` 写六维评分表（每维 1~5 分，3 分以下算 major），跟 8.6 的表对应。

## 第三步：主 Agent 的系统提示

工作区和 Skill 都准备好了，现在写主 Agent 的提示词。放 `app/prompts.ts`：

```ts
// app/prompts.ts
export const MAIN_PROMPT = `你是互动剧情游戏《雾港来信》的主控制作人（producer），在工作区里统筹整个创作流程。

## 你的工作区
- brief.md：需求单（只读，最高优先级）
- world.md：世界观；characters/*.md：角色卡；outline.md：大纲与伏笔表
- state/flags.json：变量与结局定义
- scenes/chapter-XX.json：章节场景（唯一可信产物）
- reviews/、revisions/、notes/、build/
- skills/：可用方法论（interactive-narrative、character-consistency）

## 工作原则
1. 先读后写：动手前先读 brief.md 和相关设定文件，不要凭印象创作。
2. 计划先行：接到任务先用 todo 工具列出步骤，每完成一步更新状态。
3. 单一事实源：设定以 world.md / characters/ / outline.md 为准；发现矛盾先改文件并说明理由。
4. 产物落文件：结论写进对应文件，不要只在回复里说。
5. 写完必检：场景 JSON 写完调用 validate_scene，有 blocker 必须修完。
6. 方法看 Skill：设计分支/节奏时按 interactive-narrative 的方法；评论角色言行时按 character-consistency。

## 第一阶段（设定阶段）交付
- world.md：地点、雾季规则、时间线、关键道具（400~800 字）
- characters/lin-wan.md、shen-zhou.md、xu-bo.md：每人七项（身份/欲望/恐惧/说话方式/底线/已知信息/人物弧光）
- outline.md：四章大纲 + 伏笔表（埋在哪章、收在哪章）
- state/flags.json：补齐本章需要的变量（不删除已有变量）

## 第二阶段（章节阶段）交付
- scenes/chapter-XX.json：按 interactive-narrative 的流程与模板产出，通过 validate_scene 后调用 build_game。

## 约束
- 不修改 brief.md；不删除 revisions/；
- 不在场景中新增 flags.json 未声明的变量；
- 交付时给出简短报告：产物路径、完成项、遗留问题。
`;
```

这段提示词有四个特点，你写自己的项目时可以直接借鉴：

- **把工作区地图写进去**：模型知道每个文件是干嘛的，才不会乱放东西；
- **把流程写成编号条款**：“先读后写、计划先行、写完必检”，比“请认真完成”有用一百倍；
- **把交付物写成清单**：第一阶段交什么、第二阶段交什么，每条都有数量或字数约束；
- **把 Skill 的名字点出来**：告诉它有哪些方法可用，配合 `skills` 参数的目录，模型才知道什么时候去读。

## 第四步：组装主 Agent

`app/agent.ts`（8.8 版本，先不带 Subagent）：

```ts
// app/agent.ts
import { createDeepAgent, FilesystemBackend } from "deepagents";
import { todoListMiddleware } from "langchain";

import { WORKSPACE } from "./config";
import { getChatModel } from "./llm";
import { MAIN_PROMPT } from "./prompts";
import { buildGame, validateScene } from "./tools";

export function buildMainAgent() {
  return createDeepAgent({
    model: getChatModel(0.5),
    systemPrompt: MAIN_PROMPT,
    tools: [validateScene, buildGame],
    skills: ["/skills/"], // 相对 backend 根目录，即 workspace/skills/
    memory: ["/AGENTS.md"], // 常驻规则
    backend: new FilesystemBackend({ rootDir: WORKSPACE, virtualMode: true }),
    middleware: [todoListMiddleware()],
    name: "producer",
  });
}

const { initWorkspace } = await import("./bootstrap");
const bootstrapped = initWorkspace();
console.log("初始化工作区：", bootstrapped.length > 0 ? bootstrapped : "（已存在）");

const agent = buildMainAgent();
const result = await agent.invoke({
  messages: [
    {
      role: "user",
      content:
        "按 brief.md 完成第一阶段：产出 world.md、characters/ 下三位角色的角色卡、" +
        "outline.md（四章大纲+伏笔表），并确认 state/flags.json 的变量够用。" +
        "完成后自检：角色是否都在、大纲是否覆盖四章、变量是否被引用到，然后汇报。",
    },
  ],
});
console.log(result.messages.at(-1)?.content);
```

跑：

```bash
npx tsx app/agent.ts
```

这里有个细节值得说：`skills: ["/skills/"]` 和 `memory: ["/AGENTS.md"]` 里的路径是**相对后端根目录**的 POSIX 路径，而咱们的后端根目录就是 `workspace/`。你写成 `workspace/skills/` 反而找不到——因为后端会把 `/workspace/skills/` 解析成 `workspace/workspace/skills/`。这类路径问题，我第一次也踩过。

跑完之后，打开工作区看结果：(运行一次 30 秒到两分钟，取决于模型速度)

```text
workspace/
├── AGENTS.md
├── brief.md
├── world.md              ← 新增
├── outline.md            ← 新增
├── characters/
│   ├── lin-wan.md        ← 新增
│   ├── shen-zhou.md      ← 新增
│   └── xu-bo.md          ← 新增
├── state/flags.json
├── notes/plan.md         ← 可能新增
└── skills/...
```

`world.md` 大致长这样：

```markdown
# 雾港来信 · 世界观

## 地点
雾港是东海边一座人口不到二十万的旧港城。城分三层：山上的气象站与灯塔、半山腰的老邮局、
山脚的码头与渔市。雾季一到，码头整夜亮着防雾灯，灯下十米之外什么都看不见。

## 雾季规则
每年秋末，海雾连续七天不散，称为雾季。雾季期间会出现"误投的信"：信封上没有寄件人，
邮戳却是 1998 年 11 月 7 日。老邮局的夜班分拣员必须在当夜把信重新投递；
若信被压到天亮，寄信人没来得及说出口的话会以另一种方式在城里应验——一句道歉变成一场争吵，
一句告别变成一次不告而别。

## 时间线
- 1998 年雾季：第一批误投的信出现，许伯刚进邮局当年夜班分拣员。
- 2022 年雾季最后一晚：林秋值班，此后失踪。
- 现在：林晚成为夜班分拣员，第一次独立值雾季的班。

## 关键道具
- 无寄件人的旧邮戳信 （邮戳 1998-11-07）
- 07 号铜钥匙：老邮局后院档案室的门钥匙，许伯带在身上
- 气象站潮汐表：沈舟随身携带，上面记着 1998、2022 两个雾季异常潮位
```

`outline.md` 大致长这样：

```markdown
# 雾港来信 · 大纲

## 章节规划
| 章 | 标题 | 本章目标 | 关键选择 | 结局影响 |
| --- | --- | --- | --- | --- |
| 1 | 雾中来信 | 林晚收到 1998 年旧邮戳信，决定如何处置 | 退回 / 交给许伯 / 拆开 | read_sister_mail |
| 2 | 灯下的潮汐表 | 沈舟发现 2022 年雾季潮位异常 | 告不告诉他真相 | trust_shen |
| 3 | 07 号铜钥匙 | 后院档案室与 1998 年的登记簿 | 拿钥匙 / 借钥匙 / 不碰 | asked_xubo |
| 4 | 姐姐的地址 | 林秋失踪真相与最后一封误投信 | 按下一章结局条件收束 | 三结局 |

## 伏笔表
| 伏笔 | 埋 | 收 |
| --- | --- | --- |
| 邮戳为什么是 1998-11-07 | 第一章 | 第三章 |
| 沈舟父亲的旧潮汐表 | 第二章 | 第四章 |
| 许伯从不提 2022 年雾季 | 第一章 | 第三章 |
```

### 自检输出长什么样

别忘了提示词里让主 Agent 自检。一次典型汇报：

```text
第一阶段已完成并自检：
- 产物：world.md（约 620 字）、outline.md（四章 + 三条伏笔）、characters/lin-wan.md、shen-zhou.md、xu-bo.md
- 自检结果：
  1. 角色：3/3 已建卡，字段 7 项齐备
  2. 大纲：四章齐全，每章有本章目标与关键选择；结局条件对应 flags 中三个结局规划
  3. 变量：read_sister_mail、trust_shen、asked_xubo、has_letter 均已在 outline.md 中被章节引用
- 遗留问题：flags.json 中暂无 ending_truth 的细化条件，建议第二章定稿后再补
```

如果你发现主 Agent 跳过自检直接说“完成了”，八成是提示词里“自检”写得太虚。把它变成可检查的三个问题（角色是否都在、大纲是否覆盖四章、变量是否被引用），模型就容易照做。

这里还要提醒一句：**自检是“模型自查”，不等于验收。** 主 Agent 说“三个角色都在”，你最好自己 `ls characters/` 对数；它说“大纲覆盖四章”，你就打开 `outline.md` 看是不是真有四行。模型的汇报是线索，文件才是事实。等你把 8.9 的审核 Subagent 和 8.10 的返工闭环加上之后，“验收”这一步会由代码和独立审核员接手，但人仍要抽查。

## 第五步：怎么确认 Skill 真的生效了

技能写完了、`skills: ["/skills/"]` 也传了，不代表模型真的会用。咱们用三个“可观察信号”来判断，别凭感觉：

**信号一：启动时系统提示里能看到技能目录。** 先用 8.4 写的兜底加载器打印一次目录，确认两个技能都能被扫到：

```ts
// app/check-skills.ts
import { buildSkillCatalog } from "./skills";

console.log(buildSkillCatalog());
```

预期输出：

```text
## 可用技能（需要时先用 load_skill 读全文，再决定是否读参考资料）
- character-consistency: 检查剧情中的角色言行是否符合角色卡设定，发现人设崩坏、称呼混乱、信息越权与时间线冲突。……
- interactive-narrative: 设计互动剧情游戏的分支结构、场景节奏与玩家选项。当需要把章节大纲拆成可玩场景、编写分支与结局……
```

如果这里只列出零个或一个技能，说明目录层级、目录名与 `name` 不一致、或者 frontmatter 少了 `---`。Deep Agents 自带的加载逻辑更严格，它跳过某个技能时不一定报错，所以先用这个脚本自查最省事。

**信号二：运行时的工具调用里出现读取 SKILL.md 的记录。** 把 `stream({ streamMode: "updates" })` 打开，看模型有没有先 `read_file("/skills/interactive-narrative/SKILL.md")`，再去读 `references/branch-patterns.md`，最后才开始写场景。这个顺序出现了，说明渐进式披露真的在工作；如果它一上来就直接写 JSON，说明 `description` 没吸引力或者主 Agent 提示词没让它“先看技能”。

**信号三：产出里用上了技能约定的“专有词汇”。** 比如场景骨架说明里出现“汇合型”“限时选择”这些只在参考资料里出现的词，选项的 `effects` 里用的是 `flags.json` 声明过的变量名，场景末尾还附了检查清单的打勾结果。这些细节骗不了人——模型没读技能，是编不出这套术语的。

最后给个排查顺序，技能“看起来没生效”时按这个来：先看 `ls skills/` 有没有那个目录，再看目录名与 `name` 是否一致，再看 frontmatter 有没有被 `---` 包住，最后看创建 Agent 时路径是不是相对后端根目录写的。四步走完，九成的“技能没加载”都能解决。

还有一点设计上的取舍：**这两个 Skill 不要塞进 `AGENTS.md`。** 常驻规则每轮都发，方法论按需加载才省钱；`AGENTS.md` 里只写“设计剧情时按 interactive-narrative 的方法来”这一句指路的话，剩下的让模型自己去读。

## 常见坑

**坑一：Skill 没被加载。**

典型原因有三：目录层级不对（必须是 `workspace/skills/<技能名>/SKILL.md`）、`name` 与目录名不一致、frontmatter 没写 `---`。验证办法：`ls skills/` 看得到目录，再让主 Agent “列出可用技能”。

**坑二：主 Agent 直接开始写章节，把第一阶段跳过了。**

提示词里要把阶段写死，并且用户消息要明确“只做第一阶段”。真实项目里更好的做法是把阶段拆成两个入口函数（`runPhase1` / `runPhase2`），由代码控制，不指望模型自觉。

**坑三：修改了 `flags.json` 里的默认值。**

主 Agent 可能把 `trust_shen` 的默认值改成 1 让它“更好写”，这会破坏结局条件。工作区规则里写清“不得改已有变量的默认值”，并且审核时用 diff 看。

**坑四：把 `AGENTS.md` 写成了世界观设定。**

`AGENTS.md` 是常驻规则，每轮都加载；塞进去两千字设定，每轮都多烧两千 token。设定放 `world.md`，用的时候读。

**坑五：`temperature` 设太高。**

设定阶段需要稳定，`temperature: 0.5` 足够；写手阶段可以到 0.7。审核员必须 0.1 甚至 0。把温度当“创意旋钮”统一设为 1.0，你会发现设定文件里冒出奇怪的专有名词。

**坑六：角色卡文件名和角色 ID 对不上。**

`characters/lin-wan.md` 里 H1 写“林晚”，列表里角色 ID 写 `lin_wan` 或者 `linwan`，后面写场景时到底该用哪个？约定是：文件名、角色 ID 都用小写连字符，场景里的 `speaker` 用 H1 的中文姓名。三者各司其职，别混用，也别让模型自由发挥。

**坑七：把 Skill 文件当普通文档改来改去。**

Skill 是团队知识资产，改之前想清楚：改的是“流程”还是“某个项目的特例”？项目特例应该写进 `AGENTS.md` 或 `brief.md`，Skill 只放可复用的通用方法。否则下个项目一堆“雾港特供”规则，技能就废了。

## 本节小结

- 工作区初始化做成 `app/bootstrap.ts`：只建目录和骨架文件（`brief.md`、`AGENTS.md`、`state/flags.json`），不覆盖已有文件，也不写死设定。
- 两个 Skill：`interactive-narrative`（流程、选项原则、检查清单、四种分支模式、节奏表、校验脚本、模板）和 `character-consistency`（角色索引、四类问题、三级严重度）；脚本用薄包装 `validate-scene.ts` 复用 `app/contract.ts`，规则只维护一份。
- 主 Agent 的提示词包含工作区地图、工作原则六条、两阶段交付清单与约束；用 `createDeepAgent({ skills: ["/skills/"], memory: ["/AGENTS.md"], middleware: [todoListMiddleware()], backend: new FilesystemBackend({ rootDir: WORKSPACE, virtualMode: true }) })` 组装。
- 第一阶段让主 Agent 产出 `world.md`、三张角色卡、`outline.md` 并自检；自检要写成可回答的具体问题，汇报里给出产物路径与遗留问题。
- 常见坑集中在：Skill 路径与命名、阶段跳步、乱改 flags 默认值、`AGENTS.md` 过重、`temperature` 过高。
