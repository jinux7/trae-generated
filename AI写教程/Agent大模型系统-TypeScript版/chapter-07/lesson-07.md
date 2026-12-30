# 7.7 AI 演示文稿 Agent 实战（中）：大纲审核与持久化执行
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

7.6 的直线版跑通了，但你看一眼它的缺口清单就知道，这东西还不能给人用：大纲没人审、进程一挂全丢、一页失败全盘皆输。

这一节做四件事，把 F2（大纲审核）、F4（重启续跑）点亮：

1. **包成状态图**：把 `pipeline-lite` 里的顺序代码拆成 `plan_outline`、`review_outline`、`generate_slide`、`finalize` 四个节点；
2. **接上持久化**：`compile({ checkpointer })` 里挂 `SqliteSaver`，存档放 `data/checkpoints.db`；
3. **加上人工审核**：`review_outline` 里 `interrupt()`，用 `new Command({ resume })` 回答，支持通过 / 改标题后继续审 / 驳回；
4. **每页保存进度 + 查询**：`generate_slide` 每跑一页写一次 `slides` 表并返回状态，新增 `show`（查状态）、`resume`（没审就直接续跑）两个命令。

## 升级后的图长什么样

```text
                    ┌───────────────┐
   START ──────────▶│ plan_outline  │  调模型出大纲 → 校验 → 存库 → 状态置为
                    └───────┬───────┘  outline_in_review
                            │
                            ▼
                    ┌───────────────┐    revise（改了还要再审）
              ┌────▶│ review_outline│◀──────────┐
              │     │  interrupt()   │           │
              │     └───────┬───────┘           │
              │             │ 条件边 routeAfterReview
              │      ┌──────┼───────────┐       │
              │ approve  reject      revise ─────┘
              │      │      │
              │      ▼      ▼
              │ ┌──────────┐ ┌──────────┐
              │ │ generate_│ │ finalize │──▶ END（rejected）
              │ │  slide   │ └────▲─────┘
              │ └────┬─────┘      │
              │      │ 条件边 routeAfterSlide：还有 pending 页？
              │      ├── 有 ──▶ 回到 generate_slide（下一轮只做一页）
              │      └── 没有 ─▶ finalize ──▶ END（generated / generated_with_errors）
```

四个节点，职责特别清楚：

| 节点 | 输入 | 输出（返回给状态的） | 会不会重跑 |
| --- | --- | --- | --- |
| `plan_outline` | `deck_id`、`topic`、`audience`、`page_count` | `outline`、`outline_version`、`slides`（全部 pending）、`status` | 正常只跑一次；重复跑会重新调模型（所以别把它放在循环里） |
| `review_outline` | `outline`、`outline_version` | `decision`、`status`、可能的新 `outline`/`slides` | **每次恢复都会重跑**，所以里面只能有 `interrupt()` + 校验 + 写库 |
| `generate_slide` | `slides` 里第一页 `pending` | 那一页的结果、`slides`、`status` | 每次只生成一页；失败/重启后重跑也只影响这一页 |
| `finalize` | `slides`、`decision` | 最终 `status` | 幂等，重跑只是把同样的状态再写一遍 |

看到了吗，7.1 讲的那条铁律在图上直接体现出来了：**`review_outline` 会重跑，生成就要挪到别的节点去。** 如果你图省事，把"调模型生成大纲"写在 `review_outline` 的 `interrupt()` 前面，那审核人点一次"通过"，你就得再花一次大纲的钱；点三次就再花三次。

## 先把存储补全：任务表和缓存表

7.6 的 `store.ts` 建了 `jobs` 和 `llm_cache` 两张表，但还没写方法。现在补上：

```ts
// 追加到 slidecraft/store.ts 的 Store 类里
// ---------- 任务：thread 与业务的对应关系 ----------
createJob(threadId: string, deckId: string): string {
  const jobId = `job-${deckId}`;
  this.db
    .prepare(
      `INSERT INTO jobs(job_id, deck_id, thread_id, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?)`,
    )
    .run(jobId, deckId, threadId, "running", nowIso(), nowIso());
  return jobId;
}

getJobByThread(threadId: string): Record<string, unknown> | undefined {
  return this.db.prepare("SELECT * FROM jobs WHERE thread_id = ?").get(threadId) as
    | Record<string, unknown>
    | undefined;
}

// ---------- 幂等缓存：同一个输入不重复调模型 ----------
cacheGet(key: string): Record<string, unknown> | null {
  const row = this.db
    .prepare("SELECT response_json FROM llm_cache WHERE cache_key = ?")
    .get(key) as { response_json: string } | undefined;
  return row ? (JSON.parse(row.response_json) as Record<string, unknown>) : null;
}

cacheSet(key: string, value: Record<string, unknown>): void {
  this.db
    .prepare(
      `INSERT INTO llm_cache(cache_key, response_json, created_at) VALUES (?,?,?)
       ON CONFLICT(cache_key) DO UPDATE SET response_json=excluded.response_json`,
    )
    .run(key, JSON.stringify(value), nowIso());
}

async getOrCompute(
  key: string,
  compute: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const cached = this.cacheGet(key);
  if (cached !== null) {
    return cached;
  }
  const value = await compute();
  this.cacheSet(key, value);          // 只缓存成功结果
  return value;
}
```

