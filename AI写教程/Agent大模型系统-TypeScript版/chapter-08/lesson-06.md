# 8.6 多 Agent 结果治理：任务委派、产物契约与 Reviewer 返工闭环
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

上一节把四种协作模式都摸了一遍。现在问题来了：你把活派给 Subagent 了，它交回来的东西，你能直接用吗？

我见过太多“多 Agent 项目”死在这一步。主 Agent 说“把这个场景写一下”，Subagent 回了一段两千字的散文，夹着半截 JSON，还改了另一个文件里不该动的段落。主 Agent 一看挺像回事，直接收下，最后导出的游戏根本跑不起来。

所以这一节咱们讲一件比“怎么拆 Agent”更重要的事：**结果治理**。多 Agent 最大的问题从来不是“不够多”，而是**产出失控**。

## 失控的四种典型症状

先看看产出失控长什么样，你对号入座一下：

**症状一：格式漂移。**

你要的是 `{"scene_id": "...", "choices": [...]}`，它给你的是一个 Markdown 列表；下一轮它换成了表格；再下一轮它干脆写了段剧本格式。你的校验脚本、构建脚本全部报错。

**症状二：越权改动。**

你让它只写 `characters/lin-wan.md`，它顺手把 `world.md` 里它觉得不顺的地方也“优化”了。等你发现，事实源已经被污染。

**症状三：交回来的东西无法判定对错。**

Subagent 说“已完成角色卡设计，符合要求”。哪条要求？对照哪个文件？有没有漏项？你没法定，只能自己读一遍——那你还要它干嘛？

**症状四：审核和返工没有边界。**

Reviewer 每次都提三条小意见，写手每次都改，改完又冒出三条新的，循环停不下来。或者 Reviewer 一句话“整体不错”，把明显的人设崩坏放过去了。

对应到工程手段，就是三样东西：**委派模板、产物契约、返工闭环**。

## 任务委派模板：把“说清楚”变成固定格式

派活这件事，人跟人之间都容易扯皮，更别说跟一个没有记忆、每次都是新实例的 Subagent。

所以每次委派，我都要求按同一个模板写。放在 `workspace/AGENTS.md` 里当规矩：

```markdown
## 委派任务模板

【目标】一句话说明要达成什么结果，不要写过程。
【输入文件】必须读的文件路径列表（只读这些，别自己找别的）。
【输出路径】结果写到哪个文件，精确到文件名。
【验收标准】可检查的条件，逐条列出（数量、字段、字数、必须覆盖的要点）。
【禁止事项】不许改哪些文件、不许出现什么内容、不许省略什么。
【返回格式】给主 Agent 的汇报里要写：产物路径、完成了哪些验收项、还有什么没解决。
```

咱们看一个反例和一个正例：

```text
# 反例
去把第一章的剧情写一下，写好一点。

# 正例
【目标】为《雾港来信》第一章写第 2 个场景，把“林晚收到信”这个事件落地。
【输入文件】workspace/world.md、workspace/characters/lin-wan.md、workspace/outline.md
【输出路径】workspace/scenes/chapter-01.json 中的 c1_s02 节点（只改这个节点，其余保持原样）
【验收标准】
1. 场景 id 为 c1_s02，title 不超过 12 字；
2. text 控制在 150~220 字，含一处感官细节（雾、潮气、纸张触感之一）；
3. choices 恰好 3 个，每个选项文字不超过 20 字，next 均为合法场景 ID；
4. 至少一个选项改变 state/flags.json 中声明的变量；
5. 林晚的台词不超过 2 句，且不直接说出“我姐姐”三个字。
【禁止事项】
- 不许修改 world.md、characters/ 下任何文件；
- 不许新增 state/flags.json 里没有的变量；
- 不许出现“雾港市”等世界观里没有的专有名词。
【返回格式】
- 产物路径：...
- 已满足的验收项：1~5 逐条打勾
- 遗留问题：无 / 具体说明
```

