# 7.1 Agent 持久化工作流导读：暂停、修改与继续执行
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

前面几章里，咱们做的 Agent 大多是"问一句、答一句"的形态：用户发消息 → 模型想 → 调工具 → 再想 → 回消息。进程活着，循环就转着；进程一停，啥都没了。

这套东西拿来跑 demo 很爽，但放到企业里，很快就会撞墙。这一节咱们先不讲什么高深 API，先把墙撞一遍，撞疼了，后面的持久化、中断、恢复你才会觉得"哦，原来是为这个"。

## 一个让你加班的真实需求

假设老板给了你这么个需求：

> 做一个 AI 演示文稿 Agent。用户输入主题、受众和页数，Agent 先出一份大纲；大纲必须经过市场部同事审核，同事可以改标题、删页、加页；审完以后 Agent 再逐页生成内容；最后导出成 PPTX 文件。

你听完觉得不难，前面学过 LangGraph 状态图，画一画就完事了：

```text
主题 → 生成大纲 → 人工审核 → 逐页生成 → 导出 PPTX
```

然后你动手做了一个聊天式版本：用户发消息，模型生成大纲，回复给用户；用户回"可以"，模型再继续生成。写完自己测了两遍，跑通了。开心下班。

第二天早上，需求方发来三条消息：

1. "昨天下午我审核到一半电脑合盖了，回来再看，大纲没了，得重头输入主题。"
2. "市场部总监说这个大纲不行，驳回。你系统里怎么直接把它当通过往下生成？"
3. "刚才第 7 页生成超时了，我刷新页面，前面 6 页全没了，又花了十几块钱重新生成。"

你看，三个问题，其实是一个问题：**你这个 Agent 的所有进度，都活在内存里，活在一段函数调用栈里。**

聊天式 Agent 默认了三个假设：任务一次跑完、状态只在这个进程里、出错就整体重来。而企业里的流程，恰好把这三条全打破了。

- 任务很长，中间要等人：审核可能等一小时，也可能等一天；
- 状态必须离开进程：审批人用的是另一个浏览器、另一台电脑；
- 失败是常态：模型超时、限流、返回的 JSON 少个括号，都很正常；
- 服务会重启：发版、扩容、机器半夜宕机，谁也没法保证进程一直在。

所以这章要解决的问题就一句话：**让 Agent 能在任意一步停下来，把现场保存好；等条件满足了，再从那一格接着往下走，而不是从头再来。**

## 先做个"很痛"的小实验

咱们别急着上框架，先用二十行纯 TypeScript 感受一下痛点。

```ts
// naive-pipeline.ts
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callLlm(page: number): Promise<string> {
  await sleep(1000);                   // 假装模型在思考
  return `第 ${page} 页内容，花了 1 元和 1 秒`;
}

async function main(): Promise<void> {
  const pages: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const text = await callLlm(i);
    pages.push(text);                  // 进度只存在这个数组里
    console.log(text);
  }
  console.log("全部完成，开始导出：", pages.length, "页");
}

await main();
```

用 `npx tsx naive-pipeline.ts` 运行以后，在第 3 页打印出来的时候按一下 Ctrl+C（或者直接把终端关掉）。

再运行一次，你会发现它老老实实从第 1 页重新开始。已经花掉的钱、已经等过的时间、已经生成的 2 页内容，全没了——因为它们从头到尾只活在 `pages` 这个局部变量里。

注意，这里的病根不是"没有用数据库存结果"。哪怕你每生成一页就写进数据库，问题也还剩一半：

- 你怎么知道整个任务"走到哪一步了"？
- 恢复的时候，是继续生成第 3 页，还是重新出一版大纲？
- 如果恢复的时候需要人工先改一下大纲，你改的是哪条记录？改完从哪继续？

这些问题的答案是：除了**业务数据**，你还需要保存**执行现场**——当前运行到哪个节点、下一步该跑谁、哪些节点在等人工回复。

这就是持久化执行要干的事。

## 什么是持久化执行（Durable Execution）

这个词听起来挺唬人，其实一句话就能说清楚：

