# 7.9 Agent 持久化工作流如何写进简历和面试？
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

七节正文加一个项目，咱们手里的东西不少了：领域建模、状态机、checkpointer、interrupt/resume、`updateState`、`asNode`、幂等键、局部重做、PPTX 导出。

但尴尬的是：这些东西写在简历上，很容易变成一行字——"熟悉 LangGraph，了解 interrupt 机制"。面试官扫一眼就过去了。

问题不在你做得少，而在于**你没把"难在哪、你怎么解的、结果如何"讲出来**。一个"生成 PPT"的玩具描述，和一个"让企业审批流在服务重启后不丢进度、单页失败只重做一页"的工程描述，分量差十倍。

这一节就干两件事：把 SlideCraft 写成简历上能打的项目；把这一章的高频面试题过一遍。

## 一、简历上的项目怎么写

### 先立三条原则

1. **先讲业务问题，再讲技术方案。** 面试官先要知道"这东西替谁解决了什么麻烦"，才有兴趣听你怎么做的。"AI 演示文稿 Agent"是业务，"LangGraph + checkpointer"是方案，顺序不能反。
2. **技术点要写"难在哪、怎么解"，不要写"用了什么"。** "使用了 LangGraph 的 checkpointer"是清单；"基于 LangGraph checkpoint 实现跨进程断点续跑，服务重启后从失败的那一页继续，已生成页面不重跑"是能力。
3. **指标要敢写、写清楚口径。** 没有线上数据就写可复现的结构性指标（"局部修改只重跑 1 页，模型调用量从 10 次降到 1 次"），别编"提效 300%"这种没法解释的数字。

### 对照表：哪些写法是减分的

| 减分写法 | 问题 | 加分写法 |
| --- | --- | --- |
| "使用 LangGraph 实现了 AI 生成 PPT" | 没有难点，像课程作业 | "基于 LangGraph 状态图实现演示文稿生成工作流，支持大纲人工审核、服务重启后续跑、单页失败重试与局部修改" |
| "使用了 interrupt 和 `Command({ resume })`" | 只报 API 名字 | "通过 `interrupt()` 在审核节点挂起、`new Command({ resume })` 携带人工决策与修改后的大纲恢复，审核人可改标题后通过或退回重审" |
| "使用了 DDD 分层" | 空话 | "以 DDD 划分 Deck 聚合、审核任务、生成任务三个边界，状态迁移与审核规则集中在领域层，节点只做编排" |
| "支持断点续跑" | 没说粒度 | "节点粒度控制到单页，checkpoint 每页落盘，生成中进程中断后仅重做未完成页面" |
| "提高了效率" | 无口径 | "10 页稿子第 7 页失败时，重做成本从整份 10 页降为 1 页；审核修改标题只需 1 次 resume，无需重生成大纲" |

### 项目描述示例（标准版，约 6 行）

> **SlideCraft · 企业级 AI 演示文稿生成 Agent**（个人项目 / 可写"核心开发"）
>
> - **背景**：面向市场与售前团队，输入主题/受众/页数生成大纲，经人工审核后逐页生成内容并导出 PPTX；单份 6–10 页，全流程含人工等待可能跨天。
> - **架构**：Node.js 22 + TypeScript（ESM）+ LangGraph 1.x 状态图编排，DDD 分层（Deck 聚合 / 审核任务 / 生成任务），DeepSeek（OpenAI 兼容）产出结构化内容，pptxgenjs 渲染 16:9 排版，SQLite（better-sqlite3）存业务数据与 LLM 结果缓存。
> - **持久化与人审**：引入 `SqliteSaver`/checkpointer 与稳定 `thread_id`，`interrupt()` 挂起大纲审核节点，`new Command({ resume })` 传回通过/修改后通过/退回重审/驳回四类决策；审核人改过的标题写入大纲新版本并触发页面重置。
> - **失败恢复与局部重做**：节点粒度拆到"单页"，节点内指数退避重试 3 次，耗尽后标记 `failed` 并继续后续页；支持按页 `retry/skip`，以及"把第 3 页改成对比表格"的单页局部修改（`updateState` 的 `asNode` + 续跑），其余页面零重跑。
> - **质量与幂等**：以 `(deck_id, page, revision, title, layout, instruction)` 生成幂等键缓存模型结果，节点重跑不重复计费；12 条验收用例覆盖重启、中断、失败、驳回、局部修改路径。

这一版适合放在简历的"项目经历"里，面试时每一条都能往下讲十分钟。

### 精简版（空间不够时，3 行）

