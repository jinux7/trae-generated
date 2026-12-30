# 2.4 RAG 文档处理：解析、清洗、分块与版本更新
> 第 2 章 · RAG 原理、向量数据库、混合检索与 Rerank

前几节咱们的“知识库”都是直接写在代码里的几条字符串，干净、整齐、想怎么切就怎么切。

真实项目里完全不是这样。

你拿到的是一堆 PDF、Word、飞书导出的 Markdown、网页另存的 HTML。里面有页眉页脚、有表格、有扫描件、有乱码，同一份政策还躺着 2024 版和 2026 版。你把它丢进检索库，用户问“退款几天到账”，召回来的第一段可能是“内部资料 第 3 页 共 12 页”。

然后模型照着这行字写答案，还给你标了个 `[1]`。

这一节就讲 RAG 里最脏、最累、但收益最高的一环：**文档处理**。很多团队 RAG 效果上不去，最后查来查去，问题不在模型也不在向量库，就在切块和清洗上。

## 先看看“不处理”会发生什么

假设咱们直接把 `refund-rules-v3.md` 原文按 400 字硬切，不做任何清洗和标题感知，会切出这样的块：

```text
—— 块 7 ——
# 退款政策（2026 版）
## 4. 到账时效
退款原路退回，银行卡 1-7 个工作日到账。
---
内部资料 · 严禁外传
第 3 页 共 12 页
## 5. 运费承担
因质量问题退货的，运费由商家承担；非质量问题退货，运费由买家承担。
```

三个毛病一眼能看到：

1. **页眉页脚混进正文**：“内部资料 · 严禁外传”“第 3 页 共 12 页”占了块里不少字数，还会污染向量，让“内部资料”这种词变成高频特征。
2. **标题和正文被切开了**：“## 4. 到账时效”落在块 7 的开头，紧接着却是上一节的结尾，语义错位。
3. **两块内容挤在一个块里**：到账时效和运费承担被拼在一起，向量变成“平均语义”，检索“运费谁出”时分数被拉低。

所以文档处理的目标很明确：**让每一个 chunk 都是“一个完整、自洽、干净的小主题”**，并且带上足够的元数据，方便过滤、引用和更新。

## 第一步：解析（Parsing）

不同格式的文档，解析出来的质量天差地别。咱们按常见程度说：

| 格式 | 推荐工具 | 说明 |
| --- | --- | --- |
| Markdown / TXT | 直接读 | 最省心，优先让业务方导出 Markdown |
| HTML | `cheerio`、`@mozilla/readability`（配 `jsdom`） | 去掉 `<script>`、`<style>`、导航栏，只留正文 |
| PDF（文字版） | `pdf-parse`、`pdfjs-dist` | 前者快，后者能按坐标抽表格更好用 |
| PDF（扫描件） | OCR：PaddleOCR、云厂商 OCR | 解析成本高、错误率高，能做的话尽量找原始文档 |
| Word | `mammoth` | 转成 HTML 或 Markdown 后再处理，表格落在 `<table>` 里，不会混进段落文本 |
| 飞书/Confluence | 官方 API 导出 | 带上文档 ID、更新时间、负责人，这些就是天然元数据 |

PDF 有个坑特别常见：**多栏排版**。`pdf-parse` 按文本流顺序抽，左右两栏会串行读成“左栏第一行 右栏第一行 左栏第二行……”，句子全乱。遇到这种文档，要么换 `pdfjs-dist` 按坐标和栏切分，要么老老实实人工整理——RAG 里花半天整理文档，比花三天调检索参数划算得多。

表格是另一个坑。`pdf-parse` 抽表格通常抽出一坨空格拼接的文本，行列关系全丢。处理建议有两条：

- 能转成 Markdown 表格就转，保留 `|` 分隔；
- 更好的方式是把表格**按行转成自然语言句子**，比如把“退款方式 | 到账时效”这种表转成“银行卡退款：1-7 个工作日到账。”这样既保留结构，又方便向量检索，还方便模型直接读。

