# 5.1 LangChain 生态与源码解析：章节导读
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

上一章，咱们手写了一个能调用工具的 Agent 循环。说白了就是一个 `while` 循环：把消息丢给模型，看模型有没有返回 `tool_calls`，有就执行工具、把 `ToolMessage` 塞回消息列表，再调一次模型，直到模型不再要工具为止。代码不长，逻辑也清爽。

于是很自然会冒出一个问题：既然咱们已经会手写了，为什么还要学 LangChain？

这个问题必须正面回答。因为如果你抱着“框架就是帮我省几行代码”的心态去学，那大概率会越学越糊涂——你会发现为了用 `createAgent`，你反倒要先学一堆新概念：内置状态 `messages` / `structuredResponse`、Middleware、`Runtime`、checkpoint、`contextSchema`……看起来是花钱买了麻烦。

所以这一节咱们先不讲 API，先把“为什么”讲透，再把整个生态的地图摊开，最后告诉你这一章会怎么走。地图看清了，后面十四节才不至于像逛迷宫。

## 先做个思想实验：把咱们的手写循环改到“能用”为止

假设咱们手写版已经能跑通“查订单”这一个工具了。现在产品经理来了，提了五个需求：

1. 用户等太久，能不能边想边输出，看到“正在查询订单…”这种中间过程；
2. 对话要能记住上一轮，用户说“那再帮我查另一单”时不用重复 `order_id`；
3. 退款这种危险操作，执行前要人工点一下确认；
4. 万一模型发疯，连续调 20 次工具，得有个上限；
5. 线上出问题，要能看到每一步花了多少毫秒、用了多少 Token、模型到底输入了什么。

你回去改手写代码。改完之后你会发现，那个二十行的小循环，现在变成了四百行：有存历史的、有算耗时的、有做权限判断的、有截断长度的、有给前端推流的分支。最要命的是，每来一个新需求，这四百行里就会多一坨 `if`，而且不同需求搅在一起，改 A 容易碰坏 B。

这就是框架真正要解决的问题：**把“循环里可以插东西的位置”标准化**。

手写的时候，插一个“调用前检查”只能靠你自己在循环里找个地方塞代码；框架做的，是把这些位置起好名字、定好类型、规定好顺序，然后让你像插积木一样往里挂。LangChain 1.x 给这些位置起的名字，就是咱们后面要学的 Middleware 钩子。

注意，我要泼一盆冷水：**框架不是银弹**。它也带来了代价——抽象层多，出问题要看调用栈要翻好几层；版本还在快速迭代，1.x 和 0.x 的写法差别非常大，网上很多老教程会把你带沟里；有些框架内置行为很“贴心”，贴心到你看不出它背地里改了什么。

所以这一章的态度是：**既会用，也要敢拆**。前几节教你用，后面四节直接翻开源码看它是怎么拼起来的。学完之后，框架对你来说不再是一个黑盒，而是一堆你看得懂、也能自己搭的积木。

## 一张图看懂 LangChain 生态里的这些名字

你在官网、GitHub、各种文章里会反复看到这些词：`langchain`、`@langchain/core`、`@langchain/langgraph`、`langsmith`、`deepagents`、`@langchain/openai`、`@langchain/mcp-adapters`……看着像一堆亲戚，其实辈分很清楚。

咱们先用一张表把它们摆正：

| 名字 | 它是什么 | 你要不要直接碰 |
| --- | --- | --- |
| `@langchain/core` | 地基。定义消息类型（`HumanMessage` / `AIMessage` / `ToolMessage`）、`Runnable` 接口、工具基类 `BaseTool`、模型基类 `BaseChatModel` | 间接碰，`import { HumanMessage } from "@langchain/core/messages"` 会用到 |
| `langchain` | 应用层。`createAgent`、一整套 Middleware、`createMiddleware`、结构化输出、`initChatModel` 都在这里 | 天天碰 |
| `@langchain/langgraph` | 运行时。状态图 `StateGraph`、状态通道与 reducer、`Command`、`Send`、checkpoint、中断恢复 | 5.7 之后重点碰 |
| `@langchain/langgraph-checkpoint-*` | 持久化实现，比如内存版 `MemorySaver`、SQLite 版 `SqliteSaver`、Postgres 版 `PostgresSaver` | 做持久化时碰 |
| `langsmith` | 可观测与评估。追踪每次运行、看提示词、跑评测集 | 上线前必碰 |
| `deepagents` | 在 LangChain + LangGraph 之上搭好的“复杂任务套装”：规划、虚拟文件系统、子 Agent | 先知道，5.13 和后面章节再细讲 |
| `@langchain/openai` | 模型供应商适配包，DeepSeek 这种 OpenAI 兼容接口也用它 | 天天碰 |
| `@langchain/community` | 社区贡献的第三方集成，质量参差 | 按需碰 |
| `@langchain/mcp-adapters` | 把 MCP Server 的工具接成 LangChain 工具 | 接 MCP 时碰 |

