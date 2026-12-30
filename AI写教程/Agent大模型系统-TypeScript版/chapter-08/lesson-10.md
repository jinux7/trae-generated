# 8.10 AI 剧情游戏 Agent 实战（下）：一致性审核、返工与游戏构建
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

上一节，主 Agent 已经能把活派给四个 Subagent 了。写手交回 `WriterReport`，审核员交回 `ReviewReport`。

但你先别急着庆祝。8.9 的演示里，审核员给出了 `verdict: "revise"`，然后呢？谁来决定返工几轮？谁负责把问题清单原样传给写手？谁保证 `revision` 递增、旧版本留档？谁决定三轮还不过怎么办？

这些如果全交给主 Agent 临场判断，就是 8.6 说的“失控”。所以这一节要做三件事：**把审核标准落成代码、把返工做成闭环、把场景 JSON 构建成真正好玩的 HTML**。

## 一、审核到底审什么：六维清单 + 确定性校验

先明确分工：哪些交给代码，哪些交给模型。

| 检查项 | 归属 | 依据 |
| --- | --- | --- |
| 必填字段、字段类型、id 格式 | 代码 | `contract.ts` |
| 字数上下限、标题长度 | 代码 | `contract.ts` |
| `speaker` 是否是登记过的角色 | 代码 | `characters/*.md` 的 H1 |
| `effects`/`requires` 变量是否声明 | 代码 | `state/flags.json` |
| `next` 是否指向存在场景、是否可达、是否死路 | 代码 | 图遍历 |
| 可达结局数量是否达标 | 代码 | 图遍历 |
| 角色言行是否符合人设 | 模型（Reviewer） | `characters/*.md` |
| 设定/时间线是否自洽 | 模型（Reviewer） | `world.md`、`outline.md` |
| 选项差异是否有意义、是否剧透 | 模型（Reviewer） | 可玩性 |
| 文笔是否拖沓、是否违反基调 | 模型（Reviewer） | `brief.md` |
| 伏笔是否埋/收 | 模型（Reviewer） | `outline.md` 伏笔表 |

原则很简单：**能写成确定规则的，绝不交给模型；需要理解语义的，才交给模型。** 代码检查又便宜又不会漏，模型判断再谨慎也带着随机性。

代码这部分的实现已经在 8.7 的 `app/contract.ts` 里写好了，这里只演示它跑起来什么样。故意造一个“坏场景”试试：

```text
$ npx tsx app/contract.ts scenes/chapter-01.json

== scenes/chapter-01.json ==
BLOCKER  [flag] c1_s04: 选项 c1_s04_b 的 effects.add 引用了未声明变量 shen_angry → 在 state/flags.json 中声明该变量，或改用已有变量
BLOCKER  [reference] c1_s06: speaker“小林”不在 characters/ 登记的角色里 → 改成已登记的角色名，或用 narrator
BLOCKER  [branch] c1_s07: 死路：非结局场景没有任何合法去向 → 补选项或标记为结局
MAJOR    [branch] c1_s08: 从 start_scene 出发不可达 → 增加通往该场景的选项，或删除该场景
```

这四条正好对应写手最容易犯的四种错：**自造变量、野生称呼、忘记写去向、写了永远走不到的场景**。全让代码拦住了，一分钱模型费都没花。

## 二、返工闭环：代码管轮次，模型管修改

来写 `app/review.ts`。它是整个项目的“主编流程”：