> **SlideCraft · AI 演示文稿生成 Agent**（TypeScript / Node.js / LangGraph / DeepSeek / pptxgenjs）
> 基于 LangGraph 状态图实现"大纲生成 → 人工审核 → 逐页生成 → 导出 PPTX"长流程：`interrupt/resume` 支持审核挂起、改标题后继续、驳回；checkpoint 按页落盘，服务重启从失败页续跑，单页失败重试 3 次后跳过并标记；支持单页局部修改，只重跑目标页。

### 关于指标，怎么写得体面

没有线上流量，不要硬造"日活 10 万"。写你能解释、能被追问的：

| 指标类型 | 示例 | 面试官追问时你怎么答 |
| --- | --- | --- |
| 调用量 | "10 页稿子正常 11 次模型调用（1 大纲 + 10 页），单页重试最多 +3 次" | 直接说清调用构成，说明你知道钱花在哪 |
| 成本 | "局部修改 1 页只产生 1 次调用，相比整份重做省约 90% 调用" | 说明是结构性对比，不是线上统计 |
| 可靠性 | "12 条验收用例覆盖重启/中断/失败/驳回/局部修改" | 说清是自测用例，能现场演示 |
| 时延 | "单页生成 P50 约 6s（自测，deepseek-chat），大纲约 10s" | 承认是自测数据，讲清测试条件 |

PS：如果这是团队项目，把"我负责的"讲清楚——比如"我负责持久化与审核流、局部重做、导出模块"，别把整个团队的活都说成自己的，一追问就露馅。

## 二、12 个高频面试题

下面每个题给"回答骨架 + 可能的追问"。回答时先说结论（一句话），再展开，别从盘古开天讲起。

### 1. 什么是 durable execution（持久化执行）？和普通"把结果存数据库"有什么区别？

**骨架**：

- 结论：把"执行到哪了"也当作数据持久化，进程挂了、人走开了，换一个进程读回来接着跑。
- 存三样东西：状态数据、执行位置（下一步跑谁）、等待条件（在等谁回复）。
- 能恢复的前提是"节点可重放"，所以节点必须幂等；恢复是从某个节点开头重跑，而不是从节点中间一行继续。
- 和"存业务结果"的区别：存业务结果只解决"数据不丢"，还得自己写一堆 `if 有大纲没页面` 的分支去恢复；持久化执行存的是控制流，图自己知道下一步。

**追问**：那 checkpoint 里到底存了什么？——状态通道值、`next`、`checkpoint_id` 与父 ID、`metadata`（source/step）、`tasks`（含 error、interrupt）。

### 2. LangGraph 的 checkpointer 是怎么工作的？`thread_id`、`checkpoint_id` 分别是什么？

**骨架**：

- checkpointer 是读写存档的组件，每个超步（super-step）结束写一份快照；同一个超步里并行节点失败时，已成功节点的 writes 也会单独存下来，恢复时不用重跑。
- `thread_id`：一条任务线的编号，存取的逻辑分区，必须在 `config["configurable"]` 里传；`checkpoint_id`：某一份快照的编号，沿着 `parent` 串成历史链。
- `getState` 看最新、`getStateHistory` 看历史（默认新到旧），`updateState` 产生一个 `source=update` 的新快照而不是改旧快照。

**追问**：不给 `thread_id` 会怎样？——checkpointer 没法定位，报错；`getState` 会抛 "No checkpointer set" 之类（没配 checkpointer 时）。

### 3. `interrupt()` 的实现原理是什么？为什么节点会重跑？

**骨架**：

- 第一次调用时抛一个内部特殊异常（`GraphInterrupt`），运行时接住它，把中断信息写进 checkpointer，结束本轮 invoke，返回值里带 `__interrupt__`。
- 恢复时用同一个 `thread_id` 调 `invoke(new Command({ resume: 值 }), config)`，运行时读到 `next=[ '该节点' ]`，把节点从头再执行一遍；这次 `interrupt()` 不抛异常，直接返回 resume 值。
- 所以 `interrupt()` 之前的代码会被执行多次：不能有副作用、不能有随机性、不能调模型；官方建议把副作用放到 interrupt 之后，或者拆到单独节点。

**追问**：那怎么校验人工输入？——一个节点只调用一次 `interrupt()`，在 interrupt 之后校验，非法就返回状态 + 条件边绕回这个节点重新 interrupt，不要用 `while` 循环 interrupt。

### 4. `new Command({ resume })` 的值是怎么传到节点里的？多个 interrupt 怎么处理？

**骨架**：