如果你只记一句话，记这个**分层关系**：

```text
┌─────────────────────────────────────────────────────────────┐
│ 应用层：你的 Agent 产品                                      │
├─────────────────────────────────────────────────────────────┤
│ 编排层：deepagents（规划/子Agent/文件系统套件）               │
│         langchain（createAgent + middleware）                │
├─────────────────────────────────────────────────────────────┤
│ 运行时层：@langchain/langgraph（状态图、checkpoint、流式、中断）│
├─────────────────────────────────────────────────────────────┤
│ 地基：@langchain/core（Message、Runnable、Tool、Model）       │
├─────────────────────────────────────────────────────────────┤
│ 集成：@langchain/openai / @langchain/mcp-adapters / ...      │
│ 观测：langsmith（横切所有层）                                 │
└─────────────────────────────────────────────────────────────┘
```

看清楚了吧？`createAgent` 并不自己实现一套执行引擎，它做的事是：**把你给的模型、工具、中间件，编译成一张 LangGraph 状态图**。这一点是理解整章的关键，5.9 到 5.12 的源码解析，全都在证明这句话。

PS：如果你在旧资料里看到 `createReactAgent`，那是老写法。写作时的版本里，`@langchain/langgraph/prebuilt` 里的 `createReactAgent` 已经标记为弃用（类型注释里写着它已迁到 `langchain` 包），官方让你改用 `langchain` 包里的 `createAgent`。别把旧代码当主写法，咱们这一章统一用 1.x 的接口。

## 本章路线图：咱们要走过哪五段路

这一章一共十五节，看着多，其实分成五段，每一段的目的不一样：

```text
第一段  组件底座          5.2 选型  →  5.3 模型/消息/工具/Runnable
   ↓
第二段  把循环交给框架    5.4 createAgent 执行循环
   ↓
第三段  状态与拦截        5.5 State vs Context  →  5.6 Middleware
   ↓
第四段  从图到分层        5.7 LangGraph 图模型  →  5.8 确定性流程 + 自主 Agent
   ↓
第五段  拆源码与收尾      5.9 初始化与状态 → 5.10 中间件与编译
                        → 5.11 模型调用路径 → 5.12 ToolNode 与工具循环
                        → 5.13 生态 → 5.14 简历面试 → 5.15 练习题
```

- **5.2** 先把选型讲明白。别一上来就“我要用 LangChain”，先弄清楚它和 LlamaIndex、CrewAI、AutoGen、OpenAI Agents SDK、Deep Agents、Dify/n8n 分别解决什么问题。选型选错，后面全是还给框架的债。
- **5.3** 把四个组件啃下来：模型、消息、工具、Runnable。这一节没有 Agent，全是零件，但零件不熟，后面组装一定踩坑。
- **5.4** 第一次用 `createAgent` 跑起来，并且和咱们手写的循环做逐行对照。你会看到“哦，原来它也就是我写的那几十行，只是包成了图”。
- **5.5 和 5.6** 是两个很容易被低估的重点。5.5 讲数据隔离：什么该放进 State，什么必须放运行时 Context，为什么把 `user_id` 写在 system prompt 里是事故的温床。5.6 讲 Middleware：它是 1.x 最重要的扩展点，也是面试最爱问的东西。
- **5.7 和 5.8** 从“用 Agent”走到“编排 Agent”。手搭一个 LangGraph 状态图，再学会把 `createAgent` 当成一个节点塞进更大的确定性流程里。
- **5.9 到 5.12** 是这一章的重头戏：翻源码。四节分别拆初始化与状态、中间件组装与图编译、模型调用路径、工具执行循环。
- **5.13 到 5.15** 收尾：生态、求职、练习。

## 贯穿全章的那个案例：售后订单助手

光是概念飘着讲，肯定会犯困。所以咱们找一个案例，从 5.3 一直用到 5.12，反复拆、反复装。

