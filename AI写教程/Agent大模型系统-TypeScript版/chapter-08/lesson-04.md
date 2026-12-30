# 8.4 Agent Skills：把剧情设计方法封装成按需加载的可复用能力
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

上一节咱们把工作区搭起来了：设定、大纲、场景都能落成文件。但还缺一样东西——**方法**。

比如你想让 Agent 写出来的分支剧情“像那么回事”，总得告诉它一些门道：一章放几个关键选择、每个选项要给玩家什么信息、什么时候该收束、怎么埋伏笔、怎么避免“点哪个都一样”。

这些话你当然可以塞进系统提示。但塞进去之后你会发现两个问题：第一，系统提示越来越长，每轮都在烧 token；第二，不同的活儿需要不同的方法，写角色卡用不上“分支设计”，做审核用不上“节奏控制”，全塞一起，模型反而抓不住重点。

这一节咱们就解决这件事：**把领域方法论封装成 Skill，按需加载。**

## 一个真实的纠结：方法论该放哪

咱们先把三种常见做法摆出来对比。

**做法一：全写进系统提示。**

```text
你是互动剧情游戏的设计师。要注意：
1. 每章设置 3~5 个关键选择……
2. 选项之间要有真实差异……
……（此处省略两千字）
```

问题是：不管当前在做世界观、写角色还是审分支，这两千字每轮都在。上下文被固定开销吃掉一大块，而且它和别的指令混在一起，容易被稀释。

**做法二：全写进工具描述。**

把方法论拆成十几个工具，每个工具的 `description` 写一段设计原则，模型调哪个工具就读哪段。

问题是：工具是“给模型执行动作用的”，不是“给模型读的书”。工具一多，模型选工具就会犹豫、选错，而且工具描述短得可怜，根本写不下完整的方法论。

**做法三：每次任务来了，外部代码把方法论拼进用户消息。**

能跑，但你就得维护一套“什么任务拼哪段文字”的路由逻辑，换个模型、换个场景又要改，复用在别的项目上很难。

那有没有一种形态，能做到“平时只占一点点位置，用到时才展开全文，还能带上参考资料和脚本”？

有，这就是 **Agent Skills**。

## Skill 是什么：一个带说明书的文件夹

先给定义：

> **Skill 是一个文件夹，里面至少有一个 `SKILL.md`，用来说明“这个技能能干什么、什么时候用、具体怎么做”；它还可以带上参考资料、脚本和模板。**

目录结构长这样：

```text
skills/
└── interactive-narrative/
    ├── SKILL.md                      # 必需：元数据 + 使用说明
    ├── references/                   # 可选：用到才读的参考资料
    │   ├── branch-patterns.md
    │   └── pacing.md
    ├── scripts/                      # 可选：可以直接运行的脚本
    │   └── validate-scene.ts
    └── assets/                       # 可选：模板、清单等静态资源
        └── scene-template.json
```

这套规范叫 **Agent Skills**，目前由 agentskills.io 维护，LangChain 的 Deep Agents、Claude 的 Agent Skills 等都遵循它。规范里对 `SKILL.md` 的开头（YAML frontmatter）只有两个必填字段：

```markdown
---
name: interactive-narrative
description: 为互动剧情游戏设计分支结构与选项节奏。当需要设计章节场景、玩家选择、分支汇合、伏笔回收或检查可玩性时使用。
---
```

两个字段有硬性约束，你写的时候要留神：

| 字段 | 约束 | 建议 |
| --- | --- | --- |
| `name` | 最多 64 字符；只能小写字母、数字、连字符；不能以连字符开头或结尾；不能有连续两个连字符；**必须和父目录名一致** | 跟目录同名，如 `interactive-narrative` |
| `description` | 1~1024 字符，非空 | 写清“做什么 + 什么时候用 + 触发关键词”，这是模型决定用不用它的唯一依据 |

