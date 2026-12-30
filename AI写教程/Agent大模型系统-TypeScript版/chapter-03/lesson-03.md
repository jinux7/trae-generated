# 3.3 MCP 原理：Host、Client、Server 与能力发现
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

上一节咱们手写了一个能跑的工具循环。现在换个视角，站在团队协作的角度看它，你会立刻发现一个很尴尬的事。

假设公司里有三拨人：售后团队想让自己的客服 Agent 能查订单、退钱；运维团队想让 IDE 里的编程助手能查内部日志；数据团队想让聊天机器人能查几个指标。这三个“助手”底层的模型可能都不一样，但它们需要的工具其实高度重合。

如果每家自己写一遍：售后团队写一份订单查询的 tool schema，运维团队再写一份，数据团队再写一份……最后就是三份描述不一致的 schema、三套各自为政的鉴权、三个版本的工具实现。改一个字段，三边都要发版。

MCP（Model Context Protocol）就是冲着这个问题来的。

## 它到底是个什么协议

一句话：**MCP 是一套开放协议，规定了“能力提供方”怎么把工具、资源、提示词暴露出来，以及“能力使用方”怎么发现、调用它们。**

关键词是“协议”，不是“框架”，也不是“模型能力”。它不关心你用 Python 还是 TypeScript 写 Server，不关心你用 DeepSeek 还是别的模型，也不关心 Host 是桌面客户端、IDE 插件还是你自己写的 Agent。只要两边都说 MCP 这门“普通话”，就能对接。

官方文档在 https://modelcontextprotocol.io/docs ，TypeScript SDK 在 https://github.com/modelcontextprotocol/typescript-sdk 。协议版本号用日期表示，比如 `2025-03-26`、`2025-06-18`、`2025-11-25`，新版本会继续往下排，具体以官方文档为准。你写业务代码时通常不用关心版本号，SDK 会替你协商；但排查问题时，看一眼版本号很有用。

PS：MCP 最初由 Anthropic 在 2024 年底开源提出，后来交给社区和基金会治理，SDK 覆盖 Python、TypeScript、Java、Go、Rust 等多种语言。这一段不是让你背，面试聊起来能多说一句“生态比较广”，比只会说“听说过”强。

## 三个角色：Host、Client、Server

MCP 里只有三个角色，但初学者最容易把它们搅在一起。咱们一个个拆。

**Host（宿主应用）**：你真正在用的那个应用。比如 Claude Desktop、Cursor、VS Code 里的扩展，或者你自己写的那个 `agent-host.ts`。Host 掌握着最重要的东西：用户是谁、当前对话是什么、用哪个模型、要不要展示确认框、要不要写审计日志。一个 Host 可以同时连接多个 Server。

**Client（客户端连接器）**：Host 内部为**每一个** Server 维护的连接对象，负责和那一个 Server 通信：发请求、收响应、处理通知、维护会话状态。Client 和 Server 是一对一的，一个 Client 只连一个 Server。你可以把 Client 理解成 Host 伸出去的一根“电话线”。

**Server（服务端）**：真正提供能力的那一方。它把工具（tools）、资源（resources）、提示词（prompts）注册好，然后等 Client 来问“你有哪些工具”、等 `tools/call` 来执行。Server 可以是本地一个子进程（stdio），也可以是远程的一个 HTTP 服务。

画出来大概是这样：

```text
┌──────────────────────────── Host（你的 Agent 应用）────────────────────────────┐
│                                                                              │
│   用户 / 会话 / 模型 / 权限 / 人工确认 UI / 审计日志                            │
│                                                                              │
│   ┌──────────────┐   ┌──────────────┐          ┌──────────────┐              │
│   │ MCP Client A │   │ MCP Client B │   ...    │ MCP Client C │              │
│   └──────┬───────┘   └──────┬───────┘          └──────┬───────┘              │
└──────────┼──────────────────┼─────────────────────────┼──────────────────────┘
           │ 1:1              │ 1:1                     │ 1:1
           ▼                  ▼                         ▼
   ┌──────────────┐   ┌──────────────┐          ┌──────────────┐
   │ 售后 Server   │   │ 知识库 Server │          │ 远程 Server   │
   │  tools: 查单  │   │  resources   │          │  prompts     │
   │  resources   │   │              │          │  tools       │
   │  prompts     │   │              │          │              │
   └──────────────┘   └──────────────┘          └──────────────┘
       本地子进程          本地子进程                 Streamable HTTP
```

