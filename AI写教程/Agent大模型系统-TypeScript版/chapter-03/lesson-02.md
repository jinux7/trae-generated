# 3.2 Tool Calling 工具调用实战：手写循环调用链
> 第 3 章 · MCP 原理、Tool Calling 与能力连接

上一节那个 `taste-tool-call.ts` 只能算“看一眼”。它只处理一次工具调用、只支持一个工具、`JSON.parse` 炸了就整个脚本崩掉，模型要是连着调三轮，它立马就傻眼。

真实场景里，用户一句“订单 A1024 要退款，帮我看看能退多少”，Agent 至少得先查订单、再查规则，两轮工具调用，最后才组织回答。这中间模型可能一次返回两个工具调用，也可能把参数写成非法 JSON，还可能编一个根本不存在的工具名。

所以这一节，咱们不借任何框架，纯手写一个完整的工具循环。写完之后你会发现：所谓 Agent 的“行动能力”，核心就是这么几十行；MCP 后面要做的，是把“工具从哪来、怎么调”换成另一套更通用的机制，循环本身没变。

## 工具循环到底在循环什么

先别急着敲代码，咱们把状态流转画出来。

```text
                 ┌──────────────────────────────┐
                 │  messages（唯一的对话状态）    │
                 └──────────────┬───────────────┘
                                │ 带上 tools 发给模型
                                ▼
                 ┌──────────────────────────────┐
                 │  模型返回 assistant message    │
                 └───────┬──────────────┬───────┘
           没有 tool_calls │              │ 有 tool_calls（1 个或多个）
                          ▼              ▼
                 输出最终回答，结束    把这条 assistant 消息追加进 messages
                                      （必须原样带上 tool_calls）
                                             │
                                             ▼
                                  逐个执行：解析参数 → 校验 → 调实现
                                             │
                                             ▼
                                  每个 tool_call 回填一条 role=tool 消息
                                  （id 必须一一对应，失败也要回填）
                                             │
                                             └────▶ 回到最上面，再问一次模型
```

有四个规则，是这套循环的地基，你记牢了，后面用任何框架都不会晕：

**规则一：模型的“提议”要原样留在历史里。** 模型返回的那条 assistant 消息，带上了 `tool_calls`，你必须把它追加到 `messages` 里，再追加对应的 `tool` 消息。很多人写循环时只追加了工具结果，忘了追加 assistant 消息，下一次请求直接报错，或者模型完全不知道自己在等什么。

**规则二：一个 `tool_call_id` 对应一条 `tool` 消息，一个都不能少。** 模型一次返回 3 个调用，你只回填了 2 个，下一次请求 API 会直接拒绝。哪怕某个工具不存在、参数是烂的，也要回一条 `tool` 消息，内容写成错误说明，让模型知道“这条路走不通”。

**规则三：`arguments` 是字符串，要自己解析，还要防炸。** `JSON.parse` 要用 `try/catch` 包住；解析出来的也不一定是对象（可能是 `null`、数组）；字段可能缺失、类型不对。所有这些东西，都要转成一句模型看得懂的报错，而不是让你的进程抛异常。

**规则四：循环必须有上限。** 模型偶尔会陷入“调工具—看结果—再调同一个工具”的死循环，或者一直说“我还需要再查一下”。设一个 `max_turns`，比如 8，超了就停，返回一句兜底话术，并把 trace 记下来方便排查。

再补一句最重要的：**循环里“执行”那一步，是一个白名单分发器。** 模型说调 `get_order`，你就去注册表里找 `get_order`；模型说调 `delete_database`，注册表里没有，就回一条“未知工具”。绝对不能用 `eval`、不能用 `globalThis[name]` 这种动态反射去调任意函数——模型输出是不可信输入，这句话现在开始要变成肌肉记忆。

## 完整可运行代码

咱们在售后案例上写：两个只读工具 `get_order` 和 `check_refund_policy`，再加一个写入工具 `create_refund`（这一节先不管权限和幂等，3.9 再补）。

新建 `tool-loop.ts`：

