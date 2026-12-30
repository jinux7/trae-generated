# 7.3 LangGraph 持久化执行：服务重启后如何恢复 Agent？
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

上一节咱们把领域模型搭好了：稿子有哪些状态、什么能改什么不能改、非法迁移一律抛异常。这一节回到执行层，解决 7.1 留下的那个尾巴——**内存存档，一关进程就没了**。

先做个实验，把这句话坐实。

## 实验：关掉进程，内存存档就蒸发了

拿 7.1 的 `mini-hitl.ts` 改一下，让它支持"只查状态不执行"：

```ts
// 7.1 的图，checkpointer 用的还是 MemorySaver
const graph = builder.compile({ checkpointer: new MemorySaver() });
const config = { configurable: { thread_id: "deck-001" } };

if (process.argv.includes("--status")) {
  console.log(await graph.getState(config));
} else {
  console.log(await graph.invoke({ topic: "企业 Agent 落地" }, config));
}
```

开两个终端：

```text
终端 A：npx tsx mini-hitl.ts
① [draftOutline] 调模型生成大纲
② [reviewOutline] 进入审核节点
第一次返回： { topic: '企业 Agent 落地', outline: [...], __interrupt__: [ { value: { ... }, id: '3c1f...' } ] }

终端 B（等 A 跑完再执行）：npx tsx mini-hitl.ts --status
{ values: {}, next: [], config: { configurable: { thread_id: 'deck-001' } }, tasks: [] }
```

`values` 是 `{}`、`next` 是 `[]`。明明 A 那边刚"暂停"完，B 这边啥也查不到。

原因不复杂：`MemorySaver` 把存档放在 A 进程的堆内存里。程序退出，内存回收，存档跟着没了。这玩意儿只适合写单元测试。

**所以第一步，把存档介质换掉。** 换的不是业务代码，只是 `compile({ checkpointer })` 那一个参数——这是 LangGraph 把 checkpointer 抽象成接口带来的好处。

## Checkpointer 到底存了什么

换介质之前，先搞清楚它每走一步到底往磁盘写了什么。理解了内容，你才知道哪些东西不能往状态里塞。

LangGraph 把图的执行切成一个一个**超步（super-step）**：当前这一批要跑的节点全跑完，算一个超步。每一个超步结束，运行时就会：把当前所有通道的值、下一步要执行哪些节点、这份快照的 ID 和父 ID、任务执行信息（包括哪个任务在等 interrupt）——打包存一份。

```text
  时间轴 ──────────────────────────────────────────────────────▶

  [输入]                [节点A 跑完]            [节点B 抛 interrupt]
     │                      │                         │
     ▼                      ▼                         ▼
  checkpoint 0          checkpoint 1              checkpoint 2
  next=["A"]            next=["B"]                next=["B"]
  values={topic}        values={topic,outline}    values={topic,outline}
  cid=aaa               cid=bbb, parent=aaa       cid=ccc, parent=bbb
                                                  tasks=[B: 等人工回复]
     ▲                      ▲                         ▲
     └──────────────────────┴─────────────────────────┘
              每份都有自己的 checkpoint_id，沿着 parent 串成一条链
```

一份 checkpoint 里你最常打交道的几个字段：

| 字段 | 里面是什么 | 你怎么用 |
| --- | --- | --- |
| `values` | 当前所有通道的值，也就是你的图状态 | `getState(config).values` |
| `next` | 下一步要执行的节点名，字符串数组；`[]` 表示跑完了 | 判断任务是不是卡住了、卡在谁那儿 |
| `config` | `thread_id`、`checkpoint_ns`、`checkpoint_id` | 想回到某一份快照里，就把 `checkpoint_id` 塞进 config |
| `metadata` | `source`（input / loop / update）、`step`（第几个超步）、`parents` | 排查问题时看"这一步是人改的还是节点跑出来的" |
| `createdAt` | 这份快照的生成时间 | 做"审核超时"判断的原始材料 |
| `tasks` | 这一步待执行/在执行的任务，带 `name`、`error`、`interrupts` | 看当前在等谁、上次失败原因是什么 |

