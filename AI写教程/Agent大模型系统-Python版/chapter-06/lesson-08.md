# 6.8 Agentic RAG：按需检索、多轮补查与证据判断
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

第 2 章咱们把 RAG 从头到尾做了一遍：切块、embedding、向量库、混合检索、重排、引用、评估。那一套是「**先检索，再生成**」的固定管线——用户问一句话，系统先查 top-k，再把结果拼进 prompt，模型一次生成。它很有效，但有三个天生的毛病：

1. **查不查，由代码决定**。用户问「你好」「你刚才说什么」，它照样去检索，白花钱还引入噪声；
2. **查什么，由原始问题决定**。用户说「这个再讲讲」，检索器拿着这四个字去搜，能搜到才怪；
3. **够不够，没人判断**。top-k 返回 3 条，其中 2 条不相干，管线不管，模型只能硬着头皮答，或者自己编。

面试教练里的场景更明显。用户问：

> 「联合索引为什么会失效，覆盖索引又是什么？顺便给我一道练习题。」

一次性检索「联合索引 覆盖索引 练习题」，很可能只命中「联合索引」和「覆盖索引」两条，**练习题没捞到**。传统管线到此为止，模型要么说「题库里没有练习题」（其实有），要么自己编一道（更糟）。

**Agentic RAG** 的思路是：把「检索」从一个固定步骤，变成一个**模型可以调用的工具**，让模型在循环里自己决定：

- 要不要查？（闲聊不查）
- 查什么？（把问题改写成更适合检索的关键词）
- 查到了什么？（看工具返回的分数和内容）
- 够不够？（证据够不够回答问题）
- 不够怎么办？（换个说法再查一次，或者直接告诉用户「没查到」）

这一节咱们用第 2 章的检索思路（embedding + 关键词混合）搭一个本地小知识库，把它包成工具交给 `create_agent`，然后完整看一次「第一次检索不够 → 改写 → 再查 → 带引用回答」的过程，最后算一笔成本账。

PS：官方文档里对 RAG 的推荐做法也在往这个方向走（检索工具 + agent 循环）。咱们这里不依赖任何额外包，embedding 用一个本地哈希向量，方便你零成本跑通；生产里换成第 2 章那套真 embedding + Milvus 即可，工具接口不用变。

## 传统 RAG vs Agentic RAG

```text
传统 RAG（管线固定）                      Agentic RAG（模型主导循环）
┌──────────────┐                        ┌──────────────────────────────┐
│ 用户问题      │                        │ 用户问题                      │
└──────┬───────┘                        └──────────────┬───────────────┘
       ▼                                               ▼
┌──────────────┐                        ┌──────────────────────────────┐
│ 检索 top-k    │                        │  模型：需要查题库吗？          │
└──────┬───────┘                        └──────┬───────────────┬───────┘
       ▼                                       │不需要          │需要
┌──────────────┐                        ┌──────▼──────┐  ┌─────▼────────────┐
│ 拼进 prompt   │                        │ 直接回答     │  │ 生成查询 → 调工具  │
└──────┬───────┘                        └─────────────┘  └─────┬────────────┘
       ▼                                                       ▼
┌──────────────┐                        ┌──────────────────────────────┐
│ 模型一次生成  │                        │ 读结果：分数/覆盖度够不够？     │
└──────────────┘                        └──────┬───────────────┬───────┘
                                               │够              │不够
                                        ┌──────▼──────┐  ┌─────▼────────────┐
                                        │ 带引用回答   │  │ 改写查询，再查     │
                                        └─────────────┘  └─────┬────────────┘
                                                                │（最多 N 次）
                                                                └──▶ 回到「读结果」
```

对比着看：

| 维度 | 传统 RAG | Agentic RAG |
| --- | --- | --- |
| 检索时机 | 每次请求必查 | 模型决定，可不查 |
| 查询构造 | 原始问题（或固定改写） | 模型按结果动态改写，可多轮 |
| 检索次数 | 固定 1 次 | 0~N 次，需要设上限 |
| 证据判断 | 无 | 看分数、覆盖度、是否缺关键证据 |
| 引用 | 拼 top-k 的来源 | 只引用工具实际返回过的片段 |
| 成本 | 低、可预测 | 高、波动（取决于模型决定查几次） |
| 延迟 | 低 | 高（每次循环多一轮模型调用） |
| 适合 | FAQ、简单查询、高并发低延迟 | 多跳问题、需要判断证据、需要组合多种工具 |

