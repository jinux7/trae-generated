# 3.8 企业售后 MCP 实战（上）：项目演示与结构拆解
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

前面七节，零件都备齐了：手写循环、MCP 协议、用 `McpServer` 写的 Server、TypeScript 版的 Host、两种传输、人工确认和长任务。但零件堆在地上不是产品——这一节开始，咱们把它们组装成一个能拿出去讲、也能写进简历的项目：**企业售后 MCP 服务**。

三节的分工是这样的：

- **3.8（本节）**：先看完整演示长什么样，再拆目录结构和模块边界，最后把可运行的最小骨架搭起来；
- **3.9（中）**：加权限隔离和幂等写入，把“越权查询”和“重复提交”两个反例修掉；
- **3.10（下）**：加异步审核任务、人工审核队列、MCP Apps 确认卡片与降级、多 Server 聚合的 Agent Host，给最终版启动命令和验收用例。

咱们先看效果，再看结构。

## 端到端演示：一句话退款，背后发生了什么

假设客服小陈用终端里的 Agent Host 处理客户工单，他输入：

> 客户反馈订单 A1024 的耳机不喜欢，要退 3000 元，麻烦处理一下。

理想情况下，他看到的是一段这样的对话（节选，最终版的真实输出形态）：

```text
[host] 已连接 2 个 MCP Server：after-sales(stdio, 6 tools) / kb(streamable-http, 2 tools)
[host] 合并后暴露给模型的工具：after_sales__get_order ... after_sales__decide_review

用户 > 客户反馈订单 A1024 的耳机不喜欢，要退 3000 元，麻烦处理一下。

Agent > 我先查一下这个订单。
  · 调用 after_sales__get_order({"order_id": "A1024"}) → paid / 3000 元 / 普通商品 / 签收 3 天
  · 调用 after_sales__check_refund_policy({"order_id": "A1024", "refund_amount": 3000})
      → allowed=true, need_manual_review=true（超过 2000 元阈值）
  · 调用 after_sales__submit_manual_review({"order_id": "A1024", "refund_amount": 3000, "reason": "不喜欢/不想要"})
      → task_id=T-0001, status=queued
Agent > 订单 A1024 符合退款条件，但 3000 元超过 2000 元人工审核阈值，不能直接退。
        已提交人工审核，任务号 T-0001，当前状态排队中。审核通过后系统会自动创建退款单。

（几分钟后，主管在审核队列里看到 T-0001，点开确认卡片，核对订单、金额、规则命中情况后点“通过”。
  Host 弹出人工确认：「以 supervisor 身份执行 decide_review(T-0001, approve)」，确认后调用工具。）

用户 > 查一下审核任务 T-0001 的进度。
  · 调用 after_sales__get_review_task({"task_id": "T-0001"}) → approved, reviewer=sup_9001
Agent > T-0001 已审核通过，退款单 R-8F3A21C4 已创建，金额 3000 元，原路退回，预计 1-3 个工作日到账。
```

再补几个演示用例，最终版验收时会逐个跑：

| 用户说 | 期望行为 |
| --- | --- |
| “订单 A1025 退 199 元，尺码不合适” | 规则通过 → 写操作经人工确认 → 直接创建退款单，`refund_id` 返回 |
| “订单 B2048 退 258 元” | 生鲜不支持无理由退款 → 被规则拒绝，不产生任何写入 |
| “订单 C3072 退 899 元” | 状态为已退款 → 状态机拒绝 |
| “订单 A1024 退 3000 元” | 超阈值 → 提交人工审核任务，返回 `task_id`，不直接退款 |
| 同一句话连发两次 | 返回同一个 `task_id` / `refund_id`，数据库只有一条记录 |
| 客服 agent_1001 查客户在 cs_west 部门的订单 D4096 | 返回“订单不存在”，不泄露跨部门数据 |
| 让 agent 调用 `decide_review` | 被否：无权限 |

看到这些用例，你就知道这个项目练的是什么了：**协议只是皮，工程约束才是骨头。**

## 目录结构：五块拼图，各管一摊

```text
after-sales-mcp/
├── package.json                    # "type": "module"，整个项目按 ESM 写
├── tsconfig.json
├── .env.example
├── data/
│   └── after_sales.db              # SQLite 数据文件（首次运行自动建库）
├── storage/
│   └── db.ts                       # 连接、建表、种子数据、nowIso()
├── domain/
│   ├── policy.ts                   # 退款规则评估（纯函数，无 IO）
│   ├── auth.ts                     # 身份 token 签发/校验、角色权限矩阵、身份上下文
│   ├── order-service.ts            # 订单查询（带部门/租户数据范围过滤）
│   └── refund-service.ts           # 创建退款、幂等去重、审核任务状态机、审计日志
├── server/
│   └── mcp-server.ts               # McpServer：注册 tools / resources / prompts，HTTP 身份中间件
└── host/
    ├── mcp-client.ts               # 连接管理（stdio / streamable http）+ MCPToolbox
    ├── approval.ts                 # 人工确认单（内存版 3.7 → 持久化版 3.10）
    └── agent-host.ts               # Agent 循环、多 Server 聚合、确认回填、轮询
```

