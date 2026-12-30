# 8.5 多 Agent 协作：Router、Handoff、Supervisor 与 Subagent 应该怎样选择
> 第 8 章 · 复杂任务 Agent：Skills、Workspace 与多 Agent 协作

到这儿，工作区有了，Skill 也会写了。接下来是本章名字里最唬人的那部分：**多 Agent 协作**。

但先泼一盆冷水。很多人一说“多 Agent”，脑子里想的是“几个 AI 开会讨论”。真做起来你会发现，绝大多数项目需要的不是开会，而是**清清楚楚的分工**。

这一节咱们把市面上最常用的四种模式拉出来晒一晒：Router（路由分发）、Handoff（交接控制权）、Supervisor（主管调度）、Subagent（子 Agent 隔离执行）。每种讲清楚它长什么样、什么时候用、失败会怎么传、要花多少钱，然后给两个能跑的 LangGraph 小例子。

## 先想清楚：你为什么非要拆多个 Agent

在选模式之前，先确认你确实需要拆。拆多 Agent 的理由通常只有三个，LangChain 官方文档里也是这么总结的：

1. **上下文管理**：专才需要很长的领域知识或工具集，全塞进一个 Agent 会互相干扰；
2. **分工与并行**：不同子任务可以同时跑，或者由不同团队/不同人维护；
3. **流程约束**：某些能力必须在前置条件满足后才开放（比如先确认身份，才能处理退款）。

咱们的《雾港来信》三条都占了：

- 世界观、角色、写作、审核各有各的方法论（对应 context）；
- 角色卡可以并行生成（对应 parallel）；
- 必须先有世界设定，才能写角色；先有角色和大纲，才能写章节（对应 sequential 约束）。

如果这三条你一条都不占，那就别拆。单 Agent 加几个工具、几个 Skill，往往更稳更便宜。

## 四种模式，一张图看懂

### Router：进门先分诊

```text
       ┌──────────┐
用户 ──▶│  Router  │  （一个分类步骤）
       └────┬─────┘
     ┌──────┼──────┐
     ▼      ▼      ▼
  [世界观] [角色] [剧情] ──▶ 各自产出 ──▶ 汇总
```

Router 就是一个“分诊台”：先判断这个请求属于哪一类，再交给对应的专才，结果汇总后返回。**它本身不干活，只做分类。**

特点：分类步骤是无状态的，每次请求都要重新判一次；专才之间不直接说话；可以并行调用多个专才再把结果合起来。

### Handoff：把话筒交给下一个人

```text
用户 ──▶ [客服 Agent] ──“这事我得转给技术”──▶ [技术 Agent] ──▶ 用户
```

Handoff 的核心是**控制权转移**：当前 Agent 通过一个工具调用，把对话交给另一个 Agent，**由后者直接面对用户**。交接通常体现为状态字段变化（比如 `activeAgent: "technical"`），下一轮根据这个字段决定用哪个 Agent、哪套提示词和工具。

特点：状态是持久的，交接之后还是那个 Agent 在跟用户聊；适合多轮对话、需要按顺序收集信息的场景（先问保修号，再谈退款）。

### Supervisor：主管派活、收回结果

```text
              ┌──────────────┐
       ┌─────▶│  Supervisor  │◀─────┐
       │      └──────┬───────┘      │
       │             │ 派活          │ 汇报
       │      ┌──────┼──────┐       │
       │      ▼      ▼      ▼       │
       │   [世界观] [角色] [写作]     │
       │      │      │      │       │
       └──────┴──────┴──────┘───────┘
```

Supervisor 是“主管”：它自己不做具体工作，而是决定下一步叫谁、给什么任务；被叫到的专家干完活，把结果交回主管；主管再决定下一步，直到宣布结束。

特点：所有调度都经过主管，**主管掌握全局上下文，专家只看到自己那一份任务**；串行是一步一步派，也可以让几个专家同时干。

### Subagent：把脏活隔离出去

```text
         ┌───────────────┐
主 Agent │  上下文很干净   │
         └──────┬────────┘
                │ task("去查资料，给我结论")
                ▼
        ┌─────────────────┐
        │   Subagent       │  几十次工具调用、几万字中间内容
        │  （独立上下文）    │  全部留在它自己那里
        └──────┬──────────┘
                │ 只返回一段结论
                ▼
        主 Agent 继续干活
```

Subagent 是从“上下文隔离”的角度命名的：主 Agent 把一个子任务整个丢出去，子 Agent 在自己的窗口里折腾，最后只把结论带回来。