看出来区别了吗？反例把“什么叫好”留给了 Subagent 自己理解；正例把“什么叫好”变成了**可以逐条打勾的条件**。

再补三个写模板时的经验：

1. **输入文件给列表，别写“你懂的设定”**。Subagent 没有你脑子里的上下文，它只认路径。
2. **输出路径要精确到文件**。写“输出到 scenes 目录”等于没说。
3. **验收标准要能被代码或人工直接验证**。像“写好一点”“有感染力”这种话，放进禁止事项都比放进验收标准强。

## 产物契约：让结果“可判定”

委派模板管的是“这一次怎么派活”，产物契约管的是“这一类东西长什么样”。两者一个管过程，一个管成品。

产物契约至少包含这几部分：

| 要素 | 说明 | 例子 |
| --- | --- | --- |
| Schema | 字段名、类型、必填/可选 | `scene_id: string`、`choices: Choice[]` |
| 字段约束 | 长度、枚举、范围、正则 | `title` 不超过 12 字；`next` 必须匹配 `c\d+_s\d+` |
| 语义规则 | 字段之间的逻辑关系 | 非结局场景至少 2 个选项；变量必须先声明 |
| 引用来源 | 提到的角色/地点/道具必须存在 | `speaker` 必须是 `characters/` 里出现过的名字 |
| 字数/规模 | 单场景字数、每章场景数 | 单场景 150~220 字；每章 8~12 场景 |
| 版本与修订 | 每次改动递增 `revision` | `revision: 3` |

契约不是写在文档里给人看的，要**落到能跑的东西上**。最省事的两层：

**第一层：用 zod 定义结构，写手产出时直接约束。**

```ts
import { z } from "zod";

// 选项：文字不超过 24 字，next 只能是场景 id 或结局 id
export const ChoiceSchema = z.object({
  text: z.string().max(24),
  next: z.string().regex(/^(c\d+_s\d+|ending_[a-z]+)$/),
});

// 场景草稿：id 形如 c1_s02，正文 120~220 字，2~4 个选项
export const SceneDraftSchema = z.object({
  scene_id: z.string().regex(/^c\d+_s\d+$/),
  title: z.string().max(12),
  text: z.string().min(120).max(220),
  choices: z.array(ChoiceSchema).min(2).max(4),
});
```

**第二层：写一个确定性校验脚本，对“语义规则”和“引用来源”做检查。**

zod 只能管结构和长度；像“`next` 指向的场景存不存在”“变量有没有声明”“从起点能不能走到这个场景”这些跨字段、跨文件的规则，必须用代码去查。这个校验器会作为 Skill 的脚本沉淀下来，8.10 咱们把完整版写出来。

**第三层（可选）：把契约写成人类可读的文档**，放在 `workspace/AGENTS.md` 或 `skills/interactive-narrative/references/scene-schema.md`，让写手和审核都知道规则。

PS：三层里真正兜底的是前两层。文档模型可能会不读，代码不会。

## Reviewer：别让写手给自己打分

自查有没有用？有一点，但很有限。模型对自己刚写出来的东西通常很宽容——它知道“我想表达什么”，所以容易脑补成“读者也能看懂”。

所以要有独立的 Reviewer。它的职责是**对着契约和设定逐条检查，输出结构化问题清单**。要让 Reviewer 有效，得做到几件事：

**一、给 Reviewer 明确的检查维度。**

不是“看看有没有问题”，而是按维度逐项过。咱们项目里分六维：

| 维度 | 查什么 |
| --- | --- |
| 角色 | 言行是否符合角色卡；称呼是否统一；有没有说出不该知道的信息 |
| 设定 | 是否符合 world.md 的地点、规则、时间线、道具 |
| 时间线 | 场景发生的时间、天气、前后顺序是否自洽 |
| 分支 | 选项是否有真实差异；`next` 是否合法；有没有死路 |
| 伏笔 | 该埋的有没有埋；回收的有没有对上 outline.md |
| 可玩性 | 单场景是否太长；选项是否一眼看出答案；是否连续无选择 |

