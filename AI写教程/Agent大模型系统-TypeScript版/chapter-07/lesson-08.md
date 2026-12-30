# 7.8 AI 演示文稿 Agent 实战（下）：失败续做、局部修改与 PPTX 导出
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

7.7 之后，SlideCraft 已经能"生成大纲 → 等审核 → 逐页生成 → 停住"，关进程重启接着跑也没问题。但离"交付"还差三块，正好对应需求方会提的三条反馈：

1. **"第 5 页一直超时，整份稿子卡在 `generated_with_errors`，我怎么办？"** —— 要有重试，也要有"确定不要这页了"的跳过；
2. **"第 3 页全是文字，给我改成对比表格。"** —— 只改这一页，别的 5 页一个字都别动，也别再花 5 页的钱；
3. **"导出来全是白底黑字，第 3 页的表格压根没导出，备注也没有。"** —— 排版要正式，内容要完整。

这一节把 F5、F6、F7 点亮，然后补上验收用例和生产化清单，整个项目就收口了。

## 一、失败续做：重试、跳过、只重做那一页

### 项目里的失败是怎么发生的

`generate_slide` 里已经写好了 7.5 的套路：`retryCall` 对可重试异常退避重试 3 次，还不行就 `status = "failed"`，记录 `error`，继续下一页。所以真实情况下的表现是：6 页里第 5 页失败了，其余 5 页正常，`finalize` 把稿子标成 `generated_with_errors`。

为了方便演示，给 `llm.ts` 的 `mock()` 加一个故障注入开关（真实模型下不需要，断网或者限流自然会触发）：

```ts
// 追加到 slidecraft/llm.ts 的 mock() 里 task === "slide" 分支的最前面
class TimeoutError extends Error {
  readonly status = 408;
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

const failingPages = (process.env.SLIDECRAFT_FAIL_PAGES ?? "").split(",").filter(Boolean);
if (failingPages.includes(String(params.index))) {
  throw new TimeoutError(`第 ${params.index} 页模型响应超时（模拟）`);
}
```

```text
$ SLIDECRAFT_MOCK=1 SLIDECRAFT_FAIL_PAGES=5 npx tsx slidecraft/cli.ts new "企业 Agent 落地" --pages 6
thread_id = job-deck-9c41bb
...（审核中断）...
$ SLIDECRAFT_MOCK=1 SLIDECRAFT_FAIL_PAGES=5 npx tsx slidecraft/cli.ts approve job-deck-9c41bb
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
流程结束 | 图状态：generated_with_errors | next=[]
```

注意：**第 5 页失败没有阻塞第 6 页**。用户现在能拿到 5 页好内容，外加一条"第 5 页失败"的明确信息。

### 重试命令

用户看完前几页，说"第 5 页再试一次"。要把图从"已完成"状态重新唤醒，还是 7.5 那个三连：改数据 → 指定 `asNode` → `invoke(null)`。

```ts
// 追加到 slidecraft/cli.ts
import type { SlideDict } from "./nodes";

async function cmdRetry(threadId: string, page: number): Promise<void> {
  const graph = getGraph();
  const { snap, items } = await pendingInterrupts(graph, threadId);
  if (items.length > 0) {
    console.log("任务还在等审核，先审完再说");
    return;
  }
  const slides: Record<string, SlideDict> = { ...(snap.values.slides ?? {}) };
  const target = slides[String(page)];
  if (!target || target.status !== "failed") {
    console.log(`只有 failed 的页需要重试，第 ${page} 页当前是 ${target?.status}`);
    return;
  }
  slides[String(page)] = { ...target, status: "pending", error: "" };
  console.log(`>>> 重试第 ${page} 页（其余 ${Object.keys(slides).length - 1} 页不动）`);
  await graph.updateState(cfg(threadId), { slides }, "generate_slide");
  await graph.invoke(null, cfg(threadId));
  await report(graph, threadId);
}

async function cmdSkip(threadId: string, page: number): Promise<void> {
  // 放弃某一页：标记 skipped，不再提示失败
  const graph = getGraph();
  const store = getStore();
  const { snap } = await pendingInterrupts(graph, threadId);
  const slides: Record<string, SlideDict> = { ...(snap.values.slides ?? {}) };
  const target = slides[String(page)];
  if (!target || target.status !== "failed") {
    console.log("只有 failed 的页可以跳过");
    return;
  }
  slides[String(page)] = { ...target, status: "skipped" };
  const deck = store.getDeck(snap.values.deck_id);
  if (deck === null) {
    console.log("找不到稿子");
    return;
  }
  const slide = deck.slide(page);
  slide.status = "skipped";
  store.saveSlide(deck.deckId, slide);          // 业务库同步
  await graph.updateState(cfg(threadId), { slides });
  console.log(`>>> 第 ${page} 页标记为 skipped，不再重试；导出前应提示用户这页“待补充”`);
}
```

