# 6.5 记忆提取：Agent 应该记住什么，什么时候写入
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

上一节咱们让教练「记住了」用户的信息，但那个例子有点讨巧：用户在开场就规规矩矩地说「我叫小林，目标后端，上海，两年经验」，模型顺手调了个工具。

真实对话不是这样的。

面试教练里的信息，往往散在这些地方：

- 用户答「差不多两年吧，去年刚转岗」，这是工作年限，但没人会明确说「记住我两年经验」；
- 用户答错联合索引后嘟囔一句「哦，最左前缀……我一直记反」，这是薄弱点的直接证据；
- 用户说「每次点评你别先说一堆好听的，直接说问题」，这是偏好，语气还不客气；
- 用户说「今天加班有点累，状态不好」，这是一次性状态，**不该记**；
- 用户说「我手机 138xxxx 你加我，回头提醒我练题」，里面有敏感信息，**不能记**；
- 模型的猜测「你是不是其实不熟分布式？」用户没接话，这**不能当事实**。

所以「提取」这一步，核心不是怎么调模型，而是**判断什么该记、什么不该记、什么时候记、记成什么格式**。这一节把这件事讲透，并给你一个能直接跑、带敏感信息过滤的抽取器。

## 什么值得记，什么不该记

先给判断标准。每条候选信息过四道闸门：

1. **稳定吗？** 一周之后还成立吗？（「今天很累」不稳定；「在职两年」几个月内稳定；「目标岗位后端」在备考周期内稳定）
2. **复用吗？** 下一次对话里用得上吗？（「我周五面试」用得上；「第三个问题的 B 选项」用不上）
3. **可信吗？** 是用户明确说的，还是模型自己猜的？用户说错了但没纠正的，要不要记？
4. **能存吗？** 涉及隐私、证件、联系方式、健康状况吗？能不能最小化、脱敏？

过完闸门，落到具体清单：

| 值得记（长期） | 例子 | 类型 |
| --- | --- | --- |
| 稳定偏好 | 「先结论后展开」「提示点到为止」「别用太多术语」 | `preference` |
| 长期目标 | 「6 月 15 日面后端开发」「目标城市上海」 | `goal` |
| 关键背景事实 | 「在职两年」「主要写 Python/FastAPI」「本科非科班」 | `fact` |
| 纠正过的错误/易错点 | 「联合索引最左前缀总是说反」「RDB/AOF 混」 | `weakness` / `correction` |
| 明确强项 | 「Redis 数据结构答得挺稳」「项目讲得清楚」 | `strength` |
| 关键关系与约定 | 「内推人是他师兄」「下次先复测索引」 | `fact` / `episodic` |

| 不该记（或只留在当前会话里） | 为什么 | 处理 |
| --- | --- | --- |
| 一次性任务细节 | 「第三题选 B」「把这段话改短一点」 | 留在对话历史里，不进长期记忆 |
| 临时状态、情绪 | 「今天加班累」「紧张」 | 最多当轮共情，不落库 |
| 模型自己的推断 | 「你应该不熟分布式吧」 | 除非用户确认，否则不记；记也要标 `confidence` 低、来源 `inference` |
| 寒暄、客套 | 「谢谢」「好的」 | 丢 |
| 敏感信息 | 手机号、邮箱、身份证、银行卡、住址、健康状况、家庭情况、前公司薪资细节 | 拦截或脱敏，默认不存 |
| 公开可查的通用知识 | 「Redis 有五种数据结构」 | 这是知识，不是关于用户的记忆，归题库/KB |
| 过期信息 | 「下周面试」过了就失效 | 要么不记，要么带 `expires_at` |

有个特别好用的自检问法：**「这条信息，如果下次这位用户换一个话题、换一场面试，我还用得上吗？」** 用不上，就别往长期记忆里写。长期记忆是「名片」，不是「录音笔」。

PS：一次性信息也不是完全没用。正在进行的这场面试里，「这题选 B」留在 messages 里就够了；只有当你需要「跨会话」时，才需要写 Store。很多同学一上来就全抽全存，结果画像里一半是垃圾。

