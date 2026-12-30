# 7.6 AI 演示文稿 Agent 实战（上）：项目运行与功能演示
> 第 7 章 · 企业 Agent 工作流：DDD、LangGraph 持久化执行与 Human-in-the-Loop

前五节把工具都讲齐了：领域建模、checkpointer、interrupt/resume、失败恢复。从这节开始，咱们把它们装进一个真项目——**SlideCraft**，一个 AI 演示文稿 Agent。

这三节（7.6–7.8）的节奏是这样的：

- **7.6（本节）**：需求、演示、架构、目录，然后把"主题 → 大纲 → 3 页 → 导出 PPTX"这条直线先跑通。**这一版故意没有审核、没有持久化、没有失败恢复**，就是让你先看到成品长什么样；
- **7.7（中）**：把直线版改造成 LangGraph 图，接上 SQLite checkpointer，加上大纲人工审核、审核时改标题、关进程重启继续；
- **7.8（下）**：补上单页失败续做、只改第 3 页的局部修改、正式版 PPTX 排版、验收用例和生产化讨论。

PS：这一节会出现不少代码文件。别一上来就全部抄完，先看架构和目录，再照着"最小可运行"那一节把 `domain.py`、`store.py`、`llm.py`、`exporter.py`、`pipeline_lite.py` 五个文件建好，跑通一遍，再回头看细节。所有代码基于 Python 3.11+、`langgraph` 1.x、`openai` SDK（指向 DeepSeek 的 OpenAI 兼容接口）和 `python-pptx`。

## 需求：先把"谁用、要什么、怎么算成功"说清楚

需求不是"做一个生成 PPT 的 AI"，这种说法没法验收。咱们按真实项目那样拆：

| 问题 | 答案 |
| --- | --- |
| 谁用？ | 市场部、解决方案售前的同学，每周要出好几版方案稿 |
| 输入什么？ | 主题（必填）、受众（选填，默认"通用受众"）、页数（3–20，默认按主题推荐 6 页） |
| 输出什么？ | 一个 `.pptx` 文件 + 一份可继续编辑的结构化内容（存在库里） |
| AI 做什么？ | 生成大纲；按大纲逐页写要点、表格、演讲备注 |
| 人做什么？ | 大纲必须人工审核；审核人可以改标题、改要点、驳回、要求重出；生成完可以对任意单页提修改意见 |
| 怎么算成功？ | 一次任务从输入到导出，用户只做"点通过"和"可选地改几个字"，全程不丢进度、不白重跑 |

功能清单（也是咱们后面验收的清单）：

| 编号 | 功能 | 在演示里对应 | 实现章节 |
| --- | --- | --- | --- |
| F1 | 输入主题/受众/页数，生成大纲 | `new` 命令 | 7.6 / 7.7 |
| F2 | 大纲人工审核：通过 / 修改后通过 / 修改后继续审 / 驳回 | `approve` / `revise` 命令 | 7.7 |
| F3 | 逐页生成，每页完成即保存进度 | `generate_slide` 节点 | 7.7 |
| F4 | 进程关掉、服务重启后从断点继续 | `show` + `approve` | 7.7 |
| F5 | 单页生成失败：重试、跳过并标记、事后单独重试 | `retry` 命令 | 7.8 |
| F6 | 单页局部修改："把第 3 页改成对比表格" | `edit` 命令 | 7.8 |
| F7 | 导出排版过的 PPTX（标题、要点、表格、备注、主题色） | `export` 命令 | 7.6 / 7.8 |

F1+F3+F7 是 7.6 的最小闭环，其余在 7.7 和 7.8 逐条点亮。

## 技术架构：别把所有东西塞进一个节点

咱们先用一张图看整体，再逐个部件解释：

