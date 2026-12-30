# 5.13 LangChain 生态：Deep Agents、LangSmith 与集成包
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

前面十二节，咱们的注意力一直在“Agent 怎么跑起来”。这一节把视角拉远，看看 Agent 跑起来之后，外面还围着哪些东西：任务更复杂时用的 Deep Agents，上线之后离不开的 LangSmith，以及把模型、工具、向量库接进来的各种集成包。

先说清楚这一节的定位：**不深挖，只认门**。每样东西告诉你它是什么、什么时候用、入口在哪，需要深入的在后续章节展开。

## Deep Agents：给“长任务”准备的现成套装

咱们用 `create_agent` 搭出来的 Agent，本质上是一个“模型 + 工具 + 中间件”的循环。对于“查个订单、答个问题”这类任务，它完全够用。但有些任务长这样：

- 读一个代码仓库，找出所有用到旧 API 的地方，逐个改掉；
- 调研一个行业，读几十篇资料，写一份两万字的报告；
- 把一个大任务拆成十几个子任务，每个子任务又需要查资料、写草稿、检查。

这类任务的共同点是：**步骤多、耗时长、上下文极其容易爆**。如果你只靠 `create_agent` 裸奔，很快就会遇到三个问题：模型忘了计划到哪了；历史太长塞不进上下文；子任务把主任务的上下文搞脏。

Deep Agents 就是 LangChain 团队针对这三件事打包好的“harness（执行套装）”。它建在 LangChain + LangGraph 之上，内置了几样东西：

| 能力 | 解决什么问题 | 大致是什么中间件/组件 |
| --- | --- | --- |
| 任务规划 | 长任务要有待办清单，知道做到哪了 | 待办清单中间件，模型可以增删改任务状态 |
| 虚拟文件系统 | 长内容写进文件，而不是全塞上下文 | 文件读写工具 + 后端存储 |
| 子 Agent | 把子任务丢给独立上下文的 Agent，主上下文保持干净 | 子 Agent 工具，子 Agent 的结果只把摘要返回主 Agent |
| 上下文管理 | 历史太长时自动压缩 | 摘要类中间件 |
| 记忆 | 跨会话记住用户偏好、项目约定 | 长期存储（store）相关组件 |
| 人工介入 | 关键步骤暂停等审批 | 中断与审批中间件 |

用法上，它有一个自己的入口（包名 `deepagents`，核心函数通常写作 `create_deep_agent`），返回的同样是一张编译好的图，所以前面学的 `invoke`、`stream`、`checkpointer`、中间件这些概念全都适用。

什么时候不该用它？**任务简单的时候**。Deep Agents 默认带了一堆中间件和工具，行为比你手写的 Agent 复杂得多：模型可能先去写待办清单、把结果写进文件、再启动子 Agent。对“查一下订单能不能退”这种任务，这是纯粹的浪费——更慢、更贵、更难排查。咱们下一章会专门讲怎么用、怎么配、什么时候拆开自己搭。

## LangSmith：让“它到底干了什么”不再是玄学

Agent 上线后，你一定遇到过这种对话：

> “用户说退款失败，你查一下怎么回事。”
> “我本地跑是好的。”

这时候你需要的是**追踪**：一次运行里，模型看到了什么、调了哪个工具、参数是什么、工具返回了什么、每一步花了多久、烧了多少 Token、在哪一步出错。

LangSmith 就是干这个的。它有四块能力，按使用频率排：

| 能力 | 干什么 | 什么时候用 |
| --- | --- | --- |
| Tracing（追踪） | 记录每次运行的完整调用树：模型调用、工具调用、中间件钩子、节点执行 | 调 bug、看性能、查成本，天天用 |
| Evaluation（评估） | 建数据集、定义评分器、批量跑评测、对比版本 | 改提示词/换模型/加中间件前后对比效果 |
| Prompt 调试 | 在界面上看提示词、改模板、对比输出 | 调提示词、复现某次“模型说胡话” |
| Monitoring（监控） | 看延迟、错误率、Token 消耗趋势 | 上线后盯盘 |

对 LangChain 的应用来说，LangSmith 的最大好处是**几乎零代码接入**：因为框架里的每一次模型调用、工具调用、图节点执行都打了追踪标记，你只要把环境变量配好，它自己就会把数据发上去。咱们前面读源码时看到的那些 `traceable(name=f"{m.name}.wrap_model_call")`，都是为这个服务的。