## 什么时候写入

三个时机，各有各的脾气：

| 时机 | 做法 | 优点 | 缺点 | 建议 |
| --- | --- | --- | --- | --- |
| **每轮实时抽** | 每次模型回复后用 `afterModel` 调抽取模型 | 信息不丢、及时 | 每轮多一次 LLM 调用（成本 ×2）、延迟增加；容易抽到半截话 | 只用于高价值场景，或用规则先筛「这轮有没有值得记的」 |
| **会话结束批量抽** | 面试报告生成时，把整场对话交给抽取器 | 一次调用、上下文完整、质量最高 | 用户中途退出可能丢；实时性差 | **主力方案**，线上一定要有「会话超时/退出」的兜底触发 |
| **显式「记住这个」** | 提供 `remember` 工具，由模型或用户按钮触发 | 用户意图明确、准确率最高 | 依赖用户主动 | 作为补充，也方便做「用户可控」的隐私卖点 |
| **纠正时立即写** | 用户说「你记错了」时立刻修正 | 防止错误扩散 | 需要单独处理冲突 | 必做，6.6 和 6.10 细讲 |

我的实际配置是：**显式工具（实时）+ 会话结束批量（主力）+ 纠正立即（必做）**。每轮实时抽取先不做——面试教练一场 20 轮，每轮多一次抽取调用，token 直接翻倍，不划算。等你把评估跑通、确认召回命中率是瓶颈了，再考虑对「用户主动陈述」的轮次做实时抽取。

顺带说一句：会话结束的批量抽取，最好由**服务端代码**触发（会话关闭接口 / 定时任务），别只放在某个工具里等模型自己调。模型忘了调，用户就白聊了。

## 提取方式：结构化输出 + 规则过滤

提取本质是一个「从非结构化对话到结构化条目」的信息抽取任务。做法分三层：

```text
对话转录（带说话人）
      │
      ▼  ① LLM 结构化抽取：Zod schema + 明确规则 + 正反例
   MemoryCandidate[]
      │
      ▼  ② 规则过滤：敏感信息、置信度、长度、类型白名单
   MemoryCandidate[]
      │
      ▼  ③ 归一化：key 标准化、去重（6.6 的 MemoryManager 负责）
   MemoryItem[]
```

### 定义 schema

下面几段都放在 `memory-extractor.ts` 里（第 1 段定义 schema）：

```ts
// memory-extractor.ts
import { z } from "zod";

export const MemoryCandidateSchema = z.object({
  type: z.enum(["preference", "goal", "fact", "weakness", "strength", "correction"]),
  key: z.string().describe("归一化主题键，例如 goal:target_role、weakness:sql_index"),
  content: z.string().describe("不超过 80 字的中文陈述，只写结论和必要证据"),
  confidence: z.number().min(0).max(1).describe("用户明说 0.9+；可从多轮推断 0.6~0.8；推测 0.5 以下"),
  importance: z.number().int().min(1).max(5).describe("5=直接影响出题；3=有用；1=可有可无"),
  evidence: z.string().describe("对话中的原话片段，用于复核"),
});
export type MemoryCandidate = z.infer<typeof MemoryCandidateSchema>;

export const ExtractionResultSchema = z.object({
  candidates: z.array(MemoryCandidateSchema).default([]),
});
export type ExtractionResult = z.infer<typeof ExtractionResultSchema>;
```

几个字段的设计意图，值得说清楚：

- **`type` 是枚举**，不让模型自由发挥。自由文本的 type 最后必然变成「偏好/喜欢/习惯/风格」混在一起，没法做路由和权重。
- **`key` 要归一化**，这是冲突判定的抓手（6.6 会依赖它）。但光靠模型输出 key 会飘，所以下面还要加词表映射。
- **`confidence` 分档**：用户原话 > 多轮推断 > 模型猜测。低置信度的记忆要不要用，是召回阶段的事，但**写入时就得标出来**，否则下游没法区分「用户说的」和「模型以为的」。
- **`evidence` 必填**：将来用户质疑「你凭什么说我弱在索引」，你能甩出原话；也是审计和纠错的基础。
- **`content` 限长**：记忆是结论，不是对话原文。超过 80 字通常意味着模型在抄对话。