一句话：**Agentic RAG 用「成本与延迟的确定性」换「复杂问题的成功率」**。它不是一个更高级的替代品，而是一个要算账的选项。

## 先搭一个本地小知识库

面试教练要查的东西很具体：题库（题目 + 参考答案要点 + 追问）、面经片段、答题方法。咱们造 12 条，存成 `knowledge_base.py`：

```python
# knowledge_base.py
from __future__ import annotations

from dataclasses import dataclass
from recall import cosine, embed_text, _jaccard

@dataclass
class KBEntry:
    id: str
    role: str
    tags: list[str]
    title: str
    content: str

KB: list[KBEntry] = [
    KBEntry("KB-01", "后端开发", ["mysql", "index"], "MySQL 索引基础",
            "InnoDB 用 B+ 树存索引；主键是聚簇索引，叶子节点存整行；二级索引叶子存主键，查非索引列要回表。"),
    KBEntry("KB-02", "后端开发", ["mysql", "index", "sql_index"], "联合索引与最左前缀",
            "联合索引 (a,b,c) 能用于 a、a+b、a+b+c 的等值查询；必须从最左列开始连续使用，遇到范围查询后右侧列失效；索引列顺序与 WHERE 书写顺序无关。"),
    KBEntry("KB-03", "后端开发", ["mysql", "index", "sql_index"], "联合索引失效场景",
            "常见失效：左列未使用、中间列用范围查询或函数、隐式类型转换（字符串列传数字）、前导模糊 LIKE '%x'、OR 两侧未全建索引、ORDER BY 方向不一致。"),
    KBEntry("KB-04", "后端开发", ["mysql", "index", "covering_index"], "覆盖索引与索引下推",
            "查询需要的列全部包含在索引里就不用回表，叫覆盖索引，EXPLAIN 的 Extra 出现 Using index；索引下推 ICP 把 WHERE 条件下推到存储引擎层过滤，Extra 出现 Using index condition。"),
    KBEntry("KB-05", "后端开发", ["mysql", "mvcc"], "事务隔离级别与 MVCC",
            "读未提交/读已提交/可重复读/串行化；InnoDB 默认可重复读，用 MVCC + 间隙锁解决幻读；读已提交每次快照，可重复读在事务第一次读时建快照。"),
    KBEntry("KB-06", "后端开发", ["redis"], "Redis 数据结构与场景",
            "String 缓存与计数，Hash 存对象，List 队列，Set 去重与交并集，ZSet 排行榜；大 key 要拆分，热 key 要加本地缓存。"),
    KBEntry("KB-07", "后端开发", ["redis", "redis_persist"], "Redis 持久化：RDB 与 AOF",
            "RDB 是某一时刻的快照，恢复快但可能丢最近数据；AOF 追加写命令日志，丢得少但文件大；AOF 重写由子进程完成，fsync 策略 always/everysec/no 决定阻塞与丢失之间的取舍。"),
    KBEntry("KB-08", "后端开发", ["redis", "cache"], "缓存穿透、击穿与雪崩",
            "穿透：查不存在的数据，用布隆过滤器或空值缓存；击穿：热点 key 过期，用互斥锁或逻辑过期；雪崩：大量 key 同时过期，加随机 TTL 与多级缓存。"),
    KBEntry("KB-09", "后端开发", ["distributed", "consistency"], "分布式事务方案",
            "2PC 强一致但阻塞；TCC 需业务补偿；本地消息表 + MQ 最终一致，最常用；Saga 适合长事务。一致性只停留在 CAP 名词、讲不出取舍是常见失分点。"),
    KBEntry("KB-10", "后端开发", ["mq", "idempotent"], "消息队列重复消费与幂等",
            "至少一次投递必然可能重复；消费端用业务唯一键 + 去重表，或用 Redis setnx 记录消息 id；保证幂等要选业务唯一键，不能只用消息 id。"),
    KBEntry("KB-11", "后端开发", ["mysql", "sql_index", "practice"], "练习题：联合索引设计与失效判断",
            "题目：orders(id, user_id, status, amount, created_at)，联合索引 (user_id, status, created_at)，判断 WHERE status=1 AND user_id=42 ORDER BY created_at DESC 能否用上索引、是否覆盖。参考答案要点：列顺序无关，但最左列 user_id 必须出现；status 与 user_id 等值命中前两列，created_at 用于排序，避免 filesort；SELECT 列含 amount 需回表，不是覆盖索引。追问：如果再加 WHERE amount>100 呢？"),
    KBEntry("KB-12", "通用", ["soft", "star"], "答题表达：结论先行 + STAR",
            "答题先说结论或判断，再分点展开；项目经历用 STAR（情境、任务、行动、结果）；遇到不会的题先讲思路和边界条件，再说明缺什么，不要硬编。"),
]

def _text(e: KBEntry) -> str:
    return f"{e.title} {' '.join(e.tags)} {e.content}"

class KnowledgeBase:
    def __init__(self, entries: list[KBEntry] | None = None, dim: int = 256):
        self.entries = entries or KB
        self.vectors = {e.id: embed_text(_text(e), dim) for e in self.entries}

    def search(self, query: str, role: str | None = None, topic: str | None = None,
               top_k: int = 3) -> list[dict]:
        q_vec = embed_text(query)
        hits = []
        for e in self.entries:
            if role and e.role not in (role, "通用"):
                continue
            if topic and topic not in e.tags:
                continue
            sem = cosine(q_vec, self.vectors[e.id])
            kw = _jaccard(query, _text(e))
            score = round(0.6 * sem + 0.4 * kw, 3)
            hits.append({"id": e.id, "score": score, "title": e.title, "tags": e.tags,
                         "content": e.content})
        hits.sort(key=lambda h: h["score"], reverse=True)
        return hits[:top_k]
```