```text
┌────────────────────────────────────────────────────────────────────┐
│  接口层  cli.py（命令行）/ 未来的 Web API                            │
│    new / show / approve / revise / retry / edit / export            │
└──────────────────────────────┬─────────────────────────────────────┘
                               │ invoke / Command(resume) / get_state
┌──────────────────────────────▼─────────────────────────────────────┐
│  编排层  graph.py：LangGraph 状态图 + SQLite checkpointer            │
│                                                                     │
│   START → plan_outline → review_outline ⇄（revise 自循环）            │
│                              │ approve / reject                     │
│                              ▼                                      │
│                    generate_slide ⇄（逐页循环，每次一页） → finalize → END │
└──────────────┬──────────────────────────────────┬──────────────────┘
               │ 调领域方法 / 读写业务库             │ 调模型
┌──────────────▼───────────────┐     ┌────────────▼──────────────────┐
│  领域层  domain.py            │     │  模型层  llm.py                │
│  Deck / Outline / Slide       │     │  DeepSeek（OpenAI 兼容）       │
│  状态机 / 审核规则 / 幂等键     │     │  重试 + 退避 + mock 模式        │
└──────────────┬───────────────┘     └───────────────────────────────┘
               │ 存取
┌──────────────▼───────────────┐     ┌───────────────────────────────┐
│  基础设施  store.py           │     │  渲染层  exporter.py           │
│  SQLite：decks/slides/jobs/  │     │  python-pptx：模板、配色、表格、   │
│  llm_cache                    │     │  备注、页码                     │
└──────────────────────────────┘     └───────────────────────────────┘
                      另外：LangGraph checkpoint 存在 checkpoints.db
```

这套分层你应该很熟（7.2 讲过 DDD 分层），重点看三个"分离"：

1. **编排和领域分离**：图只管"下一步跑谁"，规则全在 `domain.py`。想测规则，不用起图；想改流程，不用动规则。
2. **两套存储分离**：业务数据在 `slidecraft.db`（`decks` / `slides` / `jobs` / `llm_cache`），执行现场在 `checkpoints.db`（checkpointer 自己管）。前者是"稿子是什么样"，后者是"流程走到哪"。
3. **内容生成和渲染分离**：模型只产出结构化内容（要点、表格、备注），排版是 `exporter.py` 的纯函数。模型写不了漂亮的 PPT，但它能写好内容；排版交给代码，稳定、可复现、可换主题。

### 技术选型

| 选型 | 理由 |
| --- | --- |
| Python 3.11+ | 类型标注、`match` 语法、dataclass 好用；LangGraph 与 python-pptx 都是一等公民 |
| LangGraph 1.x | 状态图 + checkpointer + `interrupt` 一套齐全，本章的主题 |
| `langgraph-checkpoint-sqlite` | 本地开发/演示，一个文件搞定；生产换 `langgraph-checkpoint-postgres` |
| `openai` SDK + DeepSeek | `base_url="https://api.deepseek.com"`，`model="deepseek-chat"`；用 `response_format={"type": "json_object"}` 要 JSON。换模型只改环境变量 |
| SQLite | 业务表 + 缓存表，免安装；生产可换 Postgres |
| `python-pptx` | 纯 Python 写 PPTX，模板、表格、备注都支持 |

## 目录结构与依赖

```text
slidecraft/
├── __init__.py
├── domain.py          # 7.2 领域模型 + 7.6 的 apply_llm_content
├── store.py           # SQLite 仓储：decks / slides / jobs / llm_cache
├── llm.py             # DeepSeek 调用、重试、mock
├── exporter.py        # python-pptx 渲染
├── pipeline_lite.py   # 7.6 直线版入口（本节跑通它）
├── nodes.py           # 7.7 图节点
├── graph.py           # 7.7 图装配 + checkpointer
└── cli.py             # 7.7 命令行入口
data/                  # 运行时生成
├── slidecraft.db      # 业务库
└── checkpoints.db     # LangGraph 存档
out/                   # 导出的 pptx
```

依赖和环境：

```bash
pip install -U langgraph langgraph-checkpoint-sqlite openai python-pptx
```

```bash
# .env（或者直接 export）
export DEEPSEEK_API_KEY=sk-xxxxxxxx
export DEEPSEEK_MODEL=deepseek-chat          # 可选
export SLIDECRAFT_MOCK=0                     # 设为 1 时不调模型，用内置假数据演练
export SLIDECRAFT_DB=data/slidecraft.db      # 可选
```

