# 5.10 LangChain createAgent 源码（中）：Middleware 与图编译
> 第 5 章 · LangChain 核心能力、运行原理、源码解析与生态详解

上一节读到 `create_agent` 把工具收完、把状态 schema 合并完，注释说“create graph, add nodes”。接下来这一大段，就是整个工厂函数最核心的部分：**中间件怎么变成图上的节点和包装器，边怎么连，最后怎么编译**。

学完这一节，你脑子里应该能自动把任意一个中间件列表，翻译成一张图。这个能力在面试时非常加分——很多人只会说“中间件可以拦截”，你说得出来“它到底被编译成了什么”，档次不一样。

PS：以下基于 langchain 1.x（写作时版本 1.7.1，`langchain/agents/factory.py`）。源码细节会随版本变化，请以你本地 `inspect.getsource` 为准。

## 两类中间件，两种落地方式

先把结论放这儿，再去看代码：

| 中间件类型 | 钩子 | 在图上变成什么 |
| --- | --- | --- |
| 节点式 | `before_agent` / `before_model` / `after_model` / `after_agent` | **真实的图节点**，名字是 `{中间件名}.{钩子名}` |
| 包装式 | `wrap_model_call` / `wrap_tool_call` | **不是节点**，而是被串成一条函数链，塞进 `model` 节点或 `ToolNode` 的内部 |

这个区别非常关键。它解释了你在 5.6 看到的现象：

- 为什么 `before_model` 每一轮循环都会重新执行？因为它是节点，`tools` 执行完的条件边指的是“第一个 `before_model` 节点”，而不是直接指 `model`；
- 为什么 `wrap_model_call` 看起来“包住了模型调用”却不在 `updates` 流里单独出现？因为它被合成一个大函数，在 `model` 节点的内部执行，你在流里只能看到 `model` 这一节点；
- 为什么“第一个注册的 wrap 最外层”？源码里的 `_chain_model_call_handlers` 明确写了“First handler wraps all others”。

## 先把包装器串起来

源码收集包装式钩子的时候，套路是这样的：

```python
# 【简化源码】
middleware_w_wrap_model_call = [
    m for m in middleware
    if m.__class__.wrap_model_call is not AgentMiddleware.wrap_model_call
    or m.__class__.awrap_model_call is not AgentMiddleware.awrap_model_call
]

if middleware_w_wrap_model_call:
    sync_handlers = [
        traceable(name=f"{m.name}.wrap_model_call", **_wrap_trace_kwargs(m))(m.wrap_model_call)
        for m in middleware_w_wrap_model_call
    ]
    wrap_model_call_handler = _chain_model_call_handlers(sync_handlers)
```

三件事：

1. **用“方法有没有被重写”来判断中间件是否实现了钩子**。`m.__class__.wrap_model_call is not AgentMiddleware.wrap_model_call`，说白了就是拿子类的方法和基类的方法比身份。没重写就是基类那个会抛 `NotImplementedError` 的方法，不算实现。同步和异步方法用 `or` 连起来判断，这样“只写了异步版”的中间件也会被收进来。
2. **`traceable(...)` 是在给 LangSmith 追踪做标记**。每个包装钩子被包一层可追踪的函数，名字就是 `中间件名.wrap_model_call`，方便你在追踪面板上看到“这段时间花在了哪个中间件里”。`_wrap_trace_kwargs` 还会把 `runtime`、`handler` 从记录的输入里抠掉，避免追踪数据过大或泄露内部对象。
3. **`_chain_model_call_handlers` 负责嵌套组合**。它的文档写得很直白：列表里第一个 handler 包在最外层。实现上是从右往左两两组合：先组 `compose_two(handlers[-2], handlers[-1])`，再不断往前套。

组合的结果不是普通的 `(request) -> ModelResponse`，而是一个返回 `_ComposedExtendedModelResponse` 的函数，里面有两样东西：`model_response` 和 `commands`。为什么多此一举？因为 `wrap_model_call` 可以返回 `ExtendedModelResponse`（顺带带一个 `Command` 来更新状态），多层嵌套时这些 `Command` 需要**按从内到外的顺序收集起来**，最后由 `_build_commands` 统一塞进 model 节点的返回值：