注意 `name` 必须跟文件夹同名这条。很多人把文件夹叫 `narrative`，里面写 `name: interactive-narrative`，加载器一校验就报错，或者干脆被跳过。

除了这两个，还可以有 `license`、`compatibility`、`metadata`、`allowed-tools` 等可选字段，不强求。

## 渐进式披露：为什么它能“平时不占地方”

Skill 最核心的设计叫 **渐进式披露（Progressive Disclosure）**。它把信息分成三层，一层比一层详细，只有在需要的时候才加载下一层：

```text
第 1 层：元数据（启动时）
  SKILL.md 的 name + description
  → 放进系统提示，每个技能大概只占几十到一两百 token

        │ 模型判断“这个任务用得上它”
        ▼

第 2 层：使用说明（调用时）
  用 read_file 读完整的 SKILL.md 正文
  → 规范建议正文控制在 500 行 / 5000 token 以内

        │ 说明里说“遇到分支结构问题去看 references/branch-patterns.md”
        ▼

第 3 层：资源（按需）
  references/ 里的文档、scripts/ 里的脚本、assets/ 里的模板
  → 模型自己决定读不读、跑不跑
```

打个比方：第 1 层像是书架侧面的标签，你扫一眼就知道这本书讲什么；第 2 层是翻开目录和正文；第 3 层是附录里的详细图表和随书光盘。**你不会把整座图书馆都搬进脑子里，而是需要哪本抽哪本。**

Deep Agents 里，这个机制由 `SkillsMiddleware`（JS 包里对应 `createSkillsMiddleware`，`createDeepAgent` 会在传了 `skills` 时自动挂上）实现：启动时扫描 `skills` 参数给的路径，解析每个 `SKILL.md` 的元数据注入系统提示；模型决定用哪个技能后，它用普通的 `read_file` 去读正文；正文里提到参考资料，模型再用 `read_file` 去读。整个过程不需要什么特殊工具，就是文件读写。

## 跟 tool、prompt、MCP 到底啥区别

这是面试和架构评审里必问的问题，咱们一次说清：

| 维度 | System Prompt | Tool | Skill | MCP |
| --- | --- | --- | --- | --- |
| 本质 | 每轮都带的指令 | 模型能调用的函数 | 按需加载的说明书 + 脚本 + 资料 | 连接外部服务/工具的协议 |
| 加载时机 | 永远 | 永远（工具列表每轮都发） | 元数据永远在，正文按需 | 连接后工具列表常驻 |
| 占用上下文 | 固定且大 | 每个工具定义都占 | 空闲时极小，用时才展开 | 取决于暴露的工具数 |
| 能执行代码吗 | 不能 | 能 | 能（scripts 里的脚本，由 Agent 通过文件/沙箱执行） | 能（远程工具） |
| 典型用途 | 人设、硬性约束 | 查询、写入、计算 | 方法论、工作流、领域知识 | 接数据库、SaaS、外部 API |
| 谁维护 | 应用开发者 | 应用开发者 | 更像是“团队知识资产”，可复用、可版本化 | 外部服务方 |

一句话版本：

- **Prompt 是“规矩”**，每轮都要听；
- **Tool 是“手”**，用来做事；
- **Skill 是“手册”**，做事之前翻到对应那一页；
- **MCP 是“插座标准”**，用来把外部系统接进来。

再强调一个容易混的点：**Skill 不是 Tool**。你不能在 Skill 里写一个函数让模型“调用”它——Skill 是文本说明，模型读了之后按说明去调用已有的工具（比如 `read_file` 读参考资料、用工具跑脚本）。当然，Deep Agents 后来加了一个扩展：可以在 Skill 的 `metadata.include_tools` 里声明“读了这个技能后开放哪些工具”，这属于框架的增强，不是规范本身，咱们知道有这回事就行。

## 给项目写两个 Skill

来，动手。咱们给《雾港来信》写两个 Skill：

