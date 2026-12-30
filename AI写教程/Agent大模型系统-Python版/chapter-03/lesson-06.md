# 3.6 MCP 连接方式：stdio、Streamable HTTP 与远程调用
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

前面几节咱们一直用 `stdio`：Host 一启动，就把 `server.py` 当子进程拉起来，父子进程之间通过标准输入输出传 JSON-RPC。

在本地开发时，这很舒服，不用开端口、不用配地址。但你只要多想一步就会发现问题：如果售后 Server 要部署在公司的服务器上，给全公司几百个客服 Agent 共用，总不能让每个 Host 都在自己电脑上跑一份 `server.py` 吧？订单数据在服务器上，权限和审计也要统一管，这时候就得换传输方式了。

这一节咱们把 MCP 的两种标准传输讲清楚：**stdio** 和 **Streamable HTTP**。顺便把鉴权、超时、重连、排错这些上线一定会碰到的事过一遍。

## stdio：本地子进程

stdio 传输的规则，官方文档写得很直白：

- Client 启动 Server 子进程；
- Server 从 **stdin** 读 JSON-RPC 消息，往 **stdout** 写 JSON-RPC 消息；
- 消息按行分隔，一条消息一行，里面不能有换行；
- Server 可以往 **stderr** 写日志，Client 可以收集也可以忽略；
- **Server 绝不能往 stdout 写任何不是合法 MCP 消息的东西**；Client 也不能往 stdin 写非协议内容。

咱们画一下：

```text
┌─────────────── Host 进程 ───────────────┐
│  ClientSession                          │
│    write_stream ──▶ 子进程 stdin         │
│    read_stream  ◀── 子进程 stdout        │
│    stderr 日志   ◀── 子进程 stderr（可选）│
└─────────────────────────────────────────┘
                 │ spawn: python server.py
                 ▼
        ┌──────────────────┐
        │  MCP Server 子进程 │
        │  工具 / 资源 / 提示  │
        └──────────────────┘
```

**适合 stdio 的场景：**

- 本地开发、调试、学习；
- 能力就在本机：读本地文件、查本地 SQLite、调本地工具；
- 一个用户对应一个 Server 进程，天然隔离，不需要额外的鉴权协议（但身份还是要传，见 3.9）。

**不适合 stdio 的场景：**

- 多个用户共享同一份业务数据和权限（每个 Host 起一个进程，权限没法集中管）；
- Server 要部署在远程服务器上、跨网络访问；
- 需要在 Server 侧做统一审计、限流、监控。

**stdio 的三个实操细节：**

第一，用 `sys.executable` 而不是字符串 `"python"`。Host 用 `StdioServerParameters(command=sys.executable, args=[...])`，能保证拉起来的是同一个虚拟环境里的解释器。写死 `"python"` 的话，Windows 上可能找不到命令，或者跑到系统 Python 上，然后你得到一个极其迷惑的 `ModuleNotFoundError: No module named 'mcp'`。

第二，日志只能走 stderr。FastMCP 内部的 logger 默认输出到 stderr，所以一般不会出问题；但你自己加 `print()` 就会把协议弄坏。正确做法是用 `logging`：

```python
import logging
logging.basicConfig(level=logging.INFO, stream=__import__("sys").stderr)
logger = logging.getLogger("after-sales")
logger.info("server starting")  # 走 stderr，不污染 stdout
```

第三，传环境变量。Host 里的 `StdioServerParameters(env={**os.environ, "AFTER_SALES_ACTOR": "agent:1001", "AFTER_SALES_TENANT": "t_acme"})` 会把环境变量传给子进程，这是 stdio 下传身份上下文最朴素也最可靠的方式之一（3.9 会正式用它）。

## Streamable HTTP：远程调用的标准

从协议版本 `2025-03-26` 开始，MCP 引入了 Streamable HTTP，用来取代更早的 `2024-11-05` 里的 HTTP+SSE 传输。旧版 HTTP+SSE 需要两个端点（一个 `GET /sse` 建流、一个 `POST /messages` 发消息），现在已经被标记为向后兼容用途了，新项目不要再照着旧教程搭。

Streamable HTTP 的模型是这样的：

