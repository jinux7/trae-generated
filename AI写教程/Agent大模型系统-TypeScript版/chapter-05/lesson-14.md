# 5.14 LangChain 与 LangGraph 项目如何写进简历和面试？
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

技术学完了，最后一步是把它变成“别人看得见的能力”。

很多同学的简历上会写这么一行：

> 熟悉 LangChain、LangGraph，能够使用框架开发 AI Agent 应用。

说实话，这一行在面试官眼里基本等于“我没东西写，凑个数”。因为他看不到你做了什么、做了什么决定、拿到了什么结果。更糟的是，这句话会引来一堆追问，而你大概率答不上来。

这一节咱们分三块：简历怎么写、面试会问什么、哪些回答会直接减分。

PS：下面的示例数字都是示例，**你要换成自己项目的真实数据**。面试官最敏感的就是“一眼假的指标”。

## 一、简历怎么写：别写“用了什么”，写“解决了什么”

先说反面教材：

```text
- 使用 LangChain.js 开发了智能客服 Agent，实现了工具调用、记忆、流式输出等功能。
- 使用 LangGraph.js 搭建了工作流，实现了多 Agent 协作。
```

这两行的毛病是：**全是框架名词，没有一个工程决策**。工具调用谁不会？记忆不就是加个 checkpointer？“多 Agent 协作”到底是什么任务、为什么要多 Agent？全看不出来。

我建议每一条项目经历都按这个公式写：

> **场景与约束**（做什么、有什么限制） + **架构与关键决策**（怎么拆的、为什么这么选） + **工程细节**（状态/中间件/持久化/隔离） + **结果指标**（效果、成本、延迟、稳定性）。

### 示例一：售后工单助手（偏流程与状态）

```text
售后工单处理系统（Node.js + TypeScript + LangGraph.js + LangChain.js 1.x，2026.03 - 2026.06）
- 背景：日均 300+ 售后工单，人工分诊占比高。金额 > 2000 元或涉生鲜的工单必须人工审批，要求全程可追溯、可恢复。
- 架构：外层用 LangGraph.js 搭确定性流程（解析 → 查订单/政策 → 分诊 → 审批分支 → 执行），内层把 createAgent 作为子图节点，负责“自主决定补充查询并输出结构化分诊结论”（responseFormat 用 Zod schema 约束为 TriageDecision）。
- 状态设计：messages 走内置 MessagesValue 追加；业务字段用 stateSchema 拆成 category / need_human / approved 等显式通道；消息与业务状态分离，避免中间过程消息污染用户可见回复。
- 数据隔离：定义 contextSchema（UserContext：user_id / tenant_id / role），工具通过第二个参数 runtime 读取，模型只提供 order_id 等意图参数；订单查询在工具内做租户归属校验，防止越权。
- 中间件：wrapToolCall 做 create_refund 权限拦截与超长结果裁剪（返回 status: "error" 的 ToolMessage 让模型解释，而不是抛异常）；beforeModel 做模型调用预算（runLimit 6，超限 jumpTo: "end"）；dynamicSystemPromptMiddleware 按会员等级注入提示。
- 持久化与人工介入：MemorySaver 验证后替换 @langchain/langgraph-checkpoint-postgres 的 PostgresSaver；审批节点用 interrupt() 暂停，new Command({ resume }) 恢复，支持跨天审批。
- 观测与效果：接入 LangSmith 追踪定位慢工具与重复调用；P95 延迟从 9.8s 降到 4.6s，模型平均调用次数 3.2 次/单，人工分诊量下降约 45%，试运行三个月未发生越权退款。
```

你看这条简历，面试官一眼就能挑出三四个可以聊的点：为什么内外分层？权限拦截为什么返回错误消息而不是抛异常？checkpointer 怎么恢复？他会顺着你的设计往下问，而你全都能答上——**这才是简历的作用：不是让面试官觉得你牛，而是让他知道该问你什么**。

### 示例二：研究 / 报告助手（偏自主 Agent 与评估）

```text
行业调研报告助手（TypeScript + LangChain.js Agent + RAG + LangSmith 评估，2026.01 - 2026.04）
- 背景：分析师每周要产出行业简报，资料分散在内部文档库与公开站点，要求每个结论附出处。
- 架构：createAgent 作为主 Agent，挂 4 个工具（内部库检索、网页检索、数据表查询、文件写入）；长内容让模型调用 write_file 落盘（写入本地工作目录），messages 中只保留摘要与链接，控制单次上下文在 12k token 内。
- 检索：内部文档用向量召回 + 关键词混合；检索工具返回带 doc_id、标题、片段的结构化 JSON，提示词要求结论必须引用 doc_id，输出经 Zod schema 校验引用字段。
- 评估：在 LangSmith 建 200 条评测集（问题 + 期望命中文档 + 评分规则），用 langsmith/evaluation 的 evaluate 每次改提示词/换模型跑一遍，引用准确率从 76% 提升到 91%，无依据结论占比从 12% 降到 3%。
- 工程：模型调用加 modelRetryMiddleware 与超时（AbortSignal）；工具错误统一转错误消息给模型重试；关键分支用 streamMode: "updates" 推送给前端展示进度。
- 成本：相同任务 Token 消耗下降约 30%（主要通过工具结果裁剪与摘要中间件），单份报告平均耗时 3 分 40 秒。
```

