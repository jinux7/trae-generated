# 3.7 MCP 退款审核实战：人工确认、长任务与 MCP Apps
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

到这一节，工具能列出来、能调用、能回填，基础链路已经通了。但真实业务从来不止“能跑”。

拿退款这个场景来说：用户说“订单 A1024 退 3000 元”，Agent 查了订单、校验了规则，被告知“可以退，但超过 2000 元需要人工审核”。接下来的每一步都开始变得敏感——

- 能不能让模型自己决定“那就绕过审核直接退”？
- 人工审核要不要弹窗确认？确认的是“create_refund 这个工具”还是“给 A1024 退 3000 元这件事”？
- 审核可能几分钟甚至几小时，Agent 是干等着还是先返回？
- 如果 Host 支持渲染交互卡片，确认界面长什么样？不支持呢？

这一节咱们就把这三件事讲透：**人工确认、长任务、MCP Apps 与降级**。

## 先把状态流画出来

先有个整体印象：

```text
用户：订单 A1024 退 3000 元
   │
   ▼
[只读] get_order(A1024) ──▶ 金额 3000 / 普通商品 / 签收 3 天 / paid
   │
   ▼
[只读] check_refund_policy(A1024, 3000) ──▶ allowed=true, need_manual_review=true
   │
   ├── need_manual_review=false 且 allowed=true ──▶ [写入] create_refund
   │                                                   │
   │                                       Host 人工确认（写操作）
   │                                                   │
   │                                                   ▼
   │                                            退款单 R0001（approved）
   │
   └── need_manual_review=true ──▶ [写入/长任务] submit_manual_review
                                       │ 立即返回 task_id = T-0001, status=queued
                                       ▼
                              ┌─────────────────────┐
                              │  审核队列（人）       │
                              │  queued → in_review  │
                              └────┬───────────┬────┘
                                   │           │
                              approved      rejected
                                   │           │
                    [危险] decide_review（主管，Host 人工确认）
                                   │
                                   ▼
                        通知用户 + 创建退款单/驳回
```

三个关键点：**只读工具自动执行；写入和危险工具必须人工确认；慢操作拆成长任务。**

## 工具分级：只读、写入、危险

别急着上代码，先把“工具分级”定下来。建议分三级：

| 级别 | 含义 | 例子 | Host 默认策略 |
| --- | --- | --- | --- |
| 只读 read | 不改任何状态，可重复调用 | `get_order`、`check_refund_policy`、`get_review_task` | 直接执行 |
| 写入 write | 会改业务状态，但影响可控、通常可回滚/有业务约束 | `create_refund`、`submit_manual_review` | 需要人工确认（或按金额/频次升级） |
| 危险 danger | 直接影响资金、权限或不可逆 | `decide_review`（审批通过/驳回） | 必须人工确认，且要求特定角色，禁止模型自动触发 |

Server 端用 MCP 的 `annotations` 标注大致性质（和 3.4 一样，写在 `registerTool` 的配置对象里）：

```ts
server.registerTool(
  "create_refund",
  {
    description: "……",
    inputSchema: { /* 省略 */ },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async (args) => { /* 省略 */ },
);

server.registerTool(
  "decide_review",
  {
    description: "……",
    inputSchema: { /* 省略 */ },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async (args) => { /* 省略 */ },
);
```

但请注意，**annotations 只是给 Host 看的提示，不是安全边界**。Host 不能因为 Server 说 `readOnlyHint: true` 就无条件信任，也不该只靠 annotations 决定是否要确认——真正做确认拦截的，是 Host 自己维护的策略表（加上 Server 端本身的权限校验）。原因很简单：annotations 是 Server 提供的，Server 可能是第三方写的，甚至可能是恶意或被篡改的。安全策略要在 Host 侧有自己的白名单和规则。

## Host 侧人工确认：确认的是“这件事”，不是“这个工具”

先看两种错误做法。

**错误做法一：让模型去问用户“可以吗”，模型说用户同意了就执行。**

