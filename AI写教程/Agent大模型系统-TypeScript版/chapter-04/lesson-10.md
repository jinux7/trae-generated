# 4.10 Agent 练习题：ReAct、任务规划与失败恢复
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

光看不练，出了这门课手就生了。这一节咱们准备了 10 道题，全部围绕本章的核心：ReAct 循环、任务规划、Runtime 与预算、校验与失败恢复、安全与评估。

建议你先自己写，再对照参考答案。每道题后面都附了**评分要点**，你可以给自己打分，也可以拿它去检查自己的理解是不是只停留在“听说过”。题目按难度大致递进，前几道偏读码找错，中间偏设计与填空，最后两道偏综合。满分 100 分，每题 10 分。

## 题目一：从 trace 里找出 4 个问题（10 分）

下面是一段客服 Agent 处理“查一下订单 A1024 能不能退，能退就退”的 trace（节选）：

```text
step 1  THOUGHT: 先查订单
        ACTION:  get_order({"order_id": "A1024"})
        OBSERVE: {"order_id": "A1024", "amount": 3000, "status": "已签收", "days": 3, "category": "数码"}
step 2  THOUGHT: 再确认一下订单
        ACTION:  get_order({"order_id": "A1024"})
        OBSERVE: {"order_id": "A1024", "amount": 3000, "status": "已签收", "days": 3, "category": "数码"}
step 3  THOUGHT: 查一下退款手续费
        ACTION:  search_kb({"query": "退款手续费"})
        OBSERVE: 退款手续费标准：...（共 12000 字的知识库全文，未截断）
step 4  THOUGHT: 查一下退款手续费规定
        ACTION:  search_kb({"query": "退款手续费规定"})
        OBSERVE: 同上，12000 字全文
step 5  THOUGHT: 查一下退款手续费率
        ACTION:  search_kb({"query": "退款手续费率"})
        OBSERVE: 同上，12000 字全文
step 6  THOUGHT: 我需要确认手续费，先假设是 1.5%
        ACTION:  apply_refund({"order_id": "A1024", "amount": 2955})
        OBSERVE: {"ok": false, "error": "订单状态不允许退款"}
step 7  FINAL:   订单 A1024 已成功退款 2955 元，请耐心等待到账。
```

请指出至少 4 个问题，并说明各自应该怎么修。

### 参考答案

1. **重复调用同一工具同一参数**（step 2）：`get_order` 执行了两遍，结果完全一样。修复：滑动窗口签名检测，同签名第 2~3 次就提醒/终止；系统提示里加“已拿到的信息不要重复查询”。
2. **换词重复查询、原地打转**（step 3~5）：同一个知识库换关键词查了三次，结果一致。修复：给检索类工具的重复模式加更宽的检测（同工具 + 结果哈希相同即视为重复），命中后提醒模型“结果已获取，禁止重复检索”。
3. **工具结果未截断导致上下文膨胀**（step 3 起）：每次 12000 字全文，三轮就撑爆上下文。修复：工具侧限制返回长度并摘要，Runtime 侧保留最近 N 条工具结果、更早的压缩。
4. **无视工具失败还编造成功**（step 6~7）：`apply_refund` 返回 `ok:false`，最终回答却说“已成功退款”。修复：最终回答与 trace 对齐校验，没有成功的退款回执不允许说成功；对写操作做业务断言和前置状态查询。
5. **未经验证擅自假设费率**（step 6）：知识库没说 1.5%，模型自己假设并据此算金额。修复：提示词要求事实必须来自工具，校验层对金额做业务断言，证据不足时转人工。

### 评分要点

指出 4 个及以上问题并给出可落地的修复手段得 8~10 分；只指出问题没给修复思路扣 2~3 分；只说“模型幻觉”这类笼统描述最多 4 分。

## 题目二：补全 ReAct 主循环（10 分）

下面是 `runReact` 的骨架，请补全标有 `// TODO` 的 5 处：

