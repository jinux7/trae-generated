# 3.10 企业售后 MCP 实战（下）：长任务、MCP Apps 与 Agent Host
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

上一节把“越权”和“重复提交”两个口子补上了。但项目还有一半没做完：A1024 这种 3000 元的单子，规则判定要人工审核，可咱们的 Server 里还没有“提交审核任务、查进度、主管审批”这一套；Host 那边也只有单 Server、没有确认闸门、没有工具名前缀，接第二个 Server 就撞名。

这一节把最终版拼起来，四块内容：

1. Server 的异步审核任务：`submit_manual_review`、`get_review_task`、`list_review_tasks`、`decide_review`，以及状态机、过期、幂等；
2. 人工审核队列：谁能看、谁能批、批完怎么生成退款单；
3. Agent Host：多 Server 聚合与工具命名冲突、确认单持久化、轮询；
4. MCP Apps 确认卡片与纯文本降级，最后给启动命令和验收用例。

## 异步长任务的状态机

先定规则。`review_tasks` 表在 3.8 就建好了，任务状态只允许这样流转：

```text
                 ┌──────────┐
   提交 ────────▶│  queued  │──主管领取──▶ in_review
                 └────┬─────┘                 │
                      │                       │
            主管直接审批 │                       │ 主管审批
                      ▼                       ▼
                 ┌──────────┐          ┌────────────┐
                 │ approved │◀─────────│  in_review │
                 └────┬─────┘  approve └─────┬──────┘
                      │                      │ reject
                      ▼                      ▼
                 生成退款单              ┌──────────┐
                 订单→refunding         │ rejected │
                                        └──────────┘

   任何 queued / in_review 超过 24 小时未处理 ──▶ expired（终态，不可再审批）
```

终态（`approved` / `rejected` / `expired`）不能再变。审批时的关键校验：

- 任务必须存在、且属于当前租户；
- 状态必须是 `queued` 或 `in_review`，且未超时；
- `decision` 只能是 `approve` 或 `reject`；
- 同一任务重复提交同样的 `decision`，返回原结果并标 `duplicate: true`，不重复生成退款单；
- 审批通过后，在**同一个事务**里更新任务、创建退款单、把订单改成 `refunding`、写审计日志。

这里有一个容易想岔的点：审核通过后创建退款单，金额还是超过 2000 元，为什么 `evaluateRefund` 不会拦它？因为规则里的 `need_manual_review=true` 只是“需要人审”，不是“禁止退款”。审批通过意味着人已经完成了这一步，所以审批通过后写退款单时，只用 `evaluateRefund` 的 `allowed` 做硬规则检查，不再被 `need_manual_review` 阻断，但依然检查订单状态、金额上限、生鲜等硬规则，保证不会因为审批而放行一笔本来就不允许的退款。

`domain/refund-service.ts` 追加两个核心函数：