用户原话可能是“帮我退一下，应该不用问我吧”，模型顺势就回一句“用户已确认”，然后调用 `create_refund`。提示词里写“必须得到用户同意”只能降低概率，不能兜底——模型输出是不可信输入，确认必须发生在模型之外。

**错误做法二：确认只针对工具名，不针对参数。**

Host 弹窗：“是否允许调用 create_refund？”用户点了同意。但在第一次提议和真正执行之间，模型又生成了一轮 `create_refund({"order_id": "A1024", "refund_amount": 30000, ...})`——用户同意的是 3000，执行的是 30000。这种“调包”在参数会被模型重新生成的系统里是真实存在的风险。

所以正确的设计是：**确认单绑定具体参数，人工确认的是“给订单 A1024 退 3000 元”这件事。**

```text
模型提议 create_refund(A1024, 3000, 尺码不合适)
        │
        ▼
Host ApprovalGate：
   1. 计算参数哈希 argsHash = sha256(规范化 JSON)
   2. 生成 approval_id，记录 (tool_call_id, tool, args, argsHash, 过期时间)
   3. 不执行！回填 tool 消息：{"status":"pending_approval","approval_id":"...","summary":"给订单 A1024 退款 3000 元"}
        │
        ▼
模型只能对用户说：这笔退款需要您确认一下，确认单号 xxx
        │
        ▼
人工在 Host 界面（终端 / Web / MCP App）看到摘要，点同意
        │
        ▼
Host 校验：approval_id 存在、未过期、argsHash 与当前参数一致
        │
        ├─ 一致且同意 ──▶ 执行 tools/call(create_refund, 原参数) ──▶ 回填 tool 消息
        ├─ 拒绝 ─────────▶ 回填 {"status":"rejected_by_human"}，模型告知用户
        └─ 参数不一致 ───▶ 拒绝执行，要求重新确认
```

核心代码大概长这样（`host/approval.ts`）：

```ts
import { createHash, randomUUID } from "node:crypto";

export const APPROVAL_TTL_SECONDS = 300;

// 键名排序后再序列化：同一份参数永远得到同一个字符串，哈希才稳定
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function argsHash(tool_name: string, arguments_: Record<string, unknown>): string {
  const canonical = stableStringify({ tool: tool_name, args: arguments_ });
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

export interface PendingApproval {
  approval_id: string;
  tool_call_id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
  digest: string;
  summary: string;
  created_at: number; // 毫秒时间戳
  status: string;
}

export class ApprovalGate {
  private readonly require_approval: Set<string>;
  readonly pending = new Map<string, PendingApproval>();

  constructor(require_approval: Iterable<string>) {
    this.require_approval = new Set(require_approval);
  }

  needsApproval(tool_name: string): boolean {
    return this.require_approval.has(tool_name);
  }

  create(
    tool_call_id: string,
    tool_name: string,
    arguments_: Record<string, unknown>,
    summary: string,
  ): PendingApproval {
    const p: PendingApproval = {
      approval_id: `C-${randomUUID().replace(/-/g, "").slice(0, 8)}`,
      tool_call_id,
      tool_name,
      arguments: arguments_,
      digest: argsHash(tool_name, arguments_),
      summary,
      created_at: Date.now(),
      status: "pending",
    };
    this.pending.set(p.approval_id, p);
    return p;
  }

  take(approval_id: string): PendingApproval | undefined {
    const p = this.pending.get(approval_id);
    this.pending.delete(approval_id);
    return p;
  }
}
```

在 Host 循环里，对每次工具调用做判断（`MCPToolbox` 就是 3.5 那个 toolbox）：

```ts
const REQUIRE_APPROVAL = new Set(["create_refund", "submit_manual_review", "decide_review"]);

async function handleToolCall(
  tc: OpenAI.Chat.ChatCompletionMessageFunctionToolCall,
  args: Record<string, unknown>,
  toolbox: MCPToolbox,
  gate: ApprovalGate,
): Promise<string> {
  const name = tc.function.name;
  if (gate.needsApproval(name)) {
    const amount = args.refund_amount;
    const summary = `执行 ${name}：订单 ${String(args.order_id)}` + (amount ? `，退款 ${String(amount)} 元` : "");
    const p = gate.create(tc.id, name, args, summary);
    // 不执行！只把待确认信息回填给模型
    return JSON.stringify({
      status: "pending_approval",
      approval_id: p.approval_id,
      summary,
      message: "该操作尚未执行，需要人工确认。请向用户说明确认事项，不要声称已经完成。",
    });
  }
  const [, text] = await toolbox.call(name, args);
  return text;
}
```

