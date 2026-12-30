# 3.1 MCP 原理、Tool Calling 与能力连接：章介绍
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

前面两章，咱们把大模型这只“脑子”从里到外翻了一遍。它怎么分词、怎么预测下一个 Token、怎么被 Temperature 影响得时而靠谱时而胡说，甚至怎么在推理模式和普通模式之间切换——这些你都见过了。

但你应该也隐约感觉到一个事：光有脑子，不够用。

你问它“订单 A1024 现在退款到哪一步了”，它能给你编出一段特别像样的回答，什么“您的退款已提交财务，预计 3 个工作日到账”，语气专业、格式工整，就是——没有一个字是真的。因为它压根没见过你的订单库，也没法帮你点一下“提交退款”。

这一章要解决的，就是这个“编得挺像，但啥也没干”的问题。

## 先做个小实验：模型说“我查一下”，它查了吗

咱们先别急着讲概念，直接看现象。

假设你手里有一个查订单的函数，数据就一条：订单 A1024，金额 3000 元，普通商品，签收 3 天，状态是已支付。你把这个函数的名字、作用、参数格式，写成一段 JSON Schema，连同用户的问题“帮我看看订单 A1024 能不能退款”一起发给模型。

你猜模型会返回什么？

很多同学第一反应是：“它应该返回订单信息吧？”——不对。它返回的是这样一段东西：

```text
content = null
tool_calls = [
  {
    "id": "call_0f3a...",
    "type": "function",
    "function": {
      "name": "get_order",
      "arguments": "{\"order_id\": \"A1024\"}"
    }
  }
]
```

注意看，它没有给你订单内容，它给你的是一张“点菜单”：我要调 `get_order`，参数是 `order_id=A1024`。

然后呢？然后就没然后了。模型停在这儿，等着你把执行结果喂回去。你不喂，它就卡住；你要是硬让它继续，它就会开始编。

这就是这一章一切的起点，咱们必须先把这句话刻进脑子里：

**模型只“提议”调用工具，真正去执行的永远是你的应用程序。**

这句话听起来像废话，但后面你会看到，很多线上事故、安全事故、重复退款，都是因为有人忘了这句话——要么以为模型会自己执行，要么反过来，把模型返回的参数当成“可信输入”直接往数据库里塞。

## Agent 缺的不是脑子，是“手脚”和“门禁”

咱们把 Agent 想象成一个刚入职的客服实习生，脑子挺好使，但：

- 他看不到订单系统，得有人给他查；
- 他不能直接点“退款”，得走流程；
- 他记不住昨天聊过什么，得有人帮他记；
- 他偶尔会自作主张，得有人在关键动作前拦一下。

对应到技术上就是四件事：

1. **能连上外部系统**：查订单、读规则、写退款单、发通知。这就是这一章要讲的“能力连接”。
2. **能让模型知道有哪些能力、怎么用**：工具的名字、描述、参数 Schema。
3. **能安全地执行**：权限、幂等、人工确认、审计。这部分在后半章会越讲越重。
4. **能把执行结果组织回模型**：工具结果怎么回填、多轮怎么循环、长任务怎么等。

前两件事，是 Tool Calling 和 MCP 的地盘；后两件事，是工程实践的地盘。这一章的顺序，也大致是按这个来的：先跑通“提议—执行—回填”的循环，再把它标准化成协议，再把权限、幂等、长任务一层层加上去。

## Tool Calling 和 MCP 到底什么关系

这俩词经常被混着说，咱们先掰扯清楚。

**Tool Calling（工具调用）**，有时候也叫 Function Calling，指的是模型 API 层面的一种能力：你在请求里带上 `tools` 列表，模型如果觉得需要，就在回复里返回 `tool_calls`，说明它想调哪个工具、带什么参数。它是一套“模型和应用之间的约定”，只活在一次 API 请求里。

**MCP（Model Context Protocol）**，是一套开放协议，解决的是另一个问题：这些工具、资源、提示词，由谁来提供、怎么被发现、怎么被调用、怎么和不同的应用对接。它把“能力提供方”（Server）和“能力使用方”（Host，比如你的 Agent、IDE、聊天客户端）解耦了。

打个比方吧。

Tool Calling 像是“点菜”：顾客（模型）看着菜单，喊一句“来一份宫保鸡丁，不要辣”，后厨（你的应用）负责做。菜单是每家店自己写的，点菜的方式也归这家店自己定。

