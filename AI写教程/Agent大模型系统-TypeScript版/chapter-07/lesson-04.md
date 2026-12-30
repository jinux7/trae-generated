# 7.4 LangGraph 人工审核：暂停、批准、修改与恢复工作流
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

7.3 讲完存档，现在图已经能"崩了接着跑"。但企业流程里最常见的"停"，不是崩了，而是——**等人**。

等人这件事，比崩了难伺候多了：人可能改主意、可能改内容、可能一天不理你、可能手快点两下。这一节把 LangGraph 里跟人打交道的 API 彻底讲清楚：`interrupt()` 到底怎么工作、`new Command({ resume: ... })` 的值到哪去了、人工想改中间状态有哪两条路、审核超时和取消怎么办。

## 先把 interrupt 的机制拆开看

很多同学用 `interrupt()` 是照抄示例，能跑就行，结果一遇到"改了简历"就懵。咱们把它拆成"第一次"和"第二次"来看。

### 第一次调用：抛异常 → 存现场 → 返回

你在节点里写：

```ts
function reviewOutline(state: typeof ReviewState.State) {
  const decision = interrupt({ type: "outline_review", outline: state.outline });
  // 下面这行，第一次执行根本到不了
  return { decision };
}
```

第一次执行到 `interrupt(...)` 时，它做的事是：**抛出一个特殊的内部异常（`GraphInterrupt`）**，把参数 `{"type": "outline_review", ...}` 挂在这个异常上。运行时的调度器接住这个异常，做三件事：

1. 把"这个任务正在等人工"写进 checkpointer（连同刚才的 checkpoint）；
2. 结束这一轮调用，把中断信息放进返回值（默认 v1 形态是 `result.__interrupt__`，里面是一组 `Interrupt` 对象，带 `value` 和 `id`）；
3. 进程该干嘛干嘛去。

### 第二次调用：重跑节点 → 这次 interrupt 返回值

人工有结果了，同一个 `thread_id` 再调一次：

```ts
await graph.invoke(new Command({ resume: { action: "approve" } }), config);
```

这次运行时从 checkpoint 读出 `next: ["review_outline"]`，于是**把 `review_outline` 从头再执行一遍**：

- 节点开头到 `interrupt()` 之前的代码，重新跑一次；
- 再到 `interrupt(...)` 这一行，这次它不再抛异常，而是**直接把 `new Command({ resume: ... })` 里那个值返回**；
- 于是 `decision` 拿到 `{"action": "approve"}`，节点继续往下走，返回状态更新。

```text
第一次 invoke(输入)                     第二次 invoke(new Command({ resume: 值 }))
────────────────────                   ──────────────────────────────────
review_outline 开始                     review_outline 开始（从头！）
  │ 读 state                              │ 读 state
  │                                       │
  ├─ interrupt(payload) ──┐               ├─ interrupt(payload) ──┐
  │  抛 GraphInterrupt    │               │  这次不抛，直接返回 ◀──┼── resume 值
  │                       ▼               │                        │
  │              存 checkpoint            ▼                        │
  │              返回 __interrupt__      decision = resume 值       │
  │                                       │ 校验、写回 state         │
  ✗ 进程可以退出                          ▼ 返回对象，继续下一个节点
```

这里有三条推论，请务必记住：

- **`interrupt()` 前面的代码会被执行两次**（甚至 N 次，如果反复暂停恢复）。所以那部分代码不能有副作用、不能有随机性、不能调计时器。
- **恢复时轮不到 `interrupt()` 前面的代码"被跳过"**，它就是重跑。这也是为什么生成大纲要单独放一个节点，而不是写在 `review_outline` 里、interrupt 的前面。
- **`interrupt()` 的返回值，就是那一次 `new Command({ resume: ... })` 传进来的值本身**。你传对象就是对象，传字符串就是字符串。想要类型校验，后面会讲 `responseSchema`。

## new Command({ resume }) 的语义

`Command` 是 LangGraph 里"命令"的载体，`resume` 参数专门用来回答中断。几个细节：

### 1. 一次 resume 只回答一个中断

最常见的写法是传一个对象，让节点自己解释：