**二、给 Reviewer 严重级别和判定规则。**

```text
severity:
- blocker：违反契约/角色底线/事实源，必须修
- major：明显影响体验，建议修
- minor：可放行的瑕疵

verdict 规则：
- 出现任一 blocker → revise
- major ≥ 2 → revise
- 其余 → approve
```

规则写死在代码里，而不是让 Reviewer 自己掂量“我觉得还行”。这样 Reviewer 的“通过”才可预期。

**三、Reviewer 必须先跑确定性校验，再发表“意见”。**

顺序很重要：先让代码检查“字段对不对、分支通不通”，有 blocker 直接打回，连模型都不用调；结构没问题了，再让模型判断“人设、文笔、可玩性”。这样省钱，也避免模型在明显的结构错误上大谈文采。

```text
写手产出 ──▶ [代码校验] ──有 blocker──▶ 直接打回（不花审查模型的钱）
                 │
               无 blocker
                 ▼
            [Reviewer 模型审查] ──▶ verdict
```

## 返工闭环：最多几轮、怎么打回、怎么收场

返工闭环就是一个小状态机。咱们把它画出来：

```text
        ┌─────────────┐
        │  起草 (r0)   │
        └──────┬──────┘
               ▼
        ┌─────────────┐
   ┌───▶│ 校验 + 审查  │
   │    └──────┬──────┘
   │           ├── approve ──────────────▶ 通过，进入构建
   │           │
   │           ├── revise 且 round < N ──┐
   │           │                          ▼
   │           │                    ┌─────────────┐
   │           └────────────────────│ 带问题清单返工 │
   │                                └──────┬──────┘
   │                                       │
   └───────────────────────────────────────┘
                    │ round 用尽
                    ▼
             降级：保留最后一版 + 未解决问题清单，交人工 / 或只构建已通过部分
```

三件事必须写死：

1. **最大轮次 `MAX_ROUNDS`**：一般 2~3 轮。剧情类任务我建议 3 轮，再多就是在浪费钱——通常说明写手模型搞不定，或者验收标准互相冲突。
2. **返工必须带问题清单**：不能只说“再改改”，要把上一轮每条 issue 的 `location/severity/desc/fix` 原样回传，并要求逐条回应。
3. **超轮次要降级，不要抛异常**：降级有两种，一是“带缺陷通过”（把未解决问题记进 `reviews/`，产物标 `status: "accepted_with_issues"`），二是“交人工裁决”。具体选哪种看业务能容忍多大瑕疵；咱们这个课程项目用第一种。

还有一个细节：**返工前要留档**。每轮把上一版复制到 `revisions/chapter-01.r1.json`，再改。这样万一改崩了，还能拿回上一版；审核出问题时也能对比“第 2 轮和第 3 轮到底改了什么”。

## 冲突仲裁与最终汇总

多 Agent 干活，冲突是常态：角色 Subagent 说“林晚不会拆信”，写手写她拆了；审核说“这个选项太像正确答案”，写手说“我就是想设计一个明显陷阱”。怎么办？

我一般用一套**优先级仲裁规则**，提前写进 `AGENTS.md`：

```text
## 冲突仲裁规则
1. 用户需求单 brief.md 最高，任何产出不得违反。
2. 产物契约（schema/字段/字数）次之，违反直接打回，不讨论。
3. 设定文件（world.md / characters/ / state/flags.json）第三，改设定必须先改文件并说明理由。
4. 审核意见与写手意见冲突时，blocker 一律听审核；major 由主 Agent 裁决；minor 写手可保留但要在汇报里说明。
5. 任何一次“改设定”，必须同步更新 outline.md 的变更记录。
```

最终汇总的时候，主 Agent 交出的不该只是“文件写好了”，而应该是一份**交付报告**：

