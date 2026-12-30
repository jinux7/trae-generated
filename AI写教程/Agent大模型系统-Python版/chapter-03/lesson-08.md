# 3.8 企业售后 MCP 实战（上）：项目演示与结构拆解
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

前面七节，零件都备齐了：手写循环、MCP 协议、FastMCP Server、Python Host、两种传输、人工确认和长任务。但零件堆在地上不是产品——这一节开始，咱们把它们组装成一个能拿出去讲、也能写进简历的项目：**企业售后 MCP 服务**。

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
├── requirements.txt
├── .env.example
├── data/
│   └── after_sales.db              # SQLite 数据文件（首次运行自动建库）
├── storage/
│   ├── __init__.py
│   └── db.py                       # 连接、建表、种子数据、now_iso()
├── domain/
│   ├── __init__.py
│   ├── policy.py                   # 退款规则评估（纯函数，无 IO）
│   ├── auth.py                     # 身份 token 签发/校验、角色权限矩阵、身份上下文
│   ├── order_service.py            # 订单查询（带部门/租户数据范围过滤）
│   └── refund_service.py           # 创建退款、幂等去重、审核任务状态机、审计日志
├── server/
│   ├── __init__.py
│   └── mcp_server.py               # FastMCP：注册 tools / resources / prompts，HTTP 身份中间件
└── host/
    ├── __init__.py
    ├── mcp_client.py               # 连接管理（stdio / streamable http）+ MCPToolbox
    ├── approval.py                 # 人工确认单（内存版 3.7 → 持久化版 3.10）
    └── agent_host.py               # Agent 循环、多 Server 聚合、确认回填、轮询
```

模块职责和边界，用一张表说清楚：

| 模块 | 负责 | 明确不负责 | 依赖 |
| --- | --- | --- | --- |
| `storage/db.py` | SQLite 连接、建表 DDL、种子数据、时间工具函数 | 业务规则、协议 | 只依赖 `sqlite3` |
| `domain/policy.py` | 规则评估：是否允许、是否需人工审核、原因列表；阈值常量 | 读写数据库、身份、协议 | 无（纯函数） |
| `domain/auth.py` | token 签发与校验、`ROLE_PERMISSIONS`、`ContextVar` 身份上下文 | 具体业务 | `hmac`、`hashlib`、`contextvars` |
| `domain/order_service.py` | 按身份数据范围查订单、跨部门返回不存在 | 退款写入 | `storage`、`policy` 无关 |
| `domain/refund_service.py` | 创建退款（幂等）、提交/推进/查询审核任务、写审计日志 | 协议包装、确认 UI | `storage`、`policy`、`auth` |
| `server/mcp_server.py` | 把 domain 能力暴露为 MCP 工具/资源/提示词；协议层参数校验；HTTP 鉴权中间件 | 业务判断、模型调用 | `domain`、`storage`（初始化） |
| `host/mcp_client.py` | 连 Server、握手、`list_tools`、schema 转换、`call_tool`、错误规范化 | 选工具、业务规则 | `mcp` SDK |
| `host/approval.py` | 生成/校验/消费确认单 | 执行工具 | `storage`（最终版）可选 |
| `host/agent_host.py` | 模型循环、工具分级拦截、确认回填、多 Server 工具前缀 | 协议细节 | `mcp_client`、`approval`、OpenAI SDK |

有三条边界规则，特别值得你在写代码时守住，面试也能拿出来说：

**第一，domain 层不 import mcp。** 所有业务逻辑都在 domain 里，Server 只是“协议适配器”。这样哪天要换 HTTP API、换 CLI，domain 一行不动；单测也不用起 MCP 进程，直接测函数。

**第二，host 不 import domain。** Host 和 Server 是两个独立的进程（甚至两台机器），它们之间只有 JSON-RPC。如果 Host 直接 `from domain.policy import ...`，那你等于没有拆服务，权限边界也就形同虚设。

**第三，storage 只能被 domain 调用。** Server 里不直接写 SQL（初始化建库除外）。数据范围过滤、幂等约束这种“必须有统一入口”的逻辑，一旦分散到各个工具函数里，迟早会漏。

## 数据表：四张表撑起整个业务

DDL 放在 `storage/db.py` 里，SQLite 语法：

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
用户         Host(agent_host)        DeepSeek API            MCP Client        after-sales Server
 │  一句话 ──▶│                          │                       │                    │
 │            │─ messages + tools ──────▶│                       │                    │
 │            │◀── tool_calls: get_order ─│                       │                    │
 │            │── tools/call get_order ──────────────────────────▶│                    │
 │            │◀── result content ───────────────────────────────│── SELECT orders ──▶│(db)
 │            │── tool 消息回填 ──────────▶│                       │                    │
 │            │◀── tool_calls: check_refund_policy ───────────────│                    │
 │            │── tools/call check_refund_policy ───────────────▶│── evaluate_refund ─▶│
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
mkdir -p storage domain server host data
touch storage/__init__.py domain/__init__.py server/__init__.py host/__init__.py
pip install openai mcp
```

