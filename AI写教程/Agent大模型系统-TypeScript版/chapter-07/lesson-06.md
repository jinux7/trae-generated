# 7.6 AI 演示文稿 Agent 实战（上）：项目运行与功能演示
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

前五节把工具都讲齐了：领域建模、checkpointer、interrupt/resume、失败恢复。从这节开始，咱们把它们装进一个真项目——**SlideCraft**，一个 AI 演示文稿 Agent。

这三节（7.6–7.8）的节奏是这样的：

- **7.6（本节）**：需求、演示、架构、目录，然后把"主题 → 大纲 → 3 页 → 导出 PPTX"这条直线先跑通。**这一版故意没有审核、没有持久化、没有失败恢复**，就是让你先看到成品长什么样；
- **7.7（中）**：把直线版改造成 LangGraph 图，接上 SQLite checkpointer，加上大纲人工审核、审核时改标题、关进程重启继续；
- **7.8（下）**：补上单页失败续做、只改第 3 页的局部修改、正式版 PPTX 排版、验收用例和生产化讨论。

PS：这一节会出现不少代码文件。别一上来就全部抄完，先看架构和目录，再照着"最小可运行"那一节把 `domain.ts`、`store.ts`、`llm.ts`、`exporter.ts`、`pipeline-lite.ts` 五个文件建好，跑通一遍，再回头看细节。所有代码基于 Node.js 22+（ESM）、`@langchain/langgraph` 1.x、`openai` SDK（指向 DeepSeek 的 OpenAI 兼容接口）和 `pptxgenjs`。

## 需求：先把"谁用、要什么、怎么算成功"说清楚

需求不是"做一个生成 PPT 的 AI"，这种说法没法验收。咱们按真实项目那样拆：

| 问题 | 答案 |
| --- | --- |
| 谁用？ | 市场部、解决方案售前的同学，每周要出好几版方案稿 |
| 输入什么？ | 主题（必填）、受众（选填，默认"通用受众"）、页数（3–20，默认按主题推荐 6 页） |
| 输出什么？ | 一个 `.pptx` 文件 + 一份可继续编辑的结构化内容（存在库里） |
| AI 做什么？ | 生成大纲；按大纲逐页写要点、表格、演讲备注 |
| 人做什么？ | 大纲必须人工审核；审核人可以改标题、改要点、驳回、要求重出；生成完可以对任意单页提修改意见 |
| 怎么算成功？ | 一次任务从输入到导出，用户只做"点通过"和"可选地改几个字"，全程不丢进度、不白重跑 |

功能清单（也是咱们后面验收的清单）：

| 编号 | 功能 | 在演示里对应 | 实现章节 |
| --- | --- | --- | --- |
| F1 | 输入主题/受众/页数，生成大纲 | `new` 命令 | 7.6 / 7.7 |
| F2 | 大纲人工审核：通过 / 修改后通过 / 修改后继续审 / 驳回 | `approve` / `revise` 命令 | 7.7 |
| F3 | 逐页生成，每页完成即保存进度 | `generate_slide` 节点 | 7.7 |
| F4 | 进程关掉、服务重启后从断点继续 | `show` + `approve` | 7.7 |
| F5 | 单页生成失败：重试、跳过并标记、事后单独重试 | `retry` 命令 | 7.8 |
| F6 | 单页局部修改："把第 3 页改成对比表格" | `edit` 命令 | 7.8 |
| F7 | 导出排版过的 PPTX（标题、要点、表格、备注、主题色） | `export` 命令 | 7.6 / 7.8 |

F1+F3+F7 是 7.6 的最小闭环，其余在 7.7 和 7.8 逐条点亮。

## 技术架构：别把所有东西塞进一个节点

咱们先用一张图看整体，再逐个部件解释：

```text
┌────────────────────────────────────────────────────────────────────┐
│  接口层  cli.ts（命令行）/ 未来的 Web API                            │
│    new / show / approve / revise / retry / edit / export            │
└──────────────────────────────┬─────────────────────────────────────┘
                               │ invoke / new Command({ resume }) / getState
┌──────────────────────────────▼─────────────────────────────────────┐
│  编排层  graph.ts：LangGraph 状态图 + SQLite checkpointer            │
│                                                                     │
│   START → plan_outline → review_outline ⇄（revise 自循环）            │
│                              │ approve / reject                     │
│                              ▼                                      │
│                    generate_slide ⇄（逐页循环，每次一页） → finalize → END │
└──────────────┬──────────────────────────────────┬──────────────────┘
               │ 调领域方法 / 读写业务库             │ 调模型
┌──────────────▼───────────────┐     ┌────────────▼──────────────────┐
│  领域层  domain.ts            │     │  模型层  llm.ts                │
│  Deck / Outline / Slide       │     │  DeepSeek（OpenAI 兼容）       │
│  状态机 / 审核规则 / 幂等键     │     │  重试 + 退避 + mock 模式        │
└──────────────┬───────────────┘     └───────────────────────────────┘
               │ 存取
┌──────────────▼───────────────┐     ┌───────────────────────────────┐
│  基础设施  store.ts           │     │  渲染层  exporter.ts           │
│  better-sqlite3：decks/       │     │  pptxgenjs：版式、配色、表格、    │
│  slides/jobs/llm_cache        │     │  备注、页码                     │
└──────────────────────────────┘     └───────────────────────────────┘
                      另外：LangGraph checkpoint 存在 checkpoints.db
```