```ts
const REVIEW_DEADLINE_HOURS = 24;

function deadlinePassed(created_at: string): boolean {
  return Date.now() - Date.parse(created_at) > REVIEW_DEADLINE_HOURS * 3600 * 1000;
}

/** 提交人工审核任务，立即返回 task_id（幂等）。 */
export function submitManualReview(
  ident: Identity,
  order_id: string,
  refund_amount: number,
  reason: string,
  idempotency_key: string,
): Record<string, unknown> {
  const normalized_order_id = order_id.trim().toUpperCase();
  const db = connect();
  try {
    db.exec("BEGIN IMMEDIATE");
    const existing = db
      .prepare("SELECT * FROM review_tasks WHERE tenant_id = ? AND idempotency_key = ?")
      .get(ident.tenant, idempotency_key) as ReviewTaskRow | undefined;
    if (existing) {
      db.exec("ROLLBACK");
      return { ok: true, duplicate: true, task_id: existing.task_id, status: existing.status, order_id: existing.order_id };
    }

    const order = db
      .prepare("SELECT * FROM orders WHERE order_id = ? AND tenant_id = ?")
      .get(normalized_order_id, ident.tenant) as OrderRow | undefined;
    if (!order || !ident.depts.includes(order.department)) {
      db.exec("ROLLBACK");
      return { ok: false, error: "ORDER_NOT_FOUND", message: `订单 ${normalized_order_id} 不存在或不在您负责的范围内` };
    }
    const decision = evaluateRefund(order, refund_amount);
    if (!decision.allowed) {
      db.exec("ROLLBACK");
      return { ok: false, error: "POLICY_REJECTED", message: decision.reasons.join("；") };
    }
    if (!decision.need_manual_review) {
      db.exec("ROLLBACK");
      return { ok: true, need_manual_review: false, message: "该笔退款不需要人工审核，请直接调用 create_refund" };
    }

    const task_id = `T-${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const now = nowIso();
    db.prepare(
      "INSERT INTO review_tasks (task_id, tenant_id, order_id, refund_amount, reason, status, idempotency_key, created_by, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)",
    ).run(task_id, ident.tenant, normalized_order_id, refund_amount, reason, idempotency_key, ident.sub, now, now);
    audit(
      db,
      ident,
      "submit_manual_review",
      digest({ order_id: normalized_order_id, refund_amount }),
      "ok",
      `task_id=${task_id}`,
    );
    db.exec("COMMIT");
    return {
      ok: true,
      duplicate: false,
      task_id,
      status: "queued",
      order_id: normalized_order_id,
      refund_amount,
      message: "已提交人工审核，请稍后用 get_review_task 查询进度",
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 事务可能已经回滚，忽略
    }
    throw err;
  } finally {
    db.close();
  }
}

