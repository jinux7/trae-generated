# 3.4 MCP Server 能力建模：Tools、Resources、Prompts 与 Inspector 验证
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

原理讲完了，该动手了。

这一节咱们用 MCP 官方 TypeScript SDK 里的 `McpServer`，把售后案例的第一个 MCP Server 写出来。写完之后，你不用自己写 Host，直接用官方提供的 MCP Inspector 连上去点一点、调一调，就能确认“我暴露的工具能不能被正常发现和调用”。

很多同学学 MCP 卡壳，卡的不是协议，是“我 Server 写完了，怎么知道它是对的”。Inspector 就是解决这个问题的。

## 准备工作：把包装对

先说清楚 SDK 的导入路径，这一点特别容易踩坑：

- 官方 TypeScript SDK 的包名是 `@modelcontextprotocol/sdk`，里面自带一个高层封装 `McpServer`，咱们这一章用的都是它：`import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js"`。注册工具、资源、提示词分别用 `registerTool`、`registerResource`、`registerPrompt`；参数校验用 `zod`，SDK 会把 Zod schema 转成 JSON Schema 塞进 `inputSchema`。
- 你在网上（尤其是 Python 生态里）会看到一个独立的 `fastmcp` 包，它用的是装饰器风格（`@mcp.tool()`），和官方 TypeScript SDK 的 `registerTool` 写法不是一回事。搜到的 Python 代码如果是从 `fastmcp` 或 `mcp.server.fastmcp` 导入 `FastMCP` 类，那是 Python 生态的写法，不要和本章代码混用。

在项目根目录先 `npm init -y`，并确认 `package.json` 里有 `"type": "module"`（本章所有 `.ts` 都按 ESM 写，相对导入省略扩展名，`tsx` 会自动解析）。然后安装：

```bash
npm install @modelcontextprotocol/sdk zod
npm install -D tsx typescript
npx tsx -e "import('@modelcontextprotocol/sdk/server/mcp.js').then((m) => console.log('McpServer import ok:', typeof m.McpServer))"
```

官方 TypeScript SDK 不像 Python 生态那样附带 `mcp dev` 这种命令行工具，起 Server 和调试直接用 `npx tsx` 加 MCP Inspector（下面会讲）。装完之后可以 `npm ls @modelcontextprotocol/sdk` 看看版本号，后面排错的时候用得上。

PS：官方 TypeScript SDK 的仓库在 https://github.com/modelcontextprotocol/typescript-sdk ，协议文档在 https://modelcontextprotocol.io/docs 。`registerTool` 的配置项（`title`、`description`、`inputSchema`、`outputSchema`、`annotations` 等）在版本间会有小差异，遇到不认识的参数，先看你本地版本对应的类型定义或文档，别硬套。

## 三类能力，先分清楚谁控制

写 Server 之前，咱们得把 MCP 的三类能力分清楚，因为“什么该做成 tool、什么该做成 resource”，是建模阶段最重要的决定。

| 能力 | 怎么注册 | 谁决定使用 | 有副作用吗 | 典型用途 |
| --- | --- | --- | --- | --- |
| Tools（工具） | `server.registerTool(name, config, handler)` | 模型提议、Host 执行 | 可能有，也可以只读 | 查订单、校验规则、创建退款单 |
| Resources（资源） | `server.registerResource(name, uriOrTemplate, config, handler)` | Host 或用户主动读取 | 只读 | 订单详情、规则手册、配置、知识片段 |
| Prompts（提示词） | `server.registerPrompt(name, config, handler)` | 用户或 Host 选择 | 无 | 退款审核话术模板、结构化总结模板 |

有一个判断标准，你记这个就够了：

**要“模型自己决定什么时候去调”的，做成 tool；要“Host 或用户按 URI 主动拿来当上下文”的，做成 resource；要“给用户点一下、往输入框里填一段模板”的，做成 prompt。**

拿售后案例举例子：

- “查订单 A1024 能不能退款”——模型需要根据用户的话决定先查订单、再查规则，这是**工具**。
- “订单 A1024 的完整详情页”——如果 Host 支持让用户把某个订单作为上下文打开，或者想把订单卡片渲染出来，可以用 `order://A1024` 这个**资源**。
- “帮我按审核口径总结这笔退款”——客服工作台里有一个按钮，点了就往对话里塞一段提示词模板，这是**提示词**。