它跟 Supervisor 的区别在于**谁在控制**：Supervisor 模式里主管是图的中心节点，专家是它的“手脚”；Subagent 模式里主 Agent 本身就是一个完整的 Agent，子 Agent 只是它的一个工具调用。

## 四个维度对比

咱们从工程上最关心的四点来比：

| 维度 | Router | Handoff | Supervisor | Subagent |
| --- | --- | --- | --- | --- |
| 控制权 | 分类器一次决定，之后各干各的 | 在 Agent 之间转移，最后一个 Agent 面对用户 | 始终在主管手里，专家干完必须交回 | 主 Agent 发起、等待、收回，控制权不转移 |
| 上下文隔离 | 较好：每个专才只拿到自己那份 | 较差：交接时通常要带对话历史，越滚越长 | 好：专家只看到主管给的任务 | 最好：子 Agent 独立窗口，中间过程完全隔离 |
| 失败传播 | 单点失败只影响对应分支；分类错了整个走偏 | 交接失败会把用户卡在中间；历史不一致容易报错 | 主管能发现失败并重派，但也可能来回踢皮球 | 子 Agent 失败时只返回错误摘要，主 Agent 可重试或换人 |
| 成本（模型调用） | 1 次分类 + 各专才调用；多领域可并行 | N 次交接 + 调用，串行，历史越长越贵 | 每轮 1 次主管决策 + 1 次专家执行 | 主 Agent 1 次 + 子 Agent 若干次（含它自己的工具循环） |
| 多轮对话 | 一般 | 最适合 | 一般 | 不适合（子 Agent 无状态） |
| 实现难度 | 低（条件边） | 中（状态字段 + 工具返回 Command） | 中（Command 跳转 + 终止条件） | 低（Deep Agents 现成） |

几个容易被忽略的细节：

- **Router 是无状态的**。用户重复问同一个问题，它还是得重新分类一次。
- **Handoff 和 Skill 是“有状态”的**，重复请求时省调用；但 Handoff 的会话历史会一直累积，要配摘要或裁剪。
- **Subagent 每次执行都是全新的**，好处是隔离彻底，坏处是它不知道刚才聊过什么，得你把任务描述写清楚。
- **Supervisor 最大的风险是“踢皮球”**：主管让 A 干，A 说缺信息，主管再让 B 干，B 说缺权限……没有步数上限和终止条件，能转半天。

## 选哪个？给你一张决策表

| 你的情况 | 建议 | 理由 |
| --- | --- | --- |
| 用户请求可以按类型分到互不相关的专家，只处理一次 | Router | 一次分类，简单、可并行、易测 |
| 多轮对话，需要按顺序收集信息、在 Agent 之间转交用户 | Handoff | 状态持久，直接面对用户 |
| 任务有明确阶段，需要中心调度、汇总、判断是否完成 | Supervisor | 主管掌握全局，能处理阶段依赖 |
| 主 Agent 要跑长任务，中间有脏活会污染上下文 | Subagent | 隔离最彻底，主上下文保持干净 |
| 只需要加载不同的方法论，不需要不同的人 | Skill | 一个 Agent 按需读手册就够了，别拆 |
| 流程完全固定、有合规要求 | LangGraph 固定图 | 别让模型决定走哪步，用代码决定 |

注意最后两行：**Skill 能解决的事，别拆 Agent；代码能解决的事，别交给模型。**

## LangGraph 里怎么实现

四种模式在 LangGraph 里对应四组机制（下表用的是 JS 版 `@langchain/langgraph` 的 camelCase API）：

| 机制 | 用途 | 关键 API |
| --- | --- | --- |
| 条件边 | Router：根据状态决定去哪个节点 | `addConditionalEdges` 或 `new Command({ goto })` |
| 状态字段 + `Command` | Handoff：工具更新 `activeAgent`，路由函数读它 | `new Command({ goto, update })` |
| 中心节点 + 回环 | Supervisor：主管派活、工人回主管 | 节点返回 `new Command({ goto: "supervisor", update: ... })` |
| `Send` | 并行分发：把一个列表里的每个任务派给它 | `import { Send } from "@langchain/langgraph"`，返回 `[new Send("node", payload), ...]` |
| 子图 | 把一个编译好的图当作节点或 Subagent | `builder.addNode("sub", compiledGraph)` |

先记个最基础的：**节点不一定非要返回状态对象，也可以返回 `Command`，直接指定下一步去哪、顺便更新状态。**

```ts
import { Command } from "@langchain/langgraph";

function someNode(state: { messages: unknown[] }): Command {
  return new Command({ goto: "next_node", update: { messages: [] } });
}
```

这个 `Command` 就是 Handoff 和 Supervisor 的地基。