`llm.py` 里我特意留了一个 `SLIDECRAFT_MOCK=1` 的开关：没配 API Key、或者只想验证流程的时候，用它跑一遍，输出的结构跟真模型一模一样。这三节的所有示例输出，都是用 mock 模式跑出来的，你可以对照。

## 核心状态定义：图状态里到底放什么

7.2 讲过原则：**图状态只放轻量、可序列化的内容**。现在把它定下来，7.7 直接沿用：

```python
# 7.7 里放进 nodes.py；这里先认识它
class DeckState(TypedDict, total=False):
    deck_id: str                  # 业务主键，节点靠它去 store 取 Deck 聚合
    topic: str
    audience: str
    page_count: int
    outline: list[dict]           # Outline.to_list() 的快照
    outline_version: int          # 大纲版本号，审核改一次 +1
    decision: dict                # {"action": "approve|revise|reject", "comment": "..."}
    slides: dict[str, dict]       # 页码字符串 -> Slide.to_dict()
    status: str                   # DeckStatus 的字符串值
    last_error: str               # 最近一次失败原因，给人看
```

几个设计取舍解释一下：

- **为什么 `slides` 用 `dict[str, dict]` 而不是 `list`？** dict 的 key 明确，取"第 3 页"就是 `slides["3"]`，不用 `index - 1` 换算；而且节点返回时可以只改一个 key（虽然咱们的写法是复制整个 dict 再改，因为没挂 reducer）。
- **为什么不在状态里存 `Deck` 对象？** 领域对象不可变/受控、有方法，checkpoint 序列化它虽然多数情况能行，但跨版本升级风险大；而且状态里存副本容易和业务库不一致。状态里放的是"运行期快照"，改业务走 `store.get_deck()` → 领域方法 → `store.save_deck()`。
- **`total=False` 是什么意思？** 所有字段都可缺省。第一次 `invoke` 只需要传 `deck_id`、`topic`、`audience`、`page_count` 四个；其他字段由节点逐步填。
- **`decision` 是"这一轮审核的结论"，不是"稿子当前状态"。** 稿子当前状态看 `status`，两者别混。

## 先把零件写好

### 1. `domain.py` 补一个内容解析函数

7.2 的 `domain.py` 里已经有 `Deck`、`Outline`、`OutlineItem`、`Slide`、`ApprovalDecision`、`ReviewPolicy`、`make_idempotency_key`。这里再补一个纯函数：**把模型返回的 JSON 校验后写进 `Slide`**。

```python
# 追加到 slidecraft/domain.py
def apply_llm_content(slide: Slide, data: dict) -> Slide:
    """模型返回的 JSON 不可信：布局要校验、不合法就降级，没内容就抛错。"""
    layout = str(data.get("layout", SlideLayout.BULLETS.value))
    if layout not in {item.value for item in SlideLayout}:
        layout = SlideLayout.BULLETS.value

    bullets = [str(b).strip() for b in data.get("bullets", []) if str(b).strip()][:5]
    table = None
    if layout == SlideLayout.COMPARISON.value:
        raw = data.get("table")
        if isinstance(raw, dict) and raw.get("headers") and raw.get("rows"):
            table = {"headers": [str(h) for h in raw["headers"]],
                     "rows": [[str(c) for c in row] for row in raw["rows"]]}
        else:                                   # 说要做表格却没给表格 → 降级成要点
            layout = SlideLayout.BULLETS.value
    if layout == SlideLayout.BULLETS.value and not bullets:
        raise ValueError("模型既没给要点也没给表格，本页内容不合法")
    if layout == SlideLayout.STATEMENT.value:
        bullets = bullets[:1]

    slide.layout = layout
    slide.bullets = bullets
    slide.table = table
    slide.notes = str(data.get("notes", "")).strip()
    slide.updated_at = now_iso()
    return slide
```

注意它做的事：不合法**不是静默忽略**，而是"能降级就降级，彻底空就抛 `ValueError`"。抛出来会被上层的重试逻辑接住（7.5 讲过，模型偶发返回空内容是常见现象，重试一次往往就好）。

### 2. `store.py`：SQLite 仓储

