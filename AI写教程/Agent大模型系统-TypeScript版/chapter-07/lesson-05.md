# 7.5 Agent 工作流失败恢复：部分成功与局部重做
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

7.3 咱们演示了"第 3 步崩了、重启接着跑"。但那个例子太干净了：第 3 步是整个任务的最后一步，重跑就重跑，反正也没别的办法。

真实的长流程不长这样。真实情况是：**一份 10 页的演示文稿，前 6 页都生成好了，第 7 页超时，后面还有 8、9、10 页没做。**

这时候你有三种选择，前两种都是坑：

| 做法 | 后果 |
| --- | --- |
| 整体重跑 | 前 6 页的模型调用全白花，用户等了十分钟又要再等十分钟；如果有发通知、写文件的副作用，还会重复 |
| 当成整体失败，整份稿子报错 | 用户啥也没拿到，9 页的钱也白花了，体验极差 |
| 吞掉异常，假装成功了继续 | 生成的 PPTX 少了第 7 页，用户导出时才发现，比直接报错更糟 |
| **部分成功**：失败的单元标记出来，其余照常完成，事后只补做失败的那个单元 | 用户拿到 9 页可用的内容 + 一条"第 7 页待重试"的提示，点一下就好 |

这一节讲的就是第四种：怎么让流程**部分成功、局部重做**。

## 先分清三种失败

不是所有错误都值得重试。咱们把它分成三类，处理方式完全不同：

| 类型 | 例子 | 特征 | 正确应对 |
| --- | --- | --- | --- |
| 瞬时故障 | 连接超时、429 限流、502/503、连接被重置 | 等一会儿可能就好 | 重试 + 退避（指数间隔 + 随机抖动），3 次左右 |
| 确定性失败 | 请求参数不合法（400）、内容被安全策略拦截、缺少必要输入 | 重试 100 次还是错 | 不重试，直接标记失败；该修的修、该找人的找人 |
| 毒丸（poison pill） | 某一页无论怎么重试都失败，比如这页要求"用数据支撑"但输入里根本没有数据 | 重试耗尽 | 隔离 + 跳过 + 标记 + 告警，等人工决定重试还是跳过 |

还有一类比较微妙：**模型返回的 JSON 不合法**。看起来像确定性失败，其实模型是采样的，重采样一次很可能就对了。所以咱们把它归到"可重试，但重试次数少一点"——通常 2 次就能判断是模型抽风还是真的不会。

```ts
// 追加到 slidecraft/llm.ts
import OpenAI from "openai";

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

// 只对"等一会儿可能就好"的异常返回 true
export function isRetryable(exc: unknown): boolean {
  // 连接失败、超时：OpenAI SDK 的 APITimeoutError 继承自 APIConnectionError，都落在这里
  if (exc instanceof OpenAI.APIConnectionError || exc instanceof OpenAI.APITimeoutError) {
    return true;
  }
  // JSON.parse 失败抛的是 SyntaxError，模型偶尔吐半截 JSON，重采样一次常常就好
  if (exc instanceof SyntaxError) {
    return true;
  }
  // 其余看 HTTP 状态码：OpenAI SDK 的异常对象上都带 status
  const status = (exc as { status?: number }).status;
  return status !== undefined && RETRYABLE_STATUS.has(status);
}
```

`status` 是 OpenAI SDK 异常（`RateLimitError`、`APIError` 等）都带有的属性；`APITimeoutError` 属于连接类异常，走第一个分支。注意这里**没有**把 `400`、`401`、`403`、`422` 放进去——401 是 API Key 错了，重试一百次也只是浪费服务器资源。

## 部分成功的数据结构：把稿子切成"单元"

"部分成功"不是靠图自动实现的，它需要你在建模阶段就把**恢复粒度**定下来。7.2 里咱们已经埋了伏笔：每一页 `Slide` 有自己的 `status`、`attempts`、`error`、`revision`、`idemKey`。

恢复粒度选多大？一条原则：

> **一个失败不应该让别人跟着重做。** 所以单元要切到"独立可交付"的最小块——对演示文稿来说就是一页；对报告生成来说是一个章节；对爬虫来说是一个 URL。

每一页的字段就是"单元账本"：