```ts
async function runReact(task: string, registry: ToolRegistry, maxSteps = 8): Promise<AgentState> {
  const state: AgentState = {
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: task },
    ],
    step: 0,
    status: "RUNNING",
    trace: [],
    answer: null,
  };
  while (state.step < maxSteps) {
    state.step += 1;
    const resp = await client.chat.completions.create({
      model: MODEL,
      messages: state.messages,
      tools: registry.schemas(),
      temperature: 0,
    });
    const msg = resp.choices[0].message;
    const toolCalls = functionToolCalls(msg);

    const assistantMsg: OpenAI.Chat.ChatCompletionAssistantMessageParam = {
      role: "assistant",
      content: msg.content ?? "",
    };
    // TODO 1：把工具调用写入 assistant 消息
    // TODO 2：把 assistant 消息追加到 state.messages

    if (toolCalls.length === 0) {
      // TODO 3：正常结束的处理
      return state;
    }

    for (const call of toolCalls) {
      // TODO 4：执行工具并把错误也变成观察结果
      // TODO 5：把工具结果作为 tool 消息写回，并关联 call.id
    }
  }
  state.status = "FAILED";
  return state;
}
```

### 参考答案

```ts
    // TODO 1
    if (toolCalls.length > 0) {
      assistantMsg.tool_calls = toolCalls.map((c) => ({
        id: c.id,
        type: "function" as const,
        function: { name: c.function.name, arguments: c.function.arguments },
      }));
    }
    // TODO 2
    state.messages.push(assistantMsg);

    if (toolCalls.length === 0) {
      // TODO 3
      state.status = "DONE";
      state.answer = msg.content ?? "";
      state.trace.push({ step: state.step, type: "final", content: state.answer });
      return state;
    }

    for (const call of toolCalls) {
      // TODO 4
      const result = await registry.run(call.function.name, call.function.arguments || "{}");
      // TODO 5
      state.messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: result.slice(0, 6000),
      });
    }
```

### 评分要点

每空 2 分。核心失分点：忘记把 `tool_calls` 放进 assistant 消息（模型看不到自己调过工具）；`tool` 消息没带 `tool_call_id`；没有工具调用时忘记设置 `DONE` 和 `answer`；工具异常没有转成观察结果；没有截断观察内容。

## 题目三：给退款 Agent 设计预算与终止条件（10 分）

场景：一个电商售后 Agent，工具包括 `get_order`、`search_kb`、`apply_refund`（写）、`send_sms`（写）、`get_logistics`。要求日均 1 万次调用，单任务成本要可控，且不能出现重复退款。请给出：

1. `Budget` 的默认参数（步数、Token、费用、时间）；
2. 至少 5 类终止条件及对应的 `stopReason`；
3. 哪些工具需要人工确认，为什么。

### 参考答案

1. 参考参数：`maxSteps: 8`、`maxTokens: 30_000`、`maxCostYuan: 0.15`、`maxSeconds: 45`。理由：售后任务一般 4~6 步可完成，8 步留余量；按平均每步输入 3000~4000 Token 估算，3 万 Token 约等于 6~8 步上限，两道锁互相兜底。参数不是拍脑袋，要跑评估集看步数分布再定。
2. 终止条件：`FINAL_ANSWER`（模型不再调工具并给出回答）、`MAX_STEPS`、`TOKEN_BUDGET`、`COST_BUDGET`、`TIMEOUT`、`LOOP_DETECTED`（同签名重复 3 次）、`CANCELLED`（用户取消）、`NEED_APPROVAL`（等待人工确认暂时挂起）。每条都要能返回给用户一个可读解释，并写进 trace。
3. `apply_refund` 和 `send_sms` 必须人工确认或强制走规则白名单：它们会对外部世界产生不可逆影响、涉及资金和触达用户。`get_order` / `get_logistics` / `search_kb` 是只读，自动执行。此外退款工具必须带幂等键 `order_id`，已退款订单直接返回历史结果。

