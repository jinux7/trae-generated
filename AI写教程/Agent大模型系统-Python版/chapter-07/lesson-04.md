# 7.4 LangGraph 人工审核：暂停、批准、修改与恢复工作流
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

7.3 讲完存档，现在图已经能"崩了接着跑"。但企业流程里最常见的"停"，不是崩了，而是——**等人**。

等人这件事，比崩了难伺候多了：人可能改主意、可能改内容、可能一天不理你、可能手快点两下。这一节把 LangGraph 里跟人打交道的 API 彻底讲清楚：`interrupt()` 到底怎么工作、`Command(resume=...)` 的值到哪去了、人工想改中间状态有哪两条路、审核超时和取消怎么办。

## 先把 interrupt 的机制拆开看

很多同学用 `interrupt()` 是照抄示例，能跑就行，结果一遇到"改了简历"就懵。咱们把它拆成"第一次"和"第二次"来看。

### 第一次调用：抛异常 → 存现场 → 返回

你在节点里写：

```python
def review_outline(state):
    decision = interrupt({"type": "outline_review", "outline": state["outline"]})
    # 下面这行，第一次执行根本到不了
    return {"decision": decision}
```

第一次执行到 `interrupt(...)` 时，它做的事是：**抛出一个特殊的内部异常（`GraphInterrupt`）**，把参数 `{"type": "outline_review", ...}` 挂在这个异常上。运行时的调度器接住这个异常，做三件事：

1. 把"这个任务正在等人工"写进 checkpointer（连同刚才的 checkpoint）；
2. 结束这一轮调用，把中断信息放进返回值（默认 v1 形态是 `result["__interrupt__"]`，里面是一组 `Interrupt` 对象，带 `value` 和 `id`）；
3. 进程该干嘛干嘛去。

### 第二次调用：重跑节点 → 这次 interrupt 返回值

人工有结果了，同一个 `thread_id` 再调一次：

```python
graph.invoke(Command(resume={"action": "approve"}), config)
```

这次运行时从 checkpoint 读出 `next=("review_outline",)`，于是**把 `review_outline` 从头再执行一遍**：

- 节点开头到 `interrupt()` 之前的代码，重新跑一次；
- 再到 `interrupt(...)` 这一行，这次它不再抛异常，而是**直接把 `Command(resume=...)` 里那个值返回**；
- 于是 `decision` 拿到 `{"action": "approve"}`，节点继续往下走，返回状态更新。

```text
第一次 invoke(输入)                     第二次 invoke(Command(resume=值))
────────────────────                   ──────────────────────────────────
review_outline 开始                     review_outline 开始（从头！）
  │ 读 state                              │ 读 state
  │                                       │
  ├─ interrupt(payload) ──┐               ├─ interrupt(payload) ──┐
  │  抛 GraphInterrupt    │               │  这次不抛，直接返回 ◀──┼── resume 值
  │                       ▼               │                        │
  │              存 checkpoint            ▼                        │
  │              返回 __interrupt__      decision = resume 值       │
  │                                       │ 校验、写回 state         │
  ✗ 进程可以退出                          ▼ 返回 dict，继续下一个节点
```

这里有三条推论，请务必记住：

- **`interrupt()` 前面的代码会被执行两次**（甚至 N 次，如果反复暂停恢复）。所以那部分代码不能有副作用、不能有随机性、不能调计时器。
- **恢复时轮不到 `interrupt()` 前面的代码"被跳过"**，它就是重跑。这也是为什么生成大纲要单独放一个节点，而不是写在 `review_outline` 里、interrupt 的前面。
- **`interrupt()` 的返回值，就是那一次 `Command(resume=...)` 传进来的值本身**。你传 dict 就是 dict，传字符串就是字符串。想要类型校验，后面会讲 `response_schema`。

## Command(resume=...) 的语义

`Command` 是 LangGraph 里"命令"的载体，`resume` 参数专门用来回答中断。几个细节：