## 例子一：Router（把故事任务分给三个专家）

咱们写一个最小 Router：用户提一个需求，分类器判断属于世界观、角色还是剧情，然后交给对应的专家 Agent 处理。

```ts
// app/router-demo.ts
import { createAgent } from "langchain";
import { HumanMessage } from "@langchain/core/messages";
import { Annotation, END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { z } from "zod";

import { getChatModel } from "./llm";

const model = getChatModel(0.3);

// 用 zod 描述结构化输出：route 是枚举，reason 是一句话理由
const RouteDecision = z.object({
  route: z.enum(["world", "character", "scene"]).describe("任务类型"),
  reason: z.string().describe("一句话理由"),
});

const classifier = model.withStructuredOutput(RouteDecision);

const experts = {
  world: createAgent({
    model,
    tools: [],
    systemPrompt: "你是世界观设定师，只输出设定条目，不写剧情。",
  }),
  character: createAgent({
    model,
    tools: [],
    systemPrompt: "你是角色设计师，输出角色卡：身份/欲望/恐惧/说话方式/底线。",
  }),
  scene: createAgent({
    model,
    tools: [],
    systemPrompt: "你是章节写手，输出场景与选择，不写设定说明。",
  }),
};

// 在 messages 之外扩展一个 route 字段
const RouterState = Annotation.Root({
  ...MessagesAnnotation.spec,
  route: Annotation<string>,
});

/** 消息内容是字符串还是内容块数组，统一取成文本。 */
function textOf(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

async function classify(state: typeof RouterState.State) {
  const last = textOf(state.messages.at(-1)?.content);
  const decision = await classifier.invoke([
    ["system", "判断这个创作请求属于哪类：world 世界观、character 角色、scene 剧情。"],
    ["user", last],
  ]);
  console.log(`[Router] 分类结果: ${decision.route}（${decision.reason}）`);
  return { route: decision.route };
}

function makeExpertNode(name: keyof typeof experts) {
  return async (state: typeof RouterState.State) => {
    const result = await experts[name].invoke({
      messages: [new HumanMessage(textOf(state.messages.at(-1)?.content))],
    });
    return { messages: [result.messages.at(-1)!] };
  };
}

const expertNames = Object.keys(experts) as (keyof typeof experts)[];

const builder = new StateGraph(RouterState).addNode("classify", classify);
for (const key of expertNames) {
  builder.addNode(`${key}_expert`, makeExpertNode(key));
}

builder.addEdge(START, "classify");
builder.addConditionalEdges("classify", (s) => s.route, {
  world: "world_expert",
  character: "character_expert",
  scene: "scene_expert",
});
for (const key of expertNames) {
  builder.addEdge(`${key}_expert`, END);
}

const routerGraph = builder.compile();

const out = await routerGraph.invoke({
  messages: [new HumanMessage("帮雾港邮局写一个老局长的角色卡，他叫许伯，65 岁。")],
});
console.log(textOf(out.messages.at(-1)?.content));
```

跑一下：

```bash
npx tsx app/router-demo.ts
```

输出类似：

```text
[Router] 分类结果: character（请求是为单个角色写角色卡，属于角色设计）
【角色卡：许伯】
- 身份：雾港邮局老局长，65 岁，在邮局干了四十年……
- 核心欲望：让旧邮局的规矩在雾季之后继续传下去……
- 核心恐惧：有人翻开 1998 年那本投递登记簿……
- 说话方式：语速慢，爱用“当年啊”起头，关键处会停下来抽烟斗……
- 底线：不替人拆信，也不替人烧信……
```

注意看，分类器只判了一次，然后对应专家干活。**如果要并行调多个专家**，LangGraph 里用 `Send`：

```ts
import { Send } from "@langchain/langgraph";

function fanOut(state: typeof RouterState.State) {
  // 返回一组 Send，每个任务派给同一个专家节点并行执行
  const tasks = ["写林晚的角色卡", "写沈舟的角色卡", "写许伯的角色卡"];
  return tasks.map((t) => new Send("character_expert", { messages: [new HumanMessage(t)] }));
}
```

`Send` 的意思是“给某个节点发一份独立的状态”，多个 `Send` 会在下一个超步里并行跑，结果按 reducer 合并。

## 例子二：Supervisor（主管派活、收回、决定下一步）

Router 只管分一次，Supervisor 要管到底。咱们写一个最小团队：主管 + 世界观师 + 写手，用户提「先写设定，再写开场」，看主管怎么安排。