PS：还有一类数据叫"待写入（pending writes）"：同一个超步里多个并行节点，A 成功、B 失败时，A 的结果会被单独记下来，恢复的时候不用重跑 A。串行图里你基本感觉不到它，但并行分支多的图里它是省钱的功臣。

### 恢复是怎么发生的

有了这些字段，恢复的逻辑就特别朴素：

```text
恢复：await graph.invoke(null, config)
  1. 拿 config 里的 thread_id 去 checkpointer 找最新 checkpoint
  2. 读出 values（接着上次的状态）和 next（下一步跑谁）
  3. 把 next 里的节点重新执行一遍（从节点代码的第一行开始！）
  4. 继续往下跑，直到结束或者又遇到 interrupt
```

第 3 步再强调一遍：**恢复不是"从节点中间那一行接着执行"**。假设 `gen_slide` 节点里先调了一次模型，再写数据库，然后节点结束了；你在"节点结束、checkpoint 还没落盘"的那一瞬间把电源拔了，恢复时整个节点会重跑，模型会被再调一次。省这次钱、防这次重复写入的办法只有一个：**让节点重跑无害**。

### durability：写到什么程度才算数

LangGraph 提供了三档持久化强度，调用 `invoke` / `stream` 时在第二个参数（config 对象）里用 `durability` 字段指定，比如 `await graph.invoke(输入, { ...config, durability: "sync" })`：

| 模式 | 什么时候落盘 | 适合 | 代价 |
| --- | --- | --- | --- |
| `"exit"` | 只在整轮结束、报错、或遇到 interrupt 时落盘 | 一次性批处理、丢了重跑也无所谓 | 进程被 kill 会丢中间进度 |
| `"async"` | 下一步执行的同时异步落盘（默认） | 绝大多数在线服务 | 极端情况下丢最后一步 |
| `"sync"` | 下一步开始前同步落盘 | 钱多、副作用重、绝对不能重跑的流程 | 每一步多一次写库延迟 |

咱们项目默认就吃 `"async"` 这档；如果你哪天发现"模型调用费用敏感、怕重复扣费"，可以在关键节点前切 `"sync"`，或者干脆把模型调用结果用幂等键缓存起来（7.5 会做）。

## 换成 SqliteSaver：本地文件存档

先把包装上：

```bash
npm install @langchain/langgraph @langchain/langgraph-checkpoint-sqlite better-sqlite3
npm install -D @types/better-sqlite3
```

```ts
import Database from "better-sqlite3";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

// better-sqlite3 是同步 API，直接传一个 Database 实例即可
const db = new Database("data/checkpoints.db");
const checkpointer = new SqliteSaver(db);

const graph = builder.compile({ checkpointer });
```

几个细节：

1. **建表是自动的。** 新版 `SqliteSaver` 首次读写时自己建表，不需要手动调 `setup()`（JS 版里 `setup()` 是 saver 内部方法，由它在首次读写时调用）。不想自己管理 `Database` 实例，也可以用 `SqliteSaver.fromConnString("data/checkpoints.db")`，它内部帮你 `new Database(...)`。
2. **数据库里会多出几张表**（`checkpoints`、`writes` 以及内部用的迁移表），具体名字不同版本略有差异，不用手改它们。
3. **JS 版没有 `check_same_thread` 参数。** `better-sqlite3` 的 `Database` 实例只能在创建它的线程里用；`SqliteSaver` 内部自己处理好了读写顺序，单进程用法不需要额外传任何参数。但别把同一个 `Database` 实例塞给 worker 线程共享。
4. **SQLite 适合单机、单进程。** 它写操作串行、并发高了会 `SQLITE_BUSY`（`database is locked`）。本地开发、演示、小流量内部工具够用；多实例部署请换 Postgres。

