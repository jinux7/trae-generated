# 4.5 Agent 结果校验：空结果、证据冲突与失败恢复
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

先看一段能让你血压升高的日志：

```text
[step 2] ACTION  apply_refund({"order_id": "A1024", "amount": 3000})
[step 2] OBSERVE {"ok": false, "error": "余额不足，退款失败"}
[step 3] FINAL   您好，订单 A1024 的退款已成功提交，预计 1-3 个工作日到账，祝您生活愉快～
```

工具明明白白说了“失败”，模型反手就告诉用户“已成功”。用户去 App 一查，毛都没有，然后来找你投诉。

类似的翻车还有一堆：查物流接口返回了空字符串，模型解读成“暂无物流信息，说明已签收”；知识库说“数码拆封不退”，订单接口显示“已拆封”，模型两边的字都看到了，最后和稀泥说“可以退”；模型调 `apply_refund` 时自己把金额从 3000 改成了 2900，因为它觉得“应该扣手续费”……

这些都不是模型的“恶意”，而是它的本性：**大语言模型只会把上下文里最顺的话接下去，它没有“接口是不是真的成功”这个概念。** 所以，校验和恢复必须是代码的活。

## 校验不是一句“检查一下”：四层校验器

在 Agent 里，“校验”发生在两个地方：**工具参数进入执行之前**，以及**工具结果和最终回答返回给用户之前**。咱们按成本和可靠度，把校验器分成四层：

| 层级 | 校验什么 | 典型手段 | 成本 | 可靠度 |
| --- | --- | --- | --- | --- |
| 第一层：Schema 校验 | 数据结构对不对 | JSON Schema、字段类型、必填项 | 极低 | 高 |
| 第二层：业务断言 | 数值和状态合不合理 | 金额>0、退款≤订单金额、状态枚举 | 极低 | 高 |
| 第三层：代码规则 | 结果是否可用、前后是否一致 | 非空判断、多源比对、幂等键检查 | 低 | 高 |
| 第四层：LLM-as-judge | 语义是否一致、有没有胡说 | 用另一个模型按评分表判断 | 中等 | 中，需抽样 |

**第一层，Schema 校验。** 工具返回的 JSON 缺字段、类型不对（`amount` 返回了字符串 `"3000元"`），代码直接判失败。模型生成工具参数时也一样，参数键名写错、必填缺失，还没执行就该打回，别等接口报错。

**第二层，业务断言。** 这是最值钱也最容易被忽略的一层。代码知道的事，不要问模型。比如：

- 退款金额必须大于 0，且不能超过订单实付金额；
- 退款接口返回的金额必须等于请求金额；
- 订单状态必须是“已签收”才能退；
- 同一 `order_id` 只能成功退款一次。

一个订单 3000 元，模型传 `amount=30000`，要是没有断言，有些接口还真可能给你退了。业务断言就是代码里的“保安”。

**第三层，代码规则。** 检查空结果、比对多个数据源、核对“模型说做了”和“工具回执”是否对得上。比如模型最终说“退款已成功”，但 `trace` 里根本没有成功的 `apply_refund` 回执——直接判幻觉，拦截。

**第四层，LLM-as-judge。** 让一个模型拿着“证据”去判断最终回复有没有超出证据范围。它只适合做语义层判断，比如“这条回复有没有承诺 7 天到账，但证据里根本没写”。**能写成 if 判断的，千万别叫模型来判**，又贵又不稳，还可能法官自己也产生幻觉。合理用法是：核心链路用前三层硬校验，llm-judge 用于离线评估、抽检、或者生成回复后的最后一道理性检查。

PS：校验失败不一定意味着任务失败。它更像是给恢复策略提供信号——接下来咱们就讲失败之后怎么办。

## 工具失败：先分清“能不能重试”

工具报错看起来都一样，其实差别很大。恢复策略的第一步是给错误分类：

- **可重试**：网络超时、连接重置、429 限流、5xx 服务端错误、数据库锁等待——等一会儿再说，可能就好了；
- **不可重试**：400 参数错误、401/403 鉴权失败、404 不存在、明确的业务拒绝（“余额不足”）——重试一万次还是那样，只会浪费时间和钱；
- **不确定**：写操作超时，不知道退款到底成没成功——这种最危险，必须靠幂等键或回查来确认，绝不能盲目重试写请求。

