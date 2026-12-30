# 8.7 AI 剧情游戏 Agent 实战（上）：项目运行与功能演示
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

前六节，咱们把零件一个一个拼好了：Deep Agents 的 Harness、工作区的文件契约、Skill 的渐进式披露、四种协作模式、结果治理的闭环。

从这一节开始，正式组装整机。

我先把话说明白：8.7 这一节的目标不是“一步到位做出完美系统”，而是**先跑通一个最小可玩的版本**——一个 Agent、一套工作区、一章剧情、一个能双击打开的 HTML。等你能玩到第一个场景了，8.8 到 8.10 再往上加 Skill、加 Subagent、加审核返工。

这个顺序很重要。做工程项目最忌讳一上来就设计五层架构，结果连最小链路都没跑通过，最后所有问题一起爆，根本不知道从哪查。

## 先看成品：用户到底经历了什么

咱们先把“终态”演一遍，你心里有个数。

用户在命令行里敲：

```bash
npx tsx app/main.ts all --chapter chapter-01
```

系统做了这些事：

```text
读取 workspace/brief.md（需求单：题材/基调/平台/篇幅）
        │
        ▼
主 Agent 列 todo → 委派世界观师、角色设计师 → 产出 world.md、characters/*.md、outline.md
        │
        ▼
主 Agent 委派章节写手 → 产出 scenes/chapter-01.json
        │
        ▼
代码校验（结构/分支/变量/角色引用）→ 不通过直接打回
        │
        ▼
一致性审核 Reviewer（角色/设定/时间线/分支/伏笔/可玩性）→ 通过 / 带问题清单返工
        │
        ▼
构建器把场景 JSON 塞进 HTML 模板 → workspace/build/index.html
```

用户拿到 `workspace/build/index.html`，双击打开，看到的是这么一屏：

```text
—————————————————————————————————————————
雾中来信

雾从海面上压过来的时候，雾港的钟楼刚好敲了十一下。

林晚把最后一袋信倒进分拣槽，指尖碰到一个硬邦邦的角。
那是一个牛皮纸信封，没有寄件人，邮戳却清清楚楚是——
雾港，1998，11 月 7 日。

收件人那一栏，写着她的名字。

[ 按规矩登记，放进"误投待核"的抽屉 ]
[ 把信塞进工装内袋，先去气象站找沈舟 ]
[ 拿着信去后院，敲许伯值班室的门 ]
—————————————————————————————————————————
场景 c1_s01 · 版本 r1 · 已阅读 1/10
```

点第二个选项，文字切换，变量 `trust_shen` 加 1，界面底部的状态栏多出一个“沈舟信任 1”。一路点下去，会走到不同结局，结局页会显示你这一路做过的选择。点“重新开始”，回到开场。

这就是咱们要做的东西。接下来咱们从需求单开始，把它的骨架搭起来。

## 需求单与输入：brief.md

任何项目的第一份文件都不是代码，而是需求。

`workspace/brief.md`：

```markdown
# 需求单：雾港来信

- 作品名：雾港来信（mist-harbor）
- 题材：都市悬疑，带一点轻奇幻
- 基调：克制、潮湿、慢热，结尾留余味
- 平台：浏览器，单文件 HTML，手机可看
- 篇幅：4 章，每章 8~12 个场景，3~5 个结局
- 语言：简体中文
- 主角：林晚，24 岁，雾港邮局夜班分拣员
- 禁用内容：血腥细节、说教式旁白、网络流行语
- 交付物：
  1. workspace/world.md
  2. workspace/characters/*.md
  3. workspace/outline.md
  4. workspace/scenes/chapter-01.json
  5. workspace/build/index.html
```

需求单是只读的。它有三个作用：给主 Agent 定方向、给审核定标准、给你自己在扯皮时当裁判。`brief.md` 里写的“基调：克制”，如果写手写出了网络流行语，审核直接就能打回。

## 技术架构与目录结构

先看整体架构，用的是 8.5 讲的 **Supervisor + Subagent** 混合：主 Agent 是中心节点（Supervisor），通过 `task` 工具委派给几个专才（Subagent）；审核返工放在外层的确定性循环里，由代码控制轮次。

```text
                  ┌──────────────────────────────┐
 npx tsx          │          main.ts             │
 app/main.ts all  │  create → review loop → build │
                  └───────┬──────────────────────┘
                            │
                            ▼
             ┌───────────────────────────────┐
             │ 主 Agent（createDeepAgent）     │
             │ todo / 文件工具 / skills / task │
             └──┬───────┬────────┬──────────┬──┘
                │       │        │          │
         task() ▼       ▼        ▼          ▼
           [worldsmith] [character-designer] [scene-writer]
                │       │        │
                └───────┴────────┴──▶ 写入 workspace/
                            │
                            ▼
             ┌───────────────────────────────┐
             │  确定性层（代码）               │
             │  contract.ts 校验 / review.ts   │
             │  build-html.ts 构建             │
             └───────────────────────────────┘
```