| 字段 | 作用 |
| --- | --- |
| `status` | `pending` / `generated` / `failed` / `skipped`，决定这一页还要不要做 |
| `attempts` | 试了几次，给运营和成本看板看 |
| `error` | 最后一次失败原因，日志里查不到时直接看这里 |
| `revision` | 第几版内容，局部修改时 +1 |
| `instruction` | 局部修改的指令，如"改成对比表格" |
| `idem_key` | 幂等键，重放时定位缓存 |

然后整个流程只需要一个朴素的推进器：**每次找"第一个 `pending` 的页"，做掉它；没有了就去收尾。**

```text
┌──────────────────────────────────────────────────────────┐
│  generate_slide（每次调用只做一页）                         │
│    1. 找到第一页 status == pending 的页                     │
│    2. 生成它（带重试、带缓存）                               │
│        ├─ 成功 → 这一页 status = generated                 │
│        └─ 重试耗尽 → 这一页 status = failed，记录 error     │
│    3. 返回更新后的 slides                                   │
└───────────────────────────┬──────────────────────────────┘
                            │ routeNext
             还有 pending 吗？──有──▶ 回到 generate_slide
                    │
                    没有
                    ▼
                 finalize：有 failed 就是 generated_with_errors，否则 generated
```

**注意 `routeNext` 只认 `pending`，不认 `failed`。** 这一条是防止"死循环"的关键：如果把 `failed` 也当作"没做完"，那么一页毒丸会让图疯狂地在第 7 页上重试上千次，钱烧完、超时、报警。`failed` 是给下人看的结论，不是"待办"；想重做，由人或外部命令把它重置回 `pending`（`--retry 7`）。

## 重试与退避：别原地狂点

写重试的人最容易犯的错，是"重试间隔为 0"。模型服务慢，你连环请求，只会把限流打得更狠。

```ts
// 追加到 slidecraft/llm.ts
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 只对可重试异常重试；指数退避 + 抖动；最后一次失败直接抛出。 */
export async function retryCall<T>(
  fn: () => Promise<T>,
  { attempts = 3, baseDelay = 0.5 }: { attempts?: number; baseDelay?: number } = {},
): Promise<T> {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (exc) {
      if (i === attempts || !isRetryable(exc)) {
        throw exc;
      }
      // 指数退避：0.5s → 1s → 2s；再叠加 0~50% 的抖动
      const delay = baseDelay * 2 ** (i - 1) + Math.random() * baseDelay * 0.5;
      const name = exc instanceof Error ? exc.name : typeof exc;
      const msg = exc instanceof Error ? exc.message : String(exc);
      console.log(`    第 ${i} 次失败（${name}: ${msg}），${delay.toFixed(2)}s 后重试`);
      await sleep(delay * 1000);
    }
  }
  throw new Error("retryCall 执行不到这里");   // 给类型收敛用，循环里必然 return 或 throw
}
```

几个门道：

- **指数退避**：0.5s → 1s → 2s，给服务时间恢复；
- **抖动（jitter）**：`Math.random()` 加一点随机，避免 100 个并发请求在同一毫秒一起重试，把刚缓过来的服务又打挂；
- **只重试可重试的**：`!isRetryable(exc)` 立刻抛，不浪费时间；
- **最后一次直接抛**：让调用方决定"标记失败"还是"整体失败"，重试函数不自己做决定；
- **总预算**：上面的例子里三次重试的最坏耗时 ≈ 0.5 + 1 + 2 + 模型调用时间。真实项目里还要给整个节点设一个总超时（比如 90 秒），超预算就放弃这一页——别让一页拖死整个任务。

PS：LangGraph 也自带节点级重试：`builder.addNode("generate_slide", generateSlide, { retryPolicy: { maxAttempts: 3, initialInterval: 500, backoffFactor: 2.0, retryOn: (e) => isRetryable(e) } })`（`initialInterval` 单位是毫秒）。它适合"节点失败就是整步失败、让图停在原地等重来"的场景。咱们这里要的是"重试耗尽后标记失败、继续下一页"，这个"降级"逻辑得写在节点里，所以重试也自己写了。两者可以叠加用：节点内部处理"页内"的重试，`retryPolicy` 兜底"节点本身意外抛出"的极少数情况。

## 幂等键与结果缓存：让重放不花钱