注意，模型**不在**这张图里。这是一个特别容易说错的地方：模型并不知道 MCP 的存在。模型只认 Host 发给它的 `tools` 列表和 `tool_calls` 输出。把 MCP 工具转成模型能懂的 function schema，是 Host 的工作；模型提议调用哪个工具之后，把 `tools/call` 发给对应 Server，也是 Host 的工作。

再强调一遍：**MCP 是 Host 和 Server 之间的协议，不是模型和 Server 之间的协议。**

## 说的什么“语言”：JSON-RPC 2.0

MCP 的所有消息都是 JSON-RPC 2.0 格式，UTF-8 编码。JSON-RPC 是一种很简单的远程调用格式，就三种消息：

- **请求（Request）**：有 `jsonrpc`、`id`、`method`、`params`（可选）。发出后要等一个同 `id` 的响应。
- **响应（Response）**：有 `jsonrpc`、`id`，以及 `result` 或 `error` 二选一。
- **通知（Notification）**：有 `jsonrpc`、`method`、`params`，**没有 `id`**，发出去不等响应。

看几个真实长什么样的消息。握手请求：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": "2025-06-18",
    "capabilities": { "roots": { "listChanged": true } },
    "clientInfo": { "name": "after-sales-host", "version": "0.1.0" }
  }
}
```

服务端响应：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-06-18",
    "capabilities": {
      "tools": { "listChanged": true },
      "resources": { "subscribe": true, "listChanged": true },
      "prompts": { "listChanged": true }
    },
    "serverInfo": { "name": "after-sales-mcp", "version": "0.1.0" }
  }
}
```

列工具请求和它的响应：

```json
{ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }
```

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "tools": [
      {
        "name": "get_order",
        "description": "按订单号查询订单详情。只读。",
        "inputSchema": {
          "type": "object",
          "properties": { "order_id": { "type": "string" } },
          "required": ["order_id"]
        },
        "annotations": { "readOnlyHint": true }
      }
    ]
  }
}
```

调用工具：

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": { "name": "get_order", "arguments": { "order_id": "A1024" } }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "content": [ { "type": "text", "text": "{\"order_id\": \"A1024\", \"amount\": 3000, \"status\": \"paid\"}" } ],
    "isError": false
  }
}
```

这里有个特别重要的区分，很多人写 Host 时会搞混：

- **协议层错误**：`error` 字段，比如方法不存在（`-32601`）、参数不合法（`-32602`）、服务端内部错误（`-32603`）。这表示“这条 JSON-RPC 消息本身没处理成”。
- **工具执行层的错误**：`result` 里 `isError: true`。这表示“协议没问题，调用也收到了，但工具业务上失败了”，比如订单不存在、金额超限。工具执行错误 MUST 通过 `isError` 返回，而不是协议错误。

对 Host 来说，这两种情况要分开处理：协议错误往往意味着连接坏了或者调用方式写错了，该重连、该告警；`isError: true` 则是正常的业务信息，应该回填给模型，让它去跟用户解释或者换条路。

## 一次连接的生命周期

MCP 的连接是“有状态”的，大致分三段：初始化、正常运行、关闭（stdio 下就是关掉子进程）。咱们重点看初始化和一次工具调用。