## 换成 PostgresSaver：生产级存档

```bash
npm install @langchain/langgraph @langchain/langgraph-checkpoint-postgres
```

```ts
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";

const DB_URI = "postgresql://postgres:postgres@localhost:5432/slidecraft?sslmode=disable";

const checkpointer = PostgresSaver.fromConnString(DB_URI);
await checkpointer.setup();          // 第一次跑要建表；幂等，重复调用没事
const graph = builder.compile({ checkpointer });
// 在这里跑你的图
```

注意两点：

- `fromConnString` 不是上下文管理器，它直接返回一个 `PostgresSaver`，连接池由它内部管理；用完可以 `await checkpointer.end()` 关闭连接池。Web 服务里一般是在启动时建一个 `pg.Pool`，用 `new PostgresSaver(pool)` 的方式把 saver 挂到全局（或依赖注入），而不是每次请求都 `fromConnString` 一次。
- 并发高的时候用 `pg.Pool` 配 `new PostgresSaver(pool)`，别每个请求都新建连接（自己建池时 `npm install pg`，它也是 `@langchain/langgraph-checkpoint-postgres` 的依赖）。

三种 saver 怎么选，一张表说清楚：

| Saver | 存在哪 | 跨进程/重启 | 并发 | 推荐场景 |
| --- | --- | --- | --- | --- |
| `MemorySaver` | 进程内存 | 不行 | 单进程 | 单测、教学 demo |
| `SqliteSaver` | 本地 `.db` 文件 | 行（同一台机器） | 差，写串行 | 本地开发、桌面工具、内部小工具 |
| `PostgresSaver` | PostgreSQL | 行 | 好，支持多实例 | 生产环境、Web 服务 |
| Redis / MongoDB 等社区 saver | 对应存储 | 行 | 看实现 | 团队已有该基础设施时 |

## 完整实验：第 3 步崩了，重启之后接着跑

现在把 7.1 的图升级成三段，故意让第 3 段失败，然后换个进程恢复。整个脚本一个文件，支持三个参数：

```ts
// durable-demo.ts
import Database from "better-sqlite3";
import { StateGraph, Annotation, START, END } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

const DeckState = Annotation.Root({
  topic: Annotation<string>,
  outline: Annotation<string[]>,
  slides: Annotation<Record<string, string>>,
});

function makeOutline(state: typeof DeckState.State) {
  console.log("[1/3] 生成大纲 ...");
  return { outline: ["为什么做", "怎么做", "案例"] };
}

function genSlide1(state: typeof DeckState.State) {
  console.log("[2/3] 生成第 1 页 ...");
  return { slides: { "1": "第 1 页：为什么做（内容略）" } };
}

function genRest(state: typeof DeckState.State) {
  console.log("[3/3] 生成第 2、3 页 ...");
  if (process.argv.includes("--fail")) {            // 模拟：模型超时 / 服务被杀
    throw new Error("模型调用超时（模拟）");
  }
  const slides: Record<string, string> = { ...(state.slides ?? {}) };
  slides["2"] = "第 2 页：怎么做（内容略）";
  slides["3"] = "第 3 页：案例（内容略）";
  return { slides };
}

function buildGraph() {
  const b = new StateGraph(DeckState)
    .addNode("make_outline", makeOutline)
    .addNode("gen_slide_1", genSlide1)
    .addNode("gen_rest", genRest)
    .addEdge(START, "make_outline")
    .addEdge("make_outline", "gen_slide_1")
    .addEdge("gen_slide_1", "gen_rest")
    .addEdge("gen_rest", END);

  const db = new Database("checkpoints.db");
  return b.compile({ checkpointer: new SqliteSaver(db) });
}

const graph = buildGraph();
const CFG = { configurable: { thread_id: "deck-001" } };

if (process.argv.includes("--status")) {
  const snap = await graph.getState(CFG);
  const slides: Record<string, string> = snap.values.slides ?? {};
  console.log("next     =", snap.next);
  console.log("已完成页面 =", Object.keys(slides).sort());
  for (const task of snap.tasks) {
    // 落盘后取回来的 task.error 是普通对象（{ name, message }），不是 Error 实例
    const lastError = (task.error as { message?: string } | undefined)?.message ?? task.error;
    console.log("待执行任务 =", task.name, "| 上次错误 =", lastError);
  }
} else if (process.argv.includes("--resume")) {
  console.log(">>> 用同一个 thread_id 恢复");
  console.log(await graph.invoke(null, CFG));
} else {
  console.log(await graph.invoke({ topic: "企业 Agent 落地" }, CFG));
}
```