1. `interactive-narrative`：互动剧情设计方法——分支结构、节奏、选项设计、检查清单；
2. `character-consistency`：角色一致性检查方法——怎么对照角色卡找“人设崩坏”。

### Skill 一：interactive-narrative

`workspace/skills/interactive-narrative/SKILL.md`：

```markdown
---
name: interactive-narrative
description: 设计互动剧情游戏的分支结构、场景节奏与玩家选项。当需要规划章节场景、编写分支与结局、设计选项差异、安排伏笔回收，或检查可玩性时使用。适用于文字冒险、分支叙事、互动小说类创作。
---

# 互动剧情设计

## 适用场景

- 需要把章节大纲拆成一个个可玩场景时；
- 需要为场景设计 2~4 个有意义的选择时；
- 需要安排分支汇合、结局条件时；
- 需要审查“玩起来是否有意思”时。

不适用：纯线性散文写作、角色卡设定、世界观构建——那些用对应的工作区文件即可。

## 设计流程

1. **先看全局**：读 `outline.md` 和 `state/flags.json`，确认本章目标、出场角色、需要埋/收的伏笔、可用变量。
2. **画场景骨架**：先只写场景 ID、一句话标题、去向（`next`），确认没有死路、没有无法到达的场景。
3. **填选项**：每个场景 2~4 个选项，按 `references/branch-patterns.md` 的四种分支模式挑选；选项文字要让玩家知道“我在做什么”，但不要剧透后果。
4. **控节奏**：按 `references/pacing.md` 安排紧张与舒缓场景的比例，每章至少一个“安静时刻”。
5. **落变量**：选项带来的后果必须体现在 `effects`（set/add）上，且变量名必须在 `state/flags.json` 里声明过。
6. **自检**：写完后在项目根目录运行 `npx tsx workspace/skills/interactive-narrative/scripts/validate-scene.ts <场景文件路径>`，把报错逐条修掉，再对照下面的检查清单。

## 选项设计原则

- **差异要真实**：三个选项不能只有文字不同、结果相同；每个选项至少影响一个变量或通向不同场景。
- **没有绝对正确项**：选项体现性格与代价，不设“标准答案”。
- **信息对等**：选项文字不能让玩家一眼看出“哪个是好人选项”，代价要藏一点、但不骗人。
- **后果可感知**：选择之后 1~2 个场景内，要让玩家看到这个选择留下的痕迹（一个 flag、一句台词、一个道具）。

## 检查清单

- [ ] 每个非结局场景至少有 2 个选项，且选项 `id` 唯一
- [ ] 每个选项的 `next` 都指向存在场景，或指向某个结局
- [ ] 从 `start_scene` 出发，所有场景可达；所有非结局场景没有死路
- [ ] 至少 2 条路径能走到不同结局
- [ ] 选项 `effects` 里的变量都在 `state/flags.json` 中声明
- [ ] 本章埋下的伏笔在 `outline.md` 的伏笔表里有登记

## 参考资料

- `references/branch-patterns.md`：四种常用分支结构（汇合型、假分支、蝴蝶效应、限时选择），需要决定分支形态时读。
- `references/pacing.md`：单章节奏安排与“安静时刻”写法，需要安排场景顺序时读。
- `scripts/validate-scene.ts`：场景 JSON 的结构与可达性校验脚本，写完必跑。
- `assets/scene-template.json`：场景 JSON 的最小模板，新建章节时复制。
```

`references/branch-patterns.md` 写四种模式（这是 Level 3，正文里按需读）：