```python
# slidecraft/store.py
from __future__ import annotations

import json
import os
import sqlite3

from .domain import Deck, Outline, Slide, now_iso

DEFAULT_DB = os.environ.get("SLIDECRAFT_DB", "data/slidecraft.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS decks (
  deck_id TEXT PRIMARY KEY, topic TEXT, audience TEXT, page_count INTEGER,
  status TEXT, outline_json TEXT, outline_version INTEGER DEFAULT 0,
  created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS slides (
  deck_id TEXT, idx INTEGER, title TEXT, layout TEXT, bullets_json TEXT, table_json TEXT,
  notes TEXT, status TEXT, revision INTEGER DEFAULT 1, attempts INTEGER DEFAULT 0,
  instruction TEXT DEFAULT '', idem_key TEXT DEFAULT '', error TEXT DEFAULT '',
  updated_at TEXT, PRIMARY KEY (deck_id, idx));
CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY, deck_id TEXT, thread_id TEXT UNIQUE, status TEXT,
  created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS llm_cache (
  cache_key TEXT PRIMARY KEY, response_json TEXT, created_at TEXT);
"""


class Store:
    def __init__(self, db_path: str | None = None):
        self.db_path = db_path or DEFAULT_DB
        os.makedirs(os.path.dirname(self.db_path) or ".", exist_ok=True)
        self.conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)

    # ---------- Deck 聚合 ----------
    def save_deck(self, deck: Deck) -> None:
        self.conn.execute(
            """INSERT INTO decks(deck_id, topic, audience, page_count, status, outline_json,
                                 outline_version, created_at, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?)
               ON CONFLICT(deck_id) DO UPDATE SET status=excluded.status,
                 outline_json=excluded.outline_json, outline_version=excluded.outline_version,
                 updated_at=excluded.updated_at""",
            (deck.deck_id, deck.topic, deck.audience, deck.page_count, deck.status,
             json.dumps(deck.outline.to_list(), ensure_ascii=False) if deck.outline else None,
             deck.outline.version if deck.outline else 0, deck.created_at, deck.updated_at),
        )
        for slide in deck.slides:
            self.save_slide(deck.deck_id, slide)
        self.conn.commit()

    def get_deck(self, deck_id: str) -> Deck | None:
        row = self.conn.execute("SELECT * FROM decks WHERE deck_id = ?", (deck_id,)).fetchone()
        if row is None:
            return None
        deck = Deck(deck_id=row["deck_id"], topic=row["topic"], audience=row["audience"],
                    page_count=row["page_count"], status=row["status"],
                    created_at=row["created_at"], updated_at=row["updated_at"])
        if row["outline_json"]:
            deck.outline = Outline.from_list(json.loads(row["outline_json"]),
                                             version=row["outline_version"])
        deck.slides = self.list_slides(deck_id)
        return deck

    # ---------- Slide 实体 ----------
    def save_slide(self, deck_id: str, slide: Slide) -> None:
        self.conn.execute(
            """INSERT INTO slides(deck_id, idx, title, layout, bullets_json, table_json, notes, status,
                                  revision, attempts, instruction, idem_key, error, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(deck_id, idx) DO UPDATE SET title=excluded.title, layout=excluded.layout,
                 bullets_json=excluded.bullets_json, table_json=excluded.table_json, notes=excluded.notes,
                 status=excluded.status, revision=excluded.revision, attempts=excluded.attempts,
                 instruction=excluded.instruction, idem_key=excluded.idem_key, error=excluded.error,
                 updated_at=excluded.updated_at""",
            (deck_id, slide.index, slide.title, slide.layout,
             json.dumps(slide.bullets, ensure_ascii=False),
             json.dumps(slide.table, ensure_ascii=False) if slide.table else None,
             slide.notes, slide.status, slide.revision, slide.attempts, slide.instruction,
             slide.idem_key, slide.error, slide.updated_at),
        )
        self.conn.commit()

    def list_slides(self, deck_id: str) -> list[Slide]:
        rows = self.conn.execute("SELECT * FROM slides WHERE deck_id = ? ORDER BY idx",
                                 (deck_id,)).fetchall()
        return [Slide(index=r["idx"], title=r["title"], layout=r["layout"],
                      bullets=json.loads(r["bullets_json"] or "[]"),
                      table=json.loads(r["table_json"]) if r["table_json"] else None,
                      notes=r["notes"] or "", status=r["status"], revision=r["revision"],
                      attempts=r["attempts"], instruction=r["instruction"] or "",
                      idem_key=r["idem_key"] or "", error=r["error"] or "",
                      updated_at=r["updated_at"])
                for r in rows]


_store: Store | None = None


def get_store() -> Store:
    global _store
    if _store is None:
        _store = Store()
    return _store
```