对可重试错误，用**指数退避 + 抖动**：

```text
第 1 次失败 → 等 0.2s  → 第 2 次 → 等 0.4s → 第 3 次 → 放弃
实际等待 = base * 2^(n-1) + random(0, 0.05)   # 抖动防止一堆请求同时重试打爆下游
```

## 恢复策略：从轻到重，有梯子

工具失败了，模型说“我换个工具试试”是本能反应，但要有章法。按代价从轻到重，通常这几档：

```text
       工具返回错误 / 空 / 超时 / 校验不通过
                     │
                     ▼
        ┌─────────────────────────┐
        │ 1. 分类：可重试吗？       │──否──┐
        └───────────┬─────────────┘      │
                  是│                    │
                    ▼                    ▼
        ┌─────────────────────────┐  ┌─────────────────────────┐
        │ 2. 原地重试（指数退避）   │  │ 3. 换方案：换工具/换查询  │
        └───────────┬─────────────┘  └───────────┬─────────────┘
                  仍失败                        仍失败
                    └──────────────┬─────────────┘
                                   ▼
                    ┌──────────────────────────────┐
                    │ 4. 仍不行就降级 / 转人工 / 如实报告 │
                    │    绝不能编一个结果糊弄用户       │
                    └──────────────────────────────┘
```

- **重试退避**：只对可重试错误，重试次数 2~3 次封顶；
- **换方案**：换工具（主数据源挂了走备用缓存，但注意数据新鲜度）、换查询（改写检索词、放宽或收紧条件）、换参数；
- **降级回答**：给部分结果并明确告知缺了什么，“已查到订单金额 3000 元，但暂未查到手续费规则，无法给出实际到账金额”；
- **请求人工**：高风险 + 信息不足时，转人工工单，并附上完整的 trace，别让客服重头问一遍；
- **回滚**：已经执行了一半的写操作（比如先扣了款、后发货失败），要有补偿动作（撤销扣款 / 标记异常单）。

一个很实用的判断规则：**如果继续下去会做出不可逆的写操作，而关键证据没拿到，就必须停，宁可转人工。**

## 空结果与证据冲突

**空结果**特别阴险，因为很多代码只判断 `if result:`，空列表直接当成“没有异常”。要区分三种“空”：

1. **合法的空**：查询正常，就是没有记录（用户确实没有优惠券）；
2. **失败的空**：接口挂了返回了 `{}` 或 `[]`，其实是没查到；
3. **假的空**：模型把失败的空解读成了“没有”。

工程上的做法是让工具返回结构化的状态，而不是裸数据：`{"ok": true, "data": [], "source": "order_db"}` 和 `{"ok": false, "error": "timeout"}`。代码只看 `ok` 和 `error`，别让模型去猜。

**证据冲突**也很常见：主库说订单 3000 元，缓存说 2900 元；知识库说“数码 1.5%”，另一个页面说“数码 3%”。处理原则：

- **定优先级**：实时接口 > 缓存 > 静态知识库 > 模型记忆（模型记忆根本没有资格当证据）；
- **对关键字段做比对**：金额、状态、费率这种动钱的字段，冲突就停下来人工核对，别自动决策；
- **冲突要写进 trace**：哪怕最后按主库处理了，也要记下“缓存值不一致”，方便复盘。

## 幂等与副作用保护

写操作是最容易出事的地方。模型可能重试、恢复后重跑、给你并行调两次，所以每个有副作用的工具都必须问一句：**这个操作被执行两遍会怎样？**

保护手段有四招：

1. **幂等键**：业务上能唯一的字段（订单号、请求 ID）做键。见过就返回上次的结果，不再执行。注意幂等键要由代码生成或校验，不能完全信模型传的；
2. **前置状态检查**：退款前先查订单状态，已退款的订单直接拒绝二次退款；
3. **写前校验参数**：业务断言通过才放行，特别是金额、账户、数量；
4. **读写分离与确认分级**：查询类工具自动执行；改文件、发消息、退款、删数据这类写操作，按风险等级决定要不要人工确认（4.8 会给 MiniCode 做确认机制）。