### 1. 一次 resume 只回答一个中断

最常见的写法是传一个 dict，让节点自己解释：

```python
Command(resume={"action": "approve", "comment": ""})
Command(resume={"action": "approve", "outline": [...]})   # 改了再通过
Command(resume={"action": "revise", "outline": [...]})    # 改了，但还要再审
Command(resume={"action": "reject", "comment": "方向不对"})
```

如果你的图里同时有多个中断在等（比如两个并行分支各自 `interrupt()`），那就得用 **中断 ID → 回复值** 的映射，一次回答多个：

```python
pending = graph.get_state(config).tasks           # 每个 task 的 interrupts 里有 id
resume_map = {t.interrupts[0].id: "同意" for t in pending if t.interrupts}
graph.invoke(Command(resume=resume_map), config)
```

咱们这个项目是串行流程，同一时刻只有一个审核，用不到映射，但要知道有这个形态，面试也爱问。

### 2. 同一个节点里放多个 interrupt，是按顺序匹配的

官方文档里写得很明白：节点里如果有多个 `interrupt()` 调用，恢复时按照**它们在本次任务里被调用到的顺序**去匹配 resume 值。这就带来一条铁律：

> 同一个节点里，`interrupt()` 的调用次数和顺序必须是确定的。

不要在 interrupt 前面写"如果用户选了 A 就跳过第二个 interrupt"这种逻辑，也不要在 `while True` 里反复调用 interrupt 做输入校验。官方推荐的校验姿势是：**一个节点只调用一次 `interrupt()`，校验不通过就把错误写回状态、用条件边绕回这个节点再来一次**。咱们 7.7 的"改了还要再审"就是这种写法——`review_outline` 节点里只有一个 `interrupt()`，revise 分支靠条件边回到它自己。

### 3. resume 值必须能序列化，而且简单

`interrupt()` 的 payload 和 `Command(resume=...)` 的值都会被写进 checkpoint 或经由运行时传递。`{"action": "approve", "outline": [...]}`、字符串、数字、布尔都属于"合理范围"；**别塞自定义类的实例、别塞函数、别塞 `datetime` 之外的花哨类型**。payload 里也尽量别放整份 PPTX 的二进制，放 URL 或 ID。

PS：1.3.x 里 `interrupt(value, response_schema=...)` 可以传一个 Pydantic 模型 / TypedDict / dataclass，客户端拿到 schema 后能渲染成带类型的表单；resume 值会按这个 schema 校验，不合法会抛 `ValidationError`，而且**不会把这次中断当成已作答**，可以用同一个 `thread_id` 重传一个合法值。想要强类型可以直接用；咱们为兼容性起见，手动 `ApprovalDecision.from_dict()` 校验也一样。

### 4. 中途想"查一下状态"，随时都可以

`graph.get_state(config)` 是不执行、只读取的。UI 上"我的任务卡在哪了"这类需求全部靠它：

```python
snap = graph.get_state(config)
snap.values                          # 图状态：大纲、已生成页、decision ...
snap.next                            # ('review_outline',) → 等审核；() → 跑完了
snap.tasks[i].interrupts             # 每个中断的 value / id / response_schema
snap.created_at                      # 当前这份快照的创建时间（判断审核等了多久）
snap.metadata["source"]              # input / loop / update
```

## 人工要改中间状态，有两条路

"审核人把第 2 页标题改了"这件事，落到代码上有两种实现方式，新手经常选错。

### 路一：修改跟着 resume 一起传回去（推荐用于审核现场）

人工的"修改"与"决策"本来就是一起发生的：我看了大纲，改了个标题，然后点通过。所以最自然是把它们打包成一个 resume 值：

```python
resume = {
    "action": "approve",
    "comment": "第 2 页标题改长了点",
    "outline": [ {"index": 1, ...}, {"index": 2, "title": "三个真实落地场景", ...}, ... ],
}
graph.invoke(Command(resume=resume), config)
```