7.2 里咱们定义过幂等键：

```ts
// slidecraft/domain.ts（7.2 已定义，这里复习一眼）
import { createHash } from "node:crypto";

export function makeIdempotencyKey(
  deckId: string,
  index: number,
  revision: number,
  title: string,
  layout: string,
  instruction = "",
): string {
  // 由 deckId + 页码 + 版本 + 标题 + 布局 + 指令 算出 16 位哈希
  const raw = JSON.stringify({ deck: deckId, index, revision, title, layout, instruction });
  return createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
}
```

它的用途在这节兑现。仓储层加一张 `llm_cache` 表，节点调模型之前先查键：

```ts
// slidecraft/store.ts（节选：7.5 新增的三个缓存方法，其余成员同 7.6）
import type Database from "better-sqlite3";

import { nowIso } from "./domain";

export class Store {
  readonly db!: Database.Database;     // 7.6 里在构造函数中 new Database(...)

  cacheGet(key: string): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT response_json FROM llm_cache WHERE cache_key = ?")
      .get(key) as { response_json: string } | undefined;
    return row ? (JSON.parse(row.response_json) as Record<string, unknown>) : null;
  }

  cacheSet(key: string, value: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO llm_cache(cache_key, response_json, created_at) VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json`,
      )
      .run(key, JSON.stringify(value), nowIso());
  }

  // Node 里模型调用都是 Promise，所以这个方法是 async
  async getOrCompute(
    key: string,
    compute: () => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const cached = this.cacheGet(key);
    if (cached !== null) {
      return cached;
    }
    const value = await compute();
    this.cacheSet(key, value);          // 只有成功的结果才进缓存
    return value;
  }
}
```

这段代码解决了三个场景：

1. **节点重跑**：节点成功了但 checkpoint 落盘前进程挂了，恢复重跑同一个节点，同样的输入算出同样的键 → 命中缓存 → 不重复调模型，不重复花钱。
2. **人工重试**：管理员点"重试第 7 页"，如果第 7 页其实上次已经成功只是状态没写上，立刻拿到结果。
3. **局部修改**：`instruction` 变了、`revision` 变了 → 键变了 → 必然重新生成，不会错误命中旧缓存。

**键里必须包含所有影响输出的输入**，尤其是 `instruction` 和 `revision`。漏了 `instruction`，用户要求"改成对比表格"，你一查键，命中了上次"要点列表"的结果——这就是一个特别隐蔽的 bug：**看起来"重做没生效"**。

还有一条：**失败的结果不进缓存**。失败的页下次重试必须真的再去调模型。缓存也不宜永久保存，给它配个 TTL 或者定期清；缓存只是省钱的加速器，不是真相来源，真相在 `slides` 表里。

## 和 checkpoint 是什么关系：两层恢复

学到这里容易混：有 checkpoint 了，还要单元状态干嘛？反过来，有单元状态了，还要 checkpoint 干嘛？

它们是两层，管的事不一样：

| | 外层：checkpoint | 内层：单元状态 |
| --- | --- | --- |
| 粒度 | 一个节点 / 一个超步 | 一个业务单元（一页、一章） |
| 管什么 | 流程走到哪、下一步是谁、在等谁 | 每个单元成了没成、失败原因、版本 |
| 谁写 | LangGraph 运行时自动写 | 节点里的业务代码写进业务库 |
| 失败时 | `next` 停在失败节点，整图可恢复 | 标记 `failed`，其余单元不受影响 |
| 用在哪 | 服务重启、人工审核、断点续跑 | 部分成功、局部重做、成本核算、导出 |

结合起来就是：**外层保证"不用从头再跑"，内层保证"不用整批重做"。** 7.3 的实验是外层；这一节的实验是内层。

什么时候选"让异常抛出去"（外层接管），什么时候选"捕获并标记失败"（内层接管）？看这个步骤能不能降级：

- **不能降级的步骤**——生成大纲、审核决策、导出文件。失败就整份任务失败，抛出去，让图停在原地，人工或定时任务 `invoke(null, config)` 重试。因为"没有大纲"后面全是空中楼阁。
- **可以降级的步骤**——逐页生成、逐条翻译、逐张配图。单页失败不影响别的页，捕获、标记、继续，最后由 `finalize` 把状态写成 `generated_with_errors` 并告诉用户。

## 完整实验：10 页里第 7 页超时

下面的脚本是一个能跑的完整例子。为了不花钱、结果可复现，用 `fakeLlm` 假装模型：第 7 页永远抛超时异常，除非你带了 `--retry`。

```ts
// partial-recovery-demo.ts
// 10 页稿子，第 7 页模型超时：跳过并标记；修好之后只重做第 7 页。
import Database from "better-sqlite3";
import { StateGraph, Annotation, START, END } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