这套分层你应该很熟（7.2 讲过 DDD 分层），重点看三个"分离"：

1. **编排和领域分离**：图只管"下一步跑谁"，规则全在 `domain.ts`。想测规则，不用起图；想改流程，不用动规则。
2. **两套存储分离**：业务数据在 `slidecraft.db`（`decks` / `slides` / `jobs` / `llm_cache`），执行现场在 `checkpoints.db`（checkpointer 自己管）。前者是"稿子是什么样"，后者是"流程走到哪"。
3. **内容生成和渲染分离**：模型只产出结构化内容（要点、表格、备注），排版是 `exporter.ts` 的纯函数。模型写不了漂亮的 PPT，但它能写好内容；排版交给代码，稳定、可复现、可换主题。

### 技术选型

| 选型 | 理由 |
| --- | --- |
| Node.js 22+ + TypeScript | ESM + 顶层 `await`、类型标注让领域模型自带文档；`@langchain/langgraph` 与 `pptxgenjs` 都是一等公民 |
| LangGraph 1.x | 状态图 + checkpointer + `interrupt` 一套齐全，本章的主题 |
| `@langchain/langgraph-checkpoint-sqlite` | 本地开发/演示，一个文件搞定；生产换 `@langchain/langgraph-checkpoint-postgres` |
| `openai` SDK + DeepSeek | `baseURL: "https://api.deepseek.com"`，`model: "deepseek-chat"`；用 `response_format: { type: "json_object" }` 要 JSON。换模型只改环境变量 |
| SQLite（`better-sqlite3`） | 业务表 + 缓存表，免安装；生产可换 Postgres |
| `pptxgenjs` | 纯 TypeScript 写 PPTX，版式、表格、备注都支持 |

## 目录结构与依赖

```text
slidecraft/
├── domain.ts          # 7.2 领域模型 + 7.6 的 applyLlmContent
├── store.ts           # better-sqlite3 仓储：decks / slides / jobs / llm_cache
├── llm.ts             # DeepSeek 调用、重试、mock
├── exporter.ts        # pptxgenjs 渲染
├── pipeline-lite.ts   # 7.6 直线版入口（本节跑通它）
├── nodes.ts           # 7.7 图节点
├── graph.ts           # 7.7 图装配 + checkpointer
└── cli.ts             # 7.7 命令行入口
data/                  # 运行时生成
├── slidecraft.db      # 业务库
└── checkpoints.db     # LangGraph 存档
out/                   # 导出的 pptx
```

依赖和环境：

```bash
npm install @langchain/langgraph @langchain/langgraph-checkpoint-sqlite openai dotenv pptxgenjs better-sqlite3
npm install -D tsx typescript @types/node @types/better-sqlite3
```

```bash
# .env（llm.ts 里 import "dotenv/config" 读进来；也可以直接在 shell 里 export）
export DEEPSEEK_API_KEY=sk-xxxxxxxx
export DEEPSEEK_MODEL=deepseek-chat          # 可选
export SLIDECRAFT_MOCK=0                     # 设为 1 时不调模型，用内置假数据演练
export SLIDECRAFT_DB=data/slidecraft.db      # 可选
```

Windows PowerShell 里写成 `$env:DEEPSEEK_API_KEY="sk-xxxxxxxx"` 这样的形式，或者干脆用 `.env` 文件。

`llm.ts` 里我特意留了一个 `SLIDECRAFT_MOCK=1` 的开关：没配 API Key、或者只想验证流程的时候，用它跑一遍，输出的结构跟真模型一模一样。这三节的所有示例输出，都是用 mock 模式跑出来的，你可以对照。

## 核心状态定义：图状态里到底放什么

7.2 讲过原则：**图状态只放轻量、可序列化的内容**。现在把它定下来，7.7 直接沿用：