`storage/db.py`：

```python
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

DB_PATH = Path(os.environ.get("AFTER_SALES_DB", Path(__file__).resolve().parent.parent / "data" / "after_sales.db"))

SCHEMA = """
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
"""

SEED_ORDERS = [
    ("A1024", "t_acme", "cs_east", "赵一", 3000.0, "普通商品", 3, "paid", 0),
    ("A1025", "t_acme", "cs_east", "钱二", 199.0, "普通商品", 2, "paid", 0),
    ("B2048", "t_acme", "cs_east", "孙三", 258.0, "生鲜", 1, "paid", 0),
    ("C3072", "t_acme", "cs_west", "李四", 899.0, "普通商品", 10, "refunded", 0),
    ("D4096", "t_acme", "cs_west", "周五", 4200.0, "普通商品", 1, "paid", 1),
]


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db(force: bool = False) -> None:
    if force and DB_PATH.exists():
        DB_PATH.unlink()
    conn = connect()
    try:
        conn.executescript(SCHEMA)
        conn.executemany(
            "INSERT OR IGNORE INTO orders (order_id, tenant_id, department, customer, amount, category, signed_days_ago, status, risk_flag) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            SEED_ORDERS,
        )
        conn.commit()
    finally:
        conn.close()


if __name__ == "__main__":
    init_db(force=True)
    print(f"database initialized at {DB_PATH}")
```

`domain/policy.py`（纯函数，不碰数据库）：

```python
from dataclasses import dataclass, asdict

MANUAL_REVIEW_THRESHOLD = 2000.0
MAX_REFUND_AMOUNT = 50000.0
RETURN_WINDOW_DAYS = 7


@dataclass
class PolicyDecision:
    allowed: bool
    need_manual_review: bool
    reasons: list[str]

    def to_dict(self) -> dict:
        return asdict(self)


def evaluate_refund(order: dict, refund_amount: float) -> PolicyDecision:
    """根据订单快照和退款金额，给出规则判断结果。纯函数，方便单测。"""
    reasons: list[str] = []
    if order["status"] != "paid":
        reasons.append(f"订单状态为 {order['status']}，不可退款")
    if refund_amount <= 0:
        reasons.append("退款金额必须大于 0")
    if refund_amount > order["amount"]:
        reasons.append(f"退款金额 {refund_amount} 元超过实付金额 {order['amount']} 元")
    if refund_amount > MAX_REFUND_AMOUNT:
        reasons.append(f"单笔退款金额超过上限 {MAX_REFUND_AMOUNT:.0f} 元")
    if order["category"] == "生鲜":
        reasons.append("生鲜商品不支持无理由退款")
    if order["signed_days_ago"] > RETURN_WINDOW_DAYS:
        reasons.append(f"已超过签收后 {RETURN_WINDOW_DAYS} 天无理由退款期限")

    allowed = not reasons
    need_manual_review = False
    if allowed:
        if refund_amount > MANUAL_REVIEW_THRESHOLD:
            need_manual_review = True
            reasons.append(f"退款金额 {refund_amount} 元超过 {MANUAL_REVIEW_THRESHOLD:.0f} 元阈值，需人工审核")
        elif order["risk_flag"]:
            need_manual_review = True
            reasons.append("订单存在风控标记，需人工复核")
    return PolicyDecision(allowed=allowed, need_manual_review=need_manual_review, reasons=reasons)
```

`server/mcp_server.py`（3.8 骨架版）：

