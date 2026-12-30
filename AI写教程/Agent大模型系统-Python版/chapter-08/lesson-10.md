# 8.10 AI 剧情游戏 Agent 实战（下）：一致性审核、返工与游戏构建
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

上一节，主 Agent 已经能把活派给四个 Subagent 了。写手交回 `WriterReport`，审核员交回 `ReviewReport`。

但你先别急着庆祝。8.9 的演示里，审核员给出了 `verdict: "revise"`，然后呢？谁来决定返工几轮？谁负责把问题清单原样传给写手？谁保证 `revision` 递增、旧版本留档？谁决定三轮还不过怎么办？

这些如果全交给主 Agent 临场判断，就是 8.6 说的“失控”。所以这一节要做三件事：**把审核标准落成代码、把返工做成闭环、把场景 JSON 构建成真正好玩的 HTML**。

## 一、审核到底审什么：六维清单 + 确定性校验

先明确分工：哪些交给代码，哪些交给模型。

| 检查项 | 归属 | 依据 |
| --- | --- | --- |
| 必填字段、字段类型、id 格式 | 代码 | `contract.py` |
| 字数上下限、标题长度 | 代码 | `contract.py` |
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

代码这部分的实现已经在 8.7 的 `app/contract.py` 里写好了，这里只演示它跑起来什么样。故意造一个“坏场景”试试：

```text
$ python -m app.contract scenes/chapter-01.json

== scenes/chapter-01.json ==
BLOCKER  [flag] c1_s04: 选项 c1_s04_b 的 effects.add 引用了未声明变量 shen_angry → 在 state/flags.json 中声明该变量，或改用已有变量
BLOCKER  [reference] c1_s06: speaker“小林”不在 characters/ 登记的角色里 → 改成已登记的角色名，或用 narrator
BLOCKER  [branch] c1_s07: 死路：非结局场景没有任何合法去向 → 补选项或标记为结局
MAJOR    [branch] c1_s08: 从 start_scene 出发不可达 → 增加通往该场景的选项，或删除该场景
```

这四条正好对应写手最容易犯的四种错：**自造变量、野生称呼、忘记写去向、写了永远走不到的场景**。全让代码拦住了，一分钱模型费都没花。

## 二、返工闭环：代码管轮次，模型管修改

来写 `app/review.py`。它是整个项目的“主编流程”：