> **把"程序执行到哪了"也当作数据，定期存到可靠的存储里；进程挂了、或者人走开了，换一个进程把它读回来接着跑。**

打个比方。你玩单机游戏，打到第三关打 boss 中途没电了。要是没有存档，开机就得从第一关重新打。有了自动存档，开机读档，boss 的血量、你的装备、地图上开过的门都还在，接着打就行。

持久化执行就是给 Agent 做"自动存档"。只不过存档里存的不只是血量金币，而是三样东西：

1. **状态数据**：目前生成的大纲、已经完成的页面、用户给的要求；
2. **执行位置**：现在走到了哪个节点，下一步准备执行谁；
3. **等待条件**（如果有）：正在等哪个人回复、等的是哪种审批。

它和"把聊天记录存数据库"是两码事。聊天记录存的是**说过的话**，持久化执行存的是**流程走到哪、下一步做什么**。前者是内容，后者是控制流。

这里还要补一个非常容易忽略的前提：**能恢复，是因为每一步都可以重放**。

存档恢复时，LangGraph 不会从节点中间那一行代码接着跑，而是从某个节点的开头重新执行这个节点。所以节点里的代码必须具备一个性质：**重复执行一次，结果和效果是一样的**。这个性质叫**幂等（idempotent）**。

举个反例：节点里"调用模型生成第 3 页"之前，你先执行了"给用户发一封邮件通知"，然后节点在发完邮件之后崩了。恢复时这个节点会从头再跑，用户就会收到两封邮件。正确做法是把这种有副作用的动作放到节点末尾，或者用幂等键去重。这个坑，7.3 和 7.5 会反复讲。

## 四个必须分清楚的词：thread、checkpoint、checkpointer、thread_id

LangGraph 里，持久化相关的名词不多，但新手特别容易混。咱们一次摆正：

| 名字 | 是什么 | 类比 |
| --- | --- | --- |
| `checkpointer` | 存档器，负责读写的组件。`MemorySaver`、`SqliteSaver`、`PostgresSaver` 都是它 | 存档介质（内存卡 / 硬盘 / 云存档） |
| `thread`（线程） | 一条独立的任务线，同一 thread 里的所有 checkpoint 串在一起 | 一个存档槽位 |
| `thread_id` | 你在 `{ configurable: { thread_id: "..." } }` 里传的字符串，用来定位那条任务线 | 存档槽位的编号 |
| `checkpoint` | 某个时刻的一份状态快照，带唯一的 `checkpoint_id` | 某一次存档 |

```text
          thread_id = "deck-8f3a"（一条任务线）
                   │
   checkpoint_1 ──▶ checkpoint_2 ──▶ checkpoint_3 ──▶ checkpoint_4
   （刚输入）      （大纲生成完）     （等审核中）      （第 2 页生成完）
        │                │                │                │
        └────────────────┴────────────────┴────────────────┘
                    checkpointer 负责把这些快照存下来
```

记住三条使用上的铁律：

- **要用 `interrupt()`、要暂停、要恢复，必须给图配 checkpointer。** 没配 checkpointer 的图，连中断都做不到，因为没地方存现场。
- **同一个 `thread_id` 就是同一条命。** 换个 `thread_id`，就是全新的、空白的任务。
- **`thread_id` 一旦发出去就不能变。** 前端传的、数据库里存的、队列里带的那串 ID 必须是同一个，否则你恢复的就是另一条命。

PS：`thread_id` 不只是给"人工审核"用的。哪怕是普通的聊天 Agent，配上 checkpointer 和固定 `thread_id`，它就能记住上一轮对话——所谓"多轮记忆"，本质也是 checkpointer 在读旧快照。

## Human-in-the-Loop 的四种常见形态

人工介入（Human-in-the-Loop，后面简称 HITL）不是只有"审批"一种。企业里至少四种，咱们先有个印象：