```text
## 交付报告：chapter-01
- 产物：scenes/chapter-01.json（revision 3，已通过审核）
- 审核：reviews/chapter-01.review.json（第 2 轮通过，遗留 minor 1 条）
- 返工记录：revisions/chapter-01.r1.json、r2.json
- 一致性核对：角色 3/3、时间线 4 项、伏笔 2 埋 0 收（按大纲第二章回收）
- 未解决：c1_s07 沈舟的一句话语气偏软（minor，已记录）
```

这份报告才是“可交付”的标志。不然你让一个同事接手，他打开文件夹一脸懵：哪个是最新的？审过没有？还有啥没改？

## 动手：写一个“写手 → Reviewer → 返工”小闭环

好，来写代码。为了聚焦治理逻辑，咱们先做一个独立的迷你闭环：写手写一个《雾港来信》的场景草稿，代码校验 + Reviewer 审查，不过就打回重写，最多 3 轮。

```ts
// app/governance-demo.ts
import { createAgent } from "langchain";
import { z } from "zod";

import { getChatModel } from "./llm";

const MAX_ROUNDS = 3;
const MIN_TEXT = 120;
const MAX_TEXT = 220;

// 选项：文字与跳转目标
const ChoiceSchema = z.object({
  text: z.string().describe("选项文字，不超过 24 字"),
  next: z.string().describe("跳转到的场景 ID，例如 c1_s03"),
});

// 场景草稿：写手只能按这个结构产出
const SceneDraftSchema = z.object({
  scene_id: z.string().describe("场景 ID，例如 c1_s02"),
  title: z.string().describe("场景标题，不超过 12 字"),
  text: z.string().describe("场景正文，120~220 字"),
  choices: z.array(ChoiceSchema).describe("2~4 个选项"),
});
type SceneDraft = z.infer<typeof SceneDraftSchema>;

// 一条问题：类型与严重级别都是枚举
const IssueSchema = z.object({
  type: z.enum(["contract", "character", "setting", "branching", "prose"]),
  severity: z.enum(["blocker", "major", "minor"]),
  desc: z.string(),
  fix: z.string(),
});
type Issue = z.infer<typeof IssueSchema>;

// 审查结果：只有一份问题清单
const ReviewVerdictSchema = z.object({ issues: z.array(IssueSchema) });

/** 造一条问题，省得每次手写全字段。 */
function makeIssue(
  type: Issue["type"],
  severity: Issue["severity"],
  desc: string,
  fix: string,
): Issue {
  return { type, severity, desc, fix };
}

const writer = createAgent({
  model: getChatModel(0.7),
  tools: [],
  systemPrompt:
    "你是《雾港来信》的章节写手。只输出一个场景草稿。\n" +
    "设定：雾港邮局夜班分拣员林晚，24 岁，说话短促、警惕、嘴硬心软，" +
    "三年前姐姐林秋在雾季失踪。此刻她在码头收到一封 1998 年旧邮戳、" +
    "收件人写着她名字的信。\n" +
    "要求：正文 120~220 字，含一处感官细节；2~4 个选项；" +
    "选项要体现不同态度，不要有显而易见的正确答案。",
  responseFormat: SceneDraftSchema,
});

const reviewer = createAgent({
  model: getChatModel(0.1),
  tools: [],
  systemPrompt:
    "你是严格但讲道理的一致性审核员。对照下面的角色设定审查草稿：\n" +
    "林晚：短句、克制、警惕，几乎不说抒情长句；底线是不拆别人的信；" +
    "不会主动提“姐姐”二字。\n" +
    "审查维度：角色是否崩、选项差异是否真实、正文是否拖沓。\n" +
    "只输出问题清单；没有问题时 issues 返回空列表。",
  responseFormat: ReviewVerdictSchema,
});

/** 确定性校验：不花模型的钱，先查结构。 */
function checkContract(draft: SceneDraft): Issue[] {
  const issues: Issue[] = [];
  const n = draft.text.length;
  if (n > MAX_TEXT) {
    issues.push(
      makeIssue(
        "contract",
        "blocker",
        `正文 ${n} 字，超过上限 ${MAX_TEXT} 字`,
        `压缩到 ${MIN_TEXT}~${MAX_TEXT} 字，保留动作与一处感官细节`,
      ),
    );
  }
  if (n < MIN_TEXT) {
    issues.push(
      makeIssue(
        "contract",
        "blocker",
        `正文 ${n} 字，不足下限 ${MIN_TEXT} 字`,
        "补充环境或动作描写，不要靠形容词堆砌",
      ),
    );
  }
  if (draft.choices.length < 2 || draft.choices.length > 4) {
    issues.push(
      makeIssue(
        "contract",
        "blocker",
        `选项数量为 ${draft.choices.length}，应为 2~4 个`,
        "调整选项数量",
      ),
    );
  }
  for (const c of draft.choices) {
    if (!c.next.startsWith("c1_s")) {
      issues.push(
        makeIssue(
          "branching",
          "blocker",
          `选项“${c.text}”的 next=${c.next} 不是合法场景 ID`,
          "改为 c1_sXX 形式的合法场景 ID",
        ),
      );
    }
  }
  return issues;
}

/** 判定规则写死在代码里：blocker 一票否决，major 两个才打回。 */
function decide(issues: Issue[]): "revise" | "approve" {
  const blockers = issues.filter((i) => i.severity === "blocker");
  const majors = issues.filter((i) => i.severity === "major");
  return blockers.length > 0 || majors.length >= 2 ? "revise" : "approve";
}

function formatIssues(issues: Issue[]): string {
  return issues
    .map((i) => `- [${i.severity}/${i.type}] ${i.desc} → 修改建议：${i.fix}`)
    .join("\n");
}

async function run(requirement: string): Promise<SceneDraft | null> {
  let feedback = "";
  let draft: SceneDraft | null = null;

  for (let rnd = 1; rnd <= MAX_ROUNDS; rnd += 1) {
    console.log(`\n===== 第 ${rnd} 轮 =====`);
    const prompt = feedback
      ? `${requirement}\n\n上一轮审核意见（逐条修正）：\n${feedback}`
      : requirement;
    const result = await writer.invoke({
      messages: [{ role: "user", content: prompt }],
    });
    draft = result.structuredResponse as SceneDraft;

    let issues = checkContract(draft);
    console.log(`[代码校验] 发现 ${issues.length} 个问题`);
    if (issues.length === 0) {
      const verdict = await reviewer.invoke({
        messages: [
          { role: "user", content: `草稿：${JSON.stringify(draft, null, 2)}` },
        ],
      });
      issues = (verdict.structuredResponse as { issues: Issue[] }).issues;
      console.log(`[Reviewer] 发现 ${issues.length} 个问题`);
    }

    const decision = decide(issues);
    for (const i of issues) {
      console.log(`  - [${i.severity}/${i.type}] ${i.desc}`);
    }
    console.log(`[判定] ${decision}`);

    if (decision === "approve") {
      console.log(`✅ 第 ${rnd} 轮通过审核`);
      return draft;
    }
    feedback = formatIssues(issues);
  }

  console.log(
    `\n⚠️ ${MAX_ROUNDS} 轮后仍未完全通过，降级：保留最后一版并记录遗留问题\n${feedback}`,
  );
  return draft;
}

const final = await run(
  "写《雾港来信》第一章的 c1_s02 场景：林晚在邮局分拣台上重新看那封信。" +
    "choices 给出两个选项：一个指向 c1_s03（去问许伯），一个指向 c1_s04（先去找沈舟）。",
);
if (final) {
  console.log("\n=== 最终产物 ===");
  console.log(JSON.stringify(final, null, 2));
}
```