- resume 值就是节点里 `interrupt()` 的返回值本身，传对象就是对象，传字符串就是字符串。
- 一次 resume 回答一个中断；并行分支同时有多个中断时，用 `{interrupt_id: 值}` 的映射一起回答。
- 同一个节点内有多个 `interrupt()` 时按调用顺序索引匹配然后喂值，所以不能条件跳过、不能重排、不能用不确定循环。
- 想强类型可以用 `responseSchema`（传一个 Zod schema），校验不过会抛校验错误且不算已作答，可以同一 thread 重传。

**追问**：resume 传的值能带对象吗？——不能，必须 JSON 可序列化，复杂对象先转成普通对象。

### 5. `updateState` 和 resume 里带修改值有什么区别？`asNode` 是干嘛的？

**骨架**：

- resume 带修改：修改和决策一起进节点、一起落 checkpoint、一起过领域校验，原子；适合"审核现场改标题"。
- `updateState`：随时给状态打补丁，生成新快照（`source=update`），按 reducer 合并，**不解除中断**，也不走节点里的校验；适合后台修正、局部修改入口、测试时预设状态。
- `asNode`：指定这次更新"算哪个节点写的"，图会从那个节点的出边继续执行。局部重做单页就靠它——`asNode = "generate_slide"`，条件边再去找 `pending` 页。

**追问**：不传 `asNode` 会怎样？——框架会从 checkpoint 版本历史推断最后写状态的节点（fork 场景一般对）；并行分支推断不出来会 `InvalidUpdateError`。

### 6. 节点重跑怎么保证不重复调模型、不重复写库？

**骨架**：

- 模型调用：幂等键 = 所有影响输出的输入（稿子 ID、页码、版本、标题、布局、修改指令）做确定性哈希；结果写 `llm_cache` 表，失败的结果不缓存；节点重跑先查键。
- 写库：UPSERT（`INSERT ... ON CONFLICT DO UPDATE`），同一页重跑多少次都只有一行。
- 副作用后置：通知、webhook 放单独节点或节点最后；外部系统有幂等键的直接传（支付、下单类接口通常支持）。
- 写业务库在返回状态之前：先写库，再返回状态进 checkpoint；反了的话 checkpoint 说成了、库里没有。

**追问**：修改指令变了但 revision 没变，命中旧缓存怎么办？——所以幂等键必须包含 `instruction` 和 `revision`，这也是一道配套设计。

### 7. 长流程里第 7 步失败了，怎么做到只重做第 7 步？

**骨架**：

- 两层恢复：外层 checkpoint 保证"流程不用从头跑"，内层单元状态（每页 status/attempts/error/revision）保证"不用整批重做"。
- 节点拆到最小可重试粒度：一次节点调用只生成一页，推进器只找第一张 `pending`；失败重试次数耗尽，标 `failed`、记录 error、继续下一页，不让一页阻塞整份。
- 事后重做：`updateState` 把那一页改回 `pending` → `asNode = "generate_slide"` → `invoke(null, config)`；只重跑这一页，其它页不动。
- 不可降级步骤（大纲生成、导出）反过来让异常抛出，`invoke(null)` 重试，别硬降级。

**追问**：如果这一页是毒丸，每次重试都失败呢？——重试次数上限、标记 `failed` 不参与路由（只认 `pending`，避免死循环）、人工 `skip`；再加连续失败熔断，防止整批白跑。

### 8. 审核超时、取消怎么做？`interrupt` 有超时吗？

**骨架**：

- 没有。`interrupt()` 会一直等，这是持久化执行的特性。
- 超时靠外部：审核任务表记 `created_at`，定时任务扫超时，发提醒或自动取消；取消也是一次 resume（`{"action": "cancel"}`），节点把它当驳回处理并留审计记录。
- 不要用"删 thread"或"从头重跑"来当超时，前者丢现场丢记录，后者可能再次超时且重复花钱。
- 撤销已通过：走"重新送审"的新任务；要回到旧状态用 `getStateHistory` 的时间旅行，但它会重跑后续节点、重新触发 interrupt，只适合调试。

**追问**：前端一直轮询会不会有问题？——不会，`getState` 只读不执行；注意别把"轮询"做成"重放"。

### 9. checkpointer 怎么选？生产上要注意什么？

**骨架**：