```ts
// revisedOutline 是审核人改过的大纲条目数组
const revisedOutline: OutlineItemDict[] = [];

new Command({ resume: { action: "approve", comment: "" } });
new Command({ resume: { action: "approve", outline: revisedOutline } });   // 改了再通过
new Command({ resume: { action: "revise", outline: revisedOutline } });    // 改了，但还要再审
new Command({ resume: { action: "reject", comment: "方向不对" } });
```

如果你的图里同时有多个中断在等（比如两个并行分支各自 `interrupt()`），那就得用 **中断 ID → 回复值** 的映射，一次回答多个：

```ts
const pending = (await graph.getState(config)).tasks;           // 每个 task 的 interrupts 里有 id
const resumeMap: Record<string, string> = {};
for (const t of pending) {
  const first = t.interrupts[0];
  if (first?.id) resumeMap[first.id] = "同意";
}
await graph.invoke(new Command({ resume: resumeMap }), config);
```

咱们这个项目是串行流程，同一时刻只有一个审核，用不到映射，但要知道有这个形态，面试也爱问。

### 2. 同一个节点里放多个 interrupt，是按顺序匹配的

官方文档里写得很明白：节点里如果有多个 `interrupt()` 调用，恢复时按照**它们在本次任务里被调用到的顺序**去匹配 resume 值。这就带来一条铁律：

> 同一个节点里，`interrupt()` 的调用次数和顺序必须是确定的。

不要在 interrupt 前面写"如果用户选了 A 就跳过第二个 interrupt"这种逻辑，也不要在 `while (true)` 里反复调用 interrupt 做输入校验。官方推荐的校验姿势是：**一个节点只调用一次 `interrupt()`，校验不通过就把错误写回状态、用条件边绕回这个节点再来一次**。咱们 7.7 的"改了还要再审"就是这种写法——`review_outline` 节点里只有一个 `interrupt()`，revise 分支靠条件边回到它自己。

### 3. resume 值必须能序列化，而且简单

`interrupt()` 的 payload 和 `new Command({ resume: ... })` 的值都会被写进 checkpoint 或经由运行时传递。`{"action": "approve", "outline": [...]}`、字符串、数字、布尔都属于"合理范围"；**别塞自定义类的实例、别塞函数、别塞 `Date`、`Map`、`Set` 这类不能原样 JSON 往返的花哨类型**。payload 里也尽量别放整份 PPTX 的二进制，放 URL 或 ID。

PS：1.x 里 `interrupt(value, { responseSchema: schema })` 可以传一个 Zod schema（或一段 JSON Schema），客户端拿到 schema 后能渲染成带类型的表单；resume 值会按这个 Zod schema 解析校验，不合法会抛 Zod 校验错误，而且**不会把这次中断当成已作答**，可以用同一个 `thread_id` 重传一个合法值。想要强类型可以直接用；咱们为兼容性起见，手动 `ApprovalDecision.fromDict()` 校验也一样。

### 4. 中途想"查一下状态"，随时都可以

`graph.getState(config)` 是不执行、只读取的。UI 上"我的任务卡在哪了"这类需求全部靠它：

```ts
const snap = await graph.getState(config);
snap.values                          // 图状态：大纲、已生成页、decision ...
snap.next                            // ["review_outline"] → 等审核；[] → 跑完了
snap.tasks[0].interrupts             // 每个中断的 value / id / response_schema
snap.createdAt                       // 当前这份快照的创建时间（判断审核等了多久）
snap.metadata?.source                // input / loop / update
```

## 人工要改中间状态，有两条路

"审核人把第 2 页标题改了"这件事，落到代码上有两种实现方式，新手经常选错。

### 路一：修改跟着 resume 一起传回去（推荐用于审核现场）

人工的"修改"与"决策"本来就是一起发生的：我看了大纲，改了个标题，然后点通过。所以最自然是把它们打包成一个 resume 值：

```ts
const resume = {
  action: "approve",
  comment: "第 2 页标题改长了点",
  outline: [
    { index: 1, title: "为什么现在做 Agent", key_points: ["模型能力够了", "工具生态成熟"] },
    { index: 2, title: "三个真实落地场景", key_points: ["客服", "研发", "运营"] },
    // ... 其余页保持原样
  ],
};
await graph.invoke(new Command({ resume }), config);
```

