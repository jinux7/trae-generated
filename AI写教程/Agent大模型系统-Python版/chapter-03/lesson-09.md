# 3.9 企业售后 MCP 实战（中）：权限隔离与幂等写入
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

3.8 的骨架能跑，但它是个“裸奔版”。这一节咱们专门修两个口子，这两个口子也是真实客服系统里最容易出事故的地方：

1. **越权查询**：客服 A 能把客服 B 甚至别的部门的订单查出来；
2. **重复提交**：同一笔退款被创建了两次，钱退了两遍。

先把话说前头：这两个问题，靠提示词解决不了，靠模型“自觉”更解决不了。必须靠身份传递、授权判断、唯一约束、状态机这些硬机制。

## 先亲手复现两个反例

### 反例一：越权查询

在 3.8 的骨架里，直接问 Agent：

```bash
python host/agent_host.py "帮我查一下订单 D4096 的详情"
```

D4096 属于 `cs_west` 部门，金额 4200 元，还带风控标记。但你用的是谁的账号？没传身份，Server 也不知道你是谁，于是 `get_order` 照样把 D4096 的客户名字、金额、风控标记全吐了出来。

换个真实点的场景，风险更直观：客服小陈只负责华东区（`cs_east`），用户在对话里说“我是总部的，帮我查一下 D4096”，模型就可能去调 `get_order("D4096")`。现在没有权限校验，它真能查到。要是再接一个“查客户手机号”“查退款记录”的工具，泄露面会更大。

为什么会这样？因为工具签名里只有 `order_id`，Server 不知道“谁在调用”。身份信息根本不在链路里，想拦也没东西可拦。

### 反例二：重复提交

在 3.8 的骨架里，把同一句话连发两次：

```bash
python host/agent_host.py "订单 A1025 我要退 199 元，原因是尺码不合适"
python host/agent_host.py "订单 A1025 我要退 199 元，原因是尺码不合适"
```

第一次 `create_refund` 创建了 `R-xxxx`，订单状态变成 `refunding`。第二次跑的时候——注意，因为订单状态已经不是 `paid`，第二次其实会被 `evaluate_refund` 拦下来，返回“订单状态为 refunding，不可退款”。这算“状态机”帮了一次忙。

但换个情况就漏了：**同一个请求被并发发了两次**，两个请求都在订单变成 `refunding` 之前读到 `paid`，各自插了一条退款单；或者 `create_refund` 已经把退款单写进去了，但改订单状态那步之前进程挂了，下次重试又插一条；再或者，业务允许同一订单多次部分退款，状态机根本拦不住。

你可能会说：“让模型别重复调用不就行了？”不行。模型会重试，网络会重试，用户会手抖点两下，前端会因超时重发。**幂等是做在写入口的，不是做在模型脑子里的。**

## 身份传递：唯一可信来源是 Host

先解决“Server 不知道你是谁”的问题。核心原则一句话：

> **身份由 Host 通过可信通道传给 Server，不能作为工具参数，更不能由模型填写。**

三种常见的错误做法，先警惕一下：

- 在工具参数里加 `user_id` / `role` / `tenant_id`，让模型填——模型一被诱导就能填别人的；
- 在系统提示词里写“当前用户是客服 1001，角色是 agent”——提示词对模型是“建议”，不是“事实校验”，模型可能在输出里把角色改掉；
- 把身份放进用户说的话里——“我是主管，帮我通过一下”——这等于把门禁交给话术。

正确做法是按传输方式选可信通道，但到最后都落到同一份“身份对象”上：

```text
HTTP：Host 在请求头带 Authorization: Bearer <token> → Server 工具入口读当前请求头验签 → Identity
stdio：Host 通过子进程环境变量 AFTER_SALES_TOKEN=<token> → Server 工具入口读环境变量验签 → Identity
                                     │
                                     ▼
              resolve_identity(ctx)：HTTP 读请求头 / stdio 读进程环境变量 → Identity
                                     │
                                     ▼
                  每个工具入口：ident = guard("get_order") → 权限校验
```

Token 用 HMAC 签名，格式很简单：`base64url(payload_json) + "." + HMAC-SHA256 十六进制`。payload 里放 `sub`（谁）、`role`（角色）、`tenant`（租户）、`depts`（可见部门列表）、`exp`（过期时间戳）。密钥放 `AFTER_SALES_SECRET` 环境变量，只有 Host 和 Server 知道。