PS：如果你在解析阶段发现某类文档怎么抽都是乱码，最省事的做法是回去找业务方要源文件，而不是写一堆正则硬修。后面 2.12 节的项目里，我们会要求业务方统一以 Markdown 提交文档，就是这个道理。

## 第二步：清洗（Cleaning）

清洗不是“把文本洗干净”这么笼统，它有几件具体的事：

1. **不可见字符**：BOM（`\ufeff`）、零宽空格（`\u200b`）、软连字符。它们在检索里看不见，却会破坏分词和匹配。
2. **换行与空白**：统一 `\r\n` 为 `\n`，把连续空格压成一个，把 3 个以上连续换行压成两个空行。
3. **页眉页脚**：两种办法。一种用正则匹配“第 X 页”“内部资料”“© 2026 xx 公司”这类固定格式；另一种更通用——统计每页第一行和最后一行，**在超过一半页面都出现的行，判为页眉页脚统一删掉**。
4. **乱码**：常见于中文 PDF 抽取，比如“退款”变成“\ufffd\ufffd”。如果乱码比例超过 5%，这份文档应该打回重解析或转人工，别硬用。
5. **重复内容**：同一份文档在不同目录各存一份是常事。文档级用内容 hash 去重；chunk 级可以算 embedding 余弦，高于 0.95 的视为重复块。

注意一个细节：清洗时**不要用 `String.prototype.normalize("NFKC")`** 处理中文正文。NFKC 会把全角逗号“，”变成半角“,”，把全角括号变成半角括号，看起来是“规范化”了，实际把中文标点全毁了，后面按“。”切句也会失效。中文正文用 `NFC`（`text.normalize("NFC")`）就够了，只有数字、单位这类需要统一时再单独处理。

## 第三步：分块（Chunking）

分块策略直接决定检索上限。常见的有五种：

**1. 固定长度切分**：每 400 字切一刀，切到哪算哪。实现最简单，缺点是会在句子中间下刀，把“超过 2000 元需转财务部”切成两半。

**2. 递归字符切分**：按分隔符优先级递归切——先按段落 `\n\n`，太长再按换行，再按句号，再按逗号，最后才按字符硬切。这是最常用的默认策略，能在“尽量不切碎句子”的前提下控制块大小。本节的实现就是它。

**3. 按标题切分**：按 Markdown 的 `##`、`###` 切，每个小节一个块（太长再二次切）。政策、SOP、手册这类结构化文档效果最好，因为每块天然是一个完整主题。缺点是块大小不均，有的一节 50 字，有的一节 2000 字。

**4. 语义切分**：先按句子算 embedding，相邻句子相似度突然掉到谷底的地方就是切点。效果好，但要用模型，成本高，一般不作为首选。

**5. 父子块（Small-to-Big）**：检索时用小块（比如 150 字）保证精度，命中后返回它所属的大块（比如整节 800 字）给模型保证上下文完整。这个方案对“小块语义集中、但答案需要上下文”的场景非常有效，代价是存储两份文本、要多一层父子映射。

**还有几种内容要用专门的切法**：

- 表格不要跨行切，一行一条，或者整表一个块；
- 编号规则（“SOP-RF-07”）一整条不要拆；
- 问答对、工单记录，一问一答一个块，别把问题和答案拆开；
- 代码块用三反引号包起来整体保留。

### chunk_size 与 overlap 怎么选

这块没有标准答案，但有几个可以落地的经验值：

| 参数 | 建议 | 原因 |
| --- | --- | --- |
| `chunk_size` | 中文 300~500 字 | 太小（<200）缺上下文，检索回来拼不出答案；太大（>800）语义被稀释，一块里混多个主题 |
| `overlap` | `chunk_size` 的 10%~20%，即 50~80 字 | 防止一句话/一条规则被切断后两边都看不全 |
| 单块 token 上限 | 明显小于 embedding 模型上限（8191 token） | 超过会被截断甚至报错，而且长块向量质量差 |
| 切块版本号 | `CHUNKER_VERSION` 写进元数据 | 改了切块参数，评估标注和旧数据都要能对应上 |