主流程里，当模型结束本轮、但还有未处理的确认单时：

```ts
async function confirmAndExecute(
  p: PendingApproval,
  approved: boolean,
  toolbox: MCPToolbox,
): Promise<string> {
  if (Date.now() - p.created_at > APPROVAL_TTL_SECONDS * 1000) {
    return JSON.stringify({ status: "expired", message: "确认单已过期，请重新发起" });
  }
  if (!approved) {
    return JSON.stringify({ status: "rejected_by_human", message: "人工已拒绝该操作" });
  }
  if (argsHash(p.tool_name, p.arguments) !== p.digest) {
    throw new Error("参数校验不一致，拒绝执行"); // 理论上不会走到，除非代码被改坏
  }
  const [, text] = await toolbox.call(p.tool_name, p.arguments);
  return text;
}
```

终端 demo 里，用 `node:readline` 问一句 `rl.question("确认执行？[y/N] ")` 就充当了人工确认界面；在真实产品里，这是前端弹窗、审核工单或者 MCP Apps 卡片。注意 `confirmAndExecute` 返回的文本要塞回 `messages` 里，作为原 `tool_call_id` 的 `tool` 消息，然后让模型继续生成——这样模型才知道“刚才那件事的结果是什么”。

PS：确认单只存在内存里是有风险的，Host 重启就丢了。项目里（3.10）我们会把确认单落库，并配合幂等键保证“确认后重放”安全。

## 长任务：提交审核，拿 task_id 回来

现在看第二个问题：审核要人来做，人不会在你发请求后的 200 毫秒内就点同意。

如果 `submit_manual_review` 是同步的——请求发出去，Server 一直等到主管审批完才返回——会发生什么？

- HTTP 连接挂几分钟，中间随便一个代理超时就断了；
- 模型循环卡在 `await client.callTool(...)` 上，用户界面转圈，什么也做不了；
- 连接断了重试一次，可能又提交了一个重复任务。

所以长任务的标准套路是：**提交即返回，返回凭证，后续查状态。**

咱们在 Server 里加两个工具（先给内存版，项目里会落库），写法沿用 3.4 的 `registerTool`，业务失败一律返回 `isError: true`：

```ts
import { z } from "zod";

interface ReviewTask {
  task_id: string;
  order_id: string;
  refund_amount: number;
  reason: string;
  status: string; // queued -> in_review -> approved / rejected / expired
  submitter: string;
  reviewer: string | null;
  comment: string | null;
}

const REVIEW_TASKS: Record<string, ReviewTask> = {};

server.registerTool(
  "submit_manual_review",
  {
    title: "提交人工审核",
    description:
      "为超过 2000 元的大额退款提交人工审核任务。立即返回 task_id，不会等待审核完成。\n\n" +
      "提交后请使用 get_review_task(task_id) 查询进度；不要把“已提交”当成“已通过”。",
    inputSchema: {
      order_id: z.string().describe("订单号"),
      refund_amount: z.number().positive().describe("申请退款金额，单位元"),
      reason: z.string().min(1).max(200).describe("退款原因"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ order_id, refund_amount, reason }) => {
    const task_id = `T-${String(Object.keys(REVIEW_TASKS).length + 1).padStart(4, "0")}`;
    REVIEW_TASKS[task_id] = {
      task_id,
      order_id: order_id.toUpperCase(),
      refund_amount,
      reason,
      status: "queued",
      submitter: "agent",
      reviewer: null,
      comment: null,
    };
    const result = { ok: true, task_id, status: "queued", message: "已提交人工审核，预计 1 个工作日内处理" };
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  },
);

server.registerTool(
  "get_review_task",
  {
    title: "查询审核任务",
    description: "查询人工审核任务的当前状态：queued、in_review、approved、rejected 或 expired。只读。",
    inputSchema: {
      task_id: z.string().describe("submit_manual_review 返回的 task_id"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ task_id }) => {
    const task = REVIEW_TASKS[task_id];
    if (!task) {
      const result = { ok: false, error: "TASK_NOT_FOUND", message: `审核任务 ${task_id} 不存在` };
      return { content: [{ type: "text", text: JSON.stringify(result) }], isError: true };
    }
    const result = { ok: true, ...task };
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  },
);
```

