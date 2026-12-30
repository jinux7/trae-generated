# 6.6 Agent 记忆更新与遗忘：去重、冲突修正和删除
> 第 6 章 · Agent Memory、会话恢复与 Agentic RAG

到 6.5 为止，咱们已经能把对话里的信息抽成一条条记忆了。但先别急着高兴——**存进去容易，存对很难**。

想象你的面试教练已经跑了一个月，用户小林身上发生了这些事：

1. 两周前他说目标岗位是「后端开发」，今天说「算了，我改投算法岗了」；
2. 上次记了「SQL 联合索引薄弱」，这次复测他答得挺完整；
3. 他昨天说「上海」，今天说「我准备去杭州了」；
4. 他翻了翻记忆，说：「把我之前提过的离职原因删掉，我不想留这个。」

如果你的处理方式是「抽到就 `put`，key 不重复」——不好意思，这四件事你一件都处理不对：

- 旧岗位和算法岗两条同在，下次开场 prompt 里两个都注入，模型要么精分，要么随机挑一个；
- SQL 薄弱一直被记住，他已经不薄弱了，你还天天给人出索引题；
- 两个城市并存；
- 删除？哪来的删除，store 只增不减。

这就是这一节的主题：**记忆的更新、冲突处理与遗忘**。说白了，就是给记忆系统装上「新陈代谢」。

## 冲突有哪几种

别一上来就写代码，先把「冲突」分类。不同类型的冲突，处理策略不一样：

| 冲突类型 | 例子 | 正确策略 |
| --- | --- | --- |
| **值冲突（改主意）** | 目标岗位：后端 → 算法；城市：上海 → 杭州 | 新值覆盖，旧值标 `superseded` 保留审计；画像同步更新 |
| **程度变化（变好/变差）** | SQL 索引从 4 分提到 8 分 | 不直接删，更新内容或追加证据；标记「已改善/待巩固」，复测确认后再降权 |
| **表述重复** | 「答案先给结论」和「先结论再展开」 | 相似度去重，合并为一条，取更高置信度和更完整的 evidence |
| **错误记忆（用户纠正）** | 「我说过我不面算法岗」 | 立即覆盖 + 写一条 `correction` 记忆，避免下次再错 |
| **来源冲突** | 模型猜的「不熟分布式」 vs 用户说「还行」 | 用户陈述优先，模型推断降为 `superseded` 或低置信度 |
| **时效过期** | 「下周面试」过了两个月 | 带 `expires_at`，到期归档（`expired`），不再参与召回 |
| **重复会话证据** | 同一薄弱点在三场面试都被提到 | 不新增三条，合并 evidence 列表，提升 importance |

看清了吧，**「冲突」不一定意味着「旧的就错了」**。很多时候它是时间演进：值冲突要覆盖，程度变化要保留证据链条。你处理的方式决定了这个系统是「越用越准」还是「越用越乱」。

## 写入决策：add / update / skip / supersede

把决策过程画出来：

```text
候选记忆 c（带 type、key、content、confidence）
        │
        ▼
 ① 同用户、active 记忆里，有相同 key 吗？
        │
   ┌────┴─────────────────────────────┐
   │有                                 │没有
   ▼                                   ▼
 内容几乎一样（相似度 ≥ 0.9）？      ② 同 type、内容高度相似（≥ 0.72）的记忆？
   │                                   │
 ┌─┴────┐                        ┌─────┴──────┐
 │是    │否                      │是          │否
 ▼      ▼                        ▼            ▼
 skip   supersede               merge        add
 仅刷新  旧→superseded          合并证据     直接写入
 时间戳  新→active             取高置信度   （若是画像字段则同步 profile）
         写 supersedes 指针     提升重要度
```

三种处理动作对应三种数据变化：

