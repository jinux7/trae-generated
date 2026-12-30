# 5.8 LangChain × LangGraph 分层编排：组合确定性流程与自主 Agent
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

咱们先把上一节留下的问题摆到桌面上。

你现在手里有两样东西：一个是 `createAgent` 编出来的“自主 Agent”，模型自己决定调什么工具、转几轮；另一个是 LangGraph 手搭的“确定性图”，哪一步走哪里全写在代码里。

那真实项目到底用哪个？

我的经验是：**大多数上线项目，两个都要用，而且要用在不同的层级上**。这句话听着像和稀泥，但工程上确实如此。你看售后工单这个场景：

- “先解析工单、再查订单、再查政策”，这是流程，顺序是业务规定的，不能让模型自由发挥；
- “根据用户描述判断该查哪些资料、要不要查物流、怎么组织结论”，这是判断，交给 Agent 更合适；
- “金额超过 2000 必须人工审批”，这是合规红线，必须是代码里的条件分支；
- “审批通过后发退款、生成回复”，这是流程收尾。

所以架构就变成了：**外层是确定性图，里面嵌一个自主 Agent 节点**。这一节咱们就把这个“分层的售后工单图”搭出来。

## 先给个判断标准：什么时候别让 Agent 自主

每次有人问我“这一步该不该交给 Agent”，我都会反问他四个问题：

| 问题 | 如果答案是“是” | 结论 |
| --- | --- | --- |
| 这一步的步骤是不是每次固定？ | 先查 A 再查 B，顺序不能乱 | 用图节点，别用 Agent |
| 这一步有没有合规/审计要求？ | 必须留痕、必须按规则判断 | 用代码和图，别交给模型 |
| 这一步会不会重复做同一个决策？ | 每次都要判断同一套规则 | 写成纯函数，图里调 |
| 这一步的信息够不够做决策？ | 需要模型自己探索、查资料、试错 | 交给 Agent |

反过来说，什么时候把这一步交给 Agent：**输入信息不完整、需要模型自己决定“接下来查什么”、子任务可以独立完成、结果可以用一个结构化 schema 约束**。

注意最后半句。“结果可以用结构化 schema 约束”——这是分层能成立的关键。如果子 Agent 吐出来的是一段自由文本，外层图就没法可靠地根据它做分支。所以咱们必须给 Agent 一个**结果契约**。

## 两种嵌法：节点函数 vs 子图

把 Agent 放进图里，有两种写法，各有用处。

### 写法一：Agent 作为节点函数里的一个调用

```ts
const triageNode = async (state: TicketStateType) => {
  const subResult = await triageAgent.invoke({
    messages: [new HumanMessage(buildTriageInput(state))],
  });
  const data = subResult.structuredResponse as TriageDecision;   // 约定的结构化结果
  return {
    category: data.category,
    need_human_flag: data.need_human,
    triage_reason: data.reason,
  };
};
```

这种写法像“在节点里调一个外部服务”。好处是隔离干净：子 Agent 内部的消息、工具调用不会污染外层图的状态，你只取你要的字段。适合“一次性分析、只要结论”的场景。

缺点是：外层 `stream(..., { streamMode: "updates" })` 只能看到 `triage_node` 这一步完成了，看不到子 Agent 内部调了哪些工具。想看内部过程，要么自己打日志，要么用写法二。

### 写法二：Agent 作为子图直接挂到图上

`createAgent` 返回的 `ReactAgent` 实例上有个 `graph`，它就是一个编译好的 `CompiledStateGraph`，本身就能当节点：

```ts
import { createAgent } from "langchain";

const triageAgent = createAgent({
  model,
  tools: [queryOrder, searchPolicy],
  systemPrompt: "你是售后分诊助手，负责判断订单是否可退以及是否需要人工审核。",
  responseFormat: triageDecisionSchema,   // 结构化输出，作为结果契约
  name: "triage_agent",                   // 起个名，子图更好辨认
});

builder.addNode("triage", triageAgent.graph);
```

这里有几个必须注意的约束：