```python
# app/review.py
import json
import shutil

from deepagents import FilesystemPermission, create_deep_agent
from deepagents.backends import FilesystemBackend

from app import contract
from app.config import REVIEWS_DIR, REVISIONS_DIR, WORKSPACE
from app.llm import get_chat_model
from app.subagents import REVIEWER_PROMPT, ReviewReport
from app.tools import validate_scene

MAX_ROUNDS = 3
MAJOR_THRESHOLD = 2


def build_reviewer():
    """独立构建审核 Agent：只读、低温度、结构化输出。"""
    return create_deep_agent(
        model=get_chat_model(temperature=0.1),
        system_prompt=REVIEWER_PROMPT,
        tools=[validate_scene],
        skills=["./skills/character-consistency/"],
        backend=FilesystemBackend(root_dir=str(WORKSPACE), virtual_mode=True),
        response_format=ReviewReport,
        permissions=[FilesystemPermission(operations=["write"], paths=["/**"], mode="deny")],
        name="consistency-reviewer",
    )


def decide(issues: list[dict]) -> tuple[str, str]:
    """判定规则写死在代码里：blocker 一票否决，major >= 2 打回，minor 放行。"""
    blockers = [i for i in issues if i["severity"] == "blocker"]
    majors = [i for i in issues if i["severity"] == "major"]
    if blockers:
        return "revise", f"{len(blockers)} 个 blocker"
    if len(majors) >= MAJOR_THRESHOLD:
        return "revise", f"{len(majors)} 个 major"
    return "approve", "无 blocker 且 major 少于 2 个"


def ask_reviewer(chapter_id: str, round_no: int) -> dict:
    reviewer = build_reviewer()
    task = (
        f"审核 scenes/{chapter_id}.json（第 {round_no} 轮）。\n"
        "输入：world.md、characters/*.md、outline.md、state/flags.json。\n"
        "先调用 validate_scene 拿到确定性校验结果，再按六个维度审查，最后按 ReviewReport 返回。"
    )
    result = reviewer.invoke({"messages": [("user", task)]})
    report = result.get("structured_response")
    if report is None:  # 兜底：从最后一条消息里提取 JSON
        text = str(result["messages"][-1].content)
        start, end = text.find("{"), text.rfind("}")
        report = ReviewReport.model_validate_json(text[start: end + 1])
    data = report.model_dump() if hasattr(report, "model_dump") else dict(report)
    data["issues"] = [
        i.model_dump() if hasattr(i, "model_dump") else dict(i) for i in data.get("issues", [])
    ]
    return data


def save_report(chapter_id: str, round_no: int, report: dict) -> None:
    REVIEWS_DIR.mkdir(parents=True, exist_ok=True)
    text = json.dumps(report, ensure_ascii=False, indent=2)
    (REVIEWS_DIR / f"{chapter_id}.review.r{round_no}.json").write_text(text, encoding="utf-8")
    (REVIEWS_DIR / f"{chapter_id}.review.json").write_text(text, encoding="utf-8")


def backup_and_bump(chapter_id: str, round_no: int) -> int:
    """返工前留档旧版本，并由代码把 revision 加一。"""
    scene_path = WORKSPACE / "scenes" / f"{chapter_id}.json"
    REVISIONS_DIR.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(scene_path, REVISIONS_DIR / f"{chapter_id}.r{round_no}.json")
    data = json.loads(scene_path.read_text(encoding="utf-8"))
    data["revision"] = int(data.get("revision", 0)) + 1
    scene_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return data["revision"]


def build_rework_prompt(chapter_id: str, round_no: int, issues: list[dict], new_rev: int) -> str:
    lines = [
        f"【目标】修复 scenes/{chapter_id}.json 在第 {round_no} 轮审核中发现的问题，只改涉及场景，其余保持原样。",
        f"【输入文件】scenes/{chapter_id}.json、world.md、characters/、outline.md、state/flags.json",
        f"【输出路径】scenes/{chapter_id}.json（revision 已由流程置为 {new_rev}，不要改回）",
        "【验收标准】逐条修复下列问题；修复后 validate_scene 无 blocker；不引入新问题。",
        "【禁止事项】不得修改 brief.md、world.md、characters/；不得新增未声明变量；不得删除既有场景。",
        "【返回格式】产物路径、逐条修复情况、仍存在的问题。",
        "【问题清单】",
    ]
    for idx, issue in enumerate(issues, 1):
        lines.append(
            f"{idx}. [{issue['severity']}/{issue.get('dimension', issue.get('code', 'general'))}] "
            f"{issue['location']}：{issue.get('desc', issue.get('message', ''))} → {issue.get('fix', '')}"
        )
    return "\n".join(lines)


def review_and_rework(chapter_id: str = "chapter-01", max_rounds: int = MAX_ROUNDS) -> dict:
    """审核 → 通过或带问题清单返工，最多 max_rounds 轮。"""
    log: list[dict] = []
    report: dict = {}

    for round_no in range(1, max_rounds + 1):
        code_issues = contract.validate_file(WORKSPACE, f"scenes/{chapter_id}.json")
        code_blockers = [i for i in code_issues if i["severity"] == "blocker"]

        if code_blockers:
            # 确定性校验已经发现 blocker，不必花审核模型的钱
            report = {
                "chapter_id": chapter_id, "round": round_no, "revision": None,
                "reviewer": "code-only", "verdict": "revise",
                "scores": {}, "issues": code_issues,
                "summary": f"确定性校验发现 {len(code_blockers)} 个 blocker，未调用审核模型。",
            }
        else:
            report = ask_reviewer(chapter_id, round_no)
            report["issues"] = code_issues + report.get("issues", [])
            report["round"] = round_no
            report["reviewer"] = "llm+code"
            verdict, reason = decide(report["issues"])
            report["verdict"], report["reason"] = verdict, reason

        save_report(chapter_id, round_no, report)
        log.append({
            "round": round_no, "verdict": report["verdict"],
            "issues": len(report["issues"]), "reviewer": report["reviewer"],
        })
        print(f"[review] 第 {round_no} 轮：{report['verdict']}（{len(report['issues'])} 个问题，{report['reviewer']}）")

        if report["verdict"] == "approve":
            return {"status": "approved", "round": round_no, "report": report, "log": log}

        new_rev = backup_and_bump(chapter_id, round_no)
        print(f"[review] 留档 revisions/{chapter_id}.r{round_no}.json，revision → {new_rev}，按问题清单返工")

        from app.agent import build_main_agent  # 延迟导入，避免循环依赖

        agent = build_main_agent()
        agent.invoke({"messages": [("user", build_rework_prompt(chapter_id, round_no, report["issues"], new_rev))]})

    print(f"[review] {max_rounds} 轮后仍未通过，降级为 accepted_with_issues")
    return {"status": "accepted_with_issues", "round": max_rounds, "report": report, "log": log}
```

