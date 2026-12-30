# 7.2 Agent 业务建模与 DDD：领域模型和审核规则设计
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

上一节咱们用 `interrupt()` 摸到了"暂停—回复—继续"的手感。但那只配了三个没血没肉的小节点：一个 `topic`，三条菜名一样的大纲。

现在换到真实需求：客户要一个演示文稿 Agent，审核规则还不少——大纲必须审、审核人还能改标题、驳回就结束、页面生成失败能单独重做、生成完的某一页还能让人要求"改成对比表格"。

这时候大部分人的第一反应是：打开编辑器，新建 `graph.ts`，先写 `State`，然后开始塞节点。写着写着，`State` 里多了 `isApproved`、`needRetry`、`page3Modified`、`isRejected`……节点里到处是 `if (state.status === "xxx")`。过了两天，产品经理问："大纲审核中，能不能让用户直接改第 2 页内容？"你翻了三分钟代码，答不上来。

这就是本节要治的病：**先想清楚业务里有哪些对象、有哪些状态、哪些规则，再画图。**

## DDD 到底是什么，为什么写 Agent 也要用它

DDD（Domain-Driven Design，领域驱动设计）这个词经常被讲得很玄。咱们不搞学术，只取它对工程最有用的那几件事：**用业务语言给对象分类，用模型把规则固定下来。**

先用你这套系统里的对象说话。下面这些名词，你写代码时一定都会遇到：

- 一份演示文稿（Deck）
- 它的大纲（Outline）
- 大纲里的第 2 条（OutlineItem）
- 生成出来的第 3 页（Slide）
- 市场部同事的一次审核（ReviewTask）
- 同事点的"通过，但把标题改成……"（ApprovalDecision）
- 后台跑的那次生成任务（GenerationJob）

这些不是随便起的名，它们在 DDD 里各有各的"身份"，而且这个身份决定了它们该怎么写代码、能不能被修改、改的时候要一起改谁。

### 四个最常用的概念，用 SlideCraft 说人话

| DDD 概念 | 一句话解释 | 在 SlideCraft 里 |
| --- | --- | --- |
| 领域（Domain）/ 子域 | 你正在做的这块业务 | 演示文稿自动生成；子域：内容生成、人工审核、文件导出 |
| 限界上下文（Bounded Context） | 一条业务边界，边界内的词含义唯一，边界外别乱用 | "审核上下文"里的"审核"指人的审批；"生成上下文"里的"任务"指一次生成执行。两边都有"状态"，含义不同，各自一套模型 |
| 实体（Entity） | 有唯一身份、会随时间变化的对象，用 ID 区分 | `Deck`（`deckId`）、`Slide`（属于某份稿子的第 N 页）、`GenerationJob`（`jobId`） |
| 值对象（Value Object） | 没有独立身份，靠"内容相等"判定相等，通常不可变 | `Outline`、`OutlineItem`、`ApprovalDecision` |
| 聚合（Aggregate）/ 聚合根 | 一组必须保持一致的对象，对外只暴露根，改里面只能通过根 | `Deck` 是根，`Outline`、`Slide` 都在它里面；`ReviewTask`、`GenerationJob` 各自是独立聚合 |
| 仓储（Repository） | 负责把聚合整个存进去、取出来，业务代码不直接写 SQL | `DeckRepository`、`JobRepository`（咱们 7.6 用一个 `Store` 类实现） |
| 领域服务（Domain Service） | 规则涉及多个对象、放在哪个对象里都别扭时，单独拎出来的规则 | `ReviewPolicy`：什么状态能改哪一页、什么情况必须审核 |

PS：还有一个"领域事件"，比如"第 3 页生成成功"可以发一条事件给计费或监控。咱们这章不展开，知道有这个位置就行。

### 实体和值对象的区别，值得多说两句

`Slide` 是实体：第 3 页改了标题、改了排布，它还是"第 3 页"，身份没变，是同一个对象被修改了。

`OutlineItem` 是值对象：`{"index": 2, "title": "三个落地场景", "key_points": [...]}` 和另一条一模一样的，就是等价的，没有"这是哪一条"的说法。改标题不是"改这条"，而是"用一条新的大纲项替换掉旧的"。

