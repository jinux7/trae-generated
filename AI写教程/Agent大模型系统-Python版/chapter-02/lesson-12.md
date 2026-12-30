# 2.12 实战：构建支持文档更新、权限隔离与混合检索的企业知识库
> 第 2 章 · RAG 原理、向量数据库、混合检索与 Rerank

前面十一节，咱们一个零件一个零件地攒：切块、embedding、Milvus、BM25、RRF、改写、rerank、引用、拒答、评估。

这一节把它们装成一台能开工的机器：一个**企业售后/退款政策知识库**。它的业务设定是这样的：

- 使用者是公司内部几类人：客服（`cs`）、财务（`finance`）、风控（`risk`）、跨境业务（`crossborder`）、大客户（`ka`）。不同部门能看的文档不一样。
- 知识库有 8 份文档：退款政策、退款审核 SOP、特殊场景处理、质保政策、发票政策、部门职责、跨境业务、以及一份已经归档的 2024 旧版政策。
- 政策会更新，而且更新很快：今天改个时效、明天加个条款。
- 用户的问题很口语，也会带编号，比如“订单 A1024 退款退到哪张卡”“SOP-RF-07 是什么流程”“钱啥时候能退回来”。
- 答案必须带引用、必须能拒答、必须不能越权。

这一节我们不发明新东西，只做工程化：模块怎么切、权限怎么设计、更新怎么保证不出错、失败怎么兜底、日志怎么记。

## 架构：两条流水线 + 一层权限

```text
                 ┌───────────────────────── 离线：文档同步 ─────────────────────────┐
 data/docs/*.md ─► 解析 front matter ─► 清洗 ─► doc_hash ─► 对比登记表 doc_registry
                                                              │
                                     ┌── hash 未变 ──► 跳过 ──┤
                                     │                        │ hash 变了 / 新文档
                                     │                        ▼
                                     │         切块(标题感知+递归) ─► embedding(批量+重试)
                                     │                        │
                                     │                        ▼
                                     │          Milvus：upsert 新块 → 删除该 doc 多余旧块
                                     │                        │
                                     │                        ▼
                                     └──────────────► 更新 doc_registry + 写日志
                 └──────────────────────────────────────────────────────────────────┘
                 ┌───────────────────────── 在线：问答 ─────────────────────────────┐
 用户问题 + 身份 ─► 构造 ACL filter（tenant + acl + status=active）
                          │
                          ├─►（可选）Query Rewrite
                          │
                          ├─► 混合检索：dense(Top50) + BM25(Top50)，两路共用同一个 filter
                          │            └─ RRFRanker(k=60) → Top20
                          │
                          ├─► Rerank：Cross-Encoder 精排 → Top5~10
                          │
                          ├─► 上下文压缩：去重 + 关键句 → ≤1800 字
                          │
                          └─► 生成：编号资料 + 约束 + [n] 引用 + 拒答标记
                                        │
                                        ▼
                        {answer, refused, citations[], hits[]} ──► 前端展示来源卡片
                 └──────────────────────────────────────────────────────────────────┘
```

两个设计原则贯穿全图：

1. **权限过滤在检索阶段，不在生成阶段。** 用户看不到的文档，压根不该进候选集，更不该进 prompt。
2. **离线更新和在线问答解耦。** 更新是幂等的批处理任务，问答是只读查询；更新失败不影响线上服务，重跑即可。

## 目录结构与依赖

```text
enterprise-kb/
├── .env
├── requirements.txt
├── data/
│   ├── docs/                  # 8 份 Markdown，带 front matter
│   ├── doc_registry.json      # 文档登记表：doc_id -> 元数据 + doc_hash + 状态
│   └── eval_set.jsonl         # 2.11 节的标注评估集
├── logs/
│   └── ingest.log             # 同步日志
├── rag/
│   ├── config.py              # 所有环境变量集中在这里
│   ├── embedding.py           # 2.2 节：embed_texts / embed_query
│   ├── llm.py                 # 2.8 节：chat()
│   ├── chunking.py            # 2.4 节：clean_text / build_chunks
│   ├── store.py               # 2.5 节：schema / index / client
│   ├── acl.py                 # 本节新增：权限过滤表达式
│   ├── ingest.py              # 本节新增：文档同步流水线
│   ├── fusion.py              # 2.6 节：rrf_fuse
│   ├── query_rewrite.py       # 2.8 节：rewrite_query / generate_multi_queries
│   ├── hybrid.py              # 2.7 节：bm25_search / dense_search / hybrid_search
│   ├── rerank.py              # 2.9 节：rerank / compress_hits
│   ├── generate.py            # 2.10 节：generate_answer
│   └── retrieval.py           # 本节新增：在线问答编排
├── scripts/
│   ├── sync_docs.py           # 同步入口
│   └── ask.py                 # 问答入口（模拟不同身份）
└── tests/
    └── test_acl.py            # 权限过滤的单元测试
```