这里检索用的是和第 2 章一样的思路——向量语义 + 关键词，按 6:4 融合，多了两个元数据过滤（`role`、`topic`）。区别只是把真实 embedding 换成了本地哈希向量。

## 把检索包成工具，并让工具「会说自己不够」

关键的一步：工具返回值不要只给几条文本，要**带上分数和一个提示**，让模型有依据判断证据够不够。

```python
# rag_tools.py
import json
from dataclasses import dataclass

from langchain.tools import ToolRuntime, tool

from knowledge_base import KnowledgeBase

kb = KnowledgeBase()

@dataclass
class RagContext:
    user_id: str
    role: str = "后端开发"

@tool
def search_bank(query: str, topic: str | None = None, top_k: int = 3,
                runtime: ToolRuntime[RagContext] = None) -> str:
    """检索后端面试题库与面经片段。回答涉及具体知识点、参考答案、练习题时先调用。

    Args:
        query: 检索关键词，用空格分隔，尽量包含同义词，例如 "联合索引 失效场景 覆盖索引"
        topic: 可选标签过滤，例如 sql_index、redis_persist、practice
        top_k: 返回条数，1~5
    """
    top_k = max(1, min(5, top_k))
    role = runtime.context.role if runtime and runtime.context else "后端开发"
    hits = kb.search(query, role=role, topic=topic, top_k=top_k)
    max_score = max((h["score"] for h in hits), default=0.0)
    evidence = [h for h in hits if h["score"] >= 0.35]
    result = {
        "query": query,
        "hits": hits,
        "max_score": max_score,
        "usable_hits": len(evidence),
    }
    if max_score < 0.60 or len(evidence) < 2:
        result["hint"] = (
            "证据可能不充分。可以改写查询再查一次：补充同义关键词、拆成更具体的考点，"
            "或去掉 topic 过滤；如果两次检索仍不足，请直接告诉用户题库里缺少依据，不要编造。"
        )
    return json.dumps(result, ensure_ascii=False)
```

看到 `hint` 这个字段了吗？这是让「证据充分性判断」落地的最便宜办法：**工具把「够不够」的信号算好，连同证据一起给模型，模型再决定要不要再查**。比在中间件里硬编码「强制 jump 到 tools」简单得多，也不容易把循环搞死。

当然，你也可以在工具外面再加一层硬约束——用官方中间件给循环装刹车：

```python
from langchain.agents.middleware import ModelCallLimitMiddleware, ToolCallLimitMiddleware

middleware = [
    ModelCallLimitMiddleware(run_limit=6, exit_behavior="end"),          # 一次提问最多 6 次模型调用
    ToolCallLimitMiddleware(tool_name="search_bank", run_limit=3, exit_behavior="continue"),
]
```

`ModelCallLimitMiddleware(run_limit=..., exit_behavior="end")` 超了会直接跳到结束并塞一条说明消息；`ToolCallLimitMiddleware(tool_name="search_bank", run_limit=3)` 超了会拦住后续调用、让模型基于已有结果回答（`exit_behavior` 还可以是 `error`）。**软提示（system prompt + hint）管质量，硬上限管账单**，两个都要。

## 组装一个会补查的 Agent