```python
# 【简化源码】模型节点的返回值：一条主 Command + 若干中间件 Command
commands = [Command(update={"messages": model_response.result,
                            **({"structured_response": ...} if ... else {})})]
commands.extend(middleware_commands)   # 内层在前、外层在后
return commands
```

注意注释里那句“外层赢”：当多个中间件的 Command 更新同一个非 reducer 字段时，后应用的（也就是外层的）覆盖前面的。而对于 `messages` 这种有 reducer 的字段，因为是逐条 Command 走 reducer，效果是“追加”，不会互相覆盖。

`wrap_tool_call` 的组装逻辑同理，用的函数叫 `_chain_tool_call_wrappers`，最后作为 `wrap_tool_call=` / `awrap_tool_call=` 参数传进 `ToolNode` 的构造函数。区别是它只管工具的包装，而且 `ToolNode` 里的错误处理（`handle_tool_errors`）会兜住包装器抛出的异常，把它转成错误 `ToolMessage`。

## 再把钩子节点连起来

接下来是源码里最长的一段：`graph.add_node` 和 `graph.add_edge`。它的策略是“先给每个实现了钩子的中间件建节点，再按规则连环”。

```python
# 【简化源码】逐个中间件建节点
for m in middleware:
    if 实现了 before_agent:
        graph.add_node(f"{m.name}.before_agent", RunnableCallable(sync_fn, async_fn, trace=False),
                       input_schema=resolved_state_schema)
    if 实现了 before_model:
        graph.add_node(f"{m.name}.before_model", ...)
    if 实现了 after_model:
        graph.add_node(f"{m.name}.after_model", ...)
    if 实现了 after_agent:
        graph.add_node(f"{m.name}.after_agent", ...)
```

用 `RunnableCallable(sync, async, trace=False)` 包装，是为了同一个节点既能同步跑也能异步跑；`input_schema=resolved_state_schema` 是为了让节点能拿到完整内部状态（包括私有字段）。

节点建完，开始选“四个关键位置”：

```python
entry_node      = 第一个 before_agent 节点，否则第一个 before_model 节点，否则 "model"
loop_entry_node = 第一个 before_model 节点，否则 "model"
loop_exit_node  = 第一个 after_model 节点，否则 "model"
exit_node       = 最后一个 after_agent 节点，否则 END
```

这四行名字起得极好，你最好记住：

- `entry_node`：整张图从哪儿进，只跑一次；
- `loop_entry_node`：每次循环回到哪儿，**工具执行完就回这里**；
- `loop_exit_node`：每轮模型调用的“收尾位置”，条件边从这里出发决定去工具还是结束；
- `exit_node`：往哪儿出，只跑一次。

然后连边，规则是：

```text
START ──▶ entry_node
before_agent[0] ─▶ before_agent[1] ─▶ ... ─▶ loop_entry_node
before_model[0] ─▶ before_model[1] ─▶ ... ─▶ model
model ─▶ after_model[最后一个] ─▶ ... ─▶ after_model[第一个] ─▶ (条件边)
after_agent[最后一个] ─▶ ... ─▶ after_agent[第一个] ─▶ END
```

画成图，假设有两个中间件 M1、M2，都实现了全部四个钩子：

```text
                    ┌──────────────┐
                    │ before_agent │  M1 → M2（只跑一次）
                    └──────┬───────┘
                           ▼
   ┌───────────────────────────────────────────────┐
   │  M1.before_model → M2.before_model → model    │  ← 循环入口 = M1.before_model
   │        ▲                               │      │
   │        │                        M2.after_model│
   │        │                               ▼      │
   │        │                        M1.after_model│  ← 循环出口（条件边）
   │        │                               │      │
   │        │           有 tool_calls        │      │
   │        │        ┌──────────────────────┘      │
   │        │        ▼                             │
   │        │      tools ──(全执行完，默认)────────┘   （回到 M1.before_model）
   │        │        │
   │        │        └──(return_direct / 结构化输出)──▶ 出口
   │        │                                       │
   └────────┼───────────────────────────────────────┘
            │  无 tool_calls / jump_to="end"
            ▼
     M2.after_agent → M1.after_agent → END
```