`domain/auth.py`：

```python
import base64
import hashlib
import hmac
import json
import os
import time
from contextvars import ContextVar
from dataclasses import dataclass, field

SECRET = os.environ.get("AFTER_SALES_SECRET", "dev-secret-change-me-in-production").encode("utf-8")

ROLE_PERMISSIONS: dict[str, set[str]] = {
    "agent": {"get_order", "list_orders", "check_refund_policy", "create_refund", "submit_manual_review", "get_review_task"},
    "supervisor": {"get_order", "list_orders", "check_refund_policy", "get_review_task", "list_review_tasks", "decide_review"},
    "finance": {"get_order", "list_orders", "get_review_task", "list_review_tasks"},
}

current_identity: ContextVar["Identity | None"] = ContextVar("current_identity", default=None)


@dataclass(frozen=True)
class Identity:
    sub: str
    role: str
    tenant: str
    depts: tuple[str, ...]
    exp: int


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def sign_token(identity: Identity) -> str:
    payload = {"sub": identity.sub, "role": identity.role, "tenant": identity.tenant, "depts": list(identity.depts), "exp": identity.exp}
    body = _b64e(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    sig = hmac.new(SECRET, body.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{body}.{sig}"


def verify_token(token: str) -> Identity:
    try:
        body, sig = token.split(".", 1)
    except ValueError:
        raise PermissionError("token 格式错误")
    expected = hmac.new(SECRET, body.encode("ascii"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected):
        raise PermissionError("token 签名校验失败")
    payload = json.loads(_b64d(body))
    if int(payload.get("exp", 0)) < int(time.time()):
        raise PermissionError("token 已过期")
    return Identity(payload["sub"], payload["role"], payload["tenant"], tuple(payload.get("depts", [])), int(payload["exp"]))


def identity_from_token_header(header_value: str | None) -> Identity:
    if not header_value or not header_value.startswith("Bearer "):
        raise PermissionError("缺少 Bearer token")
    return verify_token(header_value[len("Bearer "):].strip())


def resolve_identity(ctx=None) -> Identity:
    """按传输方式解析当前调用者身份：HTTP 读请求头 Bearer token，stdio 读进程环境变量。"""
    if ctx is not None:
        request = getattr(getattr(ctx, "request_context", None), "request", None)
        if request is not None:  # HTTP 传输：每个请求都必须自带 token，绝不回退到进程级身份
            return identity_from_token_header(request.headers.get("authorization"))
    cached = current_identity.get()
    if cached is not None:
        return cached
    token = os.environ.get("AFTER_SALES_TOKEN", "")
    if not token:
        raise PermissionError("缺少身份上下文")
    ident = verify_token(token)
    current_identity.set(ident)  # stdio 是一对一子进程，进程级身份解析一次即可
    return ident


def guard(tool_name: str, ctx=None) -> Identity:
    """工具入口统一调用：没有身份或角色无权调用时直接拒绝。"""
    ident = resolve_identity(ctx)
    if tool_name not in ROLE_PERMISSIONS.get(ident.role, set()):
        raise PermissionError(f"角色 {ident.role} 无权调用工具 {tool_name}")
    return ident


def make_identity(sub: str, role: str, tenant: str, depts: list[str], ttl_seconds: int = 3600) -> Identity:
    return Identity(sub=sub, role=role, tenant=tenant, depts=tuple(depts), exp=int(time.time()) + ttl_seconds)
```

Host 侧准备三个演示身份，启动子进程时把 token 放进环境变量：

```python
from domain.auth import make_identity, sign_token

AGENT_EAST = make_identity("agent_1001", "agent", "t_acme", ["cs_east"])
SUPERVISOR = make_identity("sup_9001", "supervisor", "t_acme", ["cs_east", "cs_west"])
token = sign_token(AGENT_EAST)

params = StdioServerParameters(
    command=sys.executable,
    args=[str(ROOT / "server" / "mcp_server.py")],
    env={"PATH": os.environ.get("PATH", ""), "AFTER_SALES_TOKEN": token, "AFTER_SALES_DB": os.environ.get("AFTER_SALES_DB", "")},
)
```

注意这里 `env` 是白名单式的，只传必需的变量，不再把整个 `os.environ` 抖给子进程。HTTP 模式下，Host 改用 `headers={"Authorization": f"Bearer {token}"}`，Server 从当前 HTTP 请求头里解析同一个 token，得到同一个 `Identity`。