```ts
import "dotenv/config";
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY!,
  baseURL: "https://api.deepseek.com",
});
const MODEL = process.env.DEEPSEEK_MODEL || "deepseek-chat";
const MAX_TURNS = 8;
const MANUAL_REVIEW_THRESHOLD = 2000;

interface Order {
  order_id: string;
  amount: number;
  category: string;
  signed_days_ago: number;
  status: string;
}

const ORDERS: Record<string, Order> = {
  A1024: { order_id: "A1024", amount: 3000, category: "普通商品", signed_days_ago: 3, status: "paid" },
  A1025: { order_id: "A1025", amount: 199, category: "普通商品", signed_days_ago: 2, status: "paid" },
  B2048: { order_id: "B2048", amount: 258, category: "生鲜", signed_days_ago: 1, status: "paid" },
  C3072: { order_id: "C3072", amount: 899, category: "普通商品", signed_days_ago: 10, status: "refunded" },
};
const REFUNDS: Array<Record<string, unknown>> = [];

const TOOLS: OpenAI.Chat.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "get_order",
      description: "按订单号查询订单详情（金额、商品类型、签收天数、订单状态）。只读，不修改任何数据。",
      parameters: {
        type: "object",
        properties: {
          order_id: { type: "string", description: "订单号，例如 A1024" },
        },
        required: ["order_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "check_refund_policy",
      description: "校验某笔订单按指定金额退款是否符合规则，返回是否允许退款、是否需要人工审核以及命中原因。只读。",
      parameters: {
        type: "object",
        properties: {
          order_id: { type: "string", description: "订单号" },
          refund_amount: { type: "number", description: "本次申请退款的金额，单位元" },
        },
        required: ["order_id", "refund_amount"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_refund",
      description: "为订单创建退款单。仅当 check_refund_policy 返回 allowed=true 且 need_manual_review=false 时调用；会写入数据。",
      parameters: {
        type: "object",
        properties: {
          order_id: { type: "string", description: "订单号" },
          refund_amount: { type: "number", description: "退款金额，单位元，必须大于 0" },
          reason: { type: "string", description: "退款原因，例如 尺码不合适" },
        },
        required: ["order_id", "refund_amount", "reason"],
        additionalProperties: false,
      },
    },
  },
];

// ---------------- 工具实现（真正干活的普通函数） ----------------

type ToolResult = { ok: boolean; [key: string]: unknown };

function get_order(order_id: string): ToolResult {
  const order = ORDERS[order_id.toUpperCase()];
  if (!order) {
    return { ok: false, error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` };
  }
  return { ok: true, ...order };
}