节点里接住，走领域校验，再写回状态：

```python
def review_outline(state):
    payload = interrupt({...})
    decision = ApprovalDecision.from_dict(payload, current=...)   # 7.2 领域规则在这里校验
    if decision.outline is not None:
        return {"outline": decision.outline.to_list(),
                "outline_version": decision.outline.version,
                "decision": {"action": decision.action.value, "comment": decision.comment}}
    return {"decision": {"action": decision.action.value, "comment": decision.comment}}
```

优点：**原子**——审核结论和修改内容一起进状态，一起落 checkpoint，不会出现"改了但决定没提交"的中间态；而且修改要过领域校验。

缺点：能改什么由节点代码说了算，拓展性一般。

### 路二：用 `update_state` 直接给状态打补丁

LangGraph 还给了个绕过节点的口子：`graph.update_state(config, values, as_node=None)`。它会**生成一份新的 checkpoint**（`metadata.source = "update"`），把 `values` 按 reducer 合进状态，不会修改旧的快照——旧历史还在，随时能查。

```python
graph.update_state(config, {"outline": new_outline, "outline_version": 2})
```

什么时候用这条路？

- 后台管理员修正数据，不需要走审核流程；
- 你的状态要支持"草稿自动保存"，审核页面上每次暂存都调一次；
- 系统给某个字段补一个默认值、或者做一次人工修复；
- 7.8 的"只重跑第 3 页"：把人家的局部修改指令写进状态，还要指定 `as_node` 来决定下一步跑谁。

`update_state` 有三个必须知道的特性：

1. **它只是改数据，不回答中断**。如果图正停在 `interrupt()` 上，你 `update_state` 完再 `invoke(None, config)`，图会重新执行那个被中断的节点，然后**再次停在 `interrupt()` 上**（这回它看到的是你改过的状态）。想解除等待，还是得 `Command(resume=...)`。
2. **有 reducer 的通道是"合并"不是"覆盖"**。比如 `messages` 挂了 `add_messages`，你 `update_state(config, {"messages": [...]})` 是往后面追加；想替换得另外处理。
3. **`as_node` 决定"这次更新算谁写的"**，也就决定了下一步是谁。默认是上次更新状态的节点。这个参数在"改完状态后想让图从指定位置继续"时非常关键，7.8 会详细演示。

| 对比 | resume 携带修改 | `update_state` 打补丁 |
| --- | --- | --- |
| 触发时机 | 回答某次 interrupt 时 | 任何时候（包括流程跑完以后） |
| 走不走领域校验 | 走，节点里校验 | 不走，你自己负责 |
| 和审核决策的一致性 | 天然原子 | 可能只改了数据没改决策 |
| 能否解除中断 | 能 | 不能 |
| 典型用途 | 审核时改标题、改要点 | 后台修正、局部修改、重置失败页、指定 `as_node` 续跑 |

记一句话：**"人正在审核 -> resume 带修改；人不在审核，只是系统/管理员改数据 -> update_state。"**

## 审核超时与取消：interrupt 没有超时

得先泼一盆冷水：**`interrupt()` 会无限期等下去**，它没有 `timeout` 参数。这是设计选择，不是缺陷——挂多久都能恢复，本来就是持久化执行的价值。但业务上你总得回答"审了一天没人理怎么办"。

答案不在图里，在图外面：

```text
审核任务表 review_tasks(thread_id, status='pending', created_at)
        │
        │ 每 5 分钟跑一次的定时任务
        ▼
  created_at 超过 24 小时？
        │ 是
        ├──▶ 发提醒（邮件 / IM）
        │
        └──▶ 超过 72 小时仍无结论 → 自动取消：
               graph.invoke(Command(resume={"action": "cancel", "comment": "审核超时自动取消"}), config)
               → 节点里把 action=cancel 当作 reject 处理，写审计记录
```