| 形态 | 典型场景 | Agent 的诉求 |
| --- | --- | --- |
| 审核 / 批准 | 大纲审核、退款审批、合同发出前确认 | 给人工看一份内容，等我回"同意 / 驳回 / 要改" |
| 修改后继续 | 审核人直接改标题、删一行、调整页序 | 把我的修改带回到流程里，后面的步骤用新版 |
| 补齐信息 | 工具发现缺参数，问用户要 | 提一个问题，把答案填进状态 |
| 超时 / 取消 | 审核人一天不理、或者用户主动撤销 | 任务不能死死挂着，得能取消、能提醒、能转交 |

注意，HITL 在工程上最难的不是"怎么停下来问"，而是**停下来这段时间里，发生了什么**：

- 进程可能重启了好几次；
- 状态可能被别人改过；
- 审核人可能过了两天才回来，期间的模型价格、数据都可能变了；
- 同一个审核按钮可能被点了两次。

所以 LangGraph 的做法不是"让程序 sleep 等人"，而是：**把现场存好，整个执行直接结束返回；等人工有结果了，再用新的调用把图唤醒。** 这两次调用可能是两个不同的进程，也可能隔了两天。

```text
进程 A：invoke(输入) ──▶ 节点 1 ──▶ 节点 2 ──▶ interrupt() ──┐
                                                          │ 写 checkpoint
        返回值里带着"在等什么"  ◀──────────────────────────┘
        （进程 A 可以退出了，谁也不用挂着）

                …… 一小时 / 一天 / 一次发版之后 ……
                （审核人在页面上点了"通过"，或者改了第 2 页标题）

进程 B：invoke(new Command({ resume: 人工的答复 }), 同一个 thread_id)
        ──▶ 读 checkpoint ──▶ 重跑节点 2 ──▶ 拿到回复 ──▶ 节点 3 ──▶ 结束
```

看清楚了：**"暂停"其实是"这一轮调用结束了"**。没有线程挂着，没有轮询，没有 `while (true)` 等标志位。这也是为什么它天然适合 Web 服务、Serverless、多实例部署。

## 先摸一下手感：二十行搞一个最简审核

概念说了一箩筐，咱们动手。装好 `@langchain/langgraph` 以后（`npm install @langchain/langgraph`，1.x 版本，写作时是 1.8.x），跑这个脚本：

```ts
// mini-hitl.ts
import {
  StateGraph,
  Annotation,
  START,
  END,
  MemorySaver,
  interrupt,
  Command,
} from "@langchain/langgraph";

const State = Annotation.Root({
  topic: Annotation<string>,
  outline: Annotation<string[]>,
  feedback: Annotation<unknown>,
  published: Annotation<string[]>,
});

function draftOutline(state: typeof State.State) {
  console.log("① [draftOutline] 调模型生成大纲");
  const t = state.topic;
  return { outline: [`${t}：为什么`, `${t}：怎么做`, `${t}：案例`] };
}

function reviewOutline(state: typeof State.State) {
  console.log("② [reviewOutline] 进入审核节点");
  const answer = interrupt({ question: "大纲是否通过？", outline: state.outline });
  console.log(`   收到人工回复：`, answer);
  return { feedback: answer };
}

function publish(state: typeof State.State) {
  console.log("③ [publish] 发布");
  return { published: state.outline };
}

// 链式调用：addNode 返回的新 builder 类型会记住所有节点名，后面的 addEdge 才能通过类型校对
const builder = new StateGraph(State)
  .addNode("draft_outline", draftOutline)
  .addNode("review_outline", reviewOutline)
  .addNode("publish", publish)
  .addEdge(START, "draft_outline")
  .addEdge("draft_outline", "review_outline")
  .addEdge("review_outline", "publish")
  .addEdge("publish", END);

const graph = builder.compile({ checkpointer: new MemorySaver() });
const config = { configurable: { thread_id: "deck-001" } };

// 第一段：跑到 interrupt 就停
const first = await graph.invoke({ topic: "企业 Agent 落地" }, config);
console.log("第一次返回：", first);
```

第一次运行（`npx tsx mini-hitl.ts`）的输出大致是这样（`id` 是随机哈希，每次不同）：