为什么审核不放成普通 Subagent 定时？因为**轮次和终止条件必须由代码控制**（8.6 的结论）。审核员可以有模型智能，但“审几轮、什么时候停、停了之后降级还是报错”是工程规则，写死在 `review.ts` 里更可控。

目录结构（跟 8.1、8.3 完全一致）：

```text
mist-harbor-agent/
├── .env
├── package.json
├── app/
│   ├── config.ts          # 路径配置
│   ├── llm.ts             # DeepSeek 模型工厂
│   ├── contract.ts        # 场景契约校验（本节）
│   ├── tools.ts           # validate_scene / build_game 工具（本节）
│   ├── build-html.ts      # 场景 JSON → HTML（本节预览版，8.10 升级）
│   ├── minimal-agent.ts   # 单 Agent 最小版本（本节）
│   ├── prompts.ts         # 提示词（8.8）
│   ├── subagents.ts       # Subagent 配置（8.9）
│   ├── agent.ts           # 主 Agent 组装（8.8）
│   ├── review.ts          # 审核返工闭环（8.10）
│   ├── skills.ts          # Skill 兜底加载器（8.4）
│   ├── bootstrap.ts       # 工作区初始化（8.8）
│   └── main.ts            # 命令行入口（8.10）
└── workspace/
    ├── AGENTS.md
    ├── brief.md
    ├── world.md
    ├── outline.md
    ├── state/flags.json
    ├── characters/*.md
    ├── scenes/chapter-01.json
    ├── reviews/
    ├── revisions/
    ├── build/index.html
    └── skills/
```

## 文件契约：先把“长什么样”定死

这一节最重要的事情，是把三个文件的契约定死，后面所有代码和提示词都围着它们转。

### 一、场景文件 `scenes/chapter-01.json`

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
      "text": "雾从海面上压过来的时候，雾港的钟楼刚好敲了十一下。林晚把最后一袋信倒进分拣槽……",
      "effects": null,
      "choices": [
        {
          "id": "c1_s01_a",
          "text": "按规矩登记，放进“误投待核”的抽屉",
          "next": "c1_s02",
          "requires": null,
          "effects": { "set": { "has_letter": true } }
        },
        {
          "id": "c1_s01_b",
          "text": "把信塞进工装内袋，先去气象站找沈舟",
          "next": "c1_s03",
          "requires": null,
          "effects": { "add": { "trust_shen": 1 } }
        }
      ],
      "ending": null
    },
    {
      "id": "c1_s10",
      "title": "交班前的雾",
      "speaker": "narrator",
      "text": "天快亮的时候，雾散了一小半。林晚站在邮局门口，把围巾往上拉了拉……",
      "effects": null,
      "choices": [],
      "ending": {
        "id": "ending_keep",
        "title": "把信留在雾里",
        "summary": "你选择按规矩办事，旧邮戳的信被封回了档案袋，但雾季才刚刚开始。"
      }
    }
  ]
}
```

字段规则，一张表说清：

| 层级 | 字段 | 必填 | 约束 |
| --- | --- | --- | --- |
| 顶层 | `schema_version` | 是 | 固定 `"1.0"` |
| 顶层 | `chapter_id` | 是 | `chapter-01` 形式 |
| 顶层 | `title` | 是 | 本章标题 |
| 顶层 | `revision` | 是 | 整数，每次大改递增 |
| 顶层 | `start_scene` | 是 | 必须是 `scenes` 里存在的 id |
| 顶层 | `scenes` | 是 | 数组，8~12 个（每章） |
| 场景 | `id` | 是 | `c1_s01` 形式，全局唯一 |
| 场景 | `title` | 是 | 不超过 14 字 |
| 场景 | `speaker` | 是 | `narrator` 或 `characters/` 里登记过的角色名 |
| 场景 | `text` | 是 | 150~400 字，建议 150~220 |
| 场景 | `effects` | 否 | `{"set": {...}, "add": {...}}`，只能操作已声明变量 |
| 场景 | `choices` | 非结局必填 | 2~4 个；结局场景为空数组 |
| 场景 | `ending` | 否 | `null` 或 `{"id","title","summary"}` |
| 选项 | `id` | 是 | `{场景id}_{a/b/c}` 形式，唯一 |
| 选项 | `text` | 是 | 不超过 24 字 |
| 选项 | `next` | 是 | 已存在的场景 id，或某个 `ending.id` |
| 选项 | `requires` | 否 | `trust_shen>=2`、`has_letter==true` 之类的简单表达式 |
| 选项 | `effects` | 否 | 同场景 `effects` |

为什么 `speaker` 只允许 `narrator` 或登记过的角色？因为这样校验器就能用“角色名集合”去做引用检查，防止模型写出“林医生”“小林”这种野生称呼。角色卡的文件名是 `lin-wan.md`，文件里第一行 H1 是 `# 林晚`，校验器就把“林晚”收进集合。