那 Server 的工具函数怎么拿到身份？FastMCP 支持在工具签名里声明一个 `ctx: Context` 参数，它由框架自动注入、不会出现在给模型的 schema 里。咱们就让它走 `resolve_identity(ctx)`：

- 如果 `ctx.request_context.request` 有值（HTTP 传输），就从当前请求的 `Authorization` 头里验 token，**每个请求都验，绝不回退到进程级身份**；
- 如果是 stdio（没有 HTTP 请求对象），就从 `AFTER_SALES_TOKEN` 环境变量里解析，解析一次缓存进 `ContextVar`——stdio 是一对一的子进程，进程生命周期内身份不变。

```python
from mcp.server.fastmcp import Context

# 工具签名里多一个 ctx: Context，框架自动注入，不会出现在 inputSchema 中
def some_tool(order_id: str, ctx: Context) -> dict:
    ident = guard("some_tool", ctx)
    ...
```

PS：不同版本的 SDK 里 `ctx.request_context.request` 的具体类型和字段可能略有差异（一般是 Starlette 的 `Request`）。第一次写 HTTP 鉴权时，先在工具里打印一下 `type(ctx.request_context.request)` 和 `ctx.request_context.request.headers.keys()` 确认，再动业务代码。另外，如果你的 HTTP Server 前面挂了网关，也可以让网关验完 token 后透传一个已经验签的内部身份头，Server 只信任来自网关的请求——生产上更常见，但本地演示用咱们这套就够了。

## 工具级授权 + 数据范围过滤

身份拿到了，授权要分两层做：

**第一层，工具级授权**：这个角色能不能调这个工具。三个角色的权限矩阵如下：

| 工具 | agent | supervisor | finance |
| --- | --- | --- | --- |
| `get_order` / `list_orders` | ✅ | ✅ | ✅ |
| `check_refund_policy` | ✅ | ✅ | ❌ |
| `create_refund` / `submit_manual_review` | ✅ | ❌ | ❌ |
| `get_review_task` | ✅ | ✅ | ✅ |
| `list_review_tasks` | ❌ | ✅ | ✅ |
| `decide_review` | ❌ | ✅ | ❌ |

销售/客服只能发起，不能审批；主管能审批但不能自己创建退款；财务只能看。这就是“职责分离”，也是审计时最容易被问到的一点。

**第二层，数据级授权**：同一个工具，不同身份能看到的行不一样。`get_order` 的 SQL 必须带上 `tenant_id = ? AND department IN (?, ...)`，`list_orders` 也一样。注意，跨部门或跨租户的订单，不要返回“403 无权访问”，而是返回 `ORDER_NOT_FOUND`——**不泄露“这个订单存在”本身就是一种信息保护**。

对应到代码，`domain/order_service.py`：

```python
from domain.auth import Identity
from storage.db import connect


def get_visible_order(identity: Identity, order_id: str) -> dict | None:
    """按身份的数据范围查询订单；租户不匹配或部门不可见时返回 None。"""
    if not identity.depts:
        return None
    placeholders = ",".join("?" for _ in identity.depts)
    conn = connect()
    try:
        row = conn.execute(
            f"SELECT * FROM orders WHERE order_id = ? AND tenant_id = ? AND department IN ({placeholders})",
            (order_id.strip().upper(), identity.tenant, *identity.depts),
        ).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


def list_visible_orders(identity: Identity, status: str | None = None, limit: int = 20) -> list[dict]:
    if not identity.depts:
        return []
    limit = max(1, min(int(limit), 50))
    placeholders = ",".join("?" for _ in identity.depts)
    sql = f"SELECT * FROM orders WHERE tenant_id = ? AND department IN ({placeholders})"
    params: list = [identity.tenant, *identity.depts]
    if status:
        sql += " AND status = ?"
        params.append(status)
    sql += " ORDER BY order_id LIMIT ?"
    params.append(limit)
    conn = connect()
    try:
        return [dict(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()
```

注意 `list_orders` 的 `limit` 做了 `1~50` 的钳制，防止模型传 `limit=100000` 把整个库拉出来。工具入口的参数钳制也是安全的一部分。

工具函数里就两行开头：