```text
① [draftOutline] 调模型生成大纲
② [reviewOutline] 进入审核节点
第一次返回： {
  topic: '企业 Agent 落地',
  outline: [ '企业 Agent 落地：为什么', '企业 Agent 落地：怎么做', '企业 Agent 落地：案例' ],
  __interrupt__: [ { id: '3c1f...', value: { question: '大纲是否通过？', outline: [Array] } } ]
}
```

看到 `__interrupt__` 了没？这就是"任务挂起，等人工回复"的信号。`value` 里就是咱们塞给人工看的内容：问题 + 大纲。此时这个函数的调用已经**返回**了，你可以把结果存起来、返回给前端页面，进程想干嘛干嘛。

在"审核"之前，咱们还可以查一下这条任务线现在什么状况：

```ts
const snap = await graph.getState(config);
console.log("下一步要跑：", snap.next);                 // [ 'review_outline' ]
console.log("现在的大纲：", snap.values.outline);
console.log("待处理的审核：", snap.tasks[0].interrupts[0].value?.question);
```

```text
下一步要跑： [ 'review_outline' ]
现在的大纲： [ '企业 Agent 落地：为什么', '企业 Agent 落地：怎么做', '企业 Agent 落地：案例' ]
待处理的审核： 大纲是否通过？
```

`next` 里那个 `review_outline` 很关键：它说明图停在了"准备执行 review_outline"这一步。也就是说，恢复的时候会**把这个节点重新跑一遍**。

好，人工点了"通过"，并且顺手改了一句意见。咱们用同一个 `thread_id`，把人工答复送回图里：

```ts
const second = await graph.invoke(
  new Command({ resume: { action: "approve", comment: "第 2 条换成案例拆解" } }),
  config,
);
console.log("第二次返回：", second);
```

```text
② [reviewOutline] 进入审核节点
   收到人工回复： { action: 'approve', comment: '第 2 条换成案例拆解' }
③ [publish] 发布
第二次返回： {
  topic: '企业 Agent 落地',
  outline: [ '企业 Agent 落地：为什么', '企业 Agent 落地：怎么做', '企业 Agent 落地：案例' ],
  feedback: { action: 'approve', comment: '第 2 条换成案例拆解' },
  published: [ '企业 Agent 落地：为什么', '企业 Agent 落地：怎么做', '企业 Agent 落地：案例' ]
}
```

注意两处细节：

1. `② [reviewOutline]` **又打印了一次**。因为节点是从头重跑的，`interrupt()` 那一行之前的所有代码都会重新执行；`interrupt()` 这次不再中断，而是直接返回咱们传进来的 `resume` 值。
2. `① [draftOutline]` 没有重新打印。因为它的结果已经在 checkpoint 里了，图知道这一步做过了。

这就是"暂停—回复—继续"的完整闭环。二十行代码，你就把一个"等人工一天都不怕"的审核流跑通了（当然，内存版存档一关进程还是没，马上换）。

## 本章路线图

概念有了，手感也有了。接下来八节，咱们按"建模型 → 上持久化 → 上人工 → 拆失败 → 做项目 → 写简历"这条线走：

```text
7.1 导读（本节）        先撞墙，认识 thread / checkpoint / interrupt
   ↓
7.2 DDD 领域建模        先想清楚"演示文稿"有哪些业务对象、哪些状态、哪些规则
   ↓
7.3 持久化执行          换掉内存存档：SqliteSaver / PostgresSaver，重启后断点续跑
   ↓
7.4 人工审核            interrupt / new Command({ resume }) / updateState，审核流完整写法
   ↓
7.5 失败恢复            10 页挂了 1 页，只重做那 1 页；幂等、重试、缓存
   ↓
7.6 项目实战（上）      SlideCraft 直线版：主题 → 大纲 → 3 页 → PPTX
7.7 项目实战（中）      接上 checkpointer + 大纲审核 + 修改大纲 + 重启继续
7.8 项目实战（下）      失败续做 + 单页局部修改 + 排版导出 + 生产化
   ↓
7.9 简历与面试          把这个项目讲成面试官爱听的样子
```

### 贯穿全章的项目：SlideCraft

为了不让各节的代码变成一堆互不相干的玩具，咱们从头到尾做一个项目，名字叫 **SlideCraft**——一个 AI 演示文稿 Agent。需求就一句话：