模块职责和边界，用一张表说清楚：

| 模块 | 负责 | 明确不负责 | 依赖 |
| --- | --- | --- | --- |
| `storage/db.ts` | SQLite 连接、建表 DDL、种子数据、时间工具函数 | 业务规则、协议 | 只依赖 `better-sqlite3` |
| `domain/policy.ts` | 规则评估：是否允许、是否需人工审核、原因列表；阈值常量 | 读写数据库、身份、协议 | 无（纯函数） |
| `domain/auth.ts` | token 签发与校验、`ROLE_PERMISSIONS`、`AsyncLocalStorage` 身份上下文 | 具体业务 | `node:crypto`、`node:async_hooks` |
| `domain/order-service.ts` | 按身份数据范围查订单、跨部门返回不存在 | 退款写入 | `storage`、`auth`（类型）；与 `policy` 无关 |
| `domain/refund-service.ts` | 创建退款（幂等）、提交/推进/查询审核任务、写审计日志 | 协议包装、确认 UI | `storage`、`policy`、`auth` |
| `server/mcp-server.ts` | 把 domain 能力暴露为 MCP 工具/资源/提示词；协议层参数校验；HTTP 鉴权中间件 | 业务判断、模型调用 | `@modelcontextprotocol/sdk`、`zod`、`domain`、`storage`（初始化） |
| `host/mcp-client.ts` | 连 Server、握手、`listTools`、schema 转换、`callTool`、错误规范化 | 选工具、业务规则 | `@modelcontextprotocol/sdk` 的 `Client` |
| `host/approval.ts` | 生成/校验/消费确认单 | 执行工具 | `storage`（最终版）可选 |
| `host/agent-host.ts` | 模型循环、工具分级拦截、确认回填、多 Server 工具前缀 | 协议细节 | `mcp-client`、`approval`、`openai` |

有三条边界规则，特别值得你在写代码时守住，面试也能拿出来说：

**第一，domain 层不 import mcp。** 所有业务逻辑都在 domain 里，Server 只是“协议适配器”。这样哪天要换 HTTP API、换 CLI，domain 一行不动；单测也不用起 MCP 进程，直接测函数。

**第二，host 不 import domain。** Host 和 Server 是两个独立的进程（甚至两台机器），它们之间只有 JSON-RPC。如果 Host 直接 `import { evaluateRefund } from "../domain/policy"`，那你等于没有拆服务，权限边界也就形同虚设。

**第三，storage 只能被 domain 调用。** Server 里不直接写 SQL（初始化建库除外）。数据范围过滤、幂等约束这种“必须有统一入口”的逻辑，一旦分散到各个工具函数里，迟早会漏。

## 数据表：四张表撑起整个业务

DDL 放在 `storage/db.ts` 里，SQLite 语法：

```sql
CREATE TABLE IF NOT EXISTS orders (
    order_id        TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    department      TEXT NOT NULL,
    customer        TEXT NOT NULL,
    amount          REAL NOT NULL,
    category        TEXT NOT NULL,              -- 普通商品 / 生鲜
    signed_days_ago INTEGER NOT NULL,
    status          TEXT NOT NULL,              -- paid / refunding / refunded
    risk_flag       INTEGER NOT NULL DEFAULT 0  -- 1 表示风控命中，需人工复核
);

CREATE TABLE IF NOT EXISTS refunds (
    refund_id       TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    order_id        TEXT NOT NULL REFERENCES orders(order_id),
    refund_amount   REAL NOT NULL,
    reason          TEXT NOT NULL,
    channel         TEXT NOT NULL DEFAULT 'original',
    status          TEXT NOT NULL,              -- approved / paid / cancelled
    idempotency_key TEXT NOT NULL,
    created_by      TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS review_tasks (
    task_id         TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    order_id        TEXT NOT NULL,
    refund_amount   REAL NOT NULL,
    reason          TEXT NOT NULL,
    status          TEXT NOT NULL,              -- queued / in_review / approved / rejected / expired
    idempotency_key TEXT NOT NULL,
    created_by      TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    reviewer        TEXT,
    comment         TEXT,
    UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id       TEXT,
    actor           TEXT,
    tool            TEXT NOT NULL,
    args_digest     TEXT,
    outcome         TEXT NOT NULL,              -- ok / error / denied / duplicate
    detail          TEXT,
    request_id      TEXT,
    created_at      TEXT NOT NULL
);
```

