# 1.8 普通模型、推理模型与多模态模型如何选择
> 第 1 章 · 大语言模型与 AI 应用基础

上一节咱们聊到，光靠调 temperature 治不了幻觉，得靠证据、工具、校验。

那顺着这个思路往下想：既然工具和代码更可靠，**Agent 里是不是所有事都得交给大模型？**

肯定不是。

举个特别常见的例子：用户说"这笔退款超过 2000 了，要不要人工审核？"。这件事的正确做法是用代码比较两个数字，而不是让模型"思考"一遍 3000 和 2000 谁大。模型在这件事上只需要做最后一步：把"需要人工审核"这个已经确定的结论，改写成一句让用户看着舒服的客服回复。

再比如：用户上传了一张杯子破损的照片。你把文字描述发给纯文本模型，它再聪明也看不到图——这时候需要的是能"看图"的模型。

所以一个真实的 Agent 系统，在调用模型之前，得先判断：**这件事该不该交给模型？如果该，交给哪种模型？**

这一节咱们先把三类模型的分工讲清楚，然后动手写一个**可运行的模型路由器（Model Router）**，把"看图、走代码、走推理模型、走普通模型"这四种路线自动分出来。

## 先把"调模型"放回系统里

不少同学脑海里的 Agent 流程是这样的：

```text
用户输入 ──► 大模型 ──► 输出
```

真实系统更接近这样：

```text
用户输入
   │
   ▼
[预处理：整理问题、补上下文、识别图片/附件、拼 messages]
   │
   ▼
[路由器：这件事该谁干？]
   ├──► 普通代码 / 规则引擎 / 数据库
   ├──► 模板（固定文案）
   ├──► 普通文本模型（改写、总结、抽取、分类）
   ├──► 推理模型（多规则、多条件、多步分析）
   ├──► 多模态模型（看图、读截图、读票据）
   └──► 工具 / 外部 API
   │
   ▼
[结果校验：格式、引用、权限、敏感词] ──► 返回用户 / 转人工
```

调用模型只是系统里的一个能力模块，不是全部。

理解这点以后，再看"普通模型、推理模型、多模态模型"，就不会把它们当成三种"高级程度不同"的东西，而是三个**解决不同问题的角色**。

## 三类模型，各自解决什么问题

| 类型 | 输入 | 擅长 | 不擅长 | 在系统里的位置 | 延迟与成本 |
| --- | --- | --- | --- | --- | --- |
| 普通模型（非思考模式） | 文本 | 改写、总结、抽取、分类、客服话术、翻译 | 多条件推理、复杂计算、看图 | 表达层 | 快、便宜 |
| 推理模型（思考模式） | 文本 | 多条规则取舍、多步推导、代码定位、任务规划、数学 | 事实性仍可能错；慢；不适合简单改写 | 分析层 | 慢、贵（思考 token 也算输出） |
| 多模态模型 | 文本 + 图片 / 截图 / 票据页面 | 看图描述、OCR 读字、图表理解、破损判断 | 精确金额计算、复杂规则判定 | 感知层 | 取决于图片尺寸与模型，通常比纯文本贵 |

几个重要提醒：

- **普通模型不是"差模型"。** 它只是没有开启深度思考、或者定位偏生成。改写、总结、抽取这类任务，用普通模型又快又便宜，效果一点不差。
- **"普通 / 推理 / 多模态"不一定对应三个独立的模型名。** 以 DeepSeek 当前文档为例：
  - `deepseek-flash` 支持在思考模式与非思考模式之间切换，也支持图像理解输入；
  - `deepseek-v4-pro` 更偏推理，文档里标注不支持图像理解；
  - 旧教程里常见的 `deepseek-chat` / `deepseek-reasoner` 是更早的命名，模型会迭代，**选型前先看官方文档的模型列表和能力矩阵**。
- **DeepSeek 当前默认开启思考模式。** 这是个大坑：你以为在调"普通模型"，其实它在思考，速度慢、token 多。要调普通模型，必须显式传 `thinking: {"type": "disabled"}`。
- **思考模式不支持 temperature / presence_penalty 等参数**，传了也不生效。所以推理模型的选择，更多靠"开不开思考、思考强度多大（`reasoning_effort`: low / high / max）"来控制。

### 延迟和成本，差多少？

给几个经验值，帮你建立直觉（实际以你的压测为准）：