这个区别带来一个很实际的好处：**值对象做成不可变（`Object.freeze` 锁死实例），就没人能偷偷在节点里改掉审核人看过的那版大纲。** 要改？只能走 `Outline.withTitle(...)` 生成一版新的，版本号加一。审核记录里到底审的是哪一版，永远对得上。

## 把"演示文稿"拆成聚合：别什么都往一个大对象里塞

新手建模最常见的错误，是把所有东西都塞进一个 `Deck`：大纲、页面、审核记录、生成任务、重试次数、导出路径、用户评价……结果这个对象有五十个字段，每次生成一页都要把整个对象读出来再写回去。两个人同时操作就互相覆盖。

正确的做法是先问一个问题：**哪些东西必须"一起变才对"？**

- 大纲的页数和要求的页数必须一致；
- 页码必须是 1、2、3 连续的；
- 某一页被改了，稿子的 `updatedAt` 要跟着变；
- 大纲被审核人改了，已有页面内容就全作废了——这三件事必须同时发生。

这些"必须一起变"的东西，围起来就是一个聚合，根是 `Deck`。

而审核记录不一样：审核人点"通过"这件事发生的时候，稿子正在被别人看；审核记录要独立留痕、查历史、支持多次审核（驳回了再送审一次）。它跟"改一页内容"不是一回事，所以 `ReviewTask` 单独做聚合，靠 `deckId` 关联。

生成任务（`GenerationJob`）同理：它记录的是"这次执行的 thread_id、状态、开始结束时间"，跟你改第 3 页标题不是同一件事，也单独做聚合。

```text
┌──────────────────────────────────────────────┐
│  审核上下文                                    │
│   ReviewTask（独立聚合）  ← 审批留痕、可多次     │
│   ApprovalDecision（值对象）                   │
└──────────────────────┬───────────────────────┘
                       │ deckId
┌──────────────────────▼───────────────────────┐
│  内容生成上下文 / Deck 聚合（聚合根 Deck）       │
│   Deck                                        │
│    ├── Outline（值对象，含 OutlineItem[]）       │
│    └── Slide[]（实体，第 N 页）                  │
└──────────────────────┬───────────────────────┘
                       │ deckId
┌──────────────────────▼───────────────────────┐
│  执行上下文                                    │
│   GenerationJob（独立聚合）：thread_id、执行状态 │
└──────────────────────────────────────────────┘
```

有个词叫"贫血模型"，说的是对象里只有一堆 getter/setter，规则全散落在外面的 service 里。咱们尽量别写成那样：**能放在聚合里的规则就放在聚合里**，比如"审核通过必须从 `outline_in_review` 迁移过来"这条，应该写在 `Deck.applyDecision()` 里，而不是写在某个图节点里。节点只负责调用领域对象、存仓储、返回状态更新。

这样做的直接收益：**规则可以脱离 LangGraph、脱离大模型单独测试**。下面这些规则，用纯 TypeScript 三行就能测，不用装 checkpointer，也不用花一分钱调模型。

## 状态机与业务规则表

在动手写代码前，先画状态机。这是 DDD 里"聚合 + 状态"最实用的落地方式：**把允许的状态迁移写成一张表，非法迁移一律抛异常。**

### 演示文稿（Deck）的状态

```text
                  ┌──────────┐
                  │  draft   │  刚建好，只有主题
                  └────┬─────┘
                       │ 生成大纲
                       ▼
                ┌──────────────┐
                │ outline_ready│  大纲有了，还没给人看
                └──────┬───────┘
                       │ 进入审核（interrupt 之前）
                       ▼
              ┌───────────────────┐  审核人要求改（revise）
              │ outline_in_review │◀───┐（改完还是审核中，版本 +1）
              └───┬──────┬────────┘    │
          通过    │      │ 驳回        │
                  ▼      ▼             │
    ┌──────────────────┐ ┌──────────┐  │
    │ outline_approved │ │ rejected │  │
    └────────┬─────────┘ └──────────┘  │
             │ 开始逐页生成             │
             ▼                         │
      ┌────────────┐  全部成功  ┌───────────┐
      │ generating │──────────▶│ generated │◀──────────┐
      └─────┬──────┘           └─────┬─────┘           │
            │ 有页失败              │ 导出 / 局部修改    │ 导出成功
            ▼                       ▼                 │
   ┌──────────────────────┐    ┌──────────┐           │
   │ generated_with_errors│───▶│ exported │───────────┘
   └──────────────────────┘    └──────────┘
```