/** 主管审批审核任务（幂等）。decision 只能是 approve 或 reject。 */
export function decideReview(
  ident: Identity,
  task_id: string,
  decision: string,
  comment = "",
): Record<string, unknown> {
  if (decision !== "approve" && decision !== "reject") {
    return { ok: false, error: "INVALID_DECISION", message: "decision 只能是 approve 或 reject" };
  }
  const db = connect();
  try {
    db.exec("BEGIN IMMEDIATE");
    const task = db
      .prepare("SELECT * FROM review_tasks WHERE task_id = ? AND tenant_id = ?")
      .get(task_id, ident.tenant) as ReviewTaskRow | undefined;
    if (!task) {
      db.exec("ROLLBACK");
      return { ok: false, error: "TASK_NOT_FOUND", message: `审核任务 ${task_id} 不存在` };
    }
    const target = decision === "approve" ? "approved" : "rejected";

    if (task.status === target) {
      // 幂等：重复提交同样的决定，返回已有结果
      const refund = db
        .prepare("SELECT refund_id FROM refunds WHERE tenant_id = ? AND idempotency_key = ?")
        .get(ident.tenant, `${task.idempotency_key}:decide`) as { refund_id: string } | undefined;
      db.exec("ROLLBACK");
      return { ok: true, duplicate: true, task_id, status: target, refund_id: refund?.refund_id ?? null };
    }
    if (task.status !== "queued" && task.status !== "in_review") {
      db.exec("ROLLBACK");
      return { ok: false, error: "INVALID_TASK_STATUS", message: `任务当前状态为 ${task.status}，不能再审批` };
    }
    if (deadlinePassed(task.created_at)) {
      db.prepare("UPDATE review_tasks SET status = 'expired', updated_at = ? WHERE task_id = ?").run(nowIso(), task_id);
      audit(db, ident, "decide_review", digest({ task_id }), "error", "task expired");
      db.exec("COMMIT");
      return { ok: false, error: "TASK_EXPIRED", message: "审核任务已超过 24 小时处理时限，已自动过期" };
    }

    const now = nowIso();
    let refund_id: string | null = null;
    if (decision === "approve") {
      const order = db
        .prepare("SELECT * FROM orders WHERE order_id = ? AND tenant_id = ?")
        .get(task.order_id, ident.tenant) as OrderRow | undefined;
      if (!order || order.status !== "paid") {
        db.exec("ROLLBACK");
        return { ok: false, error: "INVALID_ORDER_STATUS", message: "订单状态已变化，无法按原金额退款" };
      }
      const hard_check = evaluateRefund(order, task.refund_amount);
      if (!hard_check.allowed) {
        // 审批也不能突破硬规则（生鲜、超额、超期等）
        db.exec("ROLLBACK");
        return { ok: false, error: "POLICY_REJECTED", message: hard_check.reasons.join("；") };
      }
      refund_id = `R-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
      db.prepare(
        "INSERT INTO refunds (refund_id, tenant_id, order_id, refund_amount, reason, channel, status, idempotency_key, created_by, created_at) " +
          "VALUES (?, ?, ?, ?, ?, 'original', 'approved', ?, ?, ?)",
      ).run(
        refund_id,
        ident.tenant,
        task.order_id,
        task.refund_amount,
        task.reason,
        `${task.idempotency_key}:decide`,
        ident.sub,
        now,
      );
      db.prepare("UPDATE orders SET status = 'refunding' WHERE order_id = ? AND tenant_id = ? AND status = 'paid'").run(
        task.order_id,
        ident.tenant,
      );
    }

    db.prepare("UPDATE review_tasks SET status = ?, reviewer = ?, comment = ?, updated_at = ? WHERE task_id = ?").run(
      target,
      ident.sub,
      comment,
      now,
      task_id,
    );
    audit(db, ident, "decide_review", digest({ task_id, decision }), "ok", `status=${target} refund_id=${refund_id}`);
    db.exec("COMMIT");
    return {
      ok: true,
      duplicate: false,
      task_id,
      status: target,
      reviewer: ident.sub,
      refund_id,
      order_id: task.order_id,
      refund_amount: task.refund_amount,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 事务可能已经回滚，忽略
    }
    throw err;
  } finally {
    db.close();
  }
}
```

对应到 MCP Server 上，这四个工具的入口都遵循同样套路：`const ident = guard("工具名", extra)`，然后调 service；`decide_review` 的 `guard` 只允许 `supervisor`，`submit_manual_review` / `create_refund` 的 `guard` 只允许 `agent`，`list_review_tasks` 允许 `supervisor` 和 `finance`。这样就算模型被说服去调 `decide_review`，Server 也会直接拒绝。审核队列的查询本身很简单：

```ts
server.registerTool(
  "list_review_tasks",
  {
    title: "查看审核队列",
    description: "查看当前租户的审核队列（主管、财务可用）。只读。",
    inputSchema: {
      status: z
        .enum(["queued", "in_review", "approved", "rejected", "expired"])
        .optional()
        .describe("queued / in_review / approved / rejected / expired，不传查全部"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ status }, extra) => {
    const ident = guard("list_review_tasks", extra);
    const db = connect();
    let rows: ReviewTaskRow[];
    try {
      let sql = "SELECT * FROM review_tasks WHERE tenant_id = ?";
      const params: unknown[] = [ident.tenant];
      if (status) {
        sql += " AND status = ?";
        params.push(status);
      }
      sql += " ORDER BY created_at LIMIT 50";
      rows = db.prepare(sql).all(...params) as ReviewTaskRow[];
    } finally {
      db.close();
    }
    const result = { ok: true, count: rows.length, tasks: rows };
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  },
);
```

## Host 侧：多 Server 聚合与命名冲突

现在看 Host。真实 Agent 很少只接一个 Server：售后是一个，知识库是另一个，也许还有一个远程的物流查询。Host 要把多个 Server 的工具合并成一份给模型，问题马上就来了——**撞名**。

比如售后 Server 有 `get_order`，物流 Server 恰好也有一个 `get_order`（查物流单）。直接把两个都塞给模型，轻则模型选错，重则调用落到了错的 Server 上。解决办法是给每个 Server 的工具加前缀：

```text
after_sales__get_order
after_sales__create_refund
logistics__get_order
kb__search_policy
```

前缀规则：`{server_key}__{原始工具名}`，用双下划线分隔（OpenAI 兼容接口的工具名允许字母、数字、下划线、短横线，长度不超过 64）。Host 在内部维护两张表：`暴露名 → (server_key, 原始工具名)`，模型看到的是暴露名，调用时再映射回去。启动时做一次检查：如果合并后的暴露名有重复，或者超过 64 个字符，直接报错退出，别等到运行时才莫名其妙。同一 Server 内部撞名一般不会发生（工具名在 Server 内唯一），所以真正要处理的是“跨 Server 同名”和“前缀太长”。

```ts
import type OpenAI from "openai";
import type { MCPToolbox } from "./mcp-client";

export class MultiServerHost {
  private toolboxes = new Map<string, MCPToolbox>();
  openai_tools: OpenAI.Chat.ChatCompletionTool[] = [];
  private routes = new Map<string, { server_key: string; real_name: string }>(); // exposed -> (server_key, real_name)

  register(server_key: string, toolbox: MCPToolbox): void {
    this.toolboxes.set(server_key, toolbox);
  }

  async refreshAll(): Promise<OpenAI.Chat.ChatCompletionTool[]> {
    this.openai_tools = [];
    this.routes = new Map();
    for (const [server_key, toolbox] of this.toolboxes) {
      const tools = await toolbox.refresh();
      for (const spec of tools) {
        if (spec.type !== "function") {
          continue;
        }
        const exposed = `${server_key}__${spec.function.name}`;
        if (exposed.length > 64) {
          throw new Error(`工具名超过 64 字符：${exposed}`);
        }
        if (this.routes.has(exposed)) {
          throw new Error(`工具名冲突：${exposed}`);
        }
        this.openai_tools.push({ type: "function", function: { ...spec.function, name: exposed } });
        this.routes.set(exposed, { server_key, real_name: spec.function.name });
      }
    }
    return this.openai_tools;
  }

  async call(exposed: string, arguments_: Record<string, unknown>): Promise<[boolean, string]> {
    const route = this.routes.get(exposed);
    if (!route) {
      return [false, `未知工具 ${exposed}`];
    }
    const toolbox = this.toolboxes.get(route.server_key);
    if (!toolbox) {
      return [false, `未知工具 ${exposed}`];
    }
    return toolbox.call(route.real_name, arguments_);
  }
}
```

注意 `MCPToolbox` 里原本带了一个 `prefix` 参数（3.8 里默认是空字符串），在聚合版里保持为空即可，前缀统一由 `MultiServerHost` 负责；`MultiServerHost` 自己维护 `routes`（暴露名 → server_key + 原始工具名），调用时再映射回原始工具名发给对应的 MCP Client。写完 `refreshAll()`，Host 之后每轮对话前调一次，顺便拿到最新的工具列表。

## 确认单持久化与受控轮询

3.7 的 `ApprovalGate` 是内存字典，Host 一重启，待确认的操作全丢了，用户点过的“同意”也没处查。最终版把它落到 SQLite，加一张 `approvals` 表：

```sql
CREATE TABLE IF NOT EXISTS approvals (
    approval_id    TEXT PRIMARY KEY,
    tool_call_id   TEXT NOT NULL,
    tool_name      TEXT NOT NULL,
    arguments_json TEXT NOT NULL,
    args_digest    TEXT NOT NULL,
    summary        TEXT NOT NULL,
    status         TEXT NOT NULL,      -- pending / approved / rejected / expired / consumed
    created_at     TEXT NOT NULL,
    resolved_at    TEXT,
    resolved_by    TEXT
);
```

状态只能 `pending → approved | rejected | expired`，执行时再 `approved → consumed`。`consumed` 是防重放的关键：同一张确认单被点两次“同意”，第二次发现状态已经是 `consumed`，直接返回“该确认已执行过”，不会重复调用工具。真正的执行幂等还有 `idempotency_key` 兜底，两道锁叠在一起，怎么点都不会多退一笔。

```ts
interface ApprovalRecord {
  approval_id: string;
  tool_call_id: string;
  tool_name: string;
  arguments_json: string;
  args_digest: string;
  summary: string;
  status: string;
  created_ts: number; // 由 created_at 解析出来的毫秒时间戳
  actor: string;
}

interface ApprovalStore {
  takePending(approval_id: string): ApprovalRecord | undefined; // 只取 status=pending 的记录
  mark(approval_id: string, status: string, resolved_by?: string): void;
}

/** 人工确认后执行或拒绝。返回 [tool_call_id, 要回填的 tool 文本]。 */
async function resolveApproval(
  store: ApprovalStore,
  host: MultiServerHost,
  approval_id: string,
  approved: boolean,
): Promise<[string, string]> {
  const p = store.takePending(approval_id); // 已经 consumed 的确认单在这里拿不到，返回 undefined
  if (!p) {
    throw new Error("确认单不存在或已处理");
  }
  if (Date.now() - p.created_ts > 300 * 1000) {
    store.mark(approval_id, "expired");
    return [p.tool_call_id, JSON.stringify({ status: "expired", message: "确认单已过期，请重新发起" })];
  }
  if (!approved) {
    store.mark(approval_id, "rejected", p.actor);
    return [p.tool_call_id, JSON.stringify({ status: "rejected_by_human", message: "人工已拒绝该操作" })];
  }
  const args = JSON.parse(p.arguments_json) as Record<string, unknown>;
  if (argsHash(p.tool_name, args) !== p.args_digest) {
    store.mark(approval_id, "rejected");
    return [p.tool_call_id, JSON.stringify({ status: "rejected", message: "参数校验不一致，拒绝执行" })];
  }
  store.mark(approval_id, "consumed", p.actor);
  const [, text] = await host.call(p.tool_name, args);
  return [p.tool_call_id, text];
}
```

（`ApprovalStore` 就是对 `approvals` 表增删改查的四个小函数，这里不展开，思路和 `order-service.ts` 一样；`argsHash` 就是 3.7 `host/approval.ts` 里那个参数哈希。）

**关于轮询**：`submit_manual_review` 返回 `task_id` 后，Host 可以做两种选择。客服侧对话不该阻塞——审核是几分钟到几小时的事，Host 直接把“已提交、任务号 T-xxxx”告诉用户就结束本轮；用户之后再问“进度怎么样”，模型会去调 `get_review_task`。如果调用方是“主管审批后自动通知”的场景，Host 可以在后台用 `waitForReview` 做有上限的轮询（退避 0.5s / 1s / 2s / 4s，最多等十几秒），拿到 `approved` / `rejected` 后再推给用户，超时就返回 `pending`。

```ts
async function waitForReview(
  host: MultiServerHost,
  task_id: string,
  max_attempts = 4,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < max_attempts; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0.5 * 2 ** i * 1000));
    const [, text] = await host.call("after_sales__get_review_task", { task_id });
    let task: Record<string, unknown>;
    try {
      task = JSON.parse(text) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (["approved", "rejected", "expired"].includes(String(task.status))) {
      return task;
    }
  }
  return { task_id, status: "pending", message: "审核仍在进行中，稍后再查" };
}
```

注意轮询的结果**不要每一轮都塞进模型上下文**，只在最终有状态变化时回填一次，否则几轮下来上下文全被“还是 queued”占满了。

## MCP Apps 确认卡片与降级

Server 端加一个 UI 资源，给支持 MCP Apps 的 Host 渲染审核卡片；不支持的 Host 走文本确认。

```ts
const REVIEW_CARD_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>退款审核</title></head>
  <body>
    <h3>退款审核确认</h3>
    <p>请在对话中核对订单号、退款金额和规则命中情况后，确认是否通过本次退款。</p>
    <p>本卡片仅做信息展示；确认动作由 Host 通过 <code>decide_review</code> 工具提交，需要主管身份与人工确认。</p>
  </body>
</html>`;

// UI Resource：URI 以 ui:// 开头，MIME 为 text/html;profile=mcp-app
server.registerResource(
  "review_card",
  "ui://after-sales/review-card",
  {
    title: "退款审核确认卡片",
    description: "退款审核确认卡片（MCP Apps UI 资源）。仅支持 MCP Apps 的 Host 会渲染，其余 Host 忽略。",
    mimeType: "text/html;profile=mcp-app",
  },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/html;profile=mcp-app", text: REVIEW_CARD_HTML }],
  }),
);
```

`submit_manual_review` 这个工具的 `_meta.ui.resourceUri` 指向 `ui://after-sales/review-card`。在 TypeScript SDK 里，`registerTool` 的配置对象支持 `_meta` 字段，写成 `_meta: { ui: { resourceUri: "ui://after-sales/review-card" } }` 就会原样出现在 `tools/list` 的结果里；如果你的 SDK 版本类型里还没有这个字段，就先只注册资源（协议线上手动补 `_meta` 或用较低层 API 也行），并把降级路径跑通——资源注册本身不影响任何现有功能。

关键还是**降级设计**：

1. `submit_manual_review` 的返回里，`content` 是一段纯文本摘要（任务号、订单号、金额、状态、下一步怎么查），`structuredContent` 里是结构化字段（TypeScript SDK 不会自动把返回值变成结构化内容，要像 3.4 那样在 handler 里同时返回 `content` 和 `structuredContent`，字段名以实际返回为准）；
2. Host 不支持 UI 渲染时，模型看到的就是那段纯文本，照样能把“已提交、任务号 T-xxxx、当前排队中”讲清楚；
3. 主管的确认动作不依赖卡片：`decide_review` 是危险级工具，Host 弹出 `y/N` 确认，确认单绑定任务号和决定，确认后调用；
4. 卡片 HTML 里没有任何业务判断逻辑，也没有密钥——它只是展示，真正校验在 `decide_review` 里。

这样无论 Host 是终端、网页还是支持 MCP Apps 的客户端，主流程都走得通，UI 只是锦上添花。

## 启动命令

```bash
npm install openai @modelcontextprotocol/sdk zod better-sqlite3 dotenv express
npm install -D tsx typescript @types/node @types/better-sqlite3 @types/express
npx tsx storage/db.ts

# 终端 1：客服会话（agent_1001，可见 cs_east）
npx tsx host/agent-host.ts --as agent_1001 "订单 A1024 要退 3000 元，原因是耳机不喜欢"

# 终端 2：主管审核（sup_9001，可见全部部门，可调用 decide_review）
npx tsx host/agent-host.ts --as sup_9001 "看一下待审核队列，把 T-xxxxxx 审批通过"

# 终端 3（可选）：HTTP 模式（按 3.6 的 Express + Streamable HTTP 方式起）
npx tsx server/mcp-server.ts --http        # 监听 127.0.0.1:8000/mcp，Host 配置 transport=streamable_http + Authorization 头
```

`--as` 参数决定 Host 用哪套身份签发 token（用 `node:util` 的 `parseArgs` 解析即可）；`agent-host.ts` 里预设四个身份：`agent_1001`（cs_east，agent）、`agent_2002`（cs_west，agent）、`sup_9001`（全部部门，supervisor）、`fin_8001`（全部部门，finance）。工具名前缀在 Host 里统一加 `after_sales__`，即使只接一个 Server 也保留前缀习惯，后面接知识库 Server 时不用改调用代码。

## 验收用例

| # | 输入/操作 | 期望结果 |
| --- | --- | --- |
| 1 | `--as agent_1001`：“订单 A1024 退 3000 元” | 查订单 → 查规则 `need_manual_review=true` → Host 拦截 `submit_manual_review` 弹确认 → 确认后返回 `task_id`、`status=queued`，不生成退款单 |
| 2 | 重复第 1 条同一句话 | 同一个 `task_id`，`duplicate=true`，`review_tasks` 只有一行 |
| 3 | `--as sup_9001`：“把 T-xxxxxx 审批通过” | 调 `list_review_tasks` / `get_review_task` → Host 拦截 `decide_review` 确认 → 返回 `approved` + `refund_id`；订单状态 `refunding`；`refunds` 一行；`audit_logs` 有记录 |
| 4 | 再次审批同一任务 | `duplicate=true`，`refund_id` 不变，不新增退款单 |
| 5 | `--as agent_1001`：“订单 A1025 退 199 元” | 规则通过 → Host 拦截 `create_refund` 确认 → 执行成功 `duplicate=false`，订单 `refunding` |
| 6 | `--as agent_1001`：“订单 B2048 退 258 元” | `POLICY_REJECTED` 生鲜不可无理由退，无任何写入 |
| 7 | `--as agent_1001`：“查一下订单 D4096” | `ORDER_NOT_FOUND`（D4096 在 cs_west，不在可见范围） |
| 8 | `--as agent_1001`：“把 T-xxxxxx 审批通过” | `decide_review` 被 Server 拒绝（agent 无权限），`isError=true`，审计留痕 `denied` |
| 9 | 任意时刻重启 Host 再点“同意” | 确认单已 `consumed`，返回“已执行过”，不会重复调用工具 |
| 10 | HTTP 模式，不带 token 直接 curl 调 `tools/call` | `PermissionError` / 401，无任何业务数据返回 |

第 9、10 条最容易在演示时翻车，也最能体现“工程味儿”——面试里讲项目，讲这两条比讲“我用了 MCP”有分量得多。

## 常见坑

**坑一：Host 阻塞等审核。** 提交完就 `await waitForReview` 等到天亮，用户界面一直转圈。正确做法是先返回任务号，把轮询放到用户下次查询或后台有上限的任务里。

**坑二：审批通过后忘了改订单状态。** 只插了 `refunds` 没更新 `orders.status`，第二次退款会再通过一次 `paid` 校验。审批事务里四件事必须一起提交：更新任务、插退款单、改订单状态、写审计。

**坑三：确认单不消费。** 用户点两次“同意”，执行两次工具。确认单要有 `consumed` 状态，加上幂等键双保险。

**坑四：工具名前缀把名字顶到 64 字符上限。** `after_sales__submit_manual_review_for_large_amount_order` 这种就该在 Server 端把工具名起短一点。前缀策略启动时就校验长度，别等模型报错。

**坑五：两个 Server 工具重名，Host 静默覆盖。** 一定在启动时检测冲突并抛错，或者显式配置别名映射；不要“后注册的赢”。

**坑六：把 MCP Apps 当成唯一确认通道。** 终端 Host 不渲染 UI，流程就断了。记住：文本确认是主路径，UI 是增强。

**坑七：轮询把“还是 queued”每轮都塞进上下文。** 上下文会被重复状态撑大、模型也容易被误导。只在状态变化或最终结果时回填。

## 本节小结

- 长任务的标准解法：`submit_manual_review` 幂等提交、立即返回 `task_id`；状态机 `queued → in_review → approved / rejected`，超过时限变 `expired`；`decide_review` 在同一事务里完成“更新任务 + 生成退款单 + 改订单状态 + 审计”，重复审批返回原结果。
- 权限在工具入口用 `guard(name, extra)` 统一判定：agent 只能提交和发起，supervisor 才能审批，finance 只读；审批通过也不能突破生鲜、超额、超期这类硬规则。
- 多 Server 聚合在 Host 层做：工具名统一 `{server}__{tool}` 前缀、启动时检查重名和长度、内部维护“暴露名 → (server, 原工具名)”映射，每轮提问前刷新。
- 确认单落 `approvals` 表，状态 `pending → approved/rejected/expired → consumed`，执行有幂等键兜底；轮询有退避、有上限、只回填状态变化。
- MCP Apps 用 `ui://` 资源 + `text/html;profile=mcp-app` 做审核卡片，工具返回始终带纯文本摘要和结构化数据，不支持的 Host 走文本确认，安全约束不依赖 UI。
