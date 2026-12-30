# 7.8 AI 演示文稿 Agent 实战（下）：失败续做、局部修改与 PPTX 导出
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

7.7 之后，SlideCraft 已经能"生成大纲 → 等审核 → 逐页生成 → 停住"，关进程重启接着跑也没问题。但离"交付"还差三块，正好对应需求方会提的三条反馈：

1. **"第 5 页一直超时，整份稿子卡在 `generated_with_errors`，我怎么办？"** —— 要有重试，也要有"确定不要这页了"的跳过；
2. **"第 3 页全是文字，给我改成对比表格。"** —— 只改这一页，别的 5 页一个字都别动，也别再花 5 页的钱；
3. **"导出来全是白底黑字，第 3 页的表格压根没导出，备注也没有。"** —— 排版要正式，内容要完整。

这一节把 F5、F6、F7 点亮，然后补上验收用例和生产化清单，整个项目就收口了。

## 一、失败续做：重试、跳过、只重做那一页

### 项目里的失败是怎么发生的

`generate_slide` 里已经写好了 7.5 的套路：`retry_call` 对可重试异常退避重试 3 次，还不行就 `status="failed"`，记录 `error`，继续下一页。所以真实情况下的表现是：6 页里第 5 页失败了，其余 5 页正常，`finalize` 把稿子标成 `generated_with_errors`。

为了方便演示，给 `llm.py` 的 `_mock` 加一个故障注入开关（真实模型下不需要，断网或者限流自然会触发）：

```python
# 追加到 llm.py 的 _mock() 里 task == "slide" 分支的最前面
        failing = os.environ.get("SLIDECRAFT_FAIL_PAGES", "").split(",")
        if str(params["index"]) in failing:
            raise TimeoutError(f"第 {params['index']} 页模型响应超时（模拟）")
```

```text
$ SLIDECRAFT_MOCK=1 SLIDECRAFT_FAIL_PAGES=5 python -m slidecraft.cli new "企业 Agent 落地" --pages 6
thread_id = job-deck-9c41bb
...（审核中断）...
$ SLIDECRAFT_MOCK=1 SLIDECRAFT_FAIL_PAGES=5 python -m slidecraft.cli approve job-deck-9c41bb
>>> 通过
    [mock-llm] task=slide
[generate_slide] 第 1 页（revision=1）
    第 1 页完成：layout=bullets，要点 3 条
...
[generate_slide] 第 5 页（revision=1）
    [retry] 第 1 次失败：TimeoutError: 第 5 页模型响应超时（模拟）；0.9s 后重试
    [retry] 第 2 次失败：TimeoutError: 第 5 页模型响应超时（模拟）；1.7s 后重试
    ⚠ 第 5 页失败，标记 failed：TimeoutError: 第 5 页模型响应超时（模拟）
[generate_slide] 第 6 页（revision=1）
    第 6 页完成：layout=bullets，要点 3 条
[finalize] 状态 = generated_with_errors
流程结束 | 图状态：generated_with_errors | next=()
```

注意：**第 5 页失败没有阻塞第 6 页**。用户现在能拿到 5 页好内容，外加一条"第 5 页失败"的明确信息。

### 重试命令

用户看完前几页，说"第 5 页再试一次"。要把图从"已完成"状态重新唤醒，还是 7.5 那个三连：改数据 → 指定 `as_node` → `invoke(None)`。

```python
# 追加到 cli.py
def cmd_retry(args) -> None:
    graph = get_graph()
    snap, pending = pending_interrupts(graph, args.thread_id)
    if pending:
        print("任务还在等审核，先审完再说")
        return
    slides = dict(snap.values["slides"])
    page = dict(slides[str(args.page)])
    if page.get("status") != "failed":
        print(f"只有 failed 的页需要重试，第 {args.page} 页当前是 {page.get('status')}")
        return
    page.update({"status": "pending", "error": ""})
    slides[str(args.page)] = page
    print(f">>> 重试第 {args.page} 页（其余 {len(slides) - 1} 页不动）")
    graph.update_state(cfg(args.thread_id), {"slides": slides}, as_node="generate_slide")
    graph.invoke(None, cfg(args.thread_id))
    report(graph, args.thread_id)


def cmd_skip(args) -> None:
    """放弃某一页：标记 skipped，不再提示失败。"""
    graph, store = get_graph(), get_store()
    snap, _ = pending_interrupts(graph, args.thread_id)
    slides = dict(snap.values["slides"])
    page = dict(slides[str(args.page)])
    if page.get("status") != "failed":
        print("只有 failed 的页可以跳过")
        return
    page["status"] = "skipped"
    slides[str(args.page)] = page
    deck = store.get_deck(snap.values["deck_id"])
    slide = deck.slide(args.page)
    slide.status = "skipped"
    store.save_slide(deck.deck_id, slide)          # 业务库同步
    graph.update_state(cfg(args.thread_id), {"slides": slides})
    print(f">>> 第 {args.page} 页标记为 skipped，不再重试；导出前应提示用户这页“待补充”")
```