对应到代码里就是 `DECK_TRANSITIONS` 那张表。别嫌麻烦，这张表能帮你省掉后面百分之八十的"状态对不上"的 bug。

### 页面（Slide）的状态

页面简单得多：

| 状态 | 含义 | 谁把它置成这个状态 |
| --- | --- | --- |
| `pending` | 还没生成 / 被要求重做 | 大纲审核通过、局部修改指令写入 |
| `generated` | 内容已生成 | 生成节点成功 |
| `failed` | 重试耗尽仍失败 | 生成节点失败 |
| `skipped` | 人工明确跳过 | 跳过操作 |

PS：页面状态里**故意没有 `generating`**。为什么不加？因为"正在生成"是一个转瞬即逝的运行时状态，如果进程生成到一半崩了，这个状态永远回不来，你还得多写一段"启动时把所有 generating 重置成 pending"的恢复代码。**持久化的状态只记录"已经确定的事实"，运行中的事交给 checkpoint 记。** 这个原则 7.3 还会讲。

### 规则表

把散落在脑子里的规则写下来，每条规则有编号、有落点。这是团队协作和写测试的抓手：

| 编号 | 规则 | 落在哪 |
| --- | --- | --- |
| R1 | 主题不能为空，页数必须在 3–20 之间 | `Deck.create()` |
| R2 | 大纲页数必须等于要求页数，否则拒收 | `Deck.putOutline()` |
| R3 | 大纲页码必须是 1..n 连续整数，标题 1–40 字，每页要点 1–5 条 | `Outline` / `OutlineItem` 构造时校验 |
| R4 | 只有 `outline_in_review` 状态能应用审核结论 | `Deck.applyDecision()` + `DECK_TRANSITIONS` |
| R5 | 驳回是终态，不能再迁移到别处 | `DECK_TRANSITIONS[DeckStatus.REJECTED] = []` |
| R6 | 大纲审核通过后，页面全部重置为 `pending`，内容以新版大纲为准 | `Deck.putOutline()` |
| R7 | 只有 `generated` / `failed` 的页面允许局部修改；审核中、已驳回的稿子不允许改页 | `ReviewPolicy.canEditSlide()` |
| R8 | 同一页、同一版本、同一输入（标题+类型+修改指令）只调用一次模型 | `makeIdempotencyKey()` + 结果缓存 |
| R9 | 单页生成最多重试 3 次；仍失败标记 `failed` 并继续下一页，不阻塞整份稿子 | 生成节点（7.5、7.8） |

注意 R6 和 R7 这两条，就是 7.7 里"审核时修改第 2 页标题"和 7.8 里"只重跑第 3 页"能干净实现的底气：改大纲 → 页面全部作废重来；改单页 → 只有那一页作废。

## 把领域模型写成代码

下面这份 `domain.ts` 是整个项目的地基。它不依赖 LangGraph，也不依赖模型 SDK，纯 TypeScript，可以直接拿去写单元测试。