还有一个细节：`apply_refund` 这类工具，**回执里一定要带上可核对的字段**（`refund_id`、`amount`、`status`），这样校验器才能判断“是不是真的成功了”，而不是只认模型一句“搞定了”。

## 可运行示例：失败 → 换方案 → 如实报告

咱们写一个不依赖网络的恢复演示 `recovery.py`。场景：处理订单 A1024 退款，需要先查订单，再查手续费规则。设计三种故障：

- `get_order`：前两次超时，第三次成功 → 演示退避重试和 schema 校验；
- `search_kb`（主知识库）：一直 503 → 重试后换查询、换备用 FAQ 接口，也失败 → 演示换方案；
- 换方案仍然失败 → 不猜费率、不执行退款，转人工并如实告知用户，同时把“错误示范”打印出来做对比。

```python
# recovery.py —— 校验器 + 分类重试 + 换方案 + 降级报告
import json
import random
import time
from typing import Any, Callable


# ---------- 错误分类 ----------
class RetryableError(Exception):
    """超时、限流、5xx，可以重试"""


class NonRetryableError(Exception):
    """参数错误、业务拒绝，重试无用"""


# ---------- 重试器：指数退避 + 抖动 ----------
def call_with_retry(fn: Callable[[dict], Any], args: dict, max_attempts: int = 3,
                    base_delay: float = 0.2) -> tuple[Any, int]:
    last_err: Exception | None = None
    for attempt in range(1, max_attempts + 1):
        try:
            return fn(args), attempt
        except NonRetryableError as exc:
            print(f"    [retry] 不可重试错误，直接放弃: {exc}")
            raise
        except (RetryableError, TimeoutError) as exc:
            last_err = exc
            if attempt == max_attempts:
                break
            delay = base_delay * (2 ** (attempt - 1)) + random.uniform(0, 0.05)
            print(f"    [retry] 第 {attempt} 次失败({exc})，{delay:.2f}s 后重试")
            time.sleep(delay)
    raise RetryableError(f"重试 {max_attempts} 次仍失败: {last_err}")


# ---------- 第一、二层校验器 ----------
def validate_order(data: Any) -> list[str]:
    errors: list[str] = []
    if not isinstance(data, dict) or not data:
        return ["结果为空或不是对象"]
    for key, typ in (("order_id", str), ("amount", (int, float)), ("status", str)):
        if key not in data:
            errors.append(f"缺少字段 {key}")
        elif not isinstance(data[key], typ):
            errors.append(f"字段 {key} 类型错误: {type(data[key]).__name__}")
    if isinstance(data.get("amount"), (int, float)) and data["amount"] <= 0:
        errors.append("amount 必须大于 0")
    return errors


def validate_refund_args(args: dict, order: dict, expected_amount: float) -> list[str]:
    """写操作前的业务断言：金额必须等于订单实付，且订单状态允许退款"""
    errors: list[str] = []
    if args.get("order_id") != order.get("order_id"):
        errors.append("退款订单号与查询结果不一致")
    if abs(float(args.get("amount", -1)) - expected_amount) > 1e-6:
        errors.append(f"退款金额 {args.get('amount')} 与应付金额 {expected_amount} 不一致")
    if order.get("status") != "已签收":
        errors.append(f"订单状态 {order.get('status')} 不允许退款")
    return errors


def validate_refund_receipt(receipt: Any, expected_amount: float) -> list[str]:
    errors: list[str] = []
    if not isinstance(receipt, dict):
        return ["退款回执不是 JSON 对象"]
    if receipt.get("ok") is not True:
        errors.append(f"接口未返回成功: {receipt.get('error', '未知错误')}")
    if not receipt.get("refund_id"):
        errors.append("缺少退款单号 refund_id")
    if receipt.get("amount") != expected_amount:
        errors.append(f"回执金额 {receipt.get('amount')} 与请求金额 {expected_amount} 不一致")
    return errors


# ---------- 模拟的工具与故障 ----------
_order_calls = {"n": 0}


def get_order(args: dict) -> dict:
    _order_calls["n"] += 1
    if _order_calls["n"] <= 2:
        raise RetryableError("订单服务超时")          # 前两次超时
    return {"order_id": "A1024", "amount": 3000, "status": "已签收", "days": 3, "category": "数码"}


def search_kb(args: dict) -> dict:
    raise RetryableError("知识库服务 503")            # 主知识库一直挂


def search_faq_backup(args: dict) -> dict:
    raise RetryableError("备用 FAQ 接口连接超时")      # 备用也挂


# ---------- 业务编排：失败 → 换方案 → 如实报告 ----------
def process_refund(order_id: str) -> dict:
    trace: list[dict] = []

    # 1) 查订单：可重试错误走退避重试
    print(f"[1] 查询订单 {order_id}")
    try:
        order, attempts = call_with_retry(get_order, {"order_id": order_id})
    except RetryableError as exc:
        return {"status": "FAILED", "answer": f"订单服务暂不可用（{exc}），已转人工处理。", "trace": trace}
    print(f"    第 {attempts} 次成功: {order}")

    # 2) 校验订单数据（schema + 业务断言）
    errors = validate_order(order)
    if errors:
        return {"status": "FAILED", "answer": f"订单数据校验不通过: {errors}", "trace": trace}

    # 3) 查手续费规则：主知识库重试失败 → 换查询词 → 换备用工具
    rule = None
    strategies = [
        ("search_kb", search_kb, {"query": "退款手续费"}),
        ("search_kb(改写查询)", search_kb, {"query": "数码品类 退款 手续费率"}),
        ("search_faq_backup", search_faq_backup, {"query": "退款手续费"}),
    ]
    for name, fn, args in strategies:
        print(f"[2] 尝试 {name}({json.dumps(args, ensure_ascii=False)})")
        try:
            res, attempts = call_with_retry(fn, args)
            trace.append({"strategy": name, "ok": True})
            rule = res
            break
        except RetryableError as exc:
            print(f"    方案失败: {exc}")
            trace.append({"strategy": name, "ok": False, "error": str(exc)})

    # 4) 依然拿不到规则：不猜、不退款、降级为人工
    if rule is None:
        # ❌ 错误示范：模型常见的“编一个费率继续算”
        #    answer = "按 1.5% 手续费计算，实际退款 2955 元，已提交退款" —— 这是编的！
        return {
            "status": "NEED_HUMAN",
            "answer": ("已查到订单 A1024 金额 3000 元（已签收），但手续费规则暂时查询失败，"
                       "为避免算错金额，本次未执行退款，已为您转人工客服处理（工单号 T-20261229-01）。"),
            "trace": trace,
        }

    # 5) 假设查到规则：先业务断言，再调退款，最后核对回执
    refund_amount = order["amount"] * (1 - 0.015)
    refund_args = {"order_id": order["order_id"], "amount": refund_amount}
    errors = validate_refund_args(refund_args, order, refund_amount)
    if errors:
        return {"status": "FAILED", "answer": f"退款参数校验不通过: {errors}", "trace": trace}
    # receipt = apply_refund(refund_args) ... 并调用 validate_refund_receipt 核对
    return {"status": "DONE", "answer": f"退款 {refund_amount} 元已提交。", "trace": trace}


if __name__ == "__main__":
    result = process_refund("A1024")
    print("\n===== 最终结果 =====")
    print("状态:", result["status"])
    print("对用户说:", result["answer"])
    print("策略轨迹:", json.dumps(result["trace"], ensure_ascii=False, indent=2))
```