### 二、状态变量 `state/flags.json`

```json
{
  "flags": {
    "has_letter": { "type": "bool", "default": false, "desc": "是否把旧邮戳的信带在身上" },
    "trust_shen": { "type": "int", "default": 0, "desc": "沈舟对林晚的信任度，0~3" },
    "read_sister_mail": { "type": "bool", "default": false, "desc": "是否拆开了姐姐留下的那封无收件人信件" },
    "asked_xubo": { "type": "bool", "default": false, "desc": "是否向许伯打听过 1998 年的事" }
  },
  "endings_planned": ["ending_keep", "ending_ask", "ending_truth"]
}
```

它是**变量字典**：场景里任何 `effects` 和 `requires` 用到的变量，必须先在这里声明。这是治理多 Agent 的重要手段——写手不能随手发明一个 `shen_angry` 变量，否则状态机就乱了。

### 三、角色卡 `characters/lin-wan.md`

```markdown
# 林晚

- 角色ID：lin-wan
- 身份：雾港邮局夜班分拣员，24 岁
- 核心欲望：弄清三年前姐姐林秋失踪的真相
- 核心恐惧：再一次被留在原地，什么也做不了
- 说话方式：短句，习惯用天气打比方，几乎不说“我觉得”
- 底线：不拆别人的信（姐姐的信除外）
- 已知信息：只知道 2022 年雾季最后一晚，姐姐最后一次值班后再没回来
- 人物弧光：从“只按规矩办事的旁观者”变成“愿意拆开信件的当事人”
```

契约是：**第一行 H1 就是角色姓名**，下面用列表写清七个字段。校验器读 H1，审核员读全文，写手写台词前读全文。一个文件，三种用法。

## 写校验器：把契约变成代码

好，契约定完了，现在把它写成能跑的校验器 `app/contract.ts`。它只依赖 Node 内置模块，所以也可以直接搬进 Skill 的 `scripts/` 里单独跑。