一个非常实际的检查方法：随机抽 20 个块，**自己只看这个块，能不能独立读懂它在说什么**。如果读不懂，说明切得太碎或缺标题；如果一块里能读出三个不相干的主题，说明切得太大。

## metadata 设计：别只存文本

向量库里真正值钱的不只是向量，还有挂在每一条 chunk 上的元数据。后面权限过滤、版本控制、引用溯源、增量更新，全靠它。咱们全课程统一的字段设计如下：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `chunk_id` | VARCHAR | 主键，`{doc_id}#{chunk_idx}`，稳定可复现 |
| `doc_id` | VARCHAR | 文档 ID，如 `refund-rules-v3`，更新时按它删 |
| `doc_hash` | VARCHAR | 清洗后正文的 SHA-1，判断文档有没有变 |
| `title` | VARCHAR | 文档标题，拼 prompt 时给模型看 |
| `dept` | VARCHAR | 归口部门，如 `财务部`，用于过滤与统计 |
| `version` | VARCHAR | 文档版本，如 `2026-v3` |
| `effective_from` | VARCHAR | 生效日期 `2026-01-01`，用于取最新版 |
| `status` | VARCHAR | `active` / `archived`，旧版标 archived 而不是删掉 |
| `acl` | JSON 数组 | 可见范围，如 `["public"]` 或 `["dept:cs","dept:finance"]` |
| `source` | VARCHAR | 来源路径或 URL，回答里可以展示 |
| `chunk_idx` | INT32 | 块在文档内的序号，用于按顺序还原上下文 |
| `chunk_hash` | VARCHAR | 块内容 hash，便于去重 |
| `chunker_version` | VARCHAR | 切块策略版本 |
| `updated_at` | VARCHAR | 入库时间 |

## 版本与更新：别让旧政策和新政策一起被检索到

知识库不是一次建完就结束的。政策一年改三四次，人员、部门也在变。更新要解决三件事：

**1. 怎么知道文档变了？** 存下清洗后正文的 `doc_hash`。每次同步时重新算一遍，hash 没变就跳过，省下 embedding 的钱和时间。

**2. 变了之后怎么替换？** 最稳的做法是 **按 `doc_id` 删掉旧块，再整篇重新切块插入**：

```text
新文档入库流程
  解析 → 清洗 → 算 doc_hash
        │
        ├─ hash 与库中一致 ──► 跳过（记录 skipped）
        │
        └─ hash 不同（或首次）
                │
                ▼
        按 doc_id 删除旧 chunks  ──► 重新切块 ──► embedding ──► 批量插入
                │
                ▼
        更新文档登记表（doc_registry）里的 version / doc_hash / status
```

不要试图做“块级别的 diff 增量更新”。块序号会因为切分边界变化而整体漂移，你以为更新了第 5 块，其实后面的全错位了。整篇替换逻辑简单、结果确定，是绝大多数团队的正确选择。

**3. 旧版本怎么处理？** 两种做法，按业务选：

- **归档**：旧文档的 chunk 不删，把 `status` 改成 `archived`、`effective_from` 保留。检索时加过滤条件 `status == "active"`，这样历史问题（“去年的政策是怎么规定的”）还能查到旧版。
- **物理删除**：只保留最新版，检索条件更简单，但失去了回答“历史规则”的能力。

咱们这套课程采用“归档 + 检索时过滤 `status == 'active'`”的方案。注意：**过滤一定要在检索时做**，而不是靠 prompt 里提醒模型“请忽略旧版本”——模型不会那么听话。

## 动手：清洗 + 切块 + 生成 chunks.jsonl