注意，**超时取消不是"删掉 thread"**。删掉 thread 你就丢了现场、也丢了审核记录。正确做法是把取消也当成一种人工结论，走 resume 进图，让领域模型记录"因超时取消"，以后要复盘还有据可查。

取消也可以用 `graph.update_state` + 结束流程，但那样绕开了节点里的审计逻辑，不推荐。还有一种粗暴玩法是直接 `checkpointer.delete_thread(thread_id)`——只在"用户主动删除任务、不留痕"的产品需求里才这么干。

同理，**"用户想撤销刚才的通过"** 也别想着把图倒回去。两个办法：

- 产品层面：通过的稿子允许"重新送审"，那是一个新的审核任务、新的 resume，走 revise 逻辑；
- 技术层面：`get_state_history` 能拿到旧快照，从旧快照分叉（用那份快照的 `config` 调 `invoke(None, snapshot.config)`）——但官方文档明确说了，回放到旧快照会**重新执行它之后的节点，包括重新触发 interrupt**。这是"时间旅行"，适合调试，不适合直接当业务撤销用。

## 完整可运行：大纲生成 → 审核 → 批准 / 修改 → 继续

下面这个脚本把上面的东西全串起来。它用 SQLite 存档，所以你可以中间按 `q` 退出，重新跑的时候状态还在。

```python
# review_cli.py
import sqlite3
import sys
import uuid

from typing import TypedDict
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt, Command


class ReviewState(TypedDict, total=False):
    topic: str
    outline: list[dict]        # [{"index": 1, "title": "...", "key_points": [...]}]
    outline_version: int
    decision: dict             # {"action": "approve|revise|reject", "comment": "..."}
    result: str


def draft_outline(state: ReviewState) -> dict:
    t = state["topic"]
    return {
        "outline": [
            {"index": 1, "title": f"{t}：为什么", "key_points": ["背景", "痛点"]},
            {"index": 2, "title": f"{t}：怎么做", "key_points": ["路径", "案例"]},
            {"index": 3, "title": f"{t}：下一步", "key_points": ["行动建议"]},
        ],
        "outline_version": 1,
    }


def review_outline(state: ReviewState) -> dict:
    # ⚠️ interrupt 之前的代码每次恢复都会重跑，这里只读 state，不做任何副作用
    payload = {
        "type": "outline_review",
        "version": state.get("outline_version", 1),
        "outline": state["outline"],
        "actions": ["approve", "revise", "reject"],
    }
    decision = interrupt(payload)

    # 下面这行开始，只会在恢复后执行
    action = decision.get("action")
    if action not in ("approve", "revise", "reject"):
        raise ValueError(f"不支持的审核动作：{action!r}")

    update: dict = {"decision": {"action": action, "comment": decision.get("comment", "")}}
    revised = decision.get("outline")
    if action in ("approve", "revise") and revised is not None:
        if [i["index"] for i in revised] != list(range(1, len(revised) + 1)):
            raise ValueError("修改后的大纲页码必须连续")
        update["outline"] = revised
        update["outline_version"] = state.get("outline_version", 1) + 1
    return update


def route_after_review(state: ReviewState) -> str:
    action = (state.get("decision") or {}).get("action")
    if action == "approve":
        return "generate"
    if action == "revise":
        return "review_outline"
    return END


def generate_all(state: ReviewState) -> dict:
    titles = " / ".join(i["title"] for i in state["outline"])
    return {"result": f"按 v{state.get('outline_version', 1)} 大纲生成了 {len(state['outline'])} 页：{titles}"}


def rejected(state: ReviewState) -> dict:
    comment = (state.get("decision") or {}).get("comment", "")
    return {"result": f"审核驳回：{comment or '无备注'}"}


builder = StateGraph(ReviewState)
builder.add_node("draft_outline", draft_outline)
builder.add_node("review_outline", review_outline)
builder.add_node("generate_all", generate_all)
builder.add_node("rejected", rejected)
builder.add_edge(START, "draft_outline")
builder.add_edge("draft_outline", "review_outline")
builder.add_conditional_edges(
    "review_outline",
    route_after_review,
    {"generate": "generate_all", "review_outline": "review_outline", END: "rejected"},
)
builder.add_edge("generate_all", END)
builder.add_edge("rejected", END)

conn = sqlite3.connect("review.db", check_same_thread=False)
graph = builder.compile(checkpointer=SqliteSaver(conn))
```