MCP 像是“外卖平台的统一接口”：不管你是川菜馆、奶茶店还是药店，都按平台规定的格式挂菜单、接单、出餐。平台换了哪个顾客端（App、小程序、网页），店家不用改；店家换了哪家平台，顾客的点单方式也不用改。

更准确地说：

| 维度 | Tool Calling | MCP |
| --- | --- | --- |
| 解决的问题 | 模型怎么表达“我要调工具” | 工具/资源/提示词怎么被提供、发现、调用 |
| 参与者 | 模型 ↔ 你的应用 | Host ↔ Client ↔ Server |
| 定义工具在哪 | 写在你的应用代码里 | 写在 Server 里，Host 通过 `tools/list` 发现 |
| 调用怎么走 | 你的应用本地函数 | JSON-RPC 消息，可能跨进程、跨机器 |
| 复用性 | 每个 Host 重写一遍 | 写一次 Server，多个 Host 复用 |
| 谁决定执行 | 还是你的应用 | 还是 Host，MCP 不替你做决定 |

所以它俩不是替代关系，是搭配关系：MCP 负责“把能力端上来”，Tool Calling 负责“让模型开口点单”。哪怕用了 MCP，Host 里那个工具循环一行都不会少，只是循环里“执行工具”那一步，从调用本地函数变成了给 Server 发一条 `tools/call`。

PS：顺便说一句，MCP 里还有 Resources（资源）和 Prompts（提示词）两类能力，它们不经过模型“点单”，而是给 Host 或用户直接读取、直接使用的。这个咱们在 3.3、3.4 会细讲，先有个印象就行。

## 本章路线图

咱们把这一章的十二节排一下，你心里有个地图，后面不容易迷路：

```text
3.1 章介绍：为什么需要能力连接，Tool Calling 与 MCP 的关系（你在这儿）
3.2 手写 tool loop：不借任何框架，把“提议—执行—回填—继续生成”跑通
3.3 MCP 原理：Host / Client / Server、JSON-RPC、生命周期与能力协商
3.4 MCP Server：用官方 TypeScript SDK 的 McpServer 建模 Tools / Resources / Prompts，用 Inspector 验证
3.5 MCP Host：发现工具、Schema 映射、调用循环、错误处理，对比 LangChain 适配
3.6 传输方式：stdio 与 Streamable HTTP，本地与远程、鉴权与排错
3.7 退款审核实战：工具分级、人工确认、长任务、MCP Apps 与降级
3.8 项目实战（上）：售后 MCP 服务演示与结构拆解
3.9 项目实战（中）：权限隔离与幂等写入
3.10 项目实战（下）：长任务、审核队列、MCP Apps 与 Agent Host
3.11 简历与面试：项目怎么写、12 个高频问题
3.12 练习题：10 道题，带参考答案和评分要点
```

节奏大概是：3.2 和 3.3 打地基，3.4 到 3.6 把 MCP 的“写 Server、写 Host、选传输”三件套学会，3.7 往上叠业务难点，3.8 到 3.10 做一个能拿出去讲的完整项目，最后两节收口。

## 贯穿整章的案例：企业售后退款

技术案例最怕散，今天查天气、明天查股价，学完啥也没剩下。所以这一章咱们只用一条主线：**企业售后/退款**。

场景不复杂：用户在商城里买了东西，想退款。客服 Agent 要能查订单、查退款规则、判断要不要人工审核、创建退款单、把大额退款提交给主管审核。

里面有几个特别适合讲课的点：

- **规则是确定的**：普通商品签收 7 天内可退、生鲜不支持无理由、退款金额超过 2000 元必须人工审核。这些用代码写 `if` 清清楚楚，不需要模型猜。
- **有写操作**：创建退款单会动钱，必须考虑幂等、状态机、权限。
- **有长任务**：人工审核可能几分钟甚至几小时，不能让 Agent 干等着。
- **有权限边界**：客服 A 不能查客服 B 的客户订单，普通客服不能自己批自己的退款。
- **有降级需求**：审核确认界面，有的 Host 能渲染交互卡片，有的只能显示纯文本。

咱们会准备几笔固定订单，后面反复用：

| 订单号 | 商品 | 实付金额 | 签收 | 状态 | 备注 |
| --- | --- | --- | --- | --- | --- |
| A1024 | 普通商品 | 3000 元 | 3 天前 | 已支付 | 大额，触发人工审核 |
| A1025 | 普通商品 | 199 元 | 2 天前 | 已支付 | 小额，自动通过 |
| B2048 | 生鲜 | 258 元 | 1 天前 | 已支付 | 生鲜，不支持无理由 |
| C3072 | 普通商品 | 899 元 | 10 天前 | 已退款 | 已退过，状态机拦截 |