### 写抽取提示词

提示词里我一般放四块：角色与任务、明确的「记/不记」规则、字段说明、正反例。

```ts
// memory-extractor.ts（续）
export const EXTRACT_SYSTEM = `你是记忆抽取器。你的任务是从「AI 面试教练与候选人的对话」中，提炼出值得长期记住的、关于候选人的稳定信息。

必须遵守：
1. 只抽取候选人明确说过的、或由面试表现直接支撑的事实；教练的猜测、建议、评价（除非候选人明确认可）不要抽。
2. 不抽取：寒暄、一次性状态（如今天很累）、某道题的具体选项、教练自己的话、通用知识。
3. 不抽取任何敏感信息：手机号、邮箱、身份证、银行卡、住址、健康、家庭、薪资明细。遇到此类内容直接忽略。
4. 同一主题合并成一条；content 写成不超过 80 字的陈述句，不要照抄对话原文。但 goal:target_role、goal:target_city、preference:answer_style 这三个 key 的 content 只写短值（如「后端开发」「上海」「先结论后展开」），原话放进 evidence。
5. 没有值得记住的内容时，返回空列表。
6. key 使用「类别:主题」格式，主题优先用英文小写下划线，例如 goal:target_role、goal:target_city、preference:answer_style、weakness:sql_index。`;

export const EXTRACT_USER = `下面是对话转录（候选人 / 教练 / 工具）。请抽取记忆候选。

{transcript}`;
```

再加一两个示例（正例：用户说「我 SQL 最怕联合索引」，抽 `weakness:sql_index`；反例：教练说「你是不是不熟分布式？」，用户只回「嗯……不确定」，不抽），模型的表现会稳定很多。示例别写太长，一正一反足够。

### 为什么不用「自由 JSON」而用 `withStructuredOutput`

`llm.withStructuredOutput(ExtractionResultSchema)` 会把 Zod schema 转成模型的工具/结构化输出格式，返回的是已经校验过的结果对象。比「提示里写请返回 JSON，然后自己 `JSON.parse`」稳得多：字段类型、枚举、范围都在校验。

```ts
// memory-extractor.ts（续）
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

export async function extractMemoryCandidates(llm: BaseChatModel, transcript: string): Promise<MemoryCandidate[]> {
  const structured = llm.withStructuredOutput(ExtractionResultSchema, { name: "ExtractionResult" });
  const messages = [new SystemMessage(EXTRACT_SYSTEM), new HumanMessage(EXTRACT_USER.replace("{transcript}", transcript))];
  let result: ExtractionResult;
  try {
    result = ExtractionResultSchema.parse(await structured.invoke(messages));
  } catch (exc) {
    // 模型偶发不按 schema 输出时兜底：退回 JSON 文本解析
    console.warn(`[warn] 结构化输出失败，退回 JSON 文本解析：${exc}`);
    const raw = (
      await llm.invoke([...messages, new HumanMessage('只输出 JSON，形如 {"candidates": [...]}，不要解释。')])
    ).text;
    const jsonText = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
    result = ExtractionResultSchema.parse(JSON.parse(jsonText));
  }
  return result.candidates;
}
```

PS：`withStructuredOutput` 底层走模型的工具调用（function calling）或原生结构化输出，DeepSeek 的 OpenAI 兼容接口是支持工具调用的，所以默认方式一般没问题；不同版本对 `method` 参数的默认值可能有差异，真遇到不兼容就显式指定（例如 `{ method: "functionCalling" }`），或者干脆走上面的 JSON 兜底分支。

### 敏感信息过滤：正则 + 拦截

模型被明确要求「不要抽敏感信息」，但你不能只靠它。**规则过滤是底线，模型规则是补充**。先写一个敏感信息检测器：