跑一下重试（这次不给故障注入，模型恢复正常）：

```text
$ SLIDECRAFT_MOCK=1 python -m slidecraft.cli retry job-deck-9c41bb 5
>>> 重试第 5 页（其余 5 页不动）
    [mock-llm] task=slide
[generate_slide] 第 5 页（revision=1）
    第 5 页完成：layout=bullets，要点 3 条
[finalize] 状态 = generated
流程结束 | 图状态：generated | next=()
```

只打印了第 5 页。第 1、2、3、4、6 页一行都没动，**既没重新调模型，也没重写数据库**。

两个命令的差别要说清楚：

| 操作 | 页面状态变化 | 会调模型吗 | 适用 |
| --- | --- | --- | --- |
| `retry` | `failed` → `pending` → 生成后 `generated` | 会 | 服务恢复了、问题修了，想把它补上 |
| `skip` | `failed` → `skipped` | 不会 | 人工判断这页没救了/不需要了 |

`skip` 之后，`finalize` 不会再把稿子标成 `generated_with_errors`（因为它只看 `failed`），`export` 时可以把 `skipped` 的页输出成一张"待补充"占位页，免得整份稿子缺一页。生产里更稳妥的做法是：**在导出前提醒用户"还有 N 页待补充"**，让人决定是"先导出"还是"再等等"。

## 二、局部修改：只重跑第 3 页

这是整个项目里最能体现"持久化 + 幂等 + 局部重做"价值的场景：用户说"把第 3 页改成对比表格"，我们**只重跑第 3 页**，其他 5 页原样保留，导出的 PPTX 也只替换第 3 页。

### 实现思路

一张页面要重新生成，需要三样东西同时成立：

1. 它的状态被改回 `pending`，这样 `first_pending` 才会找到它；
2. 它的 `instruction` 记下"改成对比表格"，`revision` 加 1 —— 这两个决定了新的幂等键，保证**不会命中旧缓存**，而是真的重新生成；
3. 图知道"下一步该跑 `generate_slide`"—— 靠 `update_state(..., as_node="generate_slide")`。

```python
# 追加到 cli.py
from .domain import ReviewPolicy      # 7.2 里的领域服务


def cmd_edit(args) -> None:
    graph, store = get_graph(), get_store()
    snap, pending = pending_interrupts(graph, args.thread_id)
    if pending:
        print("任务还在等审核，先审完再说")
        return

    deck = store.get_deck(snap.values["deck_id"])
    if not ReviewPolicy.can_edit_slide(deck, args.page):       # 领域规则把关
        print(f"第 {args.page} 页当前不可修改（稿子 {deck.status} / 页面 {deck.slide(args.page).status}）")
        return

    slides = dict(snap.values["slides"])
    page = dict(slides[str(args.page)])
    page.update({
        "status": "pending",
        "error": "",
        "instruction": args.instruction,
        "revision": int(page.get("revision", 1)) + 1,
    })
    slides[str(args.page)] = page
    print(f">>> 局部修改第 {args.page} 页（revision → {page['revision']}）：{args.instruction}")

    graph.update_state(cfg(args.thread_id), {"slides": slides}, as_node="generate_slide")
    graph.invoke(None, cfg(args.thread_id))
    report(graph, args.thread_id)
```

然后在 `argparse` 里注册三个新子命令：

```python
    p_retry = sub.add_parser("retry", help="重试某一页失败页")
    p_retry.add_argument("thread_id"); p_retry.add_argument("page", type=int)
    p_retry.set_defaults(func=cmd_retry)

    p_skip = sub.add_parser("skip", help="跳过某一页失败页")
    p_skip.add_argument("thread_id"); p_skip.add_argument("page", type=int)
    p_skip.set_defaults(func=cmd_skip)

    p_edit = sub.add_parser("edit", help="局部修改某一页")
    p_edit.add_argument("thread_id"); p_edit.add_argument("page", type=int)
    p_edit.add_argument("instruction")
    p_edit.set_defaults(func=cmd_edit)
```

