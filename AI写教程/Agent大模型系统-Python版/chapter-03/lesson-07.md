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

Server 端用 MCP 的 `annotations` 标注大致性质：

```python
from mcp.types import ToolAnnotations

@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True))
def create_refund(...): ...

@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, idempotentHint=False))
def decide_review(...): ...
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
   1. 计算参数哈希 args_hash = sha256(规范化 JSON)
   2. 生成 approval_id，记录 (tool_call_id, tool, args, args_hash, 过期时间)
   3. 不执行！回填 tool 消息：{"status":"pending_approval","approval_id":"...","summary":"给订单 A1024 退款 3000 元"}
        │
        ▼
模型只能对用户说：这笔退款需要您确认一下，确认单号 xxx
        │
        ▼
人工在 Host 界面（终端 / Web / MCP App）看到摘要，点同意
        │
        ▼
Host 校验：approval_id 存在、未过期、args_hash 与当前参数一致
        │
        ├─ 一致且同意 ──▶ 执行 tools/call(create_refund, 原参数) ──▶ 回填 tool 消息
        ├─ 拒绝 ─────────▶ 回填 {"status":"rejected_by_human"}，模型告知用户
        └─ 参数不一致 ───▶ 拒绝执行，要求重新确认
```

核心代码大概长这样（`approval.py`）：

```python
import hashlib
import json
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

APPROVAL_TTL_SECONDS = 300


def args_hash(tool_name: str, arguments: dict[str, Any]) -> str:
    canonical = json.dumps({"tool": tool_name, "args": arguments}, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


@dataclass
class PendingApproval:
    approval_id: str
    tool_call_id: str
    tool_name: str
    arguments: dict[str, Any]
    digest: str
    summary: str
    created_at: float = field(default_factory=time.time)
    status: str = "pending"


class ApprovalGate:
    def __init__(self, require_approval: set[str]):
        self.require_approval = require_approval
        self.pending: dict[str, PendingApproval] = {}

    def needs_approval(self, tool_name: str) -> bool:
        return tool_name in self.require_approval

    def create(self, tool_call_id: str, tool_name: str, arguments: dict[str, Any], summary: str) -> PendingApproval:
        p = PendingApproval(
            approval_id=f"C-{uuid.uuid4().hex[:8]}",
            tool_call_id=tool_call_id,
            tool_name=tool_name,
            arguments=arguments,
            digest=args_hash(tool_name, arguments),
            summary=summary,
        )
        self.pending[p.approval_id] = p
        return p

    def take(self, approval_id: str) -> PendingApproval | None:
        return self.pending.pop(approval_id, None)
```

在 Host 循环里，对每次工具调用做判断：

```python
REQUIRE_APPROVAL = {"create_refund", "submit_manual_review", "decide_review"}

async def handle_tool_call(tc, args, toolbox, gate):
    name = tc.function.name
    if gate.needs_approval(name):
        amount = args.get("refund_amount")
        summary = f"执行 {name}：订单 {args.get('order_id')}" + (f"，退款 {amount} 元" if amount else "")
        p = gate.create(tc.id, name, args, summary)
        return json.dumps(
            {"status": "pending_approval", "approval_id": p.approval_id, "summary": summary,
             "message": "该操作尚未执行，需要人工确认。请向用户说明确认事项，不要声称已经完成。"},
            ensure_ascii=False,
        )
    ok, text = await toolbox.call(name, args)
    return text
```

主流程里，当模型结束本轮、但还有未处理的确认单时：

```python
async def confirm_and_execute(p: PendingApproval, approved: bool, toolbox) -> str:
    if time.time() - p.created_at > APPROVAL_TTL_SECONDS:
        return json.dumps({"status": "expired", "message": "确认单已过期，请重新发起"}, ensure_ascii=False)
    if not approved:
        return json.dumps({"status": "rejected_by_human", "message": "人工已拒绝该操作"}, ensure_ascii=False)
    if args_hash(p.tool_name, p.arguments) != p.digest:
        raise RuntimeError("参数校验不一致，拒绝执行")  # 理论上不会走到，除非代码被改坏
    ok, text = await toolbox.call(p.tool_name, p.arguments)
    return text
```

终端 demo 里，`input("确认执行？[y/N]")` 就充当了人工确认界面；在真实产品里，这是前端弹窗、审核工单或者 MCP Apps 卡片。注意 `confirm_and_execute` 返回的文本要塞回 `messages` 里，作为原 `tool_call_id` 的 `tool` 消息，然后让模型继续生成——这样模型才知道“刚才那件事的结果是什么”。

