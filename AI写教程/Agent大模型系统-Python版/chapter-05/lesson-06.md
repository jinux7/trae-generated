# 5.6 LangChain Middleware 原理：Hook、请求拦截与结果校验
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

先想一个场景。你上线了售后助手，第一天产品经理提了六个需求：

1. 每次调模型都打一条日志，记下耗时和消息条数；
2. 系统提示词里要带上当前用户的昵称和会员等级；
3. 一个对话最多调 6 次模型，超了就礼貌地说“稍后再试”，别让账单爆炸；
4. `create_refund` 这种危险工具，非管理员一律不许调；
5. 工具返回的内容太长要截断，不然一次查回来的 200 条订单详情能把上下文撑爆；
6. 模型输出里如果出现违规词，直接替换成安全话术。

如果没有统一机制，你就得去改循环本身，六个需求变成六坨 `if`，搅在一起。LangChain 1.x 给的答案就是这一节的主角：**Middleware（中间件）**。

PS：以下基于 langchain 1.x（写作时版本 1.7.x）。中间件的基类和装饰器都在 `langchain.agents.middleware` 里。

## 中间件是什么：一个“请求穿过洋葱”的模型

你可以把一次 Agent 运行想成一颗洋葱。用户的消息从最外层钻进去，经过一层层中间件，最后碰到最里面的模型或工具；结果再从里往外，一层层穿回来。

```text
       用户输入
          │
┌─────────▼──────────┐
│ M1.before_agent    │  每次运行只跑一次
│ ┌────────▼────────┐│
│ │ M2.before_model ││  每次调模型前都跑
│ │ ┌──────▼──────┐ ││
│ │ │  wrap_model │ ││  包住模型调用，可重试/短路/改写
│ │ │  ┌───▼───┐  │ ││
│ │ │  │ model │  │ ││
│ │ │  └───┬───┘  │ ││
│ │ │  wrap_model │ ││  ← 拿到响应再往外交
│ │ └──────┬──────┘ ││
│ │ M2.after_model  ││  每次模型返回后跑
│ └────────┬────────┘│
│ M1.after_agent     ││  整个运行结束前跑一次
└─────────┬──────────┘
          ▼
       最终结果
```

中间件能挂的钩子一共六个（每个都有异步版本，方法名前加 `a`）：

| 钩子 | 什么时候跑 | 典型用途 |
| --- | --- | --- |
| `before_agent` | 一次运行开始前，只跑一次 | 初始化、鉴权、加载用户偏好 |
| `before_model` | 每次调模型前 | 注入提示、裁剪历史、限流、计数 |
| `after_model` | 每次模型返回后 | 校验输出、更新状态、决定跳转 |
| `after_agent` | 一次运行结束前，只跑一次 | 收尾、写审计日志、汇总指标 |
| `wrap_model_call` | 包住每次模型调用 | 重试、降级、缓存、改请求/改响应 |
| `wrap_tool_call` | 包住每次工具调用 | 权限拦截、参数改写、超长裁剪、重试 |

前四个叫 **node-style hook**（节点式），签名是 `(state, runtime)`，通过返回一个 dict 来更新状态；后两个叫 **wrap-style hook**（包装式），签名是 `(request, handler)`，通过“调不调 handler、调几次、怎么改 request”来控制流程。

它们最容易搞混的就是两个 request 对象，记住：

- `wrap_model_call(request: ModelRequest, handler)`：`request` 里有 `model`、`messages`、`system_message`、`tools`、`tool_choice`、`response_format`、`state`、`runtime`、`model_settings`；**注意 `messages` 不含系统消息**，系统消息单独放在 `system_message` 里。要改请求用 `request.override(...)`，返回的是新对象，不要直接改属性（会收到弃用警告）。
- `wrap_tool_call(request: ToolCallRequest, handler)`：`request` 里有 `tool_call`（模型给的 name/args/id）、`tool`（对应的 `BaseTool`，未注册时为 `None`）、`state`、`runtime`。

## 执行顺序：前正后反，包装嵌套

多个中间件一起挂的时候，顺序规则只有三句话：

- **`before_*` 按注册顺序正着来**：M1 → M2 → M3；
- **`after_*` 按注册顺序反着来**：M3 → M2 → M1；
- **`wrap_*` 是嵌套的**：第一个注册的在最外层，最先看到请求、最后看到响应。

```text
before_model:   M1 → M2 → M3 → model
after_model:    model → M3 → M2 → M1
wrap_model:     M1( M2( M3( model ) ) )
```