- Server 提供一个**单一的 HTTP 端点**，通常叫 `/mcp`，它同时支持 POST 和 GET；
- Client 每发一条 JSON-RPC 消息，就发一个 `POST /mcp`，请求头 `Content-Type: application/json`，`Accept` 必须同时包含 `application/json` 和 `text/event-stream`；
- 如果这条消息是请求，Server 可以返回 `Content-Type: application/json` 的单个 JSON 响应，也可以返回 `text/event-stream`，用 SSE 流式地先推通知/请求，再推最终响应；
- 如果 Client 发的是响应或通知，Server 成功接收就回 `202 Accepted`，没有响应体；
- Client 可以发 `GET /mcp` 打开一条 SSE 流，接收 Server 主动推送的消息；
- 会话管理靠响应头里的 `Mcp-Session-Id`，Client 后续请求要带上它；
- 协议版本 `2025-06-18` 起，Client 还要在请求头带 `MCP-Protocol-Version`，值是握手时协商出来的版本。

```text
Client                                    Server（/mcp 单一端点）
  │ ── POST /mcp  initialize ────────────▶ │
  │ ◀── 200 + Mcp-Session-Id + result ──── │
  │ ── POST /mcp  notifications/initialized（带 session id） ─▶ │ 202 Accepted
  │ ── POST /mcp  tools/list ────────────▶ │
  │ ◀── 200 application/json ───────────── │
  │ ── POST /mcp  tools/call ────────────▶ │
  │ ◀── 200 text/event-stream（可多事件）── │
  │ ── GET  /mcp  （可选）接收服务端推送 ──▶ │
```

官方还给了几条安全要求，做远程部署时必须当回事：

- Server 要校验 `Origin` 请求头，防 DNS rebinding；Origin 不合法直接 403；
- 本地运行时只绑定 `127.0.0.1`，别绑 `0.0.0.0`；
- 所有连接都要做鉴权。

## 在 FastMCP 里切换传输

FastMCP 切换传输只要改 `mcp.run()` 的参数。新建 `server_http.py`：

```python
from server import mcp  # 复用 3.4 写好的 FastMCP 实例和所有工具/资源/提示词

if __name__ == "__main__":
    mcp.settings.host = "127.0.0.1"
    mcp.settings.port = 8000
    mcp.run(transport="streamable-http")   # 默认路径 /mcp
```

启动：

```bash
python server_http.py
```

终端会输出类似 `Uvicorn running on http://127.0.0.1:8000`，MCP 端点就是 `http://127.0.0.1:8000/mcp`。如果 8000 端口被占用，改 `mcp.settings.port`；要换路径可以改 `mcp.settings.streamable_http_path`（不同版本属性名可能略有不同，改之前先看一眼 `mcp.settings` 里有什么）。

PS：设置 host/port 的写法在 SDK 版本之间有过变化，有的版本也支持 `FastMCP("name", host="127.0.0.1", port=8000)` 这种构造参数。最稳的是启动后看终端打印的地址，以它为准。

先用 `curl` 探一下握手（PowerShell 里用 `curl.exe`，或者直接换成下面客户端代码）：

```bash
curl -i -X POST http://127.0.0.1:8000/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl-probe","version":"0.1.0"}}}'
```

你会看到响应头里有 `mcp-session-id: ...`，响应体是 `initialize` 的 result（JSON 或者 SSE 格式，取决于 Server 选择）。如果返回 `406 Not Acceptable`，八成是 `Accept` 头少了 `text/event-stream`；如果返回 `400`，检查 JSON 和 `Content-Type`。

再用 Python 连上去。新建 `client_http.py`：

```python
import asyncio
import os

from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client  # 新版 SDK 里也可能叫 streamable_http_client


async def main() -> None:
    url = os.environ.get("MCP_URL", "http://127.0.0.1:8000/mcp")
    token = os.environ.get("AFTER_SALES_TOKEN", "dev-token")
    headers = {"Authorization": f"Bearer {token}"}

    async with streamablehttp_client(url, headers=headers) as (read, write, _get_session_id):
        async with ClientSession(read, write) as session:
            init = await session.initialize()
            print("connected:", init.serverInfo.name, "protocol:", init.protocolVersion)
            tools = await session.list_tools()
            print("tools:", [t.name for t in tools.tools])
            result = await session.call_tool("get_order", {"order_id": "A1024"})
            print("get_order ->", result.content[0].text)


if __name__ == "__main__":
    asyncio.run(main())
```