```markdown
# 四种常用分支结构

## 1. 汇合型（最稳）
A → B/C → D。两条分支在 D 重新汇合，用变量记录玩家走了哪条。
适合：中段推进，保证主线不断。
风险：分支差异容易被抹平，汇合后的文本至少要提一句来路。

## 2. 假分支（慎用）
A → B/C → B。两条路结果相同，只是描述不同。
适合：营造“参与感”的日常场景；每章最多用 1 次。
风险：玩家一旦识破，会觉得被耍。

## 3. 蝴蝶效应（重结构）
早期小选择改变后期大节点，甚至决定结局。
适合：第一章埋、第四章收的关键变量（如 trust_shen）。
风险：分支爆炸，严禁在三个以上节点同时展开。

## 4. 限时选择（强节奏）
在一个高张力场景里给 2 个（最多 3 个）选项，代价都很大。
适合：章节高潮。
风险：选项要好理解，不能考阅读理解。
```

`references/pacing.md` 简要写节奏表：每章 8–12 场景，开头 2 场景建立场景与悬念，3–7 场景发展+选择，8–10 场景高潮，末尾 1 场景收束并预告下一章；安静时刻。

`scripts/validate-scene.ts` 是那个校验脚本，咱们到 8.10 才把它的完整代码写出来，这里先在 SKILL.md 里引用它。`assets/scene-template.json` 给个最小模板。

### Skill 二：character-consistency

`workspace/skills/character-consistency/SKILL.md`：