注意 `after_model` 的顺序：`model` 先连到**最后一个** `after_model`，然后逐个往前，最后一个是第一个 `after_model` 节点，条件边从这个“最外层”的 after_model 出发。Emmmm，这里容易绕，你记住“前正后反”四个字就行：`before` 正序、`after` 反序，跟 5.6 的实测顺序完全一致。

还有一个小细节：源码里 `after_model` 的链不是靠 `add_conditional_edges` 串的，而是直接 `graph.add_edge("model", f"{最后一个}.after_model")`，再依次用 `_add_middleware_edge` 把 `M_i` 连到 `M_{i-1}`。而 `_add_middleware_edge` 的作用是：**如果这个钩子声明了 `can_jump_to`，就用条件边，否则用普通边**。这就是 5.6 里“不声明 `can_jump_to` 就不能跳转”的机制来源。

## 条件边：循环怎么转、怎么停

拼图的最后一块，是 `model`/`after_model` 后面和 `tools` 后面的条件边。写作时版本里这段逻辑抽成了几个工厂函数：

```python
# 【简化源码】
if tool_node is not None:
    graph.add_conditional_edges(
        "tools",
        _make_tools_to_model_edge(tool_node=tool_node, model_destination=loop_entry_node, ...),
        [loop_entry_node, exit_node],      # 只有 return_direct 工具或结构化输出工具时才有 exit_node
    )
    graph.add_conditional_edges(
        loop_exit_node,
        _make_model_to_tools_edge(model_destination=loop_entry_node, ...),
        ["tools", exit_node, loop_entry_node],
    )
```

看 `_make_model_to_tools_edge` 的决策顺序（5.12 还会细看）：

1. 如果 state 里有 `jump_to`，先按它跳（`end` / `model` / `tools`）；
2. 找不到 `AIMessage` → 去结束（消息可能被清了）；
3. 最后一条 `AIMessage` 没有 `tool_calls` → 去结束；
4. 有还没被回答的 `tool_calls` → 返回一组 `Send("tools", [tool_call])`，每个调用是一个并行任务；
5. 本轮已经产出了 `structured_response` → 去结束；
6. 有 `tool_calls` 但全被回答了（人工审批里拒绝会生成人工的 ToolMessage）→ 回模型，让它看结果再说话。

看 `_make_tools_to_model_edge`：

1. 没有 `AIMessage` → 回模型；
2. 这次执行过的工具全部 `return_direct=True` → 去结束；
3. 执行的是结构化输出工具且没出错 → 去结束；
4. 其他情况 → 回 `loop_entry_node`（循环）。

这两段代码其实就是 5.4 那张图的文字版。你现在应该有种感觉：**所谓 Agent 执行引擎，真的就是“几个 if 加一条回边”**。

## 编译与收尾：checkpointer、store、递归上限

最后几行源码：

```python
# 【简化源码】
config = {"recursion_limit": 9_999,
          "metadata": {"ls_integration": "langchain_create_agent",
                       **({"lc_agent_name": name} if name else {})}}

return graph.compile(
    checkpointer=checkpointer,
    store=store,
    interrupt_before=interrupt_before,
    interrupt_after=interrupt_after,
    debug=debug,
    name=name,
    cache=cache,
    transformers=[ToolCallTransformer, SubagentTransformer, *(中间件/用户传入的 transformers)],
).with_config(config)
```

几个点解释一下：