### 跑一遍

```text
$ SLIDECRAFT_MOCK=1 python -m slidecraft.cli edit job-deck-3fa2c1 3 "把第 3 页改成对比表格"
>>> 局部修改第 3 页（revision → 2）：把第 3 页改成对比表格
    [mock-llm] task=slide
[generate_slide] 第 3 页（revision=2）
    第 3 页完成：layout=comparison，要点 0 条
[finalize] 状态 = generated
流程结束 | 图状态：generated | next=()
```

查一下库，能看到这一页的"履历"：

```text
$ sqlite3 data/slidecraft.db "select idx, revision, layout, status, instruction from slides where idx=3;"
3|2|comparison|generated|把第 3 页改成对比表格
```

再看其它页，`revision` 还是 1，`updated_at` 没变——**一次只动一页**。

### 几个为什么

**为什么 `instruction` 和 `revision` 都要改？**

`revision` 是给人看的版本号，`instruction` 是给模型的要求，两个都会进幂等键：

```python
key = make_idempotency_key(deck.deck_id, idx, revision, item.title, item.slide_type, instruction)
```

如果只改状态不改版本，键和上一次一样，`get_or_compute` 会直接从 `llm_cache` 把旧内容捞出来——用户会看到"改了跟没改一样"。这是 7.5 里"坑四"的现场版。

**为什么用 `as_node="generate_slide"`，而不是 `"finalize"` 或默认？**

`as_node` 决定"这次更新算哪个节点写的"，图从那个节点的**出边**继续。`generate_slide` 的出边是条件边 `route_after_slide`：找第一张 `pending` 的页 → 找到了就回去生成，找不到就去 `finalize`。这正是我们要的。用默认值的话，图会认为更新来自最后写状态的 `finalize`，而 `finalize` 的下一步是 END，什么都不会发生。

**为什么还要 `ReviewPolicy.can_edit_slide` 这一道关？**

`cmd_edit` 是可以被前端按钮直接触发的，不能假设调用方守规矩。规则 7.2 已经写好了：审核中、草稿、已驳回的稿子不许改页；只有 `generated` / `failed` 的页可以改。你看，**领域规则不依赖图、不依赖模型，却能在每个入口把关**，这就是先建模的好处。

**改完之后，大纲里的标题要不要跟着改？**

咱们的实现里，局部修改改的是**这一页的内容**，标题仍取自大纲（`generate_slide` 里 `title=item.title`）。如果用户想改标题，应该是 `revise` 大纲，或者以后扩展一个 `--set-title` 参数。别在一个命令里干两件会破坏一致性的事（改标题要动大纲版本、要重置所有页）。

## 三、版本管理：三种"版本"别搞混

项目里同时存在三种版本号，各有各的用途，咱们摆一张表说清楚：

| 版本 | 存在哪 | 什么时候变 | 用途 |
| --- | --- | --- | --- |
| 大纲版本 `outline_version` | `Outline.version`，存 `decks.outline_version` 和状态里 | 审核改一次大纲 +1 | 区分"审的是哪版大纲"；revision 里也能对应上 |
| 页面版本 `revision` | `Slide.revision`，存 `slides.revision` | 局部修改 / 重做一页时 +1 | 进幂等键，避免命中旧缓存；给人看"这页改到第几版了" |
| 存档版本 `checkpoint_id` | checkpointer 里每条快照 | 每个超步自动生成 | 恢复、回放、排查"当时状态是什么" |

版本管理上有三条实践建议：

1. **导出的文件名带版本**。`out/{deck_id}_v{page_max_revision}.pptx` 或者干脆带时间戳，别覆盖上一次的导出。用户说"昨天那版挺好，今天怎么改没了"的时候，你还能交得出来。
2. **不删业务表历史**。`slides` 表只保留最新内容就够了（咱们就是这么做的），因为"旧版本内容"可以通过 checkpoint 的历史 + `llm_cache` 找回；如果业务上需要"查看历史版本"，那要另建 `slide_versions` 表存快照，那是另一个需求，别和 checkpoint 混。
3. **大改动走大纲，小改动走单页**。改 3 页以上的标题，用 `revise` 重新审大纲（所有页作废重来，一致性好）；改 1 页的内容，用 `edit`（便宜、快）。这个路由规则要写进产品文档，不然用户会问"为什么我改了标题，第 5 页的内容也变了"。