跑一下重试（这次不给故障注入，模型恢复正常）：

```text
$ SLIDECRAFT_MOCK=1 npx tsx slidecraft/cli.ts retry job-deck-9c41bb 5
>>> 重试第 5 页（其余 5 页不动）
    [mock-llm] task=slide
[generate_slide] 第 5 页（revision=1）
    第 5 页完成：layout=bullets，要点 3 条
[finalize] 状态 = generated
流程结束 | 图状态：generated | next=[]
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

1. 它的状态被改回 `pending`，这样 `firstPending` 才会找到它；
2. 它的 `instruction` 记下"改成对比表格"，`revision` 加 1 —— 这两个决定了新的幂等键，保证**不会命中旧缓存**，而是真的重新生成；
3. 图知道"下一步该跑 `generate_slide`"—— 靠 `graph.updateState(cfg, { slides }, "generate_slide")` 的第三个参数 `asNode`。

```ts
// 追加到 slidecraft/cli.ts
import { ReviewPolicy } from "./domain";      // 7.2 里的领域服务

async function cmdEdit(threadId: string, page: number, instruction: string): Promise<void> {
  const graph = getGraph();
  const store = getStore();
  const { snap, items } = await pendingInterrupts(graph, threadId);
  if (items.length > 0) {
    console.log("任务还在等审核，先审完再说");
    return;
  }

  const deck = store.getDeck(snap.values.deck_id);
  if (deck === null) {
    console.log("找不到稿子");
    return;
  }
  if (!ReviewPolicy.canEditSlide(deck, page)) {       // 领域规则把关
    console.log(`第 ${page} 页当前不可修改（稿子 ${deck.status} / 页面 ${deck.slide(page).status}）`);
    return;
  }

  const slides: Record<string, SlideDict> = { ...(snap.values.slides ?? {}) };
  const target = slides[String(page)];
  slides[String(page)] = {
    ...(target as SlideDict),
    status: "pending",
    error: "",
    instruction,
    revision: (target?.revision ?? 1) + 1,
  };
  console.log(`>>> 局部修改第 ${page} 页（revision → ${slides[String(page)].revision}）：${instruction}`);

  await graph.updateState(cfg(threadId), { slides }, "generate_slide");
  await graph.invoke(null, cfg(threadId));
  await report(graph, threadId);
}
```

然后在 `parseArgs` 的选项和命令分发里加上三个新命令：

```ts
// 追加到 slidecraft/cli.ts 的 parseArgs 选项与命令分发里
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    audience: { type: "string", default: "通用受众" },
    pages: { type: "string", default: "6" },
    "set-title": { type: "string", multiple: true },
    comment: { type: "string" },
    page: { type: "string" },             // retry / skip / edit 的目标页码（必填）
    instruction: { type: "string" },      // edit 的修改指令
    theme: { type: "string", default: "ocean" },
    output: { type: "string" },
  },
});

const [command, threadId] = positionals;
switch (command) {
  case "retry":
    await cmdRetry(threadId, Number(values.page));
    break;
  case "skip":
    await cmdSkip(threadId, Number(values.page));
    break;
  case "edit":
    await cmdEdit(threadId, Number(values.page), String(values.instruction ?? ""));
    break;
}
```

### 跑一遍

```text
$ SLIDECRAFT_MOCK=1 npx tsx slidecraft/cli.ts edit job-deck-3fa2c1 3 "把第 3 页改成对比表格"
>>> 局部修改第 3 页（revision → 2）：把第 3 页改成对比表格
    [mock-llm] task=slide
[generate_slide] 第 3 页（revision=2）
    第 3 页完成：layout=comparison，要点 0 条