```ts
// memory-extractor.ts（续）
export const SENSITIVE_PATTERNS: Record<string, RegExp> = {
  phone: /(?<!\d)1[3-9]\d{9}(?!\d)/,
  id_card: /(?<!\d)\d{17}[\dXx](?!\d)/,
  email: /[\w.+-]+@[\w-]+\.[\w.]+/,
  bank_card: /(?<!\d)\d{16,19}(?!\d)/,
  secret_words: /(密码|验证码|身份证号|银行卡号|住址|工资条|薪资明细)/,
};

export function findSensitive(text: string): string[] {
  return Object.entries(SENSITIVE_PATTERNS)
    .filter(([, pat]) => pat.test(text ?? ""))
    .map(([name]) => name);
}

export function maskSensitive(text: string): string {
  let out = text ?? "";
  for (const name of ["phone", "id_card", "email", "bank_card"]) {
    const pat = SENSITIVE_PATTERNS[name];
    out = out.replace(new RegExp(pat.source, "g"), "[已脱敏]");
  }
  return out;
}
```

过滤逻辑：

```ts
// memory-extractor.ts（续）
import { createHash } from "node:crypto";

export const CANONICAL_KEYS: Record<string, string> = {
  "goal:target_role": "goal:target_role", "目标岗位": "goal:target_role",
  "target_role": "goal:target_role", "求职意向": "goal:target_role",
  "goal:target_city": "goal:target_city", "目标城市": "goal:target_city",
  "preference:answer_style": "preference:answer_style", "回答风格": "preference:answer_style",
  "weakness:sql_index": "weakness:sql_index", "sql_index": "weakness:sql_index",
  "联合索引": "weakness:sql_index", "weakness:redis_persist": "weakness:redis_persist",
  "redis_persist": "weakness:redis_persist",
};

export function normalizeKey(key: string): string {
  const k = key.trim().toLowerCase().replace(/ /g, "_");
  return CANONICAL_KEYS[key.trim()] ?? CANONICAL_KEYS[k] ?? k;
}

export function filterCandidates(
  candidates: MemoryCandidate[],
  minConfidence = 0.6,
  maxLen = 120,
): [MemoryCandidate[], [MemoryCandidate, string][]] {
  const kept: MemoryCandidate[] = [];
  const dropped: [MemoryCandidate, string][] = [];
  for (const c of candidates) {
    let why: string | null = null;
    const contentHits = findSensitive(c.content);
    const evidenceHits = findSensitive(c.evidence);
    if (contentHits.length > 0 || evidenceHits.length > 0) {
      why = `命中敏感信息 ${JSON.stringify(contentHits.length > 0 ? contentHits : evidenceHits)}`;
    } else if (c.confidence < minConfidence) {
      why = `置信度 ${c.confidence.toFixed(2)} 低于阈值 ${minConfidence}`;
    } else if (c.content.length > maxLen) {
      why = `content 过长（${c.content.length} 字），应压缩成结论`;
    }
    if (why) {
      dropped.push([c, why]);
      continue;
    }
    c.key = normalizeKey(c.key);
    kept.push(c);
  }
  return [kept, dropped];
}
```

然后组装成 `MemoryItem`（`id` 用内容哈希保证同一候选生成同一个 id，方便幂等）：

```ts
// memory-extractor.ts（续）
import { MemoryItemSchema, type MemoryItem } from "./models";

export function toMemoryItems(candidates: MemoryCandidate[], user_id: string, session_id: string): MemoryItem[] {
  const items: MemoryItem[] = [];
  for (const c of candidates) {
    const mid = "m_" + createHash("sha1").update(`${user_id}|${c.key}|${c.content}`, "utf8").digest("hex").slice(0, 10);
    items.push(
      MemoryItemSchema.parse({
        id: mid,
        user_id,
        type: c.type,
        key: c.key,
        content: c.content,
        confidence: c.confidence,
        importance: c.importance,
        session_id,
        evidence: c.evidence,
        source: "extraction",
      }),
    );
  }
  return items;
}
```