```text
Client (Host 内)                                          Server
    │                                                        │
    │ ── initialize(protocolVersion, capabilities, info) ──▶ │
    │ ◀── result(protocolVersion, capabilities, serverInfo) ─│   ① 版本与能力协商
    │ ── notifications/initialized ────────────────────────▶ │   （通知，无 id）
    │                                                        │
    │ ── tools/list ───────────────────────────────────────▶ │   ② 发现能力
    │ ◀── tools: [get_order, check_refund_policy, ...] ──────│
    │ ── resources/templates/list（可选）──────────────────▶ │
    │ ◀── resourceTemplates: [order://{order_id}] ───────────│
    │ ── prompts/list（可选）──────────────────────────────▶ │
    │ ◀── prompts: [refund_review_prompt] ───────────────────│
    │                                                        │
    │        （以下进入 Host 的模型调用循环，按需重复多次）       │
    │ ── tools/call{name: get_order, arguments:{...}} ──────▶ │   ③ 执行工具
    │ ◀── result{content:[...], isError:false} ──────────────│
    │ ── tools/call{name: check_refund_policy, ...} ────────▶ │
    │ ◀── result{content:[...], isError:false} ──────────────│
    │                                                        │
    │ ──（关闭连接 / 结束子进程）────────────────────────────▶ │
```

### 初始化：先对暗号

第一步是 `initialize`。Client 发三样东西：

- `protocolVersion`：Client 支持的协议版本（日期字符串）。
- `capabilities`：Client 自己能提供什么能力。比如 `roots`（告诉 Server 可访问的目录范围）、`sampling`（允许 Server 反向请求 Host 调一次模型）、`elicitation`（允许 Server 向用户要补充信息）。
- `clientInfo`：名字和版本，用于日志和兼容性判断。

Server 回三样东西：它选的 `protocolVersion`、它的 `capabilities`、`serverInfo`。

版本协商规则很简单：Client 发的是自己支持的最新版本；如果 Server 也支持，就原样返回；如果不支持，Server 返回自己支持的版本，由 Client 决定是继续用这个版本，还是断开连接。所以你在日志里看到 Server 回的版本号和 Client 发的不一样，不一定是 bug，是协商结果。

握手响应之后，Client 还要发一条 `notifications/initialized` 通知。这一步没有响应，意思是“我准备好了，你可以开始正常处理请求了”。Server 在收到它之前，不应该乱发请求。

### 能力协商：有什么本事，先说清楚

`capabilities` 是一份“能力清单”。常用的字段：

| 方向 | 能力 | 含义 |
| --- | --- | --- |
| Server → Client | `tools` | 提供工具，支持 `tools/list`、`tools/call`；可声明 `listChanged` |
| Server → Client | `resources` | 提供资源，支持 `resources/list`、`resources/read`；可声明 `subscribe`、`listChanged` |
| Server → Client | `prompts` | 提供提示词模板，支持 `prompts/list`、`prompts/get` |
| Server → Client | `logging` | 可向 Client 发送日志消息 |
| Client → Server | `roots` | 告诉 Server 哪些目录/URI 是允许访问的 |
| Client → Server | `sampling` | 允许 Server 请求 Host 调模型（注意：调的是 Host 的模型，费用算 Host 的） |
| Client → Server | `elicitation` | 允许 Server 在工具执行中途向用户提问 |

能力协商的意义在于：**没声明就别调**。如果 Server 的 `capabilities` 里没有 `resources`，Host 就不应该去发 `resources/list`；如果 Client 没声明 `elicitation`，Server 就不能弹窗问用户要信息。Host 在写工具发现逻辑时，要先看一眼 `initialize` 的结果，再决定去拿哪些东西。

还有一个细节：列表接口是支持分页的，`tools/list` 可能返回 `nextCursor`，你要用 `cursor` 参数继续取，直到没有 `nextCursor`。工具少的时候一次就拿完了，工具多了不分页会漏工具。

## 回到对比：MCP 替换了手写循环里的哪几步

现在把 3.2 的 `tool-loop.ts` 和 MCP 对照一下，你会看得很清楚：

| 手写 tool loop 里的东西 | MCP 里的对应物 |
| --- | --- |
| 写死在代码里的 `TOOLS` 列表 | `tools/list` 返回的 `tools`，Host 动态发现 |
| `REGISTRY` 白名单 | Server 内部的注册表，Host 只按名字调 `tools/call` |
| `executeToolCall()` 直接调本地 TypeScript 函数 | 发 `tools/call`，拿 `result.content` 和 `isError` |
| 工具的参数类型校验 | Server 侧根据 `inputSchema` 校验（客户端仍应校验） |
| 本地 `ORDERS` 对象 | Server 背后的数据库/业务系统 |
| 工具结果字符串 | `content` 数组里的 text / image / resource 等 |
| 工具报错返回 `{"ok": false, ...}` | `result` 里 `isError: true` 或业务字段 |
| 无（每个 Host 各写各的） | 资源（resources）、提示词（prompts）、标准化错误、分页、通知 |