```ts
// slidecraft/domain.ts
import { createHash } from "node:crypto";

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export class DomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainError";
  }
}

export const DeckStatus = {
  DRAFT: "draft",
  OUTLINE_READY: "outline_ready",
  OUTLINE_IN_REVIEW: "outline_in_review",
  OUTLINE_APPROVED: "outline_approved",
  GENERATING: "generating",
  GENERATED: "generated",
  GENERATED_WITH_ERRORS: "generated_with_errors",
  EXPORTED: "exported",
  REJECTED: "rejected",
} as const;
export type DeckStatus = (typeof DeckStatus)[keyof typeof DeckStatus];

export const SlideStatus = {
  PENDING: "pending",
  GENERATED: "generated",
  FAILED: "failed",
  SKIPPED: "skipped",
} as const;
export type SlideStatus = (typeof SlideStatus)[keyof typeof SlideStatus];

export const SlideLayout = {
  BULLETS: "bullets",              // 标题 + 要点
  COMPARISON: "comparison",        // 对比表格
  STATEMENT: "statement",          // 大字观点页
} as const;
export type SlideLayout = (typeof SlideLayout)[keyof typeof SlideLayout];

export const Action = {
  APPROVE: "approve",
  REVISE: "revise",      // 改了但还要再审一遍
  REJECT: "reject",      // 直接毙掉
} as const;
export type Action = (typeof Action)[keyof typeof Action];

// 允许的状态迁移表：目标状态必须在列表里
export const DECK_TRANSITIONS: Record<DeckStatus, readonly DeckStatus[]> = {
  [DeckStatus.DRAFT]: [DeckStatus.OUTLINE_READY],
  [DeckStatus.OUTLINE_READY]: [DeckStatus.OUTLINE_IN_REVIEW],
  [DeckStatus.OUTLINE_IN_REVIEW]: [
    DeckStatus.OUTLINE_IN_REVIEW,   // 审核人改了大纲，版本 +1，继续审
    DeckStatus.OUTLINE_APPROVED,
    DeckStatus.REJECTED,
  ],
  [DeckStatus.OUTLINE_APPROVED]: [DeckStatus.GENERATING],
  [DeckStatus.GENERATING]: [DeckStatus.GENERATED, DeckStatus.GENERATED_WITH_ERRORS],
  [DeckStatus.GENERATED]: [DeckStatus.GENERATING, DeckStatus.EXPORTED],
  [DeckStatus.GENERATED_WITH_ERRORS]: [DeckStatus.GENERATING, DeckStatus.EXPORTED],
  [DeckStatus.EXPORTED]: [DeckStatus.GENERATING],
  [DeckStatus.REJECTED]: [],          // 终态
};
```

值对象部分，重点是**构造即校验**。LLM 返回的 JSON 经常缺字段、多字段、页码从 0 开始。别在节点里到处写 `if (!title) ...`，统一在值对象这里拦一次：

```ts
// 注意这里用 type 而不是 interface：type 别名可以隐式赋给 Record<string, unknown>，方便传给 fromList / fromDict 这类校验入口
export type OutlineItemDict = {
  index: number;
  title: string;
  key_points: string[];
  slide_type?: SlideLayout;         // 模型偶尔不给，fromDict 会按 bullets 兜底
};

export class OutlineItem {
  readonly index: number;
  readonly title: string;
  readonly keyPoints: readonly string[];
  readonly slideType: SlideLayout;

  constructor(
    index: number,
    title: string,
    keyPoints: readonly string[],
    slideType: SlideLayout = SlideLayout.BULLETS,
  ) {
    if (index < 1) {
      throw new DomainError(`页码必须从 1 开始，收到 ${index}`);
    }
    if (!title.trim()) {
      throw new DomainError("页标题不能为空");
    }
    if (title.length > 40) {
      throw new DomainError(`页标题过长（最多 40 字）：${title}`);
    }
    if (keyPoints.length < 1 || keyPoints.length > 5) {
      throw new DomainError(`第 ${index} 页要点数必须在 1~5，收到 ${keyPoints.length}`);
    }
    this.index = index;
    this.title = title;
    this.keyPoints = [...keyPoints];
    this.slideType = slideType;
    Object.freeze(this);               // 值对象：构造完就锁死，谁也改不了
  }

  // 对外的 JSON 形状保持 snake_case，和模型返回的 JSON 字段一一对应
  toDict(): OutlineItemDict {
    return {
      index: this.index,
      title: this.title,
      key_points: [...this.keyPoints],
      slide_type: this.slideType,
    };
  }

  static fromDict(data: Record<string, unknown>): OutlineItem {
    const rawPoints = Array.isArray(data.key_points) ? data.key_points : [];
    return new OutlineItem(
      Number(data.index),
      String(data.title ?? "").trim(),
      rawPoints.map((p) => String(p).trim()).filter((p) => p.length > 0),
      String(data.slide_type || SlideLayout.BULLETS).trim() as SlideLayout,
    );
  }
}
```

`Outline` 是不可变的值对象，对外只提供"换一版"的方法，不提供修改：