### 最小配置：三个环境变量

在 `.env` 里加：

```text
LANGSMITH_TRACING=true
LANGSMITH_API_KEY=lsv2_你的key
LANGSMITH_PROJECT=after-sales-demo
```

如果你账号不在默认区域，还得加 `LANGSMITH_ENDPOINT`，官方文档里给了各区域的地址：美国 GCP 默认 `https://api.smith.langchain.com`，欧洲 `https://eu.api.smith.langchain.com`，亚太 `https://apac.api.smith.langchain.com`，还有 AWS、Azure 的地址。国内网络访问时如果连不上，先确认区域和网络代理。

在代码里用 `dotenv` 载入，或者直接在启动脚本里设置：

```python
import os
os.environ["LANGSMITH_TRACING"] = "true"
os.environ["LANGSMITH_API_KEY"] = "lsv2_你的key"
os.environ["LANGSMITH_PROJECT"] = "after-sales-demo"

# 之后正常创建、调用 agent 就行，不需要任何额外代码

result = agent.invoke(
    {"messages": [{"role": "user", "content": "订单 B2048 能退吗？"}]},
    config={
        "configurable": {"thread_id": "thread-001"},
        "run_name": "refund-triage-demo",                 # 给这次运行起个名字
        "tags": ["demo", "lesson13"],                     # 方便筛选
        "metadata": {"user_id": "u_1001", "tenant": "t_01"},  # 打标签，便于按用户查
    },
)
```

注意两个小坑：

- 老教程里可能写的是 `LANGCHAIN_TRACING_V2=true`，LangSmith SDK 对老名字还有兼容，但新项目统一用 `LANGSMITH_` 前缀，别混着配；
- 环境变量必须在**创建模型/Agent 之前**设好（或者至少在第一次调用之前），否则 tracer 不会被初始化。

### 如何看一次 Agent 运行

1. 打开 LangSmith 控制台（`smith.langchain.com`），选到你的项目 `after-sales-demo`；
2. 左侧进 **Traces / 运行列表**，找到刚才那次 `refund-triage-demo`；
3. 点进去，你会看到一棵**调用树**，典型结构是这样：

```text
refund-triage-demo（根运行）
├── model（节点）
│   ├── TraceModel_M1.wrap_model_call（中间件钩子）
│   │   └── TraceModel_M2.wrap_model_call
│   │       └── ChatOpenAI（模型调用：输入消息、输出 AIMessage、Token 用量）
│   └── ...
├── tools（节点）
│   └── TraceToolMiddleware.wrap_tool_call
│       └── query_order（工具调用：参数、返回值、耗时）
└── model（节点）
    └── ...
```

4. 点开模型调用，看三样东西：**输入消息**（系统提示是不是你想的那样）、**输出**（`tool_calls` 或文本）、**Token 用量**；
5. 点开工具调用，看**参数**是不是模型传对了、**返回值**是不是太长；
6. 看每一步的**耗时**，找到慢在哪；
7. 出错时看红色的错误节点，`status="error"` 的工具结果也会体现在追踪里。

有个细节你看到跟踪树时可能会惊讶：根运行下面直接就是 `model`、`tools` 这些节点，中间只有中间件钩子的 span，没有 `A1.before_model` 这样的“节点级”很深的嵌套。这是因为 `before_model` 这类节点式钩子被包成了 `RunnableCallable(..., trace=False)`，它们的执行体现在图节点的流转里；而 `wrap_*` 钩子被 `traceable` 包了一层，所以单独成为 span。你看追踪树时按这个规律理解就行。

### 除了全局开关，还能怎么用

- **只追踪某一段**：用 `tracing_context(enabled=True)` 包住你想追踪的调用，避免无关调用也上报；
- **自定义函数上追踪**：给纯函数加 `@traceable`，它也会出现在调用树里；
- **按用户/租户筛选**：把 `user_id`、`tenant_id` 放 `config["metadata"]`，在控制台按 metadata 过滤；
- **评估**：在 LangSmith 上建数据集（问题 + 期望结论），写评分函数（是不是调了正确的工具、结论对不对、有没有引用依据），对改版前后各跑一遍，这是把“感觉变好了”变成“数据上变好了”的唯一办法。

