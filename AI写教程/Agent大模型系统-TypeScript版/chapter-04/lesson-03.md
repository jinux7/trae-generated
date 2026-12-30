# 4.3 Agent 任务规划：从 ReAct 到 Plan-and-Execute
> 第 4 章 · Agent 执行原理、任务规划与失败恢复

上一节的 ReAct 跑得挺漂亮。但咱们把任务加长一点试试：

“查一下订单 A1024 的状态和金额，对照退款政策判断能不能退，算出扣完手续费的钱，执行退款，再给用户写一段客服回复。”

一共五件事。ReAct 会怎么做？它一步一步往下走，每一步都只看眼前。走到第三步算钱的时候，它可能已经忘了最开始用户说的是“先判断能不能退”，于是稀里糊涂退了；或者它查到“数码品类手续费 1.5%”，算完就忘了还要写给用户的回复，直接收工。

**ReAct 的天生短板是“局部视野”**：它没有一份挂在墙上的任务清单，不知道总共几步、现在第几步、还剩几步没做。

这一节咱们给它装一张清单，也就是 Plan-and-Execute。

## 先计划再执行：像装修队干活

咱们打个比方。ReAct 像一个接到电话就上门干活的师傅，进门看两眼，先拆墙，拆完发现水管也得改，改完发现电也得重新走线……最后能不能干完，全看运气。

Plan-and-Execute 像装修公司：**先上门量房出方案，把施工步骤列清楚，再按顺序派工，中途有变化就改方案。**

流程长这样：

```text
               ┌────────────────────────────┐
               │  用户目标（多步任务）        │
               └─────────────┬──────────────┘
                             ▼
              ┌──────────────────────────────┐
              │  Planner：产出结构化计划       │
              │  [step1, step2, step3, ...]  │
              └──────────────┬───────────────┘
                             ▼
        ┌───────────────────────────────────────┐
        │  Executor：一次只做计划里的一步         │
        │  这一步内部仍可用 ReAct 调工具          │
        └───────┬─────────────────────┬─────────┘
                │ 成功                 │ 失败 / 发现前提不成立
                ▼                     ▼
    ┌───────────────────┐   ┌──────────────────────┐
    │ 更新步骤状态        │   │ Replanner：评估现状    │
    │ 取下一步           │◀──│ 修改/追加/放弃步骤     │
    └─────────┬─────────┘   └──────────────────────┘
              ▼
     全部步骤完成 → 汇总最终答复
```

它把一件事拆成了三个角色：**Planner（规划者）**、**Executor（执行者）**、**Replanner（重规划者）**。每个角色都只干自己擅长的事，而且分工非常清楚：

| 角色 | 主要职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| Planner | 把目标拆成有序、可验证的步骤 | 用户目标、可用工具列表 | 计划（步骤、依赖） |
| Executor | 专注完成当前这一步，合理调用工具 | 当前步骤、前面步骤的结果摘要 | 这一步的执行结果 |
| Replanner | 看情况修正计划 | 原目标、原计划、失败或新发现 | 修改/新增/删除的步骤 |

注意，Planner 和 Replanner 调用的还是同一个模型，只是**给的提示不同、要的输出格式不同**。别被三个英文名吓到，本质上就是三次不同用途的模型调用。

## 计划长什么样：一个能落地的数据结构

计划不是一段“1、2、3”的自然语言，得是代码能操作的结构。咱们先定义三个字段：**步骤内容、依赖关系、状态**。

```ts
interface PlanStep {
  id: number;
  title: string; // 这一步要干什么，必须可验证
  dependsOn: number[]; // 依赖哪些前置步骤
  status: "pending" | "in_progress" | "done" | "failed" | "skipped";
  result: string; // 这一步的产出摘要，给后续步骤当上下文
}
```

`title` 的写法很有讲究。**好步骤 = 动词开头 + 明确对象 + 可判断成败**。比如：

- 差：“处理退款”（怎么算处理完？）
- 好：“查询订单 A1024 的金额、状态与品类，结果写入结果区”

再比如：

- 差：“判断资格”“算一下费用”
- 好：“依据签收天数和品类判断是否可退，给出可退/不可退及依据”、“查询退款手续费规定并计算实际退款金额”

Planner 生成的步骤如果本身就含糊，Executor 后面一步一个坑。写提示词时一定要强调“每步只做一件事、可独立验证”。