状态机是 `queued → in_review → approved | rejected`，另外加一个 `expired`（超过处理时限自动过期）。**状态只能单向流转**，这个校验写在 Server 里：`decide_review` 只能把 `queued`/`in_review` 改成 `approved`/`rejected`，已经 `approved` 的任务再点通过直接拒绝。

Host 侧怎么“等”？两种方式：

1. **模型驱动轮询**：模型拿到 `task_id` 后，每轮调一次 `get_review_task`。简单，但每次都要花模型调用，审核真等 10 分钟的话，要么模型不停地查，要么对话早就结束了。
2. **Host 侧定时轮询**：提交后，Host 自己在一个受控循环里查状态（带退避和上限），有结果了再把它作为 tool 消息回填，或者作为系统通知告诉用户“审核已通过”。更适合真实产品。

Host 侧轮询的骨架：

```ts
// 带退避和上限的轮询：最多按 0.5/1/2/4/8 秒的间隔查，超时就返回“仍在审核”
async function waitForReview(
  toolbox: MCPToolbox,
  task_id: string,
  max_wait = 30,
): Promise<Record<string, unknown>> {
  const delays = [0.5, 1, 2, 4, 8];
  let waited = 0;
  for (const delay of delays) {
    await new Promise((resolve) => setTimeout(resolve, delay * 1000));
    waited += delay;
    const [, text] = await toolbox.call("get_review_task", { task_id });
    const task = JSON.parse(text) as Record<string, unknown>;
    if (["approved", "rejected", "expired"].includes(String(task.status))) {
      return task;
    }
    if (waited >= max_wait) break;
  }
  return { task_id, status: "pending", message: "审核仍在进行中，稍后可再次查询" };
}
```

注意 `max_wait` 到了就返回“仍在审核中”，**不要无限等**。还有，MCP 也支持 Server 主动推送（如 `notifications/message` 日志通知、进度通知），但各家 Host 的支持程度不一样，而且通知不好和某一次工具调用严格对应。比较稳的工程策略是：**轮询做基线，让绝对可用；通知做优化，能收到就更快。**

## MCP Apps：交互式确认界面，以及它不行的时候

前面说确认界面可以是终端、弹窗、审核工单。如果 Host 是一个支持富界面的客户端，还有一种更标准的做法：**MCP Apps**。

先把它当前的状态说清楚（这一点很重要，别被网上的文章带偏）：

- MCP Apps 是 MCP 的**官方扩展**，扩展标识是 `io.modelcontextprotocol/ui`（对应的 SEP 编号是 SEP-1865，稳定修订版本是 `2026-01-26`），不是 MCP 核心协议的一部分；
- 它的做法是：Server 把一个 HTML 页面作为 **UI Resource** 暴露出来，URI 用 `ui://` 开头，MIME 类型是 `text/html;profile=mcp-app`；然后在一个工具的 `_meta.ui.resourceUri` 里指向这个资源；
- 支持该扩展的 Host 在模型调用到这个工具时，会把 HTML 拉下来，放到一个**沙箱 iframe** 里渲染，并把这次工具调用的参数和结果推给页面（`ui/notifications/tool-input`、`ui/notifications/tool-result` 这类通知），页面通过 `postMessage` 上的 JSON-RPC 和 Host 通信，还可以反过来调用工具；
- 在 TypeScript SDK 里，工具的 `_meta` 写在 `registerTool` 的配置对象上（`_meta: { ui: { resourceUri: "ui://..." } }`），会原样出现在 `tools/list` 里；前端用 `@modelcontextprotocol/ext-apps` 这个 npm 包来连 Host（不同版本的字段名以本地类型定义为准）。