```ts
// 7.7 里放进 slidecraft/nodes.ts；这里先认识它
import { Annotation } from "@langchain/langgraph";

import type { OutlineItemDict, Slide } from "./domain";

// 一页幻灯片在图状态里的形状，就是 Slide.toDict() 的返回值
export type SlideDict = ReturnType<Slide["toDict"]>;

export const DeckState = Annotation.Root({
  deck_id: Annotation<string>,          // 业务主键，节点靠它去 store 取 Deck 聚合
  topic: Annotation<string>,
  audience: Annotation<string>,
  page_count: Annotation<number>,
  outline: Annotation<OutlineItemDict[]>,          // Outline.toList() 的快照
  outline_version: Annotation<number>,             // 大纲版本号，审核改一次 +1
  decision: Annotation<{ action: string; comment: string } | null>,  // 这一轮审核的结论
  slides: Annotation<Record<string, SlideDict>>,   // 页码字符串 -> Slide.toDict()
  status: Annotation<string>,                      // DeckStatus 的字符串值
  last_error: Annotation<string>,                  // 最近一次失败原因，给人看
});
```

几个设计取舍解释一下：

- **为什么 `slides` 用 `Record<string, SlideDict>` 而不是数组？** key 明确，取"第 3 页"就是 `slides["3"]`，不用 `index - 1` 换算；而且节点返回时可以只改一个 key（虽然咱们的写法是复制整个对象再改，因为没挂 reducer）。
- **为什么不在状态里存 `Deck` 对象？** 领域对象不可变/受控、有方法，checkpoint 序列化它虽然多数情况能行，但跨版本升级风险大；而且状态里存副本容易和业务库不一致。状态里放的是"运行期快照"，改业务走 `store.getDeck()` → 领域方法 → `store.saveDeck()`。
- **这些字段为什么都能缺省？** `Annotation.Root` 只声明通道，不强制初值；第一次 `invoke` 只需要传 `deck_id`、`topic`、`audience`、`page_count` 四个，其余通道在节点返回之前都是 `undefined`，所以取值时要写 `state.outline_version ?? 1`。
- **`decision` 是"这一轮审核的结论"，不是"稿子当前状态"。** 稿子当前状态看 `status`，两者别混。

## 先把零件写好

### 1. `domain.ts` 补一个内容解析函数

7.2 的 `domain.ts` 里已经有 `Deck`、`Outline`、`OutlineItem`、`Slide`、`ApprovalDecision`、`ReviewPolicy`、`makeIdempotencyKey`。这里再补一个纯函数：**把模型返回的 JSON 校验后写进 `Slide`**。

```ts
// 追加到 slidecraft/domain.ts
export function applyLlmContent(slide: Slide, data: Record<string, unknown>): Slide {
  // 模型返回的 JSON 不可信：布局要校验、不合法就降级，没内容就抛错
  const layouts = Object.values(SlideLayout) as string[];
  let layout = String(data.layout ?? SlideLayout.BULLETS);
  if (!layouts.includes(layout)) {
    layout = SlideLayout.BULLETS;
  }

  const rawBullets = Array.isArray(data.bullets) ? data.bullets : [];
  let bullets = rawBullets
    .map((b) => String(b).trim())
    .filter((b) => b.length > 0)
    .slice(0, 5);

  let table: SlideTable | null = null;
  if (layout === SlideLayout.COMPARISON) {
    const raw = data.table as { headers?: unknown; rows?: unknown } | undefined;
    const headers = Array.isArray(raw?.headers) ? raw.headers : [];
    const rows = Array.isArray(raw?.rows) ? raw.rows : [];
    if (headers.length > 0 && rows.length > 0) {
      table = {
        headers: headers.map((h) => String(h)),
        rows: (rows as unknown[][]).map((row) => row.map((c) => String(c))),
      };
    } else {
      // 说要做表格却没给表格 → 降级成要点
      layout = SlideLayout.BULLETS;
    }
  }
  if (layout === SlideLayout.BULLETS && bullets.length === 0) {
    throw new DomainError("模型既没给要点也没给表格，本页内容不合法");
  }
  if (layout === SlideLayout.STATEMENT) {
    bullets = bullets.slice(0, 1);
  }

  slide.layout = layout as SlideLayout;
  slide.bullets = bullets;
  slide.table = table;
  slide.notes = String(data.notes ?? "").trim();
  slide.updatedAt = nowIso();
  return slide;
}
```

注意它做的事：不合法**不是静默忽略**，而是"能降级就降级，彻底空就抛 `DomainError`"。抛出来会被上层的重试逻辑接住（7.5 讲过，模型偶发返回空内容是常见现象，重试一次往往就好）。

### 2. `store.ts`：SQLite 仓储