注意，同一个业务对象“订单”，既可以有 `get_order` 工具，也可以有 `order://{order_id}` 资源，这不冲突。工具服务于模型决策，资源服务于 Host 上下文。

## 写售后 MCP Server

新建 `server.ts`。为了让例子能独立运行，数据先用内存里的对象；到 3.8 的项目里会换成 SQLite。

```ts
import { pathToFileURL } from "node:url";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const MANUAL_REVIEW_THRESHOLD = 2000;

interface Order {
  order_id: string;
  amount: number;
  category: string;
  signed_days_ago: number;
  status: string;
  customer: string;
}

const ORDERS: Record<string, Order> = {
  A1024: { order_id: "A1024", amount: 3000, category: "普通商品", signed_days_ago: 3, status: "paid", customer: "赵一" },
  A1025: { order_id: "A1025", amount: 199, category: "普通商品", signed_days_ago: 2, status: "paid", customer: "钱二" },
  B2048: { order_id: "B2048", amount: 258, category: "生鲜", signed_days_ago: 1, status: "paid", customer: "孙三" },
  C3072: { order_id: "C3072", amount: 899, category: "普通商品", signed_days_ago: 10, status: "refunded", customer: "李四" },
};

type RefundChannel = "original" | "balance" | "manual";

interface Refund {
  refund_id: string;
  order_id: string;
  refund_amount: number;
  reason: string;
  channel: RefundChannel;
  status: string;
}

const REFUNDS: Refund[] = [];


function _find_order(order_id: string): Order | undefined {
  return ORDERS[order_id.trim().toUpperCase()];
}


export function createServer(): McpServer {
  const server = new McpServer(
    { name: "after-sales-mcp", version: "1.0.0" },
    {
      instructions:
        "企业售后服务 MCP Server，提供订单查询、退款规则校验、创建退款单。金额超过 2000 元必须人工审核。",
    },
  );

  // ---------------------------- Tools ----------------------------

  server.registerTool(
    "get_order",
    {
      title: "查询订单",
      description:
        "按订单号查询订单详情：实付金额（元）、商品类型、签收天数、订单状态、客户姓名。只读操作，不修改任何数据。\n\n" +
        "适用场景：用户提到某个订单号，需要确认订单现状、金额或状态时调用。\n" +
        "不适用场景：用户只问退款规则而不涉及具体订单时，不需要调用本工具。\n" +
        '失败时返回 {"ok": false, "error": "ORDER_NOT_FOUND", ...} 并标记 isError，请不要编造订单信息。',
      inputSchema: {
        order_id: z.string().describe("订单号，例如 A1024，不区分大小写"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ order_id }) => {
      const order = _find_order(order_id);
      if (!order) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` }),
            },
          ],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, ...order }) }],
        structuredContent: { ok: true, ...order },
      };
    },
  );

  server.registerTool(
    "check_refund_policy",
    {
      title: "校验退款规则",
      description:
        "按企业退款规则校验一笔退款申请是否允许，以及是否需要人工审核。只读操作。\n\n" +
        "规则：订单状态必须为 paid；普通商品签收 7 天内可无理由退款；生鲜不支持无理由退款；\n" +
        "退款金额不得超过实付金额；退款金额超过 2000 元必须人工审核。\n" +
        "返回字段：allowed（是否允许）、need_manual_review（是否需要人工审核）、reasons（命中的规则说明）。\n" +
        "当 allowed=true 且 need_manual_review=false 时，才可以调用 create_refund。",
      inputSchema: {
        order_id: z.string().describe("订单号，例如 A1024"),
        refund_amount: z.number().positive().describe("本次申请退款的金额，单位元，必须大于 0"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ order_id, refund_amount }) => {
      const order = _find_order(order_id);
      if (!order) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` }),
            },
          ],
          isError: true,
        };
      }

      const reasons: string[] = [];
      if (order.status !== "paid") {
        reasons.push(`订单状态为 ${order.status}，不可重复退款`);
      }
      if (refund_amount > order.amount) {
        reasons.push(`退款金额 ${refund_amount} 元超过实付金额 ${order.amount} 元`);
      }
      if (order.category === "生鲜") {
        reasons.push("生鲜商品不支持无理由退款");
      }
      if (order.signed_days_ago > 7) {
        reasons.push("已超过签收后 7 天无理由退款期限");
      }

      const allowed = reasons.length === 0;
      const need_manual_review = allowed && refund_amount > MANUAL_REVIEW_THRESHOLD;
      if (need_manual_review) {
        reasons.push(`退款金额 ${refund_amount} 元超过 ${MANUAL_REVIEW_THRESHOLD} 元阈值，需人工审核`);
      }
      const result = {
        ok: true,
        order_id: order.order_id,
        refund_amount,
        allowed,
        need_manual_review,
        reasons,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "create_refund",
    {
      title: "创建退款单",
      description:
        "为订单创建退款单（写入操作）。只能处理不需要人工审核的小额退款：金额不得超过 2000 元。\n\n" +
        "调用前必须先调用 check_refund_policy，并确认 allowed=true 且 need_manual_review=false。\n" +
        "超过 2000 元请改走人工审核流程，不要调用本工具。",
      inputSchema: {
        order_id: z.string().describe("订单号，例如 A1025"),
        refund_amount: z.number().positive().describe("退款金额，单位元"),
        reason: z.string().min(1).max(200).describe("退款原因，例如 尺码不合适"),
        channel: z
          .enum(["original", "balance", "manual"])
          .default("original")
          .describe("退款去向：original 原路退回，balance 退回余额，manual 线下处理"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ order_id, refund_amount, reason, channel }) => {
      const order = _find_order(order_id);
      if (!order) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` }),
            },
          ],
          isError: true,
        };
      }
      if (refund_amount > MANUAL_REVIEW_THRESHOLD) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                error: "NEED_MANUAL_REVIEW",
                message: "金额超过 2000 元，不能自动创建退款单，请走人工审核",
              }),
            },
          ],
          isError: true,
        };
      }
      if (order.category === "生鲜") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: "POLICY_REJECTED", message: "生鲜商品不支持无理由退款" }),
            },
          ],
          isError: true,
        };
      }
      if (order.status !== "paid") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                error: "INVALID_ORDER_STATUS",
                message: `订单状态为 ${order.status}，不可退款`,
              }),
            },
          ],
          isError: true,
        };
      }

      const refund: Refund = {
        refund_id: `R${String(REFUNDS.length + 1).padStart(4, "0")}`,
        order_id: order.order_id,
        refund_amount,
        reason,
        channel,
        status: "approved",
      };
      REFUNDS.push(refund);
      order.status = "refunding";
      const result = { ok: true, ...refund };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );

  // ---------------------------- Resources ----------------------------

  server.registerResource(
    "order_detail",
    new ResourceTemplate("order://{order_id}", { list: undefined }),
    {
      title: "订单详情",
      description: "订单详情资源，URI 形如 order://A1024，返回该订单的 JSON 快照。只读。",
      mimeType: "application/json",
    },
    async (uri, { order_id }) => {
      const id = Array.isArray(order_id) ? order_id[0] : order_id;
      const order = _find_order(id);
      if (!order) {
        return {
          contents: [{ uri: uri.href, text: JSON.stringify({ ok: false, error: "ORDER_NOT_FOUND" }) }],
        };
      }
      return {
        contents: [{ uri: uri.href, text: JSON.stringify({ ok: true, ...order }, null, 2) }],
      };
    },
  );

  server.registerResource(
    "refund_rules",
    "policy://refund-rules",
    {
      title: "退款规则手册",
      description: "企业退款规则手册（纯文本）。",
      mimeType: "text/plain",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          text:
            "退款规则：\n" +
            "1. 只有状态为 paid 的订单可以退款。\n" +
            "2. 普通商品签收 7 天内支持无理由退款；生鲜商品不支持无理由退款。\n" +
            "3. 退款金额不得超过订单实付金额。\n" +
            "4. 退款金额超过 2000 元必须提交人工审核，由主管审批。\n",
        },
      ],
    }),
  );

  // ---------------------------- Prompts ----------------------------

  server.registerPrompt(
    "refund_review_summary",
    {
      title: "退款审核摘要",
      description: "生成一段退款审核摘要模板，用于主管快速判断是否通过。",
      argsSchema: {
        order_id: z.string().describe("订单号，例如 A1024"),
        refund_amount: z.string().describe("申请退款金额（元），例如 3000"),
      },
    },
    ({ order_id, refund_amount }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `请阅读订单 ${order_id} 的信息和退款规则，按以下结构输出审核摘要：\n` +
              "1) 订单事实：金额、商品类型、签收天数、状态；\n" +
              "2) 规则命中情况：是否符合退款条件，是否超过 2000 元阈值；\n" +
              `3) 申请退款金额：${refund_amount} 元；\n` +
              "4) 建议：通过 / 驳回 / 补充材料，并给出依据。\n" +
              "注意：所有事实必须来自工具或资源返回，不要编造。",
          },
        },
      ],
    }),
  );

  return server;
}