这段代码里有几处设计值得你停下来看一眼：

**1. 代码校验有 blocker 时不调审核模型。** 省的不是一点钱——如果写手格式就错了，让审核员去读一段坏 JSON 评论角色人设，纯属浪费。`report["reviewer"] = "code-only"` 把这个事实记下来，事后看日志能知道每一轮是谁在审。

**2. `decide()` 写死在代码里。** 审核员只负责“发现问题”，`verdict` 最终以代码规则为准——哪怕模型在 `ReviewReport` 里说自己 approve，代码也会根据合并后的 issue 列表重新判一次。（合并后的 `report["verdict"]` 会覆盖模型给的值。）

**3. `backup_and_bump` 先留档再改。** 返工前把当前版本复制到 `revisions/chapter-01.r1.json`，然后由代码把 `revision` 加一。**别让模型自己改 revision**，它要么忘了，要么改错。

**4. 返工任务用的是完整委派模板。** 六项齐全，问题清单逐条编号，每条带 severity、位置、描述、修改建议。主 Agent 收到后照 8.9 的规矩委派给 `scene-writer`。

**5. 超轮次降级，不抛异常。** 返回 `accepted_with_issues`，报告里保留了最后一轮的完整 issue 列表，构建时可以照常进行但会在页面上标注，或者由你决定是否人工介入。

## 三、命令行入口：一个命令跑完全流程

`app/main.py` 把初始化、创作、审核、构建串起来：

```python
# app/main.py
import argparse

from app import contract
from app.bootstrap import init_workspace
from app.build_html import build_game
from app.review import review_and_rework


def cmd_init(args) -> None:
    print("初始化工作区：", init_workspace() or "（文件均已存在，未覆盖）")


def cmd_create(args) -> None:
    from app.agent import build_main_agent

    agent = build_main_agent()
    result = agent.invoke(
        {
            "messages": [
                (
                    "user",
                    f"按 AGENTS.md 的委派规则完成 {args.chapter} 的制作：先确认世界设定、角色卡、大纲已就绪"
                    f"（缺失就先委派补齐），再委派 scene-writer 撰写 scenes/{args.chapter}.json，"
                    "收到回报后汇报结果。",
                )
            ]
        }
    )
    print(result["messages"][-1].content)


def cmd_review(args) -> None:
    outcome = review_and_rework(args.chapter, max_rounds=args.max_rounds)
    print(f"\n审核结果：{outcome['status']}（共 {outcome['round']} 轮）")


def cmd_build(args) -> None:
    issues = contract.validate_file(contract.DEFAULT_WORKSPACE, f"scenes/{args.chapter}.json")
    blockers = [i for i in issues if i["severity"] == "blocker"]
    if blockers:
        print("存在 blocker，拒绝构建：\n" + contract.format_issues(blockers))
        raise SystemExit(1)
    print("已构建：", build_game(contract.DEFAULT_WORKSPACE, args.chapter))


def cmd_all(args) -> None:
    cmd_init(args)
    cmd_create(args)
    cmd_review(args)
    cmd_build(args)


COMMANDS = {"init": cmd_init, "create": cmd_create, "review": cmd_review, "build": cmd_build, "all": cmd_all}


def main() -> None:
    parser = argparse.ArgumentParser(prog="mist-harbor")
    parser.add_argument("command", choices=list(COMMANDS))
    parser.add_argument("--chapter", default="chapter-01")
    parser.add_argument("--max-rounds", type=int, default=3)
    args = parser.parse_args()
    COMMANDS[args.command](args)


if __name__ == "__main__":
    main()
```