```ts
// slidecraft/store.ts
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";

import {
  Deck,
  type DeckStatus,
  Outline,
  Slide,
  type SlideLayout,
  type SlideStatus,
  type SlideTable,
  nowIso,
} from "./domain";

const DEFAULT_DB = process.env.SLIDECRAFT_DB ?? "data/slidecraft.db";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS decks (
  deck_id TEXT PRIMARY KEY, topic TEXT, audience TEXT, page_count INTEGER,
  status TEXT, outline_json TEXT, outline_version INTEGER DEFAULT 0,
  created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS slides (
  deck_id TEXT, idx INTEGER, title TEXT, layout TEXT, bullets_json TEXT, table_json TEXT,
  notes TEXT, status TEXT, revision INTEGER DEFAULT 1, attempts INTEGER DEFAULT 0,
  instruction TEXT DEFAULT '', idem_key TEXT DEFAULT '', error TEXT DEFAULT '',
  updated_at TEXT, PRIMARY KEY (deck_id, idx));
CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY, deck_id TEXT, thread_id TEXT UNIQUE, status TEXT,
  created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS llm_cache (
  cache_key TEXT PRIMARY KEY, response_json TEXT, created_at TEXT);
`;

interface DeckRow {
  deck_id: string;
  topic: string;
  audience: string;
  page_count: number;
  status: string;
  outline_json: string | null;
  outline_version: number;
  created_at: string;
  updated_at: string;
}

interface SlideRow {
  deck_id: string;
  idx: number;
  title: string;
  layout: string;
  bullets_json: string;
  table_json: string | null;
  notes: string | null;
  status: string;
  revision: number;
  attempts: number;
  instruction: string | null;
  idem_key: string | null;
  error: string | null;
  updated_at: string;
}

export class Store {
  readonly dbPath: string;
  readonly db: Database.Database;

  constructor(dbPath: string = DEFAULT_DB) {
    this.dbPath = dbPath;
    mkdirSync(path.dirname(this.dbPath) || ".", { recursive: true });
    // better-sqlite3 是同步 API：没有连接池、没有 await，执行完即落盘
    this.db = new Database(this.dbPath);
    this.db.exec(SCHEMA);
  }

  // ---------- Deck 聚合 ----------
  saveDeck(deck: Deck): void {
    this.db
      .prepare(
        `INSERT INTO decks(deck_id, topic, audience, page_count, status, outline_json,
                           outline_version, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(deck_id) DO UPDATE SET status=excluded.status,
           outline_json=excluded.outline_json, outline_version=excluded.outline_version,
           updated_at=excluded.updated_at`,
      )
      .run(
        deck.deckId,
        deck.topic,
        deck.audience,
        deck.pageCount,
        deck.status,
        deck.outline ? JSON.stringify(deck.outline.toList()) : null,
        deck.outline ? deck.outline.version : 0,
        deck.createdAt,
        deck.updatedAt,
      );
    for (const slide of deck.slides) {
      this.saveSlide(deck.deckId, slide);
    }
  }