节点里接住，走领域校验，再写回状态：

```ts
import { ApprovalDecision, Outline } from "./slidecraft/domain";

function reviewOutline(state: typeof ReviewState.State) {
  const payload = interrupt({ type: "outline_review", outline: state.outline });
  // 7.2 领域规则在这里校验：先用当前图状态还原出 current 值对象
  const current = Outline.fromList(state.outline, state.outlineVersion ?? 1);
  const decision = ApprovalDecision.fromDict(payload, current);
  if (decision.outline !== null) {
    return {
      outline: decision.outline.toList(),
      outlineVersion: decision.outline.version,
      decision: { action: decision.action, comment: decision.comment },
    };
  }
  return { decision: { action: decision.action, comment: decision.comment } };
}
```

优点：**原子**——审核结论和修改内容一起进状态，一起落 checkpoint，不会出现"改了但决定没提交"的中间态；而且修改要过领域校验。

缺点：能改什么由节点代码说了算，拓展性一般。

### 路二：用 `updateState` 直接给状态打补丁

LangGraph 还给了个绕过节点的口子：`graph.updateState(config, values, asNode?)`。它会**生成一份新的 checkpoint**（`metadata.source = "update"`），把 `values` 按 reducer 合进状态，不会修改旧的快照——旧历史还在，随时能查。

```ts
await graph.updateState(config, { outline: newOutline, outlineVersion: 2 });
```

什么时候用这条路？

- 后台管理员修正数据，不需要走审核流程；
- 你的状态要支持"草稿自动保存"，审核页面上每次暂存都调一次；
- 系统给某个字段补一个默认值、或者做一次人工修复；
- 7.8 的"只重跑第 3 页"：把人家的局部修改指令写进状态，还要指定 `asNode` 来决定下一步跑谁。

`updateState` 有三个必须知道的特性：

1. **它只是改数据，不回答中断**。如果图正停在 `interrupt()` 上，你 `updateState` 完再 `invoke(null, config)`，图会重新执行那个被中断的节点，然后**再次停在 `interrupt()` 上**（这回它看到的是你改过的状态）。想解除等待，还是得 `new Command({ resume: ... })`。
2. **有 reducer 的通道是"合并"不是"覆盖"**。比如 `messages` 挂了 `addMessages`（即 `messagesStateReducer`），你 `updateState(config, { messages: [...] })` 是往后面追加；想替换得另外处理。
3. **`asNode` 决定"这次更新算谁写的"**，也就决定了下一步是谁。默认是上次更新状态的节点。这个参数在"改完状态后想让图从指定位置继续"时非常关键，7.8 会详细演示。

| 对比 | resume 携带修改 | `updateState` 打补丁 |
| --- | --- | --- |
| 触发时机 | 回答某次 interrupt 时 | 任何时候（包括流程跑完以后） |
| 走不走领域校验 | 走，节点里校验 | 不走，你自己负责 |
| 和审核决策的一致性 | 天然原子 | 可能只改了数据没改决策 |
| 能否解除中断 | 能 | 不能 |
| 典型用途 | 审核时改标题、改要点 | 后台修正、局部修改、重置失败页、指定 `asNode` 续跑 |

记一句话：**"人正在审核 -> resume 带修改；人不在审核，只是系统/管理员改数据 -> updateState。"**

## 审核超时与取消：interrupt 没有超时

得先泼一盆冷水：**`interrupt()` 会无限期等下去**，它没有 `timeout` 参数。这是设计选择，不是缺陷——挂多久都能恢复，本来就是持久化执行的价值。但业务上你总得回答"审了一天没人理怎么办"。

答案不在图里，在图外面：

```text
审核任务表 review_tasks(thread_id, status='pending', created_at)
        │
        │ 每 5 分钟跑一次的定时任务
        ▼
  created_at 超过 24 小时？
        │ 是
        ├──▶ 发提醒（邮件 / IM）
        │
        └──▶ 超过 72 小时仍无结论 → 自动取消：
               graph.invoke(new Command({ resume: { action: "cancel", comment: "审核超时自动取消" } }), config)
               → 节点里把 action=cancel 当作 reject 处理，写审计记录
```