咱们要提醒一句：**LangSmith 是托管服务，数据会上传到它的服务器**。有合规要求的团队要先确认哪些数据能出网；必要时用自托管的部署方式，或者只对脱敏后的环境开追踪。会话内容、用户手机号、订单金额这些，在追踪里都是明文。

## 集成包：LangChain 的“外设生态”

LangChain 本身只定义了接口（模型、工具、向量库、检索器），真正跟各家服务打交道的是一个个集成包。常见的分几类：

| 类别 | 代表包 | 说明 |
| --- | --- | --- |
| 模型供应商 | `langchain-openai`、`langchain-anthropic`、`langchain-deepseek` 等 | 一个供应商一个包，提供对应的 ChatModel。DeepSeek 走 OpenAI 兼容协议，用 `langchain-openai` 配 `base_url` 最省事 |
| 社区集成 | `langchain-community` | 大量第三方集成，用之前看一眼维护状态和版本，关键链路慎重 |
| MCP 适配 | `langchain-mcp-adapters` | 把 MCP Server 暴露的工具转成 LangChain 工具，直接放进 `create_agent(tools=...)` |
| 向量库/存储 | `langchain-chroma`、`langchain-postgres`、`langchain-qdrant` 等 | 给 RAG 和长期记忆用，按你们团队已有的数据库选 |
| 文本处理 | `langchain-text-splitters` | 文档切分，做 RAG 的基础件 |
| 工具类 | 各种搜索、爬虫、计算器集成 | 能用官方包就用官方包，不能用就自己写 `@tool` 包一层 |

MCP 这块值得单独说两句，因为它是近两年工具生态的主流方向。适配器的用法大致长这样（具体 API 以你装的版本为准）：

```python
# 需要 pip install langchain-mcp-adapters
from langchain_mcp_adapters.client import MultiServerMCPClient

async def load_mcp_tools():
    client = MultiServerMCPClient({
        "policy-server": {
            "transport": "stdio",
            "command": "python",
            "args": ["mcp_policy_server.py"],
        }
    })
    return await client.get_tools()      # 返回 list[BaseTool]，可直接传给 create_agent
```

拿到的是标准 `BaseTool` 列表，后面 `create_agent(tools=tools)` 用法一模一样。这里要注意的是：**MCP 工具的描述和参数是外部服务给的，你不能想当然地认为它写得清楚**。工具描述写得烂、参数没有约束，模型就会乱调。生产环境建议在接入时做一层审查，必要时用 `wrap_tool_call` 加校验。

写作时版本的 `langchain` 里还出现了一个 `langchain.mcp` 命名空间（beta），说明 MCP 的支持正在往主包里收。你看到它别奇怪，按官方文档使用即可。

选集成包有三条原则，送给你：

1. **能用官方就别说社区**：`langchain-openai` 出问题有官方维护，很多社区包只是“有人写了一个 wrapper”；
2. **关键链路自己包一层**：把第三方 SDK 调用写成自己的 `@tool` 函数，出错能兜、能打日志、能替换；
3. **钉死版本**：集成包和核心包的版本有兼容矩阵，`pip freeze` 锁住，别让 CI 某天自己升级到不兼容的版本。

## 本节小结

- Deep Agents 是 LangChain + LangGraph 之上的“长任务套装”，内置任务规划、虚拟文件系统、子 Agent、上下文压缩、记忆和人工介入；任务简单时别用，它会带来额外延迟和复杂度。
- LangSmith 提供追踪、评估、提示调试与监控；LangChain 应用接入几乎零代码，配置 `LANGSMITH_TRACING`、`LANGSMITH_API_KEY`、`LANGSMITH_PROJECT`（非默认区域还要 `LANGSMITH_ENDPOINT`）即可，调用时可用 `run_name`、`tags`、`metadata` 标记每次运行。
- 在控制台看一次运行，重点看调用树结构、模型的输入输出与 Token、工具的参数与返回、每步耗时和错误节点的 `status="error"`；`wrap_*` 中间件会成为独立 span，节点式钩子不单独成 span。
- 集成包按类分：模型供应商包、社区包 `langchain-community`、MCP 适配 `langchain-mcp-adapters`、向量库包、文本切分包；能官方不社区、关键链路自己包一层、版本钉死。
- LangSmith 是托管服务，开启追踪前要确认数据合规；敏感信息应先脱敏再上报。