1. **状态要能对上**。子图读写的状态里都有 `messages`，所以外层 `TicketState` 也必须有一个 `messages` 通道，而且 reducer 要和 `addMessages` 兼容。外层收到的用户消息会直接流进子图，子图里模型和工具产生的消息也会写回外层（只要外层 reducer 也是 `addMessages`）。
2. **子图用 `structuredResponse` 存结论**。外层 state 里要有对应字段才能接住它；或者干脆在一个节点里读 `state.structuredResponse`（前提是你给外层 state 也声明了它）。
3. **用 `name` 命名**。不然多 Agent 场景下，图里会出现一堆 `model_request`、`tools` 节点，谁也分不清是谁的。

写法二的好处是**状态共享、流式可见**：用 `stream(..., { subgraphs: true })` 时，子图内部的步骤也能被流出来；checkpoint 也会按命名空间存下子图的进度。代价是状态耦合更紧：子图往 `messages` 里写的东西会留在外层，外层得考虑“这些中间消息要不要展示给用户”。

咱们下面的完整示例用**写法二**，因为它最能体现“分层”的含义；你在实际项目里如果只想拿结论、不想共享消息，可以退回写法一。

## 结果契约：让子 Agent 的输出能被图消费

所谓契约，就是“外层图期望从 Agent 那里拿到什么”。咱们定义成 Zod schema：

```ts
import { z } from "zod";

export const triageDecisionSchema = z.object({
  category: z.enum(["退货", "换货", "仅退款", "咨询"]).describe("工单类别"),
  need_human: z.boolean().describe("是否需要人工审核"),
  reason: z.string().describe("一句话依据，必须引用订单或政策事实"),
});

// schema 推导出的类型，节点里按它取值
export type TriageDecision = z.infer<typeof triageDecisionSchema>;
```

然后告诉 `createAgent`：`responseFormat: triageDecisionSchema`。运行时，当模型认为信息够了，它会以“调用一个结构化输出工具”的形式给出符合 schema 的参数，LangChain 把参数解析成普通对象（类型由 Zod schema 推导），写进 `structuredResponse` 字段。

这样外层图就可以放心地写条件边：

```ts
const routeAfterTriage = (state: TicketStateType): string =>
  state.need_human_flag ? "human_review" : "execute";
```

注意这行代码有个伏笔：外层 condition 里读的是 `need_human_flag` 而不是直接读 `structuredResponse.need_human`。为什么？因为——这就是下面示例里要处理的一个细节：**子图输出的 `structuredResponse` 会写到外层状态里，但字段名不一定是你想要的那个**，所以咱们在 `callTriage` 这个节点里把它“翻译”成外层自己的字段，再决定路由。

## 完整示例：售后工单处理图

```text
START
  │
  ▼
intake（解析工单：订单号、诉求、金额）
  │
  ▼
lookup（确定性：查订单 + 查政策，写进 state）
  │
  ▼
triage（子图：createAgent，自主决定还要不要补充查询，输出 TriageDecision）
  │
  ▼
normalize（把 structuredResponse 翻成外层字段 need_human_flag / category / reason）
  │
  ├── need_human = true ──▶ human_review（interrupt 等待人工审批）
  │                              │
  │                              ▼
  │                          execute（执行退款/生成回复）
  │                              │
  └──────────────┐               │
                 ▼               ▼
              finalize ◀─────────┘
                 │
                 ▼
                END
```

代码分几块，先看状态和节点：