依赖关系 `dependsOn` 主要解决两件事：有些步骤必须等前置完成（没查到订单金额就没法算钱），以及某些步骤其实可以并行。咱们这个示例先做串行，但数据里保留依赖字段，后面扩展多步并行或跳过都用得上。

## 静态计划 vs 动态计划

工程上有两种用法，经常混着用。

**静态计划**：Planner 一次性把计划定死，Executor 闷头执行，中途不调整。优点是简单、便宜、可预测；缺点是计划一旦错了，会一路错到底。适合流程非常固定的场景，比如“每天凌晨拉数据 → 清洗 → 出报表”。

**动态计划**：计划是一份“活的 todo 清单”，Executor 在执行过程中可以调 `todo_read` / `todo_write`（或者一个 `update_plan` 工具）随时更新步骤状态、追加新步骤。优点是能应对意外；缺点是模型改计划也可能改歪，需要约束“只允许修改未完成步骤”。

| 维度 | 静态计划 | 动态计划（todo 工具） |
| --- | --- | --- |
| 谁维护计划 | Planner / Replanner | 模型自己通过工具读写 |
| 中途可调整 | 只能由外部触发重规划 | 每一步都能更新 |
| 可预测性 | 强 | 弱一些 |
| Token 开销 | 低 | 每次读写计划都占上下文 |
| 适合场景 | 步骤固定的流水线 | 探索型、步骤数不确定的任务 |
| 风险 | 计划错了闷头跑到底 | 模型可能把关键步骤删了、漏标完成 |

咱们这一节的示例用“静态计划 + Replanner 兜底”，4.7 的 MiniCode 里会让模型自己维护 todo 清单，两种都体验一遍。

## 什么时候该重规划

这是 Plan-and-Execute 最容易被做劣的地方：要么不管发生什么死磕原计划，要么模型稍微遇到点挫折就推翻重来（成本暴涨）。几个比较靠谱的触发条件：

1. **某一步执行失败**，比如工具报错、查不到数据、判断条件不满足；
2. **观察结果和计划前提矛盾**，比如计划里写“数码品类手续费 1.5%”，知识库查出来是“已拆封数码不退”；
3. **出现了计划外的新子任务**，比如查订单时发现用户还有一张优惠券，需要额外核对；
4. **完成度检查不通过**，全部步骤标了 done，但目标里的关键产出还缺（说好了要写客服回复，结果没写）。

反过来，下面这些情况**不该**盲目重规划：单次工具调用的临时失败（Executor 内部重试就行）；步骤措辞不够漂亮但结果没问题；只是模型“觉得”可能还有更好的做法。重规划很贵——它要把目标、原计划、历史结果全部重新读一遍——别当成免费的。

## 可运行示例：四步退款任务

咱们把上一节的订单场景再扩一步。任务：“订单 A1024 申请退款，请按公司规定处理，并给用户一段客服回复。”

计划拆成 4 步：

1. 查询订单 A1024 的金额、状态、签收天数和品类；
2. 依据签收天数和品类判断是否可退，给出结论与依据；
3. 查询退款手续费规定并计算实际退款金额；
4. 执行退款并生成客服回复（只对可退订单执行）。

新建 `plan-execute.ts`：