- `MemorySaver` 单测；`SqliteSaver` 本地/桌面/小工具（单机、写串行）；`PostgresSaver` 生产（多实例）；团队已有 Redis/Mongo 也可选对应实现。
- `thread_id` 要稳定、要存业务表，长度别超 255（Postgres 列限制）；一个 thread 同一时刻只能有一个执行者，应用层用 DB 抢占或分布式锁保证串行。
- checkpoint 体积：每步存全量通道值，大产物（图片、二进制）放对象存储、状态只放 ID/URL；只追加的长通道可考虑 DeltaChannel。
- 清理：任务结束 `deleteThread()` 或按保留策略清；别把还在等审核的清了。
- durability：`exit`/`async`(默认)/`sync`，副作用重、不能重跑的步骤切 `sync`。

**追问**：SQLite 多进程并发写会怎样？——`database is locked`；`better-sqlite3` 的 `Database` 实例不能跨 worker 线程共享，但这解决的是线程问题，不解决多进程争锁。

### 10. 怎么测试一个带 interrupt 和恢复的工作流？

**骨架**：

- 领域层纯单测：状态迁移、非法迁移、大纲校验、幂等键，不依赖图、不调模型。
- 图测试用 `MemorySaver` + fake LLM（或 mock 模式），固定 `thread_id`，每测例用新库。
- 断言方式：第一次 `invoke` 后断言 `result.__interrupt__` 的 payload；`(await getState(config)).next` 等于期望节点；`invoke(new Command({ resume }))` 后断言 `values` 与业务表。
- 故障注入：在 fake 客户端里让第 N 页抛 `TimeoutError`，断言第 N 页 `failed`、其它页 `generated`、状态 `generated_with_errors`；再跑 `retry` 断言只生成一页。
- 重启测试：进程 A `invoke` 到中断后退出，进程 B 用同一 `thread_id` 和同一 db 文件 `getState` + `invoke(new Command({ resume }))`，断言结果一致——这是最有说服力的一个测试。
- 导出测试：用 `jszip` 解压导出的 `.pptx`，断言页数（`ppt/slides/slideN.xml` 的个数）、标题文本、表格行数、`notesSlide` 里的备注内容。

**追问**：怎么保证测试不随机失败？——模型调用全部 fake；时间/随机数注入；断言不依赖 checkpoint_id、订单号这类随机值。

### 11. 这套方案和 Celery 重试、Temporal 这类工作流引擎有什么区别？什么时候不该用 LangGraph？

**骨架**：

- Celery 重试是任务级：任务失败整体重来，没有"图状态"、没有"挂在某一步等人"的语义，也不保存中间状态；要做审核暂停，你得自己写任务状态机 + 轮询。
- Temporal 是通用 durable execution 引擎，工作流代码 + activity，强在长事务、补偿、定时器；但它不天然懂 LLM、消息、工具调用、流式输出。LangGraph 把 checkpoint/中断做在图运行时里，和 Agent 的模型调用、工具循环、流式更贴。
- 什么时候不该用：流程短、一次能跑完、不需要人工介入、不需要恢复——直接函数调用甚至 `createAgent` 就够了；为了"持久化"把一个 10 秒的脚本画成图，是给自己加负担。

**追问**：那你会怎么混合使用？——重活（长耗时、要重试的模型调用）放 worker/队列，流程编排交给图；图只做"决定下一步"，不干重活。

### 12. 讲一次你在这个项目里踩的坑，怎么定位的？

**骨架**（选一个你真正会的，下面给两个模板）：

- **坑 A：改了第 3 页指令，结果内容没变。** 现象：`edit` 之后日志显示生成了，但导出还是旧内容。排查：查 `slides` 表发现 `revision` 没变、`instruction` 变了但没进幂等键 → 命中 `llm_cache`。修复：幂等键加入 `instruction` 与 `revision`，`edit` 时 `revision+1`。复盘：**缓存的键必须覆盖所有影响输出的输入**，并补了一条"改了指令必须产生新内容"的验收用例。
- **坑 B：审核节点重跑把大纲又生成了一遍。** 现象：点一次"通过"多花了一次大纲的钱。原因：最初把"调模型生成大纲"写在了 `review_outline` 的 `interrupt()` 之前，恢复时节点从头重跑。修复：拆出 `plan_outline` 节点，审核节点只留 `interrupt()` + 校验 + 写库。复盘：**interrupt 之前只能有只读、确定的代码。**

**追问**：怎么快速定位的？——看 `getStateHistory` 的 `source` 和 `step`，看 `next` 停在哪、节点里打印了哪些日志，再用 `llm_cache` 的命中数判断有没有重复调用。

## 三、常见的减分回答