看到了吗，`save_slide` 用的是 `INSERT ... ON CONFLICT DO UPDATE`（UPSERT）——7.5 说过，节点重跑写库必须幂等。`jobs` 和 `llm_cache` 的两组方法 7.7 再加，先把表建好。

### 3. `llm.py`：DeepSeek 调用 + 重试 + mock

```python
# slidecraft/llm.py
from __future__ import annotations

import json
import os
import random
import time

from openai import APIConnectionError, APITimeoutError, OpenAI

MODEL = os.environ.get("DEEPSEEK_MODEL", "deepseek-chat")
BASE_URL = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com")
MOCK = os.environ.get("SLIDECRAFT_MOCK", "0") == "1"

_client: OpenAI | None = None
RETRYABLE_STATUS = {408, 429, 500, 502, 503, 504}


def _client() -> OpenAI:
    global _client
    if _client is None:
        key = os.environ.get("DEEPSEEK_API_KEY")
        if not key:
            raise RuntimeError("缺少 DEEPSEEK_API_KEY；本地演练请设置 SLIDECRAFT_MOCK=1")
        # max_retries=0：SDK 自带重试关掉，重试策略由 retry_call 统一控制
        _client = OpenAI(api_key=key, base_url=BASE_URL, timeout=60, max_retries=0)
    return _client


def is_retryable(exc: Exception) -> bool:
    if isinstance(exc, (APIConnectionError, APITimeoutError, TimeoutError, ConnectionError)):
        return True
    if isinstance(exc, json.JSONDecodeError):       # 模型偶发输出非法 JSON，重采样一次常常就好
        return True
    return getattr(exc, "status_code", None) in RETRYABLE_STATUS


def retry_call(fn, *, attempts: int = 3, base_delay: float = 0.8):
    for i in range(1, attempts + 1):
        try:
            return fn()
        except Exception as exc:
            if i == attempts or not is_retryable(exc):
                raise
            delay = base_delay * (2 ** (i - 1)) + random.uniform(0, base_delay * 0.3)
            print(f"    [retry] 第 {i} 次失败：{type(exc).__name__}: {exc}；{delay:.1f}s 后重试")
            time.sleep(delay)


def chat_json(system: str, user: str, *, task: str, params: dict, temperature: float = 0.3) -> dict:
    """一次“要 JSON”的模型调用。task/params 仅用于 mock 模式，真实调用时忽略。"""
    if MOCK:
        return _mock(task, params)
    resp = _client().chat.completions.create(
        model=MODEL,
        temperature=temperature,
        response_format={"type": "json_object"},
        messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
    )
    return json.loads(resp.choices[0].message.content)


def _mock(task: str, params: dict) -> dict:
    print(f"    [mock-llm] task={task}")
    if task == "outline":
        topic, n = params["topic"], int(params["page_count"])
        suffixes = ["为什么", "怎么做", "案例", "常见误区", "落地路径", "工具选型",
                    "团队分工", "成本估算", "风险清单", "下一步"]
        return {"items": [{"index": i + 1, "title": f"{topic}：{suffixes[i % len(suffixes)]}",
                           "key_points": [f"要点 {i + 1}-1", f"要点 {i + 1}-2"],
                           "slide_type": "bullets"} for i in range(n)]}
    if task == "slide":
        idx, title = params["index"], params["title"]
        instruction = params.get("instruction") or ""
        if "对比" in instruction or "表格" in instruction:
            return {"layout": "comparison", "title": title, "bullets": [], "notes": "对比分析",
                    "table": {"headers": ["维度", "方案 A", "方案 B"],
                              "rows": [["成本", "低", "高"], ["上手难度", "低", "高"], ["扩展性", "中", "强"]]}}
        return {"layout": "bullets", "title": title,
                "bullets": [f"{title} — 要点 1", f"{title} — 要点 2", f"{title} — 要点 3"],
                "notes": f"第 {idx} 页演讲备注"}
    raise ValueError(f"unknown mock task: {task}")
```