这里是**方法级节选**：把它们放进 7.6 那个 `Store` 类里就行（`this.db` 就是那个 `better-sqlite3` 的 `Database` 实例）。

`jobs` 表就干一件事：把 `thread_id` 和 `deck_id` 绑在一起。**所有命令都只接受 `thread_id` 这一个入口**，节点反过来用 `deck_id` 去拿聚合。这么设计，是因为 7.4 反复强调过：`thread_id` 一旦发出去就不能变，把它当对外主键，最不容易出错。

## 节点实现：`nodes.ts`

```ts
// slidecraft/nodes.ts
import { Annotation, interrupt } from "@langchain/langgraph";

import {
  applyLlmContent,
  ApprovalDecision,
  Deck,
  DeckStatus,
  DomainError,
  makeIdempotencyKey,
  Outline,
  type OutlineItem,
  type OutlineItemDict,
  Slide,
  SlideStatus,
} from "./domain";
import { chatJson, retryCall } from "./llm";
import { getStore } from "./store";

export const MAX_ATTEMPTS = 3;

export type SlideDict = ReturnType<Slide["toDict"]>;

export const DeckState = Annotation.Root({
  deck_id: Annotation<string>,
  topic: Annotation<string>,
  audience: Annotation<string>,
  page_count: Annotation<number>,
  outline: Annotation<OutlineItemDict[]>,
  outline_version: Annotation<number>,
  decision: Annotation<{ action: string; comment: string } | null>,
  slides: Annotation<Record<string, SlideDict>>,
  status: Annotation<string>,
  last_error: Annotation<string>,
});

const OUTLINE_SYSTEM = `你是资深演示文稿策划。根据主题、受众、页数生成大纲 JSON：
{"items": [{"index": 1, "title": "页标题", "key_points": ["要点1", "要点2"], "slide_type": "bullets"}]}
要求：页数与要求一致；index 从 1 连续递增；标题不超过 20 字；每页 2~4 条要点。只输出 JSON。`;

const SLIDE_SYSTEM = `你是演示文稿撰稿人。根据本页大纲写这一页 JSON：
可选 layout：bullets（bullets 为 3~5 条要点）；comparison（table 含 headers 与 rows）；
statement（bullets 只有 1 条大字观点）。同时给出 notes 作为演讲备注。只输出 JSON。`;
```

### 节点 1：`plan_outline`

```ts
export async function planOutline(state: typeof DeckState.State) {
  const store = getStore();
  const deck = store.getDeck(state.deck_id);
  if (deck === null) {
    throw new Error(`找不到稿子：${state.deck_id}`);
  }
  const user = `主题：${deck.topic}\n受众：${deck.audience}\n页数：${deck.pageCount}`;
  const data = await retryCall(
    () =>
      chatJson(OUTLINE_SYSTEM, user, {
        task: "outline",
        params: { topic: deck.topic, page_count: deck.pageCount },
      }),
    { attempts: MAX_ATTEMPTS },
  );
  const outline = Outline.fromList(data.items as Record<string, unknown>[]);   // 模型输出在这里过领域校验

  if (deck.state === DeckStatus.DRAFT) {
    deck.transitionTo(DeckStatus.OUTLINE_READY);
  }
  deck.putOutline(outline);                        // 页面全部重置为 pending
  deck.transitionTo(DeckStatus.OUTLINE_IN_REVIEW);
  store.saveDeck(deck);

  return {
    outline: outline.toList(),
    outline_version: outline.version,
    slides: Object.fromEntries(deck.slides.map((s) => [String(s.index), s.toDict()] as const)),
    status: deck.status,
    last_error: "",
  };
}
```