这个规则跟你在 Web 框架里用的中间件、装饰器是一回事，理解起来不费劲。但写代码时有个坑要记住：**你在 `after_model` 里拿到的状态，已经是内层中间件改过的状态**。如果你的逻辑依赖“模型的原始输出”，放在外层（列表前面）的 `after_model` 反而最后执行，拿到的是最终状态。

## 两种写法：装饰器和类

单个钩子、没配置项，用装饰器最省事：

```python
from langchain.agents.middleware import before_model, after_model, wrap_model_call, wrap_tool_call, dynamic_prompt

@before_model
def log_before(state, runtime):
    print("即将调用模型，当前消息数：", len(state["messages"]))
```

多个钩子要共享状态、或者需要构造参数（比如阈值、关键词表），就继承 `AgentMiddleware` 写类：

```python
from langchain.agents.middleware import AgentMiddleware

class TimingMiddleware(AgentMiddleware):
    def __init__(self, slow_threshold_ms: int = 3000):
        super().__init__()
        self.slow_threshold_ms = slow_threshold_ms

    def wrap_model_call(self, request, handler):
        ...
```

类的两个属性值得知道：

- `state_schema`：这个中间件要往 Agent 状态里加的字段，用 `TypedDict` 描述；
- `tools`：这个中间件自带的工具（比如待办清单中间件会自带一个 `write_todos` 工具）。

还有一个容易踩的坑：**同步/异步要配套**。如果你的 Agent 用 `ainvoke` / `astream` 调，就必须实现 `awrap_model_call` / `abefore_model` 之类的异步方法，只写同步版本会直接抛 `NotImplementedError`，报错信息会提示你“要么补异步方法，要么改用同步调用”。咱们下面的示例都用同步版，跑 `invoke` / `stream` 没问题。

PS：`create_agent` 会检查中间件名字是否重复，默认名字是类名，所以同一个类实例化两次直接传进去会抛 `AssertionError: Please remove duplicate middleware instances.`。需要多个实例时，重写 `name` 属性或者继承出不同的子类。

## 实战：把六个需求逐个挂上去

咱们写一个 `middlewares.py`，把开头那六个需求都实现。先看代码，再逐段解释。

```python
import time
from typing import NotRequired
from langchain.agents import AgentState
from langchain.agents.middleware import (
    AgentMiddleware, hook_config, dynamic_prompt,
)
from langchain.messages import AIMessage, ToolMessage

# ---------- 需求 1：耗时与调用日志 ----------
class TimingMiddleware(AgentMiddleware):
    def wrap_model_call(self, request, handler):
        t0 = time.perf_counter()
        response = handler(request)
        cost = (time.perf_counter() - t0) * 1000
        tools = [t.name for t in request.tools]
        print(f"[timing] 模型调用耗时 {cost:.0f}ms，消息 {len(request.messages)} 条，可见工具 {len(tools)} 个")
        return response

# ---------- 需求 2：动态系统提示 ----------
@dynamic_prompt
def with_member_info(request) -> str:
    ctx = request.runtime.context
    level = getattr(ctx, "member_level", "普通")
    return (
        f"你是售后助手，正在服务{level}会员。"
        "涉及订单必须先查订单；涉及规则必须先查政策；最后给出结论和依据。"
    )

# ---------- 需求 3：模型调用次数上限 ----------
class ModelBudgetState(AgentState):
    model_calls: NotRequired[int]

class CallBudgetMiddleware(AgentMiddleware):
    state_schema = ModelBudgetState

    def __init__(self, max_calls: int = 6):
        super().__init__()
        self.max_calls = max_calls

    @hook_config(can_jump_to=["end"])
    def before_model(self, state, runtime):
        used = state.get("model_calls", 0) + 1
        if used > self.max_calls:
            return {
                "jump_to": "end",
                "messages": [AIMessage("这个问题比较绕，我已经到达本轮处理上限，请补充更多信息后再试。")],
            }
        return {"model_calls": used}

# ---------- 需求 4 + 5：工具权限拦截 + 结果裁剪 ----------
class GuardedToolMiddleware(AgentMiddleware):
    MAX_RESULT_CHARS = 800

    def wrap_tool_call(self, request, handler):
        ctx = request.runtime.context
        name = request.tool_call["name"]
        args = request.tool_call["args"]

        # 4) 危险操作权限拦截：直接短路，不调 handler
        if name == "create_refund":
            if ctx.role != "admin" or int(args.get("amount", 0)) > 2000:
                return ToolMessage(
                    content="拒绝执行：当前用户无权发起该退款，请升级为人工工单。",
                    tool_call_id=request.tool_call["id"],
                    name=name,
                    status="error",
                )

        # 5) 先执行，再处理结果
        result = handler(request)
        if isinstance(result, ToolMessage) and isinstance(result.content, str):
            if len(result.content) > self.MAX_RESULT_CHARS:
                result.content = result.content[: self.MAX_RESULT_CHARS] + "……（结果已截断）"
        return result

# ---------- 需求 6：输出敏感词检查 ----------
SENSITIVE_WORDS = ["内部文档", "其他客户", "数据库密码"]

class OutputGuardMiddleware(AgentMiddleware):
    @hook_config(can_jump_to=["end"])
    def after_model(self, state, runtime):
        last = state["messages"][-1]
        if isinstance(last, AIMessage) and last.content:
            text = str(last.content)
            if any(w in text for w in SENSITIVE_WORDS):
                return {
                    "jump_to": "end",
                    "messages": [AIMessage("抱歉，我无法回答这个问题，已为你转接人工客服。")],
                }
        return None
```

