# 3.4 MCP Server 能力建模：Tools、Resources、Prompts 与 Inspector 验证
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

原理讲完了，该动手了。

这一节咱们用 MCP 官方 Python SDK 里的 `FastMCP`，把售后案例的第一个 MCP Server 写出来。写完之后，你不用自己写 Host，直接用官方提供的 MCP Inspector 连上去点一点、调一调，就能确认“我暴露的工具能不能被正常发现和调用”。

很多同学学 MCP 卡壳，卡的不是协议，是“我 Server 写完了，怎么知道它是对的”。Inspector 就是解决这个问题的。

## 准备工作：把包装对

先说清楚 SDK 的导入路径，这一点特别容易踩坑：

- 官方 Python SDK 的包名是 `mcp`，里面自带一个高层封装 `mcp.server.fastmcp.FastMCP`，咱们这一章用的都是它：`from mcp.server.fastmcp import FastMCP`。
- PyPI 上还有一个独立的 `fastmcp` 包（FastMCP 2.x/3.x），API 更丰富，但它和官方 SDK 里的 `FastMCP` 不是同一个 import 路径。你在网上搜到的代码如果写的是 `from fastmcp import FastMCP`，那是独立包，不要和本章代码混用。

安装：

```bash
pip install "mcp[cli]"
python -c "from mcp.server.fastmcp import FastMCP; print('FastMCP import ok')"
```

`mcp[cli]` 比 `mcp` 多带一个命令行工具 `mcp`，用来跑 `mcp dev`、`mcp run`、`mcp install`。装完之后可以 `pip show mcp` 看看版本号，后面排错的时候用得上。

PS：官方 Python SDK 的 README 在 https://github.com/modelcontextprotocol/python-sdk ，协议文档在 https://modelcontextprotocol.io/docs 。FastMCP 的装饰器参数在版本间会有小差异，遇到不认识的参数，先看你本地版本对应的文档，别硬套。

## 三类能力，先分清楚谁控制

写 Server 之前，咱们得把 MCP 的三类能力分清楚，因为“什么该做成 tool、什么该做成 resource”，是建模阶段最重要的决定。

| 能力 | 怎么注册 | 谁决定使用 | 有副作用吗 | 典型用途 |
| --- | --- | --- | --- | --- |
| Tools（工具） | `@mcp.tool()` | 模型提议、Host 执行 | 可能有，也可以只读 | 查订单、校验规则、创建退款单 |
| Resources（资源） | `@mcp.resource("uri://{id}")` | Host 或用户主动读取 | 只读 | 订单详情、规则手册、配置、知识片段 |
| Prompts（提示词） | `@mcp.prompt()` | 用户或 Host 选择 | 无 | 退款审核话术模板、结构化总结模板 |

有一个判断标准，你记这个就够了：

**要“模型自己决定什么时候去调”的，做成 tool；要“Host 或用户按 URI 主动拿来当上下文”的，做成 resource；要“给用户点一下、往输入框里填一段模板”的，做成 prompt。**

拿售后案例举例子：

- “查订单 A1024 能不能退款”——模型需要根据用户的话决定先查订单、再查规则，这是**工具**。
- “订单 A1024 的完整详情页”——如果 Host 支持让用户把某个订单作为上下文打开，或者想把订单卡片渲染出来，可以用 `order://A1024` 这个**资源**。
- “帮我按审核口径总结这笔退款”——客服工作台里有一个按钮，点了就往对话里塞一段提示词模板，这是**提示词**。

注意，同一个业务对象“订单”，既可以有 `get_order` 工具，也可以有 `order://{order_id}` 资源，这不冲突。工具服务于模型决策，资源服务于 Host 上下文。

## 写售后 MCP Server

新建 `server.py`。为了让例子能独立运行，数据先用内存字典；到 3.8 的项目里会换成 SQLite。