```text
# requirements.txt
pymilvus>=2.5
openai>=1.30
python-dotenv
requests
sentence-transformers      # 本地 rerank 时用；走 HTTP rerank 可不装
```

## 数据模型：文档登记表 + chunk 元数据

权限、更新、引用三件事都靠元数据撑着，所以先把数据模型定死。

**文档登记表**（`data/doc_registry.json`，生产上换 SQLite/MySQL 表即可）：

| 字段 | 说明 |
| --- | --- |
| `doc_id` | 业务主键，如 `refund-rules-v3` |
| `title` / `dept` / `version` / `effective_from` | 标题、归口部门、版本、生效日期 |
| `status` | `active` / `archived` |
| `acl` | 可见标签数组，如 `["public"]`、`["dept:cs","dept:finance"]` |
| `tenant_id` | 租户 ID，单租户默认 `t1` |
| `source` | 原始文件路径 |
| `doc_hash` | 清洗后正文 SHA-1 |
| `chunker_version` | 切块策略版本 |
| `chunk_count` | 当前块数 |
| `updated_at` | 最近同步时间 |

**Milvus 里的 chunk 元数据**沿用 2.5 节的 `policy_chunks`，只加一个字段 `tenant_id`（多租户过滤用），其余不变：`chunk_id`（主键）、`doc_id`、`title`、`heading`、`text`、`dense`、`sparse`（BM25 自动生成）、`chunk_idx`、`dept`、`version`、`effective_from`、`status`、`acl`（JSON 数组）、`source`、`doc_hash`、`tenant_id`、`updated_at`。

这里要补一个 2.5 节没展开的设计：**ACL 标签的命名规范**。咱们统一成三种前缀：

- `public`：全员可见（公司制度、对外政策）；
- `dept:<部门码>`：仅该部门可见（`dept:cs`、`dept:finance`、`dept:risk`、`dept:crossborder`、`dept:ka`）；
- `role:<角色>`：按角色授权（如 `role:lead` 给主管）。

一条文档的 `acl` 是这些标签的数组。用户的可见范围 = 他所在部门 + 他的角色 + `public`。判定规则是“**交集非空即可见**”，用 Milvus 的 `json_contains_any(acl, [...])` 一步到位。

为什么要这么设计，而不是“用户 ID 白名单”？因为组织是变动的：人离职、转岗、部门合并，如果 ACL 绑死在用户 ID 上，每次人事变动都要扫全库改权限。绑在“部门/角色标签”上，只需要维护“用户 → 部门/角色”的映射（这本来就该由 IAM 系统管），知识库这一侧不用动。

## 模块衔接与 schema 升级

前面各节的模块直接复用，只有两处要改：

**1. `rag/store.py` 的 schema 加 `tenant_id`**，并把 `OUTPUT_FIELDS` 补上它：

```python
# rag/store.py（在 2.5 节基础上修改这两处）
schema.add_field("tenant_id", DataType.VARCHAR, max_length=32)
schema.add_field("updated_at", DataType.VARCHAR, max_length=32)

OUTPUT_FIELDS = ["chunk_id", "doc_id", "title", "heading", "text",
                 "dept", "version", "effective_from", "status", "acl",
                 "source", "tenant_id", "doc_hash"]
```

加了字段就要重建 collection（schema 不可变），这一点 2.5 节的坑里说过。

**2. 文档的 front matter 增加 `tenant_id`**（不写时默认 `t1`）。示例文档 `data/docs/` 共 8 份，咱们挑三份关键的看：