  getDeck(deckId: string): Deck | null {
    const row = this.db.prepare("SELECT * FROM decks WHERE deck_id = ?").get(deckId) as
      | DeckRow
      | undefined;
    if (row === undefined) {
      return null;
    }
    const deck = new Deck({
      deckId: row.deck_id,
      topic: row.topic,
      audience: row.audience,
      pageCount: row.page_count,
      status: row.status as DeckStatus,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
    if (row.outline_json) {
      deck.outline = Outline.fromList(
        JSON.parse(row.outline_json) as Record<string, unknown>[],
        row.outline_version,
      );
    }
    deck.slides = this.listSlides(deckId);
    return deck;
  }

  // ---------- Slide 实体 ----------
  saveSlide(deckId: string, slide: Slide): void {
    this.db
      .prepare(
        `INSERT INTO slides(deck_id, idx, title, layout, bullets_json, table_json, notes, status,
                            revision, attempts, instruction, idem_key, error, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(deck_id, idx) DO UPDATE SET title=excluded.title, layout=excluded.layout,
           bullets_json=excluded.bullets_json, table_json=excluded.table_json, notes=excluded.notes,
           status=excluded.status, revision=excluded.revision, attempts=excluded.attempts,
           instruction=excluded.instruction, idem_key=excluded.idem_key, error=excluded.error,
           updated_at=excluded.updated_at`,
      )
      .run(
        deckId,
        slide.index,
        slide.title,
        slide.layout,
        JSON.stringify(slide.bullets),
        slide.table ? JSON.stringify(slide.table) : null,
        slide.notes,
        slide.status,
        slide.revision,
        slide.attempts,
        slide.instruction,
        slide.idemKey,
        slide.error,
        slide.updatedAt,
      );
  }

  listSlides(deckId: string): Slide[] {
    const rows = this.db
      .prepare("SELECT * FROM slides WHERE deck_id = ? ORDER BY idx")
      .all(deckId) as SlideRow[];
    return rows.map(
      (r) =>
        new Slide({
          index: r.idx,
          title: r.title,
          layout: r.layout as SlideLayout,
          bullets: JSON.parse(r.bullets_json || "[]") as string[],
          table: r.table_json ? (JSON.parse(r.table_json) as SlideTable) : null,
          notes: r.notes ?? "",
          status: r.status as SlideStatus,
          revision: r.revision,
          attempts: r.attempts,
          instruction: r.instruction ?? "",
          idemKey: r.idem_key ?? "",
          error: r.error ?? "",
          updatedAt: r.updated_at,
        }),
    );
  }
}

let _store: Store | null = null;

export function getStore(): Store {
  if (_store === null) {
    _store = new Store();
  }
  return _store;
}
```

看到了吗，`saveSlide` 用的是 `INSERT ... ON CONFLICT DO UPDATE`（UPSERT）——7.5 说过，节点重跑写库必须幂等。`jobs` 和 `llm_cache` 的两组方法 7.7 再加，先把表建好。

### 3. `llm.ts`：DeepSeek 调用 + 重试 + mock

```ts
// slidecraft/llm.ts
import "dotenv/config";
import OpenAI from "openai";

const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";
const BASE_URL = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
const MOCK = process.env.SLIDECRAFT_MOCK === "1";

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
let _client: OpenAI | null = null;

function getClient(): OpenAI {
  if (_client === null) {
    const key = process.env.DEEPSEEK_API_KEY;
    if (!key) {
      throw new Error("缺少 DEEPSEEK_API_KEY；本地演练请设置 SLIDECRAFT_MOCK=1");
    }
    // maxRetries: 0 —— 把 SDK 自带的重试关掉，重试策略由 retryCall 统一控制
    _client = new OpenAI({ apiKey: key, baseURL: BASE_URL, timeout: 60_000, maxRetries: 0 });
  }
  return _client;
}

export function isRetryable(exc: unknown): boolean {
  if (exc instanceof OpenAI.APIConnectionError || exc instanceof OpenAI.APITimeoutError) {
    return true;
  }
  if (exc instanceof SyntaxError) {
    // 模型偶发输出非法 JSON，JSON.parse 抛 SyntaxError，重采样一次常常就好
    return true;
  }
  const status = (exc as { status?: number }).status;
  return status !== undefined && RETRYABLE_STATUS.has(status);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retryCall<T>(
  fn: () => Promise<T>,
  { attempts = 3, baseDelay = 0.8 }: { attempts?: number; baseDelay?: number } = {},
): Promise<T> {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (exc) {
      if (i === attempts || !isRetryable(exc)) {
        throw exc;
      }
      const delay = baseDelay * 2 ** (i - 1) + Math.random() * baseDelay * 0.3;
      const name = exc instanceof Error ? exc.name : typeof exc;
      const msg = exc instanceof Error ? exc.message : String(exc);
      console.log(`    [retry] 第 ${i} 次失败：${name}: ${msg}；${delay.toFixed(1)}s 后重试`);
      await sleep(delay * 1000);
    }
  }
  throw new Error("retryCall 执行不到这里");
}

export interface ChatJsonOptions {
  task: string;
  params: Record<string, unknown>;
  temperature?: number;
}

/** 一次“要 JSON”的模型调用。task/params 仅用于 mock 模式，真实调用时忽略。 */
export async function chatJson(
  system: string,
  user: string,
  { task, params, temperature = 0.3 }: ChatJsonOptions,
): Promise<Record<string, unknown>> {
  if (MOCK) {
    return mock(task, params);
  }
  const resp = await getClient().chat.completions.create({
    model: MODEL,
    temperature,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  });
  return JSON.parse(resp.choices[0].message.content ?? "{}") as Record<string, unknown>;
}

function mock(task: string, params: Record<string, unknown>): Record<string, unknown> {
  console.log(`    [mock-llm] task=${task}`);
  if (task === "outline") {
    const topic = String(params.topic);
    const n = Number(params.page_count);
    const suffixes = [
      "为什么", "怎么做", "案例", "常见误区", "落地路径",
      "工具选型", "团队分工", "成本估算", "风险清单", "下一步",
    ];
    return {
      items: Array.from({ length: n }, (_, i) => ({
        index: i + 1,
        title: `${topic}：${suffixes[i % suffixes.length]}`,
        key_points: [`要点 ${i + 1}-1`, `要点 ${i + 1}-2`],
        slide_type: "bullets",
      })),
    };
  }
  if (task === "slide") {
    const idx = Number(params.index);
    const title = String(params.title);
    const instruction = String(params.instruction ?? "");
    if (instruction.includes("对比") || instruction.includes("表格")) {
      return {
        layout: "comparison",
        title,
        bullets: [],
        notes: "对比分析",
        table: {
          headers: ["维度", "方案 A", "方案 B"],
          rows: [
            ["成本", "低", "高"],
            ["上手难度", "低", "高"],
            ["扩展性", "中", "强"],
          ],
        },
      };
    }
    return {
      layout: "bullets",
      title,
      bullets: [`${title} — 要点 1`, `${title} — 要点 2`, `${title} — 要点 3`],
      notes: `第 ${idx} 页演讲备注`,
    };
  }
  throw new Error(`unknown mock task: ${task}`);
}
```

两个细节值得说：

- **`maxRetries: 0`**：OpenAI SDK 自己会重试，但它的重试节奏你看不见、也统一不了。关掉它，让咱们的 `retryCall` 说了算，日志清楚、次数可控。
- **为什么把 `task` 和 `params` 塞进函数签名**：只为了 mock 模式能造出结构合理的假数据，真实调用时它们不进入请求。你也可以换成依赖注入、或者单独写一个 `FakeLlm` 类，随你。

### 4. `exporter.ts`：7.6 基础版导出

先写个能用就行的版本：标题 + 要点，不搞配色和表格。

```ts
// slidecraft/exporter.ts（基础版，7.8 会升级成完整的）
import { mkdirSync } from "node:fs";
import path from "node:path";
import PptxGenJS from "pptxgenjs";

import type { Deck } from "./domain";

export async function exportPptx(deck: Deck, outPath: string): Promise<string> {
  mkdirSync(path.dirname(outPath) || ".", { recursive: true });
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: "DECK_16X9", width: 13.333, height: 7.5 });   // 16:9，单位英寸
  pptx.layout = "DECK_16X9";