第一步：带着 `--fail` 跑，让它崩在第 3 步。

```text
> npx tsx durable-demo.ts --fail
[1/3] 生成大纲 ...
[2/3] 生成第 1 页 ...
[3/3] 生成第 2、3 页 ...
Error: 模型调用超时（模拟）
    at genRest (file:///.../durable-demo.ts:22:11)
    at ...
```

进程已经退出了。注意，这时第 1、2 步的结果已经落盘，第 3 步的 checkpoint 也还在，只是带着错误。新开一个进程查一下：

```text
> npx tsx durable-demo.ts --status
next     = [ 'gen_rest' ]
已完成页面 = [ '1' ]
待执行任务 = gen_rest | 上次错误 = 模型调用超时（模拟）
```

**看 `next`：`[ 'gen_rest' ]`**。图知道下一步该跑 `gen_rest`，而且 `slides` 里第 1 页还在。再开一个进程恢复：

```text
> npx tsx durable-demo.ts --resume
>>> 用同一个 thread_id 恢复
{
  topic: '企业 Agent 落地',
  outline: [ '为什么做', '怎么做', '案例' ],
  slides: {
    '1': '第 1 页：为什么做（内容略）',
    '2': '第 2 页：怎么做（内容略）',
    '3': '第 3 页：案例（内容略）'
  }
}
```

`[1/3]` 和 `[2/3]` 都没有再打印。**只有第 3 步重跑了。**

这就是"断点续跑"的全部秘密：每步落盘 + 记录下一步 + 恢复时只跑没跑完的那一步。没有黑魔法。

PS：如果进程不是抛异常，而是被 `kill -9` 直接干掉呢？结论一样，只是"最后一步"可能丢——因为默认 `durability: "async"`。想彻底不丢，就在关键调用上传 `durability: "sync"`（例如 `graph.invoke(输入, { ...CFG, durability: "sync" })`），或者把节点拆细一点，让每步的耗时和风险都变小。

## 节点粒度：恢复的最小单位就是这个节点

上面实验里第 3 步叫 `gen_rest`，它一口气生成 2、3 两页。问题来了：如果第 2 页成功、第 3 页失败，恢复的时候会发生什么？

答案是：**整个 `gen_rest` 从头再跑，第 2 页再调一次模型。**

因为 checkpoint 记的是"节点级"的进度，它不知道节点内部执行到哪一行。所以设计节点粒度时，有一条经验法则：

> **一个节点 = 一次可重试的最小业务动作。**

生成 10 页 PPT，千万别写成一个节点里 `for (let i = 0; i < 10; i++)`。正确写法是"一次节点调用只生成一页"，用循环边回到同一个节点（7.7 的 `generateSlide` 就是这么做的）。这样每生成一页就落一次盘，第 7 页失败时，前 6 页都在存档里，恢复只重跑第 7 页。

```text
 ✗ 粗粒度节点                         ✓ 细粒度节点 + 循环边
┌────────────────────────┐          ┌──────────┐    ┌──────────────┐
│ generate_all_pages     │          │ 第1页节点 │──▶│ 第2页节点 ... │
│  for i in 1..10:       │          └──────────┘    └──────┬───────┘
│      llm(...)          │                                │ 失败
│ 中途挂 → 10 页全部重跑  │                                 ▼
└────────────────────────┘                         只重跑失败那一页
```