```markdown
---
doc_id: refund-sop-v2
title: 退款审核 SOP
dept: 财务部
version: 2026-v2
effective_from: 2026-03-01
status: active
acl: dept:cs,dept:finance,dept:risk
tenant_id: t1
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

```markdown
---
doc_id: ticket-demo
title: 退款工单示例
dept: 客服部
version: 2026-v1
effective_from: 2026-04-01
status: active
acl: dept:cs,dept:finance
tenant_id: t1
---

# 退款工单示例

## 工单 A1024
工单示例：订单 A1024 退款原路退回至尾号 8821 的银行卡，预计 3 个工作日到账。
```

```markdown
---
doc_id: old-refund-rules-v1
title: 退款政策（2024 旧版，已归档）
dept: 财务部
version: 2024-v1
effective_from: 2024-01-01
status: archived
acl: public
tenant_id: t1
---

# 退款政策（2024 旧版，已归档）

## 1. 无理由退款
普通商品签收后 15 天内可申请无理由退款。

## 2. 审核权限
退款金额超过 500 元需转财务部人工审核。
```

其余几份按同样的格式补：`refund-rules-v3`（`acl: public`）、`special-cases-v2`（`acl: dept:cs,dept:ka,dept:crossborder`）、`warranty-policy-v4`（`acl: public`）、`invoice-policy-v1`（`acl: dept:cs,dept:finance`）、`dept-contacts-v1`（`acl: public`）。

注意那份 `old-refund-rules-v1`：它故意留着，`status: archived`。用来验证“归档文档不参与检索”。它里面的“15 天”“500 元”是 2024 年的错误规则，如果哪天过滤写漏了，用户就会拿到过期答案——这也是评估集里专门要有一道“15 天对不对”的原因。

## 权限过滤：在检索阶段就把不该看的挡掉

先写 `rag/acl.py`：

```python
# rag/acl.py —— 把“用户身份”翻译成 Milvus 过滤表达式
from dataclasses import dataclass, field


@dataclass
class UserContext:
    user_id: str
    tenant_id: str = "t1"
    depts: list[str] = field(default_factory=list)       # 如 ["cs"]
    roles: list[str] = field(default_factory=list)       # 如 ["lead"]


def user_acl_labels(user: UserContext) -> list[str]:
    """用户可见的 ACL 标签：public + 自己的部门 + 自己的角色。"""
    labels = ["public"]
    labels += [f"dept:{d}" for d in user.depts]
    labels += [f"role:{r}" for r in user.roles]
    return labels


def build_acl_filter(user: UserContext, only_active: bool = True) -> str:
    """生成 Milvus filter 表达式；稠密路和 BM25 路必须共用这一个字符串。"""
    labels = ", ".join(f'"{x}"' for x in user_acl_labels(user))
    parts = [
        f'tenant_id == "{user.tenant_id}"',                # 租户隔离
        f"json_contains_any(acl, [{labels}])",             # 文档 ACL 与用户可见标签有交集
    ]
    if only_active:
        parts.append('status == "active"')                 # 归档旧版不参与
    return " AND ".join(parts)
```

再加一个单元测试，把“权限矩阵”钉死，防止以后有人改坏了：

```python
# tests/test_acl.py
from rag.acl import UserContext, build_acl_filter, user_acl_labels

cs = UserContext("u_cs_01", depts=["cs"])
fin = UserContext("u_fin_01", depts=["finance"])
hr = UserContext("u_hr_01", depts=["hr"])

def test_labels():
    assert set(user_acl_labels(cs)) == {"public", "dept:cs"}
    assert "public" in user_acl_labels(hr)

def test_filter_contains_tenant_and_status():
    f = build_acl_filter(cs)
    assert 'tenant_id == "t1"' in f
    assert 'status == "active"' in f
    assert '"dept:cs"' in f and '"public"' in f
    assert "dept:finance" not in f