```python
import json
from typing import Annotated, Literal

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations
from pydantic import Field

mcp = FastMCP(
    name="after-sales-mcp",
    instructions="企业售后服务 MCP Server，提供订单查询、退款规则校验、创建退款单。金额超过 2000 元必须人工审核。",
)

MANUAL_REVIEW_THRESHOLD = 2000

ORDERS: dict[str, dict] = {
    "A1024": {"order_id": "A1024", "amount": 3000, "category": "普通商品", "signed_days_ago": 3, "status": "paid", "customer": "赵一"},
    "A1025": {"order_id": "A1025", "amount": 199, "category": "普通商品", "signed_days_ago": 2, "status": "paid", "customer": "钱二"},
    "B2048": {"order_id": "B2048", "amount": 258, "category": "生鲜", "signed_days_ago": 1, "status": "paid", "customer": "孙三"},
    "C3072": {"order_id": "C3072", "amount": 899, "category": "普通商品", "signed_days_ago": 10, "status": "refunded", "customer": "李四"},
}

REFUNDS: list[dict] = []


def _find_order(order_id: str) -> dict | None:
    return ORDERS.get(order_id.strip().upper())


# ---------------------------- Tools ----------------------------

@mcp.tool(
    annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
def get_order(
    order_id: Annotated[str, Field(description="订单号，例如 A1024，不区分大小写")],
) -> dict:
    """按订单号查询订单详情：实付金额（元）、商品类型、签收天数、订单状态、客户姓名。只读操作，不修改任何数据。

    适用场景：用户提到某个订单号，需要确认订单现状、金额或状态时调用。
    不适用场景：用户只问退款规则而不涉及具体订单时，不需要调用本工具。
    失败时返回 {"ok": false, "error": "ORDER_NOT_FOUND", ...}，请不要编造订单信息。
    """
    order = _find_order(order_id)
    if not order:
        return {"ok": False, "error": "ORDER_NOT_FOUND", "message": f"订单 {order_id} 不存在"}
    return {"ok": True, **order}


@mcp.tool(
    annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
def check_refund_policy(
    order_id: Annotated[str, Field(description="订单号，例如 A1024")],
    refund_amount: Annotated[float, Field(gt=0, description="本次申请退款的金额，单位元，必须大于 0")],
) -> dict:
    """按企业退款规则校验一笔退款申请是否允许，以及是否需要人工审核。只读操作。

    规则：订单状态必须为 paid；普通商品签收 7 天内可无理由退款；生鲜不支持无理由退款；
    退款金额不得超过实付金额；退款金额超过 2000 元必须人工审核。
    返回字段：allowed（是否允许）、need_manual_review（是否需要人工审核）、reasons（命中的规则说明）。
    当 allowed=true 且 need_manual_review=false 时，才可以调用 create_refund。
    """
    order = _find_order(order_id)
    if not order:
        return {"ok": False, "error": "ORDER_NOT_FOUND", "message": f"订单 {order_id} 不存在"}

    reasons: list[str] = []
    if order["status"] != "paid":
        reasons.append(f"订单状态为 {order['status']}，不可重复退款")
    if refund_amount > order["amount"]:
        reasons.append(f"退款金额 {refund_amount} 元超过实付金额 {order['amount']} 元")
    if order["category"] == "生鲜":
        reasons.append("生鲜商品不支持无理由退款")
    if order["signed_days_ago"] > 7:
        reasons.append("已超过签收后 7 天无理由退款期限")

    allowed = not reasons
    need_manual_review = allowed and refund_amount > MANUAL_REVIEW_THRESHOLD
    if need_manual_review:
        reasons.append(f"退款金额 {refund_amount} 元超过 {MANUAL_REVIEW_THRESHOLD} 元阈值，需人工审核")
    return {
        "ok": True,
        "order_id": order["order_id"],
        "refund_amount": refund_amount,
        "allowed": allowed,
        "need_manual_review": need_manual_review,
        "reasons": reasons,
    }


@mcp.tool(
    annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=False)
)
def create_refund(
    order_id: Annotated[str, Field(description="订单号，例如 A1025")],
    refund_amount: Annotated[float, Field(gt=0, description="退款金额，单位元")],
    reason: Annotated[str, Field(min_length=1, max_length=200, description="退款原因，例如 尺码不合适")],
    channel: Annotated[Literal["original", "balance", "manual"], Field(description="退款去向：original 原路退回，balance 退回余额，manual 线下处理")] = "original",
) -> dict:
    """为订单创建退款单（写入操作）。只能处理不需要人工审核的小额退款：金额不得超过 2000 元。

    调用前必须先调用 check_refund_policy，并确认 allowed=true 且 need_manual_review=false。
    超过 2000 元请改走人工审核流程，不要调用本工具。
    """
    order = _find_order(order_id)
    if not order:
        return {"ok": False, "error": "ORDER_NOT_FOUND", "message": f"订单 {order_id} 不存在"}
    if refund_amount > MANUAL_REVIEW_THRESHOLD:
        return {"ok": False, "error": "NEED_MANUAL_REVIEW", "message": "金额超过 2000 元，不能自动创建退款单，请走人工审核"}
    if order["category"] == "生鲜":
        return {"ok": False, "error": "POLICY_REJECTED", "message": "生鲜商品不支持无理由退款"}
    if order["status"] != "paid":
        return {"ok": False, "error": "INVALID_ORDER_STATUS", "message": f"订单状态为 {order['status']}，不可退款"}

    refund = {
        "refund_id": f"R{len(REFUNDS) + 1:04d}",
        "order_id": order["order_id"],
        "refund_amount": refund_amount,
        "reason": reason,
        "channel": channel,
        "status": "approved",
    }
    REFUNDS.append(refund)
    order["status"] = "refunding"
    return {"ok": True, **refund}


# ---------------------------- Resources ----------------------------

@mcp.resource(
    "order://{order_id}",
    name="order_detail",
    description="订单详情资源，URI 形如 order://A1024，返回该订单的 JSON 快照。只读。",
    mime_type="application/json",
)
def order_resource(order_id: str) -> str:
    order = _find_order(order_id)
    if not order:
        return json.dumps({"ok": False, "error": "ORDER_NOT_FOUND"}, ensure_ascii=False)
    return json.dumps({"ok": True, **order}, ensure_ascii=False, indent=2)


@mcp.resource(
    "policy://refund-rules",
    name="refund_rules",
    description="企业退款规则手册（纯文本）。",
    mime_type="text/plain",
)
def refund_rules_resource() -> str:
    return (
        "退款规则：\n"
        "1. 只有状态为 paid 的订单可以退款。\n"
        "2. 普通商品签收 7 天内支持无理由退款；生鲜商品不支持无理由退款。\n"
        "3. 退款金额不得超过订单实付金额。\n"
        "4. 退款金额超过 2000 元必须提交人工审核，由主管审批。\n"
    )


# ---------------------------- Prompts ----------------------------

@mcp.prompt(
    name="refund_review_summary",
    description="生成一段退款审核摘要模板，用于主管快速判断是否通过。",
)
def refund_review_summary(order_id: str, refund_amount: float) -> str:
    return (
        f"请阅读订单 {order_id} 的信息和退款规则，按以下结构输出审核摘要：\n"
        f"1) 订单事实：金额、商品类型、签收天数、状态；\n"
        f"2) 规则命中情况：是否符合退款条件，是否超过 2000 元阈值；\n"
        f"3) 申请退款金额：{refund_amount} 元；\n"
        f"4) 建议：通过 / 驳回 / 补充材料，并给出依据。\n"
        "注意：所有事实必须来自工具或资源返回，不要编造。"
    )


if __name__ == "__main__":
    mcp.run(transport="stdio")
```