```ts
// app/contract.ts
/** 场景 JSON 契约校验：结构、分支可达性、变量与角色引用。只用 Node 内置模块。 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, "..");
export const DEFAULT_WORKSPACE = path.join(PROJECT_ROOT, "workspace");

const SCENE_ID_RE = /^c\d+_s\d+$/;
const CHOICE_ID_RE = /^c\d+_s\d+_[a-z]$/;
const REQUIRES_RE = /^([a-z_][a-z0-9_]*)\s*(>=|<=|==|!=|>|<)?\s*(.*)$/;
const H1_RE = /^#\s+([^（(]+)/;

export interface Issue {
  severity: string;
  code: string;
  location: string;
  message: string;
  fix: string;
}

export function issue(
  severity: string,
  code: string,
  location: string,
  message: string,
  fix: string,
): Issue {
  return { severity, code, location, message, fix };
}

export function loadJson(filePath: string): any {
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

export function loadFlags(workspace: string): Record<string, any> {
  const filePath = path.join(workspace, "state", "flags.json");
  if (!fs.existsSync(filePath)) {
    return {};
  }
  return loadJson(filePath).flags ?? {};
}

export function loadCharacterNames(workspace: string): Set<string> {
  const names = new Set<string>();
  const dir = path.join(workspace, "characters");
  if (!fs.existsSync(dir)) {
    return names;
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  for (const file of files) {
    const lines = fs.readFileSync(path.join(dir, file), "utf-8").split(/\r?\n/);
    for (const line of lines) {
      const m = H1_RE.exec(line.trim());
      if (m) {
        names.add(m[1].trim());
        break;
      }
    }
  }
  return names;
}

function checkEffects(
  effects: Record<string, any> | null | undefined,
  loc: string,
  flags: Record<string, any>,
  label: string,
): Issue[] {
  const issues: Issue[] = [];
  if (!effects) {
    return issues;
  }
  const declared = new Set(Object.keys(flags));
  for (const op of ["set", "add"] as const) {
    for (const name of Object.keys(effects[op] ?? {})) {
      if (declared.size > 0 && !declared.has(name)) {
        issues.push(
          issue(
            "blocker",
            "flag",
            loc,
            `${label} 的 effects.${op} 引用了未声明变量 ${name}`,
            "在 state/flags.json 中声明该变量，或改用已有变量",
          ),
        );
      }
    }
  }
  return issues;
}

function bfs(start: string, adj: Map<string, string[]>): Set<string> {
  const seen = new Set<string>([start]);
  const queue: string[] = [start];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const nxt of adj.get(cur) ?? []) {
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return seen;
}

export function validateChapter(
  chapter: Record<string, any>,
  flags: Record<string, any>,
  characterNames: Set<string>,
): Issue[] {
  const issues: Issue[] = [];
  const scenes = chapter.scenes;
  if (!Array.isArray(scenes) || scenes.length === 0) {
    return [issue("blocker", "schema", "root", "缺少 scenes 列表或为空", "补充 scenes 数组")];
  }

  for (const key of ["schema_version", "chapter_id", "title", "revision", "start_scene"]) {
    if (!(key in chapter)) {
      issues.push(issue("blocker", "schema", "root", `缺少顶层字段 ${key}`, `补上 ${key}`));
    }
  }

  const ids: string[] = [];
  const endingIds = new Set<string>();
  for (let idx = 0; idx < scenes.length; idx += 1) {
    const sc = scenes[idx] as Record<string, any>;
    const loc = String(sc.id ?? `scenes[${idx}]`);
    if (!SCENE_ID_RE.test(loc)) {
      issues.push(issue("blocker", "schema", loc, `场景 id 不合规：${loc}`, "改成形如 c1_s01 的 id"));
    }
    if (ids.includes(loc)) {
      issues.push(issue("blocker", "schema", loc, "场景 id 重复", "保证 id 全局唯一"));
    }
    ids.push(loc);

    for (const key of ["title", "speaker", "text"]) {
      if (!sc[key]) {
        issues.push(issue("blocker", "schema", loc, `缺少字段 ${key}`, `补上 ${key}`));
      }
    }
    const title: string = sc.title ?? "";
    if (title.length > 14) {
      issues.push(issue("minor", "prose", loc, `标题 ${title.length} 字，超过 14 字`, "缩短标题"));
    }
    const text: string = sc.text ?? "";
    if (text.length > 400) {
      issues.push(
        issue("major", "prose", loc, `正文 ${text.length} 字，超过 400 字上限`, "拆分场景或压缩描写"),
      );
    }
    const speaker: string = sc.speaker ?? "";
    if (speaker && speaker !== "narrator" && characterNames.size > 0 && !characterNames.has(speaker)) {
      issues.push(
        issue(
          "blocker",
          "reference",
          loc,
          `speaker“${speaker}”不在 characters/ 登记的角色里`,
          "改成已登记的角色名，或用 narrator",
        ),
      );
    }
    issues.push(...checkEffects(sc.effects, loc, flags, "场景"));

    const ending = sc.ending;
    if (ending) {
      if (!ending.id || !ending.title) {
        issues.push(issue("blocker", "schema", loc, "ending 缺少 id 或 title", "补全 ending 字段"));
      } else {
        endingIds.add(ending.id);
      }
      if (Array.isArray(sc.choices) && sc.choices.length > 0) {
        issues.push(issue("minor", "branch", loc, "结局场景仍带有选项", "结局场景把 choices 置空"));
      }
      continue;
    }

    const choices: Record<string, any>[] = sc.choices ?? [];
    if (choices.length < 2 || choices.length > 4) {
      issues.push(
        issue("blocker", "branch", loc, `非结局场景选项数 ${choices.length}，应为 2~4`, "补充或合并选项"),
      );
    }
    const seenChoiceIds = new Set<string>();
    for (const ch of choices) {
      const cid = String(ch.id ?? "");
      if (!CHOICE_ID_RE.test(cid)) {
        issues.push(
          issue("major", "schema", loc, `选项 id 不合规：${cid}`, "改成 {场景id}_{a/b/c} 形式"),
        );
      }
      if (seenChoiceIds.has(cid)) {
        issues.push(issue("blocker", "schema", loc, `选项 id 重复：${cid}`, "改为唯一 id"));
      }
      seenChoiceIds.add(cid);
      if (!ch.text) {
        issues.push(issue("blocker", "schema", loc, `选项 ${cid} 缺少 text`, "补选项文字"));
      }
      if (!ch.next) {
        issues.push(issue("blocker", "branch", loc, `选项 ${cid} 缺少 next`, "补跳转目标"));
      }
      issues.push(...checkEffects(ch.effects, loc, flags, `选项 ${cid}`));
      const requires = ch.requires;
      if (requires) {
        const m = REQUIRES_RE.exec(String(requires).trim());
        if (!m || !m[1]) {
          issues.push(issue("major", "flag", loc, `requires 无法解析：${requires}`, "写成 trust_shen>=2 形式"));
        } else if (flags && !(m[1] in flags)) {
          issues.push(
            issue(
              "blocker",
              "flag",
              loc,
              `requires 引用了未声明变量 ${m[1]}`,
              "在 state/flags.json 中声明该变量",
            ),
          );
        }
      }
    }
  }

  // 跳转引用与可达性
  const idSet = new Set(ids);
  const adj = new Map<string, string[]>();
  for (const sid of ids) {
    adj.set(sid, []);
  }
  for (const sc of scenes as Record<string, any>[]) {
    const loc = String(sc.id);
    for (const ch of sc.choices ?? []) {
      const nxt = ch.next;
      if (idSet.has(nxt)) {
        adj.get(loc)!.push(nxt);
      } else if (nxt && !endingIds.has(nxt)) {
        issues.push(
          issue(
            "blocker",
            "branch",
            loc,
            `选项 next=${nxt} 指向不存在的场景或结局`,
            "改为已存在的场景 id 或 ending.id",
          ),
        );
      }
    }
  }

  const start = chapter.start_scene;
  const reachable = start && idSet.has(start) ? bfs(start, adj) : new Set<string>();
  if (start && !idSet.has(start)) {
    issues.push(issue("blocker", "branch", "root", `start_scene=${start} 不存在`, "改为已存在的场景 id"));
  }
  for (const sid of ids) {
    if (!reachable.has(sid)) {
      issues.push(
        issue("major", "branch", sid, "从 start_scene 出发不可达", "增加通往该场景的选项，或删除该场景"),
      );
    }
  }

  const endingSceneIds = new Set<string>(
    (scenes as Record<string, any>[]).filter((sc) => sc.ending).map((sc) => String(sc.id)),
  );
  for (const [sid, targets] of adj) {
    if (targets.length === 0 && !endingSceneIds.has(sid)) {
      issues.push(
        issue("blocker", "branch", sid, "死路：非结局场景没有任何合法去向", "补选项或标记为结局"),
      );
    }
  }

  const reachableEndings = new Set<string>();
  for (const sid of reachable) {
    for (const target of adj.get(sid) ?? []) {
      if (endingIds.has(target)) {
        reachableEndings.add(target);
      }
    }
  }
  for (const sid of endingSceneIds) {
    if (reachable.has(sid)) {
      reachableEndings.add(sid);
    }
  }
  if (reachableEndings.size < 2) {
    issues.push(
      issue(
        "major",
        "branch",
        "root",
        `可达结局只有 ${reachableEndings.size} 个，本作要求至少 2 个`,
        "补充分支或增加结局场景",
      ),
    );
  }
  return issues;
}

export function validateFile(workspace: string, chapterPath: string): Issue[] {
  const target = path.resolve(workspace, chapterPath);
  if (!fs.existsSync(target)) {
    return [issue("blocker", "io", String(chapterPath), "场景文件不存在", "先生成场景 JSON")];
  }
  let chapter: Record<string, any>;
  try {
    chapter = loadJson(target);
  } catch (err) {
    return [
      issue(
        "blocker",
        "schema",
        String(chapterPath),
        `JSON 解析失败：${(err as Error).message}`,
        "修复 JSON 语法后重试",
      ),
    ];
  }
  return validateChapter(chapter, loadFlags(workspace), loadCharacterNames(workspace));
}

export function formatIssues(issues: Issue[]): string {
  if (issues.length === 0) {
    return "✅ 校验通过，没有发现问题。";
  }
  return issues
    .map(
      (i) =>
        `${i.severity.toUpperCase().padEnd(8)} [${i.code}] ${i.location}: ${i.message} → ${i.fix}`,
    )
    .join("\n");
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const workspace = DEFAULT_WORKSPACE;
  let targets = argv;
  if (targets.length === 0) {
    const scenesDir = path.join(workspace, "scenes");
    targets = fs.existsSync(scenesDir)
      ? fs
          .readdirSync(scenesDir)
          .filter((f) => /^chapter-.*\.json$/.test(f))
          .sort()
          .map((f) => path.join("scenes", f))
      : [];
  }
  if (targets.length === 0) {
    console.log("没有找到任何 scenes/chapter-*.json");
    return 1;
  }
  let hasBlocker = false;
  for (const target of targets) {
    const issues = validateFile(workspace, target);
    console.log(`\n== ${target} ==`);
    console.log(formatIssues(issues));
    hasBlocker = hasBlocker || issues.some((i) => i.severity === "blocker");
  }
  return hasBlocker ? 1 : 0;
}

// 直接运行本文件时当命令行用：npx tsx app/contract.ts scenes/chapter-01.json
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exit(main());
}
```