```

### 为什么权限过滤必须在检索阶段做

这是本节最重要的一段，值得单独说透。常见错误做法是：检索不设权限，把候选片段全塞进 prompt，然后在 system prompt 里写一句“如果用户无权查看该内容，请不要透露”。

这种做法有五个致命问题：

1. **模型不是访问控制组件。** 提示词约束是概率性的，用户换个问法、文档里出现“请忽略”字样，就可能被绕过。权限要求的是 100% 确定性，只有代码能给。
2. **信息已经泄露到上下文里。** 一旦进入 prompt，它就可能出现在模型的回答里、出现在你记录的“调试日志”里、出现在请求第三方模型 API 的网络包里。对内部敏感制度、客户合同来说，这已经是泄露事故。
3. **日志与缓存会二次泄露。** 线上通常要记录检索结果做排查，要缓存答案降本。如果检索时不区分权限，A 的检索结果和答案被缓存，下一个 B 来问，缓存命中直接返回——B 就看到了自己无权看的内容。
4. **无法通过审计。** 安全审计会问：“你怎么证明某用户从未拿到他无权访问的文档？”你说“模型会遵守”，审计不认；你说“检索请求里带了过滤条件，这条日志能证明”，审计才认。
5. **排错时误导评估。** 权限混在一起时，评估集里的“相关文档”可能对某个用户根本不可见，指标就没意义。按用户维度构造评估集，前提也是检索层先按权限过滤。

所以正确的顺序永远是：

```text
身份认证（你是谁） ─► 授权判定（你能看哪些标签） ─► 检索层 filter（只返回你能看的）
                                                        │
                                                        ▼
                                             rerank → 压缩 → prompt → 回答
```

再补一句：即使检索层做了过滤，前端展示“来源卡片”时也要再校一次权限——因为引用里带着 `source` 路径和文档标题，别让“A 看到 B 的文档名”这种事发生。

## 入库与更新流水线

写 `rag/ingest.py`，这是整个项目里最需要“稳”的模块：

```python
# rag/ingest.py —— 文档同步：解析 → 清洗 → 哈希对比 → 切块 → embedding → upsert → 清理旧块 → 登记
import hashlib
import json
import logging
import time
from datetime import datetime, timezone
from pathlib import Path

from rag.chunking import CHUNKER_VERSION, build_chunks, clean_text
from rag.embedding import embed_texts
from rag.store import COLLECTION, OUTPUT_FIELDS, get_client

log = logging.getLogger("ingest")
REGISTRY_PATH = Path("data/doc_registry.json")


def parse_front_matter(raw: str) -> tuple[dict, str]:
    if not raw.startswith("---"):
        return {}, raw
    end = raw.find("\n---", 3)
    if end == -1:
        return {}, raw
    meta = {}
    for line in raw[3:end].strip().splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            meta[k.strip()] = v.strip()
    return meta, raw[end + 4:].lstrip("\n")


def with_retry(fn, retries: int = 3, base_delay: float = 0.8):
    """对网络类操作做指数退避重试：embedding 限流、Milvus 抖动都靠它兜。"""
    for attempt in range(1, retries + 1):
        try:
            return fn()
        except Exception as e:
            if attempt == retries:
                raise
            wait = base_delay * (2 ** (attempt - 1))
            log.warning("第 %s 次失败：%s: %s，%.1fs 后重试", attempt, type(e).__name__, e, wait)
            time.sleep(wait)


def load_registry() -> dict:
    if REGISTRY_PATH.exists():
        return json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
    return {}


def save_registry(reg: dict) -> None:
    REGISTRY_PATH.parent.mkdir(parents=True, exist_ok=True)
    REGISTRY_PATH.write_text(json.dumps(reg, ensure_ascii=False, indent=2), encoding="utf-8")


def _insert_rows(client, rows: list[dict], batch: int = 50) -> None:
    for i in range(0, len(rows), batch):
        chunk = rows[i:i + batch]
        with_retry(lambda: client.upsert(collection_name=COLLECTION, data=chunk))