几个设计点解释一下：

- **`UNIQUE (tenant_id, idempotency_key)`** 是幂等的最后一道防线（3.9 详讲）。幂等键在租户内唯一，不同租户互不影响。
- **`tenant_id` / `department`** 放在每一张业务表上，查询必须带上它们；这是多租户隔离的基础。
- **`refunds` 和 `review_tasks` 分开**：小额直接退款走 refunds；大额先走 review_tasks，审核通过后再生成 refunds 记录。两条路径状态清晰，不会出现“审核中”的半成品退款单。
- **`audit_logs`** 是 append-only 的，只插入不修改；记工具名、操作者、参数摘要、结果、时间。

种子数据（`t_acme` 租户）：

| order_id | department | customer | amount | category | signed_days_ago | status | risk_flag |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A1024 | cs_east | 赵一 | 3000 | 普通商品 | 3 | paid | 0 |
| A1025 | cs_east | 钱二 | 199 | 普通商品 | 2 | paid | 0 |
| B2048 | cs_east | 孙三 | 258 | 生鲜 | 1 | paid | 0 |
| C3072 | cs_west | 李四 | 899 | 普通商品 | 10 | refunded | 0 |
| D4096 | cs_west | 周五 | 4200 | 普通商品 | 1 | paid | 1 |

## 工具清单

最终版暴露 6 个工具（3.8 骨架先实现前 3 个里的 3 个，3.7 已经给过 `submit_manual_review` / `get_review_task` 的雏形）：

| 工具名 | 入参 | 级别 | 成功返回 | 典型失败 |
| --- | --- | --- | --- | --- |
| `get_order` | `order_id` | 只读 | 订单详情 | `ORDER_NOT_FOUND` |
| `list_orders` | `status?`, `limit?` | 只读 | 当前身份可见的订单列表 | — |
| `check_refund_policy` | `order_id`, `refund_amount` | 只读 | `allowed` / `need_manual_review` / `reasons` | `ORDER_NOT_FOUND` |
| `create_refund` | `order_id`, `refund_amount`, `reason`, `channel?` | 写入 | 退款单 `refund_id`、`status` | `POLICY_REJECTED`、`NEED_MANUAL_REVIEW`、`INVALID_ORDER_STATUS`、`DUPLICATE_REQUEST`（幂等命中返回原单） |
| `submit_manual_review` | `order_id`, `refund_amount`, `reason` | 写入/长任务 | `task_id`、`status=queued` | `POLICY_REJECTED`、`NEED_MANUAL_REVIEW=false` 时不应调用 |
| `get_review_task` | `task_id` | 只读 | 任务详情 | `TASK_NOT_FOUND` |
| `list_review_tasks` | `status?` | 只读（主管/财务） | 审核队列 | 角色不足 |
| `decide_review` | `task_id`, `decision`, `comment` | 危险（主管） | 更新后的任务 + 生成的退款单 | 角色不足、状态非法、任务不存在 |

把 `decide_review` 算进去是 7 个，咱们后面统一说“6 个面向模型的工具 + 1 个审核队列辅助工具”，不纠结数字，验收用例对着表走就行。

注意 `idempotency_key` 不在模型可见的入参里：它由 Host 在调用时注入（3.9 讲清楚为什么）。这也是工具签名设计的一条原则：**模型只填业务参数，系统参数由 Host 补。**

## 消息流：一次“退 3000 元”的全链路

```text
用户         Host(agent-host.ts)     DeepSeek API           MCP Client        after-sales Server
 │  一句话 ──▶│                          │                       │                    │
 │            │─ messages + tools ──────▶│                       │                    │
 │            │◀── tool_calls: get_order ─│                       │                    │
 │            │── tools/call get_order ──────────────────────────▶│                    │
 │            │◀── result content ───────────────────────────────│── SELECT orders ──▶│(db)
 │            │── tool 消息回填 ──────────▶│                       │                    │
 │            │◀── tool_calls: check_refund_policy ───────────────│                    │
 │            │── tools/call check_refund_policy ───────────────▶│── evaluateRefund ─▶│
 │            │◀── result need_manual_review=true ───────────────│                    │
 │            │── tool 消息回填 ──────────▶│                       │                    │
 │            │◀── tool_calls: submit_manual_review ──────────────│                    │
 │            │── tools/call submit_manual_review ──────────────▶│── INSERT task ─────▶│
 │            │◀── result task_id=T-0001 ────────────────────────│                    │
 │            │── tool 消息回填 ──────────▶│                       │                    │
 │            │◀── 最终回答 ──────────────│                       │                    │
 │◀── 审核已提交 ─│                          │                       │                    │
```