注意这里顺序：**先写业务库，再返回状态**。这是 7.3 里定的约定。假如返回状态之后、写 checkpoint 之前进程挂了，恢复时重跑 `plan_outline`，它读到的库状态是 `outline_in_review`（不是 DRAFT），`if (deck.state === DeckStatus.DRAFT)` 跳过，后面 `putOutline` 幂等地重设一遍，`transitionTo(DeckStatus.OUTLINE_IN_REVIEW)` 是自转移，合法。**整个节点重跑一遍没有副作用**——代价只是多调一次模型，而这会儿它还没进缓存（缓存键是页面级的），忍了；实在在意，也可以给大纲调用加个键为 `deckId:outline:rev` 的缓存。

### 节点 2：`review_outline`（本节核心）

```ts
export async function reviewOutline(state: typeof DeckState.State) {
  const store = getStore();

  // ⚠ interrupt 之前：只读 state，不发请求、不写库、不取随机数
  const outline = Outline.fromList(state.outline, state.outline_version ?? 1);
  const reply = interrupt({
    type: "outline_review",
    deck_id: state.deck_id,
    version: outline.version,
    outline: outline.toList(),
    actions: ["approve", "revise", "reject"],
    last_error: state.last_error ?? "",
  });

  // —— 以下代码只有“恢复”时才会执行到 ——
  let decision: ApprovalDecision;
  try {
    decision = ApprovalDecision.fromDict(
      (reply ?? {}) as Record<string, unknown>,
      outline,
    );
  } catch (exc) {
    if (!(exc instanceof DomainError)) throw exc;
    // 人工传了不合法的数据：不写状态，带着错误信息回到审核（靠条件边自循环）
    return { decision: { action: "revise", comment: "" }, last_error: exc.message };
  }

  const deck = store.getDeck(state.deck_id);
  if (deck === null) {
    throw new Error(`找不到稿子：${state.deck_id}`);
  }
  deck.applyDecision(decision);              // 领域规则：状态迁移、大纲换版、页面重置
  store.saveDeck(deck);

  const newOutline = deck.outline!;
  return {
    decision: { action: decision.action, comment: decision.comment },
    status: deck.status,
    outline: newOutline.toList(),
    outline_version: newOutline.version,
    slides: Object.fromEntries(deck.slides.map((s) => [String(s.index), s.toDict()] as const)),
    last_error: "",
  };
}
```

这段代码里藏了好几个前面各节的知识点，逐个点一下：

- **`interrupt()` 的 payload 里带齐前端要渲染的东西**：大纲内容、版本号、可用的动作、上次的错误。UI 不需要再查库就能画出审核页。
- **`ApprovalDecision.fromDict()` 是人工输入的守门员**：动作不认识、revise 却没带大纲、页码跳号，统统在这里变成 `DomainError`。捕获以后不是"吞掉"，而是**把状态写成一个"还要再审"的结论**，由路由送回 `review_outline`——正好是官方文档推荐的"一次节点调用只用一个 `interrupt()`、校验失败用条件边绕回"的写法。
- **`deck.applyDecision(decision)` 是领域规则的大管家**：通过 → 迁移到 `outline_approved`；改过标题的通过 → 先 `putOutline` 换新版、页面全部重置成 `pending`，再迁移；revise → 换新版但仍是 `outline_in_review`；reject → 终态。节点里一行 `if` 都没写。
- **返回的 `slides` 是整个对象的新副本**，这样后面 `generate_slide` 拿到的就是"最新大纲对应的、全部 pending 的页"。

### 路由：审核之后去哪

```ts
export function routeAfterReview(state: typeof DeckState.State): string {
  const action = state.decision?.action;
  if (action === "approve") {
    return "generate_slide";
  }
  if (action === "revise") {
    return "review_outline";
  }
  return "finalize";            // reject / 其它不明动作：去收尾
}
```

### 节点 3：`generate_slide`（每次只做一页）