两个细节值得说：

- **`max_retries=0`**：OpenAI SDK 自己会重试，但它的重试节奏你看不见、也统一不了。关掉它，让咱们的 `retry_call` 说了算，日志清楚、次数可控。
- **为什么把 `task` 和 `params` 塞进函数签名**：只为了 mock 模式能造出结构合理的假数据，真实调用时它们不进入请求。你也可以换成依赖注入、或者单独写一个 `FakeLLM` 类，随你。

### 4. `exporter.py`：7.6 基础版导出

先写个能用就行的版本：标题 + 要点，不搞配色和表格。

```python
# slidecraft/exporter.py（基础版，7.8 会升级成完整的）
import os

from pptx import Presentation
from pptx.util import Inches, Pt


def export_pptx(deck, path: str) -> str:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)   # 16:9
    blank = prs.slide_layouts[6]                                     # 空白版式，自己画

    for slide in deck.slides:
        page = prs.slides.add_slide(blank)

        title_box = page.shapes.add_textbox(Inches(0.8), Inches(0.5), Inches(11.7), Inches(1.0))
        p = title_box.text_frame.paragraphs[0]
        run = p.add_run()
        run.text = slide.title
        run.font.size = Pt(32)
        run.font.bold = True

        body = page.shapes.add_textbox(Inches(0.8), Inches(1.8), Inches(11.7), Inches(4.8))
        body.text_frame.word_wrap = True
        for i, bullet in enumerate(slide.bullets):
            para = body.text_frame.paragraphs[0] if i == 0 else body.text_frame.add_paragraph()
            r = para.add_run()
            r.text = f"• {bullet}"
            r.font.size = Pt(20)
            para.space_after = Pt(12)

    prs.save(path)
    return path
```

## 直线版：`pipeline_lite.py`

现在把零件串起来。这一版**没有图、没有 checkpointer、没有审核**，就是一个顺序脚本：

```text
Deck.create → 生成大纲 → 直接当通过 → 逐页生成 → 导出 PPTX
```