  for (const slide of deck.slides) {
    const page = pptx.addSlide();                    // 空白版式，所有元素自己画

    page.addText(slide.title, {
      x: 0.8, y: 0.5, w: 11.7, h: 1.0,
      fontSize: 32, bold: true,
    });

    page.addText(
      slide.bullets.map((bullet) => ({
        text: bullet,
        options: { bullet: true, fontSize: 20, paraSpaceAfter: 12, breakLine: true },
      })),
      { x: 0.8, y: 1.8, w: 11.7, h: 4.8 },
    );
  }

  await pptx.writeFile({ fileName: outPath });
  return outPath;
}
```

## 直线版：`pipeline-lite.ts`

现在把零件串起来。这一版**没有图、没有 checkpointer、没有审核**，就是一个顺序脚本：

```text
Deck.create → 生成大纲 → 直接当通过 → 逐页生成 → 导出 PPTX
```

```ts
// slidecraft/pipeline-lite.ts
// 7.6 直线版：主题 → 大纲 → 逐页生成 → 导出 PPTX。没有审核、没有持久化。
import {
  applyLlmContent,
  Deck,
  DeckStatus,
  makeIdempotencyKey,
  Outline,
  type OutlineItem,
  Slide,
  SlideStatus,
} from "./domain";
import { exportPptx } from "./exporter";
import { chatJson, retryCall } from "./llm";
import { getStore } from "./store";

const OUTLINE_SYSTEM = `你是资深演示文稿策划。根据主题、受众、页数生成大纲 JSON：
{"items": [{"index": 1, "title": "页标题", "key_points": ["要点1", "要点2"], "slide_type": "bullets"}]}
要求：页数与要求一致；index 从 1 连续递增；标题不超过 20 字；每页 2~4 条要点。只输出 JSON。`;

const SLIDE_SYSTEM = `你是演示文稿撰稿人。根据本页大纲写这一页 JSON：
可选 layout：
- bullets：bullets 为 3~5 条要点；
- comparison：table 含 headers（列名）与 rows（二维数组），2~4 列、2~5 行；
- statement：bullets 只有 1 条大字观点。
同时给出 notes 作为演讲备注。只输出 JSON。`;

async function buildOutline(deck: Deck): Promise<Outline> {
  const user = `主题：${deck.topic}\n受众：${deck.audience}\n页数：${deck.pageCount}`;
  const data = await retryCall(() =>
    chatJson(OUTLINE_SYSTEM, user, {
      task: "outline",
      params: { topic: deck.topic, page_count: deck.pageCount },
    }),
  );
  return Outline.fromList(data.items as Record<string, unknown>[]);   // 7.2 的规则在这里校验
}