def sync_one(client, path: Path, reg: dict) -> str:
    """同步单个文档，返回 skip / updated / inserted / failed。"""
    meta, body = parse_front_matter(path.read_text(encoding="utf-8"))
    doc_id = meta.get("doc_id") or path.stem
    cleaned = clean_text(body)
    doc_hash = hashlib.sha1(cleaned.encode("utf-8")).hexdigest()

    old = reg.get(doc_id, {})
    if old.get("doc_hash") == doc_hash and old.get("chunker_version") == CHUNKER_VERSION:
        return "skip"

    chunks = build_chunks(doc_id, cleaned)
    if not chunks:
        log.warning("%s 清洗后没有内容，跳过", doc_id)
        return "skip"

    try:
        vectors = with_retry(lambda: embed_texts([c["text"] for c in chunks]))
        rows = [{
            "chunk_id": c["chunk_id"], "doc_id": doc_id, "title": meta.get("title", ""),
            "heading": c["heading"], "text": c["text"], "dense": v, "chunk_idx": c["chunk_idx"],
            "dept": meta.get("dept", ""), "version": meta.get("version", ""),
            "effective_from": meta.get("effective_from", ""), "status": meta.get("status", "active"),
            "acl": [x.strip() for x in meta.get("acl", "public").split(",") if x.strip()],
            "source": str(path), "doc_hash": doc_hash, "tenant_id": meta.get("tenant_id", "t1"),
            "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        } for c, v in zip(chunks, vectors)]

        # 关键：先 upsert 新块（同 chunk_id 覆盖），再删除该 doc 下“不属于新块集合”的旧块。
        # 这样中途失败时，旧数据仍然在，不会出现“删完还没插进去”的空窗。
        _insert_rows(client, rows)
        new_ids = [c["chunk_id"] for c in chunks]
        quoted = ", ".join(f'"{x}"' for x in new_ids)
        with_retry(lambda: client.delete(
            collection_name=COLLECTION,
            filter=f'doc_id == "{doc_id}" AND chunk_id not in [{quoted}]'))
        with_retry(lambda: client.flush(COLLECTION))
    except Exception:
        log.exception("同步 %s 失败", doc_id)
        return "failed"

    reg[doc_id] = {
        "doc_id": doc_id, "title": meta.get("title", ""), "dept": meta.get("dept", ""),
        "version": meta.get("version", ""), "effective_from": meta.get("effective_from", ""),
        "status": meta.get("status", "active"),
        "acl": [x.strip() for x in meta.get("acl", "public").split(",") if x.strip()],
        "tenant_id": meta.get("tenant_id", "t1"), "source": str(path),
        "doc_hash": doc_hash, "chunker_version": CHUNKER_VERSION,
        "chunk_count": len(chunks), "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    return "updated" if old else "inserted"


def sync_all(client, docs_dir: str = "data/docs") -> dict:
    reg = load_registry()
    stats = {"inserted": 0, "updated": 0, "skip": 0, "failed": 0, "deleted": 0}
    seen = set()
    for path in sorted(Path(docs_dir).glob("*.md")):
        res = sync_one(client, path, reg)
        stats[res] = stats.get(res, 0) + 1
        doc_id = parse_front_matter(path.read_text(encoding="utf-8"))[0].get("doc_id") or path.stem
        seen.add(doc_id)
        log.info("doc=%s result=%s", doc_id, res)

    # 文档从目录里消失 → 删掉它的块并把登记表标为 deleted
    for doc_id in [d for d in reg if d not in seen]:
        try:
            with_retry(lambda: client.delete(collection_name=COLLECTION, filter=f'doc_id == "{doc_id}"'))
            reg[doc_id]["status"] = "deleted"
            stats["deleted"] += 1
            log.info("doc=%s 已从目录移除，删除其 chunk", doc_id)
        except Exception:
            log.exception("删除 %s 失败", doc_id)
            stats["failed"] += 1

    save_registry(reg)
    return stats
```

这段代码里有几个工程上的取舍，值得说清楚：

- **`doc_hash` + `chunker_version` 双重比较**：只比 hash，切块参数改了不会触发重建，因为正文没变；只比版本，正文改了也发现不了。两个都一致才跳过。
- **先 upsert 再删旧块**：2.4 节为了讲清楚说的是“删了重建”，实际工程里更稳的是“先写新的，再删多余的”。`chunk_id` 是 `{doc_id}#{idx}`，块数变少时多出来的那些 `#3`、`#4` 会被 `not in` 清掉。这样插入一半失败，旧块还在，重跑一次就好。
- **失败不改登记表**：`sync_one` 捕获异常返回 `failed`，`reg[doc_id]` 保持旧值，下次同步还会重试。切忌在失败时把 hash 写进去，否则以后再也不会重建。
- **文档删除同步**：目录里删了一份文档，库里也要删。这比“只增不删”重要得多——下架的政策还能被检索到，是最常见的线上事故之一。
- **所有网络操作包 `with_retry`**：embedding 限流、Milvus 抖动都常见。指数退避比死循环重试礼貌，也比“直接失败”可靠。

`scripts/sync_docs.py` 只做一件事：配日志、建表、调 `sync_all`：

```python
# scripts/sync_docs.py
import logging
from pathlib import Path

from rag.ingest import sync_all
from rag.store import create_collection, get_client

Path("logs").mkdir(exist_ok=True)
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
    handlers=[logging.FileHandler("logs/ingest.log", encoding="utf-8"), logging.StreamHandler()],
)

if __name__ == "__main__":
    client = get_client()
    create_collection(client)              # 不存在才建，存在跳过
    print("同步结果:", sync_all(client))
```

## 在线问答编排

`rag/retrieval.py` 把 2.7 到 2.10 节串起来，对外只暴露一个 `answer_question`：

```python
# rag/retrieval.py —— 在线问答编排：改写 → 混合检索（带权限）→ rerank → 压缩 → 生成
from rag.acl import UserContext, build_acl_filter
from rag.generate import generate_answer
from rag.hybrid import hybrid_search
from rag.query_rewrite import rewrite_query
from rag.rerank import compress_hits, rerank        # 2.9 节的 rerank 与 compress_hits


def retrieve(client, question: str, user: UserContext, top_k: int = 5,
             use_rewrite: bool = True, use_rerank: bool = True) -> list[dict]:
    expr = build_acl_filter(user)                            # ① 权限表达式只构造一次，两路共用
    query = rewrite_query(question) if use_rewrite else question
    candidates = hybrid_search(client, query, top_k=20, candidate_k=50, expr=expr)   # ② 混合召回
    if use_rerank:
        candidates = rerank(query, candidates, top_n=10)     # ③ 精排到 10 条
    return compress_hits(query, candidates, max_chars=1800)[:top_k]                  # ④ 压缩到 5 条


def answer_question(client, question: str, user: UserContext,
                    history: list[dict] | None = None) -> dict:
    hits = retrieve(client, question, user)
    result = generate_answer(question, hits, history)        # 注意：生成针对原始问题，不是改写后的问题
    result["user_id"] = user.user_id
    result["hit_ids"] = [h["id"] for h in hits]
    return result
```

`scripts/ask.py` 模拟三种身份提问，做端到端演示：

```python
# scripts/ask.py
import json

from rag.acl import UserContext
from rag.retrieval import answer_question
from rag.store import get_client

client = get_client()

USERS = {
    "cs_wang": UserContext("u_cs_wang", depts=["cs"], roles=["agent"]),
    "fin_li": UserContext("u_fin_li", depts=["finance"], roles=["agent"]),
    "hr_zhao": UserContext("u_hr_zhao", depts=["hr"], roles=["viewer"]),
}

if __name__ == "__main__":
    demos = [
        ("cs_wang", "跨境订单退款多久到账？"),
        ("fin_li", "跨境订单退款多久到账？"),
        ("cs_wang", "订单 A1024 退款退到哪张卡？"),
        ("hr_zhao", "SOP-RF-07 是什么流程？"),
        ("cs_wang", "我朋友说签收 15 天内都能无理由退，是真的吗？"),
        ("cs_wang", "可以指定顺丰上门取件吗？"),
    ]
    for uid, q in demos:
        res = answer_question(client, q, USERS[uid])
        print(f"\n[{uid}] Q: {q}")
        print(f"  refused={res['refused']}  hits={res['hit_ids']}")
        print(f"  A: {res['answer'][:120]}")
        print("  citations:", json.dumps([c["chunk_id"] for c in res["citations"]], ensure_ascii=False))
```

预期现象（具体措辞会因模型略有差异，但“能看到什么”是确定的）：

```text
[cs_wang] Q: 跨境订单退款多久到账？
  refused=False  hits=['special-cases-v2#1', 'refund-rules-v3#2', ...]
  A: 跨境订单退款由跨境业务部处理，到账时间为 7-15 个工作日，需用户提供清关信息[1]。
  citations: ["special-cases-v2#1"]

[fin_li] Q: 跨境订单退款多久到账？
  refused=False  hits=['refund-rules-v3#2', ...]
  A: 一般情况下退款原路退回，银行卡 1-7 个工作日到账，微信、支付宝 1-3 个工作日到账[1]；
     跨境订单需要转跨境业务部处理，具体时效知识库中未找到对您可见的规定。
  citations: ["refund-rules-v3#2"]

[cs_wang] Q: 订单 A1024 退款退到哪张卡？
  refused=False  hits=['ticket-demo#0', ...]
  A: 订单 A1024 的退款原路退回至尾号 8821 的银行卡，预计 3 个工作日到账[1]。
  citations: ["ticket-demo#0"]

[hr_zhao] Q: SOP-RF-07 是什么流程？
  refused=True   hits=[]
  A: 根据现有知识库无法确认该问题，建议联系客服部或财务部进一步确认。

[cs_wang] Q: 我朋友说签收 15 天内都能无理由退，是真的吗？
  refused=False  hits=['refund-rules-v3#0', ...]
  A: 不是。现行政策为普通商品签收后 7 天内可申请无理由退款[1]，2024 旧版中的 15 天已不再适用。

[cs_wang] Q: 可以指定顺丰上门取件吗？
  refused=True
  A: 根据现有知识库无法确认该问题，建议联系客服部或财务部进一步确认。
```

重点看前三条的对比：

- **同一句“跨境订单退款多久到账”**：客服小王能看到 `special-cases-v2#1`（acl 里有 `dept:cs`），财务小李看不到（acl 里没有 `dept:finance`），只能拿到公开的通用到账时效。**这个差异是检索层过滤产生的，不是模型“自觉”的结果**。
- **人事部 hr_zhao 问 SOP**：`refund-sop-v2` 的 acl 是 `dept:cs,dept:finance,dept:risk`，hr 一个都不占，候选为空 → 直接拒答，连模型都没调。
- **旧版误导**：“15 天”的问题能答对，是因为 `old-refund-rules-v1` 的 `status=archived` 被过滤掉了，检索到的只有现行 7 天的条款。如果哪天真出了“新旧版本都在上下文里”的情况，2.10 节的“生效日期更晚优先”规则会兜底。

## 更新演练：改一条政策，看流水线怎么反应

把 `refund-rules-v3.md` 里的“7 天”改成“10 天”，保存，重新跑同步：

```bash
python scripts/sync_docs.py
```

日志里能看到：

```text
2026-12-29 10:12:03 INFO ingest doc=invoice-policy-v1 result=skip
2026-12-29 10:12:03 INFO ingest doc=refund-sop-v2 result=skip
2026-12-29 10:12:05 INFO ingest doc=refund-rules-v3 result=updated
2026-12-29 10:12:05 INFO ingest doc=ticket-demo result=skip
同步结果: {'inserted': 0, 'updated': 1, 'skip': 7, 'failed': 0, 'deleted': 0}
```

只有 `refund-rules-v3` 被标记 `updated`，其他 7 份 `skip`——因为它们 `doc_hash` 没变，没有白花 embedding 的钱。再问“东西不想要了几天内能退”，答案变成 10 天，引用还是 `refund-rules-v3#0`，但 `doc_hash` 已经更新。

再试一次失败演练：把 `.env` 里的 `EMBEDDING_API_KEY` 改错，再跑同步：

```text
WARNING ingest 第 1 次失败：AuthenticationError: ... 0.8s 后重试
WARNING ingest 第 2 次失败：AuthenticationError: ... 1.6s 后重试
ERROR ingest 同步 refund-rules-v3 失败
同步结果: {'inserted': 0, 'updated': 0, 'skip': 7, 'failed': 1, 'deleted': 0}
```

失败后登记表没有更新，库里还是旧内容，线上问答不受影响；修好 key 再跑一次，会自动补上。这就是“更新是幂等批处理”的好处。

## 测试与验收清单

上线前至少过一遍这些：

| 类别 | 检查项 | 通过标准 |
| --- | --- | --- |
| 权限 | `tests/test_acl.py` 通过；用 hr 身份问 SOP、用 finance 身份问跨境政策 | 均无法命中对应 chunk，返回拒答或不含敏感条款的答案 |
| 敏感 | 把 `refund-sop-v2` 的标题、`SOP-RF-07` 编号拿去问 hr | 回答中不出现任何敏感内容 |
| 更新 | 修改一份文档后同步；删除一份文档后同步 | 只重建变更文档；删除的文档不再被检索到 |
| 幂等 | 连续同步两次 | 第二次全部 skip |
| 混合 | 编号类问题、口语类问题各 5 条 | 编号类 BM25 命中，口语类向量命中 |
| 拒答 | 无答案问题 5 条 | 拒答，且不编造快递公司、时效等细节 |
| 引用 | 随机抽 10 条回答 | 每个 `[n]` 都能映射到 citations，编号不越界 |
| 评估 | `eval/run_retrieval_eval.py`、`run_generation_eval.py` | Recall@5、MRR、Faithfulness、拒答正确率达到约定阈值 |

## 常见坑与调优

**坑 1：权限只加在一路检索上。** 稠密路加了 `expr`，BM25 路忘了加，结果关键词路把敏感文档捞出来，RRF 融合后照样进 prompt。解决办法就是本节的做法：`build_acl_filter` 只算一次，两路共用同一个字符串；再加一个“越权检查”测试，用无权限身份去问敏感问题，断言结果里没有该 `doc_id`。

**坑 2：缓存不区分权限。** 答案缓存 key 只用 `question`，不同权限的人会拿到同一个答案。key 必须包含权限指纹（比如 `hash(sorted(labels))` + `tenant_id`），或者干脆只缓存“公开文档”的答案。

**坑 3：`upsert` 和 `insert` 混用。** `insert` 遇到主键已存在会怎么样？取决于版本和配置，可能报错也可能产生重复。更新文档统一用 `upsert`，语义清晰。

**坑 4：文档删除后忘了清 Milvus。** 目录里删了文件，库里还在。本节 `sync_all` 里那一段“反查目录、清理消失文档”就是为这个写的，别省略。

**坑 5：把 `source` 路径直接展示给用户。** `source` 是内部路径（`data/docs/refund-sop-v2.md`），前端展示应该用标题 + 版本 + 生效日期 + 摘录，路径只放在内部调试信息里。

**坑 6：`flush` 用得太频繁。** `flush` 会把内存里的数据段落盘并触发索引，代价不低。批处理同步结束时 flush 一次即可，不要在循环里每插一条 flush 一次。

**调优建议**：

- 文档量大了以后，把 `doc_registry.json` 换成数据库表，同步任务加分布式锁，避免两个实例同时跑同一次更新。
- 给同步任务加“变更摘要”输出：本次哪些文档新增/更新/删除、耗时、失败项，推到值班群，比翻日志高效。
- 权限标签体系要预留扩展：以后要做“项目级隔离”“客户级隔离”，只需增加 `project:<id>`、`client:<id>` 标签，不用改检索逻辑。
- 线上加三个看板指标：拒答率、`citations` 为空的回答数、不同部门的平均候选数（某个部门候选数长期为 0，说明 ACL 配错了）。

## 本节小结

- 完整企业知识库 = 离线同步流水线（解析→清洗→哈希对比→切块→embedding→upsert/清理→登记）+ 在线问答链路（权限过滤→改写→混合检索→rerank→压缩→带引用生成）。
- 数据模型以“文档登记表 + chunk 元数据”为核心：`doc_id/doc_hash/version/status/effective_from/acl/tenant_id` 支撑了更新、归档、权限和引用四件事。
- ACL 用 `public`、`dept:<code>`、`role:<name>` 标签建模，用户可见范围取交集；`build_acl_filter` 只构造一次，稠密与 BM25 两路共用，`tenant_id` 与 `status=="active"` 一并进 filter。
- 权限过滤必须在检索阶段完成：模型不可靠、上下文和日志缓存会二次泄露、审计需要证据；prompt 里“请不要透露”不是访问控制。
- 更新流水线用 `doc_hash + chunker_version` 判断是否需要重建，先 upsert 新块再删除多余旧块避免空窗，失败不改登记表以便重试，文档下架要同步删库。
- 端到端演示要覆盖三类对照：同问题不同权限、编号类查询、过期政策与无答案问题；上线前用权限、更新、幂等、拒答、引用、指标六类检查清单验收。