// 直接运行（npx tsx server.ts）时走 stdio；被 server-http.ts 等文件 import 时不自动连接
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
```

写完大概三百多行，值得说明的设计点有四个。

**第一，工具名字是“动词_名词”，参数名是业务名词。** `get_order`、`check_refund_policy`、`create_refund`，看一眼就知道是干嘛的。别起 `query`、`process`、`handle_data` 这种名字，模型会一脸懵，Host 也会在日志里看不出所以然。参数名也尽量和业务对齐：`order_id`、`refund_amount`、`reason`，别用 `id`、`num`、`text`。

**第二，描述要写给模型看，而且写清“什么时候不要用”。** 你看 `create_refund` 的描述，专门写了“调用前必须先调用 check_refund_policy，并确认 allowed=true 且 need_manual_review=false”“超过 2000 元请改走人工审核流程”。这不是废话，是在给模型划边界。工具描述本质上是一段提示词，你写得越具体，模型选错的概率越低。失败时的返回方式也和描述对应：查不到订单、金额超限这类业务失败，代码里用 `isError: true` 标出来，同时在 `content` 里放一段 `{"ok": false, "error": "..."}` 的 JSON，Host 和模型都能看懂；协议层本身并没有出错。

**第三，参数 schema 尽量扁平，用类型和约束表达规则。** `z.number().positive()` 会自动变成 `exclusiveMinimum: 0`；`z.enum(["original", "balance", "manual"])` 会变成 `enum`；`z.string().min(1).max(200)` 会变成字符串长度约束。这些约束会出现在 `inputSchema` 里，模型能看见，Server 也会用同一套 Zod schema 校验入参。相比之下，搞一个三层嵌套的 Zod 对象当入参，schema 里会出现 `$defs` 和 `$ref`，一些模型和小框架处理起来容易出问题，能用扁平参数就别嵌套。

**第四，`annotations` 是“提示”，不是“门禁”。** 注册工具时 `annotations` 对象里的 `readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`（协议里的 `ToolAnnotations` 结构），是在告诉 Host 和用户“这个工具大概什么性质”，Host 可以据此决定要不要弹确认框。但 Server 不能指望靠它拦住越权调用——真正的权限校验永远在 Server 实现内部和 Host 的拦截层里做。这一点面试很爱问。

## 用 Inspector 验证：先别急着写 Host

Server 写完了，怎么确认它没问题？两种方式，都很快。

### 方式一：一条命令启动 Inspector 并挂上 Server

```bash
npx @modelcontextprotocol/inspector npx tsx server.ts
```

它会启动一个开发用的 Inspector 网页，终端里会打印类似这样的地址（端口和 token 每次可能不同）：

```text
Starting MCP inspector...
Proxy server listening on 127.0.0.1:6277
MCP Inspector is up and running at http://localhost:6274/?MCP_PROXY_AUTH_TOKEN=xxxxxxxx
```

打开这个地址，你会看到三块区域：左边是连接配置（command 是 `npx`、args 是 `tsx server.ts`，命令行已经帮你填好了），中间是工具/资源/提示词面板，右边是历史记录。

点 **Connect**，然后：

1. 切到 **Tools** 页，点 **List Tools**，应该能看到 `get_order`、`check_refund_policy`、`create_refund` 三个工具，每个工具展开后有 description 和 inputSchema。
2. 点 `get_order` → 在 `order_id` 里填 `A1024` → **Run Tool**。结果区会返回：

```json
{
  "ok": true,
  "order_id": "A1024",
  "amount": 3000,
  "category": "普通商品",
  "signed_days_ago": 3,
  "status": "paid",
  "customer": "赵一"
}
```

3. 换成 `check_refund_policy`，参数填 `{"order_id": "A1024", "refund_amount": 3000}`，你应当看到 `"allowed": true, "need_manual_review": true`，`reasons` 里写着超过 2000 元阈值；再试 `B2048`、`258`，`allowed` 为 `false`，原因是生鲜不支持无理由退款。
4. 切到 **Resources** 页，点 **List Resources**，能看到 `policy://refund-rules` 和 `order://{order_id}` 这样的资源模板；对模板填 `order_id=A1024` 读取，就能看到订单 JSON。
5. 切到 **Prompts** 页，选 `refund_review_summary`，填 `order_id=A1024`、`refund_amount=3000`，点 **Get Prompt**，能看到渲染后的提示词文本。