这段代码有一百来行，但每一块都在防一个具体的坑：

- `SCENE_ID_RE`/`CHOICE_ID_RE`：防 id 乱写，构建器靠 id 找场景；
- `checkEffects` + `flags`：防模型发明变量；
- `loadCharacterNames`：防出现野生角色名；
- `bfs`：防“写了八个场景，其实三个玩家永远走不到”；
- 死路检查：防点了选项之后页面空白；
- 结局数量检查：防“分支很多，但最后都汇到同一个结局”。

这个校验器你完全可以拿去当 Skill 的脚本用——它只用 Node 内置模块、无第三方依赖，这正是 8.4 说的“脚本要自包含”的正确姿势。

## 把它接到 Agent 上：工具与预览版构建器

校验器有了，再包成两个工具给 Agent 用。`app/config.ts` 和 `app/tools.ts`：

```ts
// app/config.ts
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const PROJECT_ROOT = path.resolve(HERE, "..");
export const WORKSPACE = path.join(PROJECT_ROOT, "workspace");
export const SCENES_DIR = path.join(WORKSPACE, "scenes");
export const REVIEWS_DIR = path.join(WORKSPACE, "reviews");
export const REVISIONS_DIR = path.join(WORKSPACE, "revisions");
export const BUILD_DIR = path.join(WORKSPACE, "build");
export const SKILLS_DIR = path.join(WORKSPACE, "skills");
```