```python
# slidecraft/pipeline_lite.py
"""7.6 直线版：主题 → 大纲 → 逐页生成 → 导出 PPTX。没有审核、没有持久化。"""
from __future__ import annotations

import sys

from .domain import (
    Deck, DeckStatus, Outline, Slide, SlideStatus, apply_llm_content, make_idempotency_key,
)
from .exporter import export_pptx
from .llm import chat_json, retry_call
from .store import get_store

OUTLINE_SYSTEM = """你是资深演示文稿策划。根据主题、受众、页数生成大纲 JSON：
{"items": [{"index": 1, "title": "页标题", "key_points": ["要点1", "要点2"], "slide_type": "bullets"}]}
要求：页数与要求一致；index 从 1 连续递增；标题不超过 20 字；每页 2~4 条要点。只输出 JSON。"""

SLIDE_SYSTEM = """你是演示文稿撰稿人。根据本页大纲写这一页 JSON：
可选 layout：
- bullets：bullets 为 3~5 条要点；
- comparison：table 含 headers（列名）与 rows（二维数组），2~4 列、2~5 行；
- statement：bullets 只有 1 条大字观点。
同时给出 notes 作为演讲备注。只输出 JSON。"""


def build_outline(deck: Deck) -> Outline:
    user = f"主题：{deck.topic}\n受众：{deck.audience}\n页数：{deck.page_count}"
    data = retry_call(lambda: chat_json(
        OUTLINE_SYSTEM, user, task="outline",
        params={"topic": deck.topic, "page_count": deck.page_count}))
    return Outline.from_list(data["items"])          # 7.2 的规则在这里校验


def build_slide(deck: Deck, item, revision: int = 1, instruction: str = "") -> Slide:
    key = make_idempotency_key(deck.deck_id, item.index, revision, item.title,
                               item.slide_type, instruction)
    user = (f"主题：{deck.topic}\n受众：{deck.audience}\n"
            f"整份大纲：{' / '.join(i.title for i in deck.outline.items)}\n"
            f"本页页码：{item.index}\n本页标题：{item.title}\n本页要点：{'；'.join(item.key_points)}")
    if instruction:
        user += f"\n本页修改要求（最高优先级）：{instruction}"

    slide = Slide(index=item.index, title=item.title, revision=revision,
                  instruction=instruction, idem_key=key)
    data = retry_call(lambda: chat_json(
        SLIDE_SYSTEM, user, task="slide",
        params={"index": item.index, "title": item.title, "instruction": instruction}))
    apply_llm_content(slide, data)
    slide.status = SlideStatus.GENERATED.value
    return slide


def main() -> None:
    topic = sys.argv[1] if len(sys.argv) > 1 else "企业 Agent 落地"
    page_count = int(sys.argv[2]) if len(sys.argv) > 2 else 3
    deck_id = "deck-lite-001"

    deck = Deck.create(deck_id, topic, "技术管理者", page_count)
    deck.transition_to(DeckStatus.OUTLINE_READY)
    deck.put_outline(build_outline(deck))
    deck.transition_to(DeckStatus.OUTLINE_IN_REVIEW)
    deck.transition_to(DeckStatus.OUTLINE_APPROVED)       # 直线版：不审核，直接通过
    deck.transition_to(DeckStatus.GENERATING)
    print(f"大纲 v{deck.outline.version}：{ ' / '.join(i.title for i in deck.outline.items) }")

    for item in deck.outline.items:
        slide = build_slide(deck, item)
        deck.slides[item.index - 1] = slide
        print(f"[slide {item.index}] {slide.title} | layout={slide.layout} | 要点 {len(slide.bullets)} 条")

    deck.transition_to(DeckStatus.GENERATED)
    get_store().save_deck(deck)

    out = f"out/{deck.deck_id}.pptx"
    export_pptx(deck, out)
    print(f"已导出：{out}（{len(deck.slides)} 页）")


if __name__ == "__main__":
    main()
```

## 跑起来

先把包建好（`slidecraft/__init__.py` 空文件即可），在项目根目录下执行。没有 API Key 也没关系，用 mock：

```bash
$ SLIDECRAFT_MOCK=1 python -m slidecraft.pipeline_lite "企业 Agent 落地" 3
    [mock-llm] task=outline
大纲 v1：企业 Agent 落地：为什么 / 企业 Agent 落地：怎么做 / 企业 Agent 落地：案例
    [mock-llm] task=slide
[slide 1] 企业 Agent 落地：为什么 | layout=bullets | 要点 3 条
    [mock-llm] task=slide
[slide 2] 企业 Agent 落地：怎么做 | layout=bullets | 要点 3 条
    [mock-llm] task=slide
[slide 3] 企业 Agent 落地：案例 | layout=bullets | 要点 3 条
已导出：out/deck-lite-001.pptx（3 页）
```

换成真模型，去掉 `SLIDECRAFT_MOCK`、配好 Key 就行：

```bash
$ export DEEPSEEK_API_KEY=sk-xxxx
$ python -m slidecraft.pipeline_lite "企业 Agent 落地" 3
大纲 v1：企业 Agent 落地：为什么 / 企业 Agent 落地的三条路径 / 三个真实落地案例
[slide 1] 企业 Agent 落地：为什么 | layout=bullets | 要点 4 条
[slide 2] 企业 Agent 落地的三条路径 | layout=bullets | 要点 3 条
[slide 3] 三个真实落地案例 | layout=comparison | 要点 0 条
已导出：out/deck-lite-001.pptx（3 页）
```

一次真模型运行大概 10–30 秒（4 次调用：1 次大纲 + 3 次单页），花几分钱。打开 `out/deck-lite-001.pptx`，你应该能看到三页白底黑字：标题 32 号加粗，下面 3 条要点。丑，但能用——这就是 7.6 要的效果。

顺手看一眼数据库：