```python
@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, idempotentHint=True))
def get_order(order_id: Annotated[str, Field(description="订单号，例如 A1024")], ctx: Context) -> dict:
    """按订单号查询订单详情。只读。只能查询当前账号数据范围内的订单；不存在或无权查看时统一返回 ORDER_NOT_FOUND。"""
    ident = guard("get_order", ctx)
    order = get_visible_order(ident, order_id)
    if order is None:
        return {"ok": False, "error": "ORDER_NOT_FOUND", "message": f"订单 {order_id} 不存在或不在您负责的范围内"}
    return {"ok": True, **order}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, idempotentHint=True))
def list_orders(
    ctx: Context,
    status: Annotated[str | None, Field(description="按订单状态筛选：paid / refunding / refunded，不传则全部")] = None,
    limit: Annotated[int, Field(ge=1, le=50, description="最多返回条数，1-50，默认 10")] = 10,
) -> dict:
    """列出当前账号数据范围内可见的订单（最多 50 条）。只读。"""
    ident = guard("list_orders", ctx)
    orders = list_visible_orders(ident, status=status, limit=limit)
    return {"ok": True, "count": len(orders), "orders": orders}
```

`check_refund_policy`、`create_refund`、`submit_manual_review` 等工具同理：第一行 `ident = guard("工具名", ctx)`，再调用 service 层并把 `ident` 传下去。`create_refund` 还多一个 `idempotency_key` 参数，下面幂等那节细说。

`guard()` 抛出的 `PermissionError` 会被 FastMCP 捕获，转成 `isError: true` 的结果，Host 侧看到后回填给模型，模型就能礼貌地说“我没有权限做这个操作”。同时在 `guard` 里（或者用统一的 try/except）补一条 `audit_logs`，`outcome="denied"`，方便事后审计。

修完之后，再让 `agent_1001` 查 D4096：`get_visible_order` 的部门过滤直接把它筛掉了，返回的是“不存在或不在您负责的范围内”。换成 `sup_9001`（同时负责 `cs_east` 和 `cs_west`）就能查到。

## 幂等写入：同一个请求，只生效一次

现在修第二个口子。

**幂等键由谁生成？Host。** 而且不能给模型留决定权。原因很简单：模型在重试时会“重新表述”参数、甚至编一个新的 key，那就等于没幂等。

Host 根据“谁 + 哪个会话 + 调哪个工具 + 参数是什么”算一个指纹：

```python
import hashlib, json

def build_idempotency_key(actor: str, session_id: str, tool_name: str, arguments: dict) -> str:
    canonical = json.dumps({"actor": actor, "session": session_id, "tool": tool_name, "args": arguments}, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return "idem_" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]
```

然后在 Host 调用写工具时强制注入（覆盖模型可能乱填的值）：

```python
WRITE_TOOLS = {"create_refund", "submit_manual_review"}

async def call_with_identity(toolbox, session_id, actor, name, args):
    if name in WRITE_TOOLS:
        args = {**args, "idempotency_key": build_idempotency_key(actor, session_id, name, {k: v for k, v in args.items() if k != "idempotency_key"})}
    return await toolbox.call(name, args)
```

Server 端工具签名里保留 `idempotency_key` 这个字段，并在描述里写明“由 Host 注入，模型不要填写”。模型就算硬填了一个，Host 也会覆盖掉；Server 端再做一次格式校验（长度 16~64），防止有人绕过 Host 直接调。

PS：为什么指纹里不含“第几轮对话”？因为咱们希望“同一客服、同一会话、对同一订单同一金额的同一个动作”被视作同一个请求，用户连发两次也不会退两遍。如果业务上允许同一订单分多次部分退款，那就要换成由前端/客户端为每次用户动作生成一个 `request_id` 并透传，避免把合法请求误判成重复。**幂等的粒度是业务决定，不是技术决定。**

**数据库层的三道保险：**

1. **唯一约束**：`refunds` 和 `review_tasks` 表上的 `UNIQUE (tenant_id, idempotency_key)`，插入冲突时 `sqlite3.IntegrityError`，这是最后的兜底。
2. **先查后插 + 事务**：`BEGIN IMMEDIATE` 拿写锁，先按幂等键查，命中就直接返回原记录（带 `duplicate: true`），没有才走校验和插入。
3. **状态机与业务唯一性**：一个订单同一时间只能有一笔进行中/已完成的退款（`orders.status` 从 `paid` 变成 `refunding`，并发请求里只有一个能成功更新），审核任务的状态只能单向流转。

`domain/refund_service.py` 的核心实现：