两个地方在 3.9、3.10 会变粗：Host 在 `tools/call` 写操作之前会插一道确认闸门；Server 在处理每个 `tools/call` 时先从身份上下文取操作者，做权限判断和数据范围过滤。

## 最小可运行骨架

这一节的骨架只做三件事：建库、暴露 `get_order` / `check_refund_policy` / `create_refund`、用一个最小 Host 跑通循环。**它故意没有权限和幂等**——这样 3.9 的两个反例你可以亲手复现，再亲手修掉。

先建目录和依赖：

```bash
mkdir after-sales-mcp && cd after-sales-mcp
npm init -y
# 确认 package.json 里有 "type": "module"（本章所有 .ts 都按 ESM 写，相对导入省略扩展名，tsx 会自动解析）
npm install @modelcontextprotocol/sdk zod better-sqlite3 openai dotenv
npm install -D tsx typescript @types/node @types/better-sqlite3
mkdir storage domain server host data
```

`storage/db.ts`（用 `better-sqlite3`，同步 API，写起来比回调/回调化的驱动直观得多）：

```ts
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const HERE = path.dirname(fileURLToPath(import.meta.url)); // storage/ 目录
export const DB_PATH = process.env.AFTER_SALES_DB || path.join(HERE, "..", "data", "after_sales.db");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
    order_id        TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    department      TEXT NOT NULL,
    customer        TEXT NOT NULL,
    amount          REAL NOT NULL,
    category        TEXT NOT NULL,
    signed_days_ago INTEGER NOT NULL,
    status          TEXT NOT NULL,
    risk_flag       INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS refunds (
    refund_id       TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    order_id        TEXT NOT NULL REFERENCES orders(order_id),
    refund_amount   REAL NOT NULL,
    reason          TEXT NOT NULL,
    channel         TEXT NOT NULL DEFAULT 'original',
    status          TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    created_by      TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    UNIQUE (tenant_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS review_tasks (
    task_id         TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    order_id        TEXT NOT NULL,
    refund_amount   REAL NOT NULL,
    reason          TEXT NOT NULL,
    status          TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    created_by      TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    reviewer        TEXT,
    comment         TEXT,
    UNIQUE (tenant_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS audit_logs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id       TEXT,
    actor           TEXT,
    tool            TEXT NOT NULL,
    args_digest     TEXT,
    outcome         TEXT NOT NULL,
    detail          TEXT,
    request_id      TEXT,
    created_at      TEXT NOT NULL
);
`;

export interface OrderRow {
  order_id: string;
  tenant_id: string;
  department: string;
  customer: string;
  amount: number;
  category: string;
  signed_days_ago: number;
  status: string;
  risk_flag: number;
}

export interface RefundRow {
  refund_id: string;
  tenant_id: string;
  order_id: string;
  refund_amount: number;
  reason: string;
  channel: string;
  status: string;
  idempotency_key: string;
  created_by: string;
  created_at: string;
}

export interface ReviewTaskRow {
  task_id: string;
  tenant_id: string;
  order_id: string;
  refund_amount: number;
  reason: string;
  status: string;
  idempotency_key: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  reviewer: string | null;
  comment: string | null;
}

const SEED_ORDERS: OrderRow[] = [
  { order_id: "A1024", tenant_id: "t_acme", department: "cs_east", customer: "赵一", amount: 3000, category: "普通商品", signed_days_ago: 3, status: "paid", risk_flag: 0 },
  { order_id: "A1025", tenant_id: "t_acme", department: "cs_east", customer: "钱二", amount: 199, category: "普通商品", signed_days_ago: 2, status: "paid", risk_flag: 0 },
  { order_id: "B2048", tenant_id: "t_acme", department: "cs_east", customer: "孙三", amount: 258, category: "生鲜", signed_days_ago: 1, status: "paid", risk_flag: 0 },
  { order_id: "C3072", tenant_id: "t_acme", department: "cs_west", customer: "李四", amount: 899, category: "普通商品", signed_days_ago: 10, status: "refunded", risk_flag: 0 },
  { order_id: "D4096", tenant_id: "t_acme", department: "cs_west", customer: "周五", amount: 4200, category: "普通商品", signed_days_ago: 1, status: "paid", risk_flag: 1 },
];

/** 秒级 UTC 时间戳，例如 2026-12-29T08:00:00.000Z（和 Python 的 isoformat 一样可以直接解析） */
export function nowIso(): string {
  return new Date().toISOString();
}

/** 打开数据库连接：每次调用返回一个新连接，调用方负责 close()。 */
export function connect(): Database.Database {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new Database(DB_PATH, { timeout: 10_000 });
  db.pragma("foreign_keys = ON");
  return db;
}