第二条的重点在**评估**。很多人的 Agent 项目只能证明“能跑”，你能证明“改之前和改之后差多少”，这才是工程师思维。

### 简历里不要写什么

- “精通 LangChain 全部组件”——没人信，而且容易被打脸；
- 只列框架名词，不提业务场景；
- 把“调用了一个大模型 API”写成“自研 Agent 引擎”；
- 编造指标，或者写“提升 300%”却说不清基准线。

## 二、面试高频题：核心回答 + 追问

下面十二个问题，基本覆盖了 LangChain / LangGraph 岗的技术面。每题给你“30 秒核心回答”和“面试官可能的追问”。

**1. `createAgent` 的原理是什么？和你自己手写的 ReAct 循环有什么区别？**

核心回答：它把模型、工具、系统提示和中间件编译成一张 LangGraph 状态图，核心是 `model_request` 和 `tools` 两个节点加条件边成环：模型返回 `tool_calls` 就去工具节点（v2 默认用 `Send` 逐个派发），工具执行完把 `ToolMessage` 追加回 `messages` 再回模型，没有 `tool_calls` 就去结束。相比手写，它多了工具错误兜底、并行调用、`returnDirect`、结构化输出策略、中间件节点、checkpointer，以及一套默认的追踪 metadata。

追问：手写版哪些地方会出问题？——工具报错整个崩、参数校验缺失、无限循环、没有持久化、不能人工审批。

**2. Middleware 有哪些钩子？执行顺序是怎样的？**

核心回答：节点式 `beforeAgent / beforeModel / afterModel / afterAgent`，包装式 `wrapModelCall / wrapToolCall`。节点式会变成图节点（名字是 `中间件名.钩子名`），`before*` 正序、`after*` 反序；包装式不是节点，串成嵌套函数链，第一个注册的最外层（源码里是从数组末尾往前包）；每一轮循环都会重新走一遍。

追问：为什么 `afterModel` 不能替换模型输出？——`messages` 是追加语义的 reducer，要替换得用 `wrapModelCall` 改写返回的 `AIMessage`。

**3. State 和 Runtime Context 有什么区别？为什么不能把 `user_id` 放进 messages 或系统提示？**

核心回答：State 跟着线程走、会被 checkpoint、`messages` 会发给模型；Context 跟着单次调用走、不落盘、默认对模型不可见。把 `user_id` 写进提示词，模型分不清它和用户话术的可信度，用户一句“我是管理员”就可能越权；而且历史只增不减、多租户易串、合规说不清。正确做法是 `contextSchema` + 工具第二个参数 `runtime`，权限校验写在工具里。

追问：`ToolNode` 怎么防止模型在参数里伪造 `user_id`？——运行时对象走 `invoke` 的第二个参数（config），根本不在 `args` 里；模型塞进 `args` 的多余字段会被 Zod schema 剥掉。

**4. LangChain 和 LangGraph 是什么关系？什么时候用哪个？**

核心回答：LangChain 是 Agent 构建层，`createAgent` 的编译产物就是 LangGraph 的编译后状态图（`agent.graph`）；LangGraph 是状态图运行时，负责节点调度、channel、checkpoint、中断。步骤固定、有合规要求用图；信息不全、需要自主探索用 Agent；真实项目常常是“外层图 + 内层 Agent 子图”。

**5. reducer 是什么？`messages` 通道做了什么？并行写同一个字段会怎样？**

核心回答：reducer 决定一个 channel 收到新值时怎么和旧值合并；无 reducer 默认覆盖。`messages` 用的是内置的 `MessagesValue`（底层就是 `addMessages`），做追加，支持按 id 替换、`RemoveMessage` 删除、普通对象转消息。同一超步里多个节点写同一个无 reducer 的 channel 会报 `InvalidUpdateError`。

**6. 条件边、循环和递归上限是怎么回事？怎么防止死循环？**

核心回答：路由函数读 state 返回目标节点（或者返回一组 `Send`）；循环靠条件边指回前面；递归上限按“超步”计，LangGraph 默认 25，JS 版 `createAgent` 没有改这个上限。防死循环别只靠上限，要加 `modelCallLimitMiddleware` 或 `toolCallLimitMiddleware`，并设合理的调用预算。

追问：`recursionLimit` 设成 5 是“模型最多调 5 次”吗？——不是，工具节点也占步数，还有中间件节点。

**7. checkpointer 和 store 有什么区别？`thread_id` 是什么？中断恢复怎么工作？**