不同版本的 SDK 里这个客户端函数名有 `streamablehttp_client` 和 `streamable_http_client` 两种，签名也略有差别（新版的 `streamable_http_client` 可能要求你传入一个 `httpx.AsyncClient`）。运行前先确认一下：

```bash
python -c "import mcp.client.streamable_http as m; print([n for n in dir(m) if 'client' in n])"
```

打印出哪个名字，就用哪个；它返回的元素个数也可能是 2 个或 3 个，第三个通常是获取 session id 的函数。这种小差异不值得死记，会查就行。

## 鉴权：Bearer 与 OAuth 简述

本地 stdio 下，Server 是 Host 拉起来的子进程，信任边界就在本机，身份通过环境变量传就行。一旦上了 HTTP，Server 暴露在网络上，就必须有鉴权。

**最常用的两种：**

1. **API Key / Bearer Token**：Host 在请求头里带 `Authorization: Bearer <token>`，Server 的中间件校验签名、过期时间、租户和角色。适合企业内部服务、服务间调用。咱们在 3.9 会用 HMAC 签名的 token 演示这一套。
2. **OAuth 2.1**：面向第三方授权，比如让用户的 MCP 客户端去访问一个外部 SaaS 的 MCP Server。MCP 规范里有一整套授权框架：Client 发现受保护资源元数据、走 OAuth 流程拿 access token、Server 校验 token 的 audience 等。这块细节多，实际项目通常交给网关或现成的身份服务处理，你知道“远程 MCP 的授权基于 OAuth 标准流程、token 要校验 audience、token 绝不能经由模型传递”就够了。

几个硬规则，不管用哪种方式都成立：

- **token 存在 Host 的凭据存储或环境变量里，不放进对话上下文，不让模型看见。**
- **身份不是工具参数。** 工具签名里不要有 `user_id`、`role`、`tenant_id`，Server 从 token 或进程环境里解析身份。
- **Server 端每个请求都要重新校验。** 不能只在握手时校验一次，然后整个会话都信任。

## 超时与重连

本地调用毫秒级返回，远程调用就不一定了。网络抖动、Server 重启、反向代理断流，都是常态。

**超时**：SDK 的 `ClientSession` 支持 `read_timeout_seconds`（`datetime.timedelta`），HTTP 客户端也可以在构造 `httpx` 客户端时设超时。但比设超时更重要的是：**不要让一个 HTTP 请求挂着等人类审批**。超过几十秒的工具调用，应该改成“提交任务 + 返回 task_id + 轮询/通知”，3.7 会专门讲。

**重连与重试**：

- **只对只读、幂等的调用做自动重试**，比如 `tools/list`、`get_order`、`check_refund_policy`；写操作（`create_refund`）不要盲目重试，重试要靠幂等键兜底（3.9）。
- 重试用指数退避加随机抖动，比如 0.5s、1s、2s、4s，最多 3 次，避免 Server 刚重启就被一堆重试打爆。
- HTTP 会话过期（Server 回 404 或明确提示 session 失效）时，重新 `initialize` 再重试。
- SSE 流断了，SDK 会按 `Last-Event-ID` 尝试恢复；如果 Server 没实现事件存储，恢复不了就重新握手。
- stdio 子进程挂了，Host 要能发现（读流结束/异常），重启子进程并重新 `initialize`、`list_tools`，而不是拿着死掉的 session 继续发消息。

```python
import asyncio
from datetime import timedelta

from mcp import ClientSession


async def list_tools_with_retry(read, write, attempts: int = 3):
    async with ClientSession(read, write, read_timeout_seconds=timedelta(seconds=30)) as session:
        await session.initialize()
        for i in range(attempts):
            try:
                return await session.list_tools()
            except Exception as exc:
                if i == attempts - 1:
                    raise
                wait = 0.5 * (2 ** i)
                print(f"list_tools 失败（{type(exc).__name__}），{wait}s 后重试")
                await asyncio.sleep(wait)
```