PS：确认单只存在内存里是有风险的，Host 重启就丢了。项目里（3.10）我们会把确认单落库，并配合幂等键保证“确认后重放”安全。

## 长任务：提交审核，拿 task_id 回来

现在看第二个问题：审核要人来做，人不会在你发请求后的 200 毫秒内就点同意。

如果 `submit_manual_review` 是同步的——请求发出去，Server 一直等到主管审批完才返回——会发生什么？

- HTTP 连接挂几分钟，中间随便一个代理超时就断了；
- 模型循环卡在 `await call_tool` 上，用户界面转圈，什么也做不了；
- 连接断了重试一次，可能又提交了一个重复任务。

所以长任务的标准套路是：**提交即返回，返回凭证，后续查状态。**

咱们在 Server 里加两个工具（先给内存版，项目里会落库）：

```python
REVIEW_TASKS: dict[str, dict] = {}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True))
def submit_manual_review(
    order_id: Annotated[str, Field(description="订单号")],
    refund_amount: Annotated[float, Field(gt=0, description="申请退款金额，单位元")],
    reason: Annotated[str, Field(min_length=1, max_length=200, description="退款原因")],
) -> dict:
    """为超过 2000 元的大额退款提交人工审核任务。立即返回 task_id，不会等待审核完成。

    提交后请使用 get_review_task(task_id) 查询进度；不要把“已提交”当成“已通过”。
    """
    task_id = f"T-{len(REVIEW_TASKS) + 1:04d}"
    REVIEW_TASKS[task_id] = {
        "task_id": task_id,
        "order_id": order_id.upper(),
        "refund_amount": refund_amount,
        "reason": reason,
        "status": "queued",         # queued -> in_review -> approved / rejected / expired
        "submitter": "agent",
        "reviewer": None,
        "comment": None,
    }
    return {"ok": True, "task_id": task_id, "status": "queued", "message": "已提交人工审核，预计 1 个工作日内处理"}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True))
def get_review_task(task_id: Annotated[str, Field(description="submit_manual_review 返回的 task_id")]) -> dict:
    """查询人工审核任务的当前状态：queued、in_review、approved、rejected 或 expired。只读。"""
    task = REVIEW_TASKS.get(task_id)
    if not task:
        return {"ok": False, "error": "TASK_NOT_FOUND", "message": f"审核任务 {task_id} 不存在"}
    return {"ok": True, **task}
```

状态机是 `queued → in_review → approved | rejected`，另外加一个 `expired`（超过处理时限自动过期）。**状态只能单向流转**，这个校验写在 Server 里：`decide_review` 只能把 `queued`/`in_review` 改成 `approved`/`rejected`，已经 `approved` 的任务再点通过直接拒绝。

Host 侧怎么“等”？两种方式：

1. **模型驱动轮询**：模型拿到 `task_id` 后，每轮调一次 `get_review_task`。简单，但每次都要花模型调用，审核真等 10 分钟的话，要么模型不停地查，要么对话早就结束了。
2. **Host 侧定时轮询**：提交后，Host 自己在一个受控循环里查状态（带退避和上限），有结果了再把它作为 tool 消息回填，或者作为系统通知告诉用户“审核已通过”。更适合真实产品。

Host 侧轮询的骨架：

```python
import asyncio

async def wait_for_review(toolbox, task_id: str, max_wait: float = 30.0) -> dict:
    delays = [0.5, 1, 2, 4, 8]
    waited = 0.0
    for delay in delays:
        await asyncio.sleep(delay)
        waited += delay
        ok, text = await toolbox.call("get_review_task", {"task_id": task_id})
        task = json.loads(text)
        if task.get("status") in {"approved", "rejected", "expired"}:
            return task
        if waited >= max_wait:
            break
    return {"task_id": task_id, "status": "pending", "message": "审核仍在进行中，稍后可再次查询"}
```

注意 `max_wait` 到了就返回“仍在审核中”，**不要无限等**。还有，MCP 也支持 Server 主动推送（如 `notifications/message` 日志通知、进度通知），但各家 Host 的支持程度不一样，而且通知不好和某一次工具调用严格对应。比较稳的工程策略是：**轮询做基线，让绝对可用；通知做优化，能收到就更快。**

## MCP Apps：交互式确认界面，以及它不行的时候

前面说确认界面可以是终端、弹窗、审核工单。如果 Host 是一个支持富界面的客户端，还有一种更标准的做法：**MCP Apps**。