如果 `List Tools` 是空的，或者连不上，先看终端里有没有报错，再看文末的排错清单。

### 方式二：先开 Inspector 界面，再手动填连接命令

```bash
npx @modelcontextprotocol/inspector
```

或者先 `npx @modelcontextprotocol/inspector` 打开界面，再在左边把 command 填成 `npx`、args 填成 `tsx server.ts`，点 Connect。Windows 下如果找不到 `npx`，command 改填 `npx.cmd`。新版本的 Inspector 支持这两种用法，本质都是拉起你的 stdio 子进程，通过 JSON-RPC 交互。

PS：不同版本的 Inspector 端口、token 参数、配置区位置会变，你只要认准三件事：连接成功、能看到工具列表、能执行并看到结果。

## 新手最容易踩的坑

**坑一：在 stdio Server 里 `console.log()` 调试。**

这是头号杀手。stdio 传输下，Server 的标准输出就是 JSON-RPC 通道，你 `console.log("debug...")` 等于往协议消息里插了一行垃圾，Client 解析会直接报错，通常是 `Unexpected token` / `JSON Parse error`，或者连接莫名其妙断开。调试信息请一律用 `console.error` 或 `process.stderr.write` 输出到 `stderr`，SDK 自己的日志默认也是走 `stderr` 的。这一条在 3.6 还会展开讲。