注意，**超时取消不是"删掉 thread"**。删掉 thread 你就丢了现场、也丢了审核记录。正确做法是把取消也当成一种人工结论，走 resume 进图，让领域模型记录"因超时取消"，以后要复盘还有据可查。

取消也可以用 `graph.updateState` + 结束流程，但那样绕开了节点里的审计逻辑，不推荐。还有一种粗暴玩法是直接 `checkpointer.deleteThread(threadId)`——只在"用户主动删除任务、不留痕"的产品需求里才这么干。

同理，**"用户想撤销刚才的通过"** 也别想着把图倒回去。两个办法：

- 产品层面：通过的稿子允许"重新送审"，那是一个新的审核任务、新的 resume，走 revise 逻辑；
- 技术层面：`getStateHistory` 能拿到旧快照，从旧快照分叉（用那份快照的 `config` 调 `invoke(null, snapshot.config)`）——但官方文档明确说了，回放到旧快照会**重新执行它之后的节点，包括重新触发 interrupt**。这是"时间旅行"，适合调试，不适合直接当业务撤销用。

## 完整可运行：大纲生成 → 审核 → 批准 / 修改 → 继续

下面这个脚本把上面的东西全串起来。它用 SQLite 存档，所以你可以中间按 `q` 退出，重新跑的时候状态还在。

```ts
// review-cli.ts
import Database from "better-sqlite3";
import { StateGraph, Annotation, START, END, interrupt, Command } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import type { OutlineItemDict } from "./slidecraft/domain";

interface ReviewDecision {
  action: "approve" | "revise" | "reject";
  comment: string;
}

const ReviewState = Annotation.Root({
  topic: Annotation<string>,
  outline: Annotation<OutlineItemDict[]>,        // [{ index: 1, title: "...", key_points: [...] }]
  outlineVersion: Annotation<number>,
  decision: Annotation<ReviewDecision | null>,   // { action: "approve|revise|reject", comment: "..." }
  result: Annotation<string>,
});

function draftOutline(state: typeof ReviewState.State) {
  const t = state.topic;
  return {
    outline: [
      { index: 1, title: `${t}：为什么`, key_points: ["背景", "痛点"] },
      { index: 2, title: `${t}：怎么做`, key_points: ["路径", "案例"] },
      { index: 3, title: `${t}：下一步`, key_points: ["行动建议"] },
    ],
    outlineVersion: 1,
  };
}

function reviewOutline(state: typeof ReviewState.State) {
  // ⚠️ interrupt 之前的代码每次恢复都会重跑，这里只读 state，不做任何副作用
  const payload = {
    type: "outline_review",
    version: state.outlineVersion ?? 1,
    outline: state.outline,
    actions: ["approve", "revise", "reject"],
  };
  const decision: Record<string, unknown> = interrupt(payload);

  // 下面这行开始，只会在恢复后执行
  const action = String(decision.action ?? "");
  if (action !== "approve" && action !== "revise" && action !== "reject") {
    throw new Error(`不支持的审核动作：${JSON.stringify(decision.action)}`);
  }

  const update: typeof ReviewState.Update = {
    decision: { action, comment: String(decision.comment ?? "") },
  };
  const revised = decision.outline as OutlineItemDict[] | undefined;
  if ((action === "approve" || action === "revise") && revised != null) {
    if (revised.some((item, i) => item.index !== i + 1)) {
      throw new Error("修改后的大纲页码必须连续");
    }
    update.outline = revised;
    update.outlineVersion = (state.outlineVersion ?? 1) + 1;
  }
  return update;
}

function routeAfterReview(state: typeof ReviewState.State): string {
  const action = state.decision?.action;
  if (action === "approve") return "generate";
  if (action === "revise") return "review_outline";
  return END;
}

function generateAll(state: typeof ReviewState.State) {
  const titles = state.outline.map((i) => i.title).join(" / ");
  return {
    result: `按 v${state.outlineVersion ?? 1} 大纲生成了 ${state.outline.length} 页：${titles}`,
  };
}

function rejected(state: typeof ReviewState.State) {
  const comment = state.decision?.comment ?? "";
  return { result: `审核驳回：${comment || "无备注"}` };
}

const builder = new StateGraph(ReviewState)
  .addNode("draft_outline", draftOutline)
  .addNode("review_outline", reviewOutline)
  .addNode("generate_all", generateAll)
  .addNode("rejected", rejected)
  .addEdge(START, "draft_outline")
  .addEdge("draft_outline", "review_outline")
  .addConditionalEdges("review_outline", routeAfterReview, {
    generate: "generate_all",
    review_outline: "review_outline",
    [END]: "rejected",
  })
  .addEdge("generate_all", END)
  .addEdge("rejected", END);

const db = new Database("review.db");
const graph = builder.compile({ checkpointer: new SqliteSaver(db) });
```