同理，节点里的"副作用"也要盘算清楚：

| 副作用 | 重跑一次的后果 | 怎么办 |
| --- | --- | --- |
| 调模型（按 token 计费） | 多花钱 | 幂等键 + 结果缓存；或把调用结果在节点内先查缓存 |
| 往业务表 `INSERT` 一页 | 主键冲突或重复行 | 用 `UPSERT`（`INSERT ... ON CONFLICT DO UPDATE`） |
| 发通知邮件 / webhook | 用户收到两封 | 放到节点最后；或者先查"是否已发过"；最好单独拆节点 |
| 扣费、下单 | 重复扣款，最严重 | 业务侧幂等键（订单号），外部系统去重 |
| 写导出文件 | 覆盖同名文件，通常无害 | 用固定路径，天然幂等 |

一句话：**"恰好一次"在分布式系统里是买不到的，能买到的只有"至少一次 + 幂等"。**

这里还要提醒一个反模式：**别在节点里用 `try/catch` 把异常吞掉再返回空对象。**

```ts
declare function generate(state: typeof DeckState.State): Record<string, string>;

function badNode(state: typeof DeckState.State) {
  try {
    return { slides: generate(state) };
  } catch {
    return {};          // 图以为这一步成功了，后面继续跑，状态却缺了东西
  }
}
```

吞掉异常之后，LangGraph 会认为这个节点成功完成，继续往下走，结果后面的节点拿着不完整的状态一路跑偏。正确做法只有两条：要么让异常抛出去（LangGraph 记下错误、`next` 停在当前节点，等人来恢复），要么显式把失败写进状态（`{ slides: { ..., "7": { status: "failed" } } }`）并由路由决定后面怎么走。7.5 和 7.8 用的是后者——因为单页失败不该阻塞整份稿子。

## 存档会越长越大：体积、清理与并发

持久化不是免费的，它会带来三个运维问题。

### 1. checkpoint 体积

LangGraph 默认每一步都把**所有通道的值**完整存一份。这意味着状态里放了什么，每一步就存多大的东西。

- 状态里放 10 页 Markdown 正文，大概几十 KB，没问题；
- 状态里放 base64 的图片、一整份生成的 PPTX 二进制，那就是几十 MB × 步数，数据库很快就会告警。

原则：**大产物放对象存储/文件系统，状态里只放路径或 ID。** 比如 `{ slide_assets: { "3": "s3://bucket/deck-001/slide-3.png" } }`。

另外，如果你有一个只追加的长列表通道（比如消息历史），可以了解一下 1.x 的 `DeltaChannel`，它只存增量，能显著压小体积。

### 2. 清理

一个 thread 就是一个任务的生命周期，任务结束后它的 checkpoint 没有长期保留的必要（除非你要做审计或时间旅行回放）。

```ts
// 任务导出成功、确认不再需要"回到过去"之后
await checkpointer.deleteThread("deck-001");
```

或者按业务策略定期清理：导出成功 30 天后的 thread 全删；审核中、生成中的 thread 永不删。注意**别把还在等你审核的 thread 清了**——那等于把暂停中的任务直接删档。另外，清理 checkpoint 不会影响业务库里的稿子，这也是前面强调"两套存储分开"的好处。

查询历史时也记得加 `limit`，别一次把几十步的快照全读出来：

```ts
for await (const snap of graph.getStateHistory(CFG, { limit: 5 })) {
  console.log(snap.metadata?.step, snap.metadata?.source, snap.next);
}
```

### 3. 并发与锁

这是最关键的一条：**同一个 `thread_id`，同一时刻只能有一个执行者在跑。**

LangGraph 的 checkpointer 没有替你实现"分布式互斥锁"。如果用户把"通过"按钮点了两次，或者队列重复投递了同一个任务，两个进程同时跑到同一个 thread 上：