export function initDb(force = false): void {
  if (force && fs.existsSync(DB_PATH)) {
    fs.unlinkSync(DB_PATH);
  }
  const db = connect();
  try {
    db.exec(SCHEMA);
    const insert = db.prepare(
      "INSERT OR IGNORE INTO orders (order_id, tenant_id, department, customer, amount, category, signed_days_ago, status, risk_flag) " +
        "VALUES (@order_id, @tenant_id, @department, @customer, @amount, @category, @signed_days_ago, @status, @risk_flag)",
    );
    for (const row of SEED_ORDERS) {
      insert.run(row);
    }
  } finally {
    db.close();
  }
}

// 直接运行（npx tsx storage/db.ts）时强制重建库；被别的模块 import 时不执行
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  initDb(true);
  console.log(`database initialized at ${DB_PATH}`);
}
```

`domain/policy.ts`（纯函数，不碰数据库；只用一个结构化的 `OrderSnapshot` 描述它需要的字段，不 import 任何 storage）：

```ts
export const MANUAL_REVIEW_THRESHOLD = 2000;
export const MAX_REFUND_AMOUNT = 50000;
export const RETURN_WINDOW_DAYS = 7;

/** 规则评估只需要订单的这几个字段，storage 里的 OrderRow 结构上可赋值给它。 */
export interface OrderSnapshot {
  status: string;
  amount: number;
  category: string;
  signed_days_ago: number;
  risk_flag: number;
}

export interface PolicyDecision {
  allowed: boolean;
  need_manual_review: boolean;
  reasons: string[];
}

/** 根据订单快照和退款金额，给出规则判断结果。纯函数，方便单测。 */
export function evaluateRefund(order: OrderSnapshot, refund_amount: number): PolicyDecision {
  const reasons: string[] = [];
  if (order.status !== "paid") {
    reasons.push(`订单状态为 ${order.status}，不可退款`);
  }
  if (refund_amount <= 0) {
    reasons.push("退款金额必须大于 0");
  }
  if (refund_amount > order.amount) {
    reasons.push(`退款金额 ${refund_amount} 元超过实付金额 ${order.amount} 元`);
  }
  if (refund_amount > MAX_REFUND_AMOUNT) {
    reasons.push(`单笔退款金额超过上限 ${MAX_REFUND_AMOUNT} 元`);
  }
  if (order.category === "生鲜") {
    reasons.push("生鲜商品不支持无理由退款");
  }
  if (order.signed_days_ago > RETURN_WINDOW_DAYS) {
    reasons.push(`已超过签收后 ${RETURN_WINDOW_DAYS} 天无理由退款期限`);
  }

  const allowed = reasons.length === 0;
  let need_manual_review = false;
  if (allowed) {
    if (refund_amount > MANUAL_REVIEW_THRESHOLD) {
      need_manual_review = true;
      reasons.push(`退款金额 ${refund_amount} 元超过 ${MANUAL_REVIEW_THRESHOLD} 元阈值，需人工审核`);
    } else if (order.risk_flag) {
      need_manual_review = true;
      reasons.push("订单存在风控标记，需人工复核");
    }
  }
  return { allowed, need_manual_review, reasons };
}
```

`server/mcp-server.ts`（3.8 骨架版；相对导入写成 `../domain/policy`、`../storage/db`，和 Node ESM 的解析规则一致）：

```ts
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MANUAL_REVIEW_THRESHOLD, evaluateRefund } from "../domain/policy";
import { connect, initDb, nowIso, type OrderRow } from "../storage/db";

function _load_order(order_id: string): OrderRow | undefined {
  const db = connect();
  try {
    return db.prepare("SELECT * FROM orders WHERE order_id = ?").get(order_id.trim().toUpperCase()) as
      | OrderRow
      | undefined;
  } finally {
    db.close();
  }
}

// 业务成功：content 给模型看文本，structuredContent 给支持结构化结果的 Host
function okResult(payload: Record<string, unknown>) {
  const data = { ok: true, ...payload };
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
}