- **add**：`put` 新条目；如果 key 属于画像同步字段（`goal:target_role`、`goal:target_city`、`preference:answer_style`），同步改 `UserProfile`；
- **supersede**：旧条目 `status="superseded"`，新条目 `supersedes=旧id`；两条都留着，谁也不丢；
- **skip / merge**：不新增条目，只刷新被命中的那一条。

再强调一个字段：**`status` 是召回和列表的开关**。6.6 之后所有的读取路径，比如 `list_active()`、召回（6.7）、画像渲染（6.10），默认只认 `active`。`superseded` / `deleted` / `expired` 只出现在审计、排查和「我记过啥」的管理页里。

## 相似度怎么算

去重需要一个「像不像」的度量。生产环境当然可以用 embedding 余弦相似度，但这里咱们用一个零依赖、可离线运行、对中文短句还挺好用的办法：**字符二元组（bigram）的 Jaccard 相似度**。

```text
A = "联合索引最左前缀顺序总是记反"
bigrams(A) = {联合, 合索, 索引, 引最, 最左, 左前, 前缀, 缀顺, 顺序, 序总, 总是, 是记, 记反}

B = "联合索引最左前缀顺序老是记反"
bigrams(B) = {联合, 合索, 索引, 引最, 最左, 左前, 前缀, 缀顺, 顺序, 序老, 老是, 是记, 记反}

Jaccard = 交集 11 / 并集 15 ≈ 0.73
```

两个缺点也要知道：**同义不同词**（「上海」和「沪」）它认不出来，**字面像意思不同**（「不能命中」和「能命中」）它会误判。所以它是「够用的第一版」，不要当真理。调阈值时拿你的真实数据跑一跑：阈值 0.65 太松会把「索引」和「索引下推」合并，0.85 太紧又去不了重，我一般从 0.72 起步。

PS：等你要上量了，把 `similarity()` 换成 embedding 余弦，接口不变，其余逻辑一行都不用改——这就是把相似度单独写成函数的好处。

## `MemoryManager` 实现

把上面所有决策收进一个类，6.10 的项目直接用它。文件名 `memory_manager.py`。

