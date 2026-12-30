# 3.5 MCP Host 实战：工具发现、Schema 映射与调用循环
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

上一节咱们把 Server 写好了，也在 Inspector 里点通了。但 Inspector 只是个调试工具，它不会替你的用户办事。真正把模型、工具、用户串起来的，是 Host。

这一节咱们用纯 Python 写一个最小的 MCP Host，功能很明确：

1. 以 stdio 方式拉起上一节的 `server.py`；
2. `initialize` 握手，打印服务端信息和协商结果；
3. `tools/list` 拿到 MCP 工具列表；
4. 把 MCP 的 `inputSchema` 转成 OpenAI 兼容的 `tools` 格式；
5. 接上模型循环，模型提议调用时，发 `tools/call` 并回填结果；
6. 把 `isError`、协议错误、连接异常都处理掉。

写完这个 `host.py`，你对“MCP 到底替 Host 省了什么、又要求 Host 多做什么”会有完全不一样的理解。

## Host 的五件本职工作

先把责任拎清。很多同学以为接上 SDK 就万事大吉，结果代码一跑，工具能列出来但模型从来不用，或者用了就报错。问题往往出在下面五件事里漏了一件：

```text
┌─────────────────────────── Host ───────────────────────────┐
│ 1. 连接管理    拉起子进程 / 连 HTTP、initialize、断线清理      │
│ 2. 能力发现    tools/list（+ 分页、刷新）、看 capabilities    │
│ 3. Schema 映射  MCP inputSchema → 模型能吃的 function schema  │
│ 4. 调用循环    模型 tool_calls → tools/call → tool 消息回填   │
│ 5. 结果规范化  content[] 提取文本、isError、协议错误、超时     │
└─────────────────────────────────────────────────────────────┘
```

**连接管理**：Host 要决定用哪种传输、怎么启动、进程退出了怎么办。stdio 下子进程的生命周期跟着 Host 走，用 `async with` 包住就不会泄漏。

**能力发现**：`tools/list` 不是调一次就完事。Server 可能在运行中上线新工具（比如 3.7 会加上 `submit_manual_review`），也可能下线旧工具。Host 至少在每轮用户提问前刷新一次；如果 Server 声明了 `tools.listChanged`，还可以监听通知做增量刷新。工具少的时候全量拉取最省心。

**Schema 映射**：MCP 的工具定义是 `{name, description, inputSchema, annotations?}`；OpenAI 兼容接口要的是 `{type: "function", function: {name, description, parameters}}`。这一步是纯字段搬运，但有两个细节容易翻车：一是 `inputSchema` 可能缺 `type: "object"`（尤其是某些简单工具），要补上；二是工具名要符合模型要求（字母数字下划线短横，长度不超过 64），Server 端的名字最好一开始就规范。

**调用循环**：和 3.2 手写的一模一样，只是执行步骤换成了 `await session.call_tool(name, arguments)`。

**结果规范化**：MCP 的 `tools/call` 返回的是 `content` 数组，里面可能是 `TextContent`、`ImageContent`、`EmbeddedResource` 等；模型这边只认字符串，Host 要把文本内容拼出来，非文本内容做个兜底序列化。`isError` 为真时，要把内容标记成“工具执行失败”，但**仍然要回填给模型**，而不是抛异常中断循环。

## 完整可运行 Host

把 `host.py` 放在和 `server.py` 同一个目录下。依赖：`pip install openai mcp python-dotenv`（`python-dotenv` 可选，没有就用环境变量）。