// 业务失败：正常返回 result，但标 isError: true，让 Host 和模型都知道“这条路走不通”
function errorResult(payload: Record<string, unknown>) {
  const data = { ok: false, ...payload };
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], isError: true };
}

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "after-sales-mcp", version: "1.0.0" },
    {
      instructions:
        "企业售后服务 MCP Server：查询订单、校验退款规则、创建退款单。超过 2000 元必须走人工审核。",
    },
  );

  // ---------------------------- Tools ----------------------------

  server.registerTool(
    "get_order",
    {
      title: "查询订单",
      description:
        "按订单号查询订单详情（金额、商品类型、签收天数、状态、客户）。只读。\n\n" +
        '返回 {"ok": false, "error": "ORDER_NOT_FOUND"} 表示订单不存在或无权查看，不要编造订单信息。',
      inputSchema: { order_id: z.string().describe("订单号，例如 A1024") },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ order_id }) => {
      const order = _load_order(order_id);
      if (!order) {
        return errorResult({ error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` });
      }
      return okResult({ ...order });
    },
  );

  server.registerTool(
    "check_refund_policy",
    {
      title: "校验退款规则",
      description:
        "校验订单按指定金额退款是否符合规则，返回 allowed、need_manual_review、reasons。只读。\n\n" +
        "只有 allowed=true 且 need_manual_review=false 时，才可以调用 create_refund；\n" +
        "need_manual_review=true 时应调用 submit_manual_review 提交人工审核。",
      inputSchema: {
        order_id: z.string().describe("订单号"),
        refund_amount: z.number().positive().describe("申请退款金额，单位元"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ order_id, refund_amount }) => {
      const order = _load_order(order_id);
      if (!order) {
        return errorResult({ error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` });
      }
      const decision = evaluateRefund(order, refund_amount);
      return okResult({
        order_id: order.order_id,
        refund_amount,
        manual_review_threshold: MANUAL_REVIEW_THRESHOLD,
        ...decision,
      });
    },
  );

  server.registerTool(
    "create_refund",
    {
      title: "创建退款单",
      description:
        "为订单创建退款单（写入操作）。仅用于规则允许且无需人工审核的小额退款（<= 2000 元）。\n\n" +
        "调用前必须先调用 check_refund_policy 确认 allowed=true 且 need_manual_review=false。",
      inputSchema: {
        order_id: z.string().describe("订单号"),
        refund_amount: z.number().positive().describe("退款金额，单位元"),
        reason: z.string().min(1).max(200).describe("退款原因"),
        channel: z
          .enum(["original", "balance", "manual"])
          .default("original")
          .describe("退款去向：original 原路退回 / balance 余额 / manual 线下"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ order_id, refund_amount, reason, channel }) => {
      const order = _load_order(order_id);
      if (!order) {
        return errorResult({ error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` });
      }
      const decision = evaluateRefund(order, refund_amount);
      if (!decision.allowed) {
        return errorResult({ error: "POLICY_REJECTED", message: decision.reasons.join("；") });
      }
      if (decision.need_manual_review) {
        return errorResult({
          error: "NEED_MANUAL_REVIEW",
          message: "需人工审核，不能直接创建退款单，请调用 submit_manual_review",
        });
      }

      const refund_id = `R-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
      const db = connect();
      try {
        db.prepare(
          "INSERT INTO refunds (refund_id, tenant_id, order_id, refund_amount, reason, channel, status, idempotency_key, created_by, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, 'anonymous', ?)",
        ).run(
          refund_id,
          order.tenant_id,
          order.order_id,
          refund_amount,
          reason,
          channel,
          `naive-${refund_id}`,
          nowIso(),
        );
        db.prepare("UPDATE orders SET status = 'refunding' WHERE order_id = ?").run(order.order_id);
      } finally {
        db.close();
      }
      return okResult({
        refund_id,
        order_id: order.order_id,
        refund_amount,
        channel,
        status: "approved",
      });
    },
  );

  return server;
}

// 直接运行（npx tsx server/mcp-server.ts）时走 stdio；被 server-http.ts 等文件 import 时不自动连接
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  initDb();
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
```

注意 `create_refund` 里 `created_by` 写死成 `'anonymous'`、`idempotency_key` 拼成 `naive-<refund_id>`——这是骨架版的“摆烂”写法，3.9 就会把它改掉。现在先让它跑通。

`host/mcp-client.ts`（3.8 版，就是把 3.5 的 toolbox 抽出来，方便 3.10 复用）：

```ts
import type OpenAI from "openai";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

export function mcpToolToOpenai(tool: Tool): OpenAI.Chat.ChatCompletionTool {
  const schema: Record<string, unknown> = { ...tool.inputSchema };
  if (schema.type !== "object") {
    schema.type = "object";
  }
  if (!schema.properties) {
    schema.properties = {};
  }
  return {
    type: "function",
    function: {
      name: tool.name,
      description: (tool.description || tool.name).slice(0, 1024),
      parameters: schema,
    },
  };
}

export function resultToText(result: CallToolResult): string {
  const parts: string[] = [];
  for (const item of result.content ?? []) {
    if (item.type === "text") {
      parts.push(item.text);
    } else {
      parts.push(JSON.stringify(item));
    }
  }
  if (parts.length > 0) {
    return parts.join("\n");
  }
  if (result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent);
  }
  return "[工具没有返回任何内容]";
}

export class MCPToolbox {
  private readonly client: Client;
  readonly prefix: string;
  openai_tools: OpenAI.Chat.ChatCompletionTool[] = [];
  private _map = new Map<string, string>(); // 暴露给模型的名字 -> MCP 原始工具名

  constructor(client: Client, prefix = "") {
    this.client = client;
    this.prefix = prefix;
  }

  /** 拉取（或刷新）工具列表：按 cursor 分页拿全，再转换成 OpenAI function schema。 */
  async refresh(): Promise<OpenAI.Chat.ChatCompletionTool[]> {
    const collected: Tool[] = [];
    let cursor: string | undefined;
    while (true) {
      const resp = await this.client.listTools(cursor ? { cursor } : undefined);
      collected.push(...resp.tools);
      cursor = resp.nextCursor;
      if (!cursor) {
        break;
      }
    }
    this.openai_tools = [];
    this._map = new Map();
    for (const tool of collected) {
      const exposed = `${this.prefix}${tool.name}`;
      const spec = mcpToolToOpenai(tool);
      if (spec.type === "function") {
        spec.function.name = exposed;
      }
      this.openai_tools.push(spec);
      this._map.set(exposed, tool.name);
    }
    return this.openai_tools;
  }

  /** 执行工具。返回 [是否成功, 给模型看的文本]。这里永远不抛异常。 */
  async call(exposed_name: string, arguments_: Record<string, unknown>): Promise<[boolean, string]> {
    const real_name = this._map.get(exposed_name);
    if (real_name === undefined) {
      return [false, `未知工具 ${exposed_name}`];
    }
    let result: CallToolResult;
    try {
      result = (await this.client.callTool({ name: real_name, arguments: arguments_ })) as CallToolResult;
    } catch (err) {
      // 协议错误、连接断开、超时等
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return [false, `调用工具 ${real_name} 失败：${message}`];
    }
    const text = resultToText(result);
    if (result.isError) {
      return [false, `工具返回错误：${text}`];
    }
    return [true, text];
  }
}
```

`host/agent-host.ts`（最小循环版）：

```ts
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MCPToolbox } from "./mcp-client";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = path.join(ROOT, "server", "mcp-server.ts");
const MAX_TURNS = 8;

const llm = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY!,
  baseURL: "https://api.deepseek.com",
});
const MODEL = process.env.DEEPSEEK_MODEL || "deepseek-chat";