```ts
// plan-execute.ts —— Planner / Executor / Replanner 三段式
import "dotenv/config";
import { pathToFileURL } from "node:url";
import OpenAI from "openai";

const client = new OpenAI({ apiKey: process.env.DEEPSEEK_API_KEY, baseURL: "https://api.deepseek.com" });
const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";

export type PlanStepStatus = "pending" | "in_progress" | "done" | "failed" | "skipped";

export interface PlanStep {
  id: number;
  title: string;
  dependsOn: number[];
  status: PlanStepStatus;
  result: string;
}

export class Plan {
  goal: string;
  steps: PlanStep[];
  revisions = 0;

  constructor(goal: string, steps: PlanStep[]) {
    this.goal = goal;
    this.steps = steps;
  }

  get(stepId: number): PlanStep {
    const step = this.steps.find((s) => s.id === stepId);
    if (!step) {
      throw new Error(`计划中不存在步骤 ${stepId}`);
    }
    return step;
  }

  doneSummary(): string {
    const lines = this.steps
      .filter((s) => s.status === "done")
      .map((s) => `[${s.id}] ${s.title} -> ${s.result.slice(0, 300)}`);
    return lines.length > 0 ? lines.join("\n") : "（暂无已完成步骤）";
  }
}

// ---------- 复用 4.1 / 4.2 的工具 ----------
import { functionToolCalls, type AgentState, type Tool, applyRefund } from "./minimal-agent";
import { ToolRegistry, buildRegistry } from "./react-agent";

export function buildFullRegistry(): ToolRegistry {
  // 在 4.2 的四个工具基础上补一个退款工具
  const reg = buildRegistry();
  reg.register({
    name: "apply_refund",
    description: "对指定订单发起退款，金额必须等于实际退款金额。",
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        amount: { type: "number" },
      },
      required: ["order_id", "amount"],
    },
    func: applyRefund,
  });
  return reg;
}

export function extractJson(text: string): Record<string, any> {
  // 模型有时会把 JSON 包在 ```json 代码块里，这里统一抠出来
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) {
    throw new Error(`模型没有输出 JSON: ${text.slice(0, 200)}`);
  }
  return JSON.parse(m[0]);
}

// ---------- 角色一：Planner ----------
const PLANNER_PROMPT = `你是一个任务规划器。请把用户目标拆成 2-6 个有序步骤。
要求：
- 每个步骤以动词开头，只做一件事，并且有明确的完成标准；
- 涉及查数据、算金额、执行写操作时，必须拆成独立步骤；
- 只输出 JSON，格式：
{"steps": [{"id": 1, "title": "步骤描述", "depends_on": []}]}`;

export async function makePlan(goal: string): Promise<Plan> {
  const resp = await client.chat.completions.create({
    model: MODEL,
    temperature: 0,
    messages: [
      { role: "system", content: PLANNER_PROMPT },
      { role: "user", content: goal },
    ],
  });
  const data = extractJson(resp.choices[0].message.content ?? "");
  const rawSteps = data["steps"] as Array<Record<string, any>>;
  const steps: PlanStep[] = rawSteps.map((s) => ({
    id: Number(s["id"]),
    title: String(s["title"]),
    dependsOn: ((s["depends_on"] ?? []) as number[]).map(Number),
    status: "pending",
    result: "",
  }));
  const plan = new Plan(goal, steps);
  console.log("== 生成计划 ==");
  for (const s of plan.steps) {
    console.log(`  [${s.id}] ${s.title} (依赖: ${s.dependsOn.length > 0 ? JSON.stringify(s.dependsOn) : "无"})`);
  }
  return plan;
}

// ---------- 角色二：Executor ----------
const EXECUTOR_PROMPT = `你是一个步骤执行器。你一次只负责完成【当前步骤】。
规则：
1. 先用一句话说明思路，再调用工具；
2. 只能使用与当前步骤相关的工具，不要抢做后面的步骤；
3. 完成后用“完成：...”开头给出本步结果摘要；
4. 如果确实无法完成，用“失败：...”开头说明原因。`;

export async function executeStep(plan: Plan, step: PlanStep, registry: ToolRegistry, maxTurns = 4): Promise<string> {
  step.status = "in_progress";
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    { role: "system", content: EXECUTOR_PROMPT },
    {
      role: "user",
      content:
        `总目标：${plan.goal}\n前面步骤的结果：\n${plan.doneSummary()}\n\n` +
        `当前步骤 [${step.id}]：${step.title}\n请完成它。`,
    },
  ];

  for (let turn = 0; turn < maxTurns; turn++) {
    const resp = await client.chat.completions.create({
      model: MODEL,
      messages,
      tools: registry.schemas(),
      temperature: 0,
    });
    const msg = resp.choices[0].message;
    const toolCalls = functionToolCalls(msg);

    const assistantMsg: OpenAI.Chat.ChatCompletionAssistantMessageParam = {
      role: "assistant",
      content: msg.content ?? "",
    };
    if (toolCalls.length > 0) {
      assistantMsg.tool_calls = toolCalls.map((c) => ({
        id: c.id,
        type: "function" as const,
        function: { name: c.function.name, arguments: c.function.arguments },
      }));
    }
    messages.push(assistantMsg);

    if (toolCalls.length === 0) {
      return (msg.content ?? "").trim();
    }

    for (const call of toolCalls) {
      const argsText = call.function.arguments || "{}";
      const result = registry.run(call.function.name, argsText);
      console.log(`    [${step.id}] 调工具 ${call.function.name}(${argsText}) -> ${result.slice(0, 120)}`);
      messages.push({ role: "tool", tool_call_id: call.id, content: result.slice(0, 2000) });
    }
  }

  return "失败：本步骤在限定轮次内没有完成。";
}