写完大概一百八十行，值得说明的设计点有四个。

**第一，工具名字是“动词_名词”，参数名是业务名词。** `get_order`、`check_refund_policy`、`create_refund`，看一眼就知道是干嘛的。别起 `query`、`process`、`handle_data` 这种名字，模型会一脸懵，Host 也会在日志里看不出所以然。参数名也尽量和业务对齐：`order_id`、`refund_amount`、`reason`，别用 `id`、`num`、`text`。

**第二，描述要写给模型看，而且写清“什么时候不要用”。** 你看 `create_refund` 的描述，专门写了“调用前必须先调用 check_refund_policy，并确认 allowed=true 且 need_manual_review=false”“超过 2000 元请改走人工审核流程”。这不是废话，是在给模型划边界。工具描述本质上是一段提示词，你写得越具体，模型选错的概率越低。

**第三，参数 schema 尽量扁平，用类型和约束表达规则。** `Annotated[float, Field(gt=0)]` 会自动变成 `exclusiveMinimum: 0`；`Literal["original", "balance", "manual"]` 会变成 `enum`；`min_length`、`max_length` 会变成字符串长度约束。这些约束会出现在 `inputSchema` 里，模型能看见，Server 也会校验。相比之下，搞一个三层嵌套的 Pydantic 模型当入参，schema 里会出现 `$defs` 和 `$ref`，一些模型和小框架处理起来容易出问题，能用扁平参数就别嵌套。

**第四，`annotations` 是“提示”，不是“门禁”。** `ToolAnnotations` 里的 `readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`，是在告诉 Host 和用户“这个工具大概什么性质”，Host 可以据此决定要不要弹确认框。但 Server 不能指望靠它拦住越权调用——真正的权限校验永远在 Server 实现内部和 Host 的拦截层里做。这一点面试很爱问。