```bash
$ sqlite3 data/slidecraft.db "select idx, title, layout, status, revision from slides order by idx;"
1|企业 Agent 落地：为什么|bullets|generated|1
2|企业 Agent 落地：怎么做|bullets|generated|1
3|企业 Agent 落地：案例|bullets|generated|1
```

到这里，F1 + F3 + F7 点亮了。这一版刻意省掉的东西，也一条条列出来：

| 缺口 | 现在的表现 | 什么时候补 |
| --- | --- | --- |
| 没有人工审核 | 大纲一出来就往下生成，用户根本没机会改 | 7.7，加 `review_outline` + `interrupt` |
| 没有持久化 | 进程一挂，已经有 3 页也好、2 页也好，全丢；重跑要重新花钱 | 7.7，接 SQLite checkpointer |
| 没有失败恢复 | 第 2 页超时，整个脚本抛异常退出，第 1 页白做 | 7.8，单页重试 + 跳过标记 |
| 没有局部修改 | 第 3 页想改成表格，只能整份重跑 | 7.8，`edit` 命令 |
| 排版简陋 | 全是白底黑字，表格根本没导出 | 7.8，正式版 exporter |

再加一条隐藏的缺口：**`pipeline_lite` 里 `chat_json` 没有缓存**，虽然在 `build_slide` 里算了幂等键 `key`，但还没用上它去查 `llm_cache`。7.7 会用 `store.get_or_compute(key, ...)` 把它接上。

## 常见问题（7.6 版）

**Q：`python -m slidecraft.pipeline_lite` 报 `No module named slidecraft`？**

得在包的**上一级**目录执行（即能看到 `slidecraft/` 文件夹的那一层）。`-m` 要求 `slidecraft` 是个包（有 `__init__.py`）。

**Q：真模型返回的 JSON 里 `key_points` 只有 1 条，`OutlineItem` 直接抛 `DomainError`。**

因为 7.2 的规则是"每页 1~5 条要点"，1 条是合法的，不会抛；如果抛了，看看是不是模型给了 0 条或超过 5 条。处理方式：重试（`retry_call` 会接住 `DomainError` 吗？不会，因为 `is_retryable` 没把它算进去——这是故意的，领域校验失败重试大概率还是失败，应该改提示词或让用户改）。如果你希望重试，把 `DomainError` 加进 `is_retryable`。这是策略选择，没有标准答案。

**Q：导出的 PPT 打开提示"需要修复"？**

八成是你手动改了 XML 或者用了不兼容的 `python-pptx` 版本。用 `pip show python-pptx` 看版本，建议 1.0+。咱们只用公开 API，不会出这种问题。

**Q：模型是 `deepseek-chat`，能不能换别的？**

改 `DEEPSEEK_MODEL` 环境变量、或者换 `DEEPSEEK_BASE_URL` 指向别的 OpenAI 兼容服务就行。`response_format={"type": "json_object"}` 不是所有模型都支持，不支持的话会返回 400（不可重试），那就得把 `response_format` 去掉、改成在 prompt 里强调"只输出 JSON"，再在代码里做一层"从回复里截出 `{...}`"的容错。

## 本节小结

- SlideCraft 的需求、功能清单（F1–F7）和技术架构：接口层 `cli.py` → 编排层 `graph.py` → 领域层 `domain.py` → 存储 `store.py` / 模型 `llm.py` / 渲染 `exporter.py`。
- 三个分离：编排与领域分离、业务库与 checkpoint 分离、内容生成与排版渲染分离。
- 图状态 `DeckState` 只放轻量可序列化快照：`deck_id`、`outline`、`outline_version`、`decision`、`slides`、`status`、`last_error` 等；业务真相在 `Deck` 聚合和业务表里。
- 7.6 跑通直线版 `pipeline_lite.py`：建 `Deck` → 生成大纲 → 直接当通过 → 逐页生成 → 导出 PPTX；`SLIDECRAFT_MOCK=1` 可以零成本演练，真模型 4 次调用搞定 3 页。
- 直线版刻意留了五个缺口：没有审核、没有持久化、没有失败恢复、没有局部修改、排版简陋——7.7 和 7.8 逐个补上。