再写一个交互循环，故意做得很朴素（CLI 嘛，能说明问题就行）：

```python
def show_pending(payload: dict) -> None:
    print(f"\n待审核大纲 v{payload['version']}：")
    for item in payload["outline"]:
        print(f"  {item['index']}. {item['title']}   要点：{'、'.join(item.get('key_points', []))}")


def ask(payload: dict) -> dict | None:
    show_pending(payload)
    raw = input("操作 [a=通过 / e <页码> <新标题> / r=驳回 / q=退出] > ").strip()
    if raw == "q":
        return None
    if raw == "a":
        return {"action": "approve"}
    if raw == "r":
        return {"action": "reject", "comment": input("驳回理由：").strip()}
    if raw.startswith("e "):
        index_str, _, new_title = raw[2:].partition(" ")
        outline = [dict(i) for i in payload["outline"]]
        outline[int(index_str) - 1]["title"] = new_title.strip()
        return {"action": "revise", "outline": outline, "comment": f"第 {index_str} 页标题已改"}
    return ask(payload)


def main() -> None:
    thread_id = sys.argv[1] if len(sys.argv) > 1 else f"deck-{uuid.uuid4().hex[:6]}"
    config = {"configurable": {"thread_id": thread_id}}
    print("thread_id =", thread_id)

    snap = graph.get_state(config)
    if not snap.values:
        print("新任务，启动图 ...")
        graph.invoke({"topic": sys.argv[2] if len(sys.argv) > 2 else "企业 Agent 落地"}, config)

    while True:
        snap = graph.get_state(config)
        pending = [i for task in snap.tasks for i in task.interrupts]
        if not pending:
            print("流程结束：", snap.values.get("result"))
            break
        reply = ask(pending[0].value)
        if reply is None:
            print(f"已退出。任务仍挂起，下次运行：python review_cli.py {thread_id}")
            break
        graph.invoke(Command(resume=reply), config)


if __name__ == "__main__":
    main()
```

跑一遍看看（输入用 `>` 标出）：

```text
$ python review_cli.py deck-001 "企业 Agent 落地"
thread_id = deck-001
新任务，启动图 ...

待审核大纲 v1：
  1. 企业 Agent 落地：为什么   要点：背景、痛点
  2. 企业 Agent 落地：怎么做   要点：路径、案例
  3. 企业 Agent 落地：下一步   要点：行动建议
操作 [a=通过 / e <页码> <新标题> / r=驳回 / q=退出] > e 2 三个真实落地场景

待审核大纲 v2：
  1. 企业 Agent 落地：为什么   要点：背景、痛点
  2. 三个真实落地场景   要点：路径、案例
  3. 企业 Agent 落地：下一步   要点：行动建议
操作 [a=通过 / e <页码> <新标题> / r=驳回 / q=退出] > a
流程结束： 按 v2 大纲生成了 3 页：企业 Agent 落地：为什么 / 三个真实落地场景 / 企业 Agent 落地：下一步
```

注意中间的 v2：`e 2 ...` 发的是 `action=revise`，节点沿条件边回到自己，又 `interrupt()` 了一次，所以你看到的是**修改后的新大纲**再确认一遍，通过后才生成。这就是"改了还要再审"的循环。