```python
# memory_manager.py
from __future__ import annotations

import hashlib
import math
import re
from datetime import datetime, timezone
from typing import Literal

from models import MemoryItem, UserProfile, utc_now

APP = "interview_coach"

# 需要同步到 UserProfile 字段的 key
PROFILE_SYNC_KEYS = {
    "goal:target_role": "target_role",
    "goal:target_city": "target_city",
    "preference:answer_style": "answer_style",
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _parse(ts: str | None) -> datetime:
    return datetime.fromisoformat(ts) if ts else _now()


def _bigrams(text: str) -> set[str]:
    t = re.sub(r"\s+", "", text or "")
    return {t[i:i + 2] for i in range(len(t) - 1)} if len(t) > 1 else ({t} if t else set())


def similarity(a: str, b: str) -> float:
    """字符 bigram Jaccard，0~1。"""
    sa, sb = _bigrams(a), _bigrams(b)
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / len(sa | sb)


class MemoryManager:
    def __init__(self, store, app: str = APP, dedupe_threshold: float = 0.72, max_active: int = 200):
        self.store = store
        self.app = app
        self.dedupe_threshold = dedupe_threshold
        self.max_active = max_active

    # ---------- namespace ----------
    def _mem_ns(self, user_id: str): return (self.app, user_id, "memories")
    def _profile_ns(self, user_id: str): return (self.app, user_id, "profile")
    def _audit_ns(self, user_id: str): return (self.app, user_id, "audit")

    # ---------- 读 ----------
    def list_items(self, user_id: str, include_inactive: bool = False) -> list[MemoryItem]:
        items = self.store.search(self._mem_ns(user_id), limit=self.max_active * 2)
        out = [MemoryItem(**it.value) for it in items]
        if not include_inactive:
            out = [m for m in out if m.status == "active"]
        return sorted(out, key=lambda m: m.updated_at, reverse=True)

    def get_profile(self, user_id: str) -> UserProfile:
        it = self.store.get(self._profile_ns(user_id), "profile")
        return UserProfile(**it.value) if it else UserProfile(user_id=user_id)

    def _save(self, item: MemoryItem) -> None:
        item.updated_at = utc_now()
        self.store.put(self._mem_ns(item.user_id), item.id, item.model_dump())

    # ---------- 画像同步 ----------
    def _sync_profile(self, item: MemoryItem) -> None:
        field = PROFILE_SYNC_KEYS.get(item.key)
        if not field:
            return
        profile = self.get_profile(item.user_id)
        if field == "answer_style":
            profile.preferences["answer_style"] = item.content
        else:
            setattr(profile, field, item.content)
        if item.type == "weakness" and item.tags:
            profile.weak_tags = sorted(set(profile.weak_tags) | set(item.tags))
        profile.updated_at = utc_now()
        self.store.put(self._profile_ns(item.user_id), "profile", profile.model_dump())

    # ---------- 写入决策 ----------
    def add(self, item: MemoryItem) -> tuple[str, MemoryItem]:
        """返回 (action, 实际生效的条目)。action ∈ added / superseded / merged / skipped。"""
        actives = self.list_items(item.user_id)

        same_key = [m for m in actives if m.key == item.key]
        if same_key:
            old = same_key[0]
            if old.type == item.type and similarity(old.content, item.content) >= 0.9:
                old.confidence = max(old.confidence, item.confidence)
                old.evidence = item.evidence or old.evidence
                old.importance = max(old.importance, item.importance)
                self._save(old)
                return "skipped", old
            old.status = "superseded"
            self._save(old)
            item.supersedes = old.id
            self._save(item)
            self._sync_profile(item)
            return "superseded", item

        for m in actives:
            if m.type == item.type and similarity(m.content, item.content) >= self.dedupe_threshold:
                if item.confidence > m.confidence:
                    m.content = item.content
                    m.evidence = item.evidence or m.evidence
                    m.confidence = item.confidence
                m.importance = max(m.importance, item.importance)
                m.tags = sorted(set(m.tags) | set(item.tags))
                self._save(m)
                return "merged", m

        self._save(item)
        self._sync_profile(item)
        return "added", item

    # ---------- 用户纠错 ----------
    def correct(self, user_id: str, key: str, new_content: str,
                evidence: str = "", session_id: str | None = None) -> MemoryItem:
        actives = self.list_items(user_id)
        olds = [m for m in actives if m.key == key]
        seed = f"{user_id}|{key}|{new_content}|{utc_now()}"
        new_item = MemoryItem(
            id="m_" + hashlib.sha1(seed.encode()).hexdigest()[:10],
            user_id=user_id, type=(olds[0].type if olds else "fact"),
            key=key, content=new_content, confidence=1.0, importance=5,
            source="user_correction", session_id=session_id, evidence=evidence,
            supersedes=(olds[0].id if olds else None),
        )
        for old in olds:
            old.status = "superseded"
            self._save(old)
        self._save(new_item)
        self._sync_profile(new_item)

        old_text = olds[0].content if olds else "无"
        corr = MemoryItem(
            id="m_" + hashlib.sha1((seed + "|corr").encode()).hexdigest()[:10],
            user_id=user_id, type="correction", key=f"correction:{key}",
            content=f"用户于 {utc_now()[:10]} 纠正：{key} 应为「{new_content}」（原记录：{old_text}）",
            confidence=1.0, importance=5, source="user_correction",
            session_id=session_id, evidence=evidence,
        )
        self._save(corr)
        return new_item

    # ---------- 遗忘 ----------
    def forget(self, user_id: str, memory_id: str | None = None, key: str | None = None,
               mode: Literal["soft", "hard"] = "soft") -> int:
        if not memory_id and not key:
            raise ValueError("memory_id 和 key 至少给一个")
        targets = [
            m for m in self.list_items(user_id, include_inactive=True)
            if (memory_id and m.id == memory_id) or (key and m.key == key)
        ]
        for m in targets:
            if mode == "hard":
                self.store.delete(self._mem_ns(user_id), m.id)
                self.store.put(self._audit_ns(user_id), f"del_{m.id}", {
                    "action": "hard_delete", "key": m.key, "deleted_at": utc_now(),
                    "content_sha256_16": hashlib.sha256(m.content.encode()).hexdigest()[:16],
                })          # 审计只留哈希与时间，不留正文
            else:
                m.status = "deleted"
                self._save(m)

        # 画像是指向记忆的物化视图：删了记忆，画像字段也得清
        for m in targets:
            field = PROFILE_SYNC_KEYS.get(m.key)
            if field:
                profile = self.get_profile(user_id)
                if field == "answer_style":
                    profile.preferences.pop("answer_style", None)
                else:
                    setattr(profile, field, None)
                profile.updated_at = utc_now()
                self.store.put(self._profile_ns(user_id), "profile", profile.model_dump())
        return len(targets)

    def purge_deleted(self, user_id: str, older_than_days: int = 30) -> int:
        """软删除满 N 天后物理清除。"""
        removed = 0
        cutoff = _now().timestamp() - older_than_days * 86400
        for m in self.list_items(user_id, include_inactive=True):
            if m.status == "deleted" and _parse(m.updated_at).timestamp() < cutoff:
                self.store.delete(self._mem_ns(user_id), m.id)
                removed += 1
        return removed

    # ---------- 过期与衰减 ----------
    def purge_expired(self, user_id: str) -> list[str]:
        expired_ids = []
        for m in self.list_items(user_id):
            if m.expires_at and _parse(m.expires_at) <= _now():
                m.status = "expired"
                self._save(m)
                expired_ids.append(m.id)
        return expired_ids

    def effective_confidence(self, item: MemoryItem, half_life_days: float = 60.0) -> float:
        """置信度随时间衰减：每过 half_life_days 减半；重要度高的衰减慢一点。"""
        age_days = max(0.0, (_now() - _parse(item.updated_at)).total_seconds() / 86400)
        decayed = item.confidence * (0.5 ** (age_days / half_life_days))
        return round(min(1.0, decayed * (0.8 + 0.05 * item.importance)), 3)

    def enforce_capacity(self, user_id: str) -> list[str]:
        """active 超过上限时，按 重要度×0.4 + 衰减后置信度×0.6 从低到高归档。"""
        actives = self.list_items(user_id)
        if len(actives) <= self.max_active:
            return []
        def score(m: MemoryItem) -> float:
            return m.importance / 5 * 0.4 + self.effective_confidence(m) * 0.6
        actives.sort(key=score)
        archived = []
        for m in actives[: len(actives) - self.max_active]:
            m.status = "expired"
            self._save(m)
            archived.append(m.id)
        return archived
```