```ts
function firstPending(state: typeof DeckState.State): number | null {
  const slides = state.slides ?? {};
  for (let i = 1; i <= state.page_count; i++) {
    if ((slides[String(i)]?.status ?? "pending") === "pending") {
      return i;
    }
  }
  return null;
}

function buildSlidePrompt(deck: Deck, item: OutlineItem, instruction: string): string {
  const parts = [
    `主题：${deck.topic}`,
    `受众：${deck.audience}`,
    `整份大纲：${(deck.outline?.items ?? []).map((i) => i.title).join(" / ")}`,
    `本页页码：${item.index}`,
    `本页标题：${item.title}`,
    `本页要点：${item.keyPoints.join("；")}`,
  ];
  if (instruction) {
    parts.push(`本页修改要求（最高优先级）：${instruction}`);
  }
  return parts.join("\n");
}

export async function generateSlide(state: typeof DeckState.State) {
  const store = getStore();
  const idx = firstPending(state);
  if (idx === null) {
    return {};
  }

  const slides: Record<string, SlideDict> = { ...(state.slides ?? {}) };
  const deck = store.getDeck(state.deck_id);
  if (deck === null) {
    throw new Error(`找不到稿子：${state.deck_id}`);
  }
  const resumable: DeckStatus[] = [
    DeckStatus.OUTLINE_APPROVED,
    DeckStatus.GENERATED,
    DeckStatus.GENERATED_WITH_ERRORS,
    DeckStatus.EXPORTED,
  ];
  if (resumable.includes(deck.state)) {
    deck.transitionTo(DeckStatus.GENERATING);
    store.saveDeck(deck);
  }

  const item = Outline.fromList(state.outline, state.outline_version ?? 1).items[idx - 1];
  const prev = slides[String(idx)];
  const revision = prev?.revision ?? 1;
  const instruction = prev?.instruction ?? "";
  const key = makeIdempotencyKey(
    deck.deckId, idx, revision, item.title, item.slideType, instruction,
  );

  console.log(`[generate_slide] 第 ${idx} 页（revision=${revision}）`);
  const slide = new Slide({
    index: idx,
    title: item.title,
    revision,
    instruction,
    idemKey: key,
  });
  const prompt = buildSlidePrompt(deck, item, instruction);
  try {
    const data = await store.getOrCompute(key, () =>
      retryCall(
        () =>
          chatJson(SLIDE_SYSTEM, prompt, {
            task: "slide",
            params: { index: idx, title: item.title, instruction },
          }),
        { attempts: MAX_ATTEMPTS },
      ),
    );
    applyLlmContent(slide, data);
    slide.status = SlideStatus.GENERATED;
    slide.attempts = 1;
    slide.error = "";
    console.log(`    第 ${idx} 页完成：layout=${slide.layout}，要点 ${slide.bullets.length} 条`);
  } catch (exc) {
    const name = exc instanceof Error ? exc.name : typeof exc;
    const msg = exc instanceof Error ? exc.message : String(exc);
    slide.status = SlideStatus.FAILED;
    slide.attempts = MAX_ATTEMPTS;
    slide.error = `${name}: ${msg}`.slice(0, 200);
    console.log(`    ⚠ 第 ${idx} 页失败，标记 failed：${slide.error}`);
  }

  store.saveSlide(deck.deckId, slide);           // 先写库
  slides[String(idx)] = slide.toDict();          // 再返回状态（会进 checkpoint）
  return { slides, status: deck.status, last_error: slide.error };
}

export function routeAfterSlide(state: typeof DeckState.State): string {
  return firstPending(state) !== null ? "generate_slide" : "finalize";
}
```

三个细节：

- **一页一个节点调用**，靠 `routeAfterSlide` 自循环推进。每做完一页就落一次 checkpoint，所以"生成到第 4 页服务重启"，恢复后从第 4 页开始，而不是从第 1 页。
- **失败不抛异常**，而是标记 `failed` 然后继续。这就是 7.5 讲的"可降级步骤"。`routeAfterSlide` 只找 `pending`，`failed` 不参与循环，不会死循环。
- **幂等键 + `store.getOrCompute`** 在这里接上了：节点重跑时如果这一页其实已经成功过（库里没写上、缓存写上了），直接命中缓存，不重复调模型；局部修改改了 `instruction` 或 `revision`，键变了，必然重新生成。

### 节点 4：`finalize`

```ts
export async function finalize(state: typeof DeckState.State) {
  const store = getStore();
  const deck = store.getDeck(state.deck_id);
  if (deck === null) {
    throw new Error(`找不到稿子：${state.deck_id}`);
  }
  const action = state.decision?.action;

  let status: DeckStatus;
  if (action === "reject") {
    status = DeckStatus.REJECTED;
  } else {
    if (deck.state === DeckStatus.OUTLINE_APPROVED) {
      deck.transitionTo(DeckStatus.GENERATING);
    }
    const hasFailed = Object.values(state.slides ?? {}).some(
      (v) => v.status === SlideStatus.FAILED,
    );
    status = hasFailed ? DeckStatus.GENERATED_WITH_ERRORS : DeckStatus.GENERATED;
  }

  if (deck.state !== status) {
    deck.transitionTo(status);
  }
  store.saveDeck(deck);
  console.log(`[finalize] 状态 = ${status}`);
  return { status };
}
```