```ts
export class Outline {
  readonly items: readonly OutlineItem[];
  readonly version: number;

  constructor(items: readonly OutlineItem[], version = 1) {
    if (items.length === 0) {
      throw new DomainError("大纲不能为空");
    }
    const indexes = items.map((i) => i.index);
    if (indexes.some((value, i) => value !== i + 1)) {
      throw new DomainError(`页码必须是从 1 开始的连续整数，收到 [${indexes.join(", ")}]`);
    }
    this.items = [...items];
    this.version = version;
    Object.freeze(this);
  }

  titleOf(index: number): string {
    return this.items[index - 1].title;
  }

  withTitle(index: number, title: string): Outline {
    if (index < 1 || index > this.items.length) {
      throw new DomainError(`大纲里没有第 ${index} 页`);
    }
    const newItems = this.items.map((item) =>
      item.index === index
        ? new OutlineItem(item.index, title.trim(), item.keyPoints, item.slideType)
        : item,
    );
    return new Outline(newItems, this.version + 1);
  }

  toList(): OutlineItemDict[] {
    return this.items.map((i) => i.toDict());
  }

  static fromList(data: Record<string, unknown>[], version = 1): Outline {
    return new Outline(data.map((d) => OutlineItem.fromDict(d)), version);
  }
}
```

审核结论也是值对象。它要负责把"人工传来的对象"翻译成可信的领域对象——人工传错、传漏，在这里就报错，而不是等到后面生成时莫名其妙崩掉：

```ts
export class ApprovalDecision {
  readonly action: Action;
  readonly comment: string;
  readonly outline: Outline | null;      // 审核人顺手改过的大纲

  constructor(action: Action, comment = "", outline: Outline | null = null) {
    this.action = action;
    this.comment = comment;
    this.outline = outline;
    Object.freeze(this);
  }

  static fromDict(data: Record<string, unknown>, current: Outline): ApprovalDecision {
    const rawAction = String(data.action ?? "");
    if (!(Object.values(Action) as string[]).includes(rawAction)) {
      throw new DomainError(
        `未知的审核动作：${JSON.stringify(data.action)}，只支持 approve/revise/reject`,
      );
    }
    const action = rawAction as Action;

    let outline: Outline | null = null;
    if (data.outline != null) {
      // 审核人改了标题但直接点“通过”也走这里：版本号 +1，页面全部按新大纲重置
      outline = Outline.fromList(data.outline as Record<string, unknown>[], current.version + 1);
    }
    if (action === Action.REVISE && outline === null) {
      throw new DomainError("revise 必须附带修改后的 outline");
    }
    return new ApprovalDecision(action, String(data.comment ?? ""), outline);
  }
}
```

再往下是实体 `Slide` 和聚合根 `Deck`。`Deck` 里所有"会破坏一致性"的操作，都走它自己的方法：