这段代码里有几个设计点，值得你停下来多想两秒：

- **旧值不删，只标 `superseded`**。用户改主意了，你改的是「当前值」，但「他 11 月还想面后端」是有用的历史信息（可能还会改回来，也可能用于复盘）。真要删，走 `forget`。
- **画像和记忆要同步**：`_sync_profile` 在 add / supersede / correct 时同步 `UserProfile`；`forget` 时反向清理画像字段。少了一半，就会出现「记忆里是算法岗，画像里还是后端」的精分现场。
- **`correction` 单独成条**：用户纠错时，除了新值，还写一条 `correction:xxx` 记忆。它的作用是给模型「打预防针」——召回时优先带上它，system prompt 里就可以说「注意：用户曾纠正过 XXX，不要再用旧说法」。
- **硬删除的审计只留哈希**：合规要「能证明删过」，又不能再留内容。留 `key + 时间 + 内容哈希前 16 位` 就够了，哈希不可逆，不算个人信息。

## 测试用例

给 `MemoryManager` 写一组不依赖模型的单元测试，文件名 `test_memory_manager.py`。用 `python test_memory_manager.py` 或 `pytest` 都能跑。

```python
# test_memory_manager.py
import hashlib
from datetime import datetime, timedelta, timezone

from langgraph.store.memory import InMemoryStore

from memory_manager import MemoryManager, similarity
from models import MemoryItem, utc_now


def make(uid="u_1001", **kw):
    base = dict(id="m_" + hashlib.sha1(repr(kw).encode()).hexdigest()[:8], user_id=uid,
                type="preference", key="preference:answer_style", content="先结论后展开",
                confidence=0.85, importance=4)
    base.update(kw)
    return MemoryItem(**base)


def fresh():
    store = InMemoryStore()
    return MemoryManager(store), store


def test_duplicate_skipped():
    mm, _ = fresh()
    a1, first = mm.add(make())
    a2, item = mm.add(make(id="m_dup"))          # 同 key、同 type、内容一致
    assert a1 == "added"
    assert a2 == "skipped", a2
    assert item.id == first.id
    assert len(mm.list_items("u_1001")) == 1


def test_same_key_superseded_and_profile_synced():
    mm, _ = fresh()
    mm.add(make(type="goal", key="goal:target_role", content="后端开发", importance=5))
    action, new = mm.add(make(id="m_new", type="goal", key="goal:target_role", content="算法工程师"))
    assert action == "superseded"
    actives = mm.list_items("u_1001")
    assert len(actives) == 1 and actives[0].content == "算法工程师"
    assert len(mm.list_items("u_1001", include_inactive=True)) == 2   # 旧的还在，标 superseded
    assert mm.get_profile("u_1001").target_role == "算法工程师"


def test_similar_content_merged():
    mm, _ = fresh()
    c1 = "联合索引最左前缀顺序总是记反"
    c2 = "联合索引最左前缀顺序老是记反"
    assert similarity(c1, c2) >= 0.72
    mm.add(make(type="weakness", key="weakness:sql_index", content=c1, confidence=0.8, tags=["sql_index"]))
    action, merged = mm.add(make(id="m_sim", type="weakness", key="weakness:joint_index",
                                 content=c2, confidence=0.9, tags=["database"]))
    assert action == "merged", action
    actives = mm.list_items("u_1001")
    assert len(actives) == 1
    assert actives[0].content == c2 and actives[0].confidence == 0.9
    assert "database" in actives[0].tags and "sql_index" in actives[0].tags


def test_user_correction():
    mm, _ = fresh()
    mm.add(make(type="goal", key="goal:target_role", content="算法工程师"))
    new = mm.correct("u_1001", "goal:target_role", "后端开发", evidence="我投的是后端开发岗")
    actives = mm.list_items("u_1001")
    assert new.content == "后端开发"
    assert any(m.type == "correction" for m in actives)
    assert mm.get_profile("u_1001").target_role == "后端开发"
    # 原记录被 superseded，不再出现在 active 里
    old = [m for m in mm.list_items("u_1001", include_inactive=True)
           if m.content == "算法工程师"][0]
    assert old.status == "superseded"


def test_soft_then_hard_forget_clears_profile():
    mm, store = fresh()
    mm.add(make(type="goal", key="goal:target_city", content="上海", id="m_city"))
    assert mm.forget("u_1001", key="goal:target_city") == 1
    assert mm.list_items("u_1001") == []
    assert mm.get_profile("u_1001").target_city is None
    assert len(mm.list_items("u_1001", include_inactive=True)) == 1

    # 再硬删一次（含已删除的），审计只留哈希
    mm.forget("u_1001", key="goal:target_city", mode="hard")
    assert mm.list_items("u_1001", include_inactive=True) == []
    audit = store.search(("interview_coach", "u_1001", "audit"))
    assert len(audit) == 1 and "content_sha256_16" in audit[0].value
    assert "上海" not in str(audit[0].value)


def test_expire_and_decay():
    mm, store = fresh()
    past = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(timespec="seconds")
    old = (datetime.now(timezone.utc) - timedelta(days=120)).isoformat(timespec="seconds")
    mm.add(make(id="m_exp", key="fact:interview_date", type="fact",
                content="1 月 15 日面试", expires_at=past))
    mm.add(make(id="m_old", key="weakness:redis_persist", type="weakness",
                content="RDB 和 AOF 总是混", confidence=0.9, importance=3))

    # _save 会把 updated_at 刷成当前时间，这里直接改 store 里的值来模拟「120 天没被碰过」
    ns = ("interview_coach", "u_1001", "memories")
    raw = store.get(ns, "m_old").value
    raw["updated_at"] = old
    store.put(ns, "m_old", raw)

    by_id = {m.id: m for m in mm.list_items("u_1001")}
    assert mm.effective_confidence(by_id["m_exp"]) > 0.75
    assert mm.effective_confidence(by_id["m_old"]) < 0.45      # 衰减后明显下降

    expired = mm.purge_expired("u_1001")
    assert expired == ["m_exp"]
    assert all(m.id != "m_exp" for m in mm.list_items("u_1001"))
    assert any(m.status == "expired" for m in mm.list_items("u_1001", include_inactive=True))


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    for t in tests:
        t()
        print("PASS", t.__name__)
    print(f"\n{len(tests)} passed")
```