先准备三份样例文档，放在 `data/docs/` 下。为了演示真实感，咱们在 Markdown 顶部加一段简单 front matter：

```markdown
---
doc_id: refund-rules-v3
title: 退款政策（2026 版）
dept: 财务部
version: 2026-v3
effective_from: 2026-01-01
status: active
acl: public
---

# 退款政策（2026 版）

## 1. 无理由退款
普通商品签收后 7 天内可申请无理由退款。生鲜、定制商品不支持无理由退款。

## 2. 审核权限
退款金额不超过 2000 元由系统自动审核；超过 2000 元需转财务部人工审核，1 个工作日内出结果。
风控标记订单、30 天内退款次数达到 3 次的订单，由风控部人工复核。

## 3. 到账时效
退款原路退回：银行卡 1-7 个工作日到账，微信、支付宝 1-3 个工作日到账。

## 4. 运费承担
因质量问题退货的，运费由商家承担；非质量问题退货，运费由买家承担。
```

第二份 `data/docs/refund-sop-v2.md`：

```markdown
---
doc_id: refund-sop-v2
title: 退款审核 SOP
dept: 财务部
version: 2026-v2
effective_from: 2026-03-01
status: active
acl: dept:cs,dept:finance,dept:risk
---

# 退款审核 SOP

## 1. 自动审核范围
金额不超过 2000 元、无风控标记、30 天内退款次数少于 3 次的订单，由系统自动审核，2 小时内完成。

## 2. 人工审核 SOP-RF-07
金额超过 2000 元的订单进入人工审核队列，由财务部在 1 个工作日内完成审核。
审核时需要核对：订单号、签收时间、商品类别、退款金额、发票状态。

## 3. 风控复核
命中风控标记的订单转风控部复核，风控部需在 2 小时内给出结论；复核不通过的订单由客服部电话告知用户。

## 4. 生鲜类退款
生鲜类退款需用户上传商品照片，客服部在 48 小时内完成初审。
```

第三份 `data/docs/special-cases-v2.md`：

```markdown
---
doc_id: special-cases-v2
title: 退款特殊场景处理
dept: 客服部
version: 2026-v2
effective_from: 2026-02-15
status: active
acl: dept:cs,dept:ka,dept:crossborder
---

# 退款特殊场景处理

## 1. 大促期间
618、双 11 大促期间，退款时效延长至 15 天；活动页面另有说明的，以活动页面为准。

## 2. 跨境订单
跨境订单退款由跨境业务部处理，到账时间为 7-15 个工作日，需用户提供清关信息。

## 3. 企业团购
企业团购订单由大客户部（KA）对接，退款条款以合同约定为准，合同未约定的按本政策执行。
```

然后写 `rag/chunking.ts`：