再试一个更有意思的场景：输入 `e 2 ...` 之后直接按 `q` 退出，然后关掉终端，重新执行 `python review_cli.py deck-001`——待审核的 v2 大纲还在，接着审就行。**整个循环没有一处"等待"，每次运行都是"读状态 → 问一句 → 写状态 → 退出"。**

## 五个必踩的坑

**坑一：把 `interrupt()` 包进 `try/except Exception`。**

`interrupt()` 靠抛特殊异常来暂停。你一个大 `except` 下去，异常被吞，图以为节点正常结束了，结果 `decision` 压根没赋值，变量未定义直接炸，或者更糟——你给 `except` 里写了个默认值，流程悄悄往下走了，审核等于没审。

```python
# 绝对不要
try:
    decision = interrupt({...})
except Exception:
    decision = {"action": "approve"}    # 灾难：审核被悄悄跳过

# 正确：interrupt 单独一行，周围不放 try
```

**坑二：在 `interrupt()` 之前做副作用。**

比如"进入审核节点先给审核人发一封邮件通知"。恢复时节点重跑，邮件又发一封。正确做法是把通知放在**前一个节点**（提交审核的节点）里，或者用"已通知"标记做幂等。

**坑三：interrupt 之前有非确定性逻辑。**

```python
def review_outline(state):
    if random.random() < 0.1:      # ✗ 恢复时可能走另一个分支
        ...
    payload = interrupt({...})
```

重跑时如果是另一个分支，interrupt 的调用位置、次数对不上，恢复就会挂错或者报错。同理，别在 interrupt 之前调模型——重跑时会再调一次（又花钱，结果还可能不一样）。**生成放上一个节点，审核节点只做"问—收—校验—写回"。**

**坑四：`thread_id` 对不上。**

前端传给"恢复接口"的 `thread_id` 跟发起时不是同一个，比如第一次用 `deck-001`，恢复时后端又生成一个新 UUID。表现是：图从 START 重新跑了一遍（新的 thread），或者 `get_state` 返回空。**发起任务时就把 `thread_id` 写进业务表 `generation_jobs`，恢复时只认这一列。**

**坑五：用 `update_state` 改完状态，以为中断就解除了。**

`update_state` 不改 `next`，也不回答 interrupt。审核还挂着，你只是把大纲换了；要往下走，还得 `Command(resume=...)`。反过来，如果你 `update_state` 时指定了 `as_node="review_outline"`，那下一步会重新进入 `review_outline` 并再次 interrupt——搞清楚这两个 API 各自的职责，别混着用。

## 本节小结

- `interrupt()` 第一次抛特殊异常 → 运行时存 checkpoint、返回 `__interrupt__`；恢复时节点从头重跑，这次 `interrupt()` 直接返回 `Command(resume=...)` 的值；`interrupt()` 之前的代码不能有副作用和随机性。
- 一次 resume 回答一个中断；多个并行中断用 `{interrupt_id: 值}` 映射；同一节点内多个 interrupt 按调用顺序匹配，别条件跳过、别循环调用；校验失败用条件边绕回节点再来一次。
- 人工改状态两条路：审核现场改 → 跟着 `resume` 传回去走领域校验；审核之外改 → `update_state` 打补丁（产生 `source=update` 的新快照，不减旧历史，不解除中断，`as_node` 影响下一步）。
- `interrupt()` 没有超时，超时/取消靠外部定时任务 + 一次 `resume({"action": "cancel"})`，把取消也当作一种人工结论留痕；别直接删 thread。
- 审核 UI 就两个接口：读 `get_state`（返回 interrupt payload）和写 `invoke(Command(resume=...))`；CLI 用"读状态 → 问一句 → 写状态 → 退出"的循环就能实现，退出不丢进度。
- 五个坑：吞掉 `GraphInterrupt`、interrupt 前做副作用、interrupt 前有非确定性、`thread_id` 不一致、用 `update_state` 代替 resume。