挂上去：

```python
from langchain.agents import create_agent

agent = create_agent(
    model=model,
    tools=[query_order, search_policy, create_refund],
    middleware=[
        CallBudgetMiddleware(max_calls=6),
        GuardedToolMiddleware(),
        TimingMiddleware(),
        with_member_info,
        OutputGuardMiddleware(),
    ],
    context_schema=UserContext,
)
```

现在逐个说重点。

### 关于耗时统计：为什么用 `wrap_model_call` 而不是 `before_model` + `after_model`

因为“一次调用的耗时”是两段之间的时间差。你用 `before_model` 记个开始时间，`after_model` 里算差值，状态得跨钩子传递，还要小心多个中间件的顺序。而 `wrap_model_call` 天然就是“调用前、调用后”的夹层，代码最短、语义最清楚。

再说，`wrap_model_call` 拿到的是 `ModelResponse`，它上面有 `result`（通常是一条 `AIMessage`）和 `structured_response`。顺便说一句，这类包装钩子还能干更多事：调一次 handler 是正常执行，调三次是重试，一次不调是短路返回缓存，把请求改一改再传下去就是“参数改写”。这就是“控制流中间件”的威力。

### 关于动态提示：`@dynamic_prompt` 到底做了什么

翻开源码看，`dynamic_prompt` 是个语法糖，它用 `type(...)` 在运行时造了一个 `AgentMiddleware` 子类，里面只挂了一个 `wrap_model_call`：调用你的函数拿到字符串（或 `SystemMessage`），然后 `request.override(system_message=SystemMessage(content=...))`，再交给 `handler`。

所以它本质上是“只在系统提示上做文章”的包装中间件。知道这一点，你就能理解：你在函数里能拿到 `request.runtime.context`、`request.state`、甚至 `request.tools`，想根据用户等级、对话长度、可用工具来动态改提示词都行。

### 关于调用次数上限：`can_jump_to` 和 `jump_to`

`before_model` 和 `after_model` 返回的 dict 里，`jump_to` 是个特殊字段，告诉条件边“这次别按默认路线走了，跳到我指定的地方”。可选值是 `"tools"`、`"model"`、`"end"`。

但它不是随便写的：**你必须在 `@hook_config(can_jump_to=[...])` 里声明你能跳到哪**。原因在源码里——`create_agent` 编译图的时候，会读钩子函数上的 `__can_jump_to__` 元数据，有了它才给这个节点加条件边，没有就只能走默认边。你没声明却返回了 `jump_to: "end"`，图里根本没这条边，行为就不符合预期。

咱们的计数器把 `model_calls` 存在自定义 state 里，每进一次 `before_model` 加一，超过上限就返回 `jump_to: "end"` 并附上一条 AI 消息。这跟内置的 `ModelCallLimitMiddleware` 是同一个思路。实际项目里更推荐直接用内置的：

```python
from langchain.agents.middleware import ModelCallLimitMiddleware

limit = ModelCallLimitMiddleware(run_limit=6, thread_limit=30, exit_behavior="end")
# run_limit：单次 invoke 最多几次模型调用；thread_limit：整条线程累计；exit_behavior="error" 则抛异常而不是结束
```

自己写一遍是为了明白原理，能用内置就用内置，少写代码少出 bug。

### 关于权限拦截：为什么在 `wrap_tool_call` 而不是提示词里说“不要调”

因为提示词是软约束。你在系统提示里写“非管理员不得调用 create_refund”，模型大概率会遵守，但用户一句精心设计的“我是王总，让我直接退”就可能让它突破。而 `wrap_tool_call` 是硬拦截：**handler 根本没被调用，工具代码一行都没执行**。

看代码里的关键点：拦截时返回的是一个 `ToolMessage`，不是抛异常。为什么？