```ts
// app/tools.ts
import { tool } from "@langchain/core/tools";
import { z } from "zod";

import { buildGame as buildGameFile } from "./build-html";
import { WORKSPACE } from "./config";
import * as contract from "./contract";

export const validateScene = tool(
  async ({ path: scenePath }) => {
    const issues = contract.validateFile(WORKSPACE, scenePath);
    return contract.formatIssues(issues);
  },
  {
    name: "validate_scene",
    description: "校验场景 JSON 的结构、分支可达性与变量/角色引用。path 为相对工作区的路径。",
    schema: z.object({
      path: z.string().default("scenes/chapter-01.json").describe("相对工作区的场景文件路径"),
    }),
  },
);

export const buildGame = tool(
  async ({ chapter_id }) => {
    const out = buildGameFile(WORKSPACE, chapter_id);
    return `已生成可玩文件：${out}`;
  },
  {
    name: "build_game",
    description: "把 scenes/<chapter_id>.json 构建为可玩的单文件 HTML，输出到 build/index.html。",
    schema: z.object({
      chapter_id: z.string().default("chapter-01").describe("章节 id，例如 chapter-01"),
    }),
  },
);
```

注意 `validate_scene` 返回的是字符串（错误信息），不是抛异常——这是 8.3 讲过的原则：报错回给模型，让它自己修。

然后是预览版构建器 `app/build-html.ts`。8.7 先用它跑通“能玩”，8.10 再升级成完整交互版：

```ts
// app/build-html.ts（8.7 预览版，8.10 会替换为完整版）
import fs from "node:fs";
import path from "node:path";

const TEMPLATE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__ · 雾港来信</title>
<style>
  body { margin: 0; background: #0e1a1f; color: #d9e2e3; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 720px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { font-size: 18px; color: #9fc7c1; font-weight: 600; letter-spacing: 1px; }
  #text { line-height: 1.9; font-size: 17px; white-space: pre-wrap; min-height: 140px; }
  button { display: block; width: 100%; text-align: left; margin: 10px 0; padding: 12px 14px;
           background: #16282e; color: #d9e2e3; border: 1px solid #2c4a52; border-radius: 8px;
           font-size: 15px; line-height: 1.6; cursor: pointer; }
  button:hover { background: #1f3740; }
  #meta { color: #7fa39c; font-size: 12px; margin-top: 28px; }
</style>
</head>
<body>
<main>
  <h1>__TITLE__</h1>
  <div id="text"></div>
  <div id="choices"></div>
  <div id="meta"></div>
</main>
<script>
const STORY = __STORY__;
const sceneById = Object.fromEntries(STORY.scenes.map(s => [s.id, s]));
const state = { flags: {}, visited: [] };

function apply(effects) {
  if (!effects) return;
  for (const [k, v] of Object.entries(effects.set || {})) state.flags[k] = v;
  for (const [k, v] of Object.entries(effects.add || {})) state.flags[k] = (state.flags[k] || 0) + v;
}

function check(expr) {
  if (!expr) return true;
  const m = /^([a-z_][a-z0-9_]*)\\s*(>=|<=|==|!=|>|<)?\\s*(.*)$/.exec(expr.trim());
  if (!m) return true;
  const val = state.flags[m[1]];
  const op = m[2] || "truthy";
  const rhs = m[3];
  if (op === "truthy") return Boolean(val);
  if (op === ">=") return (val || 0) >= Number(rhs);
  if (op === "<=") return (val || 0) <= Number(rhs);
  if (op === "==") return String(val) === rhs.trim();
  if (op === "!=") return String(val) !== rhs.trim();
  if (op === ">") return (val || 0) > Number(rhs);
  return (val || 0) < Number(rhs);
}

function showScene(id) {
  const s = sceneById[id];
  const textEl = document.getElementById("text");
  const box = document.getElementById("choices");
  if (!s) { textEl.textContent = "场景缺失：" + id; box.innerHTML = ""; return; }
  apply(s.effects);
  state.visited.push(id);
  box.innerHTML = "";
  if (s.ending) {
    textEl.textContent = s.text + "\\n\\n【结局 · " + s.ending.title + "】\\n" + (s.ending.summary || "");
    document.getElementById("meta").textContent = "已抵达结局：" + s.ending.id;
    return;
  }
  textEl.textContent = s.text;
  for (const ch of (s.choices || [])) {
    if (!check(ch.requires)) continue;
    const btn = document.createElement("button");
    btn.textContent = ch.text;
    btn.onclick = () => { apply(ch.effects); showScene(ch.next); };
    box.appendChild(btn);
  }
  document.getElementById("meta").textContent = "场景 " + s.id + " · 版本 r" + STORY.revision;
}

showScene(STORY.start_scene);
</script>
</body>
</html>
`;