## 装配：`graph.ts`

```ts
// slidecraft/graph.ts
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { END, START, StateGraph } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

import {
  DeckState,
  finalize,
  generateSlide,
  planOutline,
  reviewOutline,
  routeAfterReview,
  routeAfterSlide,
} from "./nodes";

let _graph: ReturnType<typeof buildGraph> | null = null;

export function buildGraph() {
  const builder = new StateGraph(DeckState)
    .addNode("plan_outline", planOutline)
    .addNode("review_outline", reviewOutline)
    .addNode("generate_slide", generateSlide)
    .addNode("finalize", finalize)
    .addEdge(START, "plan_outline")
    .addEdge("plan_outline", "review_outline")
    .addConditionalEdges("review_outline", routeAfterReview, {
      generate_slide: "generate_slide",
      review_outline: "review_outline",
      finalize: "finalize",
    })
    .addConditionalEdges("generate_slide", routeAfterSlide, {
      generate_slide: "generate_slide",
      finalize: "finalize",
    })
    .addEdge("finalize", END);

  mkdirSync("data", { recursive: true });
  const db = new Database(process.env.SLIDECRAFT_CHECKPOINT_DB ?? "data/checkpoints.db");
  return builder.compile({ checkpointer: new SqliteSaver(db) });
}

export function getGraph() {
  if (_graph === null) {
    _graph = buildGraph();
  }
  return _graph;
}
```

就这些。`SqliteSaver` 会自动建表，不用手动 `setup()`；CLI 每次运行是一个新进程，`getGraph()` 重新建一次图和连接，但读的是同一个 `checkpoints.db`，所以**跨进程恢复天然成立**。

## 命令行：`cli.ts`

CLI 本质就是个"审核页面"的极简版，三个动作：读状态、发 resume、续跑。

```ts
// slidecraft/cli.ts（节选核心，完整文件约 150 行）
import { randomUUID } from "node:crypto";
import { Command } from "@langchain/langgraph";

import { Deck, type OutlineItemDict } from "./domain";
import { getGraph } from "./graph";
import { getStore } from "./store";

type Graph = ReturnType<typeof getGraph>;

function cfg(threadId: string) {
  return { configurable: { thread_id: threadId } };
}

async function pendingInterrupts(graph: Graph, threadId: string) {
  const snap = await graph.getState(cfg(threadId));
  const items = snap.tasks.flatMap((task) => task.interrupts);
  return { snap, items };
}

interface ReviewPayload {
  version: number;
  outline: OutlineItemDict[];
  last_error?: string;
}

function printOutline(payload: ReviewPayload): void {
  console.log(`\n待审核大纲 v${payload.version}：`);
  for (const item of payload.outline) {
    console.log(`  ${item.index}. ${item.title}   要点：${(item.key_points ?? []).join("、")}`);
  }
  if (payload.last_error) {
    console.log(`  ⚠ 上一次审核输入有问题：${payload.last_error}`);
  }
}

async function report(graph: Graph, threadId: string): Promise<void> {
  const { snap, items } = await pendingInterrupts(graph, threadId);
  if (items.length > 0) {
    printOutline(items[0].value as ReviewPayload);
    console.log("状态：等待审核。用 approve / revise / reject 继续；现在退出也不会丢进度。");
  } else {
    console.log(`流程结束 | 图状态：${snap.values.status} | next=${JSON.stringify(snap.next)}`);
  }
}

async function cmdNew(topic: string, audience: string, pages: number): Promise<void> {
  const store = getStore();
  const deckId = `deck-${randomUUID().replace(/-/g, "").slice(0, 6)}`;
  const threadId = `job-${deckId}`;
  store.saveDeck(Deck.create(deckId, topic, audience, pages));
  store.createJob(threadId, deckId);
  console.log(`thread_id = ${threadId}    （后续命令都要带上它）`);

  const graph = getGraph();
  await graph.invoke(
    { deck_id: deckId, topic, audience, page_count: pages },
    cfg(threadId),
  );
  await report(graph, threadId);
}

async function cmdDecide(
  threadId: string,
  action: "approve" | "revise" | "reject",
  flags: { setTitle?: string[]; comment?: string },
): Promise<void> {
  const graph = getGraph();
  const { items } = await pendingInterrupts(graph, threadId);
  if (items.length === 0) {
    console.log("当前没有等待审核的中断（可能已经审过了，或者 thread_id 不对）");
    return;
  }
  if (action === "revise" && !flags.setTitle?.length) {
    console.log("revise 需要配合 --set-title 指定改哪一页");
    return;
  }

  const payload = items[0].value as ReviewPayload;
  const resume: Record<string, unknown> = { action, comment: flags.comment ?? "" };
  const changed: number[] = [];
  if (flags.setTitle?.length) {
    const outline = payload.outline.map((item) => ({ ...item }));
    for (const expr of flags.setTitle) {
      const idxStr = expr.slice(0, expr.indexOf("="));
      const title = expr.slice(expr.indexOf("=") + 1);
      outline[Number(idxStr) - 1].title = title.trim();
      changed.push(Number(idxStr));
    }
    resume.outline = outline;
  }

  const label: Record<string, string> = {
    approve: "通过",
    revise: "修改后继续审核",
    reject: "驳回",
  };
  console.log(`>>> ${label[action]}` + (changed.length > 0 ? `（改了第 ${changed.join("、")} 页标题）` : ""));
  await graph.invoke(new Command({ resume }), cfg(threadId));
  await report(graph, threadId);
}

async function cmdResume(threadId: string): Promise<void> {
  const graph = getGraph();
  const { snap, items } = await pendingInterrupts(graph, threadId);
  if (items.length > 0) {
    console.log("任务在等审核，请用 approve / revise / reject，而不是 resume");
    return;
  }
  if (snap.next.length === 0) {
    console.log(`没有未完成的工作（当前状态 ${snap.values.status}）`);
    return;
  }
  console.log(`>>> 从断点继续：next=${JSON.stringify(snap.next)}`);
  await graph.invoke(null, cfg(threadId));
  await report(graph, threadId);
}
```