```ts
// app/supervisor-demo.ts
import { createAgent } from "langchain";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { Annotation, Command, END, START, StateGraph, addMessages } from "@langchain/langgraph";
import { z } from "zod";

import { getChatModel } from "./llm";

const model = getChatModel(0.3);
const MEMBERS = ["worldsmith", "scene_writer"] as const;

// 用 Annotation.Root 定义图状态：messages 用 addMessages 做合并 reducer，next 记录下一步派给谁
const TeamState = Annotation.Root({
  messages: Annotation<BaseMessage[]>({
    reducer: addMessages,
    default: () => [],
  }),
  next: Annotation<string>,
});

// 主管的结构化输出 schema
const Routing = z.object({
  next: z.enum(["worldsmith", "scene_writer", "FINISH"]).describe("下一步派给谁，或结束"),
  assignment: z.string().describe("派给对方的具体任务；结束时写总结"),
});

const supervisorRouter = model.withStructuredOutput(Routing);

const workers = {
  worldsmith: createAgent({
    model,
    tools: [],
    systemPrompt: "你是世界观设定师。只输出 3~5 条设定要点，不超过 200 字，不要寒暄。",
  }),
  scene_writer: createAgent({
    model,
    tools: [],
    systemPrompt: "你是章节写手。根据任务要求的设定，写一个 200 字以内的开场场景，带 2 个选项。",
  }),
};

/** 消息内容是字符串还是内容块数组，统一取成文本。 */
function textOf(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

async function supervisor(state: typeof TeamState.State): Promise<Command> {
  const history = state.messages
    .map((m) => `${m.name ?? m.type}: ${textOf(m.content)}`)
    .join("\n");
  const decision = await supervisorRouter.invoke([
    [
      "system",
      "你是创作团队主管。成员：worldsmith（世界观设定）、scene_writer（章节写手）。" +
        "根据用户需求和已完成的工作，决定下一步派给谁，或者 FINISH。不要重复派已经完成的活。",
    ],
    ["user", history],
  ]);
  console.log(`[Supervisor] → ${decision.next}: ${decision.assignment.slice(0, 40)}...`);
  if (decision.next === "FINISH") {
    return new Command({
      goto: END,
      update: {
        next: "FINISH",
        messages: [new AIMessage({ content: decision.assignment, name: "supervisor" })],
      },
    });
  }
  return new Command({
    goto: decision.next,
    update: {
      next: decision.next,
      messages: [new AIMessage({ content: decision.assignment, name: "supervisor" })],
    },
  });
}

function makeWorker(name: keyof typeof workers) {
  return async (state: typeof TeamState.State): Promise<Command> => {
    const result = await workers[name].invoke({
      messages: [new HumanMessage(textOf(state.messages.at(-1)?.content))],
    });
    const reply = textOf(result.messages.at(-1)?.content);
    console.log(`[${name}] 完成，返回 ${reply.length} 字`);
    return new Command({
      goto: "supervisor",
      update: { messages: [new AIMessage({ content: reply, name })] },
    });
  };
}

const builder = new StateGraph(TeamState).addNode("supervisor", supervisor);
for (const member of MEMBERS) {
  builder.addNode(member, makeWorker(member));
}

builder.addEdge(START, "supervisor");
const graph = builder.compile();

const out = await graph.invoke(
  {
    messages: [
      new HumanMessage(
        "请给《雾港来信》第一章做准备：先出世界观设定，再根据设定写一个开场场景。",
      ),
    ],
  },
  { recursionLimit: 12 },
);

console.log("\n=== 最终交付 ===\n", textOf(out.messages.at(-1)?.content));
```

运行：

```bash
npx tsx app/supervisor-demo.ts
```

你会看到类似这样的调度日志：

```text
[Supervisor] → worldsmith: 为《雾港来信》写 3~5 条世界观设定要点...
[worldsmith] 完成，返回 186 字
[Supervisor] → scene_writer: 根据已确定的世界观，写第一章开场场景，含 2 个选项...
[scene_writer] 完成，返回 174 字
[Supervisor] → FINISH: 已完成世界观设定与开场场景...

=== 最终交付 ===
已完成：世界观要点（雾季误投信件、雾港邮局夜班规矩、1998 旧邮戳……）与开场场景（码头雾起，林晚收到无寄件人的信，两个选项）。
```

注意几个工程细节：

1. **`new Command({ goto, update })`** 既更新了状态，又指定了下一个节点，省掉了条件边；
2. **每个工人都回到 `supervisor`**，保证主管始终掌握全局；
3. **`recursionLimit` 必须设**。默认 25 步，咱们在 `invoke` 的 config 里设成 12，防止主管和工人来回踢皮球；生产里还要加“同一成员连续被派 2 次就强制 FINISH”的逻辑；
4. **主管的判断依据是 `messages` 里的历史**，所以要把派活记录和交付结果都写进去，并且写明 `name`，方便它区分谁说的。