[finalize] 状态 = generated
流程结束 | 图状态：generated | next=[]
```

查一下库，能看到这一页的"履历"：

```text
$ npx tsx -e "import Database from 'better-sqlite3'; const db = new Database('data/slidecraft.db'); console.log(db.prepare('SELECT idx, revision, layout, status, instruction FROM slides WHERE idx = 3').all());"
[ { idx: 3, revision: 2, layout: 'comparison', status: 'generated', instruction: '把第 3 页改成对比表格' } ]
```

再看其它页，`revision` 还是 1，`updated_at` 没变——**一次只动一页**。

### 几个为什么

**为什么 `instruction` 和 `revision` 都要改？**

`revision` 是给人看的版本号，`instruction` 是给模型的要求，两个都会进幂等键：

```ts
const key = makeIdempotencyKey(
  deck.deckId, idx, revision, item.title, item.slideType, instruction,
);
```

如果只改状态不改版本，键和上一次一样，`getOrCompute` 会直接从 `llm_cache` 把旧内容捞出来——用户会看到"改了跟没改一样"。这是 7.5 里"坑四"的现场版。

**为什么用 `asNode = "generate_slide"`，而不是 `"finalize"` 或默认？**

`asNode` 决定"这次更新算哪个节点写的"，图从那个节点的**出边**继续。`generate_slide` 的出边是条件边 `routeAfterSlide`：找第一张 `pending` 的页 → 找到了就回去生成，找不到就去 `finalize`。这正是我们要的。用默认值的话，图会认为更新来自最后写状态的 `finalize`，而 `finalize` 的下一步是 END，什么都不会发生。

**为什么还要 `ReviewPolicy.canEditSlide` 这一道关？**

`cmdEdit` 是可以被前端按钮直接触发的，不能假设调用方守规矩。规则 7.2 已经写好了：审核中、草稿、已驳回的稿子不许改页；只有 `generated` / `failed` 的页可以改。你看，**领域规则不依赖图、不依赖模型，却能在每个入口把关**，这就是先建模的好处。

**改完之后，大纲里的标题要不要跟着改？**

咱们的实现里，局部修改改的是**这一页的内容**，标题仍取自大纲（`generate_slide` 里 `title: item.title`）。如果用户想改标题，应该是 `revise` 大纲，或者以后扩展一个 `--set-title` 参数。别在一个命令里干两件会破坏一致性的事（改标题要动大纲版本、要重置所有页）。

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

```ts
// slidecraft/exporter.ts（完整版）
import { mkdirSync } from "node:fs";
import path from "node:path";
import PptxGenJS from "pptxgenjs";

import { SlideLayout, type Deck, type SlideTable } from "./domain";

interface Theme {
  primary: string;
  accent: string;
  text: string;
  muted: string;
  stripe: string;
}

const THEMES: Record<string, Theme> = {
  ocean: {
    primary: "0B3D91", accent: "1E88E5", text: "1F2937", muted: "6B7280", stripe: "E8F1FB",
  },
  forest: {
    primary: "1B5E20", accent: "43A047", text: "1B1B1B", muted: "757575", stripe: "E8F5E9",
  },
};

const W = 13.333;        // 幻灯片宽（英寸），16:9
const H = 7.5;           // 幻灯片高
const MARGIN = 0.8;      // 左右边距
const WHITE = "FFFFFF";

// 一页幻灯片的类型，省得记 pptxgenjs 内部的类型名
type SlidePage = ReturnType<PptxGenJS["addSlide"]>;

function addTitle(pptx: PptxGenJS, page: SlidePage, text: string, theme: Theme): void {
  // 顶部色条：0.16 英寸高、铺满整宽的矩形，无边框
  page.addShape(pptx.ShapeType.rect, {
    x: 0, y: 0, w: W, h: 0.16,
    fill: { color: theme.accent },
    line: { color: theme.accent, width: 0 },
  });
  page.addText(text, {
    x: MARGIN, y: 0.35, w: W - 2 * MARGIN, h: 0.9,
    fontSize: 30, bold: true, color: theme.primary,
  });
}

function addBullets(page: SlidePage, bullets: string[], theme: Theme): void {
  const runs = bullets.map((bullet) => ({
    text: bullet,
    options: {
      bullet: { code: "25AE" },        // ▍ 做项目符号
      fontSize: 20,
      color: theme.text,
      paraSpaceAfter: 14,              // 段后 14 磅，行间不挤
      breakLine: true,
    },
  }));
  page.addText(runs, { x: MARGIN, y: 1.6, w: W - 2 * MARGIN, h: 5.0 });
}

function addStatement(page: SlidePage, bullets: string[], theme: Theme): void {
  page.addText(bullets[0] ?? "", {
    x: 1.4, y: 2.6, w: W - 2.8, h: 2.4,
    fontSize: 36, bold: true, color: theme.primary,
    align: "center", valign: "middle",   // 水平居中 + 垂直居中
  });
}