### 端到端跑一遍

准备一段带「坑」的对话转录（`demo-extract.ts`，把上面几段都 export 出来再 import）：

```ts
// demo-extract.ts
import "dotenv/config";
import { ChatOpenAI } from "@langchain/openai";
import {
  extractMemoryCandidates,
  filterCandidates,
  toMemoryItems,
} from "./memory-extractor";

const llm = new ChatOpenAI({
  model: "deepseek-chat",
  apiKey: process.env.DEEPSEEK_API_KEY!,
  configuration: { baseURL: "https://api.deepseek.com" },
  temperature: 0, // 抽取任务要稳定可复现，temperature 用 0
});

const TRANSCRIPT = `候选人: 你好，我下个月 15 号面后端开发，目标城市上海，在职两年，主要写 Python 和 FastAPI。
教练: 了解。点评的时候你有什么偏好？
候选人: 先给结论再展开，别绕弯子。另外我手机 13812345678，你到时候提醒我练题。
教练: 好。第一题：联合索引 (user_id, status, created_at)，WHERE status=1 AND user_id=42 能命中吗？
候选人: 能吧，三个字段都在索引里。
教练: 最左前缀的起点是 user_id，你刚才说成了先从 status 开始，顺序反了，这题 4 分。
候选人: 哎，我最左前缀总是记反。对了今天加班有点累，状态一般。
教练: 你是不是其实不太熟分布式？要不下次考你 CAP？
候选人: 嗯……说不准，先不聊那个。

工具: evaluate_answer -> {"score": 5.0, "tags": ["sql_index"]}`;

const candidates = await extractMemoryCandidates(llm, TRANSCRIPT);
const [kept, dropped] = filterCandidates(candidates);
const items = toMemoryItems(kept, "u_1001", "s_20261218");

console.log(`抽取到 ${candidates.length} 条候选，保留 ${kept.length} 条，丢弃 ${dropped.length} 条\n`);
for (const it of items) {
  console.log(
    `[${it.type.padEnd(10, " ")}] ${it.key.padEnd(26, " ")} conf=${it.confidence.toFixed(2)} imp=${it.importance} | ${it.content}`,
  );
}
for (const [c, why] of dropped) {
  console.log(`[丢弃] ${c.key} -> ${why}`);
}
```

一次比较理想的输出（措辞会有差异，结构和条数应大致如此）：

```text
抽取到 7 条候选，保留 5 条，丢弃 2 条

[goal      ] goal:target_role           conf=0.95 imp=5 | 后端开发
[goal      ] goal:target_city           conf=0.90 imp=4 | 上海
[fact      ] fact:interview_date        conf=0.85 imp=4 | 预计 2026 年 1 月 15 日前后面试
[preference] preference:answer_style    conf=0.92 imp=4 | 先结论后展开
[weakness  ] weakness:sql_index         conf=0.88 imp=5 | 联合索引最左前缀顺序反复记反，需先复述索引列顺序再练
[丢弃] fact:contact_phone -> 命中敏感信息 ["phone"]
[丢弃] weakness:distributed -> 置信度 0.45 低于阈值 0.6
```

注意 `goal:target_role`、`goal:target_city`、`preference:answer_style` 这几条，`content` 写的是**短值**（「后端开发」「上海」「先结论后展开」），而不是一整句话——因为它们要直接同步进 `UserProfile` 的字段（6.6 和 6.10 会用到）。像「面试时间」这种细节，单独用 `fact:interview_date` 存。

对照着看，这段输出体现了四件事：

- 「今天加班累」和「嗯……说不准」都没进结果——一次性状态和模型猜测被规则挡在 prompt 之外；
- 「手机号」那条被正则拦下，**连 evidence 里带号码也会被拦**（因为 `evidence` 也检查）；
- 「最左前缀总记反」被抽成了 `weakness:sql_index`，还带了证据，这就是 6.11 复测要用的东西；
- 「分布式不熟」是教练的猜测，置信度低，被阈值过滤掉——不是永远不记，而是「等用户确认了再记」。