运行：

```bash
python recovery.py
```

输出大致这样（退避等待时间有几十毫秒抖动）：

```text
[1] 查询订单 A1024
    [retry] 第 1 次失败(订单服务超时)，0.21s 后重试
    [retry] 第 2 次失败(订单服务超时)，0.42s 后重试
    第 3 次成功: {'order_id': 'A1024', 'amount': 3000, 'status': '已签收', 'days': 3, 'category': '数码'}
[2] 尝试 search_kb({"query": "退款手续费"})
    [retry] 第 1 次失败(知识库服务 503)，0.22s 后重试
    [retry] 第 2 次失败(知识库服务 503)，0.41s 后重试
    方案失败: 重试 3 次仍失败: 知识库服务 503
[2] 尝试 search_kb(改写查询)({"query": "数码品类 退款 手续费率"})
    ...
[2] 尝试 search_faq_backup({"query": "退款手续费"})
    ...
    方案失败: 重试 3 次仍失败: 备用 FAQ 接口连接超时

===== 最终结果 =====
状态: NEED_HUMAN
对用户说: 已查到订单 A1024 金额 3000 元（已签收），但手续费规则暂时查询失败，为避免算错金额，本次未执行退款，已为您转人工客服处理（工单号 T-20261229-01）。
```

注意这条链路的“体面”在哪：订单查到了，信息没丢；规则查不到，没有像某些模型那样拍一个 1.5% 硬算；没有执行不可逆的退款；给用户的话里清楚说明了“查到了什么、缺了什么、下一步怎么办”。