跑：

```bash
npx tsx app/governance-demo.ts
```

一次典型的运行日志长这样（轮数和具体问题会因模型输出而不同）：

```text
===== 第 1 轮 =====
[代码校验] 发现 1 个问题
  - [blocker/contract] 正文 286 字，超过上限 220 字
[判定] revise

===== 第 2 轮 =====
[代码校验] 发现 0 个问题
[Reviewer] 发现 2 个问题
  - [major/prose] 第二段出现“她想起姐姐曾说过……”的抒情句，不符合林晚克制短促的语气
  - [minor/prose] 选项“直接把信放回分拣箱”与“把信塞进围裙口袋”差异不够明显
[判定] revise

===== 第 3 轮 =====
[代码校验] 发现 0 个问题
[Reviewer] 发现 0 个问题
[判定] approve
✅ 第 3 轮通过审核

=== 最终产物 ===
{
  "scene_id": "c1_s02",
  "title": "分拣台上的旧邮戳",
  "text": "……",
  "choices": [
    {"text": "把信压在值班表下面，去后院找许伯", "next": "c1_s03"},
    {"text": "把信塞进工装内袋，先去气象站找沈舟", "next": "c1_s04"}
  ]
}
```

这个例子里有几个设计点你要留意：

1. **`responseFormat` 把产物结构卡死**：写手只能吐 `SceneDraftSchema` 定义的结构，字段类型错不了；
2. **代码校验在前、模型审查在后**：第 1 轮那个“286 字超长”根本没花审查模型的钱；
3. **判定规则写死在 `decide()` 里**：blocker 一票否决，major 两个才否决，minor 直接放行；
4. **返工带清单**：第 2 轮的审核意见原样塞进了第 3 轮写手的输入；
5. **超轮次降级**：不是报错退出，而是保留最后一版、把遗留问题打印出来，交给上层决定。