| 减分回答 | 为什么减分 | 改成 |
| --- | --- | --- |
| "`interrupt()` 就是让程序 sleep 等人工输入" | 完全误解机制，说明没看过怎么实现 | "它是抛异常 + 存 checkpoint + 结束本轮调用，恢复时节点重跑" |
| "checkpointer 就是把对话历史存数据库" | 把持久化执行降级成存记录 | "存的是状态 + 执行位置 + 等待条件，恢复时图知道下一步跑谁" |
| "失败了就整个重跑，反正有缓存" | 说明没做过部分成功、没算过成本 | "节点粒度+单元状态做部分成功，只重做失败单元" |
| "幂等就是加个唯一 ID" | 概念不清 | "幂等键要由输入确定性算出，要覆盖所有影响输出的字段，失败结果不能缓存" |
| "`updateState` 没用过，我们都是重新 invoke" | 高级场景没实操 | 讲清 resume 带修改 vs `updateState` + `asNode` 的分工 |
| "恢复测试？手动跑一下就行了" | 没有可重复验证的手段 | 讲进程 A/B 两个进程的验证方式 + fake LLM 故障注入 |
| "DDD 太虚了，就是几个对象传来传去" | 贬低自己的设计，也让面试官怀疑代码质量 | "规则放在领域对象里，节点只做编排，规则能脱离图和模型单测" |
| "都是 LangGraph 自动的，我没细看" | 遇到线上问题就束手无策 | 至少能讲清 `next`、`tasks`、`metadata.source` 怎么读、怎么排查 |

## 四、面试现场演示建议（3 分钟脚本）

如果面试允许现场演示，提前把 `SLIDECRAFT_MOCK=1` 准备好，按这个顺序打：

```bash
# 1. 新建任务，停在审核（展示 interrupt payload）
SLIDECRAFT_MOCK=1 npx tsx slidecraft/cli.ts new "企业 Agent 落地" --pages 6
#   记下 thread_id

# 2. 假装关掉进程，新终端查状态（展示 getState：next=[ 'review_outline' ]）
npx tsx slidecraft/cli.ts show job-deck-xxxx

# 3. 审核人改第 2 页标题并通过（展示 resume 带修改 → 生成 6 页）
SLIDECRAFT_MOCK=1 npx tsx slidecraft/cli.ts approve job-deck-xxxx --set-title "2=三个真实落地场景"

# 4. 只改第 3 页为对比表格（展示只重跑一页）
SLIDECRAFT_MOCK=1 npx tsx slidecraft/cli.ts edit job-deck-xxxx 3 "把第 3 页改成对比表格"

# 5. 导出
npx tsx slidecraft/cli.ts export job-deck-xxxx
```

每一步都能指着输出讲："你看这里 `next=[ 'review_outline' ]`，说明它停在审核；我关掉终端它也不丢；这一步只打印了第 3 页，说明其它 5 页没重跑。" 三分钟，比背十分钟概念有用。

## 本节小结

- 简历项目的写法：业务问题先行 → 技术方案讲难点 → 指标讲口径；用"解决了什么"替代"用了什么"；不编造线上数据，写可复现的结构性指标。
- 项目描述可以按"背景 / 架构 / 持久化与人审 / 失败恢复与局部重做 / 质量与幂等"五条写，每条都能展开讲十分钟；空间不够时用三行精简版。
- 12 个高频题的核心结论：持久化执行存控制流；checkpointer 按超步存快照、`thread_id` 是任务线；`interrupt()` 是抛异常+存现场、恢复时节点重跑、前面不能有副作用；resume 值就是 `interrupt()` 的返回值，多中断用映射或顺序匹配；resume 带修改原子、`updateState` 打补丁且靠 `asNode` 决定下一步；幂等键覆盖全部输入、写库 UPSERT、先写库再返回状态；两层恢复 + 单元状态实现局部重做；interrupt 无超时，超时取消在外部；checkpointer 选型与串行锁、体积、清理；测试用 fake LLM + 双进程验证恢复；与 Celery/Temporal 的差异要能说清，也要知道什么时候不该用。
- 减分回答集中在"机制讲错"和"没实操"：sleep 式中断、存聊天记录式 checkpoint、整体重跑式恢复、唯一 ID 式幂等、没测过恢复。把这些坑提前改掉。
- 现场演示按"新建停在审核 → 关进程查状态 → 改标题通过 → 只改一页 → 导出"五步走，每一步都指着 `next`、日志和数据库说话。

这一章从头走到尾，咱们把一个只能在页面上聊天的 Agent，变成了一个能暂停、能等人、能改、能失败、能续做、能交付的工作流。第 7 章到这里就结束了，建议你把 SlideCraft 的代码自己敲一遍、跑一遍验收用例——面试时你能当场演示的东西，才是真正属于你的东西。