```python
import json
import sys
import uuid
from pathlib import Path
from typing import Annotated

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations
from pydantic import Field

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from domain.policy import MANUAL_REVIEW_THRESHOLD, evaluate_refund  # noqa: E402
from storage.db import connect, init_db, now_iso  # noqa: E402

mcp = FastMCP(
    "after-sales-mcp",
    instructions="企业售后服务 MCP Server：查询订单、校验退款规则、创建退款单。超过 2000 元必须走人工审核。",
)


def _load_order(order_id: str) -> dict | None:
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM orders WHERE order_id = ?", (order_id.strip().upper(),)).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True))
def get_order(order_id: Annotated[str, Field(description="订单号，例如 A1024")]) -> dict:
    """按订单号查询订单详情（金额、商品类型、签收天数、状态、客户）。只读。

    返回 {"ok": false, "error": "ORDER_NOT_FOUND"} 表示订单不存在或无权查看，不要编造订单信息。
    """
    order = _load_order(order_id)
    if order is None:
        return {"ok": False, "error": "ORDER_NOT_FOUND", "message": f"订单 {order_id} 不存在"}
    return {"ok": True, **order}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True))
def check_refund_policy(
    order_id: Annotated[str, Field(description="订单号")],
    refund_amount: Annotated[float, Field(gt=0, description="申请退款金额，单位元")],
) -> dict:
    """校验订单按指定金额退款是否符合规则，返回 allowed、need_manual_review、reasons。只读。

    只有 allowed=true 且 need_manual_review=false 时，才可以调用 create_refund；
    need_manual_review=true 时应调用 submit_manual_review 提交人工审核。
    """
    order = _load_order(order_id)
    if order is None:
        return {"ok": False, "error": "ORDER_NOT_FOUND", "message": f"订单 {order_id} 不存在"}
    decision = evaluate_refund(order, refund_amount)
    return {
        "ok": True,
        "order_id": order["order_id"],
        "refund_amount": refund_amount,
        "manual_review_threshold": MANUAL_REVIEW_THRESHOLD,
        **decision.to_dict(),
    }


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=False))
def create_refund(
    order_id: Annotated[str, Field(description="订单号")],
    refund_amount: Annotated[float, Field(gt=0, description="退款金额，单位元")],
    reason: Annotated[str, Field(min_length=1, max_length=200, description="退款原因")],
    channel: Annotated[str, Field(description="退款去向：original 原路退回 / balance 余额 / manual 线下")] = "original",
) -> dict:
    """为订单创建退款单（写入操作）。仅用于规则允许且无需人工审核的小额退款（<= 2000 元）。

    调用前必须先调用 check_refund_policy 确认 allowed=true 且 need_manual_review=false。
    """
    order = _load_order(order_id)
    if order is None:
        return {"ok": False, "error": "ORDER_NOT_FOUND", "message": f"订单 {order_id} 不存在"}
    decision = evaluate_refund(order, refund_amount)
    if not decision.allowed:
        return {"ok": False, "error": "POLICY_REJECTED", "message": "；".join(decision.reasons)}
    if decision.need_manual_review:
        return {"ok": False, "error": "NEED_MANUAL_REVIEW", "message": "需人工审核，不能直接创建退款单，请调用 submit_manual_review"}

    refund_id = f"R-{uuid.uuid4().hex[:8].upper()}"
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO refunds (refund_id, tenant_id, order_id, refund_amount, reason, channel, status, idempotency_key, created_by, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, 'anonymous', ?)",
            (refund_id, order["tenant_id"], order["order_id"], refund_amount, reason, channel, f"naive-{refund_id}", now_iso()),
        )
        conn.execute("UPDATE orders SET status = 'refunding' WHERE order_id = ?", (order["order_id"],))
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "refund_id": refund_id, "order_id": order["order_id"], "refund_amount": refund_amount, "channel": channel, "status": "approved"}


if __name__ == "__main__":
    init_db()
    mcp.run(transport="stdio")
```

注意 `create_refund` 里 `created_by='anonymous'`、`idempotency_key=f"naive-{refund_id}"`——这是骨架版的“摆烂”写法，3.9 就会把它改掉。现在先让它跑通。

`host/mcp_client.py`（3.8 版，就是把 3.5 的 toolbox 抽出来，方便 3.10 复用）：