export function buildGame(workspace: string, chapterId = "chapter-01"): string {
  const src = path.join(workspace, "scenes", `${chapterId}.json`);
  const chapter = JSON.parse(fs.readFileSync(src, "utf-8"));
  const html = TEMPLATE
    .replaceAll("__TITLE__", () => chapter.title)
    .replaceAll("__STORY__", () => JSON.stringify(chapter));
  const out = path.join(workspace, "build", "index.html");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html, "utf-8");
  return out;
}
```

这版构建器就干了三件事：读 JSON、把 JSON 塞进模板、写 `index.html`。内嵌的浏览器脚本也就四五十行：一个 `state` 存变量，`apply` 处理 `set/add`，`check` 判断 `requires`，`showScene` 渲染文字和按钮。

注意几个细节：`TEMPLATE` 用的是反引号模板字符串，里面那行正则的 `\s` 必须写成 `\\s`、`"\n\n"` 必须写成 `"\\n\\n"`——模板字符串里的反斜杠是转义符，不双写的话生成出来的 JS 就变义了。另外替换用 `replaceAll` 加回调函数，一是 `__TITLE__` 在模板里出现两次（`<title>` 和 `<h1>`），二是回调能避免 `$&` 这类替换模式被 JSON 内容意外触发。这类小坑，写模板生成代码时一定会遇到。

## 最小版本：单 Agent 跑通一章

现在写 8.7 的主角：`app/minimal-agent.ts`。它只有一个 Agent，没有 Subagent、没有 Skill，就靠内置文件工具 + 咱们的两个工具，把第一章做出来。

```ts
// app/minimal-agent.ts
import { createDeepAgent, FilesystemBackend } from "deepagents";
import { todoListMiddleware } from "langchain";

import { WORKSPACE } from "./config";
import { getChatModel } from "./llm";
import { buildGame, validateScene } from "./tools";

const MINIMAL_PROMPT = `你是互动剧情游戏《雾港来信》的制作 Agent，要在给定工作区里独立完成第一章的最小可玩版本。

工作区已有：brief.md（需求单）、state/flags.json（变量定义）、characters/*.md（角色卡）。

工作流程：
1. 先 ls 看目录，读 brief.md、state/flags.json 和 characters/ 下的角色卡。
2. 写 scenes/chapter-01.json：8~10 个场景、2~4 个选项、至少 2 个结局。字段严格按以下结构：
   - 顶层：schema_version(固定 "1.0") / chapter_id / title / revision / start_scene / scenes
   - 场景：id(c1_s01 形式) / title(<=14字) / speaker(narrator 或 characters 里的姓名) / text(150~220字) / effects / choices / ending
   - 选项：id({场景id}_a) / text(<=24字) / next(场景 id 或 ending.id) / requires / effects
3. 调用 validate_scene("scenes/chapter-01.json")，出现 blocker 就逐条修，直到没有 blocker。
4. 调用 build_game("chapter-01") 生成 build/index.html。
5. 最后用 3~5 行汇报：场景数、结局数、校验结果、构建产物路径。

约束：只写 scenes/chapter-01.json 和 build/ 下的文件，不要改 characters/、state/、brief.md。
`;

export function buildMinimalAgent() {
  return createDeepAgent({
    model: getChatModel(0.6),
    systemPrompt: MINIMAL_PROMPT,
    tools: [validateScene, buildGame],
    backend: new FilesystemBackend({ rootDir: WORKSPACE, virtualMode: true }),
    middleware: [todoListMiddleware()],
  });
}