// 模型的 tool_calls 联合类型里有 function 和 custom 两种，这里只处理 function
function isFunctionCall(
  tc: OpenAI.Chat.ChatCompletionMessageToolCall,
): tc is OpenAI.Chat.ChatCompletionMessageFunctionToolCall {
  return tc.type === "function";
}

function assistantToDict(msg: OpenAI.Chat.ChatCompletionMessage): OpenAI.Chat.ChatCompletionAssistantMessageParam {
  return {
    role: "assistant",
    content: msg.content || "",
    tool_calls: (msg.tool_calls ?? []).filter(isFunctionCall).map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.function.name, arguments: tc.function.arguments },
    })),
  };
}

async function main(): Promise<void> {
  const question = process.argv[2] ?? "订单 A1024 我要退 3000 元";

  // 继承当前进程的环境变量（过滤掉 undefined，满足 Record<string, string> 的类型要求）
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([, value]) => value !== undefined),
  ) as Record<string, string>;

  const transport = new StdioClientTransport({
    command: "npx",
    args: ["tsx", SERVER_ENTRY],
    env,
  });
  const client = new Client({ name: "after-sales-host", version: "1.0.0" });
  await client.connect(transport);
  try {
    const info = client.getServerVersion();
    const toolbox = new MCPToolbox(client);
    const tools = await toolbox.refresh();
    const tool_names = tools.map((t) => (t.type === "function" ? t.function.name : t.type));
    console.log(`[mcp] connected ${info?.name} version=${info?.version} tools=${JSON.stringify(tool_names)}`);

    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      {
        role: "system",
        content: "你是企业售后助手。订单与规则事实必须来自工具；超过 2000 元必须人工审核，不能直接退款。",
      },
      { role: "user", content: question },
    ];

    for (let turn = 1; turn <= MAX_TURNS; turn++) {
      const resp = await llm.chat.completions.create({ model: MODEL, messages, tools, tool_choice: "auto" });
      const choice = resp.choices[0];
      const msg = choice.message;
      console.log(`[round ${turn}] finish_reason=${choice.finish_reason} content=${JSON.stringify(msg.content)}`);
      if (!msg.tool_calls) {
        console.log("\nAgent >", msg.content);
        return;
      }
      messages.push(assistantToDict(msg));
      for (const tc of msg.tool_calls.filter(isFunctionCall)) {
        let args: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(tc.function.arguments || "{}");
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("arguments 不是对象");
          }
          args = parsed as Record<string, unknown>;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: `参数不是合法 JSON，请修正后重试：${message}`,
          });
          continue;
        }
        const [ok, text] = await toolbox.call(tc.function.name, args);
        console.log(`  -> ${tc.function.name}(${JSON.stringify(args)}) ok=${ok}`);
        console.log(`     <- ${text.slice(0, 180)}`);
        messages.push({ role: "tool", tool_call_id: tc.id, content: text });
      }
    }
    console.log("Agent > 处理轮数过多，已转人工。");
  } finally {
    await client.close();
  }
}