- 一句客服改写：几十到一两百 token，通常一到两秒内返回；
- 多规则推理：思考 token 可能是答案本身的几倍，响应常见三到十秒；
- 一张图片：按尺寸折算 token，DeepSeek 当前文档给的上限是每张 1024 token，另外还要看模型单价；
- 推理模型的输出单价通常比普通模型高不少。比如官方价格页里 `deepseek-v4-pro` 的输出单价是 `deepseek-flash` 的数倍。

所以"都上最强模型"在真实业务里通常行不通：成本受不了，延迟也受不了。

## 一个非常好用的决策顺序

遇到一个任务，按下面的顺序问自己，别一上来就想"用哪个模型"：

```text
1. 有没有非文本证据（照片、截图、票据、PDF 页面）？
      有 → 先走多模态，把图里的信息读出来
2. 能不能用确定性代码 / 规则算出来？（金额阈值、库存、权限、状态机、日期差）
      能 → 代码，不调模型
3. 是不是固定文案、纯模板？（营业时间、退货地址、标准话术）
      是 → 模板，不调模型
4. 是不是只需改写、总结、抽取、分类？（事实已确定）
      是 → 普通模型（关掉思考）
5. 是否需要多步分析、在多个条件之间取舍、定位问题？
      是 → 推理模型（开思考，必要时调高 reasoning_effort）
6. 都不需要 → 不调用模型
```

口诀：**先感知、再规则、再模板、再表达、最后推理。**

这个顺序不是拍脑袋：越靠前的越确定、越便宜、越可控；越靠后的越贵、越慢、越需要校验。把不确定性留到最后一步，系统整体才稳。

## 动手：写一个 Model Router

下面这段代码不依赖任何第三方库就能跑：没有设置 API Key 时，它只打印路由结果和将要发送的请求体；设置了 Key，就会真的调用 DeepSeek。