再写一个交互循环，故意做得很朴素（CLI 嘛，能说明问题就行）：

```ts
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";

const rl = createInterface({ input: process.stdin, output: process.stdout });

function showPending(payload: { version: number; outline: OutlineItemDict[] }): void {
  console.log(`\n待审核大纲 v${payload.version}：`);
  for (const item of payload.outline) {
    console.log(`  ${item.index}. ${item.title}   要点：${(item.key_points ?? []).join("、")}`);
  }
}

async function ask(
  payload: { version: number; outline: OutlineItemDict[] },
): Promise<Record<string, unknown> | null> {
  showPending(payload);
  const raw = (await rl.question("操作 [a=通过 / e <页码> <新标题> / r=驳回 / q=退出] > ")).trim();
  if (raw === "q") return null;
  if (raw === "a") return { action: "approve" };
  if (raw === "r") {
    return { action: "reject", comment: (await rl.question("驳回理由：")).trim() };
  }
  if (raw.startsWith("e ")) {
    const [indexStr, ...titleParts] = raw.slice(2).split(" ");
    const outline = payload.outline.map((item) => ({ ...item }));
    outline[Number(indexStr) - 1].title = titleParts.join(" ").trim();
    return { action: "revise", outline, comment: `第 ${indexStr} 页标题已改` };
  }
  return ask(payload);
}

async function main(): Promise<void> {
  const threadId = process.argv[2] ?? `deck-${randomUUID().replace(/-/g, "").slice(0, 6)}`;
  const config = { configurable: { thread_id: threadId } };
  console.log("thread_id =", threadId);

  const snap = await graph.getState(config);
  if (Object.keys(snap.values).length === 0) {
    console.log("新任务，启动图 ...");
    await graph.invoke({ topic: process.argv[3] ?? "企业 Agent 落地" }, config);
  }

  while (true) {
    const current = await graph.getState(config);
    const pending = current.tasks.flatMap((task) => task.interrupts);
    if (pending.length === 0) {
      console.log("流程结束：", current.values.result);
      break;
    }
    const reply = await ask(pending[0].value as { version: number; outline: OutlineItemDict[] });
    if (reply === null) {
      console.log(`已退出。任务仍挂起，下次运行：npx tsx review-cli.ts ${threadId}`);
      break;
    }
    await graph.invoke(new Command({ resume: reply }), config);
  }
  rl.close();
}

await main();
```

跑一遍看看（输入用 `>` 标出）：

```text
$ npx tsx review-cli.ts deck-001 "企业 Agent 落地"
thread_id = deck-001
新任务，启动图 ...

待审核大纲 v1：
  1. 企业 Agent 落地：为什么   要点：背景、痛点
  2. 企业 Agent 落地：怎么做   要点：路径、案例
  3. 企业 Agent 落地：下一步   要点：行动建议
操作 [a=通过 / e <页码> <新标题> / r=驳回 / q=退出] > e 2 三个真实落地场景

待审核大纲 v2：
  1. 企业 Agent 落地：为什么   要点：背景、痛点
  2. 三个真实落地场景   要点：路径、案例
  3. 企业 Agent 落地：下一步   要点：行动建议
操作 [a=通过 / e <页码> <新标题> / r=驳回 / q=退出] > a
流程结束： 按 v2 大纲生成了 3 页：企业 Agent 落地：为什么 / 三个真实落地场景 / 企业 Agent 落地：下一步
```

注意中间的 v2：`e 2 ...` 发的是 `action=revise`，节点沿条件边回到自己，又 `interrupt()` 了一次，所以你看到的是**修改后的新大纲**再确认一遍，通过后才生成。这就是"改了还要再审"的循环。