```markdown
---
name: character-consistency
description: 检查剧情中的角色言行是否符合角色卡设定，发现人设崩坏、称呼混乱、能力越界、时间线冲突。当需要审核章节草稿、复核角色台词，或在写角色卡时补充“行为边界”与“禁用表达”时使用。
---

# 角色一致性检查

## 输入

- `characters/*.md`：每个角色的身份、欲望、恐惧、说话方式、底线、已知信息；
- `scenes/chapter-XX.json`：待审章节；
- `outline.md`：时间线与伏笔表。

## 检查步骤

1. **建角色索引**：从角色卡抽出每个角色的 `id`、称呼、说话方式、底线。
2. **逐场景扫描**：按 `speaker` 字段分组，逐句对照角色卡。重点抓四类问题：
   - 语言风格不符（比如林晚突然说出长篇大论的抒情句）；
   - 行为越界（碰了角色卡里明确说“不会做”的事）；
   - 称呼混乱（同一场景内对同一角色用了不同叫法，且不是刻意设计）；
   - 信息越权（角色说出了他在当前时间点不可能知道的事）。
3. **对照时间线**：把场景里出现的时间、天气、地点与 `outline.md` 核对。
4. **输出问题清单**：每条问题写清 `location`（场景 ID）、`severity`（blocker/major/minor）、`desc`、`fix` 建议；不要只给结论。

## 判断标准

- **blocker**：直接违背角色卡底线或已知核心事实，必须改；
- **major**：语言风格或动机明显不符，影响代入感，建议改；
- **minor**：可解释的细节偏差（比如语气略温和），可放行。

详见 `references/review-checklist.md`（需要完整评分表时读）。
```

好，两个 Skill 写完。注意看它们的结构：**description 里全写清了“什么时候用”**，正文短小、分步骤、有检查清单、有对参考资料的明确指引。

## 让主 Agent 发现并使用 Skill

### 方式一：Deep Agents 现成支持

用 `createDeepAgent`，把技能目录传进去就行。技能目录放在后端根目录下，所以咱们项目里路径是 `/skills/`（JS 版用相对 backend 根目录的 POSIX 路径）：

```ts
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDeepAgent, FilesystemBackend } from "deepagents";

import { getChatModel } from "./llm";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(HERE, "..", "workspace");

const agent = await createDeepAgent({
  model: getChatModel(),
  backend: new FilesystemBackend({ rootDir: WORKSPACE, virtualMode: true }),
  skills: ["/skills/"], // 目录下每个子目录是一个技能
  systemPrompt: "你是《雾港来信》的主控 Agent，需要设计剧情时优先查看可用技能。",
});
```

几点说明：

- `skills` 的路径**相对于后端根目录**，用正斜杠，所以咱们写 `["/skills/"]`。也可以传单个技能目录（`["/skills/interactive-narrative/"]`）；多个来源时后写的会覆盖同名技能（以当前版本的 `CreateDeepAgentParams["skills"]` 类型说明为准）。
- Agent 启动时，`SkillsMiddleware` 会把每个技能的 `name` 和 `description` 注入系统提示；模型调 `read_file` 读正文，再按需读 `references/`。
- 自定义 Subagent **默认不继承**主 Agent 的 skills，要单独通过 subagent 配置里的 `skills` 字段指定；只有 `general-purpose` 这个内置子 Agent 会继承。这一点 8.9 会用到。

### 方式二：手写一个加载器（兜底）

有些项目不用 Deep Agents，或者你想彻底搞明白“Skill 加载”到底做了什么，那就自己写。也就几十行。

```ts
// app/skills.ts
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { tool } from "@langchain/core/tools";
import { z } from "zod";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.resolve(HERE, "..", "workspace", "skills");

export interface SkillMeta {
  name: string;
  description: string;
  root: string;
}

/** 极简 frontmatter 解析：只支持 key: value 单行，够用就行。 */
export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  if (!text.startsWith("---")) {
    throw new Error("SKILL.md 必须以 --- 开头的 frontmatter 起始");
  }
  const start = text.indexOf("---");
  const end = text.indexOf("---", start + 3);
  if (end < 0) {
    throw new Error("SKILL.md 的 frontmatter 必须以 --- 结束");
  }
  const fm = text.slice(start + 3, end);
  const body = text.slice(end + 3);

  const meta: Record<string, string> = {};
  for (const line of fm.trim().split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const idx = line.indexOf(":");
    const key = idx >= 0 ? line.slice(0, idx) : line;
    const value = idx >= 0 ? line.slice(idx + 1) : "";
    meta[key.trim()] = value.trim().replace(/^["']+|["']+$/g, "");
  }
  return { meta, body: body.trim() };
}

export function discoverSkills(): SkillMeta[] {
  const metas: SkillMeta[] = [];
  if (!fs.existsSync(SKILLS_DIR)) return metas;
  const dirs = fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const dir of dirs) {
    const root = path.join(SKILLS_DIR, dir.name);
    const skillMd = path.join(root, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;
    const { meta } = parseFrontmatter(fs.readFileSync(skillMd, "utf-8"));
    const name = meta.name ?? "";
    const desc = meta.description ?? "";
    if (!name || !desc) {
      console.log(`[跳过] ${skillMd} 缺少 name 或 description`);
      continue;
    }
    if (name !== path.basename(root)) {
      console.log(`[跳过] ${skillMd} 的 name=${name} 与目录名 ${path.basename(root)} 不一致`);
      continue;
    }
    metas.push({ name, description: desc, root });
  }
  return metas;
}

export function buildSkillCatalog(): string {
  const rows = discoverSkills()
    .map((m) => `- ${m.name}: ${m.description}`)
    .join("\n");
  return (
    "## 可用技能（需要时先用 load_skill 读全文，再决定是否读参考资料）\n" +
    (rows || "（无）")
  );
}

function getSkill(name: string): SkillMeta | null {
  for (const m of discoverSkills()) {
    if (m.name === name) {
      return m;
    }
  }
  return null;
}

export const listSkills = tool(
  async () => buildSkillCatalog(),
  {
    name: "list_skills",
    description: "列出当前可用的技能名称与简介。",
    schema: z.object({}),
  },
);

export const loadSkill = tool(
  async ({ name }) => {
    const meta = getSkill(name);
    if (meta === null) {
      return `[错误] 没有名为 ${name} 的技能。`;
    }
    const text = fs.readFileSync(path.join(meta.root, "SKILL.md"), "utf-8");
    const { body } = parseFrontmatter(text);
    return body;
  },
  {
    name: "load_skill",
    description: "读取某个技能的 SKILL.md 正文（不含元数据）。调用前先看技能目录。",
    schema: z.object({
      name: z.string().describe("技能名称，例如 interactive-narrative"),
    }),
  },
);

export const readSkillFile = tool(
  async ({ name, relative_path }) => {
    const meta = getSkill(name);
    if (meta === null) {
      return `[错误] 没有名为 ${name} 的技能。`;
    }
    const target = path.resolve(meta.root, relative_path);
    if (target !== meta.root && !target.startsWith(meta.root + path.sep)) {
      return "[错误] 不允许读取技能目录之外的文件。";
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return `[错误] 技能文件不存在：${relative_path}`;
    }
    return fs.readFileSync(target, "utf-8");
  },
  {
    name: "read_skill_file",
    description: "读取技能目录下的参考文件，例如 references/branch-patterns.md。",
    schema: z.object({
      name: z.string().describe("技能名称"),
      relative_path: z.string().describe("相对技能目录的文件路径，例如 references/branch-patterns.md"),
    }),
  },
);
```

再写个演示脚本，把目录塞进系统提示，跑一次“设计第一章选项”：

```ts
// app/skills-demo.ts
import { createAgent } from "langchain";

import { getChatModel } from "./llm";
import { buildSkillCatalog, listSkills, loadSkill, readSkillFile } from "./skills";

const SYSTEM = `你是互动剧情游戏的设计师，正在制作《雾港来信》第一章。

${buildSkillCatalog()}

规则：
1. 接到创作任务，先判断有没有匹配的技能；有就先 load_skill 读正文。
2. 正文里让你看参考资料时，用 read_skill_file 去读。
3. 不要在没读技能的情况下凭感觉设计分支。
`;

const agent = createAgent({
  model: getChatModel(0.5),
  tools: [listSkills, loadSkill, readSkillFile],
  systemPrompt: SYSTEM,
});

console.log("=== 系统提示预览（节选）===");
console.log(buildSkillCatalog().slice(0, 600), "\n");

const out = await agent.invoke({
  messages: [
    {
      role: "user",
      content:
        "第一章《雾中来信》一共 10 个场景，主角林晚在码头收到一封 1998 年旧邮戳、" +
        "收件人写着自己名字的信。请先按技能里的方法，给出前半章 5 个场景的分支骨架，" +
        "标明每个场景的选项去向。",
    },
  ],
});

const last = out.messages.at(-1);
console.log("=== 最终回答 ===");
console.log(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content));
```

运行：

```bash
npx tsx app/skills-demo.ts
```

你会在开头看到系统提示里的技能目录：

```text
## 可用技能（需要时先用 load_skill 读全文，再决定是否读参考资料）
- character-consistency: 检查剧情中的角色言行是否符合角色卡设定，发现人设崩坏、称呼混乱、能力越界、时间线冲突。当需要审核章节草稿……
- interactive-narrative: 设计互动剧情游戏的分支结构、场景节奏与玩家选项。当需要规划章节场景、编写分支与结局……
```

之后模型会先调 `load_skill({ name: "interactive-narrative" })`，再调 `read_skill_file({ name: "interactive-narrative", relative_path: "references/branch-patterns.md" })`，然后才开始设计骨架。最终回答大致是这样：

```text
场景骨架（c1_s01 ~ c1_s05）