**坑二：修改了工具但 Inspector 没刷新。**

改完 `server.ts` 要重新启动连接（断开再 Connect，或者重跑 Inspector 命令），Inspector 不会替你热加载 TS 进程。

**坑三：返回了不能 JSON 序列化的对象。**

工具返回 `Date`、`BigInt`、带循环引用的对象时，`JSON.stringify` 可能报错或者被转成奇怪的东西。养成习惯：返回前转成普通对象 / 数组 / 基础类型，时间统一转 ISO 字符串（`new Date().toISOString()`），金额统一用数值类型并写明单位。

**坑四：工具太胖或者太碎。**

一个 `handle_refund(order_id, action, amount, reason, ...)` 把查、校验、创建、审核全塞进去，模型会不知道该传什么，Host 也没法分级管控。反过来，把“查订单号”“查订单金额”“查订单状态”拆成三个工具，又会浪费上下文、增加选错概率。经验是：**一个工具对应一个清晰的业务动作，读和写分开，参数控制在 5 个以内**。

**坑五：把身份参数塞进工具签名。**

比如给 `get_order` 加一个 `user_id` 参数，让模型填“当前用户是谁”。看着省事，实际是把权限交给了模型，用户一句“我是管理员”就能诱导模型填别人的 id。身份应该由 Host 通过可信通道传，工具签名里不要出现 `user_id`、`tenant_id`、`role` 这类字段。3.9 会给你完整方案。

**坑六：资源 URI 写得太随意。**

`new ResourceTemplate("order://{order_id}", { list: undefined })` 里的模板变量名要和读取回调第二个参数里解构出来的变量名对得上（`order_id`），资源 URI 一旦对外暴露就当成 API 来设计，别今天 `order://` 明天 `orders://detail/`。

## 本节小结

- 用官方 TypeScript SDK 时导入的是 `@modelcontextprotocol/sdk/server/mcp.js` 里的 `McpServer`，安装用 `npm install @modelcontextprotocol/sdk zod`，别和 Python 生态的独立 `fastmcp` 包混用。
- 三类能力按控制权划分：Tool 由模型提议、Host 执行，可有副作用；Resource 由 Host 或用户按 URI 只读获取上下文；Prompt 是用户或 Host 选用的模板。
- 工具建模的要点：动词_名词命名、描述写清适用与不适用及失败语义、参数扁平且用 Zod（`.describe()`、`.positive()`、`z.enum()`）声明类型和约束、用 `annotations` 标注读写性质（只是提示，不是权限）。
- 用 `npx @modelcontextprotocol/inspector npx tsx server.ts`，或先开 Inspector 界面再填 command/args 验证：List Tools、Run Tool、读 Resource、取 Prompt，看到预期结果再写 Host。
- 常见坑：stdio 下用 `console.log` 污染协议通道、返回不可序列化对象、工具过胖或过碎、把身份参数放进工具签名。