工具命名也固定下来，后面各节保持一致：

| 工具 | 作用 | 类型 |
| --- | --- | --- |
| `get_order` | 查询订单详情 | 只读 |
| `check_refund_policy` | 校验退款规则，给出是否允许、是否需要人工审核 | 只读 |
| `create_refund` | 创建退款单（小额自动通过） | 写入 |
| `submit_manual_review` | 提交人工审核任务，返回 `task_id` | 写入 / 长任务 |
| `get_review_task` | 查询审核任务状态 | 只读 |
| `decide_review` | 主管审批通过或驳回 | 危险 |

## 动手：最小工具调用体验

概念先放一放，咱们先跑一个最小例子，亲眼看一看“模型只提议、不执行”是什么感觉。

准备环境：Node.js 22 以上，装好 `openai` 包，配好 DeepSeek 的 API Key。

```bash
npm install openai dotenv
npm install -D tsx typescript
$env:DEEPSEEK_API_KEY="sk-你的key"     # PowerShell 写法；macOS/Linux 用 export DEEPSEEK_API_KEY=...
$env:DEEPSEEK_MODEL="deepseek-chat"   # 换成你账号下支持工具调用的模型名即可
```

也可以把这两个变量写进项目根目录的 `.env` 文件，代码里 `import "dotenv/config"` 会自动读取。

新建 `taste-tool-call.ts`：

```ts
import "dotenv/config";
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY!,
  baseURL: "https://api.deepseek.com",
});
const MODEL = process.env.DEEPSEEK_MODEL || "deepseek-chat";

// 假装这是咱们的订单库
const ORDERS: Record<string, Record<string, unknown>> = {
  A1024: { order_id: "A1024", amount: 3000, category: "普通商品", signed_days_ago: 3, status: "paid" },
};

const TOOLS: OpenAI.Chat.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "get_order",
      description: "根据订单号查询订单详情，返回金额、商品类型、签收天数、订单状态。只读操作。",
      parameters: {
        type: "object",
        properties: {
          order_id: { type: "string", description: "订单号，例如 A1024" },
        },
        required: ["order_id"],
      },
    },
  },
];

function get_order(order_id: string): Record<string, unknown> {
  const order = ORDERS[order_id];
  if (!order) {
    return { error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` };
  }
  return order;
}

// 模型的 tool_calls 联合类型里有 function 和 custom 两种，这里只处理 function
function isFunctionCall(
  tc: OpenAI.Chat.ChatCompletionMessageToolCall,
): tc is OpenAI.Chat.ChatCompletionMessageFunctionToolCall {
  return tc.type === "function";
}

async function main(): Promise<void> {
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    { role: "system", content: "你是企业售后助手。涉及订单信息时，必须先调用工具查询，不能凭空编造。" },
    { role: "user", content: "帮我看看订单 A1024 现在是什么情况，能不能退款？" },
  ];

  const resp = await client.chat.completions.create({ model: MODEL, messages, tools: TOOLS, tool_choice: "auto" });
  const msg = resp.choices[0].message;

  console.log("=== 第一次模型返回 ===");
  console.log("content    :", msg.content);
  console.log("finish_reason:", resp.choices[0].finish_reason);
  if (msg.tool_calls) {
    const tool_calls = msg.tool_calls.filter(isFunctionCall);
    for (const tc of tool_calls) {
      console.log("tool_call  :", tc.id, tc.function.name, tc.function.arguments);
    }

    // 手工追加 assistant 消息（带 tool_calls），再逐个执行并回填 tool 消息
    messages.push({
      role: "assistant",
      content: msg.content || "",
      tool_calls: tool_calls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.function.name, arguments: tc.function.arguments },
      })),
    });
    for (const tc of tool_calls) {
      const args = JSON.parse(tc.function.arguments || "{}");
      const result = get_order(args.order_id); // 注意：这里是应用在执行，不是模型
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(result),
      });
    }

    console.log("\n=== 把工具结果喂回去，再问一次 ===");
    const resp2 = await client.chat.completions.create({ model: MODEL, messages, tools: TOOLS, tool_choice: "auto" });
    console.log("最终回答:", resp2.choices[0].message.content);
  }
}