```ts
// rag/chunking.ts —— 清洗与分块（全课程统一使用）
import { createHash } from "node:crypto";

export const CHUNKER_VERSION = "2026.12-v1";          // 改切块参数时同步修改，评估标注要对齐

const SEPARATORS = ["\n\n", "\n", "。", "；", "！", "？", "，", ""];

const NOISE_PATTERNS = [
  /^第\s*\d+\s*页\s*(共\s*\d+\s*页)?$/,
  /^[-—]\s*\d+\s*[-—]$/,
  /^内部资料.*$/,
  /^©.*$/,
  /^Copyright.*$/,
];
const ZERO_WIDTH = /[\u200b\u200c\u200d\ufeff\u00ad]/g;     // 零宽字符 + BOM + 软连字符

/** 去掉不可见字符、页眉页脚、乱空白；不做 NFKC，避免破坏中文标点。 */
export function cleanText(text: string): string {
  let out = text.replace(ZERO_WIDTH, "");
  out = out.normalize("NFC");
  out = out.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const outLines: string[] = [];
  for (const line of out.split("\n")) {
    const s = line.replace(/[ \t]+/g, " ").trim();
    if (s && NOISE_PATTERNS.some((p) => p.test(s))) {
      continue;                              // 命中页眉页脚规则，丢弃
    }
    outLines.push(s);
  }
  out = outLines.join("\n");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** PDF 多页场景：在超过 ratio 的页面首/尾行里出现过的行，判为页眉页脚删掉。 */
export function dropRepeatedLines(pages: string[], ratio = 0.5): string[] {
  if (pages.length < 3) {
    return pages;
  }
  const edgeLines = new Map<string, number>();
  for (const p of pages) {
    const lines = p.split(/\r?\n/).map((ln) => ln.trim()).filter((ln) => ln.length > 0);
    if (lines.length === 0) {
      continue;
    }
    for (const ln of new Set([lines[0], lines[lines.length - 1]])) {          // 每页只看首行和尾行
      edgeLines.set(ln, (edgeLines.get(ln) ?? 0) + 1);
    }
  }
  const bad = new Set<string>();
  for (const [ln, cnt] of edgeLines) {
    if (cnt / pages.length >= ratio) bad.add(ln);
  }
  return pages.map((p) =>
    p.split(/\r?\n/).filter((ln) => ln.trim() && !bad.has(ln.trim())).join("\n"),
  );
}

/** 按 sep 切分并把 sep 留在每段末尾，保证拼回去和原文一致。 */
function splitKeep(text: string, sep: string): string[] {
  if (sep === "") {
    return [...text];
  }
  const parts = text.split(sep);
  const pieces = parts.slice(0, -1).map((p) => p + sep).concat(parts[parts.length - 1]);
  return pieces.filter((p) => p.length > 0);
}

function splitRecursive(text: string, separators: string[], chunkSize: number): string[] {
  if (text.length <= chunkSize) {
    return [text];
  }
  if (separators.length === 0) {
    const out: string[] = [];
    for (let i = 0; i < text.length; i += chunkSize) out.push(text.slice(i, i + chunkSize));
    return out;
  }
  const [sep, ...rest] = separators;
  const result: string[] = [];
  for (const piece of splitKeep(text, sep)) {
    if (piece.length <= chunkSize) {
      result.push(piece);
    } else {
      result.push(...splitRecursive(piece, rest, chunkSize));
    }
  }
  return result;
}

/** 递归切分 + 按 overlap 合并，返回长度不超过 chunk_size 的块。 */
export function chunkText(text: string, chunkSize = 400, overlap = 80): string[] {
  const pieces = splitRecursive(text, SEPARATORS, chunkSize);
  const chunks: string[] = [];
  let buf: string[] = [];
  let bufLen = 0;
  for (const piece of pieces) {
    if (buf.length > 0 && bufLen + piece.length > chunkSize) {
      chunks.push(buf.join(""));
      const tail: string[] = [];                 // 从缓冲区尾部回填 overlap
      let tailLen = 0;
      for (let i = buf.length - 1; i >= 0; i--) {
        if (tailLen + buf[i].length > overlap) {
          break;
        }
        tail.unshift(buf[i]);
        tailLen += buf[i].length;
      }
      buf = tail;
      bufLen = tailLen;
    }
    buf.push(piece);
    bufLen += piece.length;
  }
  if (buf.length > 0) {
    chunks.push(buf.join(""));
  }
  return chunks.map((c) => c.trim()).filter((c) => c.length > 0);
}

/** 按二级标题切小节，返回 [标题路径, 正文]。没有二级标题时整篇算一节。 */
export function splitMarkdownSections(md: string): Array<[string, string]> {
  const sections: Array<[string, string]> = [];
  let heading = "";
  let buf: string[] = [];
  for (const line of md.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      if (buf.length > 0) {
        sections.push([heading, buf.join("\n").trim()]);
      }
      heading = line.slice(3).trim();
      buf = [];
    } else {
      buf.push(line);
    }
  }
  if (buf.length > 0) {
    sections.push([heading, buf.join("\n").trim()]);
  }
  return sections.filter(([, b]) => b.length > 0);
}

export interface Chunk {
  chunk_id: string;
  doc_id: string;
  chunk_idx: number;
  heading: string;
  text: string;
  chunk_hash: string;
  chunker_version: string;
}

/** 标题感知 + 递归切分。每个块前面带上小节标题，避免脱离上下文。 */
export function buildChunks(docId: string, body: string, chunkSize = 400, overlap = 80): Chunk[] {
  const raw: Array<{ text: string; heading: string }> = [];
  for (const [heading, section] of splitMarkdownSections(body)) {
    for (const piece of chunkText(section, chunkSize, overlap)) {
      const text = heading ? `${heading}\n${piece}` : piece;
      raw.push({ text, heading });
    }
  }
  const out: Chunk[] = [];
  raw.forEach((c, i) => {
    out.push({
      chunk_id: `${docId}#${i}`,
      doc_id: docId,
      chunk_idx: i,
      heading: c.heading,
      text: c.text,
      chunk_hash: createHash("sha1").update(c.text, "utf8").digest("hex").slice(0, 16),
      chunker_version: CHUNKER_VERSION,
    });
  });
  return out;
}
```

再写一个把文档读进来、清洗、切块、落盘的脚本 `ingest-local.ts`：

```ts
// ingest-local.ts —— 读 data/docs/*.md → 清洗 → 切块 → data/chunks.jsonl
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { buildChunks, cleanText } from "./rag/chunking";