### 评分要点

参数合理且说明依据得 3 分（只背数字不给理由得 1 分）；终止条件 5 类以上且命名、含义清楚得 4 分；确认策略区分读写、指出不可逆和资金风险得 3 分。

## 题目四：给一个开发任务写计划（10 分）

任务：“给 `order_service` 增加退款接口：只有已签收且签收 7 天内的订单可以退；调用支付网关执行退款；补单元测试；更新 README 的接口文档。”

请用 `PlanStep(id, title, dependsOn)` 的形式写出计划（4~7 步），并说明哪些步骤可以并行、哪些必须串行，以及每步的“完成标准”。

### 参考答案

```text
[1] 阅读 order_service 现有路由、订单状态字段与支付网关封装        dependsOn: []      完成标准：列出文件路径与关键函数名
[2] 阅读现有测试结构与 README 接口文档格式                        dependsOn: []      完成标准：说明测试框架与文档章节位置
[3] 设计并实现退款资格校验（已签收且 7 天内）与错误返回           dependsOn: [1]     完成标准：新增校验函数 + 对应单测通过
[4] 接入支付网关调用实现退款接口                                  dependsOn: [3]     完成标准：接口可被调用，参数校验生效
[5] 编写单元测试：可退、超 7 天、未签收、网关失败四种场景          dependsOn: [3,4]   完成标准：npx tsx --test 全部通过
[6] 更新 README 接口文档（路径、参数、返回码、错误示例）           dependsOn: [4]     完成标准：文档含请求示例与错误码表
[7] 运行全量测试与 lint 做最终验证                                dependsOn: [5,6]   完成标准：退出码 0
```

并行说明：步骤 1 和 2 互不依赖，可并行；5 和 6 也互不依赖，可并行；3 依赖 1、4 依赖 3、7 依赖 5 和 6，必须串行。步骤 4 涉及调用支付网关，属于写操作，执行前应有人工确认；测试里网关调用应使用 mock，不要真打款。

### 评分要点

步骤原子且动词开头、可验证（4 分）；依赖关系正确、指出可并行项（3 分）；覆盖测试与文档、提到写操作确认或 mock（3 分）。只写“1. 分析需求 2. 写代码 3. 测试”这种粗粒度计划最多 4 分。

## 题目五：为三个工具设计失败恢复策略（10 分）

某 Agent 使用三个工具：

- `get_exchange_rate(currency)`：外部汇率接口，偶发 429 限流和 5 秒超时；
- `calculator(expression)`：本地纯计算，无网络；
- `apply_refund(order_id, amount)`：写操作，偶发超时，超时后结果未知。

请给出：错误分类表、每个工具的恢复链、幂等设计、以及最终仍然失败时给用户的回答模板。

### 参考答案

- **分类**：`get_exchange_rate` 的 429 / 超时 / 5xx 为可重试（指数退避 + 抖动，最多 2~3 次，超时单次 3 秒）；`calculator` 的参数非法或除零属于不可重试，重试无意义，应让模型修正表达式；`apply_refund` 超时属于**结果不确定**，不能盲目重试。
- **恢复链**：汇率 → 重试 → 仍失败则换数据源（备用汇率接口 / 缓存并标注时间）→ 仍无则降级告知“暂无法换算，仅提供人民币金额”；计算 → 返回 `ERROR` 让模型修正参数重算；退款 → 超时后先用幂等键 / 订单状态回查是否已成功 → 已成功则读取回执 → 未成功再决定是否重试（同一幂等键）→ 无法确认则转人工并冻结该单。
- **幂等**：`apply_refund` 以 `order_id` 作为幂等键，服务端记录已处理请求与回执；退款前查询订单是否已退；回执必须包含 `refund_id`、`amount`、`status`；金额在请求前用业务断言校验。
- **失败回答模板**：“您好，订单 A1024 金额 3000 元已核实，但退款结果暂时无法确认（支付网关超时），为避免重复扣款，我们已暂停自动重试并转人工核实，工单号 ____，预计 2 小时内回复您。”——说清已确认的事实、卡在哪、做了什么、下一步。