这就是一个合格的 Agent 面对失败时该有的姿势：**能修就修，修不了就降级，降不了就如实说，而不是假装无事发生。**

## LLM-as-judge 怎么放进流程里

前面说了，它只适合语义层。一个最小的用法是在最终回答发出前，拿证据去核对回答里的事实性承诺：

```python
JUDGE_PROMPT = """你是答案审核员。只依据【证据】判断【回答】是否可信。
如果回答里出现证据不支持的数字、状态、承诺，判为不通过。
只输出 JSON：{"pass": true/false, "reason": "一句话原因"}"""

def judge_answer(answer: str, evidence: str) -> dict:
    resp = client.chat.completions.create(
        model=MODEL, temperature=0,
        messages=[{"role": "system", "content": JUDGE_PROMPT},
                  {"role": "user", "content": f"【回答】{answer}\n【证据】{evidence}"}],
    )
    try:
        return extract_json(resp.choices[0].message.content or "")
    except Exception:
        return {"pass": False, "reason": "judge 输出无法解析，按不通过处理"}
```

用的时候记住三条：**它是抽检和兜底，不是核心校验；judge 失败时保守处理（按不通过）；judge 的结论也要记 trace**，方便追责和调优。

## 常见坑

**坑一：所有错误都重试。** 参数错了、订单不存在也重试三次，白等还浪费钱。先分类，不可重试的立刻走下一档。

**坑二：写操作超时后直接重试。** 退款请求超时，可能已经成功了。没有幂等键和状态回查，重试就是双重退款。

**坑三：只检查 `if result:`。** 空字符串、空字典都被当“成功但没有数据”。工具返回结构化 `ok/data/error`，代码只认明确状态。

**坑四：模型说“已经处理好了”就放行。** 最终回答必须对照 trace 里的工具回执。没有成功回执却宣称成功，一律拦截。

**坑五：拿 LLM-as-judge 替代业务断言。** 金额对不对、状态合不合法是确定性问题，写三行 if 就够了，别让模型来“感觉一下”。

**坑六：降级时只说“系统繁忙，请稍后再试”。** 用户已经等半天了，告诉他查到了什么、卡在哪、下一步会怎样，比一句万能话术有用得多。

## 本节小结

1. 模型没有“操作是否成功”的概念，必须由代码做校验：Schema 校验 → 业务断言 → 代码规则 → LLM-as-judge，越往前的越便宜越可靠，能用 if 解决的就别叫模型。
2. 工具失败先分类：可重试的错误用指数退避 + 抖动重试 2~3 次；不可重试的直接换方案；写操作出错先回查再决定。
3. 空结果要看 `ok/error` 而不是真假值；多来源证据冲突时定优先级、比对关键字段、动钱的冲突交人工，并把冲突写进 trace。
4. 恢复是一条有阶梯的链路：重试 → 换工具/换查询 → 降级回答 → 转人工 → 回滚补偿；证据不足时宁可不做不可逆的写操作。
5. 所有有副作用的操作都要考虑幂等：幂等键、前置状态检查、写前业务断言、回执可核对，缺一不可。