const DOCS_DIR = "data/docs";
const OUT = "data/chunks.jsonl";

function parseFrontMatter(raw: string): [Record<string, string>, string] {
  if (!raw.startsWith("---")) {
    return [{}, raw];
  }
  const end = raw.indexOf("\n---", 3);
  if (end === -1) {
    return [{}, raw];
  }
  const meta: Record<string, string> = {};
  for (const line of raw.slice(3, end).trim().split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx !== -1) {
      meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return [meta, raw.slice(end + 4).replace(/^\n+/, "")];
}

function main(): void {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const rows: Array<Record<string, unknown>> = [];
  const files = fs.readdirSync(DOCS_DIR).filter((f) => f.endsWith(".md")).sort();
  for (const name of files) {
    const source = path.posix.join(DOCS_DIR, name);                // 统一用 / 作为分隔符，写进元数据更干净
    const [meta, body] = parseFrontMatter(fs.readFileSync(path.join(DOCS_DIR, name), "utf8"));
    const cleaned = cleanText(body);
    const docHash = createHash("sha1").update(cleaned, "utf8").digest("hex");
    const chunks = buildChunks(meta["doc_id"], cleaned);
    for (const c of chunks) {
      rows.push({
        ...c,
        title: meta["title"] ?? "",
        dept: meta["dept"] ?? "",
        version: meta["version"] ?? "",
        effective_from: meta["effective_from"] ?? "",
        status: meta["status"] ?? "active",
        acl: (meta["acl"] ?? "public").split(",").map((x) => x.trim()).filter((x) => x.length > 0),
        source,
        doc_hash: docHash,
        // UTC 时间，精确到秒，形如 2026-12-29T02:11:07+00:00
        updated_at: new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"),
      });
    }
    console.log(`${meta["doc_id"].padEnd(20)} chunks=${String(chunks.length).padEnd(3)} chars=${String(cleaned.length).padEnd(5)} doc_hash=${docHash.slice(0, 10)}`);
  }

  fs.writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  console.log(`\n共 ${rows.length} 个 chunk，已写入 ${OUT}`);
}

main();
```

运行：

```bash
npx tsx ingest-local.ts
```

输出类似：

```text
refund-rules-v3      chunks=4   chars=284   doc_hash=3f9a1c2b7e
refund-sop-v2        chunks=4   chars=286   doc_hash=a81d0f4c22
special-cases-v2     chunks=3   chars=233   doc_hash=6c0e9b51da

共 11 个 chunk，已写入 data/chunks.jsonl
```

看一眼 `data/chunks.jsonl` 里的第一条：

```json
{"chunk_id": "refund-rules-v3#0", "doc_id": "refund-rules-v3", "chunk_idx": 0, "heading": "1. 无理由退款", "text": "1. 无理由退款\n普通商品签收后 7 天内可申请无理由退款。生鲜、定制商品不支持无理由退款。", "chunk_hash": "b2c1...", "chunker_version": "2026.12-v1", "title": "退款政策（2026 版）", "dept": "财务部", "version": "2026-v3", "effective_from": "2026-01-01", "status": "active", "acl": ["public"], "source": "data/docs/refund-rules-v3.md", "doc_hash": "3f9a...", "updated_at": "2026-12-29T02:11:07+00:00"}
```

注意每个块开头都带了小节标题（“1. 无理由退款”）。这不是装饰：用户问“无理由退款要几天”，查询向量和标题的语义能对上，分数会明显高一些；模型读到“1. 无理由退款”也知道这一段在讲什么。

## 常见坑与调优

**坑 1：切块前没保留标题。** 只切正文，就会出现“签收后 7 天内”这种没有主语的块。标题是最便宜、最有效的上下文，一定要带上。

**坑 2：overlap 设得太大。** 有人图安心把 overlap 设成 50%，结果成本翻倍、重复内容增多，检索回来 5 条里有 3 条是同一段的复制品。10%~20% 足够。

**坑 3：表格被硬切。** 一张 6 行的退款方式表，被切成两半后，“微信/支付宝 1-3 个工作日”那一半丢了表头，模型不知道它在说什么。表格要么整块保留，要么按行转成句子。

**坑 4：文档更新时只 insert 不 delete。** 旧版和新版同时存在，且都带着 `status=active`，检索时新旧混着来，模型就敢把 2024 年的“15 天无理由”和 2026 年的“7 天”拼在一起回答。用 `doc_id` 做删除，或者用版本号过滤，二选一但必须选一个。

**坑 5：用文件名当 doc_id。** 文件名会改、会重复、会带“最终版(2)”。doc_id 应该是文档的业务主键，来自登记表或 front matter。

**调优建议**：

- 上线前做一次“块可读性抽检”，随机 20 条，人读一遍，比什么指标都直观。
- 切块参数改动后，把 `CHUNKER_VERSION` 加一，同时重新跑评估集，不然你无法判断效果变化是来自切块还是来自别的改动。
- 用 `chunk_hash` 统计重复块比例，超过 5% 就该查文档源是不是重复上传了。
- 别追求“完美解析”。解析到 90% 干净就可以进入下一步，把精力留给检索和评估；剩下 10% 的脏数据，靠 2.11 节的错误归因去定位。

## 本节小结

- 解析、清洗、切块直接决定检索上限，脏数据进了库，后面换模型、换向量库都救不回来。
- 解析要按格式选工具，重点是去掉 HTML 标签、识别页眉页脚、把表格转成可按行检索的形式；中文正文清洗不要用 NFKC。
- 推荐“标题感知 + 递归字符切分”，中文 `chunk_size` 取 300~500 字、`overlap` 取 10%~20%，表格、编号规则、问答对单独处理。
- 元数据要覆盖 `chunk_id/doc_id/doc_hash/version/status/effective_from/acl/dept/source` 等字段，它们是过滤、追溯、权限和更新的基础。
- 更新策略推荐按 `doc_id` 整篇删除重建，并用 `doc_hash` 跳过未变更文档；旧版本用 `status=archived` 保留，检索时用过滤条件排除，不要靠 prompt 提醒模型。
- 本节产出的 `data/chunks.jsonl` 就是后面写入 Milvus 的标准输入，字段名会一直沿用。