用法：

```bash
python -m app.main init
python -m app.main create --chapter chapter-01
python -m app.main review --chapter chapter-01 --max-rounds 3
python -m app.main build  --chapter chapter-01
# 或者一把梭
python -m app.main all --chapter chapter-01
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

`app/build_html.py` 完整版（替换 8.7 的预览版）：

```python
# app/build_html.py（完整版）
import json
from pathlib import Path

from app import contract

TEMPLATE = r"""<!doctype html>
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
  const m = /^([a-z_][a-z0-9_]*)\s*(>=|<=|==|!=|>|<)?\s*(.*)$/.exec(String(expr).trim());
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
    hist.textContent = "这一路你选择了：\n" + state.history.map(function (t, i) { return (i + 1) + ". " + t; }).join("\n");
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
"""


def build_game(workspace: Path, chapter_id: str = "chapter-01") -> Path:
    """构建前先做确定性校验：有 blocker 直接拒绝，不产出坏文件。"""
    issues = contract.validate_file(workspace, f"scenes/{chapter_id}.json")
    blockers = [i for i in issues if i["severity"] == "blocker"]
    if blockers:
        raise ValueError("构建被拒绝，存在 blocker：\n" + contract.format_issues(blockers))

    chapter = json.loads((workspace / "scenes" / f"{chapter_id}.json").read_text(encoding="utf-8"))
    flags_path = workspace / "state" / "flags.json"
    flags = json.loads(flags_path.read_text(encoding="utf-8")).get("flags", {}) if flags_path.exists() else {}

    html = (
        TEMPLATE
        .replace("__TITLE__", chapter["title"])
        .replace("__FLAGS__", json.dumps(flags, ensure_ascii=False))
        .replace("__STORY__", json.dumps(chapter, ensure_ascii=False))
    )
    out = workspace / "build" / "index.html"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")
    return out
```

对应地，`app/tools.py` 里的 `build_game` 工具也要把“拒绝构建”变成返回给模型看的文字，而不是抛异常：

```python
@tool
def build_game(chapter_id: str = "chapter-01") -> str:
    """把 scenes/<chapter_id>.json 构建为可玩的单文件 HTML，输出到 build/index.html。"""
    try:
        out = _build_game(WORKSPACE, chapter_id)
    except ValueError as exc:
        return f"[构建失败] {exc}"
    return f"已生成可玩文件：{out}"
```

再说几个构建时的小细节：

- **整份场景 JSON 内嵌在 `<script>` 里**，所以它必须是合法 JSON（不能有单引号、不能有未转义换行）。`json.dumps` 默认会转义这些，所以安全；但如果你手动拼接字符串，很容易把 `</script>` 拼进去导致页面断掉。
- **`__FLAGS__` 单独注入**，是为了在 JS 启动时按 `default` 初始化状态，不用把默认值抄进模板。
- **不依赖任何 CDN 和外链**，一个文件拷到手机、U 盘、微信里都能打开。这是“单文件 HTML”这个需求的核心。

## 五、验收用例：给校验器上测试

你改了 `contract.py` 一条规则，怎么确认没把别的规则改坏？写测试。不需要 pytest，一个纯 Python 脚本就够了：

```python
# tests/test_contract.py
"""contract.py 的验收用例：合法样本通过，每类错误都能被抓到。"""
from app.contract import validate_chapter