## 四、正式版 PPTX 导出

7.6 的导出只有"标题 + 要点"，白底黑字，表格根本没处理。现在写完整版：封面、主题色、色条、标题、要点、表格、大字观点页、备注、页码。

```python
# slidecraft/exporter.py（完整版）
from __future__ import annotations

import os

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
from pptx.util import Inches, Pt

from .domain import SlideLayout

THEMES = {
    "ocean": {
        "primary": RGBColor(0x0B, 0x3D, 0x91), "accent": RGBColor(0x1E, 0x88, 0xE5),
        "text": RGBColor(0x1F, 0x29, 0x37), "muted": RGBColor(0x6B, 0x72, 0x80),
        "stripe": RGBColor(0xE8, 0xF1, 0xFB),
    },
    "forest": {
        "primary": RGBColor(0x1B, 0x5E, 0x20), "accent": RGBColor(0x43, 0xA0, 0x47),
        "text": RGBColor(0x1B, 0x1B, 0x1B), "muted": RGBColor(0x75, 0x75, 0x75),
        "stripe": RGBColor(0xE8, 0xF5, 0xE9),
    },
}

W, H = Inches(13.333), Inches(7.5)
MARGIN = Inches(0.8)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)


def _textframe(slide, left, top, width, height):
    box = slide.shapes.add_textbox(left, top, width, height)
    box.text_frame.word_wrap = True
    return box.text_frame


def _write(paragraph, text, *, size, color, bold=False):
    run = paragraph.add_run()
    run.text = text
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = color


def _title(page, text, theme) -> None:
    bar = page.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, W, Inches(0.16))
    bar.fill.solid(); bar.fill.fore_color.rgb = theme["accent"]; bar.line.fill.background()
    tf = _textframe(page, MARGIN, Inches(0.35), W - 2 * MARGIN, Inches(0.9))
    _write(tf.paragraphs[0], text, size=30, color=theme["primary"], bold=True)


def _bullets(page, bullets, theme) -> None:
    tf = _textframe(page, MARGIN, Inches(1.6), W - 2 * MARGIN, Inches(5.0))
    for i, bullet in enumerate(bullets):
        para = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        para.space_after = Pt(14)
        _write(para, "▍ ", size=20, color=theme["accent"], bold=True)
        _write(para, bullet, size=20, color=theme["text"])


def _statement(page, bullets, theme) -> None:
    tf = _textframe(page, Inches(1.4), Inches(2.6), W - Inches(2.8), Inches(2.4))
    tf.vertical_anchor = MSO_ANCHOR.MIDDLE
    para = tf.paragraphs[0]
    para.alignment = PP_ALIGN.CENTER
    _write(para, bullets[0] if bullets else "", size=36, color=theme["primary"], bold=True)


def _table(page, data, theme) -> None:
    headers, rows = data["headers"], data.get("rows", [])
    shape = page.shapes.add_table(len(rows) + 1, len(headers), MARGIN, Inches(1.7),
                                  W - 2 * MARGIN, Inches(0.6) * (len(rows) + 1))
    table = shape.table
    for c, text in enumerate(headers):
        cell = table.cell(0, c)
        cell.text = text
        cell.fill.solid(); cell.fill.fore_color.rgb = theme["primary"]
        for para in cell.text_frame.paragraphs:
            for run in para.runs:
                run.font.size = Pt(16); run.font.bold = True; run.font.color.rgb = WHITE
    for r, row in enumerate(rows, start=1):
        for c in range(len(headers)):
            cell = table.cell(r, c)
            cell.text = str(row[c]) if c < len(row) else ""
            cell.fill.solid()
            cell.fill.fore_color.rgb = theme["stripe"] if r % 2 == 0 else WHITE
            for para in cell.text_frame.paragraphs:
                for run in para.runs:
                    run.font.size = Pt(14); run.font.color.rgb = theme["text"]


def export_pptx(deck, path: str, theme_name: str = "ocean") -> str:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    theme = THEMES.get(theme_name, THEMES["ocean"])
    prs = Presentation()
    prs.slide_width, prs.slide_height = W, H
    blank = prs.slide_layouts[6]          # 空白版式：全部元素自己画，跨模板一致

    # 封面
    cover = prs.slides.add_slide(blank)
    band = cover.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, W, Inches(2.2))
    band.fill.solid(); band.fill.fore_color.rgb = theme["primary"]; band.line.fill.background()
    tf = _textframe(cover, MARGIN, Inches(3.1), W - 2 * MARGIN, Inches(1.3))
    _write(tf.paragraphs[0], deck.topic, size=40, color=theme["primary"], bold=True)
    tf2 = _textframe(cover, MARGIN, Inches(4.5), W - 2 * MARGIN, Inches(0.6))
    _write(tf2.paragraphs[0], f"面向：{deck.audience}", size=20, color=theme["muted"])

    for slide in deck.slides:
        page = prs.slides.add_slide(blank)
        _title(page, slide.title, theme)
        if slide.layout == SlideLayout.COMPARISON.value and slide.table:
            _table(page, slide.table, theme)
        elif slide.layout == SlideLayout.STATEMENT.value:
            _statement(page, slide.bullets, theme)
        else:
            _bullets(page, slide.bullets, theme)

        tf_page = _textframe(page, W - Inches(1.4), H - Inches(0.6), Inches(0.8), Inches(0.4))
        para = tf_page.paragraphs[0]; para.alignment = PP_ALIGN.RIGHT
        _write(para, f"{slide.index} / {len(deck.slides)}", size=12, color=theme["muted"])

        if slide.notes:                                   # 演讲备注
            page.notes_slide.notes_text_frame.text = slide.notes

    prs.save(path)
    return path
```