- 两个执行各自读同一份快照；
- 各自生成新 checkpoint，写着不同的 `checkpoint_id`，`parent` 却指向同一份；
- 后写的可能把先写的覆盖掉，状态悄悄丢了。

解决办法是在应用层按 `thread_id` 加锁，常见几种：

| 做法 | 说明 |
| --- | --- |
| 数据库唯一约束 / 状态抢占 | `UPDATE jobs SET status='running' WHERE thread_id=? AND status='idle'`，影响行数为 1 才执行 |
| Redis 分布式锁 | `SET lock:thread:{id} token NX EX 120`，执行完释放 |
| 消息队列去重 | Kafka key / SQS FIFO 的 message deduplication |
| 数据库行锁 | `SELECT ... FOR UPDATE` 锁住作业记录 |

顺手还能解决"重复点击"的体验问题：第二次点直接返回"任务正在处理中"。

PS：不同 `thread_id` 之间是完全并行的，互不影响。SQLite 并发差是因为它整个库一把写锁，不是 thread 的问题；Postgres 上并行的 thread 各写各的行，没问题。

## 五个必踩的坑

**坑一：`thread_id` 传了整数、或者每次请求新生成的 UUID。**

`thread_id` 建议统一用字符串（`crypto.randomUUID()` 或者业务 ID），并且持久化在业务表里。7.1 说过，`thread_id` 变了就是另一条命，恢复时查不到状态，表现是"图又从头跑了一遍"。

**坑二：忘了 `compile({ checkpointer })`。**

不配 checkpointer 的图，`interrupt()` 根本没地方保存现场，一跑到这儿就报错；就算不报错，之后 `getState`、恢复也统统做不了（`getState` 会直接抛 `GraphValueError: No checkpointer set`）。

**坑三：把 `MemorySaver` 带上了生产。**

自己测的时候一直是好的（同一进程），一上多实例就"任务丢了"。检查 `compile` 那一行。

**坑四：业务数据写进状态里，但忘了同步。**

状态和业务库两套真相，一定要约定一个同步顺序。咱们项目的约定是：**节点先写业务库（UPSERT），再返回状态更新**。哪怕 checkpoint 没写成，重跑节点时读业务库也能看到已生成的结果（配合幂等键不会重新调模型）。反过来的顺序（先返回状态、后写库）是不能接受的——状态说生成了，库里没有。

**坑五：拿 checkpoint 当数据库用。**

"反正 checkpoint 里都存着 values，我导出的时候直接读 checkpoint 好了。"短期省事，长期灾难：checkpoint 格式是 LangGraph 的内部结构，跨版本升级可能变；而且清理策略和业务生命周期对不上。`values` 是给图执行用的，业务查询请读业务表。

## 本节小结

- 每经过一个超步，checkpointer 就把"状态值 + 下一步节点 + 快照 ID + 任务信息"存一份；恢复时读出最新一份，把 `next` 里的节点从开头重跑。
- `durability` 三档：`exit` 最省最脆、`async` 默认、`sync` 最稳最慢；生产别用 `MemorySaver`。
- `SqliteSaver`（本地文件，建表自动、单机）与 `PostgresSaver`（`fromConnString` + `setup()`，生产多实例）只需换 `compile({ checkpointer })`，图代码不动。
- 节点是恢复的最小单位：一个节点只做一次可重试的动作，多页生成用循环边而不是节点内 for 循环；节点重跑必须幂等，别吞异常。
- checkpoint 体积靠"大产物放外部存储、状态只放 ID"控制，任务结束用 `deleteThread` 清理；同一 `thread_id` 必须串行，用数据库抢占、Redis 锁或队列去重实现互斥。
- 到这里，"服务重启后从断点继续"已经成立。下一节解决另一半：怎么让人工在暂停点看内容、改内容、给结论。