预期输出：

```text
PASS test_duplicate_skipped
PASS test_expire_and_decay
PASS test_same_key_superseded_and_profile_synced
PASS test_similar_content_merged
PASS test_soft_then_hard_forget_clears_profile
PASS test_user_correction

6 passed
```

PS：`test_duplicate_skipped` 能 skip，是因为两条内容一字不差（相似度 1.0）。如果第二次抽出来的是「先结论再展开，别绕弯子」这种改写，bigram Jaccard 只有 0.5 出头，够不到同 key 的 0.9 阈值，就会被判成 supersede——旧的那条被标掉，新的一条生效，结果也不算坏，只是多了个版本。想让同义改写也走 skip，把阈值降到 0.6 左右，或者换成 embedding 相似度；这也说明阈值一定要在你的真实数据上调。

## 删除：用户要求「忘掉」时怎么办

这一块单独拎出来讲，因为它既是技术问题，也是合规问题。《个人信息保护法》《GDPR》里的「删除权 / 被遗忘权」，落到系统上就是几个具体动作：

1. **软删除优先**：默认 `status="deleted"`，召回、画像渲染、记忆列表统统过滤掉。留 30 天用于「误删恢复」，之后 `purge_deleted` 物理清除；
2. **用户明确要求删除 → 直接硬删除**：读不到、搜不到、恢复不了；
3. **级联清理**：记忆不是孤岛。删掉「离职原因」这条记忆，还得检查：
   - `UserProfile` 对应字段是否清了（`forget` 已处理）；
   - `sessions` 里的 `summary`、`report` 是否原样摘抄了这句话——如果会，要么用相同文本去摘要里做替换，要么重新生成该场摘要；
   - 审计日志只留哈希，不留正文（上面代码已经这么做）；
   - 有向量索引的话，确认 `delete` 把索引也删了（`PostgresStore.delete` 会一并处理，自建向量库要自己删）。