变化的核心只有一句：**“工具从哪来”从“代码里写死”变成了“协议里发现”，“执行工具”从“调本地函数”变成了“发一条 JSON-RPC”。** 模型那头的 tool loop，一行没变。

那 MCP **不**解决什么？也得说清楚，免得你把它想成银弹：

- **不负责选工具**。选哪个工具、参数填什么，还是模型的事。
- **不负责执行时机和确认**。要不要弹窗让用户确认、要不要拦下危险调用，是 Host 的事。
- **不负责业务规则**。金额上限、状态机、审批阈值，是 Server 和领域代码的事。
- **不负责身份认证的“魔法”**。协议里描述了授权的方式（远程 HTTP 场景基于 OAuth 的标准流程），但本地 stdio 怎么传身份，要你自己定，而且绝不能靠模型传参（3.9 细讲）。
- **不负责防提示词注入**。Server 返回的内容里如果夹着恶意指令，Host 得有隔离和过滤的意识。

所以你可以把 MCP 理解成“能力的 USB 接口标准”：它让设备插上就能用，但设备安不安全、有没有电、能不能偷偷拷文件，还得靠系统本身的设计。

## 容易误解的几个点

**误解一：MCP 是“模型的插件协议”。**

不是。模型完全不知道 MCP。MCP 连接的是 Host 里的 Client 和 Server。模型看到的只是 Host 转换后的 tools 列表。

**误解二：一个 Server 只能暴露 tools。**

不是。Server 可以同时有 tools、resources、prompts，也可以只有其中一种。只做只读查订单的 Server，可以只暴露 tools，再挂一个 `order://` 资源模板。

**误解三：通知和请求一样要等回复。**

通知没有 `id`，不会收到响应。比如 `notifications/tools/list_changed` 表示“工具列表变了，你重新拉一下”；`notifications/message` 用于日志。别在代码里 await 一个通知的返回值，也别把通知当成请求发。

**误解四：`tools/call` 失败就是抛异常。**

协议里工具失败是通过 `isError: true` 表达的，正常返回。只有 JSON-RPC 层面的问题才是 `error`。Host 必须两种都处理。

**误解五：`resources/*` 和 `tools/*` 是一回事。**

不是。Resource 是“按 URI 读取的上下文”，典型用法是 Host 把某个资源内容附加到上下文里，或者让用户从列表里挑一个打开；Tool 是模型可以主动调用、可能有副作用的能力。两者的控制权不同：资源更偏 Host/用户控制，工具是模型提议、Host 执行。具体怎么选，3.4 会给判断标准。

**误解六：协议版本号对不上就不能用。**

不一定，看协商结果。Client 发高版本、Server 回低版本，只要双方有交集，就能继续；完全没有交集才需要断开。实际开发里 SDK 会处理好，你只要在排错时知道去哪儿看日志。

## 本节小结

- MCP 是一套开放协议，规定了 Host/Client/Server 三方如何用 JSON-RPC 2.0 交换能力：Host 是用户、模型、权限的持有者；Client 是 Host 内一对一连接某个 Server 的连接器；Server 是能力的提供方；模型不感知 MCP。
- 消息分请求、响应、通知三种；工具业务失败用 `result.isError = true` 表达，协议层问题才用 `error` 对象，Host 要分开处理。
- 生命周期是 `initialize`（版本、能力、身份协商）→ `notifications/initialized` → 按能力调用 `tools/list`、`resources/list`、`prompts/list` → `tools/call` → 结束；列表接口有分页游标。
- 能力协商的原则是“没声明就别调”，Client 和 Server 的能力清单要都看一眼再决定调用路径。
- MCP 替换的是手写循环里“工具从哪来、怎么执行”这两步，循环本身、模型选工具、人工确认、业务规则、权限与幂等，仍然要靠 Host 和 Server 自己实现。