```ts
export interface SlideTable {
  headers: string[];
  rows: string[][];
}

export interface SlideInit {
  index: number;
  title: string;
  layout?: SlideLayout;
  bullets?: string[];
  table?: SlideTable | null;           // { headers: [...], rows: [[...], ...] }
  notes?: string;
  status?: SlideStatus;
  revision?: number;
  attempts?: number;
  instruction?: string;
  idemKey?: string;
  error?: string;
  updatedAt?: string;
}

export class Slide {
  index: number;
  title: string;
  layout: SlideLayout = SlideLayout.BULLETS;
  bullets: string[] = [];
  table: SlideTable | null = null;
  notes = "";
  status: SlideStatus = SlideStatus.PENDING;
  revision = 1;                    // 内容版本：改一次 +1
  attempts = 0;                    // 累计尝试次数，给人看
  instruction = "";                // 局部修改指令，如“把本页改成对比表格”
  idemKey = "";                    // 幂等键，7.5 用它缓存模型结果
  error = "";
  updatedAt: string = nowIso();

  constructor(init: SlideInit) {
    this.index = init.index;
    this.title = init.title;
    if (init.layout !== undefined) this.layout = init.layout;
    if (init.bullets !== undefined) this.bullets = [...init.bullets];
    if (init.table !== undefined) this.table = init.table;
    if (init.notes !== undefined) this.notes = init.notes;
    if (init.status !== undefined) this.status = init.status;
    if (init.revision !== undefined) this.revision = init.revision;
    if (init.attempts !== undefined) this.attempts = init.attempts;
    if (init.instruction !== undefined) this.instruction = init.instruction;
    if (init.idemKey !== undefined) this.idemKey = init.idemKey;
    if (init.error !== undefined) this.error = init.error;
    if (init.updatedAt !== undefined) this.updatedAt = init.updatedAt;
  }

  toDict() {
    return {
      index: this.index,
      title: this.title,
      layout: this.layout,
      bullets: [...this.bullets],
      table: this.table,
      notes: this.notes,
      status: this.status,
      revision: this.revision,
      attempts: this.attempts,
      instruction: this.instruction,
      idem_key: this.idemKey,
      error: this.error,
      updated_at: this.updatedAt,
    };
  }
}

export interface DeckInit {
  deckId: string;
  topic: string;
  audience: string;
  pageCount: number;
  status?: DeckStatus;
  outline?: Outline | null;
  slides?: Slide[];
  createdAt?: string;
  updatedAt?: string;
}

export class Deck {
  deckId: string;
  topic: string;
  audience: string;
  pageCount: number;
  status: DeckStatus = DeckStatus.DRAFT;
  outline: Outline | null = null;
  slides: Slide[] = [];
  createdAt: string = nowIso();
  updatedAt: string = nowIso();

  constructor(init: DeckInit) {
    this.deckId = init.deckId;
    this.topic = init.topic;
    this.audience = init.audience;
    this.pageCount = init.pageCount;
    if (init.status !== undefined) this.status = init.status;
    if (init.outline !== undefined) this.outline = init.outline;
    if (init.slides !== undefined) this.slides = init.slides;
    if (init.createdAt !== undefined) this.createdAt = init.createdAt;
    if (init.updatedAt !== undefined) this.updatedAt = init.updatedAt;
  }

  static create(deckId: string, topic: string, audience: string, pageCount: number): Deck {
    if (!topic.trim()) {
      throw new DomainError("主题不能为空");
    }
    if (pageCount < 3 || pageCount > 20) {
      throw new DomainError("页数必须在 3~20 之间");
    }
    return new Deck({
      deckId,
      topic: topic.trim(),
      audience: audience.trim() || "通用受众",
      pageCount,
    });
  }

  get state(): DeckStatus {
    return this.status;
  }

  transitionTo(target: DeckStatus): void {
    if (!DECK_TRANSITIONS[this.state].includes(target)) {
      throw new DomainError(`非法状态迁移：${this.state} → ${target}`);
    }
    this.status = target;
    this.updatedAt = nowIso();
  }

  /** 写入新大纲（首次生成或审核修订），页面全部作废重来。 */
  putOutline(outline: Outline): void {
    if (outline.items.length !== this.pageCount) {
      throw new DomainError(`大纲页数 ${outline.items.length} 与要求页数 ${this.pageCount} 不一致`);
    }
    this.outline = outline;
    this.slides = outline.items.map((item) => new Slide({ index: item.index, title: item.title }));
    this.updatedAt = nowIso();
  }

  applyDecision(decision: ApprovalDecision): void {
    if (this.state !== DeckStatus.OUTLINE_IN_REVIEW) {
      throw new DomainError(`当前状态 ${this.state} 不在审核中，不能应用审核结论`);
    }
    if (decision.action === Action.REJECT) {
      this.transitionTo(DeckStatus.REJECTED);
      return;
    }
    if (decision.outline !== null) {
      this.putOutline(decision.outline);
    }
    if (decision.action === Action.REVISE) {
      this.transitionTo(DeckStatus.OUTLINE_IN_REVIEW);   // 改完继续审
      return;
    }
    this.transitionTo(DeckStatus.OUTLINE_APPROVED);
  }

  slide(index: number): Slide {
    const found = this.slides.find((s) => s.index === index);
    if (!found) throw new DomainError(`第 ${index} 页不存在`);
    return found;
  }

  nextPendingIndex(): number | null {
    const found = this.slides.find((s) => s.status === SlideStatus.PENDING);
    return found ? found.index : null;
  }
}
```

最后是两块：审核策略（领域服务）和幂等键。它们不归属于某个对象，单独写成函数最清爽：