async function buildSlide(
  deck: Deck,
  item: OutlineItem,
  revision = 1,
  instruction = "",
): Promise<Slide> {
  const key = makeIdempotencyKey(
    deck.deckId, item.index, revision, item.title, item.slideType, instruction,
  );
  let user =
    `主题：${deck.topic}\n受众：${deck.audience}\n` +
    `整份大纲：${(deck.outline?.items ?? []).map((i) => i.title).join(" / ")}\n` +
    `本页页码：${item.index}\n本页标题：${item.title}\n本页要点：${item.keyPoints.join("；")}`;
  if (instruction) {
    user += `\n本页修改要求（最高优先级）：${instruction}`;
  }

  const slide = new Slide({
    index: item.index,
    title: item.title,
    revision,
    instruction,
    idemKey: key,
  });
  const data = await retryCall(() =>
    chatJson(SLIDE_SYSTEM, user, {
      task: "slide",
      params: { index: item.index, title: item.title, instruction },
    }),
  );
  applyLlmContent(slide, data);
  slide.status = SlideStatus.GENERATED;
  return slide;
}

async function main(): Promise<void> {
  const topic = process.argv[2] ?? "企业 Agent 落地";
  const pageCount = Number(process.argv[3] ?? 3);
  const deckId = "deck-lite-001";

  const deck = Deck.create(deckId, topic, "技术管理者", pageCount);
  deck.transitionTo(DeckStatus.OUTLINE_READY);
  deck.putOutline(await buildOutline(deck));
  deck.transitionTo(DeckStatus.OUTLINE_IN_REVIEW);
  deck.transitionTo(DeckStatus.OUTLINE_APPROVED);       // 直线版：不审核，直接通过
  deck.transitionTo(DeckStatus.GENERATING);
  const outline = deck.outline!;
  console.log(`大纲 v${outline.version}：${outline.items.map((i) => i.title).join(" / ")}`);

  for (const item of outline.items) {
    const slide = await buildSlide(deck, item);
    deck.slides[item.index - 1] = slide;
    console.log(
      `[slide ${item.index}] ${slide.title} | layout=${slide.layout} | 要点 ${slide.bullets.length} 条`,
    );
  }

  deck.transitionTo(DeckStatus.GENERATED);
  getStore().saveDeck(deck);

  const out = `out/${deck.deckId}.pptx`;
  await exportPptx(deck, out);
  console.log(`已导出：${out}（${deck.slides.length} 页）`);
}

await main();
```

## 跑起来

在项目根目录下执行（能看到 `slidecraft/` 文件夹的那一层，`package.json` 里记得有 `"type": "module"`）。没有 API Key 也没关系，用 mock：

```bash
$ SLIDECRAFT_MOCK=1 npx tsx slidecraft/pipeline-lite.ts "企业 Agent 落地" 3
    [mock-llm] task=outline
大纲 v1：企业 Agent 落地：为什么 / 企业 Agent 落地：怎么做 / 企业 Agent 落地：案例
    [mock-llm] task=slide
[slide 1] 企业 Agent 落地：为什么 | layout=bullets | 要点 3 条
    [mock-llm] task=slide
[slide 2] 企业 Agent 落地：怎么做 | layout=bullets | 要点 3 条
    [mock-llm] task=slide