## 怎么选：一张表

| 维度 | stdio | Streamable HTTP |
| --- | --- | --- |
| 部署位置 | 与 Host 同机，子进程 | 独立服务，可远程 |
| 多用户/多租户 | 一个 Host 一个进程，难集中治理 | 天然支持，统一鉴权与审计 |
| 鉴权 | 进程环境/启动参数 | 请求头 Bearer / OAuth |
| 延迟 | 本机，极低 | 有网络开销 |
| 扩缩容/监控 | 基本没有 | 可挂网关、可观测 |
| 适用阶段 | 本地开发、单机工具、个人使用 | 团队共享、生产服务、跨系统 |
| 典型坑 | print 污染 stdout、子进程泄漏 | 会话头、CORS、代理超时、token 过期 |

一句话：**本地个人用 stdio，团队共享上 HTTP。** 还有一条：不要在生产环境里用 stdio 把业务 Server 发给每个 Host 去跑——那就等于把数据库和权限散落到每个人电脑上。

## 排错清单

| 现象 | 可能原因 | 怎么查 |
| --- | --- | --- |
| 连上就断，日志报 JSON 解析错误 | Server 里 `print()` 或第三方库往 stdout 写东西 | 直接运行 Server，看有没有非 JSON 输出；日志改走 stderr |
| `Connection closed` / 子进程立刻退出 | 依赖没装、路径不对、用了别的 Python 解释器 | 用 `sys.executable`；手动跑一遍 `python server.py` 看报错 |
| `404 Not Found` | 路径不对（`/mcp` vs `/sse`）、用了旧 SSE 端点 | 确认 `streamable_http_path` 和客户端 URL 一致 |
| `406 Not Acceptable` | 请求头 `Accept` 缺 `application/json` 或 `text/event-stream` | 用 SDK 客户端或按规范补全 Accept |
| `400 Bad Request`、提示缺 session | 没带 `Mcp-Session-Id`，或把旧的 session id 用在了新会话 | 用 SDK，别手拼 HTTP 请求；检查会话是否过期 |
| `401 Unauthorized` | token 缺失/过期/audience 不对 | 打印请求头（别打印 token 全文）、检查中间件日志 |
| 浏览器 Host 报 CORS | Server 没配跨域 | 在 ASGI 外层加 CORS 中间件，限制允许的来源 |
| `Address already in use` | 端口被占 | 换端口或杀掉残留进程 |
| 调用总超时 | 工具本身慢，或者中间有代理限制 | 看 Server 日志；把耗时操作改成异步任务 |
| HTTP 正常、stdio 正常，但 Host 里工具列表为空 | 工具注册了但没被 `list_tools` 拿到，或连接没握手完 | 看 `initialize` 的 capabilities 有没有 `tools`；Inspector 里复现 |

## 本节小结

- stdio 是 Host 拉起子进程、按行通过 stdin/stdout 传 JSON-RPC 的传输方式，简单、本机、无需网络；铁律是 stdout 只能写合法 MCP 消息，日志一律走 stderr，拉起子进程用 `sys.executable`。
- Streamable HTTP 是单个端点（`/mcp`）上的 POST/GET 传输，支持 JSON 或 SSE 响应、`Mcp-Session-Id` 会话头、`MCP-Protocol-Version` 请求头；旧的 HTTP+SSE 已被取代；远程部署要校 Origin、绑本地、做鉴权。
- 鉴权：stdio 用进程环境/启动参数传身份，HTTP 用 Bearer 或 OAuth；token 放 Host 凭据存储，身份永远不做工具参数，Server 每个请求都要校验。
- 超时方面，长耗时操作应改成“返回 task_id + 轮询/通知”；重试只针对只读幂等调用，指数退避加抖动；会话失效重新握手，子进程挂了重启并重新发现工具。
- 选型一句话：本地个人用 stdio，团队共享上 HTTP；排错从“输出有没有污染 stdout、路径/请求头/会话对不对、token 和超时有没有问题”三条线开始查。