```ts
export class ReviewPolicy {
  /** 审核与可编辑规则。写成静态方法方便以后按客户换策略，不用改节点。 */
  static editableSlideIndexes(deck: Deck): number[] {
    // 审核中、草稿、已驳回的稿子，不许动页面内容
    const locked: DeckStatus[] = [
      DeckStatus.DRAFT,
      DeckStatus.OUTLINE_IN_REVIEW,
      DeckStatus.REJECTED,
    ];
    if (locked.includes(deck.state)) {
      return [];
    }
    return deck.slides
      .filter((s) => s.status === SlideStatus.GENERATED || s.status === SlideStatus.FAILED)
      .map((s) => s.index);
  }

  static canEditSlide(deck: Deck, index: number): boolean {
    return ReviewPolicy.editableSlideIndexes(deck).includes(index);
  }
}

/** 同一份稿子的同一页，在同一版本、同一输入下，只应该调用一次模型。 */
export function makeIdempotencyKey(
  deckId: string,
  index: number,
  revision: number,
  title: string,
  layout: string,
  instruction = "",
): string {
  // JS 对象的键顺序在字面量里是固定的，所以 JSON.stringify 的结果是确定性的
  const raw = JSON.stringify({
    deck: deckId,
    index,
    revision,
    title,
    layout,
    instruction,
  });
  return createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
}
```

## 跑一下：规则真的会拦住你

不发图、不调模型，直接用领域模型跑一段：

```ts
import {
  ApprovalDecision,
  Deck,
  DeckStatus,
  DomainError,
  Outline,
  ReviewPolicy,
} from "./slidecraft/domain";

const deck = Deck.create("deck-001", "企业 Agent 落地", "技术管理者", 3);
const outline = Outline.fromList([
  { index: 1, title: "为什么现在做 Agent", key_points: ["模型能力够了", "工具生态成熟"] },
  { index: 2, title: "三个落地场景", key_points: ["客服", "研发", "运营"] },
  { index: 3, title: "下一步行动", key_points: ["选一个高频流程"] },
]);

deck.transitionTo(DeckStatus.OUTLINE_READY);
deck.putOutline(outline);
deck.transitionTo(DeckStatus.OUTLINE_IN_REVIEW);

// 审核人：把第 2 页标题改掉，直接通过
const revised = outline.withTitle(2, "三个落地场景（附案例）");
const decision = ApprovalDecision.fromDict({ action: "approve", outline: revised.toList() }, deck.outline!);
deck.applyDecision(decision);
console.log(
  deck.status,
  "| 大纲版本",
  deck.outline!.version,
  "| 第 2 页标题",
  deck.slide(2).title,
  "| 可编辑页",
  ReviewPolicy.editableSlideIndexes(deck),
);

try {
  deck.transitionTo(DeckStatus.DRAFT);
} catch (err) {
  if (!(err instanceof DomainError)) throw err;
  console.log("非法迁移被拦住：", err.message);
}

try {
  Outline.fromList([{ index: 2, title: "跳号了", key_points: ["x"] }]);
} catch (err) {
  if (!(err instanceof DomainError)) throw err;
  console.log("非法大纲被拦住：", err.message);
}
```

预期输出：

```text
outline_approved | 大纲版本 2 | 第 2 页标题 三个落地场景（附案例） | 可编辑页 []
非法迁移被拦住： 非法状态迁移：outline_approved → draft
非法大纲被拦住： 页码必须是从 1 开始的连续整数，收到 [2]
```

注意第三个结果：`outline_approved` 的稿子一页都还没生成，所以 `可编辑页` 是空列表。生成完成以后，这些页才会变成可以局部修改的。规则是活的，不靠人记。

## 领域模型 vs 图状态：两套东西，别混

写到这里，有同学要问：LangGraph 里不是也有个 `State`（用 `Annotation.Root` 声明）吗？那我干嘛还写 `Deck`、`Slide` 这些类，直接把状态对象传来传去不就行了？

这俩确实不是一回事，分工得说清楚：

| 对比 | 领域模型（`Deck`、`Outline`、`Slide`） | 图状态（`DeckState`） |
| --- | --- | --- |
| 存的是 | 业务真相：稿子长什么样、现在什么状态 | 执行现场：这一轮图跑到哪、下一步是谁、在等什么 |
| 存在哪 | 业务数据库（`slidecraft.db`） | checkpointer（`checkpoints.db`） |
| 谁改 | 节点通过聚合方法改，规则校验 | 图运行时自动存，节点通过返回值更新 |
| 生命周期 | 长期，导出以后还在 | 跟 thread 走，可以清理 |
| 里面的内容 | 不可变值对象 + 受控实体 | 只放可序列化的基础类型（普通对象 / 数组 / string / number） |