这个案例叫**售后订单助手**：一个电商客服后台的助手，用户说一句“我买的咖啡机坏了，要退”，它要能做到：

1. 查订单、查售后政策；
2. 判断这个单该走“正常退款”“人工审核”还是“直接拒绝”；
3. 执行退款或者发起人工工单；
4. 全程知道“现在是谁在说话、属于哪个租户、他有没有权限退这笔钱”。

它的工具有这么几个（后面每节会按需取用）：

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `query_order` | `order_id` | 查订单详情，返回金额、签收时间、状态 |
| `search_policy` | `keyword` | 查售后政策片段 |
| `get_balance` | 无 | 查当前用户余额，`user_id` 绝不由模型提供，来自运行时上下文 |
| `create_refund` | `order_id`、`amount`、`reason` | 发起退款，高风险操作，需要权限校验 |

数据这边，订单和用户都存在 `data.ts` 里的一个内存“假数据库”（普通对象）里，不用真连 MySQL。模型这边统一用 DeepSeek 的 OpenAI 兼容接口。这样你复制代码就能跑，不用配一堆云服务。

## 环境和依赖：先把版本钉死

这一章写作时验证过的版本是这样（框架迭代快，你装的时候可能已经是更新版本，行为大体一致，但细节请以你本地 `node_modules` 里实际安装的代码和 `.d.ts` 为准）：

| 依赖 | 写作时版本 |
| --- | --- |
| Node.js | 22+ |
| `langchain` | 1.6.x（1.6.16） |
| `@langchain/core` | 1.5.x |
| `@langchain/langgraph` | 1.8.x |
| `@langchain/openai` | 1.9.x |

安装命令就两行，一行装运行时依赖，一行装开发依赖（`tsx` 用来直接跑 TypeScript）：

```bash
npm install langchain @langchain/core @langchain/langgraph @langchain/openai langsmith zod dotenv
npm install -D tsx typescript
```

DeepSeek 的 API Key 放在 `.env` 里，别写进代码：

```text
DEEPSEEK_API_KEY=sk-你的key
DEEPSEEK_BASE_URL=https://api.deepseek.com
```

装完先在终端里确认一下，别等到代码报错才回头查：

```ts
import { readFileSync } from "node:fs";

// Node 里没有统一的版本属性，直接读 node_modules 下各包的 package.json
for (const pkg of ["langchain", "@langchain/core", "@langchain/langgraph", "@langchain/openai"]) {
  const { version } = JSON.parse(readFileSync(`node_modules/${pkg}/package.json`, "utf-8"));
  console.log(pkg, version);
}
```

本章的示例代码建议放在同一个项目里，目录大概长这样：

```text
chapter05-demo/
├── .env
├── package.json       # 依赖清单，记得带 "type": "module"
├── tsconfig.json
├── data.ts            # 假数据：订单、用户、余额（导出 ORDERS）
├── tools.ts           # 售后助手的工具（导出 queryOrder、searchPolicy）
├── schemas.ts         # 结构化输出、State、Context 的定义（Zod schema / Annotation）
├── agent-demo.ts      # 5.4 的 createAgent 可跑脚本（后面每节也各放一个 kebab-case 脚本）
└── ...
```

PS：DeepSeek 的具体模型名以你控制台里能用的为准，本章示例统一写 `deepseek-chat`。如果你的账号只开放了别的名字，替换一下就行，不影响任何原理讲解。

## 怎么读框架源码，才不至于中途睡着

很多同学一听说“源码解析”就头大，觉得那是大佬才干的事。其实框架源码没那么玄，尤其是 `createAgent` 这种“工厂函数”，它的大部分代码是在做参数整理和拼图，逻辑密度不高，只是长。

我建议用“三遍法”：

**第一遍，跑通。** 先把 5.3 到 5.8 的示例跑起来，最好故意改坏几个地方。比如把工具的参数改错，看看报错长什么样；把 `recursionLimit` 改小，看看循环是怎么被拦下来的。这一步的目的不是理解，是建立“肌肉记忆”：知道正常情况下应该长什么样，出了问题你才认得出。

**第二遍，看骨架。** 用 `import.meta.resolve("langchain")` 找到 `node_modules/langchain/dist/agents/index.js`，再顺着打开 `ReactAgent.js`，把 `createAgent` 背后的构造函数看一遍。JS 版没有几千行的单个工厂函数，核心逻辑集中在 `ReactAgent` 类的构造函数里，别一上来硬啃，先只看这几件事：