FLAGS = {"has_letter": {"type": "bool"}, "trust_shen": {"type": "int"}}
NAMES = {"林晚", "沈舟", "许伯"}


def text():
    return "雾从海面上压过来的时候，雾港的钟楼刚好敲了十一下。" * 6  # 约 160 字


def sample():
    return {
        "schema_version": "1.0", "chapter_id": "chapter-01", "title": "雾中来信",
        "revision": 1, "start_scene": "c1_s01",
        "scenes": [
            {"id": "c1_s01", "title": "分拣台", "speaker": "narrator", "text": text(), "effects": None,
             "choices": [
                 {"id": "c1_s01_a", "text": "登记", "next": "c1_s02", "requires": None,
                  "effects": {"set": {"has_letter": True}}},
                 {"id": "c1_s01_b", "text": "去找沈舟", "next": "c1_s03", "requires": None, "effects": None},
             ], "ending": None},
            {"id": "c1_s02", "title": "许伯的值班室", "speaker": "许伯", "text": text(), "effects": None,
             "choices": [
                 {"id": "c1_s02_a", "text": "把信交给他", "next": "c1_s10", "requires": None, "effects": None},
                 {"id": "c1_s02_b", "text": "什么都不说", "next": "c1_s11", "requires": "trust_shen>=1",
                  "effects": {"add": {"trust_shen": 1}}},
             ], "ending": None},
            {"id": "c1_s03", "title": "气象站", "speaker": "沈舟", "text": text(), "effects": None,
             "choices": [{"id": "c1_s03_a", "text": "离开", "next": "c1_s10", "requires": None, "effects": None},
                         {"id": "c1_s03_b", "text": "继续追问", "next": "c1_s11", "requires": None, "effects": None}],
             "ending": None},
            {"id": "c1_s10", "title": "留在雾里", "speaker": "narrator", "text": text(), "effects": None,
             "choices": [], "ending": {"id": "ending_keep", "title": "留在雾里", "summary": "信被封存。"}},
            {"id": "c1_s11", "title": "姐姐的地址", "speaker": "narrator", "text": text(), "effects": None,
             "choices": [], "ending": {"id": "ending_truth", "title": "姐姐的地址", "summary": "你读完了信。"}},
        ],
    }


def codes(issues):
    return {i["code"] for i in issues}


def test_valid_sample_passes():
    assert validate_chapter(sample(), FLAGS, NAMES) == []


def test_undeclared_flag_is_blocker():
    chapter = sample()
    chapter["scenes"][1]["choices"][0]["effects"] = {"set": {"shen_angry": True}}
    issues = validate_chapter(chapter, FLAGS, NAMES)
    assert any(i["code"] == "flag" and i["severity"] == "blocker" for i in issues)


def test_unknown_speaker_is_blocker():
    chapter = sample()
    chapter["scenes"][0]["speaker"] = "小林"
    issues = validate_chapter(chapter, FLAGS, NAMES)
    assert any(i["code"] == "reference" and i["severity"] == "blocker" for i in issues)


def test_bad_next_is_blocker():
    chapter = sample()
    chapter["scenes"][0]["choices"][0]["next"] = "c1_s99"
    issues = validate_chapter(chapter, FLAGS, NAMES)
    assert any(i["code"] == "branch" and "c1_s99" in i["message"] for i in issues)


def test_dead_end_is_blocker():
    chapter = sample()
    chapter["scenes"][2]["choices"] = []
    issues = validate_chapter(chapter, FLAGS, NAMES)
    assert any("死路" in i["message"] for i in issues)