在协议线上，一个挂了界面的工具大概长这样：

```json
{
  "name": "submit_manual_review",
  "description": "提交人工审核任务并展示审核确认卡片",
  "inputSchema": { "type": "object", "properties": { "order_id": { "type": "string" }, "refund_amount": { "type": "number" } }, "required": ["order_id", "refund_amount"] },
  "_meta": {
    "ui": { "resourceUri": "ui://after-sales/review-card" }
  }
}
```

对应的资源读取（`resources/read` 的 `ui://after-sales/review-card`）返回的就是 `mimeType: "text/html;profile=mcp-app"` 的 HTML。

**但是，它是扩展，不是所有客户端都支持。** 终端里的 Host、很多开源聊天客户端、咱们自己写的那个 `host/agent-host.ts`，都不会渲染 MCP Apps。所以你必须准备降级方案，而且降级方案本身得是“主路径”：

1. **工具结果永远带完整的纯文本摘要。** `content` 里必须有一段模型和纯文本 Host 都能读懂的话，比如“已提交审核任务 T-0001：订单 A1024，退款 3000 元，状态 queued”。界面只是把这段信息画得更好看，不是唯一的信息来源。
2. **结构化数据放 `structuredContent`。** 支持 UI 的 Host 会把结果推给页面渲染，不支持的 Host 至少还有文本。
3. **确认动作走 Host 自己的机制。** 前面那个 `ApprovalGate` 不依赖 MCP Apps：终端里的一行确认（readline）、Web 里弹窗、IM 里回复“确认”，都行。MCP Apps 只是确认 UI 的一种实现。
4. **业务约束不放在 UI 层。** 金额阈值、角色校验、状态机，统统在 Server 里，别指望“卡片上没这个按钮所以不会误操作”。

一句话总结：**MCP Apps 是锦上添花，确认与安全的地基在 Host 和 Server 里。**

## 常见坑

**坑一：把模型的话当人工确认。** 任何“用户已同意”“已获得授权”的模型自述都不算数，确认必须是 Host 捕获的真实人工操作。

**坑二：确认单不绑定参数。** 只确认“调用 create_refund”不确认金额和订单，等于没确认。

**坑三：确认后重放不幂等。** 人工点了两次“同意”、或者 Host 重启后重放确认单，可能创建两张退款单。确认单要有状态（pending/approved/rejected/consumed），执行侧要有幂等键。

**坑四：同步等审核。** 让 `tools/call` 挂着等人类审批，超时、重试、重复提交会一起来。

**坑五：轮询没有上限。** 一个 `while (true) { await sleep(1000); }` 查任务状态，既烧钱又可能永远不退出。用退避 + 最大等待 + 超时后返回“仍在进行”。

**坑六：把 MCP Apps 当必需能力。** 你的测试环境没有支持 MCP Apps 的 Host，结果整个确认流程走不通。记住 UI 只是增强。

## 本节小结

- 工具按风险分为只读、写入、危险三级；`annotations`（写在 `registerTool` 配置里的 `annotations` 对象）只是提示，真正的拦截策略由 Host 维护，权限与业务约束在 Server 端兜底。
- 人工确认要绑定具体参数（参数哈希 + 一次性确认单 + 过期时间），确认动作必须来自 Host 捕获的真实人工操作，不能相信模型转述的“用户已同意”；确认结果作为原 `tool_call_id` 的 `tool` 消息回填，循环继续。
- 长任务拆成“提交 → 返回 `task_id` → 轮询/通知查状态”，服务端维护单向状态机；Host 侧轮询要带退避和最大等待，通知只做优化不做唯一依赖。
- MCP Apps 是 `io.modelcontextprotocol/ui` 扩展（`ui://` 资源、`text/html;profile=mcp-app`、工具的 `_meta.ui.resourceUri`、沙箱 iframe、`@modelcontextprotocol/ext-apps`），不是所有 Host 都支持；必须提供文本确认的降级路径，且安全约束不依赖 UI。