4. **给用户查询入口**：「你记得我哪些事」应该是用户可见、可逐条删除的。这个功能在面试教练里就挺加分——用户能看到记忆，信任感完全不同。

```python
# 级联清理的骨架（6.10 会接到项目里）
def forget_with_cascade(mm: MemoryManager, user_id: str, key: str, phrase: str | None = None):
    n = mm.forget(user_id, key=key, mode="hard")
    if phrase:
        # 会话记录里的摘要/报告，用同一短语做兜底替换
        sessions_ns = (mm.app, user_id, "sessions")
        for it in mm.store.search(sessions_ns, limit=100):
            v = it.value
            changed = False
            for field in ("summary", "report"):
                if v.get(field) and phrase in v[field]:
                    v[field] = v[field].replace(phrase, "[用户已要求删除]")
                    changed = True
            if changed:
                mm.store.put(sessions_ns, it.key, v)
    return n
```

## 遗忘的另外三种形态

除了用户主动要求，遗忘还可以更主动、更自然：

- **过期归档**：有保质期的记忆（面试日期、某次截止时间）写入时带 `expires_at`；`purge_expired` 到期把 `status` 改成 `expired`，不再召回。这比「靠模型自己判断这个信息过期了没」靠谱得多。
- **置信度衰减**：长期没被验证、没被使用的记忆，权重自然下降。公式很简单：`effective_confidence = base × 0.5^(age_days / half_life)`，再按重要度微调。**注意别自动提权**——「被召回一次就给它加分」会形成自我强化的闭环，一条偶然被用到的错误记忆会越用越「可信」。
- **容量淘汰**：每个用户的 active 记忆设上限（比如 200 条），超了按 `重要度 × 0.4 + 衰减后置信度 × 0.6` 从低到高归档。这是防止记忆无限膨胀的最后一道闸。