def test_unreachable_scene_is_major():
    chapter = sample()
    chapter["scenes"].append({
        "id": "c1_s04", "title": "孤岛", "speaker": "narrator", "text": text(), "effects": None,
        "choices": [{"id": "c1_s04_a", "text": "a", "next": "c1_s10", "requires": None, "effects": None},
                    {"id": "c1_s04_b", "text": "b", "next": "c1_s11", "requires": None, "effects": None}],
        "ending": None,
    })
    issues = validate_chapter(chapter, FLAGS, NAMES)
    assert any(i["severity"] == "major" and "不可达" in i["message"] for i in issues)


if __name__ == "__main__":
    cases = [v for k, v in list(globals().items()) if k.startswith("test_")]
    for fn in cases:
        fn()
        print("PASS", fn.__name__)
    print(f"全部 {len(cases)} 条用例通过")
```

跑：

```bash
python tests/test_contract.py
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
python -m app.main all --chapter chapter-01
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

**坑一：`reviewer.invoke()` 返回里没有 `structured_response`。**

不同版本的 deepagents / langchain 对结构化输出的承载字段可能不同。代码里已经写了兜底：从最后一条消息里截 `{...}` 解析 `ReviewReport`。如果模型输出根本不是 JSON，`model_validate_json` 会抛异常——这时候把它当作“审核失败”处理（记一条 `blocker`，走返工）比让整个流程崩掉更合理。

**坑二：审核员报了一堆 minor，就是不放行。**

`decide()` 已经规定 minor 直接放行，但**前提是 issue 的 severity 字段被正确写成了 `minor`**。模型有时候会偷懒把所有问题都标成 `major`。在 `REVIEWER_PROMPT` 里给出明确的判定尺度（8.9 写了），并在 `decide()` 里统计分布；如果某轮出现 10 条以上 major 却没有 blocker，基本可以判断是模型“从严过度”，人工介入调提示词。

**坑三：返工把 `revision` 改乱了。**

revision 由代码 `backup_and_bump` 维护，返工提示词里明确写“revision 已由流程置为 N，不要改回”。如果发现模型自作主张改了回去，在 `rework` 之后再加一道“校验 revision 是否合理”的检查即可。

**坑四：构建产物打开是空白。**

八成是内嵌 JSON 里有 `</script>`，或者文字里有未转义的反斜杠。用 `json.dumps` 生成、别手拼字符串；另外浏览器按 F12 看 Console，通常第一行就会告诉你哪里语法错了。

**坑五：结局页没有“重新开始”。**

玩家走到坏结局，想重开却只能刷新页面——体验很差。咱们完整版把“重新开始”做成了调用 `resetState()` 的按钮，注意重置的时候要把 `history` 一起清空。

**坑六：忘了手机适配。**

`<meta name="viewport">` 和 `box-sizing: border-box` 这两样缺一个，手机上就会横向滚动。写完在浏览器开发者工具里切到 375px 宽度看一眼，30 秒的事。

## 本节小结

- 审核分工：字段/字数/id/引用/变量/分支可达/死路/结局数交给 `contract.py` 做确定性校验，角色言行、设定时间线、选项差异、文笔、伏笔交给 Reviewer 模型；能写成规则的绝不交给模型。
- `review.py` 的闭环：代码校验有 blocker 就不调审核模型；通过后调审核员并合并 issue，用 `decide()`（blocker 一票否决、major ≥2 打回、minor 放行）判 verdict；返工前 `backup_and_bump` 留档并递增 revision；最多 `MAX_ROUNDS=3` 轮，超轮次降级为 `accepted_with_issues`。
- `main.py` 提供 `init / create / review / build / all` 五个命令；`build_html.py` 完整版在构建前强制查 blocker，输出带状态栏、条件选项、选择历史、结局页、重新开始、移动端样式的单文件 HTML。
- `tests/test_contract.py` 用六条用例锁定校验规则（合法样本、未声明变量、未知 speaker、坏 next、死路、不可达），改治理代码前后都该跑一遍。
- 常见坑：结构化输出字段缺失要兜底、severity 分布异常要人工介入、revision 由代码维护、内嵌 JSON 防 `</script>`、结局页要能重开、移动端 viewport 别漏。