[slide 3] 企业 Agent 落地：案例 | layout=bullets | 要点 3 条
已导出：out/deck-lite-001.pptx（3 页）
```

换成真模型，去掉 `SLIDECRAFT_MOCK`、配好 Key 就行（PowerShell 里用 `$env:DEEPSEEK_API_KEY="sk-xxxx"`）：

```bash
$ export DEEPSEEK_API_KEY=sk-xxxx
$ npx tsx slidecraft/pipeline-lite.ts "企业 Agent 落地" 3
大纲 v1：企业 Agent 落地：为什么 / 企业 Agent 落地的三条路径 / 三个真实落地案例
[slide 1] 企业 Agent 落地：为什么 | layout=bullets | 要点 4 条
[slide 2] 企业 Agent 落地的三条路径 | layout=bullets | 要点 3 条
[slide 3] 三个真实落地案例 | layout=comparison | 要点 0 条
已导出：out/deck-lite-001.pptx（3 页）
```

一次真模型运行大概 10–30 秒（4 次调用：1 次大纲 + 3 次单页），花几分钱。打开 `out/deck-lite-001.pptx`，你应该能看到三页白底黑字：标题 32 号加粗，下面 3 条要点。丑，但能用——这就是 7.6 要的效果。

顺手看一眼数据库：

```bash
$ npx tsx -e "import Database from 'better-sqlite3'; const db = new Database('data/slidecraft.db'); console.log(db.prepare('SELECT idx, title, layout, status, revision FROM slides ORDER BY idx').all());"
[
  { idx: 1, title: '企业 Agent 落地：为什么', layout: 'bullets', status: 'generated', revision: 1 },
  { idx: 2, title: '企业 Agent 落地：怎么做', layout: 'bullets', status: 'generated', revision: 1 },
  { idx: 3, title: '企业 Agent 落地：案例', layout: 'bullets', status: 'generated', revision: 1 }
]
```

到这里，F1 + F3 + F7 点亮了。这一版刻意省掉的东西，也一条条列出来：

| 缺口 | 现在的表现 | 什么时候补 |
| --- | --- | --- |
| 没有人工审核 | 大纲一出来就往下生成，用户根本没机会改 | 7.7，加 `review_outline` + `interrupt` |
| 没有持久化 | 进程一挂，已经有 3 页也好、2 页也好，全丢；重跑要重新花钱 | 7.7，接 SQLite checkpointer |
| 没有失败恢复 | 第 2 页超时，整个脚本抛异常退出，第 1 页白做 | 7.8，单页重试 + 跳过标记 |
| 没有局部修改 | 第 3 页想改成表格，只能整份重跑 | 7.8，`edit` 命令 |
| 排版简陋 | 全是白底黑字，表格根本没导出 | 7.8，正式版 exporter |

再加一条隐藏的缺口：**`pipeline-lite` 里 `chatJson` 没有缓存**，虽然在 `buildSlide` 里算了幂等键 `key`，但还没用上它去查 `llm_cache`。7.7 会用 `store.getOrCompute(key, ...)` 把它接上。

## 常见问题（7.6 版）

**Q：`npx tsx slidecraft/pipeline-lite.ts` 报 `ERR_MODULE_NOT_FOUND`？**

得在项目根目录执行（即能看到 `slidecraft/` 文件夹的那一层），并且相对导入写全（`./domain` 这类同目录导入由 `tsx` 负责解析）。如果 `package.json` 里没有 `"type": "module"`，也会在 `import` 上直接报错——ESM 是这套写法的大前提。

**Q：真模型返回的 JSON 里 `key_points` 只有 1 条，`OutlineItem` 直接抛 `DomainError`。**

因为 7.2 的规则是"每页 1~5 条要点"，1 条是合法的，不会抛；如果抛了，看看是不是模型给了 0 条或超过 5 条。处理方式：重试（`retryCall` 会接住 `DomainError` 吗？不会，因为 `isRetryable` 没把它算进去——这是故意的，领域校验失败重试大概率还是失败，应该改提示词或让用户改）。如果你希望重试，把 `DomainError` 加进 `isRetryable`。这是策略选择，没有标准答案。

**Q：导出的 PPT 打开提示"需要修复"？**

八成是你手动改了生成出来的 XML，或者用了不兼容的 `pptxgenjs` 版本。用 `npm ls pptxgenjs` 看版本，建议 4.x（3.x 也兼容，本节用到的都是两版通用的公开 API）。咱们只用公开 API，不会出这种问题。

**Q：模型是 `deepseek-chat`，能不能换别的？**

改 `DEEPSEEK_MODEL` 环境变量、或者换 `DEEPSEEK_BASE_URL` 指向别的 OpenAI 兼容服务就行。`response_format: { type: "json_object" }` 不是所有模型都支持，不支持的话会返回 400（不可重试），那就得把 `response_format` 去掉、改成在 prompt 里强调"只输出 JSON"，再在代码里做一层"从回复里截出 `{...}`"的容错。

## 本节小结

- SlideCraft 的需求、功能清单（F1–F7）和技术架构：接口层 `cli.ts` → 编排层 `graph.ts` → 领域层 `domain.ts` → 存储 `store.ts` / 模型 `llm.ts` / 渲染 `exporter.ts`。
- 三个分离：编排与领域分离、业务库与 checkpoint 分离、内容生成与排版渲染分离。
- 图状态 `DeckState` 只放轻量可序列化快照：`deck_id`、`outline`、`outline_version`、`decision`、`slides`、`status`、`last_error` 等；业务真相在 `Deck` 聚合和业务表里。
- 7.6 跑通直线版 `pipeline-lite.ts`：建 `Deck` → 生成大纲 → 直接当通过 → 逐页生成 → 导出 PPTX；`SLIDECRAFT_MOCK=1` 可以零成本演练，真模型 4 次调用搞定 3 页。
- 直线版刻意留了五个缺口：没有审核、没有持久化、没有失败恢复、没有局部修改、排版简陋——7.7 和 7.8 逐个补上。