```ts
// app/review.ts
import fs from "node:fs";
import path from "node:path";

import { FilesystemBackend, createDeepAgent } from "deepagents";

import * as contract from "./contract";
import { REVIEWS_DIR, REVISIONS_DIR, WORKSPACE } from "./config";
import { getChatModel } from "./llm";
import { REVIEWER_PROMPT } from "./prompts";
import { ReviewReportSchema, type ReviewIssue, type ReviewReport } from "./subagents";
import { validateScene } from "./tools";

const MAX_ROUNDS = 3;
const MAJOR_THRESHOLD = 2;

/** 代码校验产出和模型审核产出的 issue 字段名不完全一样，统一读法。 */
type AnyIssue = ReviewIssue | contract.Issue;

/** 独立构建审核 Agent：只读、低温度、结构化输出。 */
function buildReviewer() {
  return createDeepAgent({
    model: getChatModel(0.1),
    systemPrompt: REVIEWER_PROMPT,
    tools: [validateScene],
    skills: ["/skills/character-consistency/"],
    backend: new FilesystemBackend({ rootDir: WORKSPACE, virtualMode: true }),
    responseFormat: ReviewReportSchema,
    permissions: [{ operations: ["write"], paths: ["/**"], mode: "deny" }],
    name: "consistency-reviewer",
  });
}

/** 判定规则写死在代码里：blocker 一票否决，major >= 2 打回，minor 放行。 */
function decide(issues: AnyIssue[]): [string, string] {
  const blockers = issues.filter((i) => i.severity === "blocker");
  const majors = issues.filter((i) => i.severity === "major");
  if (blockers.length > 0) {
    return ["revise", `${blockers.length} 个 blocker`];
  }
  if (majors.length >= MAJOR_THRESHOLD) {
    return ["revise", `${majors.length} 个 major`];
  }
  return ["approve", "无 blocker 且 major 少于 2 个"];
}

async function askReviewer(chapterId: string, roundNo: number): Promise<Record<string, any>> {
  const reviewer = buildReviewer();
  const task =
    `审核 scenes/${chapterId}.json（第 ${roundNo} 轮）。\n` +
    "输入：world.md、characters/*.md、outline.md、state/flags.json。\n" +
    "先调用 validate_scene 拿到确定性校验结果，再按六个维度审查，最后按 ReviewReport 返回。";
  const result = await reviewer.invoke({ messages: [{ role: "user", content: task }] });

  let report = result.structuredResponse as ReviewReport | undefined;
  if (report === undefined || report === null) {
    // 兜底：从最后一条消息里截取 JSON 再解析
    const last = result.messages.at(-1)?.content;
    const text = typeof last === "string" ? last : JSON.stringify(last);
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    report = ReviewReportSchema.parse(JSON.parse(text.slice(start, end + 1)));
  }
  return report as unknown as Record<string, any>;
}

function saveReport(chapterId: string, roundNo: number, report: Record<string, any>): void {
  fs.mkdirSync(REVIEWS_DIR, { recursive: true });
  const text = JSON.stringify(report, null, 2);
  fs.writeFileSync(path.join(REVIEWS_DIR, `${chapterId}.review.r${roundNo}.json`), text, "utf-8");
  fs.writeFileSync(path.join(REVIEWS_DIR, `${chapterId}.review.json`), text, "utf-8");
}

/** 返工前留档旧版本，并由代码把 revision 加一。 */
function backupAndBump(chapterId: string, roundNo: number): number {
  const scenePath = path.join(WORKSPACE, "scenes", `${chapterId}.json`);
  fs.mkdirSync(REVISIONS_DIR, { recursive: true });
  fs.copyFileSync(scenePath, path.join(REVISIONS_DIR, `${chapterId}.r${roundNo}.json`));
  const data = JSON.parse(fs.readFileSync(scenePath, "utf-8"));
  data.revision = Number(data.revision ?? 0) + 1;
  fs.writeFileSync(scenePath, JSON.stringify(data, null, 2), "utf-8");
  return data.revision;
}

function buildReworkPrompt(
  chapterId: string,
  roundNo: number,
  issues: AnyIssue[],
  newRev: number,
): string {
  const lines = [
    `【目标】修复 scenes/${chapterId}.json 在第 ${roundNo} 轮审核中发现的问题，只改涉及场景，其余保持原样。`,
    `【输入文件】scenes/${chapterId}.json、world.md、characters/、outline.md、state/flags.json`,
    `【输出路径】scenes/${chapterId}.json（revision 已由流程置为 ${newRev}，不要改回）`,
    "【验收标准】逐条修复下列问题；修复后 validate_scene 无 blocker；不引入新问题。",
    "【禁止事项】不得修改 brief.md、world.md、characters/；不得新增未声明变量；不得删除既有场景。",
    "【返回格式】产物路径、逐条修复情况、仍存在的问题。",
    "【问题清单】",
  ];
  issues.forEach((item, idx) => {
    const kind = "dimension" in item ? item.dimension : item.code;
    const what = "desc" in item ? item.desc : item.message;
    lines.push(`${idx + 1}. [${item.severity}/${kind}] ${item.location}：${what} → ${item.fix}`);
  });
  return lines.join("\n");
}

/** 审核 → 通过或带问题清单返工，最多 maxRounds 轮。 */
export async function reviewAndRework(
  chapterId = "chapter-01",
  maxRounds = MAX_ROUNDS,
): Promise<Record<string, any>> {
  const log: Record<string, any>[] = [];
  let report: Record<string, any> = {};

  for (let roundNo = 1; roundNo <= maxRounds; roundNo += 1) {
    const codeIssues = contract.validateFile(WORKSPACE, `scenes/${chapterId}.json`);
    const codeBlockers = codeIssues.filter((i) => i.severity === "blocker");

    if (codeBlockers.length > 0) {
      // 确定性校验已经发现 blocker，不必花审核模型的钱
      report = {
        chapter_id: chapterId,
        round: roundNo,
        revision: null,
        reviewer: "code-only",
        verdict: "revise",
        scores: {},
        issues: codeIssues,
        summary: `确定性校验发现 ${codeBlockers.length} 个 blocker，未调用审核模型。`,
      };
    } else {
      report = await askReviewer(chapterId, roundNo);
      report.issues = codeIssues.concat(report.issues ?? []);
      report.round = roundNo;
      report.reviewer = "llm+code";
      const [verdict, reason] = decide(report.issues);
      report.verdict = verdict;
      report.reason = reason;
    }

    saveReport(chapterId, roundNo, report);
    log.push({
      round: roundNo,
      verdict: report.verdict,
      issues: report.issues.length,
      reviewer: report.reviewer,
    });
    console.log(
      `[review] 第 ${roundNo} 轮：${report.verdict}（${report.issues.length} 个问题，${report.reviewer}）`,
    );

    if (report.verdict === "approve") {
      return { status: "approved", round: roundNo, report, log };
    }

    const newRev = backupAndBump(chapterId, roundNo);
    console.log(
      `[review] 留档 revisions/${chapterId}.r${roundNo}.json，revision → ${newRev}，按问题清单返工`,
    );

    const { buildMainAgent } = await import("./agent"); // 延迟导入，避免循环依赖

    const agent = buildMainAgent();
    await agent.invoke({
      messages: [
        { role: "user", content: buildReworkPrompt(chapterId, roundNo, report.issues, newRev) },
      ],
    });
  }

  console.log(`[review] ${maxRounds} 轮后仍未通过，降级为 accepted_with_issues`);
  return { status: "accepted_with_issues", round: maxRounds, report, log };
}
```