// ---------- 角色三：Replanner ----------
const REPLANNER_PROMPT = `你是任务重规划器。某一步执行失败或前提发生变化时，请判断如何补救。
输出 JSON：
{"action": "replace" | "skip" | "give_up", "title": "替换步骤的新描述", "reason": "原因"}`;

export async function replan(plan: Plan, failed: PlanStep, error: string, registry: ToolRegistry): Promise<boolean> {
  void registry;
  const prompt =
    `总目标：${plan.goal}\n原计划：\n${plan.doneSummary()}\n\n` +
    `失败步骤 [${failed.id}]：${failed.title}\n失败信息：${error.slice(0, 500)}\n请给出补救方案。`;
  const resp = await client.chat.completions.create({
    model: MODEL,
    temperature: 0,
    messages: [
      { role: "system", content: REPLANNER_PROMPT },
      { role: "user", content: prompt },
    ],
  });
  let data: Record<string, any>;
  try {
    data = extractJson(resp.choices[0].message.content ?? "");
  } catch {
    return false;
  }
  console.log(`== 重规划 == action=${data["action"]} reason=${data["reason"]}`);
  plan.revisions += 1;
  const action = data["action"];
  if (action === "replace") {
    failed.title = data["title"] ?? failed.title;
    failed.status = "pending";
    failed.result = "";
    return true;
  }
  if (action === "skip") {
    failed.status = "skipped";
    return true;
  }
  return false;
}

// ---------- 主流程 ----------
export async function runPlanAndExecute(goal: string, registry: ToolRegistry, maxReplans = 2): Promise<AgentState> {
  const state: AgentState = { messages: [], step: 0, status: "RUNNING", trace: [], answer: null };
  const plan = await makePlan(goal);
  state.trace.push({ type: "plan", steps: plan.steps.map((s) => s.title) });

  for (const step of plan.steps) {
    // 依赖没完成就跳过
    if (step.dependsOn.some((dep) => plan.get(dep).status !== "done")) {
      step.status = "skipped";
      console.log(`== 跳过 [${step.id}]：前置步骤未完成`);
      continue;
    }

    while (true) {
      console.log(`\n== 执行 [${step.id}] ${step.title}`);
      const result = await executeStep(plan, step, registry);
      const ok = !result.startsWith("失败：");
      state.trace.push({ type: "step", id: step.id, ok, result: result.slice(0, 300) });

      if (ok) {
        step.status = "done";
        step.result = result;
        console.log(`== 完成 [${step.id}]：${result.slice(0, 160)}`);
        break;
      }

      step.status = "failed";
      step.result = result;
      if (plan.revisions >= maxReplans || !(await replan(plan, step, result, registry))) {
        console.log(`== 步骤 [${step.id}] 最终失败，终止任务`);
        state.status = "FAILED";
        state.answer = `任务失败：步骤「${step.title}」无法完成。${result}`;
        return state;
      }
    }
  }

  state.status = "DONE";
  state.answer = plan.steps
    .filter((s) => s.status === "done")
    .map((s) => `[${s.id}] ${s.title}\n${s.result}`)
    .join("\n\n");
  return state;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const reg = buildFullRegistry();
  const state = await runPlanAndExecute(
    "订单 A1024 申请退款：请核对订单、判断能否退款、按公司规定算出实际退款金额，并生成给用户的客服回复。",
    reg,
  );
  console.log("\n===== 最终结果 =====");
  console.log("状态:", state.status);
  console.log(state.answer);
}
```

运行命令：

```bash
npx tsx plan-execute.ts
```

你会看到类似输出：

```text
== 生成计划 ==
  [1] 查询订单 A1024 的金额、状态、签收天数和品类 (依赖: 无)
  [2] 判断订单 A1024 是否符合退款条件并给出依据 (依赖: [1])
  [3] 查询公司退款手续费规定并计算实际退款金额 (依赖: [1])
  [4] 执行退款并生成客服回复 (依赖: [2,3])