function check_refund_policy(order_id: string, refund_amount: number): ToolResult {
  const order = ORDERS[order_id.toUpperCase()];
  if (!order) {
    return { ok: false, error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` };
  }

  const reasons: string[] = [];
  if (order.status !== "paid") {
    reasons.push(`订单状态为 ${order.status}，不可退款`);
  }
  if (refund_amount <= 0 || refund_amount > order.amount) {
    reasons.push("退款金额必须大于 0 且不超过订单实付金额");
  }
  if (order.category === "生鲜") {
    reasons.push("生鲜商品不支持无理由退款");
  }
  if (order.signed_days_ago > 7) {
    reasons.push("已超过签收后 7 天无理由退款期限");
  }

  const allowed = reasons.length === 0;
  const need_manual_review = allowed && refund_amount > MANUAL_REVIEW_THRESHOLD;
  if (need_manual_review) {
    reasons.push(`退款金额 ${refund_amount} 元超过 ${MANUAL_REVIEW_THRESHOLD} 元，需人工审核`);
  }
  return {
    ok: true,
    order_id: order.order_id,
    refund_amount,
    allowed,
    need_manual_review,
    reasons,
  };
}

function create_refund(order_id: string, refund_amount: number, reason: string): ToolResult {
  const order = ORDERS[order_id.toUpperCase()];
  if (!order) {
    return { ok: false, error: "ORDER_NOT_FOUND", message: `订单 ${order_id} 不存在` };
  }
  if (refund_amount > MANUAL_REVIEW_THRESHOLD) {
    return { ok: false, error: "NEED_MANUAL_REVIEW", message: "金额超过阈值，不能自动创建退款单" };
  }
  const refund = {
    refund_id: `R${String(REFUNDS.length + 1).padStart(4, "0")}`,
    order_id: order.order_id,
    amount: refund_amount,
    reason,
  };
  REFUNDS.push(refund);
  order.status = "refunding";
  return { ok: true, ...refund, status: "approved" };
}

// 白名单注册表：工具名 -> (实现函数, 必填参数及类型)
// required 的 key 顺序就是传给实现函数的参数顺序
type ToolFn = (...args: any[]) => ToolResult;
interface RegistryEntry {
  fn: ToolFn;
  required: Record<string, "string" | "number">;
}

const REGISTRY: Record<string, RegistryEntry> = {
  get_order: { fn: get_order, required: { order_id: "string" } },
  check_refund_policy: { fn: check_refund_policy, required: { order_id: "string", refund_amount: "number" } },
  create_refund: { fn: create_refund, required: { order_id: "string", refund_amount: "number", reason: "string" } },
};

function executeToolCall(name: string, raw_arguments: string): [boolean, string, Record<string, unknown>] {
  // 执行单个工具调用，永远返回 [是否成功, 要回填给模型的文本, 解析后的参数]
  if (!(name in REGISTRY)) {
    return [false, `未知工具：${name}。可用工具只有：${Object.keys(REGISTRY).join(", ")}`, {}];
  }

  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw_arguments || "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return [false, '参数必须是 JSON 对象，例如 {"order_id": "A1024"}。', {}];
    }
    args = parsed as Record<string, unknown>;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [false, `参数不是合法 JSON（${message}），请重新生成参数后再调用。`, {}];
  }

  const { fn, required } = REGISTRY[name];
  for (const [key, expected_type] of Object.entries(required)) {
    if (!(key in args)) {
      return [false, `缺少必填参数 ${key}。`, args];
    }
    if (typeof args[key] !== expected_type) {
      return [false, `参数 ${key} 类型不正确。`, args];
    }
  }

  try {
    // 按 schema 里声明的参数顺序把参数展开传给实现函数
    const result = fn(...Object.keys(required).map((key) => args[key]));
    return [result.ok !== false, JSON.stringify(result), args];
  } catch (err) {
    // 业务实现里的意外错误，不把堆栈暴露给模型
    const error_name = err instanceof Error ? err.name : typeof err;
    return [false, `工具执行失败：${error_name}。`, args];
  }
}

// 模型的 tool_calls 联合类型里有 function 和 custom 两种，这里只处理 function
function isFunctionCall(
  tc: OpenAI.Chat.ChatCompletionMessageToolCall,
): tc is OpenAI.Chat.ChatCompletionMessageFunctionToolCall {
  return tc.type === "function";
}

function assistantMessageToDict(
  msg: OpenAI.Chat.ChatCompletionMessage,
): OpenAI.Chat.ChatCompletionAssistantMessageParam {
  return {
    role: "assistant",
    content: msg.content || "",
    tool_calls: (msg.tool_calls ?? []).filter(isFunctionCall).map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.function.name, arguments: tc.function.arguments },
    })),
  };
}

async function runAgent(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  max_turns: number = MAX_TURNS,
): Promise<string> {
  for (let turn = 1; turn <= max_turns; turn++) {
    const resp = await client.chat.completions.create({ model: MODEL, messages, tools: TOOLS, tool_choice: "auto" });
    const choice = resp.choices[0];
    const msg = choice.message;
    console.log(`\n[round ${turn}] finish_reason=${choice.finish_reason} content=${JSON.stringify(msg.content)}`);

    if (!msg.tool_calls) {
      messages.push({ role: "assistant", content: msg.content || "" });
      return msg.content || "";
    }

    // 规则一：把带 tool_calls 的 assistant 消息原样追加
    messages.push(assistantMessageToDict(msg));

    // 规则二：逐个执行，逐个回填，一个 id 都不能漏
    for (const tc of msg.tool_calls.filter(isFunctionCall)) {
      const [ok, text, args] = executeToolCall(tc.function.name, tc.function.arguments);
      console.log(`  -> call ${tc.id} ${tc.function.name}(${JSON.stringify(args)}) ok=${ok}`);
      console.log(`     result: ${text.slice(0, 160)}`);
      messages.push({ role: "tool", tool_call_id: tc.id, content: text });
    }
  }

  const fallback = "抱歉，这个请求我处理了多轮仍未完成，已转交人工客服。";
  messages.push({ role: "assistant", content: fallback });
  return fallback;
}

const history: OpenAI.Chat.ChatCompletionMessageParam[] = [
  {
    role: "system",
    content: "你是企业售后助手。订单和退款规则相关的事实必须来自工具返回，不能编造。金额超过 2000 元需要人工审核，你不能绕过。",
  },
  { role: "user", content: "订单 A1024 我要退款 3000 元，帮我看下能不能直接退。" },
];
const answer = await runAgent(history);
console.log("\n=== 最终回答 ===\n" + answer);
```

## 跑一遍，看完整 trace

执行 `npx tsx tool-loop.ts`，你会看到类似下面这样的过程（模型措辞不固定，这里是一次真实运行的形态）：

```text
[round 1] finish_reason=tool_calls content=null
  -> call call_01 get_order({"order_id":"A1024"}) ok=true
     result: {"ok": true, "order_id": "A1024", "amount": 3000, "category": "普通商品", "signed_days_ago": 3, "status": "paid"}

[round 2] finish_reason=tool_calls content=null
  -> call call_02 check_refund_policy({"order_id":"A1024","refund_amount":3000}) ok=true
     result: {"ok": true, "order_id": "A1024", "refund_amount": 3000, "allowed": true, "need_manual_review": true, "reasons": ["退款金额 3000 元超过 2000 元，需人工审核"]}

[round 3] finish_reason=stop content="订单 A1024 可以申请退款，但退款金额 3000 元超过了 2000 元的人工审核阈值，需要提交人工审核，不能直接自动退款。"

=== 最终回答 ===
订单 A1024 可以申请退款，但退款金额 3000 元超过了 2000 元的人工审核阈值，需要提交人工审核，不能直接自动退款。
```

三轮：查订单 → 查规则 → 给结论。你会发现模型并没有偷懒，它真的是一步一步按“先查事实、再判规则”的路径走的。原因也不神秘：咱们在 tool 的 `description` 里写清楚了“仅当 check_refund_policy 返回 allowed=true 且 need_manual_review=false 时才调用 create_refund”，系统提示词里也写了“不能绕过”。

现在试试并行调用。把问题改成：

```ts
const question = { role: "user", content: "帮我同时查一下订单 A1024 和 A1025 的状态，然后分别告诉我能不能退款 199 元。" };
```

你可能会看到 round 1 里一次返回两条 `get_order` 调用，比如 `call_02` 和 `call_03`。咱们的 `for (const tc of msg.tool_calls...)` 会把它们都执行、都回填，然后进入 round 2。这里有个细节：并行调用时，工具结果的顺序可以按模型返回的顺序来，但**每个 `tool_call_id` 都必须有且只有一条 `tool` 消息**，不能合并，也不能漏发。如果以后你要用 `Promise.all` 并发执行，记得把结果按 id 归位后再追加。

## 常见坑，一个个说

**坑一：报错 `An assistant message with 'tool_calls' must be followed by tool messages responding to each tool_call_id`。**

十个手写循环九个踩。原因要么是没追加 assistant 消息，要么是并行调用只回了一部分。排查方法很简单：把发给模型的 `messages` 打印出来，按顺序核对每个 `tool_calls[].id` 后面是否都跟着对应的 `tool_call_id`。

**坑二：把 `arguments` 当对象用。**

`tc.function.arguments` 是字符串，直接 `args.order_id` 只会得到 `undefined`。而且它可能是非法 JSON，比如模型多写了逗号。咱们代码里先 `JSON.parse`、失败就回填“参数不是合法 JSON，请重新生成”，模型下一轮通常会自己改对。如果你连这个都懒得防，线上大概率会出现“第一次提问好好的，第二次突然 500”。

**坑三：工具报错就把异常抛给用户。**

上面 `executeToolCall` 里，任何异常都被转成了 `ok=false` 和一句简短说明，再通过 `tool` 消息回填给模型。这样做的好处是模型可以恢复，比如订单号写错时它会礼貌地告诉用户“没找到这个订单”；同时内部堆栈不会泄露给用户。注意错误信息本身也要克制，别写“SqliteError: no such table: orders_v2”这种，那是给攻击者送情报。

**坑四：没有最大轮数。**

模型如果陷入“查订单 → 查规则 → 又查订单”的循环，你的账单就起飞了。给 `max_turns` 加个上限，超了就给兜底回答并打日志。兜底话术也要是“已转人工”这种可交付的结果，而不是一句“出错了”。

**坑五：让模型决定参数边界。**

注意 `check_refund_policy` 的 `refund_amount` 是模型传进来的。模型可能传 0、负数、大于订单金额的数字，甚至传字符串 `"3000"`。咱们的 `executeToolCall` 只做了基础类型校验，业务校验（金额范围、状态机）放在工具实现里做，这是对的：**类型校验在分发器，业务校验在实现里，权限校验在更外层（3.9 讲）**。

**坑六：工具结果太长。**

如果 `get_order` 返回了一整个订单的两百个字段，每轮把 JSON 原样塞回去，上下文很快就爆了。工具返回应该是“给模型看的精简结果”，字段命名清晰、必要信息齐全、别把内部 ID 和调试字段都抖出来。这个原则在 MCP Server 设计工具时同样适用。

**坑七：以为模型会“自动选对工具”。**

工具一多，模型选错的概率就会上来。`create_refund` 和 `check_refund_policy` 两个描述写得含糊，用户说“帮我退一下”，模型可能直接调 `create_refund`。咱们的做法是：描述里写清“什么时候不要用”，名字用动词加名词，必要时在 Host 侧加拦截（比如 `create_refund` 必须满足“最近一次 `check_refund_policy` 返回允许”才放行）。到 3.7 你会看到，这种拦截是一个正式机制，不是土办法。

## 从手写循环到 MCP，中间差了什么

写到这儿，咱们这个 `tool-loop.ts` 已经能干活了。那为什么还要 MCP？

你看一眼代码就知道问题在哪：

- `TOOLS` 和 `REGISTRY` 是写死在 Host 脚本里的。换个项目要复制一遍，换个语言要重写一遍。
- 工具的实现和 Host 的循环黏在一起。要是订单系统是 Java 团队维护的，你得把他们的接口再包一层。
- 如果同一个能力要给 IDE、客服工作台、内部 Agent 三处用，三处各自定义一遍 schema，早晚不一致。
- 权限、审计、身份这些，散落在每个 Host 里，没法统一治理。

MCP 想干的，就是把“工具的定义 + 实现 + 执行”打包到 Server 里，Host 只负责：连接 → `tools/list` 拿到 schema → 把 schema 转给模型 → 模型提议 → 发 `tools/call` → 拿结果回填。咱们这个循环一行都不用改，只是 `REGISTRY` 和 `executeToolCall` 被一条 JSON-RPC 调用替换掉了。

下一节咱们就把 MCP 的协议细节拆开看：Host、Client、Server 各管什么，一条 `tools/call` 从 Host 到 Server 中间要经过哪些消息。

## 本节小结

- 工具循环的本质是一个以 `messages` 为状态的 while 循环：带上 `tools` 问模型 → 有 `tool_calls` 就追加带 `tool_calls` 的 assistant 消息 → 逐个解析参数、白名单分发执行、按 `tool_call_id` 回填 `tool` 消息 → 再问模型，直到模型给出最终回答或达到最大轮数。
- 四条硬规则：assistant 消息要原样保留、每个 `tool_call_id` 必须有一条 `tool` 回复（失败也要回）、`arguments` 是字符串且要防解析失败、循环必须有最大轮数。
- 执行层永远做三件事：白名单分发（不反射调用任意函数）、类型校验、把异常转成模型能恢复的简短错误信息；业务校验留在工具实现里，权限校验留在更外层。
- 并行调用就是把 `tool_calls` 列表逐个处理并全部回填；工具返回要精简，别把整个数据库怼给模型。
- 手写循环能跑，但工具与 Host 强耦合、无法跨 Host 复用；MCP 要替换的只是“工具从哪来、怎么调”这一段，循环本身不变。