这段代码里有几处设计值得你停下来看一眼：

**1. 代码校验有 blocker 时不调审核模型。** 省的不是一点钱——如果写手格式就错了，让审核员去读一段坏 JSON 评论角色人设，纯属浪费。`report.reviewer = "code-only"` 把这个事实记下来，事后看日志能知道每一轮是谁在审。

**2. `decide()` 写死在代码里。** 审核员只负责“发现问题”，`verdict` 最终以代码规则为准——哪怕模型在 `ReviewReport` 里说自己 approve，代码也会根据合并后的 issue 列表重新判一次。（合并后的 `report.verdict` 会覆盖模型给的值。）

**3. `backupAndBump` 先留档再改。** 返工前把当前版本复制到 `revisions/chapter-01.r1.json`，然后由代码把 `revision` 加一。**别让模型自己改 revision**，它要么忘了，要么改错。

**4. 返工任务用的是完整委派模板。** 六项齐全，问题清单逐条编号，每条带 severity、位置、描述、修改建议。主 Agent 收到后照 8.9 的规矩委派给 `scene-writer`。

**5. 超轮次降级，不抛异常。** 返回 `accepted_with_issues`，报告里保留了最后一轮的完整 issue 列表，构建时可以照常进行但会在页面上标注，或者由你决定是否人工介入。

## 三、命令行入口：一个命令跑完全流程

`app/main.ts` 把初始化、创作、审核、构建串起来（参数解析用 Node 内置的 `parseArgs`）：