```python
import asyncio
import json
import os
import sys
from typing import Any

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from openai import AsyncOpenAI

llm = AsyncOpenAI(
    api_key=os.environ["DEEPSEEK_API_KEY"],
    base_url="https://api.deepseek.com",
)
MODEL = os.environ.get("DEEPSEEK_MODEL", "deepseek-chat")
MAX_TURNS = 8
SERVER_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "server.py")


def mcp_tool_to_openai(tool: Any) -> dict[str, Any]:
    schema = dict(tool.inputSchema or {})
    if schema.get("type") != "object":
        schema["type"] = "object"
    schema.setdefault("properties", {})
    name = tool.name
    if len(name) > 64:
        raise ValueError(f"工具名超过 64 个字符：{name}")
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": (tool.description or name)[:1024],
            "parameters": schema,
        },
    }


def result_to_text(result: Any) -> str:
    parts: list[str] = []
    for item in getattr(result, "content", None) or []:
        text = getattr(item, "text", None)
        if text is not None:
            parts.append(text)
            continue
        dump = getattr(item, "model_dump", None)
        parts.append(json.dumps(dump(mode="json", exclude_none=True) if dump else str(item), ensure_ascii=False))
    if parts:
        return "\n".join(parts)
    structured = getattr(result, "structuredContent", None)
    if structured is not None:
        return json.dumps(structured, ensure_ascii=False)
    return "[工具没有返回任何内容]"


class MCPToolbox:
    """把一个 MCP ClientSession 包装成模型可用的 toolbox。"""

    def __init__(self, session: ClientSession):
        self.session = session
        self.openai_tools: list[dict[str, Any]] = []
        self._mcp_names: set[str] = set()

    async def refresh(self) -> list[dict[str, Any]]:
        """拉取（或刷新）工具列表，返回 OpenAI function schema。"""
        collected: list[Any] = []
        cursor = None
        while True:
            resp = await self.session.list_tools(cursor=cursor) if cursor else await self.session.list_tools()
            collected.extend(resp.tools)
            cursor = getattr(resp, "nextCursor", None)
            if not cursor:
                break
        self.openai_tools = [mcp_tool_to_openai(t) for t in collected]
        self._mcp_names = {t.name for t in collected}
        print(f"[mcp] 发现 {len(collected)} 个工具: {', '.join(sorted(self._mcp_names))}")
        return self.openai_tools

    async def call(self, name: str, arguments: dict[str, Any]) -> tuple[bool, str]:
        """执行工具。返回 (是否成功, 给模型看的文本)。这里永远不抛异常。"""
        if name not in self._mcp_names:
            return False, f"未知工具 {name}，工具列表可能已更新，请只从当前可用工具中选择。"
        try:
            result = await self.session.call_tool(name, arguments)
        except Exception as exc:  # 协议错误、连接断开、超时等
            return False, f"调用工具 {name} 失败：{type(exc).__name__}: {exc}"
        text = result_to_text(result)
        if getattr(result, "isError", False):
            return False, f"工具返回错误：{text}"
        return True, text


def assistant_to_dict(msg: Any) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": msg.content or "",
        "tool_calls": [
            {"id": tc.id, "type": "function", "function": {"name": tc.function.name, "arguments": tc.function.arguments}}
            for tc in msg.tool_calls
        ],
    }


async def run_agent(toolbox: MCPToolbox, messages: list[dict[str, Any]]) -> str:
    # 每轮用户提问前刷新一次工具列表，避免 Server 更新工具后 Host 还拿着旧 schema
    tools = await toolbox.refresh()

    for turn in range(1, MAX_TURNS + 1):
        resp = await llm.chat.completions.create(model=MODEL, messages=messages, tools=tools, tool_choice="auto")
        choice = resp.choices[0]
        msg = choice.message
        print(f"\n[round {turn}] finish_reason={choice.finish_reason} content={msg.content!r}")

        if not msg.tool_calls:
            messages.append({"role": "assistant", "content": msg.content or ""})
            return msg.content or ""

        messages.append(assistant_to_dict(msg))
        for tc in msg.tool_calls:
            raw = tc.function.arguments or "{}"
            try:
                args = json.loads(raw)
                if not isinstance(args, dict):
                    raise ValueError("arguments 不是对象")
            except (json.JSONDecodeError, ValueError) as exc:
                print(f"  -> {tc.function.name} 参数非法: {raw!r} ({exc})")
                messages.append({"role": "tool", "tool_call_id": tc.id, "content": f"参数不是合法的 JSON 对象：{raw!r}，请修正后重试。"})
                continue
            ok, text = await toolbox.call(tc.function.name, args)
            print(f"  -> tools/call {tc.function.name}({json.dumps(args, ensure_ascii=False)}) ok={ok}")
            print(f"     <- {text[:180]}")
            messages.append({"role": "tool", "tool_call_id": tc.id, "content": text})

    messages.append({"role": "assistant", "content": "这个请求处理轮数过多，已停止并转交人工客服。"})
    return messages[-1]["content"]


async def main() -> None:
    user_question = sys.argv[1] if len(sys.argv) > 1 else "订单 A1024 我要退款 3000 元，能直接退吗？"

    params = StdioServerParameters(command=sys.executable, args=[SERVER_SCRIPT], env={**os.environ})
    print(f"[host] 启动 MCP Server: {sys.executable} {SERVER_SCRIPT}")
    async with stdio_client(params) as (read_stream, write_stream):
        async with ClientSession(read_stream, write_stream) as session:
            init = await session.initialize()
            print(f"[mcp] 已连接 server={init.serverInfo.name} protocol={init.protocolVersion}")
            print(f"[mcp] server capabilities={init.capabilities.model_dump(exclude_none=True)}")

            toolbox = MCPToolbox(session)
            messages: list[dict[str, Any]] = [
                {"role": "system", "content": "你是企业售后助手。订单、规则相关事实必须来自工具；金额超过 2000 元必须人工审核，不能直接退款。"},
                {"role": "user", "content": user_question},
            ]
            answer = await run_agent(toolbox, messages)
            print("\n=== 最终回答 ===\n" + answer)


if __name__ == "__main__":
    asyncio.run(main())
```