## 常见坑

**坑一：`structuredResponse` 取不到值。**

不同版本的 `createAgent` 对结构化输出的返回字段名可能不同（早期或某些配置下需要从最后一条消息里解析 JSON）。如果你拿不到，先 `console.log(Object.keys(result))` 看一眼，或者退一步用 `model.withStructuredOutput(schema)` 直接调模型。思路不变：**产物结构必须由 schema 卡住**。

**坑二：Reviewer 太客气。**

你只写“请审查”，它可能回你一句“整体良好，建议微调”。要给它三样东西：检查维度、严重级别定义、判定规则。它才像个审核员。

**坑三：验收标准互相打架。**

比如“正文 120~220 字”又要求“写清林晚的内心纠结、许伯的往事铺垫、码头雾景”，写手永远达不到，返工到死。验收标准写完自己先过一遍：一个熟练的人能不能在约束内完成？

**坑四：返工不带历史，每次都从头写。**

返工的时候如果不告诉写手“上一版哪里好、哪里要改”，它会整篇重写，把上一版写对的地方又改坏。最好回传上一版草稿 + 问题清单，让它做定点修改。

**坑五：把“通过”当成“完美”。**

我们的通过标准是“没有 blocker、major 少于 2 个”。也就是说，带着 minor 通过是正常状态。做产品要接受“有记录的瑕疵”，而不是无限打磨。

## 本节小结

- 多 Agent 的核心风险是产出失控：格式漂移、越权改动、结果无法判定、返工没有边界；对应手段是委派模板、产物契约、返工闭环。
- 委派模板固定六项：目标、输入文件、输出路径、验收标准、禁止事项、返回格式；验收标准要可逐条打勾，输入输出都要落到具体路径。
- 产物契约分三层：zod 管结构和长度，确定性校验脚本管跨字段/跨文件的语义与引用，人类可读文档做沟通；真正兜底的是代码。
- Reviewer 要有检查维度、severity 分级和写死的判定规则（blocker 一票否决、major ≥2 否决、minor 放行），并且先跑代码校验再做模型审查。
- 返工闭环必须设 `MAX_ROUNDS`、带问题清单回传、先留档再改、超轮次降级；冲突按“brief.md > 契约 > 设定文件 > 审核/写手意见”的优先级仲裁，最终交付要附交付报告。