实践中咱们的做法是：**图状态只存"轻量快照 + 指针"**。比如 `deckId`、`outline`（转成 `OutlineItemDict[]`）、`slides`（以页号为 key 的普通对象）、`cursor`、`decision`。节点里要改业务，先 `store.getDeck(deckId)` 把领域对象取出来，调领域方法，存回去，再把变化同步到图状态。

为什么要这样绕一下？三个原因：

1. **领域对象不可变/受控**，图状态里的普通对象谁都能改，容易改坏；
2. **checkpoint 要序列化**，领域类实例虽然序列化器（`JsonPlusSerializer`）能处理，但跨版本改字段容易炸，存普通 JSON 对象更稳；
3. **业务数据库是唯一真相**。哪怕 checkpoint 被清理了、Thread 被删了，稿子还在库里；反过来说，如果只存 checkpoint，7.8 的"导出""局部修改"这些脱离原执行的操作会很难做。

PS：这不是唯一正确的架构。你也可以用 `JsonPlusSerializer` 直接存领域类实例，或者 checkpointer 和业务表干脆用同一个 Postgres。但"**执行状态和业务状态分开存**"这个边界，强烈建议保留，它是后面做失败恢复、版本管理、审计留痕的前提。

## 常见的坑

**坑一：把 LLM 返回的对象直接当领域对象。**

模型返回 `{"outline": [{"title": "...", "points": [...]}]}`，你直接 `state.outline = data.outline`。结果第 3 页缺 `index`，到生成节点才取到 `undefined` 然后莫名崩掉。正确姿势：拿到原始数据先走 `Outline.fromList()` 或 `OutlineItem.fromDict()` 校验，校验失败就当作模型调用失败去重试（7.5 会讲这个重试策略）。

**坑二：聚合切得太碎或太大。**

切太碎：`OutlineItem` 也给它建一张表、一个仓储，改一个标题要开事务改三张表，纯属自找麻烦。切太大：把 `ReviewTask`、`GenerationJob` 都塞进 `Deck`，结果每次生成一页都要更新整份稿子，多人操作就互相覆盖。判断标准就一条：**是否必须同时保持一致**。

**坑三：状态枚举用裸字符串。**

代码里到处 `if (status === "outline_review")`，而实际枚举值是 `outline_in_review`，拼错了不报错，只是永远走不到那个分支。用 `as const` 对象 + 联合类型，比较时用 `DeckStatus.OUTLINE_IN_REVIEW`，迁移走 `transitionTo()`，拼错立刻报错。

**坑四：幂等键用随机数。**

`idemKey = crypto.randomUUID()` 每次都不一样，那叫"唯一键"不叫"幂等键"。幂等键必须由**输入内容确定性地算出来**，同样输入永远算出同样的键，不一样才叫新任务。

**坑五：审核中还能改大纲的"页数"。**

审核人可以改标题、改要点，但一般不允许改总页数——因为页数是用户起初的约束，改了整套分页都要重排。咱们的 `Deck.putOutline()` 会检查 `outline.items.length === pageCount`，正好拦住这种情况。如果产品真的想支持审核时加减页，那就要把 `pageCount` 改成"期望页数"而不是硬约束，这是业务决策，不是代码决策。

## 本节小结

- 先建模再画图：领域模型管"业务真相和规则"，图状态管"执行现场"，两者分开存、分开改。
- DDD 在项目里的最小可用集合：聚合（`Deck`）、值对象（`Outline`/`OutlineItem`/`ApprovalDecision`）、独立聚合（`ReviewTask`/`GenerationJob`）、领域服务（`ReviewPolicy`）、幂等键函数。
- 状态机用迁移表表达：`DECK_TRANSITIONS` 明确什么能到什么，非法迁移直接抛 `DomainError`；页面状态只记确定事实（`pending/generated/failed/skipped`），运行中的状态交给 checkpoint。
- 把规则编号写进表格、落在模型方法里：R1–R9 覆盖页数校验、大纲连续性、审核前置、驳回终态、可编辑范围、幂等键。
- 节点只做搬运：取聚合 → 调领域方法 → 存仓储 → 返回状态更新；规则可以脱离图和模型单独测试。
- 下一节开始接持久化：同样的图，把 `MemorySaver` 换成 `SqliteSaver`，看看服务重启之后怎么接着跑。