> 用户输入主题、受众、页数 → Agent 生成大纲 → 人工审核（可改标题、可驳回、可要求重出）→ 逐页生成内容（某页失败可单独重试、可跳过继续）→ 支持"只改第 3 页，把它变成对比表格"这种局部修改 → 导出 PPTX。

```text
                 ┌────────────┐
 主题/受众/页数 ─▶│ 生成大纲    │──────┐
                 └────────────┘      │
                                     ▼
                          ┌────────────────────┐
                          │ 人工审核大纲        │◀── 修改标题/删页/驳回重出
                          └────────────────────┘
                            │ 通过                 │ 驳回
                            ▼                      ▼
                 ┌────────────────────┐      ┌──────────┐
                 │ 逐页生成（可续做）  │      │ 任务终止  │
                 └────────────────────┘      └──────────┘
                   │ 第 N 页失败 → 重试 2 次 → 仍失败标记跳过
                   ▼
                 ┌────────────────────┐      局部修改第 3 页
                 │ 导出 PPTX          │◀─────────（只重跑第 3 页）
                 └────────────────────┘
```

这个项目在 7.6 到 7.8 会分三步搭起来：先直线跑通导出，再加持久化和审核，最后补失败续做和局部修改。每一节的代码都能接着上一节往下改，不是推倒重来。

## 两个容易走偏的认知

第一次接触持久化执行的同学，常见两种误解，咱们提前掰回来。

**误解一："不就是把中间结果存数据库吗？"**

存结果只解决"数据不丢"。持久化执行要解决的还包括"流程不丢"：图走到哪个节点、下一步是谁、哪个任务在等人工、等的是什么。你自己用一张表存 `outline`，其实只存了 7.1 里那个 `pages` 数组，恢复时你还是得手写一堆 `if (有大纲 && 没页面) { 从第几页开始…… }` 的分支。LangGraph 把这些"走到哪了"的信息放进 checkpoint，你不用自己维护状态机。

**误解二："`interrupt()` 就是程序停在那里等人。"**

不是。它的实现是"抛一个特殊异常，让运行时把当前 checkpoint 保存好，然后整个调用返回"。没有线程挂着，也没有轮询。所以它才能在 Web 服务里用：请求 A 触发生成并返回"待审核"，请求 B（几小时后、在另一台机器上）带着审核结果恢复执行。如果你在 `interrupt()` 外面套了 `try { ... } catch (e) { ... }`，这个特殊异常会被你吃掉，图就真的卡死了——这是新手第一大坑，7.4 细说。

PS：本章所有代码的前提是 Node.js 22+ 和 `@langchain/langgraph` 1.x。装的时候建议直接 `npm install @langchain/langgraph@latest`，别用 0.x 时代的老教程代码，`interruptBefore` 那一套 API 跟现在完全不是一回事。

## 本节小结

- 聊天式 Agent 假设"一次跑完、状态在内存、出错重来"，企业流程三条全不满足：任务长、要等人、会失败、服务会重启。
- 持久化执行 = 把"执行到哪了"也存起来：状态 + 执行位置 + 等待条件；恢复靠重放节点，因此节点必须幂等。
- `checkpointer` 是存档器，`thread` 是一条任务线，`thread_id` 是任务线编号，`checkpoint` 是某一刻的快照；用 `interrupt()` 和恢复，必须配 checkpointer 且全程使用同一个 `thread_id`。
- HITL 的四种形态：审核批准、修改后继续、补齐信息、超时取消；"暂停"本质是这一轮调用结束并返回，等人工结果后再用 `new Command({ resume: ... })` 唤醒。
- 最小闭环：第一次 `invoke(输入)` 返回 `__interrupt__`；`getState` 看下一步要跑谁；第二次 `invoke(new Command({ resume: 答复 }), config)` 重跑被中断的节点并继续。
- 接下来的路：7.2 先做领域建模，7.3 换持久化存档，7.4 写审核流，7.5 解决部分失败，7.6–7.8 用 SlideCraft 项目把这一切串起来。