```python
# lesson08_agentic_rag.py
import json
import os

from langchain.agents import create_agent
from langchain.agents.middleware import ModelCallLimitMiddleware, ToolCallLimitMiddleware
from langchain_openai import ChatOpenAI

from rag_tools import RagContext, search_bank

SYSTEM_PROMPT = """你是 AI 面试教练，可以检索后端面试题库与面经。

检索规则：
1. 只在需要具体知识点、参考答案、练习题、面经依据时调用 search_bank；闲聊、复述、点评表达风格时不查。
2. 第一次查询后先看 max_score 和 usable_hits：如果 max_score < 0.60、usable_hits < 2，或缺少用户明确要的东西（比如练习题），
   必须改写查询再查一次（补充同义词、拆成更具体的考点、去掉 topic 过滤）。最多查 3 次。
3. 回答必须标注引用，形如 [KB-02]；只能引用工具实际返回过的 id，禁止编造 id 或题库内容。
4. 两次检索仍不够时，直接说明「题库里没有足够依据」，再说你能确定的部分，不要硬编。

回答风格：先给结论再展开；口吻像耐心但严格的面试官。"""

llm = ChatOpenAI(model="deepseek-chat", base_url="https://api.deepseek.com",
                 api_key=os.environ["DEEPSEEK_API_KEY"], temperature=0.2)

agent = create_agent(
    model=llm,
    tools=[search_bank],
    system_prompt=SYSTEM_PROMPT,
    middleware=[
        ModelCallLimitMiddleware(run_limit=6, exit_behavior="end"),
        ToolCallLimitMiddleware(tool_name="search_bank", run_limit=3, exit_behavior="continue"),
    ],
    context_schema=RagContext,
)
```

现在把完整轨迹打出来。用 `stream_mode="updates"`，每一步模型/工具的输出都能看见：

```python
def run_with_trace(question: str, user_id: str = "u_1001"):
    ctx = RagContext(user_id=user_id, role="后端开发")
    config = {"configurable": {"thread_id": "s_rag_demo"}}
    print(f"\n用户> {question}\n")
    final_text = ""
    for chunk in agent.stream({"messages": [{"role": "user", "content": question}]},
                              config=config, context=ctx, stream_mode="updates"):
        for node, update in chunk.items():
            for m in update.get("messages", []):
                if getattr(m, "tool_calls", None):
                    for tc in m.tool_calls:
                        print(f"[{node}] 调用工具 {tc['name']} args={tc['args']}")
                elif m.type == "tool":
                    data = json.loads(m.content)
                    top = [(h["id"], h["score"]) for h in data["hits"]]
                    print(f"[{node}] 工具返回 top={top} max_score={data['max_score']} "
                          f"hint={'有' if data.get('hint') else '无'}")
                elif m.type == "ai" and m.content:
                    final_text = str(m.content)
                    print(f"[{node}] 模型回答：{final_text[:90]}...")
    return final_text

if __name__ == "__main__":
    run_with_trace("联合索引为什么会失效？覆盖索引又是什么？顺便给我一道练习题，我之前索引这块老答错。")
```

示意输出（工具分数的具体数值取决于你的向量化实现，结构和调用次数是关键）：

```text
用户> 联合索引为什么会失效？覆盖索引又是什么？顺便给我一道练习题，我之前索引这块老答错。

[model] 调用工具 search_bank args={'query': '联合索引 失效场景 覆盖索引 区别', 'top_k': 3}
[tools] 工具返回 top=[('KB-02', 0.58), ('KB-04', 0.52), ('KB-01', 0.41)] max_score=0.58 hint=有
[model] 调用工具 search_bank args={'query': '联合索引 失效场景 前导模糊 隐式转换 覆盖索引 练习题 真题', 'top_k': 4}
[tools] 工具返回 top=[('KB-03', 0.55), ('KB-04', 0.50), ('KB-11', 0.47), ('KB-02', 0.44)] max_score=0.55 hint=有
[model] 模型回答：先给结论：联合索引失效，本质是查询没法从最左列开始连续地用上索引；覆盖索引指的是查询列都能从索引里拿到、不用回表……

（回答正文节选）
常见失效场景有这几种 [KB-03]：
1. 最左列没出现在 WHERE 里，或者中间列用了范围查询；
2. 对索引列做函数运算或隐式类型转换，比如 varchar 列传数字；
3. 前导模糊 LIKE '%xx'，或者 OR 两侧没有全部建索引。

覆盖索引：查询要的列都在索引里，不用回表，EXPLAIN 的 Extra 会看到 Using index [KB-04]。
联合索引本身能用在 a、a+b、a+b+c 的等值查询上，列顺序和 WHERE 书写顺序无关，但要从最左边开始连续用 [KB-02]。

练习题 [KB-11]：orders(id, user_id, status, amount, created_at)，联合索引 (user_id, status, created_at)，
问 WHERE status=1 AND user_id=42 ORDER BY created_at DESC 能不能用上索引、是不是覆盖索引？……
```