== 执行 [1] 查询订单 A1024 的金额、状态、签收天数和品类
    [1] 调工具 get_order({"order_id": "A1024"}) -> {"order_id":"A1024","amount":3000,...}
== 完成 [1]：完成：订单 A1024 金额 3000 元，已签收，签收 3 天，品类为数码。

== 执行 [2] 判断订单 A1024 是否符合退款条件并给出依据
== 完成 [2]：完成：签收 3 天在 7 天内，数码品类的退款条件需结合知识库确认...

...
状态: DONE
```

注意这里有一个小坑：Planner 生成的第 4 步依赖了 `[2, 3]`，所以代码在每步执行前检查依赖，没完成就跳过。如果第 2 步失败，第 4 步会被直接跳过，最终结果里就缺了退款执行——这时候你就需要在“全部步骤跑完但状态是 DONE”的时候多留个心眼，**检查是否有 skipped 步骤**。更严谨的做法是把“有 skipped 依赖”视为整体失败，而不是假装成功。这就是计划校验。

## 计划漂移与校验

Plan-and-Execute 看着很稳，但也有自己的毛病，最典型的就是**计划漂移**：

- **步骤膨胀**：Replanner 被触发几次后，步骤从 4 步变成 8 步，预算不知不觉翻倍；
- **偷换目标**：Executor 做第 3 步“计算金额”时顺手把第 4 步的退款也做了，要么重复执行，要么改动范围超出计划；
- **失败被跳过**：某步失败后 Replanner 选择 `skip`，后面步骤理所当然地跳过，最后拼出来的“成功报告”其实缺斤少两；
- **虚假完成**：模型嘴上说“完成”，结果里却没有可核对的证据，比如第 1 步没写金额是多少。

对付漂移，靠三招：

1. **步骤状态机 + 结果落盘**：每一步的 `status` 和 `result` 都存在 `Plan` 里，最终汇总必须逐条核对；
2. **完成度检查**：全部步骤走完后，额外让一个校验角色（或者代码规则）比对“原目标需要的关键产出”是否都在结果里，缺了就判失败；
3. **给重规划设上限**：代码里的 `maxReplans` 就是上限，同时限制“只允许修改 / 追加未完成步骤”，已完成步骤的结果是冻结的，不允许被重规划抹掉。

说白了，计划给了 Agent 全局视野，但**计划本身也是模型的产物，也可能错**。Plan-and-Execute 不是“计划完就高枕无忧”，而是把“接下来做什么”从隐式推理变成了一个可检查、可修改、可审计的显式对象。这里的校验思路，4.5 会系统展开。

## 常见坑

**坑一：Planner 直接写一堆模糊步骤。** 提示里不强调“动词开头、可验证”，模型就可能吐出“处理一下订单”这种步骤，Executor 根本不知道做到哪算完。

**坑二：把整个对话历史都传给 Executor。** 执行某一步只需要“目标 + 前面步骤的结果摘要 + 当前步骤”，传太多反而稀释注意力，还贵。

**坑三：跳步做后面的活。** 系统提示不写“只完成当前步骤”，Executor 很容易一口气把后面几步都干了，导致后续步骤无活可干或重复执行写操作。

**坑四：重规划没有上限。** `while (true)` 套着重规划，失败一次改一次，改十次还在失败，钱倒是花了不少。

**坑五：只看 `status == DONE` 就交付。** 一定要检查有没有 skipped、failed，以及最终产出是否覆盖了目标的每个要求。

## 本节小结

1. ReAct 走一步看一步，适合短任务和探索型任务；多步长任务需要全局清单，Plan-and-Execute 用 Planner、Executor、Replanner 三个角色分工。
2. 计划的数据结构至少包含：步骤 id、可验证的步骤描述、依赖关系、状态和结果摘要。
3. 静态计划简单可预测，动态计划（todo/update_plan 工具）灵活但更难约束，真实项目常常两者结合。
4. 重规划只在步骤失败、前提矛盾、出现新任务、完成度不足时触发，并且要设上限、冻结已完成步骤。
5. 计划本身也可能漂移，交付前必须核对步骤状态与最终产出是否覆盖原目标，不能只看状态变量。