```ts
// app/main.ts
import { parseArgs } from "node:util";

import { initWorkspace } from "./bootstrap";
import { buildGame as buildGameFile } from "./build-html";
import * as contract from "./contract";
import { reviewAndRework } from "./review";

interface CliArgs {
  chapter: string;
  maxRounds: number;
}

function cmdInit(_args: CliArgs): void {
  const created = initWorkspace();
  console.log("初始化工作区：", created.length > 0 ? created : "（文件均已存在，未覆盖）");
}

async function cmdCreate(args: CliArgs): Promise<void> {
  const { buildMainAgent } = await import("./agent");

  const agent = buildMainAgent();
  const result = await agent.invoke({
    messages: [
      {
        role: "user",
        content:
          `按 AGENTS.md 的委派规则完成 ${args.chapter} 的制作：先确认世界设定、角色卡、大纲已就绪` +
          `（缺失就先委派补齐），再委派 scene-writer 撰写 scenes/${args.chapter}.json，` +
          "收到回报后汇报结果。",
      },
    ],
  });
  console.log(result.messages.at(-1)?.content);
}

async function cmdReview(args: CliArgs): Promise<void> {
  const outcome = await reviewAndRework(args.chapter, args.maxRounds);
  console.log(`\n审核结果：${outcome.status}（共 ${outcome.round} 轮）`);
}

function cmdBuild(args: CliArgs): void {
  const issues = contract.validateFile(contract.DEFAULT_WORKSPACE, `scenes/${args.chapter}.json`);
  const blockers = issues.filter((i) => i.severity === "blocker");
  if (blockers.length > 0) {
    console.log("存在 blocker，拒绝构建：\n" + contract.formatIssues(blockers));
    process.exit(1);
  }
  console.log("已构建：", buildGame(contract.DEFAULT_WORKSPACE, args.chapter));
}

async function cmdAll(args: CliArgs): Promise<void> {
  cmdInit(args);
  await cmdCreate(args);
  await cmdReview(args);
  cmdBuild(args);
}

const COMMANDS: Record<string, (args: CliArgs) => void | Promise<void>> = {
  init: cmdInit,
  create: cmdCreate,
  review: cmdReview,
  build: cmdBuild,
  all: cmdAll,
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    chapter: { type: "string", default: "chapter-01" },
    "max-rounds": { type: "string", default: "3" },
  },
});

const command = positionals[0];
if (command === undefined || !(command in COMMANDS)) {
  console.log(
    `用法：npx tsx app/main.ts <${Object.keys(COMMANDS).join("|")}> [--chapter chapter-01] [--max-rounds 3]`,
  );
  process.exit(1);
}

await COMMANDS[command]({
  chapter: values.chapter as string,
  maxRounds: Number(values["max-rounds"]),
});
```

用法：

```bash
npx tsx app/main.ts init
npx tsx app/main.ts create --chapter chapter-01
npx tsx app/main.ts review --chapter chapter-01 --max-rounds 3
npx tsx app/main.ts build  --chapter chapter-01
# 或者一把梭
npx tsx app/main.ts all --chapter chapter-01
```

一次 `review` 的典型输出：

```text
[review] 第 1 轮：revise（2 个问题，llm+code）
[review] 留档 revisions/chapter-01.r1.json，revision → 2，按问题清单返工
[review] 第 2 轮：approve（1 个问题，llm+code）

审核结果：approved（共 2 轮）
```

去看 `workspace/reviews/`：

```text
reviews/
├── chapter-01.review.json         ← 最新一轮
├── chapter-01.review.r1.json
└── chapter-01.review.r2.json
revisions/
└── chapter-01.r1.json             ← 返工前的旧版
```

这种“每轮一个文件”的留痕方式，是事后复盘的唯一依据。客户说“第三章比第二章差”，你翻出 `r1` 和 `r2` 一比，就知道是哪一轮改坏的。

## 四、最终构建：把场景 JSON 变成能玩的单文件 HTML

8.7 的预览版只能“点按钮、换文字”。一个能让人愿意玩完的版本，至少还要有：

- **状态栏**：显示玩家当前的关键变量，让选择有“重量”；
- **条件选项**：满足 `requires` 才出现，不满足时给一句提示；
- **选择历史**：结局页回放你这一路做过什么；
- **重新开始**：一个按钮重置；
- **构建前强制校验**：有 blocker 拒绝构建，别把坏数据发出去。

`app/build-html.ts` 完整版（替换 8.7 的预览版）：