- **`checkpointer` 和 `store` 是编译期注入的**，不是运行时你从外面塞的。所以“能不能持久化”在 `create_agent` 那一刻就定了，运行时的 `config` 只负责告诉它用哪个 `thread_id` 去存取。
- **`interrupt_before` / `interrupt_after` 是图级中断**，传的是节点名字符串，比如 `["tools"]`。还有一种更细的中断方式是在工具里调用 `interrupt()`（5.8 里的 `HumanInReview` 节点就是），两者可以配合用。注意图级中断依赖 checkpointer，没持久化就没法“停下来等人”。
- **`recursion_limit` 被显式设成了 9999**，并打上了 `metadata` 里的 `ls_integration` 标记，LangSmith 追踪时能识别“这是 `create_agent` 建的 Agent”。你要覆盖它，就在 `invoke`/`stream` 时传 `config={"recursion_limit": ...}`。
- **`name` 会写进 metadata**（`lc_agent_name`），同时传给 `graph.compile(name=name)`，在子图场景下节点名和追踪里更好辨认。
- **`transformers` 那一堆跟流式事件有关**，写作时版本里相关参数已经标记为弃用（`AgentMiddleware.transformers` 也是），官方建议用 `get_stream_writer()` 配 `stream_mode="custom"`。你看到代码里有 `ToolCallTransformer`、`SubagentTransformer` 不用慌，它们不影响这一章的核心执行逻辑，知道有这么回事就行。

## 动手验证一下：把图打印出来

读完源码，最好的验证是打印图结构：

```python
from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware

class A(AgentMiddleware):
    def before_model(self, state, runtime):
        return None
    def after_model(self, state, runtime):
        return None

class B(AgentMiddleware):
    def before_model(self, state, runtime):
        return None
    def after_model(self, state, runtime):
        return None

agent = create_agent(model=model, tools=[query_order], middleware=[A(), B()])
g = agent.get_graph()
print("节点：", list(g.nodes))
print("边：")
for e in g.edges:
    print(f"  {e.source} -> {e.target}", "（条件边）" if getattr(e, "conditional", False) else "")
```

你应该能看到 `__start__`、`A.before_model`、`B.before_model`、`model`、`B.after_model`、`A.after_model`、`tools`、`__end__` 这些节点，以及 `model → B.after_model → A.after_model` 的边顺序。如果节点名或边跟你预想的不一样，多半是版本差异——这时别怀疑自己的理解，去 `inspect.getsource` 里对一下这一节讲的四个位置变量。

## 版本差异提醒

这一节的内容在 langchain 1.x 的早期小版本里和 1.7 有几处不同，你读源码时以这三个特征判断你手上是哪一版：

1. 有没有 `jump_to` / `can_jump_to` / `_add_middleware_edge`：有的话，说明中间件跳转已经做成条件边了；
2. `tools → model` 的边用的是普通的条件函数，还是 `Send("tools", [tool_call])` 逐调用派发：后者是较新的实现，支持并行工具调用和 HITL；
3. `wrap_model_call` 处理命令时，有没有 `ExtendedModelResponse` 这个概念：有的话，说明中间件的状态更新是通过 Command 累积的。

不管哪一版，“节点式钩子变节点、包装式钩子串成链、四个关键位置定入口出口、最后 `graph.compile(...).with_config(recursion_limit)`”这个骨架是不变的。抓住骨架，细节随版本调整就好。

## 本节小结

- 节点式钩子（`before_agent`/`before_model`/`after_model`/`after_agent`）会变成名字为 `{中间件名}.{钩子名}` 的真实图节点；包装式钩子（`wrap_model_call`/`wrap_tool_call`）不在图上单独出现，而是被串成嵌套的函数链塞进 `model` 节点或 `ToolNode`。
- `_chain_model_call_handlers` 让列表里第一个 wrap 成为最外层；各层返回的 `Command` 从内到外收集，由 `_build_commands` 一起作为 model 节点返回值，冲突时外层赢、`messages` 走追加。
- 四个关键位置变量决定图的路由：`entry_node`（第一个 before_agent 优先）、`loop_entry_node`（第一个 before_model 优先）、`loop_exit_node`（第一个 after_model 优先）、`exit_node`（最后一个 after_agent 优先），记住“前正后反”。
- 条件边函数决定了循环：`model → tools/END` 看 `jump_to`、`tool_calls`、待执行调用、`structured_response`；`tools → model/END` 看 `return_direct` 和结构化输出工具。
- checkpointer、store、中断列表、name、cache 都在 `graph.compile(...)` 时注入；`recursion_limit=9999` 和 metadata 通过 `.with_config` 设上；不同小版本在 `Send` 派发、jump 机制、Command 累积上有差异，读源码时按特征判断版本。