c1_s01 码头雾起 —— 选择：A 直接进邮局（→ c1_s02）/ B 在码头多站一会儿（→ c1_s03）
c1_s02 分拣台 —— 选择：A 按规矩登记（set has_letter=true，→ c1_s04）/ B 先放进抽屉（→ c1_s04）
c1_s03 码头多站一会儿 —— 选择：A 和沈舟搭话（add trust_shen +1，→ c1_s02）/ B 独自离开（→ c1_s02）
c1_s04 旧邮戳 —— 全班汇合点，选择：A 退回（→ c1_s05）/ B 交给许伯（→ c1_s05）/ C 偷偷拆开（set read_sister_mail=true，→ c1_s05）
c1_s05 交班前 —— 依据上一选择分化描写，导向第二章。

结构说明：c1_s01~c1_s03 用了汇合型 + 假分支（B 路线只改变 trust_shen 与描写），
c1_s04 是全章关键节点，影响 read_sister_mail 变量并在第二章回收。
```

注意这个输出里已经带上了变量名（`trust_shen`、`read_sister_mail`），说明模型真的读了技能里的参考资料，而不是随口编。这就是“Skill 被正确加载”的可观察信号。

## 常见坑

**坑一：description 写得太虚。**

写“帮助设计剧情”，模型根本不知道该不该用它。正确写法是写清**做什么、什么时候用、包含哪些关键词**——“设计分支结构、场景节奏与玩家选项……当需要规划章节场景、编写分支与结局时使用”。这可是模型唯一的判断依据。

**坑二：SKILL.md 写成一本书。**

规范建议正文控制在 500 行、5000 token 以内。超过这个量，第三层就失去意义了——你该把细节拆到 `references/` 里，正文只留流程和索引。

**坑三：技能太多、描述重叠。**

“interactive-narrative”和“branch-design”两个技能描述差不多，模型在两个之间犹豫，选错的概率直线上升。官方文档的建议是：**少而精**，相似能力合并成一个，用章节或参考资料区分。

**坑四：目录名和 `name` 不一致，或 frontmatter 忘了 `---`。**

加载器直接跳过，你还在纳闷“为什么技能没生效”。写完先跑一遍你的加载器或 `ls` 看看。

**坑五：参考资料嵌套太深。**

`SKILL.md` 引用 `references/a.md`，`a.md` 又让你去看 `references/b/c.md`——模型要多读好几轮才能拿到信息，token 和时间都浪费了。**引用保持一层深度**。

**坑六：脚本依赖没说明。**

`scripts/validate-scene.ts` 里如果用了某个 npm 包，但 SKILL.md 没写需要先 `npm install`，模型跑起来只会报 `ERR_MODULE_NOT_FOUND`，然后它可能开始瞎改脚本。脚本要么只用 Node 内置模块和项目已有依赖，要么在 SKILL.md 里写清依赖和运行命令。

**坑七：以为子 Agent 会自动继承技能。**

前面说过，自定义 Subagent 默认不带主 Agent 的 Skills，得单独配。咱们 8.9 给审核 Subagent 单独挂 `character-consistency`，就是踩过这个坑之后的正确做法。

## 本节小结

- Skill 是一个包含 `SKILL.md` 的文件夹，按 Agent Skills 规范，frontmatter 必填 `name`（≤64 字符，小写+连字符，与目录同名）和 `description`（≤1024 字符，写清做什么与何时用），可选 `references/`、`scripts/`、`assets/`。
- 渐进式披露分三层：启动时只加载 `name`+`description`；触发后读 `SKILL.md` 正文；正文引用的参考资料、脚本、模板按需读取或执行。
- Skill 与 Prompt、Tool、MCP 是四种不同的东西：规矩、手、手册、插座；Skill 不是工具，它是让模型按方法去用已有工具的文本说明。
- Deep Agents 用 `skills: ["/skills/"]` 直接加载（相对 backend 根目录、POSIX 正斜杠），自定义 Subagent 需单独配置 `skills`；不用 Deep Agents 时可以用几十行的 `app/skills.ts` 手写加载器兜底（导出 `listSkills`、`loadSkill`、`readSkillFile`，工具名分别是 `list_skills`、`load_skill`、`read_skill_file`）。
- 写 Skill 的要点：description 具体、正文短小、引用一层深、相似的合并、脚本写清依赖；验证是否生效，看模型有没有先读正文、再读参考资料、输出里有没有用上技能约定的变量名。