把这段轨迹读一遍，你会看到 Agentic RAG 和传统 RAG 的所有区别都在这几行里：

1. **第一次查询**只拿到 KB-02、KB-04，`max_score=0.58 < 0.60`、练习题还没出现 → 工具返回的 `hint` 告诉模型「证据可能不充分」；
2. **模型自己改写查询**：补上「失效场景」「前导模糊」「隐式转换」「练习题」「真题」，第二次检索拿到了 KB-03 和 KB-11；
3. **第二次仍提示不够**（因为题库里本身就没有更多练习题了，分数达不到 0.6 也正常），模型没有再瞎查，而是用两次的结果作答，并在回答里把「练习题」明确标成了 [KB-11] 的来源；
4. **引用是受约束的**：只能引用工具返回过的 id，test prompt 里写死了这条规矩。

PS：你实际跑的时候，模型可能会一次把查询写得很好（第二次就命中），也可能多查一轮。**不要追求某一次运行的轨迹完全一致，要验证的是行为约束**：不查闲聊、不够会补查、不超过上限、引用不编造。

## 证据充分性：工具之外再写一个判断函数

线上如果要「不管模型怎么想，都由代码决定是否够了」，可以写一个独立的判断函数，既能在中间件里用，也能在 6.11 的评估里用：

```python
def evidence_is_sufficient(question: str, hits: list[dict],
                           min_score: float = 0.55, min_hits: int = 2,
                           must_have: list[str] | None = None) -> tuple[bool, list[str]]:
    """返回 (是否足够, 缺什么)。must_have 是问题里必须被证据覆盖的关键词，例如 ["练习题"]。"""
    reasons = []
    good = [h for h in hits if h["score"] >= min_score]
    if len(good) < min_hits:
        reasons.append(f"高相关证据不足（{len(good)} 条 < {min_hits} 条）")
    joined = " ".join(h["title"] + h["content"] for h in hits)
    for kw in must_have or []:
        if kw not in joined:
            reasons.append(f"缺少关键内容：{kw}")
    return (len(reasons) == 0), reasons
```

把它接到 `after_model` 里做「强制补查」也可以（`hook_config(can_jump_to=["tools"])`，没够就跳回工具节点），但要注意别把循环写死：必须同时判断「已经查过几次」「模型本轮是否已经发起了工具调用」，否则容易死循环。教学阶段，先用「工具 hint + prompt 规则 + 调用上限」三件套，简单、可控、好排查。

## 引用校验：别信模型嘴上说的

模型说「[KB-11] 里给了答案」，不代表它真的引用了工具返回的内容——它可能记混，也可能编了个 [KB-13]。上线前加一个后处理校验：把最终回答里的 `[KB-xx]` 抽出来，和本轮所有工具返回过的 id 取差集：

```python
import re

def check_citations(answer: str, returned_ids: set[str]) -> list[str]:
    cited = set(re.findall(r"\[(KB-\d+)\]", answer))
    invalid = sorted(cited - returned_ids)
    if invalid:
        print(f"[warn] 回答了不存在的引用：{invalid}；本轮工具返回过：{sorted(returned_ids)}")
    return invalid
```

`returned_ids` 可以从本轮所有 `ToolMessage` 里解析出来收集。如果发现无效引用，最轻的处理是记日志 + 重新生成一次；严格一点直接替换成「来源存疑」。

## 算一笔账：成本与延迟

Agentic RAG 不是免费的。拿上面那个问题算：

| 方案 | 检索次数 | 模型调用次数 | 输入 token（累计） | 端到端延迟 |
| --- | --- | --- | --- | --- |
| 传统 RAG | 1 | 1 | ~1200 | ~1.5s |
| Agentic RAG（本例，2 次检索） | 2 | 3 | ~4200 | ~4.5s |
| Agentic RAG（最坏，3 次检索） | 3 | 5 | ~7500 | ~8s |

数字是演示量级，但比例是真的：**模型调用次数大约 ×3，token 累计约 ×3.5，延迟约 ×3**。所以预算上限必须设置，否则一次「查个不停」能把成本打穿。