interface SlideUnit {
  index: number;
  status: "pending" | "generated" | "failed";
  attempts: number;
  error?: string;
  title?: string;
  bullets?: string[];
}

const DeckState = Annotation.Root({
  deck_id: Annotation<string>,
  page_count: Annotation<number>,
  slides: Annotation<Record<string, SlideUnit>>,   // key 是页码字符串
  status: Annotation<string>,
});

const HEAL = process.argv.includes("--retry");     // 带 --retry 时假装“模型服务恢复正常了”
const MAX_ATTEMPTS = 3;

/** 演示用的超时异常；真实项目里抛的是 OpenAI.APITimeoutError */
class TimeoutError extends Error {
  readonly status = 408;
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

function isRetryable(exc: unknown): boolean {
  if (exc instanceof TimeoutError) return true;
  const status = (exc as { status?: number }).status;
  return status !== undefined && [408, 429, 500, 502, 503, 504].includes(status);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function retryCall<T>(fn: () => Promise<T>, attempts: number, baseDelay: number): Promise<T> {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (exc) {
      if (i === attempts || !isRetryable(exc)) {
        throw exc;
      }
      const delay = baseDelay * 2 ** (i - 1) + Math.random() * baseDelay * 0.5;
      const name = exc instanceof Error ? exc.name : typeof exc;
      const msg = exc instanceof Error ? exc.message : String(exc);
      console.log(`    第 ${i} 次失败（${name}: ${msg}），${delay.toFixed(2)}s 后重试`);
      await sleep(delay * 1000);
    }
  }
  throw new Error("retryCall 执行不到这里");
}

async function fakeLlm(page: number): Promise<Partial<SlideUnit>> {
  await sleep(10);
  if (page === 7 && !HEAL) {
    throw new TimeoutError("模型响应超时（模拟）");
  }
  return { title: `第 ${page} 页标题`, bullets: [`要点 A-${page}`, `要点 B-${page}`] };
}

// 演示用内存缓存；正式项目存 SQLite 的 llm_cache 表
const cache = new Map<string, Partial<SlideUnit>>();

async function generatePage(page: number): Promise<Partial<SlideUnit>> {
  const key = `deck-001:${page}:rev1`;
  const cached = cache.get(key);
  if (cached !== undefined) {
    console.log(`    命中缓存 ${key}，不再调用模型`);
    return cached;
  }
  const data = await retryCall(() => fakeLlm(page), MAX_ATTEMPTS, 0.02);
  cache.set(key, data);
  return data;
}

function firstPending(state: typeof DeckState.State): number | null {
  const slides = state.slides ?? {};
  for (let i = 1; i <= state.page_count; i++) {
    if ((slides[String(i)]?.status ?? "pending") === "pending") {
      return i;
    }
  }
  return null;
}

async function generateSlide(state: typeof DeckState.State) {
  const idx = firstPending(state);
  if (idx === null) {
    return {};
  }
  const slides: Record<string, SlideUnit> = { ...(state.slides ?? {}) };
  console.log(`[generate_slide] 第 ${idx} 页`);
  try {
    const data = await generatePage(idx);
    slides[String(idx)] = { index: idx, status: "generated", attempts: 1, ...data };
    console.log(`    第 ${idx} 页完成`);
  } catch (exc) {
    const name = exc instanceof Error ? exc.name : typeof exc;
    const msg = exc instanceof Error ? exc.message : String(exc);
    slides[String(idx)] = {
      index: idx,
      status: "failed",
      attempts: MAX_ATTEMPTS,
      error: `${name}: ${msg}`,
    };
    console.log(`    ⚠ 第 ${idx} 页重试 ${MAX_ATTEMPTS} 次仍失败，标记 failed 并跳过`);
  }
  return { slides, status: "generating" };
}

function routeNext(state: typeof DeckState.State): string {
  return firstPending(state) !== null ? "generate_slide" : "finalize";
}

function finalize(state: typeof DeckState.State) {
  const slides = state.slides ?? {};
  const failed = Object.entries(slides)
    .filter(([, v]) => v.status === "failed")
    .map(([k]) => Number(k))
    .sort((a, b) => a - b);
  const status = failed.length > 0 ? "generated_with_errors" : "generated";
  const total = Object.keys(slides).length;
  console.log(`[finalize] 状态=${status} | 成功 ${total - failed.length} 页 | 失败页 ${JSON.stringify(failed)}`);
  return { status };
}

function buildGraph() {
  const builder = new StateGraph(DeckState)
    .addNode("generate_slide", generateSlide)
    .addNode("finalize", finalize)
    .addEdge(START, "generate_slide")
    .addConditionalEdges("generate_slide", routeNext, {
      generate_slide: "generate_slide",
      finalize: "finalize",
    })
    .addEdge("finalize", END);

  const db = new Database("partial.db");
  return builder.compile({ checkpointer: new SqliteSaver(db) });
}

const graph = buildGraph();
const CFG = { configurable: { thread_id: "deck-001" } };

const retryAt = process.argv.indexOf("--retry");
if (retryAt !== -1) {
  const idx = Number(process.argv[retryAt + 1]);
  const snap = await graph.getState(CFG);
  const slides: Record<string, SlideUnit> = { ...(snap.values.slides ?? {}) };
  const page = slides[String(idx)];
  if (page) {
    slides[String(idx)] = { ...page, status: "pending", error: "" };
  }
  console.log(`>>> 只把第 ${idx} 页重置为 pending，其余 9 页原封不动`);
  await graph.updateState(CFG, { slides }, "generate_slide");
  await graph.invoke(null, CFG);
} else {
  await graph.invoke({ deck_id: "deck-001", page_count: 10 }, CFG);
}
```

### 第一次运行

```text
> npx tsx partial-recovery-demo.ts
[generate_slide] 第 1 页
    第 1 页完成
[generate_slide] 第 2 页
    第 2 页完成
...
[generate_slide] 第 6 页
    第 6 页完成
[generate_slide] 第 7 页
    第 1 次失败（TimeoutError: 模型响应超时（模拟）），0.03s 后重试
    第 2 次失败（TimeoutError: 模型响应超时（模拟）），0.06s 后重试
    ⚠ 第 7 页重试 3 次仍失败，标记 failed 并跳过
[generate_slide] 第 8 页
    第 8 页完成
[generate_slide] 第 9 页
    第 9 页完成
[generate_slide] 第 10 页
    第 10 页完成
[finalize] 状态=generated_with_errors | 成功 9 页 | 失败页 [7]
```

9 页到手，第 7 页有明确标记和失败原因。用户可以先看前 9 页，不用干等。

### 只补第 7 页

```text
> npx tsx partial-recovery-demo.ts --retry 7
>>> 只把第 7 页重置为 pending，其余 9 页原封不动
[generate_slide] 第 7 页
    第 7 页完成
[finalize] 状态=generated | 成功 10 页 | 失败页 []
```

看输出：**第 1 到 6 页、第 8 到 10 页，一行都没打印**。整个图只跑了 `generate_slide`（第 7 页）和 `finalize` 两步。

这里用到的两个关键动作，正是 7.4 讲过的 `updateState`：

1. 把第 7 页的 `status` 改回 `pending`（数据层）——这是"局部重做的入口"；
2. `graph.updateState(CFG, { slides }, "generate_slide")`——第三个参数 `asNode` 告诉图"就当 `generate_slide` 刚干完活"，于是图沿着 `generate_slide` 的出边（条件边 `routeNext`）继续找下一张 `pending` 的页。

如果没有 `asNode`，图就不知道该从哪继续（流程已经走到 END 了，没有下一步）。这个"改数据 + 指定身份 + 续跑"的三连，是持久化工作流里最常用的高级手法之一；7.8 的"只重改第 3 页"是一模一样的套路。

PS：慎用 `--retry` 全量重置。生产里提供"重试失败页"按钮时，只重置 `status == failed` 的那些页，别把 `generated` 的页也扫进去。扫描条件写错，就是想省 1 毛钱结果花了 10 块。

## 重放与副作用隔离：把"贵"和"脏"的调用关进笼子

恢复和重试都意味着"同一段代码会跑多次"。这段代码里如果有贵的、有副作用的操作，必须隔离：

**1. 外部调用结果缓存。** 模型调用是最贵的，用幂等键缓存；同理，如果节点里要调一个天气 API、查一次数据库、调一次 OCR，也可以缓存结果。如果外部 API 本身支持幂等键（Stripe 的 `Idempotency-Key`、支付/下单类接口大多支持），直接传过去，让对面帮你防重。

**2. 写操作用 UPSERT。** 生成完一页写 `slides` 表，用 `INSERT ... ON CONFLICT(deck_id, idx) DO UPDATE`，重跑 N 次都只有一行。

**3. 读写分离到不同节点。** 发通知、发 webhook、更新外部系统的状态机，尽量放在一个"提交节点"里，放在所有生成节点之后。万一它失败，重跑它也只是再发一次；放在生成节点里，生成重试 3 次它就发 3 次。

**4. 长时间挂起后重新读事实。** 审核挂了 3 天，恢复以后重新读一下第 2 页的需求有没有变、内容政策有没有更新，别假设暂停前的世界还成立。这一条是官方文档特别提醒的，现实中也确实踩坑——比如审核期间模型版本换了，同样的提示词输出风格全变了。

**5. 熔断。** 如果连续 5 页都失败，大概率不是页的问题，是模型服务挂了或 API Key 失效了。这时候别继续把剩下 5 页都重试 3 遍（浪费时间和钱），直接停止整批，把状态标成 `failed` 并告警。熔断的判断放在 `generateSlide` 里一个计数器就能做：连续失败数 ≥ 阈值就 `throw`，让外层接管。

## 五个常见的坑

**坑一：什么异常都重试。**

401、400、422 也重试三次，白等几秒，日志里还全是噪音。用 `isRetryable` 把"值得等"的挑出来。

**坑二：把 `failed` 当作"还没做完"。**

`routeNext` 拿 `status != generated` 判断"没做完"，结果毒丸页让图死循环到 `GraphRecursionError`。只认 `pending`。

**坑三：重试耗尽后直接 throw，导致整批失败。**

逐页生成这种可降级步骤，要 catch + 标记 + 继续；不然一页超时，前 6 页白干，回到了"整体重跑"的老路。

**坑四：幂等键漏字段。**

改了 `instruction` 却没算进键里，重做时命中旧缓存，用户看到"改了跟没改一样"。键里要放**所有影响输出的输入**。

**坑五：只在 checkpoint 里存逐页状态。**

`slides` 只放在图状态里，不写业务库。那么图和 checkpoint 一旦清理（或者换了 thread），进度和失败记录就读不到了；导出、成本统计、运营后台全都做不了。**单元状态必须落业务库，图状态只是它的运行期映像。**

## 本节小结

- 长流程里"整体重跑"太贵、"整体失败"太伤、"吞掉继续"太坑；正确姿势是部分成功：失败单元标记出来，其余照常完成，事后局部重做。
- 失败分三类：瞬时故障（退避重试）、确定性失败（不重试、标记）、毒丸（重试耗尽→隔离跳过+告警）；模型 JSON 非法可归为"少量重试"。
- 恢复粒度 = 单元（一页/一章/一个 URL），单元状态（status/attempts/error/revision/instruction/idem_key）存业务库；推进器只找 `pending`，路由不认 `failed`，避免死循环。
- 幂等键由所有影响输出的输入确定性算出，配合 `getOrCompute` 缓存成功结果，让节点重跑不重复花钱；失败不进缓存，键要包含 `instruction` 和 `revision`。
- checkpoint 是外层（流程断点续跑），单元状态是内层（部分成功、局部重做）；不可降级步骤让异常抛出，可降级步骤捕获降级。
- 局部重做的三步：`updateState` 把该单元重置为 `pending` → `asNode` 指定"就当某节点刚跑完" → `invoke(null, config)` 续跑。
- 副作用隔离：缓存外部调用、写库 UPSERT、副作用后置、长时间挂起后重读事实、连续失败熔断。