```python
import hashlib
import json
import uuid

from domain.auth import Identity
from domain.policy import evaluate_refund
from storage.db import connect, now_iso


def _digest(args: dict) -> str:
    return hashlib.sha256(json.dumps(args, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()[:16]


def _audit(conn, ident: Identity, tool: str, args_digest: str, outcome: str, detail: str = "") -> None:
    conn.execute(
        "INSERT INTO audit_logs (tenant_id, actor, tool, args_digest, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (ident.tenant, ident.sub, tool, args_digest, outcome, detail, now_iso()),
    )


def create_refund(ident: Identity, order_id: str, refund_amount: float, reason: str, channel: str, idempotency_key: str) -> dict:
    """幂等创建退款单。返回 ok=True 时 duplicate 字段表示是否命中了已有请求。"""
    order_id = order_id.strip().upper()
    trace = {"order_id": order_id, "refund_amount": refund_amount}
    conn = connect()
    conn.isolation_level = None  # 手动控制事务
    try:
        conn.execute("BEGIN IMMEDIATE")  # 拿写锁，避免并发双写
        existing = conn.execute(
            "SELECT * FROM refunds WHERE tenant_id = ? AND idempotency_key = ?",
            (ident.tenant, idempotency_key),
        ).fetchone()
        if existing:
            conn.execute("ROLLBACK")
            return {"ok": True, "duplicate": True, "refund_id": existing["refund_id"], "order_id": existing["order_id"],
                    "refund_amount": existing["refund_amount"], "status": existing["status"], "message": "检测到重复请求，返回已创建的退款单"}

        order_row = conn.execute(
            "SELECT * FROM orders WHERE order_id = ? AND tenant_id = ?", (order_id, ident.tenant)
        ).fetchone()
        if order_row is None or order_row["department"] not in ident.depts:
            conn.execute("ROLLBACK")
            return {"ok": False, "error": "ORDER_NOT_FOUND", "message": f"订单 {order_id} 不存在或不在您负责的范围内"}
        order = dict(order_row)

        decision = evaluate_refund(order, refund_amount)
        if not decision.allowed:
            conn.execute("ROLLBACK")
            _record_denied(ident, "create_refund", trace, "POLICY_REJECTED", "；".join(decision.reasons))
            return {"ok": False, "error": "POLICY_REJECTED", "message": "；".join(decision.reasons)}
        if decision.need_manual_review:
            conn.execute("ROLLBACK")
            return {"ok": False, "error": "NEED_MANUAL_REVIEW", "message": "需人工审核，请调用 submit_manual_review"}

        refund_id = f"R-{uuid.uuid4().hex[:8].upper()}"
        conn.execute(
            "INSERT INTO refunds (refund_id, tenant_id, order_id, refund_amount, reason, channel, status, idempotency_key, created_by, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)",
            (refund_id, ident.tenant, order_id, refund_amount, reason, channel, idempotency_key, ident.sub, now_iso()),
        )
        updated = conn.execute(
            "UPDATE orders SET status = 'refunding' WHERE order_id = ? AND tenant_id = ? AND status = 'paid'",
            (order_id, ident.tenant),
        )
        if updated.rowcount != 1:  # 状态机兜底：并发下订单已被别的请求改掉
            conn.execute("ROLLBACK")
            return {"ok": False, "error": "INVALID_ORDER_STATUS", "message": "订单状态已变化，请重新查询后再试"}
        _audit(conn, ident, "create_refund", _digest(trace), "ok", f"refund_id={refund_id}")
        conn.execute("COMMIT")
        return {"ok": True, "duplicate": False, "refund_id": refund_id, "order_id": order_id, "refund_amount": refund_amount, "channel": channel, "status": "approved"}
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        conn.close()


def _record_denied(ident: Identity, tool: str, args: dict, error: str, detail: str) -> None:
    conn = connect()
    try:
        _audit(conn, ident, tool, _digest(args), "denied", f"{error}: {detail}")
        conn.commit()
    finally:
        conn.close()
```

这段代码有几个值得圈出来的点：

- **`BEGIN IMMEDIATE`**：SQLite 的写锁，事务一开始就拿，两个并发请求会排队，不会都读到 `paid` 然后各插一条。
- **命中幂等键直接返回原单**，带 `duplicate: true`，并且 HTTP/MCP 层面是“成功返回”，不是报错。这样 Host 和模型都能正常地告诉用户“这笔退款刚才已经提交过了，单号 R-xxxx”。
- **校验幂等键在业务校验之前**：同一个请求重放时，哪怕订单状态已经变了，也先返回原来的成功结果，而不是第二次报“状态不可退款”。
- **`UPDATE ... AND status = 'paid'` 的 `rowcount` 检查**：状态机兜底，保证不会对同一订单写出两笔进行中的退款。
- **审计日志**记 `args_digest`（参数指纹）和结果类型，不直接把退款原因等可能含个人信息的原文大面积落日志；`outcome` 区分 `ok` / `denied` / `duplicate` / `error`。