## 跑一遍，看调试输出

```bash
python host.py "订单 A1024 我要退款 3000 元，能直接退吗？"
```

预期输出（工具名、措辞、`capabilities` 的具体字段随 SDK 版本略有差异）：

```text
[host] 启动 MCP Server: C:\Python312\python.exe E:\after-sales-mcp\server.py
[mcp] 已连接 server=after-sales-mcp protocol=2025-06-18
[mcp] server capabilities={'tools': {'listChanged': True}}
[mcp] 发现 3 个工具: check_refund_policy, create_refund, get_order
[round 1] finish_reason=tool_calls content=None
  -> tools/call get_order({"order_id": "A1024"}) ok=True
     <- {"ok":true,"order_id":"A1024","amount":3000,...}
[round 2] finish_reason=tool_calls content=None
  -> tools/call check_refund_policy({"order_id": "A1024", "refund_amount": 3000}) ok=True
     <- {"ok":true,"order_id":"A1024","refund_amount":3000,"allowed":true,"need_manual_review":true,...}
[round 3] finish_reason=stop content='订单 A1024 可以申请退款，但退款金额 3000 元超过了 2000 元的人工审核阈值……'
```

再试两个用例，专门验证错误路径：

```bash
python host.py "查一下订单 X9999 的详情"
python host.py "订单 A1025 退款 199 元，原因写尺码不合适，直接帮我退"
```

第一个会看到 `get_order` 返回 `{"ok": false, "error": "ORDER_NOT_FOUND"}`——注意这是业务失败，`isError` 是 `false`，`ok=True`，模型会据此告诉用户“没找到这个订单”，而不是武断地说“不存在”。第二个会看到模型先调 `check_refund_policy`，确认 `need_manual_review=false` 后调 `create_refund`，返回 `refund_id=R0001`。

那什么情况下会触发 `isError`？如果 Server 里参数校验失败（比如 `refund_amount` 传了负数，Pydantic 校验不过），或者工具函数直接抛了异常，SDK 会把结果标成 `isError: true`。Host 这边的处理是：`ok=False`，文本加上“工具返回错误：”前缀，照常回填，让模型自己组织解释或重试。

## 顺手把 LangChain 适配也看一眼

如果你项目里已经在用 LangChain，不想自己维护 ClientSession 和循环，可以用官方维护的适配包 `langchain-mcp-adapters`，核心是 `MultiServerMCPClient`：

```bash
pip install langchain-mcp-adapters langchain-openai
```

```python
import asyncio
from langchain.agents import create_agent          # LangChain v1；老版本是 create_react_agent
from langchain_mcp_adapters.client import MultiServerMCPClient
from langchain_openai import ChatOpenAI


async def main() -> None:
    client = MultiServerMCPClient(
        {
            "after-sales": {
                "transport": "stdio",
                "command": "python",
                "args": ["server.py"],
            },
            "remote-kb": {
                "transport": "streamable_http",
                "url": "http://127.0.0.1:8000/mcp",
                "headers": {"Authorization": "Bearer your-token"},
            },
        }
    )
    tools = await client.get_tools()          # 自动完成 initialize + list_tools + schema 转换
    print([t.name for t in tools])

    model = ChatOpenAI(model="deepseek-chat", base_url="https://api.deepseek.com", api_key="sk-...")
    agent = create_agent(model, tools)
    result = await agent.ainvoke({"messages": [{"role": "user", "content": "订单 A1024 能退吗？"}]})
    print(result["messages"][-1].content)


asyncio.run(main())
```

它替你做的事，和咱们手写的 `MCPToolbox` 一样：连接管理、`initialize`、`list_tools`、转成 LangChain Tool、在 Agent 循环里调用。选哪个？

| 场景 | 建议 |
| --- | --- |
| 学习、调试、要加人工确认/权限拦截/审计/自定义错误策略 | 手写 Host，逻辑全在你手里 |
| 已有 LangChain/LangGraph 项目，想快速接几个 MCP Server | `MultiServerMCPClient`，但拦截逻辑要挂到中间件或自定义节点 |
| 工具列表需要按用户动态过滤、多 Server 工具名冲突要处理 | 自己写一层 toolbox 管理，再决定要不要交给框架 |

PS：`MultiServerMCPClient` 的配置字段（`transport`、`command`、`args`、`url`、`headers`）在不同版本可能有细微差别，遇到报错先查你装的那个版本的 README。另外 `client.get_tools()` 每次调用都会重新建立连接去拉工具，不是常驻连接——如果你需要会话级的连接（比如 Server 端要维护每个用户的会话状态），还是得自己用 ClientSession 管。