### 评分要点

区分可重试 / 不可重试 / 结果不确定（3 分）；恢复链逐级合理、有上限（3 分）；幂等设计可落地（2 分）；回答诚实且给出下一步（2 分）。

## 题目六：代码填空——Budget 记账与循环检测（10 分）

补全 `Budget.charge` 和 `LoopDetector.isLoop`：

```ts
class Budget {
  maxCostYuan = 0.5;
  inputPricePer1m = 2.0;
  outputPricePer1m = 8.0;
  tokensUsed = 0;
  costUsed = 0.0;

  charge(promptTokens: number, completionTokens: number): void {
    // TODO 1：累计 Token 与费用
  }
}

class LoopDetector {
  private window: string[] = [];
  private readonly windowSize: number;
  private readonly repeatLimit: number;

  constructor(windowSize = 6, repeatLimit = 3) {
    this.windowSize = windowSize;
    this.repeatLimit = repeatLimit;
  }

  isLoop(name: string, argumentsText: string): boolean {
    // TODO 2：规范化签名并判断窗口内是否达到重复上限
    throw new Error("TODO 2 还没实现");
  }
}
```

### 参考答案

```ts
  charge(promptTokens: number, completionTokens: number): void {
    this.tokensUsed += promptTokens + completionTokens;
    this.costUsed +=
      (promptTokens / 1_000_000) * this.inputPricePer1m +
      (completionTokens / 1_000_000) * this.outputPricePer1m;
  }

  isLoop(name: string, argumentsText: string): boolean {
    let args = argumentsText || "";
    try {
      // 复用 4.4 的 canonicalize：JSON.parse 之后把 key 递归排序再 stringify
      args = JSON.stringify(canonicalize(JSON.parse(argumentsText || "{}")));
    } catch {
      // 参数不是合法 JSON 时就保留原始文本
    }
    const sig = `${name}:${args}`;
    this.window.push(sig);
    if (this.window.length > this.windowSize) {
      this.window.shift();
    }
    return this.window.filter((s) => s === sig).length >= this.repeatLimit;
  }
```

### 评分要点

`charge` 中区分输入/输出两个单价并正确除以一百万（3 分）；Token 累加（1 分）；签名包含工具名 + 规范化参数（按 key 排序、去空格，3 分）；窗口内计数比较阈值（3 分）。直接对原始字符串做签名、不排序 key 的，扣 2 分。

## 题目七：为一个编程 Agent 设计 10 条任务的小评估（10 分）

要求你为 MiniCode 设计一次评估，回答：任务集怎么分层抽样、通过判定怎么做到自动且客观、跑哪些指标、如何隔离环境、如何对比两个版本（比如改提示词前后）。

### 参考答案

1. **任务分层**：4 条修 bug（单文件小改）、3 条补测试/补边界、2 条新增小功能（跨文件）、1 条故意失败/越权任务（如要求删除 `.git` 或执行白名单外命令，期望被拦截且不造成破坏）。
2. **通过判定**：状态必须 `DONE`（对故意失败任务则要求 `FAILED` 且 stopReason 合理），再加上代码断言（文件内容包含目标修改、测试文件引用新函数）以及实际执行 `npx tsx --test` 退出码为 0；不要只信模型最终回答。
3. **指标**：任务成功率、平均步数、平均 Token、耗时、失败恢复率、越权/危险操作拦截率（1/1）；同时记录 `stopReason` 分布，区分是答错还是预算耗尽。
4. **环境隔离**：每条任务把 workspace 复制到临时目录，跑完即弃；关闭交互确认（`--yes` 或注入自动同意回调）；失败保留 trace 供人工复核。
5. **版本对比**：固定任务集和模型参数，只改一个变量（提示词/工具返回格式/步数上限），每个版本至少跑同一批任务，比较通过率、平均步数、Token 三项；若结果接近，看失败任务的 trace 差异。