```ts
// app/build-html.ts（完整版）
import fs from "node:fs";
import path from "node:path";

import * as contract from "./contract";

const TEMPLATE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__ · 雾港来信</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #0e1a1f; color: #d9e2e3; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 720px; margin: 0 auto; padding: 28px 18px 64px; }
  .kicker { color: #6f8f8a; font-size: 12px; letter-spacing: 2px; }
  h1 { font-size: 22px; color: #b9d9d3; font-weight: 600; margin: 8px 0 20px; }
  #status { min-height: 20px; color: #8fb3ac; font-size: 12px; margin-bottom: 12px; }
  #text { line-height: 1.95; font-size: 17px; white-space: pre-wrap; min-height: 160px; }
  #choices { margin-top: 18px; }
  button.choice { display: block; width: 100%; text-align: left; margin: 10px 0; padding: 13px 14px;
    background: #16282e; color: #d9e2e3; border: 1px solid #2c4a52; border-radius: 8px;
    font-size: 15px; line-height: 1.6; cursor: pointer; }
  button.choice:hover { background: #1f3740; border-color: #4d7c85; }
  .ending { margin-top: 20px; padding: 16px; border: 1px solid #4d7c85; border-radius: 10px; background: #142329; }
  .ending h2 { margin: 0 0 8px; font-size: 17px; color: #cfe7e1; }
  .history { margin-top: 18px; font-size: 13px; color: #8fb3ac; line-height: 1.9; }
  #restart { margin-top: 16px; padding: 10px 18px; background: #2c4a52; color: #e6f2ef;
    border: none; border-radius: 8px; cursor: pointer; font-size: 14px; }
  #meta { color: #5f7d78; font-size: 12px; margin-top: 28px; }
</style>
</head>
<body>
<main>
  <div class="kicker">互动剧情游戏</div>
  <h1>__TITLE__</h1>
  <div id="status"></div>
  <div id="text"></div>
  <div id="choices"></div>
  <div id="meta"></div>
</main>
<script>
const STORY = __STORY__;
const FLAGS = __FLAGS__;
const sceneById = Object.fromEntries(STORY.scenes.map(function (s) { return [s.id, s]; }));
let state = null;

function resetState() {
  state = { flags: {}, history: [] };
  for (const key of Object.keys(FLAGS)) state.flags[key] = FLAGS[key].default;
}

function apply(effects) {
  if (!effects) return;
  for (const key of Object.keys(effects.set || {})) state.flags[key] = effects.set[key];
  for (const key of Object.keys(effects.add || {})) {
    state.flags[key] = (state.flags[key] || 0) + effects.add[key];
  }
}

function check(expr) {
  if (!expr) return true;
  const m = /^([a-z_][a-z0-9_]*)\\s*(>=|<=|==|!=|>|<)?\\s*(.*)$/.exec(String(expr).trim());
  if (!m) return true;
  const val = state.flags[m[1]], op = m[2] || "truthy", rhs = m[3];
  if (op === "truthy") return Boolean(val);
  if (op === ">=") return (val || 0) >= Number(rhs);
  if (op === "<=") return (val || 0) <= Number(rhs);
  if (op === ">") return (val || 0) > Number(rhs);
  if (op === "<") return (val || 0) < Number(rhs);
  if (op === "==") return String(val) === rhs.trim();
  return String(val) !== rhs.trim();
}

function renderStatus() {
  const parts = [];
  for (const key of Object.keys(FLAGS)) {
    if (state.flags[key] !== FLAGS[key].default) {
      const label = FLAGS[key].desc.replace(/^是否/, "").split("，")[0].slice(0, 8);
      parts.push(label + ":" + state.flags[key]);
    }
  }
  document.getElementById("status").textContent = parts.length ? "状态 · " + parts.join(" ｜ ") : "";
}

function showScene(id, chosenText) {
  const s = sceneById[id];
  const textEl = document.getElementById("text");
  const box = document.getElementById("choices");
  const meta = document.getElementById("meta");
  if (!s) { textEl.textContent = "场景缺失：" + id; box.innerHTML = ""; return; }
  if (chosenText) state.history.push(chosenText);
  apply(s.effects);
  box.innerHTML = "";
  renderStatus();

  if (s.ending) {
    textEl.textContent = s.text;
    const wrap = document.createElement("div");
    wrap.className = "ending";
    wrap.innerHTML = "<h2>结局 · " + s.ending.title + "</h2><div>" + (s.ending.summary || "") + "</div>";
    box.appendChild(wrap);
    const hist = document.createElement("div");
    hist.className = "history";
    hist.textContent = "这一路你选择了：\\n" + state.history.map(function (t, i) { return (i + 1) + ". " + t; }).join("\\n");
    hist.style.whiteSpace = "pre-wrap";
    box.appendChild(hist);
    const restart = document.createElement("button");
    restart.id = "restart";
    restart.textContent = "重新开始";
    restart.onclick = function () { resetState(); showScene(STORY.start_scene); };
    box.appendChild(restart);
    meta.textContent = "结局 " + s.ending.id + " · 版本 r" + STORY.revision;
    return;
  }

  textEl.textContent = s.text;
  let shown = 0;
  for (const ch of (s.choices || [])) {
    if (!check(ch.requires)) continue;
    const btn = document.createElement("button");
    btn.className = "choice";
    btn.textContent = ch.text;
    btn.onclick = function () { apply(ch.effects); showScene(ch.next, ch.text); };
    box.appendChild(btn);
    shown += 1;
  }
  meta.textContent = "场景 " + s.id + " · 版本 r" + STORY.revision + " · 已走 " + state.history.length + " 步";
}

resetState();
showScene(STORY.start_scene);
</script>
</body>
</html>
`;