## 排错小记：工具列出来了，模型却不调用

手写 Host 时最常见的困惑不是报错，而是“一切都连上了，工具也列出来了，模型就是不调”。这时候别瞎改提示词，按顺序查四件事。

第一，看转换后的 schema 到底长什么样。在 `refresh()` 之后加一行 `print(json.dumps(toolbox.openai_tools, ensure_ascii=False, indent=2))`，确认 `type`、`function.name`、`parameters` 三层结构都在，`parameters.type` 是 `"object"`，`properties` 里参数名和描述都有。有一半的“模型不调用”是因为 schema 结构不对，模型根本没把它当工具看。

第二，看系统提示词有没有把模型往“直接回答”上带。如果 system 里写着“请简洁回答用户问题，不要调用外部服务”，模型当然老老实实自己编。售后场景的提示词应该明确写“订单和规则相关的事实必须来自工具返回”。

第三，看工具描述是否说清了“什么时候用”。`get_order` 的描述如果只写“查询订单”，模型可能觉得用户问“能不能退款”是在问规则而不是查订单。把“用户提到订单号、需要确认订单金额或状态时调用”写进去，命中率立刻不一样。

第四，看用户的问题里有没有可用的参数。用户说“帮我退一下”，没给订单号，模型要么追问、要么瞎编一个 `A1024`。Host 可以在系统提示词里明确“缺少订单号时先向用户询问，不要猜测订单号”，也可以在工具实现里对不存在的订单返回清晰错误，让模型学会纠正。

把这四步走完，大部分“模型不调工具”的问题都能定位。真定位不了，就把每轮发给模型的 `messages` 和 `tools` 完整落盘，拿去看模型实际收到了什么——十有八九和你脑子里以为的不一样。

## 常见坑

**坑一：工具定义被模型“看不见”。**

最常见的原因是 `parameters` 缺 `type: "object"`，或者传了空 `inputSchema`。咱们在 `mcp_tool_to_openai` 里做了兜底。还有一个原因是 description 太长被截断，或者工具太多被模型忽略——先减工具、再改描述。

**坑二：把 `result.content` 直接 `str()` 塞给模型。**

`str(result.content)` 出来的东西长这样：`[TextContent(type='text', text='{"ok": true, ...}', annotations=None, ...)]`。模型能读，但多了一堆噪音，还浪费 Token。应该像 `result_to_text` 那样只取 `text` 字段。

**坑三：接口异常时循环直接崩。**

`call_tool` 可能抛 `McpError`（协议层），也可能因为 Server 进程挂了抛连接异常。`MCPToolbox.call` 里全部兜住了，转成 `ok=False` 的错误文本回填。要是你的 Host 里没兜，一个工具报错就能让整个对话失败。

**坑四：只拉一次工具列表。**

有的同学在 `main` 里 `list_tools` 一次，然后整个会话都用这份。如果 Server 半路更新了工具，Host 还在用旧 schema，模型调新工具会被 `MCPToolbox.call` 里的未知工具检查拦下。咱们的做法是每轮用户提问前刷新，简单可靠。代价是每轮多一次 JSON-RPC 往返，本地 stdio 也就毫秒级，完全可接受。

**坑五：并行工具调用只回填一条。**

模型一次返回两个 `tool_call`，咱们的 `for tc in msg.tool_calls` 会依次 `await`，没问题。如果你改成 `asyncio.gather` 并发，注意用 `asyncio.gather` 的结果顺序对应 `msg.tool_calls` 的顺序，再逐条 append，别把 id 配错。

**坑六：工具名冲突。**

多个 Server 都有 `get_order` 或者 `search` 的时候，直接把所有工具塞给模型就撞名了。3.10 会讲多 Server 聚合时的命名前缀策略，这里先知道有这回事。

## 本节小结

- Host 的本职工作有五件：连接管理、能力发现（分页与刷新）、Schema 映射、调用循环、结果规范化（content 文本提取、`isError`、协议异常）；缺一件都会表现成“模型不会用工具”或“一用就崩”。
- Schema 映射公式：`{type: "function", function: {name, description, parameters: inputSchema}}`，补 `type: "object"`，校验工具名长度；`content[]` 只取文本，非文本内容做 JSON 兜底。
- `isError: true` 是业务失败，要加标记回填给模型；协议异常/连接异常由 toolbox 兜住，同样转成文本，保证循环永远能继续或优雅停止。
- 工具列表在每轮提问前刷新一次最稳妥；工具少时全量拉取 + 分页游标就够了。
- 手写 Host 透明可控，适合要加人工确认、权限、审计的场景；`MultiServerMCPClient` 适合已有 LangChain 项目快速接入，二者底层做的事相同。