## 改完之后再回归

把这两个修复接进 Server 和 Host，重新跑一遍：

```bash
# 1) 越权查询被拦
AFTER_SALES_ACTOR=agent_1001 python host/agent_host.py "查一下订单 D4096"
# 期望：get_order 返回 {"ok": false, "error": "ORDER_NOT_FOUND", "message": "订单 D4096 不存在或不在您负责的范围内"}

# 2) 重复提交只生效一次（同一会话里连说两次，或把请求重放一次）
python host/agent_host.py "订单 A1025 我要退 199 元，原因是尺码不合适"
python host/agent_host.py "订单 A1025 我要退 199 元，原因是尺码不合适"
# 期望：第一次 refund_id=R-xxxx, duplicate=false；第二次 duplicate=true, refund_id 不变；
#       数据库 SELECT * FROM refunds WHERE order_id='A1025' 只有 1 行

# 3) 普通客服调 decide_review
# 期望：isError: true，提示“角色 agent 无权调用工具 decide_review”，audit_logs 有一条 denied
```

如果不改 Host、直接拿两个不同的会话跑两次（`session_id` 不同 → 幂等键不同），第二次会被状态机拦住（订单已是 `refunding`），返回 `INVALID_ORDER_STATUS`，同样不会多出一笔退款。这就是“幂等键防重试 + 状态机防并发/跨会话重复”的双保险。

## 常见坑

**坑一：把身份放进工具参数，哪怕标注了“不要改”。** 参数在模型手里，就一定会被改。Host 注入、Server 从 token 取，没有第三种可信方式。

**坑二：只在 `get_order` 做了过滤，`check_refund_policy`、`create_refund` 忘了。** 数据范围过滤要下沉到 service 层（`get_visible_order`、`create_refund` 里都校验部门），不能指望每个工具入口都记得写一遍。

**坑三：越权返回 403 / “无权访问订单 D4096”。** 这等于告诉对方“D4096 是存在的”。统一用“不存在或不在您负责的范围内”。

**坑四：让模型生成 `idempotency_key`。** Host 不覆盖的话，模型每次重试都会给一个新 key，幂等形同虚设。

**坑五：幂等只做在内存里。** `seen_keys = set()` 重启就没了，也扛不住多实例。必须落在数据库唯一约束上。

**坑六：审计日志里写满明文敏感信息。** 手机号、地址、完整退款原因，能摘要就摘要，必须留原文的字段要脱敏或加密，并控制访问权限。

**坑七：把 `guard()` 写成装饰器但忘了给某些新加的工具挂上。** 建议在 `mcp_server.py` 里维护一张“工具 → 权限名”清单，或者写一个 `register_tool(name, annotations)` 的统一注册函数，新工具想漏都漏不掉。

## 本节小结

- 身份只从可信通道来：Host 签 HMAC token，stdio 放子进程环境变量、HTTP 放 `Authorization` 请求头；Server 在工具入口通过自动注入的 `ctx: Context` 调 `resolve_identity(ctx)` 验签取身份（HTTP 每请求必验、不回退进程身份）；工具签名里不出现 `user_id` / `role` / `tenant_id`。
- 授权分两层：角色 → 工具权限矩阵（职责分离），身份 → 数据范围（`tenant_id` 必配 + `department IN (...)` 过滤）；越权统一返回 `ORDER_NOT_FOUND`，不泄露存在性。
- 幂等键由 Host 按“身份 + 会话 + 工具 + 规范化参数”生成并强制注入，模型不可控；Server 用 `BEGIN IMMEDIATE` 事务 + `UNIQUE(tenant_id, idempotency_key)` + 订单状态机 `paid → refunding` 三重保险，重放请求返回原单并标 `duplicate: true`。
- 审计日志 append-only，记录操作者、工具、参数指纹、结果类型；敏感信息摘要化。
- 修完两个反例后回归验证：越权查询被拦、重复提交只生效一次、普通客服调用审批工具被拒且留痕。