/** 构建前先做确定性校验：有 blocker 直接拒绝，不产出坏文件。 */
export function buildGame(workspace: string, chapterId = "chapter-01"): string {
  const issues = contract.validateFile(workspace, `scenes/${chapterId}.json`);
  const blockers = issues.filter((i) => i.severity === "blocker");
  if (blockers.length > 0) {
    throw new Error("构建被拒绝，存在 blocker：\n" + contract.formatIssues(blockers));
  }

  const chapter = JSON.parse(
    fs.readFileSync(path.join(workspace, "scenes", `${chapterId}.json`), "utf-8"),
  );
  const flagsPath = path.join(workspace, "state", "flags.json");
  const flags = fs.existsSync(flagsPath)
    ? JSON.parse(fs.readFileSync(flagsPath, "utf-8")).flags ?? {}
    : {};

  const html = TEMPLATE
    .replaceAll("__TITLE__", () => chapter.title)
    .replaceAll("__FLAGS__", () => JSON.stringify(flags))
    .replaceAll("__STORY__", () => JSON.stringify(chapter));
  const out = path.join(workspace, "build", "index.html");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html, "utf-8");
  return out;
}
```

对应地，`app/tools.ts` 里的 `build_game` 工具也要把“拒绝构建”变成返回给模型看的文字，而不是抛异常：

```ts
// app/tools.ts（build_game 部分，import 与 8.7 一致）
export const buildGame = tool(
  async ({ chapter_id }) => {
    try {
      const out = buildGameFile(WORKSPACE, chapter_id);
      return `已生成可玩文件：${out}`;
    } catch (err) {
      return `[构建失败] ${(err as Error).message}`;
    }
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

再说几个构建时的小细节：

- **整份场景 JSON 内嵌在 `<script>` 里**，所以它必须是合法 JSON（不能有单引号、不能有未转义换行）。`JSON.stringify` 默认会转义这些，所以安全；但如果你手动拼接字符串，很容易把 `</script>` 拼进去导致页面断掉。
- **`__FLAGS__` 单独注入**，是为了在浏览器脚本启动时按 `default` 初始化状态，不用把默认值抄进模板。
- **不依赖任何 CDN 和外链**，一个文件拷到手机、U 盘、微信里都能打开。这是“单文件 HTML”这个需求的核心。

## 五、验收用例：给校验器上测试

你改了 `contract.ts` 一条规则，怎么确认没把别的规则改坏？写测试。不需要装测试框架，一个纯 tsx 脚本就够了：

```ts
// tests/test-contract.ts
/** contract.ts 的验收用例：合法样本通过，每类错误都能被抓到。 */
import assert from "node:assert/strict";

import { validateChapter } from "../app/contract";

const FLAGS = { has_letter: { type: "bool" }, trust_shen: { type: "int" } };
const NAMES = new Set(["林晚", "沈舟", "许伯"]);

function text(): string {
  // 约 160 字
  return "雾从海面上压过来的时候，雾港的钟楼刚好敲了十一下。".repeat(6);
}

function sample(): Record<string, any> {
  return {
    schema_version: "1.0",
    chapter_id: "chapter-01",
    title: "雾中来信",
    revision: 1,
    start_scene: "c1_s01",
    scenes: [
      {
        id: "c1_s01", title: "分拣台", speaker: "narrator", text: text(), effects: null,
        choices: [
          { id: "c1_s01_a", text: "登记", next: "c1_s02", requires: null, effects: { set: { has_letter: true } } },
          { id: "c1_s01_b", text: "去找沈舟", next: "c1_s03", requires: null, effects: null },
        ],
        ending: null,
      },
      {
        id: "c1_s02", title: "许伯的值班室", speaker: "许伯", text: text(), effects: null,
        choices: [
          { id: "c1_s02_a", text: "把信交给他", next: "c1_s10", requires: null, effects: null },
          { id: "c1_s02_b", text: "什么都不说", next: "c1_s11", requires: "trust_shen>=1", effects: { add: { trust_shen: 1 } } },
        ],
        ending: null,
      },
      {
        id: "c1_s03", title: "气象站", speaker: "沈舟", text: text(), effects: null,
        choices: [
          { id: "c1_s03_a", text: "离开", next: "c1_s10", requires: null, effects: null },
          { id: "c1_s03_b", text: "继续追问", next: "c1_s11", requires: null, effects: null },
        ],
        ending: null,
      },
      {
        id: "c1_s10", title: "留在雾里", speaker: "narrator", text: text(), effects: null,
        choices: [],
        ending: { id: "ending_keep", title: "留在雾里", summary: "信被封存。" },
      },
      {
        id: "c1_s11", title: "姐姐的地址", speaker: "narrator", text: text(), effects: null,
        choices: [],
        ending: { id: "ending_truth", title: "姐姐的地址", summary: "你读完了信。" },
      },
    ],
  };
}

function testValidSamplePasses(): void {
  assert.deepEqual(validateChapter(sample(), FLAGS, NAMES), []);
}

function testUndeclaredFlagIsBlocker(): void {
  const chapter = sample();
  chapter.scenes[1].choices[0].effects = { set: { shen_angry: true } };
  const issues = validateChapter(chapter, FLAGS, NAMES);
  assert.ok(issues.some((i) => i.code === "flag" && i.severity === "blocker"));
}

function testUnknownSpeakerIsBlocker(): void {
  const chapter = sample();
  chapter.scenes[0].speaker = "小林";
  const issues = validateChapter(chapter, FLAGS, NAMES);
  assert.ok(issues.some((i) => i.code === "reference" && i.severity === "blocker"));
}

function testBadNextIsBlocker(): void {
  const chapter = sample();
  chapter.scenes[0].choices[0].next = "c1_s99";
  const issues = validateChapter(chapter, FLAGS, NAMES);
  assert.ok(issues.some((i) => i.code === "branch" && i.message.includes("c1_s99")));
}

function testDeadEndIsBlocker(): void {
  const chapter = sample();
  chapter.scenes[2].choices = [];
  const issues = validateChapter(chapter, FLAGS, NAMES);
  assert.ok(issues.some((i) => i.message.includes("死路")));
}

function testUnreachableSceneIsMajor(): void {
  const chapter = sample();
  chapter.scenes.push({
    id: "c1_s04", title: "孤岛", speaker: "narrator", text: text(), effects: null,
    choices: [
      { id: "c1_s04_a", text: "a", next: "c1_s10", requires: null, effects: null },
      { id: "c1_s04_b", text: "b", next: "c1_s11", requires: null, effects: null },
    ],
    ending: null,
  });
  const issues = validateChapter(chapter, FLAGS, NAMES);
  assert.ok(issues.some((i) => i.severity === "major" && i.message.includes("不可达")));
}

const CASES: Array<[string, () => void]> = [
  ["test_valid_sample_passes", testValidSamplePasses],
  ["test_undeclared_flag_is_blocker", testUndeclaredFlagIsBlocker],
  ["test_unknown_speaker_is_blocker", testUnknownSpeakerIsBlocker],
  ["test_bad_next_is_blocker", testBadNextIsBlocker],
  ["test_dead_end_is_blocker", testDeadEndIsBlocker],
  ["test_unreachable_scene_is_major", testUnreachableSceneIsMajor],
];

for (const [name, fn] of CASES) {
  fn();
  console.log("PASS", name);
}
console.log(`全部 ${CASES.length} 条用例通过`);
```

跑：

```bash
npx tsx tests/test-contract.ts
```

预期输出：

```text
PASS test_valid_sample_passes
PASS test_undeclared_flag_is_blocker
PASS test_unknown_speaker_is_blocker
PASS test_bad_next_is_blocker
PASS test_dead_end_is_blocker
PASS test_unreachable_scene_is_major
全部 6 条用例通过
```

这六条用例覆盖的就是 8.7 契约里最容易被模型破坏、也最容易被你改代码改坏的规则。**给治理层写测试，比给提示词写注释有用得多。**

## 六、把整条流水线串起来看

```text
npx tsx app/main.ts all --chapter chapter-01
   │
   ├─ init   ：建目录、写 brief.md / AGENTS.md / flags.json
   ├─ create ：主 Agent 读 brief → 委派 Subagent → scenes/chapter-01.json
   ├─ review ：
   │     第 1 轮 ── contract 校验 ──有 blocker──▶ 记录报告 → 留档 r1 → revision+1 → 主 Agent 返工
   │     第 2 轮 ── contract 通过 ──▶ Reviewer 六维审查 ──▶ 合并 issues → decide()
   │                  ├─ approve ──▶ 结束
   │                  └─ revise  ──▶ 留档 r2 → revision+1 → 返工 → 第 3 轮
   │     第 3 轮仍不过 ──▶ accepted_with_issues（保留问题清单）
   └─ build  ：再查一次 blocker → 注入 STORY/FLAGS → build/index.html
```

到这里，咱们这一章开头承诺的东西都兑现了：需求输入 → 设定产出 → 分章创作 → 一致性审核 → 可玩版本。

## 常见坑

**坑一：`reviewer.invoke()` 返回里没有 `structuredResponse`。**

不同版本的 deepagents / langchain 对结构化输出的承载字段可能不同。代码里已经写了兜底：从最后一条消息里截 `{...}` 解析 `ReviewReport`。如果模型输出根本不是 JSON，`ReviewReportSchema.parse` 会抛异常——这时候把它当作“审核失败”处理（记一条 `blocker`，走返工）比让整个流程崩掉更合理。

**坑二：审核员报了一堆 minor，就是不放行。**

`decide()` 已经规定 minor 直接放行，但**前提是 issue 的 severity 字段被正确写成了 `minor`**。模型有时候会偷懒把所有问题都标成 `major`。在 `REVIEWER_PROMPT` 里给出明确的判定尺度（8.9 写了），并在 `decide()` 里统计分布；如果某轮出现 10 条以上 major 却没有 blocker，基本可以判断是模型“从严过度”，人工介入调提示词。

**坑三：返工把 `revision` 改乱了。**

revision 由代码 `backupAndBump` 维护，返工提示词里明确写“revision 已由流程置为 N，不要改回”。如果发现模型自作主张改了回去，在 `rework` 之后再加一道“校验 revision 是否合理”的检查即可。

**坑四：构建产物打开是空白。**

八成是内嵌 JSON 里有 `</script>`，或者文字里有未转义的反斜杠。用 `JSON.stringify` 生成、别手拼字符串；另外浏览器按 F12 看 Console，通常第一行就会告诉你哪里语法错了。

**坑五：结局页没有“重新开始”。**

玩家走到坏结局，想重开却只能刷新页面——体验很差。咱们完整版把“重新开始”做成了调用 `resetState()` 的按钮，注意重置的时候要把 `history` 一起清空。

**坑六：忘了手机适配。**

`<meta name="viewport">` 和 `box-sizing: border-box` 这两样缺一个，手机上就会横向滚动。写完在浏览器开发者工具里切到 375px 宽度看一眼，30 秒的事。

## 本节小结

- 审核分工：字段/字数/id/引用/变量/分支可达/死路/结局数交给 `contract.ts` 做确定性校验，角色言行、设定时间线、选项差异、文笔、伏笔交给 Reviewer 模型；能写成规则的绝不交给模型。
- `review.ts` 的闭环：代码校验有 blocker 就不调审核模型；通过后调审核员并合并 issue，用 `decide()`（blocker 一票否决、major ≥2 打回、minor 放行）判 verdict；返工前 `backupAndBump` 留档并递增 revision；最多 `MAX_ROUNDS=3` 轮，超轮次降级为 `accepted_with_issues`。
- `main.ts` 提供 `init / create / review / build / all` 五个命令（`parseArgs` 解析 `--chapter` 与 `--max-rounds`）；`build-html.ts` 完整版在构建前强制查 blocker，输出带状态栏、条件选项、选择历史、结局页、重新开始、移动端样式的单文件 HTML。
- `tests/test-contract.ts` 用六条用例锁定校验规则（合法样本、未声明变量、未知 speaker、坏 next、死路、不可达），改治理代码前后都该跑一遍。
- 常见坑：结构化输出字段缺失要兜底、severity 分布异常要人工介入、revision 由代码维护、内嵌 JSON 防 `</script>`、结局页要能重开、移动端 viewport 别漏。