## 常见坑

- **直接 `put` 覆盖，不留旧值**：看起来干净，但用户哪天说「我改回来了」，你没法解释历史；审计和纠错审计也都没了。覆盖要标 `superseded`，不是物理替换。
- **只改记忆不同步画像**：开场 prompt 读的是 `UserProfile`，结果用户改了岗位，教练还是按旧岗位出题。写入路径统一走 `MemoryManager`，别绕过它直接 `store.put`。
- **删除只删了 `memories`**：profile、session summary、向量索引里还有。要做级联。
- **把「弱项已改善」当成删除**：直接删掉就无法在复测里对比「上次 4 分、这次 8 分」。做法是更新内容和证据、调整重要度，等复测确认再降权或标 `improved`（6.11 会实现）。
- **相似度阈值太松或太紧**：太松（0.5）会把「索引失效」和「索引下推」合并成一条；太紧（0.9）同义改写全过不去。从 0.72 起，用真实数据调。
- **衰减公式里乘了重要度但没上限**：算出来超过 1 就很难排序。`min(1.0, ...)` 兜一下。
- **审计日志留了原文**：「已删除」的表里还躺着一行「离职原因：和领导冲突」，等于没删。只留哈希。
- **忘记跨用户隔离**：`forget(user_id, key)` 必须带 `user_id`，别写出一个全局按 key 删的方法，迟早出事。

## 本节小结

- 冲突分六类：值冲突覆盖、程度变化保留证据、表述重复合并、错误纠正立刻改、来源冲突以用户为准、时效过期归档。不同冲突不同策略，不能一律删旧。
- 写入决策是 `add / superseded / merged / skipped` 四选一：同 key 看内容是否几乎相同，不同 key 看同 type 的内容相似度；画像同步字段（`goal:target_role`、`goal:target_city`、`preference:answer_style`）在 add/supersede/correct 时同步 `UserProfile`，删除时反向清理。
- 相似度先用零依赖的字符 bigram Jaccard（阈值约 0.72），接口独立写好，未来换 embedding 只改一个函数。
- `MemoryManager` 提供 `add / correct / forget / purge_deleted / purge_expired / effective_confidence / enforce_capacity`；旧值标 `superseded` 留审计，用户纠错写 `correction` 记忆，硬删除审计只留哈希。
- 遗忘四种形态：软删除→硬删除（含级联清理摘要与画像）、TTL 过期归档、置信度随时间的半衰衰减（不要自动提权）、容量淘汰；6 个单元测试覆盖了去重、覆盖、合并、纠错、删除、过期。