`cli.py` 里的导出命令：

```python
def cmd_export(args) -> None:
    graph, store = get_graph(), get_store()
    snap, pending = pending_interrupts(graph, args.thread_id)
    if not snap.values:
        print("找不到这个 thread")
        return
    deck = store.get_deck(snap.values["deck_id"])
    path = args.output or f"out/{deck.deck_id}.pptx"
    export_pptx(deck, path, theme_name=args.theme)
    print(f"已导出：{path}（{len(deck.slides)} 页）")
    if not pending and deck.state in (DeckStatus.GENERATED, DeckStatus.GENERATED_WITH_ERRORS):
        deck.transition_to(DeckStatus.EXPORTED)
        store.save_deck(deck)
        graph.update_state(cfg(args.thread_id), {"status": deck.status})
```

```text
$ SLIDECRAFT_MOCK=1 python -m slidecraft.cli export job-deck-3fa2c1 --theme ocean
已导出：out/deck-3fa2c1.pptx（6 页）
```

（`--theme` 是给 `export` 子命令新加的选项：`p_export.add_argument("--theme", default="ocean")`。）

导出的 PPTX 一共 7 页：1 页封面 + 6 页内容。第 3 页应该是"顶部蓝色色条 + 深蓝标题 + 深蓝表头、浅蓝隔行、白字/深色字的三行三列表格"，右下角有 `3 / 6`，打开"视图 → 备注页"或演讲者视图能看到备注。

PS：导出是**只读的渲染**，不改任何页面内容；它和"生成"是两条独立的路。所以你可以随时重新导出（换主题、换文件路径），不会触发任何模型调用。导出成功后把状态迁到 `exported` 只是记录"这份稿子交付过了"。

## 五、验收用例

项目做到最后，拿这张表一条一条点一遍，比"我觉得能跑"靠谱得多：