想把账算准，得从返回的 `AIMessage` 里读 usage。LangChain 的消息上有标准的 `usage_metadata`：

```python
def collect_usage(messages) -> dict:
    inp = out = calls = 0
    for m in messages:
        if m.type == "ai":
            calls += 1
            u = getattr(m, "usage_metadata", None) or {}
            inp += u.get("input_tokens", 0)
            out += u.get("output_tokens", 0)
    return {"model_calls": calls, "input_tokens": inp, "output_tokens": out,
            "total_tokens": inp + out}
```

注意 `input_tokens` 是**每一轮模型调用**各自把历史重算一遍的累计值——Agentic 循环里每一轮都会带上之前的工具结果，所以三轮下来的输入 token 远大于一次调用的上下文长度。这也是为什么「多查一次」比想象中贵。

### 什么时候别用 Agentic RAG

- **知识库查询很简单、每次必查**：比如「根据 user_id 查订单」这种，固定流程就行，没必要让模型「决定」；
- **延迟敏感**：聊天窗口里等 8 秒，用户早走了。移动端/实时客服慎用；
- **成本敏感的高频请求**：×3 的成本乘以百万请求量，是肉眼可见的账单；
- **知识库很小**：12 条题库直接全塞进 system prompt 或者做一个固定检索就够了，Agentic 的灵活性发挥不出来。

### 什么时候值得

- **问题需要多跳**：「联合索引失效 + 覆盖索引 + 练习题」，一次检索凑不齐；
- **需要判断证据够不够**：题库里没有的题，它应该老实说没有，而不是编；
- **要把多种工具串起来**：题库检索 + 薄弱点记忆 + 评估工具，本来就需要循环；
- **同一个工具要换着花样查**：按考点、按岗位、按 tag，模型比你更清楚这次该用哪个。

## 常见坑

- **不设上限**：模型可能陷入「查一次 → 觉得不够 → 再查」的循环。`ModelCallLimitMiddleware` 和 `ToolCallLimitMiddleware` 都要配，system prompt 里写「最多查 3 次」。
- **工具返回整个文档**：一条 KB 就几百字，top_k=5 直接能把上下文撑爆。工具返回前截断到 200~400 字，或者按 token 预算裁剪。
- **没有分数，模型没法判断**：只返回纯文本，模型只能凭感觉决定够不够。带上 `score`、`max_score`、`hint`。
- **查了但不用**：prompt 里要求「回答必须引用 [KB-xx]」，再加后处理校验 `cited ⊆ returned_ids`；否则模型会假装自己查过了。
- **检索工具报错没兜底**：索引超时、知识库为空直接抛异常，循环会整个崩掉。工具内 `try/except` 返回 `{"error": "...", "hint": "检索暂不可用，请基于已有知识回答并说明来源缺失"}`。
- **把 Agentic RAG 当记忆用**：检索返回的是「公共知识」，不是「这个用户的信息」。两者是两条通道（6.7 的记忆通道 + 本节的 RAG 通道），别混进同一个工具。
- **无追踪**：不知道本次查了几次、命中什么，就无法优化。至少把每轮的 tool args、top ids、分数、token 用量打日志。
- **拿本地哈希向量的分数去定线上阈值**：0.6 这个阈值是给哈希向量调的，换成真 embedding 后分数分布完全不同，一定要重新标定。

## 本节小结

- 传统 RAG 是固定管线（查不查、查什么、够不够都由代码决定）；Agentic RAG 把检索变成工具，由模型在循环里决定查不查、改写查询、判断证据、补查，最后带引用作答。
- 落地三件套：工具返回 `hits + max_score + usable_hits + hint`；system prompt 写清触发条件、补查规则、引用规则、放弃条件；`ToolCallLimitMiddleware` + `ModelCallLimitMiddleware` 设硬上限。
- 知识库可先用 `KnowledgeBase.search`（哈希向量 + 关键词 + role/topic 过滤）本地跑通，生产替换成第 2 章的真 embedding 与向量库，工具接口不变。
- 证据充分性用 `evidence_is_sufficient(question, hits, must_have=...)` 这类函数量化（分数阈值 + 高相关条数 + 必备关键词），引用用 `cited ⊆ returned_ids` 做后处理校验。
- 成本要算清楚：Agentic 约是传统 RAG 的 3 倍调用、3.5 倍 token、3 倍延迟；`usage_metadata` 统计每轮 token，延迟敏感、成本敏感、知识库很小的场景别硬上。