先把它当前的状态说清楚（这一点很重要，别被网上的文章带偏）：

- MCP Apps 是 MCP 的**官方扩展**，扩展标识是 `io.modelcontextprotocol/ui`（对应的 SEP 编号是 SEP-1865，稳定修订版本是 `2026-01-26`），不是 MCP 核心协议的一部分；
- 它的做法是：Server 把一个 HTML 页面作为 **UI Resource** 暴露出来，URI 用 `ui://` 开头，MIME 类型是 `text/html;profile=mcp-app`；然后在一个工具的 `_meta.ui.resourceUri` 里指向这个资源；
- 支持该扩展的 Host 在模型调用到这个工具时，会把 HTML 拉下来，放到一个**沙箱 iframe** 里渲染，并把这次工具调用的参数和结果推给页面（`ui/notifications/tool-input`、`ui/notifications/tool-result` 这类通知），页面通过 `postMessage` 上的 JSON-RPC 和 Host 通信，还可以反过来调用工具；
- 前端用 `@modelcontextprotocol/ext-apps` 这个 npm 包来连 Host；Python 侧目前在 SDK 里主要通过标准的 resource / tool `_meta` 来表达，不像 TS 那样有完整的前端包，视版本而定。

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

**但是，它是扩展，不是所有客户端都支持。** 终端里的 Host、很多开源聊天客户端、咱们自己用 Python 写的那个 `host.py`，都不会渲染 MCP Apps。所以你必须准备降级方案，而且降级方案本身得是“主路径”：

1. **工具结果永远带完整的纯文本摘要。** `content` 里必须有一段模型和纯文本 Host 都能读懂的话，比如“已提交审核任务 T-0001：订单 A1024，退款 3000 元，状态 queued”。界面只是把这段信息画得更好看，不是唯一的信息来源。
2. **结构化数据放 `structuredContent`。** 支持 UI 的 Host 会把结果推给页面渲染，不支持的 Host 至少还有文本。
3. **确认动作走 Host 自己的机制。** 前面那个 `ApprovalGate` 不依赖 MCP Apps：终端里 `input()`、Web 里弹窗、IM 里回复“确认”，都行。MCP Apps 只是确认 UI 的一种实现。
4. **业务约束不放在 UI 层。** 金额阈值、角色校验、状态机，统统在 Server 里，别指望“卡片上没这个按钮所以不会误操作”。

一句话总结：**MCP Apps 是锦上添花，确认与安全的地基在 Host 和 Server 里。**

## 常见坑

**坑一：把模型的话当人工确认。** 任何“用户已同意”“已获得授权”的模型自述都不算数，确认必须是 Host 捕获的真实人工操作。

**坑二：确认单不绑定参数。** 只确认“调用 create_refund”不确认金额和订单，等于没确认。

**坑三：确认后重放不幂等。** 人工点了两次“同意”、或者 Host 重启后重放确认单，可能创建两张退款单。确认单要有状态（pending/approved/rejected/consumed），执行侧要有幂等键。

**坑四：同步等审核。** 让 `tools/call` 挂着等人类审批，超时、重试、重复提交会一起来。

**坑五：轮询没有上限。** 一个 `while True: sleep(1)` 查任务状态，既烧钱又可能永远不退出。用退避 + 最大等待 + 超时后返回“仍在进行”。

**坑六：把 MCP Apps 当必需能力。** 你的测试环境没有支持 MCP Apps 的 Host，结果整个确认流程走不通。记住 UI 只是增强。

## 本节小结

- 工具按风险分为只读、写入、危险三级；`annotations` 只是提示，真正的拦截策略由 Host 维护，权限与业务约束在 Server 端兜底。
- 人工确认要绑定具体参数（参数哈希 + 一次性确认单 + 过期时间），确认动作必须来自 Host 捕获的真实人工操作，不能相信模型转述的“用户已同意”；确认结果作为原 `tool_call_id` 的 `tool` 消息回填，循环继续。
- 长任务拆成“提交 → 返回 `task_id` → 轮询/通知查状态”，服务端维护单向状态机；Host 侧轮询要带退避和最大等待，通知只做优化不做唯一依赖。
- MCP Apps 是 `io.modelcontextprotocol/ui` 扩展（`ui://` 资源、`text/html;profile=mcp-app`、工具的 `_meta.ui.resourceUri`、沙箱 iframe、`@modelcontextprotocol/ext-apps`），不是所有 Host 都支持；必须提供文本确认的降级路径，且安全约束不依赖 UI。