## Deep Agents 里的 Subagent 配置

LangGraph 手搓适合“流程我想自己控”的场景。如果你只是想给主 Agent 配几个专才，Deep Agents 的 `subagents` 参数更省事：

```ts
import { createDeepAgent, type SubAgent } from "deepagents";

const sceneWriter: SubAgent = {
  name: "scene-writer",
  description: "根据 world.md、characters/ 和 outline.md 撰写章节场景 JSON。当需要写新章节或按审核意见返工时使用。",
  systemPrompt: "你是章节写手……（详见 8.9）",
  model, // 可省略，默认跟主 Agent 同模型
  // tools / skills / responseFormat / permissions 均可按需配置
};

const agent = await createDeepAgent({
  model,
  subagents: [sceneWriter],
  backend,
  skills: ["/skills/"],
});
```

主 Agent 通过 `task(subagent_type="scene-writer", description="读 outline.md 和 characters/lin-wan.md，写 scenes/chapter-01.json")` 委派（JS 版 `task` 工具的两个参数是 `subagent_type` 和 `description`）。子 Agent 跑完只返回最终结果，中间过程不进主 Agent 的上下文。

补充几个官方文档里强调的点：

- `description` 是主 Agent 决定“派不派给谁”的依据，要具体、带动作；
- `systemPrompt` 里要写清工具用法和输出格式，子 Agent **不会**继承主 Agent 的系统提示（除非你显式用 `mode: "fork"`，让子 Agent 继承父对话历史，那是另一种场景）；
- 指定 `tools` 会**完全覆盖**从主 Agent 继承来的工具列表，只给必要的；
- 子 Agent 可以通过 `responseFormat` 返回结构化结果，主 Agent 收到的是 JSON；
- 可以给子 Agent 单独配 `skills` 和 `permissions`；
- 主 Agent 可以在同一轮里发多个 `task` 调用实现并行。

## 常见坑

**坑一：把 Router 写成“每个请求都调所有 Agent”。**

Router 的本意是分诊，判一个走一个。你如果每次都把所有专家调一遍再让模型选答案，那成本是 O(n)，而且容易互相矛盾。要多路并行就明确用 `Send`，并想清楚怎么汇总。

**坑二：Supervisor 没有终止条件。**

只靠模型说 FINISH，它可能一直觉得“还能再改改”。至少加三层保险：`recursionLimit`、最大轮次计数（放 state 里）、同一成员连续调用上限。

**坑三：Handoff 交接时把 `AIMessage` 和 `ToolMessage` 搞丢。**

如果两个 Agent 是图里的不同节点，用 `Command.PARENT` 交接时，必须保留“触发交接的那条带 tool_call 的 AIMessage”以及“回给它的 ToolMessage”，否则下一个 Agent 看到的是不完整的历史（一个工具调用没有回复），可能直接报错。官方文档专门提醒过这一点。

**坑四：以为子 Agent 会继承主 Agent 的一切。**

自定义 Subagent 不继承系统提示、不继承 skills、不继承自定义中间件，只有 `general-purpose` 这个内置子 Agent 跟主 Agent 几乎一样（会继承 skills）。这些差异在 8.9 里会直接踩到。

**坑五：在 Supervisor 里让工人之间直接传消息。**

“工人 A 调工人 B”会让图的拓扑变得难以追踪，出了问题不知道谁改了什么。要么都回主管，要么明确画成固定的边，别搞隐形通道。

## 本节小结

- 拆多 Agent 只有三个正当理由：上下文管理、分工/并行、流程约束；Skill 和代码能解决的事不要拆 Agent。
- 四种模式：Router 一次分类分发、Handoff 转移控制权并由下一个 Agent 直接面对用户、Supervisor 由主管反复派活和收结果、Subagent 把脏活隔离到独立上下文只带回结论。
- 对比要点：上下文隔离 Subagent 最好、Handoff 最差；失败传播 Supervisor 可重派但易踢皮球；成本上 Router 无状态每次重判、Handoff 和 Skill 有状态可省调用、Subagent 每轮都独立开销。
- LangGraph 实现：条件边或 `new Command({ goto, update })` 做路由与交接，中心节点加回环做 Supervisor，`Send` 做并行分发，子图/编译好的图做节点；Deep Agents 用 `subagents` 列表 + `task` 工具。
- 无论哪种模式，都要有步数上限、终止条件和清晰的职责边界；调试时打印调度日志，重点看“派给了谁、为什么、回了什么”。