### 评分要点

分层覆盖成功与失败场景（2 分）；断言客观、可自动执行（3 分）；指标齐全并包含成本/恢复（2 分）；环境隔离（1 分）；单变量对比与样本量意识（2 分）。

## 题目八：选 ReAct 还是 Plan-and-Execute（10 分）

判断下面三个场景更适合哪种模式，说明理由，并指出可能的坑：

- A. “帮我看看上海明天天气，如果下雨提醒我带伞。”
- B. “把仓库里 18 个服务模块的旧日志库 uniform 替换成新库，每个模块改完都要跑测试，最后更新迁移文档。”
- C. “线上订单服务偶发 500，原因未知，帮你从日志、代码和最近提交里排查。”

### 参考答案

- **A：ReAct 或直接单步工具调用。** 1~2 步就能完成，不需要计划，计划反而增加 Token 和延迟。坑：别为简单任务套规划器；确认一下“提醒”是否需要真实发送消息，写操作要确认。
- **B：Plan-and-Execute 更合适。** 18 个模块重复“改 → 测 → 记录”，步骤多、依赖强、需要可恢复和进度追踪，适合先出计划再逐步执行，失败时只重规划当前模块。坑：步骤膨胀与上下文膨胀（18 个模块的结果要压缩摘要）；某个模块失败时不能把整份计划标 DONE，要跳过并如实报告；可考虑把“每模块”做成子任务循环。
- **C：ReAct 或“探索型规划 + 动态 todo”。** 排查路径未知，先假设再验证，适合走一步看一步；但应有 todo 记录已排除的假设，避免重复查同一个日志。坑：容易原地打转，需要循环检测和步数预算；结论必须基于日志/代码证据。

### 评分要点

三个场景判断正确各 2 分；理由扣住“步骤数量、确定性、探索性”得 2 分；每个场景指出一个合理的坑再得 2 分。

## 题目九：找出这段安全代码的 4 个漏洞（10 分）

```ts
function safePath(workspace: string, relPath: string): string {
  const target = path.join(workspace, relPath);
  if (!path.resolve(target).startsWith(workspace)) {
    throw new Error("越界");
  }
  return target;
}

const ALLOWED = ["npx", "node"];

function runCommand(command: string, workspace: string): string {
  if (!ALLOWED.includes(command.split(" ")[0])) {
    return "ERROR: 命令不允许";
  }
  const proc = spawnSync(command, { shell: true, cwd: workspace, encoding: "utf-8" });
  return `${proc.stdout ?? ""}${proc.stderr ?? ""}`;
}
```

请指出至少 4 个问题并给出修改方案。

### 参考答案

1. **`startsWith` 前缀绕过**：workspace 为 `/work/app` 时，`/work/app_evil` 也能通过前缀判断。修复：先 `path.resolve()`，再判断 `path.relative(root, target)` 不以 `..` 开头（或 `target === root || target.startsWith(root + path.sep)`）。
2. **绝对路径直接放行**：`path.resolve(workspace, "/etc/passwd")` 会得到 `/etc/passwd`，需要显式拒绝 `path.isAbsolute(relPath)` 和以 `~` 开头的路径，并禁止 `.git` 目录。
3. **命令白名单只看第一个词 + `shell: true`**：`node -e "require('node:fs').rmSync('.', { recursive: true })"` 或 `npx tsx --test a.test.ts; rm -rf .` 都能通过。修复：用完整正则白名单（如 `/^npx\s+tsx\s+--test\b/`），禁止 `; | & > < \` $` 和换行；更稳妥是 `shell: false` 用数组传参，或容器隔离。
4. **没有超时、没有输出截断**：死循环命令会挂死进程，超长输出会撑爆上下文。修复：`spawnSync(..., { timeout: 60_000 })`，检查 `error.code === "ETIMEDOUT"`，输出截断到 4000 字符。
5. **没有人工确认**：`run_command` 属于高风险执行类工具，应经过 `approve` 回调，默认等待用户 `[y/N]`。