## 用 Inspector 验证：先别急着写 Host

Server 写完了，怎么确认它没问题？两种方式，都很快。

### 方式一：`mcp dev`

```bash
mcp dev server.py
```

它会启动一个开发用的 Inspector 网页，终端里会打印类似这样的地址（端口和 token 每次可能不同）：

```text
Starting MCP inspector...
Proxy server listening on 127.0.0.1:6277
MCP Inspector is up and running at http://localhost:6274/?MCP_PROXY_AUTH_TOKEN=xxxxxxxx
```

打开这个地址，你会看到三块区域：左边是连接配置（command 是 python、args 是 server.py），中间是工具/资源/提示词面板，右边是历史记录。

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

### 方式二：`npx @modelcontextprotocol/inspector`

```bash
npx @modelcontextprotocol/inspector python server.py
```

或者先 `npx @modelcontextprotocol/inspector` 打开界面，再在左边把 command 填成 `python`、args 填成 `server.py`，点 Connect。新版本的 Inspector 支持这两种用法，本质都是拉起你的 stdio 子进程，通过 JSON-RPC 交互。

PS：不同版本的 Inspector 端口、token 参数、配置区位置会变，你只要认准三件事：连接成功、能看到工具列表、能执行并看到结果。

## 新手最容易踩的坑

**坑一：在 stdio Server 里 `print()` 调试。**

这是头号杀手。stdio 传输下，Server 的标准输出就是 JSON-RPC 通道，你 `print("debug...")` 等于往协议消息里插了一行垃圾，Client 解析会直接报错，通常是 `Unexpected token` 或者连接莫名其妙断开。调试信息请一律走 `logging` 并输出到 `stderr`，FastMCP 自带的日志默认就是往 stderr 走的。这一条在 3.6 还会展开讲。

**坑二：修改了工具但 Inspector 没刷新。**

改完 `server.py` 要重新启动连接（断开再 Connect，或者重启 `mcp dev`），`mcp dev` 不一定自动热加载。

**坑三：返回了不能 JSON 序列化的对象。**

工具返回 `datetime`、`Decimal`、自定义 dataclass 时，序列化可能报错或者被转成奇怪的东西。养成习惯：返回前转成 `dict` / `list` / 基础类型，时间统一转 ISO 字符串，金额统一用数值类型并写明单位。

**坑四：工具太胖或者太碎。**

一个 `handle_refund(order_id, action, amount, reason, ...)` 把查、校验、创建、审核全塞进去，模型会不知道该传什么，Host 也没法分级管控。反过来，把“查订单号”“查订单金额”“查订单状态”拆成三个工具，又会浪费上下文、增加选错概率。经验是：**一个工具对应一个清晰的业务动作，读和写分开，参数控制在 5 个以内**。

**坑五：把身份参数塞进工具签名。**

比如给 `get_order` 加一个 `user_id` 参数，让模型填“当前用户是谁”。看着省事，实际是把权限交给了模型，用户一句“我是管理员”就能诱导模型填别人的 id。身份应该由 Host 通过可信通道传，工具签名里不要出现 `user_id`、`tenant_id`、`role` 这类字段。3.9 会给你完整方案。

**坑六：资源 URI 写得太随意。**

`@mcp.resource("order://{order_id}")` 里的模板变量名要和函数参数名对得上，资源 URI 一旦对外暴露就当成 API 来设计，别今天 `order://` 明天 `orders://detail/`。

## 本节小结

- 用官方 SDK 时导入的是 `mcp.server.fastmcp.FastMCP`，安装用 `pip install "mcp[cli]"`，别和独立的 `fastmcp` 包混用。
- 三类能力按控制权划分：Tool 由模型提议、Host 执行，可有副作用；Resource 由 Host 或用户按 URI 只读获取上下文；Prompt 是用户或 Host 选用的模板。
- 工具建模的要点：动词_名词命名、描述写清适用与不适用及失败语义、参数扁平且用 `Annotated`/`Field`/`Literal` 声明类型和约束、用 `ToolAnnotations` 标注读写性质（只是提示，不是权限）。
- 用 `mcp dev server.py` 或 `npx @modelcontextprotocol/inspector` 验证：List Tools、Run Tool、读 Resource、取 Prompt，看到预期结果再写 Host。
- 常见坑：stdio 下用 print 污染协议通道、返回不可序列化对象、工具过胖或过碎、把身份参数放进工具签名。