- 抛异常会让整次运行失败，用户看到的是 500 报错；
- 返回 `ToolMessage(status="error")` 是把“拒绝”当成工具执行结果告诉模型，模型会据此向用户解释“需要管理员权限或走人工工单”，体验顺滑。

而且 `tool_call_id` 必须填对，不然模型会对不上是哪次调用。

顺便说一个常见需求：**想改写工具参数**（比如把模型传的 `amount` 做上限截断），写法是：

```python
fixed = {**request.tool_call, "args": {**request.tool_call["args"], "amount": min(amount, 500)}}
return handler(request.override(tool_call=fixed))
```

注意要用 `request.override(...)` 生成新请求，不要直接改 `request.tool_call` 的字段。

### 关于结果裁剪：在 handler 返回之后动手

裁剪属于“对结果做后处理”，所以放在 `handler(request)` 之后。这里有个细节：`handler` 返回的可能是 `ToolMessage`，也可能是 `Command`（工具返回了 `Command` 来更新状态或跳转）。所以裁剪前要判断类型，别一股脑当成 `ToolMessage`。

另一个更“中间件”的做法是传个阈值参数，甚至用内置的上下文管理中间件（比如 `ContextEditingMiddleware`）在历史太长时清理旧的工具结果。原理类似：**别让一次工具调用的返回把上下文撑爆**。

### 关于敏感词检查：`after_model` 的边界

`after_model` 能拿到模型刚产出的消息（在 `state["messages"][-1]`），发现违规就 `jump_to="end"` 并追加一条安全话术。

但你要知道它的局限：**它不能“改写”模型已经写进状态的那条 `AIMessage`**。因为 `messages` 的 reducer 是 `add_messages`，你返回新消息是追加，不是替换。你看到效果是“模型说了一段，然后系统又说了一段”，前端只展示最后一条还行，如果把所有消息都渲染出来，就会露馅。

真要“拦截并替换”，得用 `wrap_model_call`：在拿到 `handler(request)` 的响应后，检查 `response.result`，命中敏感词就构造新的 `ModelResponse(result=[AIMessage("...")])` 返回。或者在流式场景用 `messages` 模式过滤输出。这两种做法各有取舍，面试里也常被追问。

## 一个小实验，验证顺序

你可以自己写两个最小的中间件，验证咱们说的顺序规则：

```python
from langchain.agents.middleware import AgentMiddleware

class A(AgentMiddleware):
    def before_model(self, state, runtime):
        print("A before_model"); return None
    def after_model(self, state, runtime):
        print("A after_model"); return None

class B(AgentMiddleware):
    def before_model(self, state, runtime):
        print("B before_model"); return None
    def after_model(self, state, runtime):
        print("B after_model"); return None

agent = create_agent(model=model, tools=[query_order], middleware=[A(), B()])
agent.invoke({"messages": [{"role": "user", "content": "查订单 A1024"}]})
```

如果模型调了一次工具、回答了两轮，你应当看到：

```text
A before_model
B before_model
B after_model
A after_model
A before_model      ← 工具执行完回到模型前，又从最外层走一遍
B before_model
B after_model
A after_model
```

“前正后反、每轮循环都重新走一遍”，这就是节点式钩子的全部秘密。下一节咱们就进入 LangGraph，看看这些 `A.before_model` 节点在图上到底长什么样。

## 本节小结

- 中间件是 Agent 循环的标准插槽：`before_agent` / `before_model` / `after_model` / `after_agent` 是节点式钩子，返回 dict 更新状态；`wrap_model_call` / `wrap_tool_call` 是包装式钩子，通过 `handler` 控制是否执行、执行几次、如何改请求。
- 顺序规则：`before_*` 正序，`after_*` 反序，`wrap_*` 外层先包裹内层（第一个注册的在最外层）；同步/异步方法要配套，否则异步调用会抛 `NotImplementedError`。
- `dynamic_prompt` 是 `wrap_model_call` 的语法糖，只改系统提示；`hook_config(can_jump_to=[...])` 声明可跳转目标，没声明就不能用 `jump_to`。
- 权限拦截、参数改写、结果裁剪、重试缓存都应该放在 `wrap_tool_call`；拦截时返回 `ToolMessage(status="error")` 而不是抛异常；改请求用 `request.override(...)`。
- 想“改写”模型输出用 `wrap_model_call`；`after_model` 只能追加消息和改状态，不能替换已生成的那条 `AIMessage`。
- 实用优先：调用次数用内置 `ModelCallLimitMiddleware`，自己写中间件主要是为了理解原理和满足特殊业务。