function addTable(page: SlidePage, table: SlideTable, theme: Theme): void {
  const { headers, rows } = table;
  const tableRows = [
    // 表头行：深色底 + 白色粗体
    headers.map((text) => ({
      text,
      options: {
        fill: { color: theme.primary },
        color: WHITE,
        bold: true,
        fontSize: 16,
        align: "center",
      },
    })),
    // 数据行：隔行浅色底（斑马纹），字色用正文色
    ...rows.map((row, r) =>
      headers.map((_, c) => ({
        text: row[c] ?? "",
        options: {
          fill: { color: (r + 1) % 2 === 0 ? theme.stripe : WHITE },
          color: theme.text,
          fontSize: 14,
        },
      })),
    ),
  ];

  page.addTable(tableRows, {
    x: MARGIN, y: 1.7, w: W - 2 * MARGIN,
    rowH: 0.6,                                        // 每行 0.6 英寸
    border: { type: "solid", pt: 1, color: WHITE },    // 白色细边框，视觉上做分隔
  });
}

export async function exportPptx(
  deck: Deck,
  outPath: string,
  themeName = "ocean",
): Promise<string> {
  mkdirSync(path.dirname(outPath) || ".", { recursive: true });
  const theme = THEMES[themeName] ?? THEMES.ocean;
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: "DECK_16X9", width: W, height: H });
  pptx.layout = "DECK_16X9";          // 空白版式：全部元素自己画，跨模板一致

  // 封面：顶部深色色带 + 主题 + 受众
  const cover = pptx.addSlide();
  cover.addShape(pptx.ShapeType.rect, {
    x: 0, y: 0, w: W, h: 2.2,
    fill: { color: theme.primary },
    line: { color: theme.primary, width: 0 },
  });
  cover.addText(deck.topic, {
    x: MARGIN, y: 3.1, w: W - 2 * MARGIN, h: 1.3,
    fontSize: 40, bold: true, color: theme.primary,
  });
  cover.addText(`面向：${deck.audience}`, {
    x: MARGIN, y: 4.5, w: W - 2 * MARGIN, h: 0.6,
    fontSize: 20, color: theme.muted,
  });

  for (const slide of deck.slides) {
    const page = pptx.addSlide();
    addTitle(pptx, page, slide.title, theme);
    if (slide.layout === SlideLayout.COMPARISON && slide.table) {
      addTable(page, slide.table, theme);
    } else if (slide.layout === SlideLayout.STATEMENT) {
      addStatement(page, slide.bullets, theme);
    } else {
      addBullets(page, slide.bullets, theme);
    }

    // 右下角页码：3 / 6
    page.addText(`${slide.index} / ${deck.slides.length}`, {
      x: W - 1.4, y: H - 0.6, w: 0.8, h: 0.4,
      fontSize: 12, color: theme.muted, align: "right",
    });

    if (slide.notes) {
      page.addNotes(slide.notes);        // 演讲备注
    }
  }

  await pptx.writeFile({ fileName: outPath });
  return outPath;
}
```

`cli.ts` 里的导出命令：

```ts
async function cmdExport(
  threadId: string,
  opts: { output?: string; theme?: string },
): Promise<void> {
  const graph = getGraph();
  const store = getStore();
  const { snap, items } = await pendingInterrupts(graph, threadId);
  if (snap.values.deck_id === undefined) {
    console.log("找不到这个 thread");
    return;
  }
  const deck = store.getDeck(snap.values.deck_id);
  if (deck === null) {
    console.log("找不到稿子");
    return;
  }
  const outPath = opts.output ?? `out/${deck.deckId}.pptx`;
  await exportPptx(deck, outPath, opts.theme);
  console.log(`已导出：${outPath}（${deck.slides.length} 页）`);
  if (
    items.length === 0 &&
    (deck.state === DeckStatus.GENERATED || deck.state === DeckStatus.GENERATED_WITH_ERRORS)
  ) {
    deck.transitionTo(DeckStatus.EXPORTED);
    store.saveDeck(deck);
    await graph.updateState(cfg(threadId), { status: deck.status });
  }
}
```

```text
$ SLIDECRAFT_MOCK=1 npx tsx slidecraft/cli.ts export job-deck-3fa2c1 --theme ocean
已导出：out/deck-3fa2c1.pptx（6 页）
```

（`--theme` 是给 `export` 新加的选项：`theme: { type: "string", default: "ocean" }`。）

导出的 PPTX 一共 7 页：1 页封面 + 6 页内容。第 3 页应该是"顶部蓝色色条 + 深蓝标题 + 深蓝表头、浅蓝隔行、白字/深色字的三行三列表格"，右下角有 `3 / 6`，打开"视图 → 备注页"或演讲者视图能看到备注。

PS：导出是**只读的渲染**，不改任何页面内容；它和"生成"是两条独立的路。所以你可以随时重新导出（换主题、换文件路径），不会触发任何模型调用。导出成功后把状态迁到 `exported` 只是记录"这份稿子交付过了"。

## 五、验收用例

项目做到最后，拿这张表一条一条点一遍，比"我觉得能跑"靠谱得多：

| # | 用例 | 操作 | 期望结果 |
| --- | --- | --- | --- |
| 1 | 新建任务停在审核 | `new "X" --pages 6` | 返回 `thread_id`；打印 v1 大纲；`show` 显示 `next=[ 'review_outline' ]` |
| 2 | 审核时改标题并通过 | `approve id --set-title "2=新标题"` | 直接生成 6 页；第 2 页标题与内容用的是新标题；大纲版本为 2 |
| 3 | 改了还要再审 | `revise id --set-title "4=新标题"` | 仍是等待审核，版本 +1；再次 `approve` 才生成 |
| 4 | 驳回 | `reject id --comment "重想"` | 状态 `rejected`，`next=[]`，不再生成任何页 |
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
 │ 无状态        │◀──────── 查询状态（getState） ─────│  queue       │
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
- **队列消息里只放 `thread_id` 和动作**（approve / resume / edit），消费时再去 `getState` 判断当前到底该 resume 还是续跑，避免"消息里的动作"和"图的真实状态"打架；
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
- **控制上下文**：`buildSlidePrompt` 里只放"整份大纲标题 + 本页要点"，不要把前 5 页全文都塞进去。页数一多，token 是线性涨的。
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

基本是手改过生成出来的 XML，或者用了过旧的 `pptxgenjs`。检查版本（建议 4.x，3.x 也兼容），别去碰私有属性。

**Q：第 3 页改了指令，但导出来没变。**

按顺序查三处：① 库里 `instruction` 和 `revision` 是否变了（幂等键是否刷新）；② `layout` 是否真的变成了 `comparison`（模型可能没按格式返回，被 `applyLlmContent` 降级回 bullets）；③ 导出的是不是旧文件（是不是又导了一次到别的路径）。

**Q：`edit` 完什么日志都没有。**

八成是 `updateState` 之后 `next` 没对上。检查 `asNode` 是否为 `generate_slide`；以及这一页的 `status` 是否真的改成了 `pending`（`firstPending` 只认 `pending`）。

**Q：表格太宽、字太挤。**

`addTable` 的宽度是固定的（咱们设的是整页宽减去边距），列宽默认平均分。列多的表格可以在 `addTable` 的选项里给一个 `colW` 数组（每列一个英寸宽度），或者把字号从 14 降到 12。建议在提示词里就限制"表格 2~4 列"，从源头控制。

**Q：备注在哪看？**

PowerPoint 里"视图 → 备注页"，或者放映时的演讲者视图。`page.addNotes(text)` 写入的就是它。

**Q：`skip` 之后稿子还是 `generated_with_errors`。**

因为 `skip` 只更新了页面和状态里 `slides`，没重跑 `finalize`。这是故意的：跳过只是"这一页不做了"，整份稿子还是带着缺口。导出时按 `skipped` 输出占位页即可。

## 本节小结

- 失败续做：`generate_slide` 内部重试 3 次、耗尽后标 `failed` 继续；`retry` 把 `failed` 重置为 `pending` 并用 `asNode = "generate_slide"` 续跑，只重做那一页；`skip` 标 `skipped` 不调模型。`updateState` → `asNode` → `invoke(null)` 是局部重做的通用三连。
- 局部修改：同时改 `status=pending`、`instruction`、`revision+1`，既让推进器找到它，又刷新幂等键避免命中旧缓存；入口用 `ReviewPolicy.canEditSlide` 把关；标题仍来自大纲，改标题走大纲审核。
- 三种版本分清：大纲版本（审核改版）、页面版本（局部修改 +1，进幂等键）、存档版本（checkpoint_id，用于恢复与回放）；导出文件带版本，不一味依赖 checkpoint 当历史库。
- `exporter.ts` 完整版：16:9、封面、主题色、色条、标题、要点、表格、大字观点页、备注、页码；导出是只读渲染，不触发模型调用，成功后把状态迁到 `exported`。
- 验收用例 12 条，重点是"关进程重启""生成中被掐断续跑""单页失败重试""局部修改只动一页"；生产化四件套：队列解耦、同 thread 串行、指标监控、成本与合规。
- 到这里，SlideCraft 的 F1–F7 全部点亮，第 7 章的"持久化 + 人工审核 + 部分成功 + 局部重做"有了一个完整落地的样本。下一节咱们把它转化成简历和面试里的表达。