```ts
// ticket-graph.ts
import {
  Annotation,
  StateGraph,
  START,
  END,
  MemorySaver,
  MessagesAnnotation,
  Command,
  interrupt,
} from "@langchain/langgraph";
import { AIMessage, HumanMessage } from "@langchain/core/messages";

import { ORDERS } from "./data";
import type { TriageDecision } from "./contract";
import { triageAgent } from "./agent";        // 上面用 createAgent 建好的子图

const TicketState = Annotation.Root({
  ...MessagesAnnotation.spec,
  ticket_id: Annotation<string>,
  order_id: Annotation<string | null>,
  amount: Annotation<number | null>,
  need_human_flag: Annotation<boolean>,
  category: Annotation<string>,
  triage_reason: Annotation<string>,
  approved: Annotation<boolean | null>,
  reply: Annotation<string>,
});

type TicketStateType = typeof TicketState.State;

// 确定性解析：从用户消息里抽订单号，抽不到就置 null
const intake = (state: TicketStateType) => {
  const text = String(state.messages.at(-1)?.content ?? "");
  const order_id = Object.keys(ORDERS).find((oid) => text.includes(oid)) ?? null;
  return { order_id, ticket_id: `T-${order_id ?? "UNKNOWN"}` };
};

// 确定性查数：只能查当前租户的订单，查不到就交给 triage 兜底
const lookup = (state: TicketStateType) => {
  const oid = state.order_id;
  if (!oid || !ORDERS[oid]) {
    return { amount: null };
  }
  return { amount: ORDERS[oid].amount };
};

const buildTriageInput = (state: TicketStateType) => {
  const facts = `工单信息：订单号=${state.order_id ?? "未知"}, 金额=${state.amount ?? "未知"}`;
  return [
    "请对以下售后工单做分诊，先自行补充查询必要信息，再给出结论。",
    facts,
    `用户原话：${String(state.messages.at(-1)?.content ?? "")}`,
  ].join("\n");
};

// 子图调用。注意：子图有自己的 messages，这里单独喂一份输入
const callTriage = async (state: TicketStateType) => {
  const result = await triageAgent.invoke({
    messages: [new HumanMessage(buildTriageInput(state))],
  });
  const decision = result.structuredResponse as TriageDecision;   // TriageDecision 对象
  return {
    category: decision.category,
    triage_reason: decision.reason,
    need_human_flag: decision.need_human,
  };
};

// 人工审批：interrupt 暂停，等外部 resume 后继续
const humanReview = (state: TicketStateType) => {
  const verdict = interrupt({
    ticket_id: state.ticket_id,
    category: state.category,
    amount: state.amount,
    reason: state.triage_reason,
    question: "是否批准该售后申请？",
  });
  const approved =
    typeof verdict === "object" && verdict !== null
      ? Boolean((verdict as { approved?: boolean }).approved)
      : Boolean(verdict);
  return new Command({ goto: "execute", update: { approved } });
};

const execute = (state: TicketStateType) => {
  if (state.need_human_flag && state.approved === false) {
    return {
      reply: `很抱歉，工单 ${state.ticket_id} 的人工审核未通过。依据：${state.triage_reason}`,
    };
  }
  return {
    reply: `已为您登记处理（${state.category}），工单号 ${state.ticket_id}。依据：${state.triage_reason}`,
  };
};

const finalize = (state: TicketStateType) => {
  return { reply: state.reply, messages: [new AIMessage(state.reply)] };
};

const routeAfterTriage = (state: TicketStateType): string =>
  state.need_human_flag ? "human_review" : "execute";
```

再看建图和编译：

```ts
const builder = new StateGraph(TicketState)
  .addNode("intake", intake)
  .addNode("lookup", lookup)
  .addNode("triage", callTriage)          // 这里用节点函数包了一层，便于控制输入
  .addNode("human_review", humanReview)
  .addNode("execute", execute)
  .addNode("finalize", finalize)
  .addEdge(START, "intake")
  .addEdge("intake", "lookup")
  .addEdge("lookup", "triage")
  .addConditionalEdges("triage", routeAfterTriage, {
    human_review: "human_review",
    execute: "execute",
  })
  .addEdge("execute", "finalize")
  .addEdge("finalize", END);

const ticketGraph = builder.compile({ checkpointer: new MemorySaver() });
```

跑一次普通工单（不需要人工审核）：

```ts
const config = { configurable: { thread_id: "ticket-001" } };
const result = await ticketGraph.invoke(
  { messages: [new HumanMessage("订单 A1024 的咖啡机坏了，我要退货")] },
  config,
);
console.log(result.category, result.need_human_flag, result.reply);
```

跑一次需要人工审批的大额工单：

```ts
const config = { configurable: { thread_id: "ticket-002" } };
const out = await ticketGraph.invoke(
  { messages: [new HumanMessage("订单 B2048 不想要了，退款 2600 元")] },
  config,
);

// 图在 human_review 的 interrupt 处停下，invoke 返回已执行到的状态
// 你从返回值的 __interrupt__ 里能看到待审批内容（不同版本表现形式略有差异，打印出来看看最准）
console.log(out.__interrupt__);

// 人工审批通过，从断点继续
const final = await ticketGraph.invoke(new Command({ resume: { approved: true } }), config);
console.log(final.reply);
```