await main();
```

## 跑起来，看现象

```bash
npx tsx storage/db.ts          # 建库 + 种子数据
npx tsx host/agent-host.ts "订单 A1024 我要退 3000 元"
npx tsx host/agent-host.ts "订单 A1025 我要退 199 元，原因是尺码不合适"
npx tsx host/agent-host.ts "订单 B2048 我要退 258 元"
```

预期现象（措辞每次不同，结构一致）：

- A1024：`get_order` → `check_refund_policy` 返回 `need_manual_review=true` → 模型告诉你“需要人工审核，无法直接退款”，**没有调用** `create_refund`；
- A1025：`get_order` → `check_refund_policy` 返回 `allowed=true, need_manual_review=false` → 调 `create_refund` → 返回 `refund_id`，订单状态变成 `refunding`；
- B2048：`check_refund_policy` 返回 `allowed=false`，原因“生鲜商品不支持无理由退款”，不产生写入。

到这里，骨架通了。但你先别高兴太早，故意留着两个口子呢：

1. `get_order` 只按 `order_id` 查，谁都能查任意部门的订单——这就是 3.9 的“越权查询”反例；
2. `create_refund` 每次调用都生成新的 `refund_id`，同一句话跑两次就有两张退款单——这就是“重复提交”反例。

## 常见坑

**坑一：`ERR_MODULE_NOT_FOUND: Cannot find module '../domain/policy'`。** Python 里对应的坑是 `ModuleNotFoundError: No module named 'domain'`，Node ESM 里换个长相但根因一样：导入路径是相对**当前文件**解析的，ESM 里没有 `sys.path` 可以手工插搜索路径。在 `server/mcp-server.ts` 里要写 `../domain/policy`（回到项目根再进 domain），写成 `domain/policy` 或 `./domain/policy` 都会被当成不存在的模块；另外别忘了用 `npx tsx server/mcp-server.ts` 启动，`tsx` 才会按 TypeScript + 省略扩展名的规则解析。如果直接用 `node` 跑，报错会是找不到文件或者不认识 `.ts` 扩展名。

**坑二：数据库路径跟着当前目录跑。** 用 `path.dirname(fileURLToPath(import.meta.url))` 算出 `storage/` 的绝对路径再拼 `../data/after_sales.db`，别用相对路径 `./data/after_sales.db`，否则从不同目录启动 Host，Server 会连到不同的库。

**坑三：每次重启都 `force=true` 清库。** 别在启动 stdio 之前调 `initDb(true)`，不然每次启动 Server 都把数据清空。`force=true` 只留在手动初始化（直接跑 `storage/db.ts`）时用。

**坑四：`create_refund` 的 `channel` 没做枚举校验。** 骨架里如果只写 `z.string()`，模型可能传 `"wechat"` 这种不存在的值。正式写法用 `z.enum(["original", "balance", "manual"])`，schema 里带 enum，参数校验层面就拦住了。

**坑五：Host 里把整个 `process.env` 抖给子进程。** `env: { ...process.env }` 是把当前环境变量全量传给子进程，方便但也要注意：不要把你本机的无关敏感变量泄露给不该信任的第三方 Server。接第三方 Server 时，应该只传必要的环境变量（3.9 会改成白名单式）。

## 本节小结

- 项目是“企业售后 MCP 服务”：SQLite 四张表（orders / refunds / review_tasks / audit_logs）、两类身份、6 个业务工具；演示主线是“A1024 退 3000 元 → 规则判定超阈值 → 提交人工审核 → 主管审批 → 生成退款单”。
- 结构按五块划分：storage 只管数据（`better-sqlite3`），domain/policy 是纯规则函数，domain/auth 与 service 管身份和业务，server 只做 MCP 协议适配（`McpServer` + `registerTool`），host 只做连接、循环、确认和聚合；domain 不 import mcp，host 不 import domain，SQL 只出现在 storage（和 domain service）里。
- 数据表设计的关键：每张业务表带 `tenant_id`/`department` 做隔离，写表带 `UNIQUE(tenant_id, idempotency_key)` 做幂等兜底，审核任务和退款单分开存。
- 3.8 的骨架故意留白：`get_order` 不校验归属、`create_refund` 不做幂等、`created_by` 写死 anonymous——正好对应 3.9 要修的两个反例。