`show` 和 `export` 两个命令更简单，读状态、打印、导出，这里就不贴完整代码了；要点是：**`show` 只调用 `getState`，绝对不 `invoke`**，所以它可以被前端反复轮询。

## 演示一：审核、关进程、重启继续

先启动任务：

```text
$ SLIDECRAFT_MOCK=1 npx tsx slidecraft/cli.ts new "企业 Agent 落地" --audience "技术管理者" --pages 6
thread_id = job-deck-3fa2c1    （后续命令都要带上它）
    [mock-llm] task=outline

待审核大纲 v1：
  1. 企业 Agent 落地：为什么   要点：要点 1-1、要点 1-2
  2. 企业 Agent 落地：怎么做   要点：要点 2-1、要点 2-2
  3. 企业 Agent 落地：案例   要点：要点 3-1、要点 3-2
  4. 企业 Agent 落地：常见误区   要点：要点 4-1、要点 4-2
  5. 企业 Agent 落地：落地路径   要点：要点 5-1、要点 5-2
  6. 企业 Agent 落地：工具选型   要点：要点 6-1、要点 6-2
状态：等待审核。用 approve / revise / reject 继续；现在退出也不会丢进度。
```

**现在把终端直接关掉。** 没有关系，图早就返回了，进度在 `data/checkpoints.db` 和 `data/slidecraft.db` 里。

第二天上班，换个新终端，先查：

```text
$ npx tsx slidecraft/cli.ts show job-deck-3fa2c1
deck       = deck-3fa2c1
业务状态    = outline_in_review | 大纲 v1 | 共 6 页
图 next    = [ 'review_outline' ]
已生成页    = [] | 失败页 = []
等待审核    = v1（6 页）
```

`show` 里能看到三层信息：业务库里的稿子状态、checkpoint 里的下一步、正在等的中断。这三样对得上，说明一切正常。

审核人说："第 2 页标题太笼统，改成三个真实落地场景，通过。"一条命令搞定：

```text
$ npx tsx slidecraft/cli.ts approve job-deck-3fa2c1 --set-title "2=三个真实落地场景"
>>> 通过（改了第 2 页标题）
    [mock-llm] task=slide
[generate_slide] 第 1 页（revision=1）
    第 1 页完成：layout=bullets，要点 3 条
    [mock-llm] task=slide
[generate_slide] 第 2 页（revision=1）
    第 2 页完成：layout=bullets，要点 3 条
...（第 3~6 页同理）...
[finalize] 状态 = generated
流程结束 | 图状态：generated | next=[]
```

`approve --set-title` 发给图的是这样一个 resume 值：