```python
import json
from typing import Any

from mcp import ClientSession


def mcp_tool_to_openai(tool: Any) -> dict[str, Any]:
    schema = dict(tool.inputSchema or {})
    if schema.get("type") != "object":
        schema["type"] = "object"
    schema.setdefault("properties", {})
    return {"type": "function", "function": {"name": tool.name, "description": (tool.description or tool.name)[:1024], "parameters": schema}}


def result_to_text(result: Any) -> str:
    parts: list[str] = []
    for item in getattr(result, "content", None) or []:
        text = getattr(item, "text", None)
        if text is not None:
            parts.append(text)
        else:
            dump = getattr(item, "model_dump", None)
            parts.append(json.dumps(dump(mode="json", exclude_none=True) if dump else str(item), ensure_ascii=False))
    return "\n".join(parts) if parts else json.dumps(getattr(result, "structuredContent", None) or {}, ensure_ascii=False)


class MCPToolbox:
    def __init__(self, session: ClientSession, prefix: str = ""):
        self.session = session
        self.prefix = prefix
        self.openai_tools: list[dict[str, Any]] = []
        self._map: dict[str, str] = {}   # 暴露给模型的名字 -> MCP 原始工具名

    async def refresh(self) -> list[dict[str, Any]]:
        resp = await self.session.list_tools()
        self.openai_tools = []
        self._map = {}
        for t in resp.tools:
            exposed = f"{self.prefix}{t.name}"
            spec = mcp_tool_to_openai(t)
            spec["function"]["name"] = exposed
            self.openai_tools.append(spec)
            self._map[exposed] = t.name
        return self.openai_tools

    async def call(self, exposed_name: str, arguments: dict[str, Any]) -> tuple[bool, str]:
        real_name = self._map.get(exposed_name)
        if real_name is None:
            return False, f"未知工具 {exposed_name}"
        try:
            result = await self.session.call_tool(real_name, arguments)
        except Exception as exc:
            return False, f"调用工具 {real_name} 失败：{type(exc).__name__}: {exc}"
        text = result_to_text(result)
        if getattr(result, "isError", False):
            return False, f"工具返回错误：{text}"
        return True, text
```

`host/agent_host.py`（最小循环版）：

```python
import asyncio
import json
import os
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from openai import AsyncOpenAI

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from host.mcp_client import MCPToolbox  # noqa: E402

llm = AsyncOpenAI(api_key=os.environ["DEEPSEEK_API_KEY"], base_url="https://api.deepseek.com")
MODEL = os.environ.get("DEEPSEEK_MODEL", "deepseek-chat")


def assistant_to_dict(msg) -> dict:
    return {
        "role": "assistant",
        "content": msg.content or "",
        "tool_calls": [{"id": tc.id, "type": "function", "function": {"name": tc.function.name, "arguments": tc.function.arguments}} for tc in msg.tool_calls],
    }


async def main() -> None:
    question = sys.argv[1] if len(sys.argv) > 1 else "订单 A1024 我要退 3000 元"
    params = StdioServerParameters(command=sys.executable, args=[str(ROOT / "server" / "mcp_server.py")], env={**os.environ})
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            init = await session.initialize()
            toolbox = MCPToolbox(session)
            tools = await toolbox.refresh()
            print(f"[mcp] connected {init.serverInfo.name} protocol={init.protocolVersion} tools={[t['function']['name'] for t in tools]}")

            messages = [
                {"role": "system", "content": "你是企业售后助手。订单与规则事实必须来自工具；超过 2000 元必须人工审核，不能直接退款。"},
                {"role": "user", "content": question},
            ]
            for turn in range(1, 9):
                resp = await llm.chat.completions.create(model=MODEL, messages=messages, tools=tools, tool_choice="auto")
                msg = resp.choices[0].message
                print(f"[round {turn}] finish_reason={resp.choices[0].finish_reason} content={msg.content!r}")
                if not msg.tool_calls:
                    print("\nAgent >", msg.content)
                    return
                messages.append(assistant_to_dict(msg))
                for tc in msg.tool_calls:
                    try:
                        args = json.loads(tc.function.arguments or "{}")
                    except json.JSONDecodeError:
                        messages.append({"role": "tool", "tool_call_id": tc.id, "content": "参数不是合法 JSON，请修正后重试。"})
                        continue
                    ok, text = await toolbox.call(tc.function.name, args)
                    print(f"  -> {tc.function.name}({args}) ok={ok}")
                    print(f"     <- {text[:180]}")
                    messages.append({"role": "tool", "tool_call_id": tc.id, "content": text})
            print("Agent > 处理轮数过多，已转人工。")


if __name__ == "__main__":
    asyncio.run(main())
```