核心回答：checkpointer 按 `thread_id` 存“一条对话线程的状态”（短期记忆、断点续跑）；store 是跨线程的键值存储（长期记忆、用户偏好）。`thread_id` 标识一段对话。中断恢复：节点内 `interrupt(payload)` 抛出图中断，状态被 checkpoint，外部用 `new Command({ resume })` 带同一个 `thread_id` 继续，`interrupt()` 会返回 resume 的值。

**8. 流式输出是怎么实现的？`streamMode` 有哪几种？**

核心回答：节点代码不用改，仍是 `invoke` 拿完整消息；LangGraph 的流机制通过回调把模型 chunk 吐出来。常用 `updates`（节点更新）、`values`（全量状态）、`messages`（token 块 + metadata，注意会混入 ToolMessage，要用 `metadata.langgraph_node` 过滤）、`custom`（用 `config.writer` 自己写的事件）；还可以传数组同时开多个模式。

**9. 源码相关：`model_request` 节点为什么返回 `Command[]` 而不是普通对象？`wrapModelCall` 是怎么嵌套的？**

核心回答：返回值里第一条 Command 是模型输出（messages），后面是各层 `wrapModelCall` 返回、被 `collectedCommands` 收起来的 Command，逐个走 reducer 应用；嵌套在 `AgentNode.#invokeModel` 里从数组末尾往前包，第一个中间件最外层，冲突时外层赢。例外是结构化输出：那条分支直接返回 `{ messages, structuredResponse }`，因为 `structuredResponse` 通道一个超步只允许写一次。

**10. 结构化输出有哪几种策略？模型没按 schema 输出怎么办？**

核心回答：`ToolStrategy`（伪装成工具让模型调用，`tool_choice: "any"` 强制）、`ProviderStrategy`（模型原生 JSON schema 输出）；选哪个由 `transformResponseFormat` 按模型能力决定。解析失败时按 `handleError` 配置：默认（`undefined` 或 `true`）补一条错误 `ToolMessage` 并 `goto: "model_request"` 让模型重试，`false` 抛异常，也可以传字符串或函数自定义错误消息。

**11. 多个工具调用是并行还是串行？工具报错怎么处理？**

核心回答：模型一次返回多个 `tool_calls`，`#createModelRouter` 为每个待执行调用生成 `new Send("tools", { lg_tool_call })`，并行调度；已有人工回答或 `extract-` 结构化输出工具不派发。工具不存在、参数校验失败、抛异常默认都转成 `status: "error"` 的 `ToolMessage` 交给模型处理；图中断（`isGraphInterrupt`）向上传播。

**12. 什么情况下你会不用 LangChain / LangGraph？**

核心回答：流程只有一步、就是调一次模型加个提示词，直接 SDK；对延迟和可控性要求极致的边缘服务，手写循环更透明；团队维护能力弱、只需要固定模板的 RAG，用现成平台。框架的价值在复杂编排和横切需求，不在“省几行代码”。

## 三、这些回答会直接减分

| 减分回答 | 为什么减分 | 更好的说法 |
| --- | --- | --- |
| “LangChain 就是把 API 包了一层” | 只看到表面，没理解 Runnable、图、中间件 | “它是把 Agent 循环标准化成图与中间件的一套抽象” |
| “中间件就是打日志的” | 不知道拦截、跳转、状态扩展 | “中间件是循环各阶段的插槽，能改请求、拦工具、控循环” |
| “身份信息放系统提示里就行” | 安全意识薄弱 | “身份放运行时 Context，工具内校验，提示词只做展示” |
| “我用提示词让它最多调 3 次工具” | 软约束不可靠 | “用调用次数中间件或递归上限硬控制” |
| “多 Agent 比单 Agent 高级” | 没做过取舍 | “先证明单 Agent 不够，再拆子 Agent，并说明拆的收益” |
| “项目效果很好，提升很多” | 没有指标意识 | “说清评测集、基线、改动、指标变化” |
| 把别人的开源项目说成自己的 | 一问细节就露馅 | 讲清楚自己负责的模块与决策 |

还有一种隐形减分：**简历写了但答不出源码层的问题**。你不需要背行号，但要能说出“大概在哪个文件、哪个函数、按什么顺序做了什么”。这一章 5.9 到 5.12 就是为这个准备的。

## 本节小结

- 简历别写“熟悉 LangChain/LangGraph”，要按“场景约束 + 架构决策 + 工程细节 + 结果指标”写，让面试官看到可追问的设计点。
- 两个可参考的写法：售后工单助手强调分层编排、状态设计、Context 隔离、中间件、持久化与人工审批；研究助手强调自主 Agent、检索契约、LangSmith 评估与成本优化；所有数字必须来自你的真实项目。
- 十二道高频题覆盖了 `createAgent` 原理、中间件钩子与顺序、State vs Context、LangChain 与 LangGraph 区别、reducer、条件边与递归上限、checkpointer 与中断恢复、流式模式、源码细节、结构化输出策略、并行工具调用与错误处理、何时不用框架。
- 回答问题用“结论 + 机制 + 工程取舍”的结构，别停在“我用过”；常见减分回答集中在只谈 API、忽视安全、软约束当硬控制、无指标、夸大指标。