## 补一个入口兜底：`piiMiddleware`

如果你的对话本身会把用户输入直接带给模型，可以在入口再挂一层 LangChain 自带的 `piiMiddleware`，把邮箱、信用卡号、IP 之类先脱敏，别让它们进入模型上下文（`llm`、`rememberFact`、`store` 沿用 6.4 的定义）：

```ts
import { createAgent, piiMiddleware } from "langchain";

const agent = createAgent({
  model: llm,
  tools: [rememberFact],
  middleware: [
    piiMiddleware("email", { strategy: "redact", applyToInput: true }),
    piiMiddleware("phone", {
      strategy: "mask",
      detector: /(?<!\d)1[3-9]\d{9}(?!\d)/,
      applyToInput: true,
    }),
  ],
  store,
});
```

内置类型有 `email`、`credit_card`、`ip`、`mac_address`、`url`，也可以用 `detector` 传正则或检测函数自定义（上面手机号就是自定义的）。`strategy` 支持 `redact`（替换为占位符）、`mask`（部分保留）、`hash`（替换为哈希）、`block`（直接拦截）；`applyToInput` / `applyToOutput` / `applyToToolResults` 分别控制检查用户输入、模型输出和工具结果（默认只检查输入）。参数名在不同小版本可能略有差异，以本地 `node_modules/langchain/dist/agents/middleware/pii.d.ts` 里 `piiMiddleware` 的签名为准。

注意它解决的是「别让敏感信息进模型」，跟「别把敏感信息写进记忆」是两件事，两层都要有。

## 常见坑

- **让模型自由写 key**：「目标岗位」「目标岗位是什么」「target_role」「求职方向」四种写法各存一条，冲突检测直接失效。一定要有 `normalizeKey` 词表。
- **只靠 prompt 拦敏感信息**：模型对「我手机 138xxxx」这种内容非常乐意抽出来做 `fact`。正则兜底不可省。
- **把「教练的话」当「用户的话」**：转录里必须带说话人标记（`候选人:` / `教练:`），提示词里明确「只抽候选人的」。否则模型会把的点评模板当成用户特征。
- **把「第 3 题选 B」「今天状态差」也存了**：闸门第一、第二问就不过关，提取 prompt 里写清楚反例。
- **每轮都抽**：成本翻倍且产生大量碎片记忆。会话结束批量抽 + 显式工具实时写，性价比最高。
- **没有 evidence**：后面用户说「我没说过」，你只能哑口无言。evidence 必填。
- **抽取时用了很高的 temperature**：同一个对话抽两次结果不同，没法评估。抽取用 `temperature: 0`。
- **忘记记录 `session_id` 和 `source`**：将来追溯「这条记忆从哪来」、按会话删除，都会抓瞎。

## 本节小结

- 记忆提取是「判断」不是「搬运」：过四道闸门（稳定、复用、可信、能存），把稳定偏好、长期目标、关键事实、纠正过的错误、强项和明确约定记下来；一次性细节、寒暄、模型猜测、敏感信息、通用知识一律不记。
- 写入时机推荐「显式工具实时写 + 会话结束批量抽 + 纠正立即改」；会话结束的批量抽取要由服务端兜底触发，别只靠模型自觉调工具。
- 抽取用 `withStructuredOutput(ExtractionResultSchema)` 拿受校验的 `MemoryCandidate`（type 枚举、key、content、confidence、importance、evidence），失败时退回 JSON 文本解析。
- 写入前过一层规则过滤：正则拦手机号/身份证/邮箱/银行卡/敏感词，置信度低于 0.6 的丢弃或待确认，content 过长要求压缩；再用词表把 key 归一化，用内容哈希生成幂等 id。
- `piiMiddleware` 用来在入口脱敏，和写入侧过滤是两层防线，不能互相替代；`evidence` 是纠错和审计的命根子。