```ts
// 1.8 一个最小可运行的 Model Router（没有 API Key 时只打印路由和请求体）
// 运行：npx tsx model-router.ts；需要真实调用时：npm install openai 后 npx tsx --env-file=.env model-router.ts

type Task = {
  taskId: string;
  text: string;
  hasImage?: boolean;
  order?: Record<string, number>;
};

type Route = {
  name: "vision" | "code_rule" | "reasoning" | "normal";
  layer: string;
  model: string | null;
  thinking: "enabled" | "disabled" | null;
  reason: string;
};

type Profile = {
  hasImage: boolean;
  asksRewrite: boolean;
  asksRuleAnalysis: boolean;
  hasOrder: boolean;
};


// 第一步：把任务变成一组可判断的特征
function profile(task: Task): Profile {
  const text = task.text;
  return {
    hasImage: task.hasImage ?? false,
    asksRewrite: ["改写", "润色", "翻译", "客服回复"].some((k) => text.includes(k)),
    asksRuleAnalysis: ["规则", "依据", "为什么", "怎么处理"].some((k) => text.includes(k)),
    hasOrder: Object.keys(task.order ?? {}).length > 0,
  };
}


// 第二步：按优先级决定路线。顺序很关键：先模态，再规则，再推理，最后普通模型
function route(p: Profile): Route {
  if (p.hasImage) {
    return { name: "vision", layer: "感知层", model: "deepseek-flash", thinking: "disabled", reason: "关键证据在图片里，先把图读懂" };
  }
  if (p.hasOrder) {
    return { name: "code_rule", layer: "业务规则层", model: null, thinking: null, reason: "金额阈值是确定性规则，代码算比模型可靠" };
  }
  if (p.asksRuleAnalysis) {
    return { name: "reasoning", layer: "分析层", model: "deepseek-v4-pro", thinking: "enabled", reason: "多条规则、多个条件，需要先分析再结论" };
  }
  return { name: "normal", layer: "表达层", model: "deepseek-flash", thinking: "disabled", reason: "事实已确定，只需组织语言或做总结" };
}


function runCodeRule(task: Task) {
  const amount = Math.trunc(task.order!.refund_amount);
  const threshold = Math.trunc(task.order!.threshold);
  return { need_manual_review: amount > threshold, amount, threshold };
}


function buildBody(task: Task, r: Route) {
  const body: Record<string, unknown> = {
    model: r.model,
    messages: [
      { role: "system", content: "你是售后助手，只根据给定事实简洁作答，不要编造。" },
      { role: "user", content: task.text },
    ],
    thinking: { type: r.thinking }, // 关键：普通任务必须显式关掉思考模式
  };
  if (r.thinking === "enabled") {
    body.reasoning_effort = "high"; // 需要深度思考时再打开强度
  }
  return body;
}


type CallResult =
  | { dry_run: true; request_body: Record<string, unknown> }
  | { dry_run: false; content: string | null; usage: unknown };

async function callModel(task: Task, r: Route): Promise<CallResult> {
  const body = buildBody(task, r);
  if (!process.env.DEEPSEEK_API_KEY) {
    return { dry_run: true, request_body: body };
  }
  const { default: OpenAI } = await import("openai"); // 延迟导入：没装 SDK 也能跑 dry-run

  const client = new OpenAI({ apiKey: process.env.DEEPSEEK_API_KEY, baseURL: "https://api.deepseek.com" });
  const params: Record<string, unknown> = {
    model: body.model,
    messages: body.messages,
    thinking: body.thinking, // DeepSeek 的厂商扩展字段，OpenAI 类型里没有，用宽松类型透传
  };
  if ("reasoning_effort" in body) {
    params.reasoning_effort = body.reasoning_effort; // 只在需要时传
  }
  const resp = await client.chat.completions.create(params as any);
  return { dry_run: false, content: resp.choices[0].message.content, usage: resp.usage };
}


const TASKS: Task[] = [
  { taskId: "T1-改写回复", text: "把“订单 A1024 金额 3000 元，需人工审核”改写成一句客服回复。" },
  { taskId: "T2-阈值判断", text: "订单 A1024 的退款金额是 3000 元，超过 2000 元阈值了吗？", order: { refund_amount: 3000, threshold: 2000 } },
  {
    taskId: "T3-多规则判断",
    text: "用户签收 3 天，商品非生鲜，退款 3000 元。规则 A：普通商品 7 天内可退；规则 B：生鲜不支持无理由退；规则 C：超 2000 元需人工。请判断流程并说明依据。",
  },
  { taskId: "T4-看图判断", text: "这张照片里的杯子把手是不是断了？", hasImage: true },
  { taskId: "T5-总结工单", text: "把这段工单总结成 20 字以内：用户反馈物流慢，要求补偿。" },
];

for (const t of TASKS) {
  const p = profile(t);
  const r = route(p);
  console.log(`[${t.taskId}] -> ${r.name}（${r.layer}）｜原因：${r.reason}`);
  if (r.name === "code_rule") {
    console.log("   不调用模型，代码结果：", runCodeRule(t));
  } else if (r.name === "vision") {
    console.log("   先按多模态格式构造 content：文本块 + image_url 块（真实调用需传图）");
  } else {
    const result = await callModel(t, r);
    if (result.dry_run) {
      console.log("   未设置 DEEPSEEK_API_KEY，仅打印请求体：");
      console.log("   ", JSON.stringify(result.request_body));
    } else {
      console.log("   模型回答：", result.content);
      console.log("   用量：", result.usage);
    }
  }
}
```

运行（不设置 Key）输出：

```text
[T1-改写回复] -> normal（表达层）｜原因：事实已确定，只需组织语言或做总结
   未设置 DEEPSEEK_API_KEY，仅打印请求体：
    {"model":"deepseek-flash","messages":[{"role":"system","content":"你是售后助手，只根据给定事实简洁作答，不要编造。"},{"role":"user","content":"把“订单 A1024 金额 3000 元，需人工审核”改写成一句客服回复。"}],"thinking":{"type":"disabled"}}
[T2-阈值判断] -> code_rule（业务规则层）｜原因：金额阈值是确定性规则，代码算比模型可靠
   不调用模型，代码结果： { need_manual_review: true, amount: 3000, threshold: 2000 }
[T3-多规则判断] -> reasoning（分析层）｜原因：多条规则、多个条件，需要先分析再结论
   未设置 DEEPSEEK_API_KEY，仅打印请求体：
    {"model":"deepseek-v4-pro","messages":[...],"thinking":{"type":"enabled"},"reasoning_effort":"high"}
[T4-看图判断] -> vision（感知层）｜原因：关键证据在图片里，先把图读懂
   先按多模态格式构造 content：文本块 + image_url 块（真实调用需传图）
[T5-总结工单] -> normal（表达层）｜原因：事实已确定，只需组织语言或做总结
   ...（同样走 deepseek-flash，关闭思考）
```

五个任务走了四条不同路线，其中 T2 压根没调模型。