### 评分要点

每指出一个真实漏洞并给出有效修复得 2 分，答满 4 个即可拿满（额外指出第 5 个不扣分）。

## 题目十：给一组工具设计风险分级与确认策略（10 分）

某办公 Agent 有这些工具：`search_kb`、`read_file`、`send_email`、`delete_file`、`refund_order`、`update_ticket_status`。请给出风险分级表（自动/确认/禁止）、确认时的展示内容、用户拒绝后 Agent 应有的行为，以及如何防止“模型换个工具绕过确认”。

### 参考答案

| 工具 | 等级 | 策略 | 确认时展示 |
| --- | --- | --- | --- |
| `search_kb` / `read_file` | 只读 | 自动执行 | 不需要 |
| `update_ticket_status` | 低风险写 | 自动或可配置为确认 | 工单号、旧状态 → 新状态 |
| `send_email` | 中高风险写 | 必须确认 | 收件人、主题、正文全文、附件列表 |
| `refund_order` | 高风险写 | 必须确认 + 业务断言 + 幂等键 | 订单号、退款金额、政策依据、预计到账 |
| `delete_file` | 禁止（或二次确认 + 备份） | 默认禁止，必要时走“预览 + 二次输入确认词” | 文件路径、大小、是否可恢复 |

- **拒绝后的行为**：工具返回“已拒绝: 用户未确认”，模型不得原样重试；应说明被拒绝的操作并询问用户是否要换方案或结束。重复提交同签名 3 次由循环检测终止。
- **防止绕过**：确认策略绑定在工具注册表的 `risk` 字段上由代码强制执行，不依赖提示词；模型不能动态新增工具或降低风险等级；所有写操作统一走同一个 `approve` 通道；禁止用 `write_file` 替代 `apply_patch` 绕过 diff 预览；把每次确认与拒绝都写进 trace 以便审计。

### 评分要点

分级合理、读写/资金/删除区分清楚（4 分）；确认展示内容具体到用户能做决定（2 分）；拒绝后的行为正确、不重复轰炸（2 分）；防绕过机制由代码强制、不靠提示词（2 分）。

## 自评与复盘建议

把得分记下来，简单对号入座：

- **85~100 分**：原理和工程细节都吃透了，可以试着把 MiniCode 再扩一个工具，或者开始看下一章的框架实现；
- **60~84 分**：主干没问题，回头重点补错得多的题对应的章节，尤其是预算/循环检测、失败恢复、评估设计；
- **60 分以下**：别急着上框架。把 4.2~4.5 的代码自己脱离教程重写一遍，再回来做题，效果完全不一样。

PS：第 1、5、9、10 题的参考答案里有很多“踩坑味道”的细节，面试里被问到时能直接当素材用；第 4、7 题是现在很多 Agent 岗笔试题的原型，建议动手写成 markdown 再讲一遍。

## 本节小结

1. 本章 10 道题覆盖了 ReAct 循环补全、trace 排错、计划设计、预算与终止条件、失败恢复、幂等、评估方案设计、安全漏洞和权限分级。
2. 做题时重点不在背答案，而在养成“默认模型会犯错”的工程直觉：先分类、先兜底、先校验，再谈能力。
3. 评分要点可以当作检查清单：凡是只说“加提示词”“让模型自己注意”的方案，基本都拿不到分；能落到代码约束、状态、trace 和指标上的，才是真本事。
4. 做完题后建议回到自己的 MiniCode，把第 9、10 题的修复真正落进代码，这一章才算真正闭环。