再试一个更有意思的场景：输入 `e 2 ...` 之后直接按 `q` 退出，然后关掉终端，重新执行 `npx tsx review-cli.ts deck-001`——待审核的 v2 大纲还在，接着审就行。**整个循环没有一处"等待"，每次运行都是"读状态 → 问一句 → 写状态 → 退出"。**

## 五个必踩的坑

**坑一：把 `interrupt()` 包进 `try/catch`。**

`interrupt()` 靠抛特殊异常来暂停。你一个大 `catch` 下去，异常被吞，图以为节点正常结束了，结果 `decision` 压根没赋值，变量未定义直接炸，或者更糟——你给 `catch` 里写了个默认值，流程悄悄往下走了，审核等于没审。

```ts
// 绝对不要
let decision: unknown;
try {
  decision = interrupt(payload);
} catch {
  decision = { action: "approve" };    // 灾难：审核被悄悄跳过
}

// 正确：interrupt 单独一行，周围不放 try
```

**坑二：在 `interrupt()` 之前做副作用。**

比如"进入审核节点先给审核人发一封邮件通知"。恢复时节点重跑，邮件又发一封。正确做法是把通知放在**前一个节点**（提交审核的节点）里，或者用"已通知"标记做幂等。

**坑三：interrupt 之前有非确定性逻辑。**

```ts
function reviewOutline(state: typeof ReviewState.State) {
  if (Math.random() < 0.1) {      // ✗ 恢复时可能走另一个分支
    // ... 走了另一个分支，interrupt 的调用位置、次数都对不上
  }
  const payload = interrupt({ type: "outline_review", outline: state.outline });
  return { decision: payload };
}
```

重跑时如果是另一个分支，interrupt 的调用位置、次数对不上，恢复就会挂错或者报错。同理，别在 interrupt 之前调模型——重跑时会再调一次（又花钱，结果还可能不一样）。**生成放上一个节点，审核节点只做"问—收—校验—写回"。**

**坑四：`thread_id` 对不上。**

前端传给"恢复接口"的 `thread_id` 跟发起时不是同一个，比如第一次用 `deck-001`，恢复时后端又生成一个新 UUID。表现是：图从 START 重新跑了一遍（新的 thread），或者 `getState` 返回空。**发起任务时就把 `thread_id` 写进业务表 `generation_jobs`，恢复时只认这一列。**

**坑五：用 `updateState` 改完状态，以为中断就解除了。**

`updateState` 不改 `next`，也不回答 interrupt。审核还挂着，你只是把大纲换了；要往下走，还得 `new Command({ resume: ... })`。反过来，如果你 `updateState` 时指定了 `asNode: "review_outline"`，那下一步会重新进入 `review_outline` 并再次 interrupt——搞清楚这两个 API 各自的职责，别混着用。

## 本节小结

- `interrupt()` 第一次抛特殊异常 → 运行时存 checkpoint、返回 `__interrupt__`；恢复时节点从头重跑，这次 `interrupt()` 直接返回 `new Command({ resume: ... })` 的值；`interrupt()` 之前的代码不能有副作用和随机性。
- 一次 resume 回答一个中断；多个并行中断用 `{ [interruptId]: 值 }` 映射；同一节点内多个 interrupt 按调用顺序匹配，别条件跳过、别循环调用；校验失败用条件边绕回节点再来一次。
- 人工改状态两条路：审核现场改 → 跟着 `resume` 传回去走领域校验；审核之外改 → `updateState` 打补丁（产生 `source=update` 的新快照，不减旧历史，不解除中断，`asNode` 影响下一步）。
- `interrupt()` 没有超时，超时/取消靠外部定时任务 + 一次 `new Command({ resume: { action: "cancel" } })`，把取消也当作一种人工结论留痕；别直接删 thread。
- 审核 UI 就两个接口：读 `getState`（返回 interrupt payload）和写 `invoke(new Command({ resume: ... }))`；CLI 用"读状态 → 问一句 → 写状态 → 退出"的循环就能实现，退出不丢进度。
- 五个坑：吞掉 `GraphInterrupt`、interrupt 前做副作用、interrupt 前有非确定性、`thread_id` 不一致、用 `updateState` 代替 resume。