**多模态请求的格式长什么样？** 它不是把 `content` 写成字符串，而是写成一个内容块数组（DeepSeek 的 OpenAI 兼容接口示例）：

```ts
const messages = [
  {
    role: "user",
    content: [
      { type: "text", text: "这张照片里杯子的把手是不是断了？" },
      { type: "image_url", image_url: { url: "https://example.com/cup.jpg" } },
    ],
  },
];
```

图片可以是外部 URL，也可以是 `data:image/jpeg;base64,...` 的内联数据。注意：不是所有模型都支持图片输入，当前 DeepSeek 文档里是 `deepseek-flash` 支持，`deepseek-v4-pro` 不支持；以官方文档为准。

## 路由器不是写死的 if 就完事

上面这个 demo 用关键词和字段判断，适合演示，也能应付规则明确的场景。但真实项目里要考虑更多：

- **任务特征可能很模糊。** "帮我看下这个订单是不是该退款"可能同时涉及图片、规则、推理。可以让一个小分类模型先打标，或者用规则加模型兜底。
- **路由本身要可观测。** 每次路由都记录"命中了哪条规则、走了哪条路线、为什么"，出问题才能复盘。
- **路由错误有代价。** 把看图任务误判成纯文本，模型只能瞎猜；把简单改写误判成推理，成本翻几倍。要针对"错路由"单独做评估。
- **要有降级方案。** 推理模型超时或失败 → 降级普通模型 + 提示"需要人工确认"；多模态识别失败 → 提示用户重传或转人工。
- **成本预算要参与路由。** 可以给不同路线设配额，比如单次请求推理模型调用占比不超过 20%。

## 记住：不是所有事都交给模型

把"不该给模型的事"列一下，贴在工位上：

| 任务 | 更合适的做法 | 原因 |
| --- | --- | --- |
| 金额比较、库存判断、日期差 | 代码 | 精确、可审计、零延迟 |
| 权限校验、审批流 | 规则引擎 / 数据库 | 模型不能当权限系统 |
| 固定文案（地址、营业时间、标准话术） | 模板 | 零成本、零幻觉 |
| 敏感词、格式校验 | 正则 / 规则 | 确定性好、可解释 |
| 图片里有没有破损 | 多模态模型 | 非文本证据，代码搞不定 |
| 多规则冲突怎么判 | 推理模型 / 规则 + 人工 | 需要权衡和多步分析 |
| 把结论说成人话 | 普通模型 | 语言组织是它的强项 |

一句话：**把模型当同事，不是当万能胶。** 该它干的交给它，不该它干的老老实实写代码。

## 常见误区

**误区一："都上最强的模型最省事。"**

最强通常意味着最慢、最贵，而且简单任务上未必更好。更关键的是，很多任务根本不该用模型。

**误区二："让模型算钱、比大小、生成订单号。"**

模型做精确数值计算和长 ID 复制并不可靠。这类事情代码做完，把结果交给模型做表达。

**误区三："只按任务难易选模型，不看输入模态。"**

图里才有证据，你却发给纯文本模型，它只能编。先判断输入里有没有非文本内容。

**误区四："我调的是 deepseek-flash，所以默认就是普通模型。"**

DeepSeek 当前模型默认开启思考模式。不显式关闭，你以为的"普通调用"其实在跑思考，成本和延迟都会高于预期。

**误区五："多模态模型能看懂图，所以金额、条款也让它顺便判断。"**

看图归看图，规则判定和金额计算仍然建议交给代码或推理 + 校验。多模态的输出同样要结构化、要复核。

## 本节小结

- Agent 不是"所有事都交给模型"，而是根据任务选择能力：普通代码、模板、普通模型、推理模型、多模态模型、外部工具。
- 普通模型适合事实已定的改写、总结、抽取、分类；推理模型适合多条件、多规则、多步分析；多模态模型适合处理图片等非文本证据。
- DeepSeek 当前模型默认开启思考模式，调普通能力要显式关闭；思考模式忽略 temperature；模型名和能力矩阵以官方文档为准。
- 路由的决策顺序建议是：先看模态 → 再看能否用确定性规则 → 再看是否固定模板 → 再看是否只需改写 → 最后才考虑推理模型。
- 路由要可观测、可评估、有降级方案，最好把成本预算也纳入考虑；模型是同事，不是万能胶。
- 下一节咱们往下钻一层：Transformer 里面到底发生了什么，为什么它能理解上下文、又为什么长上下文这么贵。