```ts
// approve --set-title 最后构造出来的 resume 值
const resume = {
  action: "approve",
  outline: [
    { index: 1, title: "企业 Agent 落地：为什么", key_points: ["要点 1-1", "要点 1-2"] },
    { index: 2, title: "三个真实落地场景", key_points: ["要点 2-1", "要点 2-2"] },
    // ... 其余页原样带上
  ],
};
await graph.invoke(new Command({ resume }), config);
```

`review_outline` 恢复后，`ApprovalDecision.fromDict` 发现"通过了但带了改过的大纲"，于是 `decision.outline = Outline.fromList(..., 2)`（版本号 2）；`deck.applyDecision` 里 `putOutline` 把第 2 页标题换掉、所有页重置 `pending`，再迁到 `outline_approved`。后面的 `generate_slide` 拿到的第 2 页标题已经是新标题——你可以看一下生成日志里第 2 页的要点：`三个真实落地场景 — 要点 1`（mock 用标题拼的）。**审核人的修改，真的流到了生成阶段。**

## 演示二：改了还要再审（revise 循环）

如果审核人说"标题先改，但我要再看看整版"，用 `revise`：

```text
$ npx tsx slidecraft/cli.ts revise job-deck-3fa2c1 --set-title "4=成本与风险"
>>> 修改后继续审核（改了第 4 页标题）

待审核大纲 v2：
  1. 企业 Agent 落地：为什么   要点：...
  2. 企业 Agent 落地：怎么做   要点：...
  3. 企业 Agent 落地：案例   要点：...
  4. 成本与风险   要点：...
  5. 企业 Agent 落地：落地路径   要点：...
  6. 企业 Agent 落地：工具选型   要点：...
状态：等待审核。用 approve / revise / reject 继续；现在退出也不会丢进度。
```

v1 变成了 v2，第 4 页标题已改，任务仍然停在审核。这时候再 `approve` 就往下走了。走的是 `review_outline` → 条件边 `revise` → `review_outline` 自循环，节点里**仍然只有一个 `interrupt()` 调用**，这是 7.4 说的正确姿势。

顺便看看历史快照，你会看到每一次"审/改/重跑"都留了痕：

```text
$ npx tsx -e "import { getGraph } from './slidecraft/graph'; const g = getGraph(); for await (const s of g.getStateHistory({ configurable: { thread_id: 'job-deck-3fa2c1' } }, { limit: 8 })) console.log(s.metadata?.step, s.metadata?.source, JSON.stringify(s.next), s.values.outline_version);"
```

输出形态大致是这样的（从新到旧，`step` 是超步计数器，具体数字随流程长短变化）：

```text
step  source  next                   大纲版本
9     loop    []                     2        ← 生成完、finalize 之后
8     loop    [ 'finalize' ]         2
7     loop    [ 'generate_slide' ]   2
...
4     loop    [ 'review_outline' ]   2        ← revise 之后，再次停在审核
3     loop    [ 'review_outline' ]   1
2     loop    [ 'review_outline' ]   1
1     loop    [ 'review_outline' ]   1
0     input   [ 'plan_outline' ]     undefined
-1    input   [ '__start__' ]        undefined
```

`source` 那一列特别有用：`input` 是用户输入触发的，`loop` 是节点跑出来的，`update` 是人工 `updateState` 打的补丁（演示里 `export` 之后会多一条）。查"这版大纲到底是谁在什么时候改的"，看历史就够了。

## 演示三：生成到一半被掐断

生成不是一瞬间的事，6 页真模型大概要一分钟。假如在第 3 页生成时服务被重启（或者你按了 Ctrl+C），checkpoint 停在 `next=[ 'generate_slide' ]`，`slides` 里 1、2 页是 `generated`：

```text
$ npx tsx slidecraft/cli.ts resume job-deck-3fa2c1
>>> 从断点继续：next=[ 'generate_slide' ]
[generate_slide] 第 3 页（revision=1）
    第 3 页完成：layout=bullets，要点 3 条
...（第 4~6 页）...
[finalize] 状态 = generated
流程结束 | 图状态：generated | next=[]
```

第 1、2 页没有重跑，因为 `firstPending` 找到的第一页 `pending` 就是第 3 页。如果第 3 页第一次其实已经成功、只是 checkpoint 没写上（极端情况），它重跑时会命中 `llm_cache`，不花钱、不重复调模型。

## 跨进程恢复的三个前提

再回头看，演示一能成立，靠的是三件事同时做到位，缺一个都会出问题：