await main();
```

跑一下：`npx tsx taste-tool-call.ts`。你大概会看到这样的输出（工具调用 id、措辞每次会略有不同，这很正常）：

```text
=== 第一次模型返回 ===
content    : null
finish_reason: tool_calls
tool_call  : call_0b6f... get_order {"order_id":"A1024"}

=== 把工具结果喂回去，再问一次 ===
最终回答: 订单 A1024 的实付金额是 3000 元，属于普通商品，签收 3 天，当前状态为已支付（未退款）。是否可以退款还要看退款规则，比如超过 2000 元可能需要人工审核。
```

看到几个细节没有？

- 第一次返回的 `content` 是 `null`，`finish_reason` 是 `tool_calls`。它的全部“动作”就是那一条 `tool_call`。
- `arguments` 是一个**字符串**，不是对象。你得自己 `JSON.parse`，它也可能是非法 JSON（模型偶尔会多写个逗号）。
- 真正去查 `ORDERS` 的，是你写的 `get_order`。模型自始至终没碰过你的数据。
- 最后那句回答里，“超过 2000 元可能需要人工审核”是它自己补的——咱们根本没给它规则，这就是一次小型幻觉，也正好说明：**规则判断要交给代码，别交给模型嘴。**

这一节咱们停在这儿。3.2 会把这个手工流程写成一个完整的、带错误处理、并行调用和最大轮数限制的循环；3.3 开始，咱们看看 MCP 是怎么把这套东西标准化、让能力可以跨 Host 复用的。

## 几个容易一开始就想歪的点

在正式往下走之前，有几个观念我先给你打打预防针，省得后面绕弯。

**第一，不要为了用 MCP 而用 MCP。**

如果你只是给自己一个脚本加两三个本地函数，手写 tool loop 就够了，几十行代码，调试也直观。MCP 的价值在“复用”和“边界”：同一个能力要接多个 Host（比如你的 Agent、IDE、客服工作台都要用），或者能力属于另一个团队、另一套语言、另一个进程、另一台机器，这时候才值得上协议。咱们先学手写循环，就是为了让你明白 MCP 到底替你省了哪几步。

**第二，模型的能力上限，不等于系统的能力上限。**

一个 Agent 能不能把退款办好，关键不在模型多聪明，而在：工具拆得清不清楚、描述写得对不对、执行前有没有校验、出错后能不能恢复。这些都是工程问题，也是面试里真正能拉开差距的地方。模型可以换，这套东西换不了。

**第三，安全边界永远在应用侧。**

模型可能会被用户的话术诱导，去调本来不该调的工具；也可能自己编一个不存在的订单号；还可能把金额从 3000 写成 30000。所以在后面的项目里，身份、权限、幂等、金额校验，全部都在 Host 和 Server 的代码里兜底。提示词里写一句“请不要越权”是有用的，但不能当门禁。

**第四，长任务要当成常态来设计。**

真实业务里，查订单是毫秒级，但人工审核、对账、打款这些，动辄几分钟起。工具设计的时候就得想清楚：这次调用是同步返回结果，还是返回一个凭证（比如 `task_id`）让 Host 去等？这个咱们在 3.7 和 3.10 会专门练。

## 本节小结

- 大模型装了“脑子”，但看不到订单库、也不能真的提交退款；Agent 需要工具把“手脚”接上，而模型在 Tool Calling 里只负责**提议**调用哪个工具、带什么参数，执行权始终在应用手里。
- Tool Calling 是模型 API 层的约定，解决“模型怎么点单”；MCP 是 Host 与 Server 之间的开放协议，解决“能力怎么提供、发现和调用”。两者是搭配关系，用了 MCP，Host 里的工具循环仍然要写。
- 本章主线是一条路走到底：手写 tool loop → 理解 MCP 生命周期与三方角色 → 用官方 TypeScript SDK 的 `McpServer` 写 Server → 写 Host 做工具发现与调用 → 选 stdio/Streamable HTTP → 加上人工确认、长任务、权限与幂等 → 落到一个可讲成项目的售后 MCP 服务。
- 贯穿案例固定为“企业售后/退款”：订单 A1024（3000 元，超 2000 阈值需人审）、A1025（小额自动过）、B2048（生鲜不可无理由退）、C3072（已退款，状态机拦截），工具清单从 `get_order` 开始逐节补齐。
- 记住三句预防针：不为用而用、工程决定上限、安全边界在应用侧。