| # | 用例 | 操作 | 期望结果 |
| --- | --- | --- | --- |
| 1 | 新建任务停在审核 | `new "X" --pages 6` | 返回 `thread_id`；打印 v1 大纲；`show` 显示 `next=('review_outline',)` |
| 2 | 审核时改标题并通过 | `approve id --set-title "2=新标题"` | 直接生成 6 页；第 2 页标题与内容用的是新标题；大纲版本为 2 |
| 3 | 改了还要再审 | `revise id --set-title "4=新标题"` | 仍是等待审核，版本 +1；再次 `approve` 才生成 |
| 4 | 驳回 | `reject id --comment "重想"` | 状态 `rejected`，`next=()`，不再生成任何页 |
| 5 | 关进程重启 | `new` 后关终端，新终端 `show` | 状态、`next`、待审核大纲与关闭前一致；`approve` 可继续 |
| 6 | 生成中被掐断 | 生成到第 3 页时 Ctrl+C，`resume` | 已生成的页不重跑；从第 3 页继续；缓存命中的页不调模型 |
| 7 | 单页失败 | `SLIDECRAFT_FAIL_PAGES=5` 跑生成 | 第 5 页 `failed`、其余正常、状态 `generated_with_errors`；`retry 5` 只重跑第 5 页 |
| 8 | 跳过失败页 | 对 failed 页 `skip` | 状态变 `skipped`，不调模型；导出时该页输出占位 |
| 9 | 局部修改 | `edit id 3 "把第 3 页改成对比表格"` | 只出现第 3 页的生成日志；`revision=2`、`layout=comparison`；其它页不变 |
| 10 | 重复提交 | 对同一 thread 连续 `approve` 两次 | 第二次提示"没有等待审核的中断"，不重复生成 |
| 11 | 导出 | `export id` | 页数 = 1 + N；第 3 页是表格；备注存在；页码 `i / N` |
| 12 | 非法局部修改 | 对 `rejected` 稿子 `edit` | 被 `ReviewPolicy` 拦截，提示当前不可修改 |

用例 6、7、9 是这章的核心价值所在，面试和答辩时演示这三条，比讲十页 PPT 都管用。

## 六、生产化：从"能演示"到"能值班"

本地 SQLite + CLI 就够了。真上线要动这些地方：

### 1. 队列与执行模型

```text
 浏览器/客户端
     │  POST /decks（提交审核答复 / 局部修改请求）
     ▼
 ┌──────────────┐   写 jobs 表（status=queued）     ┌──────────────┐
 │ API 服务      │──────────────────────────────────▶│ Redis / SQS  │
 │ 无状态        │◀──────── 查询状态（get_state） ────│  queue       │
 └──────────────┘                                   └──────┬───────┘
                                                           │ 消费
                                                    ┌──────▼───────┐
                                                    │ Worker 池     │
                                                    │ 每个任务：     │
                                                    │  抢锁 → 加载图 │
                                                    │  → invoke/resume│
                                                    │  → 更新 jobs  │
                                                    └──────────────┘
```

- **API 只负责提交和查询**，不在请求里同步跑完整份稿子（7.7 坑五）；
- **队列消息里只放 `thread_id` 和动作**（approve / resume / edit），消费时再去 `get_state` 判断当前到底该 resume 还是续跑，避免"消息里的动作"和"图的真实状态"打架；
- Worker 执行前**抢锁**（`UPDATE jobs SET status='running' WHERE thread_id=? AND status IN ('queued','idle')`，影响 1 行才执行），保证同一 thread 串行。

### 2. 并发

- 不同 `thread` 可以并行：`PostgresSaver` + worker 池；
- 同一 `thread` 绝对串行：数据库抢占或 Redis 锁，锁的过期时间要大于单节点最长耗时（否则锁过期后两个执行同时跑）；
- 模型 QPS 有配额的话，按"每份稿子最多同时 1 页在生成 + 全局并发上限"来控制；不要指望模型服务替你排队。

### 3. 监控指标

| 指标 | 怎么算 | 看什么 |
| --- | --- | --- |
| 任务成功率 | `generated` / 全部任务 | 整体健康度 |
| 含失败页的任务占比 | `generated_with_errors` / 全部 | 模型稳定性 |
| 单页重试率 / 失败率 | `attempts > 1` 的页 / 总页数 | 提示词或模型的问题 |
| 审核首次通过率 | 一次 approve 的 / 总审核数 | 大纲质量 |
| 审核等待时长 | `approve` 时间 − 提交审核时间 | 流程瓶颈（常常是人的问题） |
| 单页 P50 / P95 耗时 | 节点耗时打点 | 超时阈值定多少合适 |
| 每份稿子成本 | 缓存未命中的调用数 × 单价 | 定价和预算 |
| 缓存命中率 | 命中 / 总页生成 | 重试和幂等是否有效 |

打点的时候带上 `thread_id`、`deck_id`、`page`，日志一条线串起来；LangSmith 之类的可观测平台可以直接接，但哪怕没有，三个字段的日志也够查问题了。

### 4. 成本