1. **存档介质是磁盘**：`SqliteSaver` 写 `data/checkpoints.db`，不是 `MemorySaver`。
2. **`thread_id` 是稳定的外部主键**：`new` 时生成并写进 `jobs` 表，后面每条命令都只认它。千万别在"恢复"的时候重新生成 UUID。
3. **`thread_id` 与业务 `deck_id` 绑定**：节点只靠 `state.deck_id` 操作聚合，即使多个任务并发，也不会串台。

还有一个容易忽略的前提：**`review_outline` 里用的是 `store.getDeck()` 读业务库，而不是只信 `state`**。为什么？因为 `state` 是 checkpoint 里的快照，业务库才是真相；而且 `Deck.applyDecision` 需要完整的聚合（状态、大纲版本、页面）。如果只改 `state` 不写库，7.8 的"导出"和"局部修改"读库时就看不到。

## 这一版的坑

**坑一：`review_outline` 里读 `store` 读出了"旧状态"。**

比如审核通过的时候，你在 `review_outline` 里先 `store.getDeck`，然后 `deck.applyDecision` 抛了"当前状态不在审核中"。多半是因为前一次 `approve` 已经成功执行、页面也刷新了，用户又点了一次 `approve`——第二次恢复时 `deck.state` 已经是 `outline_approved` 了。**处理办法**：在 `cmdDecide` 里已经做了"没有 pending 中断就直接返回"的前置检查；后端接口也一样，先 `getState` 看有没有 pending interrupt，没有就返回"已处理"，而不是把 resume 硬塞给图。

**坑二：把 `approve` 做成"每次都 `new Command({ resume })`"。**

如果用户连点两次，第二次图已经没有中断，`invoke(new Command({ resume }))` 会怎样？它不一定会报错，但不会得到你以为的结果。所以**接口层要做幂等**：审核记录表里同一 `review_id` 只允许处理一次，用数据库唯一约束或者 `UPDATE ... WHERE status='pending'` 的受影响行数判断。

**坑三：`plan_outline` 被重复执行把已生成的页冲掉。**

在咱们的图里，`plan_outline` 只在 START 之后跑一次，所以没事。但如果你以后加了"重新生成大纲"的功能，直接 `invoke({ deck_id: ... })` 会从 START 重跑，`putOutline` 会把所有页重置成 `pending`——这**是**你想要的（换大纲就是要全部重做），但别忘了前端提示"已有的 6 页内容会作废"。**规则层面的正确，不等于产品层面的无感。**

**坑四：`updateState` 时传了状态里没有的字段。**

我试过在 `export` 里图省事 `graph.updateState(cfg, { export_path: path })`，`export_path` 不在 `DeckState` 里，直接 `InvalidUpdateError`。要么把字段加进 `DeckState`，要么别往图里塞（导出路径属于业务表或日志，不是执行现场）。

**坑五：把审核页做成"长连接等结果"。**

后台接口调用 `invoke(new Command({ resume }))` 之后，图会一路把剩下 6 页全生成完才返回，这个 HTTP 请求可能要挂一分钟。正确做法：**审核接口只负责"提交答复"，生成交给后台任务（队列/线程），前端轮询 `show` 或者用 SSE 推进度。** 这一条 7.8 生产化还会讲。

## 本节小结

- 把直线版拆成四个节点：`plan_outline` → `review_outline`（interrupt，条件边自循环处理 revise / 校验失败）→ `generate_slide`（每次一页，条件边自循环）→ `finalize`；`compile({ checkpointer })` 时挂 `SqliteSaver` 即获得跨进程持久化。
- `review_outline` 只做"问—收—校验—写回"，生成放在别的节点；恢复时节点重跑不会重复调模型，也不会重复写坏数据。
- 审核的三种答复都走 `new Command({ resume: {...} })`：`approve`（可带 `outline` 表示改过标题）、`revise`（必须带 `outline`，换版后继续审）、`reject`（终态）；领域校验失败靠条件边绕回节点，不吞异常。
- 业务库与 checkpoint 双写顺序固定：**先写业务库、再返回状态**；`jobs` 表把 `thread_id` 和 `deck_id` 绑定，所有命令以 `thread_id` 为入口。
- 演示闭环：`new` 停在审核 → 关终端 → `show` 查状态 → `approve --set-title` 修改并生成 → `revise` 再审核 → `resume` 从被掐断的生成继续；`getStateHistory` 能看到每一步是谁触发的。
- 接口层要防重复提交（先查 pending 中断、审核记录幂等），审核接口不要同步等待整份稿子生成完。