这段代码里，你能看到分层编排的四个标准动作：

1. **确定性前置**：`intake`、`lookup` 用代码解析和查数，不依赖模型；
2. **自主子任务**：`callTriage` 调用 `createAgent` 子图，让模型自己决定查什么、怎么判断；
3. **结果契约**：子图用 `responseFormat: triageDecisionSchema` 输出结构化结果，外层把它翻成 `need_human_flag`、`category` 等字段；
4. **确定性分支与人工闸门**：`need_human_flag` 决定是否走 `interrupt` 的人工审批，审批结果用 `new Command({ resume })` 送回。

注意一个细节：`callTriage` 里没有把外层 `state.messages` 原样丢给子图，而是重新拼了一条 `HumanMessage`。为什么？因为外层的消息里可能已经混进了上一轮的工具结果、系统提示的摘要，直接丢给子图会让它“看到不该看的”。**跨层传数据时，显式构造输入比共享历史更安全**，这也是数据隔离思路在分层编排里的延续。

PS：如果你用写法二（`addNode("triage", triageAgent.graph)`）直接挂子图，就要保证外层和子图的状态 schema 兼容，并且想清楚子图产生的消息要不要留在外层。两种写法没有绝对对错，关键看你要“隔离”还是“共享”。

## 分层的收益和复杂度成本

分层编排不是天上掉馅饼的事。咱们把账算清楚：

| 收益 | 具体是什么 |
| --- | --- |
| 可控性 | 关键步骤顺序、合规分支由代码保证，不依赖模型“自觉” |
| 可测性 | 确定性节点可以写单测；Agent 子任务可以单独评测 |
| 可恢复 | checkpointer 让整张图支持断点续跑、人工审批跨天也能接着走 |
| 可审计 | 每一步状态变化都有记录，出了问题能定位到节点 |
| 可替换 | 把 Agent 子图换成 v2 版本、或者换成别的模型，外层图不动 |
| 职责清楚 | 流程归图，判断归 Agent，规则归代码 |

| 成本 | 具体是什么 |
| --- | --- |
| 概念更多 | 要同时懂 State、reducer、条件边、interrupt、子图状态 |
| 状态设计难 | 什么放 messages、什么放业务字段、什么放 context，一开始就要想清楚 |
| 调试链路长 | 子图里出问题，要看嵌套的流、checkpoint 命名空间、父图状态 |
| 消息污染风险 | 子图消息写回父图、父子共用 messages，容易把中间过程暴露给用户 |
| 过度设计风险 | 三步就能搞定的事，画十个节点的图，维护成本远高于收益 |

我自己的经验是：**当流程里有“必须这样走”“必须人工点头”“必须留痕”的环节时，分层是划算的；当流程就是“问一句、查一次、答一句”时，直接用 `createAgent` 就够了，别画图**。

## 本节小结

- 判断标准：步骤固定、有合规审计要求、规则可枚举的，用图节点或纯函数；信息不全、需自主探索、可用 schema 约束结果的，交给 Agent 节点。
- 两种嵌法：在节点函数里调 `agent.invoke(...)` 取结论（隔离好、内部不可见），或把 `createAgent` 的 `agent.graph` 直接 `addNode` 当子图（状态共享、流式可见、需状态 schema 兼容）。
- 结果契约用 `responseFormat: zodSchema`，子图输出落到 `structuredResponse`，外层再翻译成自己的业务字段，避免直接依赖子图内部结构。
- 售后工单图的分层是：确定性前置（intake / lookup）→ 自主子图（triage）→ 规范化字段 → 确定性分支与 `interrupt` 人工审批 → 执行与收尾；恢复时用 `new Command({ resume })`。
- 跨层传输入要显式构造，不要把外层全部消息原样丢给子图；分层的收益是可控、可测、可恢复、可审计，成本是概念多、调试链路长，简单流程别过度设计。