- **分档用模型**：大纲决定整份稿子的质量，用强一点的模型；单页内容是"填空"，用便宜的模型完全够；改错别字这种局部修改，甚至可以用更小的模型。
- **控制上下文**：`build_slide_prompt` 里只放"整份大纲标题 + 本页要点"，不要把前 5 页全文都塞进去。页数一多，token 是线性涨的。
- **缓存**：`llm_cache` 是省钱大头；重试、重放、局部修改不命中旧缓存的设计，也保证了不会拿到过期结果。
- **限制输出**：`max_tokens` 给每页一个上限（比如 800），防止模型写小作文。
- **批量错峰**：早上九点大家一起来生成 PPT，429 和超时会明显变多，重试退避和队列削峰都要有。

### 5. 安全与合规

- 审核接口要鉴权：谁能审哪类稿子、能不能一票通过（比如财务类稿子必须两人审，那是 `ReviewPolicy` 里加一条规则的事）；
- 模型输入里不要塞用户隐私、密钥、未公开的财务数据（除非你确认过服务商的数据条款）；
- 导出文件按 `deck_id` 做权限隔离，下载链接有效期；
- prompt 版本化：`OUTLINE_SYSTEM`、`SLIDE_SYSTEM` 放到配置文件或常量模块里，改动要走评审，否则"上周的稿子怎么风格变了"查无可查。

## 七、常见问题

**Q：导出的 PPTX 用 PowerPoint 打开提示"发现问题需要修复"。**

基本是用了非公开 API 或者手改 XML。检查 `python-pptx` 版本（建议 1.x），别去碰 `slide._element` 这类私有属性。

**Q：第 3 页改了指令，但导出来没变。**

按顺序查三处：① 库里 `instruction` 和 `revision` 是否变了（幂等键是否刷新）；② `layout` 是否真的变成了 `comparison`（模型可能没按格式返回，被 `apply_llm_content` 降级回 bullets）；③ 导出的是不是旧文件（是不是又导了一次到别的路径）。

**Q：`edit` 完什么日志都没有。**

八成是 `update_state` 之后 `next` 没对上。检查 `as_node` 是否为 `generate_slide`；以及这一页的 `status` 是否真的改成了 `pending`（`first_pending` 只认 `pending`）。

**Q：表格太宽、字太挤。**

`add_table` 的宽度是固定的（咱们设的是整页宽减去边距），列宽平均分。列多的表格可以在 `_table` 里按内容长度调 `table.columns[c].width`，或者把字号从 14 降到 12。建议在提示词里就限制"表格 2~4 列"，从源头控制。

**Q：备注在哪看？**

PowerPoint 里"视图 → 备注页"，或者放映时的演讲者视图。`page.notes_slide.notes_text_frame.text` 写入的就是它。

**Q：`skip` 之后稿子还是 `generated_with_errors`。**

因为 `skip` 只更新了页面和状态里 `slides`，没重跑 `finalize`。这是故意的：跳过只是"这一页不做了"，整份稿子还是带着缺口。导出时按 `skipped` 输出占位页即可。

## 本节小结

- 失败续做：`generate_slide` 内部重试 3 次、耗尽后标 `failed` 继续；`retry` 把 `failed` 重置为 `pending` 并用 `as_node="generate_slide"` 续跑，只重做那一页；`skip` 标 `skipped` 不调模型。`update_state` → `as_node` → `invoke(None)` 是局部重做的通用三连。
- 局部修改：同时改 `status=pending`、`instruction`、`revision+1`，既让推进器找到它，又刷新幂等键避免命中旧缓存；入口用 `ReviewPolicy.can_edit_slide` 把关；标题仍来自大纲，改标题走大纲审核。
- 三种版本分清：大纲版本（审核改版）、页面版本（局部修改 +1，进幂等键）、存档版本（checkpoint_id，用于恢复与回放）；导出文件带版本，不一味依赖 checkpoint 当历史库。
- `exporter.py` 完整版：16:9、封面、主题色、色条、标题、要点、表格、大字观点页、备注、页码；导出是只读渲染，不触发模型调用，成功后把状态迁到 `exported`。
- 验收用例 12 条，重点是"关进程重启""生成中被掐断续跑""单页失败重试""局部修改只动一页"；生产化四件套：队列解耦、同 thread 串行、指标监控、成本与合规。
- 到这里，SlideCraft 的 F1–F7 全部点亮，第 7 章的"持久化 + 人工审核 + 部分成功 + 局部重做"有了一个完整落地的样本。下一节咱们把它转化成简历和面试里的表达。