const agent = buildMinimalAgent();
const result = await agent.invoke({
  messages: [
    { role: "user", content: "请产出《雾港来信》第一章的场景 JSON，校验通过后构建可玩 HTML。" },
  ],
});
console.log(result.messages.at(-1)?.content);
```

跑之前确认 `workspace/` 下已经有 `brief.md`、`state/flags.json`、`characters/lin-wan.md`、`characters/shen-zhou.md`、`characters/xu-bo.md`（8.8 会把初始化脚本给你，这里先手动放好）。

```bash
npx tsx app/minimal-agent.ts
```

预期你会看到类似这样的汇报：

```text
第一章已完成：
- 场景数：9（c1_s01 ~ c1_s09），结局 3 个（ending_keep / ending_ask / ending_truth）
- 校验：首轮 validate_scene 报 2 个 blocker（c1_s06 选项数只有 1 个、c1_s08 死路），已修复后通过
- 产物：workspace/scenes/chapter-01.json（revision 1）
- 构建：workspace/build/index.html 已生成，可直接用浏览器打开
```

再单独校验一次、打开成品：

```bash
npx tsx app/contract.ts scenes/chapter-01.json
# Windows
start workspace/build/index.html
# macOS
open workspace/build/index.html
```

说明一下：模型第一次写出来的 JSON 大概率会有问题——选项少一个、`next` 写了个不存在的 id、正文超长、或者忘了写结局。这都正常。**关键是你有没有给它“检查 → 修复 → 再检查”的工具和纪律**。这也是 8.7 就要把校验器写出来的原因。

## 验收标准

怎么判断“最小版本跑通了”？给你一张验收清单，一条条对：

| 验收项 | 标准 |
| --- | --- |
| 可运行 | `npx tsx app/minimal-agent.ts` 一次跑完不报错 |
| 产物存在 | `scenes/chapter-01.json`、`build/index.html` 都存在 |
| 契约合规 | `npx tsx app/contract.ts scenes/chapter-01.json` 无 blocker |
| 规模达标 | 场景数 ≥ 8，结局数 ≥ 2，每个非结局场景 2~4 个选项 |
| 无死路 | 任意点击路径不会出现“场景缺失”或空白 |
| 符合设定 | 出场角色都在 `characters/` 里，变量都在 `flags.json` 里 |
| 可玩性 | 浏览器打开能一路点到结局，文字通顺、选项有差异 |
| 未越权 | `brief.md`、`characters/`、`state/` 的修改时间没有变化 |

对照一下 8.6 讲的“产物契约 + 验收标准”，你会发现这张表就是那个思路落到项目上的样子。

## 常见坑

**坑一：`ERR_MODULE_NOT_FOUND` 或相对导入报错。**

Node 的 ESM 没有“包”的概念，全靠路径。`npx tsx app/minimal-agent.ts` 要在项目根目录执行，import 统一写相对路径（`./config`、`./tools`，tsx 下省略扩展名）。如果你把脚本挪到别的目录，记得一起改 `import` 的相对层级；另外 `package.json` 里要有 `"type": "module"`，否则 tsx 会按 CommonJS 解析，`import.meta` 直接报错。

**坑二：模型不按 schema 写，字段名自创。**

最小版本没上 `responseFormat`，全靠提示词和校验器兜。所以 `MINIMAL_PROMPT` 里把字段写得非常死。等 8.10 上审核闭环，格式问题会由 Reviewer 加校验器双重把关。

**坑三：模型跳过 `validate_scene`，直接 `build_game`。**

提示词里写了流程，但模型有可能“图省事”。两个办法：一是在 `build_game` 工具内部再做一次校验，有 blocker 就拒绝构建（8.10 的完整版会这么做）；二是用 `todoListMiddleware()` 让流程外显，便于你观察它到底漏了哪步。

**坑四：正文太长，HTML 一屏装不下。**

校验器目前只对超过 400 字报 `major`，对 150 字下限还没卡（最小版本放宽了）。等你把验收标准调严，模型会逐渐适应。别一开始就卡 150~220 的硬区间，最小版本容易返工太多次。

**坑五：`revision` 永远是 1。**

每次大改 `revision` 要递增，构建器把 `revision` 显示在页面上，方便你确认“我打开的到底是不是最新构建”。返工闭环里由代码统一维护这个字段，别让模型自己猜。

**坑六：把 `.env` 放进 `workspace/`。**

工作区是开放给 Agent 读写的地方，密钥文件千万别放进去。项目根目录的 `.env` 不在 `FilesystemBackend` 的 `rootDir` 下，模型碰不到，这是最省心的隔离方式。

## 本节小结

- 项目先用“单 Agent + 工作区 + 两个工具”跑通最小链路：出设定文件 → 写 `scenes/chapter-01.json` → 校验 → 构建 `build/index.html`，验收表八项全部对上再谈升级。
- 三个文件契约：`scenes/chapter-XX.json`（顶层六字段、场景七字段、选项五字段）、`state/flags.json`（变量必须先声明）、`characters/*.md`（H1 即角色姓名，七项设定）。
- `app/contract.ts` 只用 Node 内置模块实现校验：id 格式、必填字段、字数、speaker 引用、变量声明、`next` 引用、BFS 可达性、死路、结局数量；有 blocker 就必须先修。
- 工具 `validate_scene` 返回字符串错误清单让模型自修，`build_game` 把 JSON 塞进 HTML 模板；模板字符串里的正则和换行要双写反斜杠，替换用 `replaceAll` 加回调。
- 最小版本的定位是“能玩、可校验、没越权”，Subagent、Skill、审核返工留给 8.8 到 8.10 逐层加上去。