- 导出的函数签名和 `CreateAgentParams` 类型：参数有哪些、类型是什么（在 `node_modules/langchain/dist/agents/types.d.ts`）；
- 哪些地方在“收集”：收集工具、收集中间件、收集 state schema；
- 哪些地方在“加节点”和“连边”：`addNode`、`addEdge`、`addConditionalEdges`（`allNodeWorkflows` 那几段）；
- 最后 `compile(...)` 传了什么进去：`checkpointer`、`store`、`name`、`description`、`transformers`。

把这四条线抓住，整个 `ReactAgent.js` 就拆成了四块，读起来快得多。

**第三遍，跟着一次调用走。** 拿一个具体问题去追代码：用户说“帮我查订单 A1024”，`createAgent` 产出的图到底先走哪个节点（`model_request`）？谁把 `HumanMessage` 塞进 state？模型返回的 `tool_calls` 是谁去执行的？工具结果怎么回来的？这一遍最值钱，因为它把源码和你脑子里的运行时画面接上了。

还有一个小技巧，看源码之前先看类型定义。像 `ModelRequest`、`ToolCallRequest`、`ToolResult`、`Runtime` 这几个类型，都是几十行的 TypeScript `type` / `interface`，字段写得明明白白（分别在 `node_modules/langchain/dist/agents/nodes/types.d.ts`、`middleware/types.d.ts`、`types.d.ts`、`runtime.d.ts` 里）。你先把它们读一遍，再去看那些函数，会顺畅很多。

## 学习前的三个约定

最后咱们约法三章，避免后面读的时候别扭：

第一，**“以下基于 langchain 1.x（写作时版本 1.6.x）”**。1.x 和 0.x 是两代东西。0.x 时代的 `AgentExecutor`、`LLMChain`、`initializeAgentExecutorWithOptions` 那一套，这一章基本不提；你在网上搜到的老代码，如果不能跑，很可能就是版本问题，别怀疑自己。

第二，**所有源码引用都会标注真实文件位置**。比如 `node_modules/langchain/dist/agents/ReactAgent.js`、`node_modules/langchain/dist/agents/middleware/types.d.ts`、`node_modules/@langchain/langgraph/dist/prebuilt/tool_node.js`。第五小节之后讲到源码，我会给“简化版伪源码”，但会明确告诉你它对应哪个文件的哪一段（以你本地安装的版本为准），你随时能打开 `node_modules` 里的文件核对。

第三，**别把框架当信仰**。学完这一章，你手里应该有两套能力：一套是会用 LangChain / LangGraph 快速搭出靠谱的 Agent；另一套是能判断“这里到底该不该用框架、该用多重”。这两套能力加起来，才是工程上的“会”。

好，地图铺完了。下一节咱们先把选型这件事说透：LangChain 到底适合谁，什么情况下你该选别的。

## 本节小结

- 框架的价值不是少写几行循环，而是把“循环里可以插逻辑的位置”标准化成 Middleware 钩子，让日志、限流、权限、人工审核、持久化这些横切需求不必搅在一起。
- LangChain 生态的分层是：`@langchain/core` 当地基，`langchain` 提供 `createAgent` 和中间件，`@langchain/langgraph` 提供状态图运行时，`langsmith` 负责观测评估，`deepagents` 是更高层的复杂任务套件，各种集成包（`@langchain/openai`、`@langchain/mcp-adapters` 等）负责接模型、接工具、接向量库。
- `createAgent` 的本质是“配置编译器”：它把你给的模型、工具、中间件、状态定义编译成一张 LangGraph 状态图；JS 版返回的是一个 `ReactAgent` 实例，同样提供可 `invoke` / `stream` 的接口，内部编译好的图可以从 `agent.graph` 拿到。
- 1.x 的主写法是 `import { createAgent } from "langchain"`，`@langchain/langgraph/prebuilt` 里旧的 `createReactAgent` 已弃用，旧教程要谨慎参考。
- 本章案例是“售后订单助手”，从 5.3 用到 5.12，工具包括查订单、查政策、查余额、发起退款；模型统一走 DeepSeek 的 OpenAI 兼容接口。
- 读源码用“三遍法”：先跑通并改坏，再看骨架（签名、收集、节点、边、编译），最后跟着一次具体调用走一遍。