## 跑起来，看现象

```bash
python storage/db.py          # 建库 + 种子数据
python host/agent_host.py "订单 A1024 我要退 3000 元"
python host/agent_host.py "订单 A1025 我要退 199 元，原因是尺码不合适"
python host/agent_host.py "订单 B2048 我要退 258 元"
```

预期现象（措辞每次不同，结构一致）：

- A1024：`get_order` → `check_refund_policy` 返回 `need_manual_review=true` → 模型告诉你“需要人工审核，无法直接退款”，**没有调用** `create_refund`；
- A1025：`get_order` → `check_refund_policy` 返回 `allowed=true, need_manual_review=false` → 调 `create_refund` → 返回 `refund_id`，订单状态变成 `refunding`；
- B2048：`check_refund_policy` 返回 `allowed=false`，原因“生鲜商品不支持无理由退款”，不产生写入。

到这里，骨架通了。但你先别高兴太早，故意留着两个口子呢：

1. `get_order` 只按 `order_id` 查，谁都能查任意部门的订单——这就是 3.9 的“越权查询”反例；
2. `create_refund` 每次调用都生成新的 `refund_id`，同一句话跑两次就有两张退款单——这就是“重复提交”反例。

## 常见坑

**坑一：`ModuleNotFoundError: No module named 'domain'`。** 直接 `python server/mcp_server.py` 时，`sys.path[0]` 是 `server/` 目录，找不到项目根目录下的 `domain`。咱们在 `mcp_server.py` 开头手动把 `ROOT` 插进了 `sys.path`；你也可以用 `python -m server.mcp_server`，但 Host 里 `args=[脚本路径]` 的方式更省事，所以保留了这个兜底。

**坑二：数据库路径跟着当前目录跑。** 用 `Path(__file__).resolve().parent.parent / "data"` 算绝对路径，别用相对路径 `./data/after_sales.db`，否则从不同目录启动 Host，Server 会连到不同的库。

**坑三：每次重启都 `force=True` 清库。** 别在 `mcp.run()` 之前调 `init_db(force=True)`，不然每次启动 Server 都把数据清空。`force=True` 只留在手动初始化时用。

**坑四：`create_refund` 的 `channel` 没做枚举校验。** 骨架里用了普通 `str`，模型可能传 `"wechat"` 这种不存在的值。最终版换成 `Literal["original", "balance", "manual"]`，schema 里带 enum，类型层面就拦住了。

**坑五：Host 里 `os.environ` 没把 `DEEPSEEK_API_KEY` 传全。** `StdioServerParameters(env={**os.environ})` 是把当前环境变量全量传给子进程，方便但也要注意：不要把你本机的无关敏感变量泄露给不该信任的第三方 Server。接第三方 Server 时，应该只传必要的环境变量。

## 本节小结

- 项目是“企业售后 MCP 服务”：SQLite 四张表（orders / refunds / review_tasks / audit_logs）、两类身份、6 个业务工具；演示主线是“A1024 退 3000 元 → 规则判定超阈值 → 提交人工审核 → 主管审批 → 生成退款单”。
- 结构按五块划分：storage 只管数据，domain/policy 是纯规则函数，domain/auth 与 service 管身份和业务，server 只做 MCP 协议适配，host 只做连接、循环、确认和聚合；domain 不 import mcp，host 不 import domain，SQL 只出现在 storage（和 domain service）里。
- 数据表设计的关键：每张业务表带 `tenant_id`/`department` 做隔离，写表带 `UNIQUE(tenant_id, idempotency_key)` 做幂等兜底，审核任务和退款单分开存。
- 3.8 的骨架故意留白：`get_order` 不校验归属、`create_refund` 不做幂等、`created_by` 写死 anonymous——正好对应 3.9 要修的两个反例。
