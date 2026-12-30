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

再强调一个字段：**`status` 是召回和列表的开关**。6.6 之后所有的读取路径，比如 `listItems()`、召回（6.7）、画像渲染（6.10），默认只认 `active`。`superseded` / `deleted` / `expired` 只出现在审计、排查和「我记过啥」的管理页里。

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

把上面所有决策收进一个类，6.10 的项目直接用它。文件名 `memory-manager.ts`。

```ts
// memory-manager.ts
import { createHash } from "node:crypto";

import type { BaseStore } from "@langchain/langgraph";

import {
  MemoryItemSchema,
  UserProfileSchema,
  utcNow,
  type MemoryItem,
  type UserProfile,
} from "./models";

export const APP = "interview_coach";

// 需要同步到 UserProfile 字段的 key
type ProfileSyncField = "target_role" | "target_city" | "answer_style";

const PROFILE_SYNC_KEYS: Record<string, ProfileSyncField> = {
  "goal:target_role": "target_role",
  "goal:target_city": "target_city",
  "preference:answer_style": "answer_style",
};

const DAY_MS = 86_400_000;

function bigrams(text: string): Set<string> {
  const t = (text ?? "").replace(/\s+/g, "");
  if (t.length > 1) {
    return new Set(Array.from({ length: t.length - 1 }, (_, i) => t.slice(i, i + 2)));
  }
  return new Set(t ? [t] : []);
}

/** 字符 bigram Jaccard，0~1。 */
export function similarity(a: string, b: string): number {
  const sa = bigrams(a);
  const sb = bigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const g of sa) if (sb.has(g)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

export type WriteAction = "added" | "superseded" | "merged" | "skipped";

export class MemoryManager {
  readonly store: BaseStore;
  readonly app: string;
  readonly dedupeThreshold: number;
  readonly maxActive: number;

  constructor(
    store: BaseStore,
    opts: { app?: string; dedupeThreshold?: number; maxActive?: number } = {},
  ) {
    this.store = store;
    this.app = opts.app ?? APP;
    this.dedupeThreshold = opts.dedupeThreshold ?? 0.72;
    this.maxActive = opts.maxActive ?? 200;
  }

  // ---------- namespace ----------
  private memNs(userId: string): string[] {
    return [this.app, userId, "memories"];
  }
  private profileNs(userId: string): string[] {
    return [this.app, userId, "profile"];
  }
  private auditNs(userId: string): string[] {
    return [this.app, userId, "audit"];
  }

  // ---------- 读 ----------
  async listItems(userId: string, includeInactive = false): Promise<MemoryItem[]> {
    const items = await this.store.search(this.memNs(userId), { limit: this.maxActive * 2 });
    let out = items.map((it) => MemoryItemSchema.parse(it.value));
    if (!includeInactive) {
      out = out.filter((m) => m.status === "active");
    }
    // updated_at 是 ISO 字符串，直接按字典序倒排即可
    return out.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
  }

  async getProfile(userId: string): Promise<UserProfile> {
    const it = await this.store.get(this.profileNs(userId), "profile");
    return it ? UserProfileSchema.parse(it.value) : UserProfileSchema.parse({ user_id: userId });
  }

  private async save(item: MemoryItem): Promise<void> {
    item.updated_at = utcNow();
    await this.store.put(this.memNs(item.user_id), item.id, item);
  }

  // ---------- 画像同步 ----------
  private async syncProfile(item: MemoryItem): Promise<void> {
    const field = PROFILE_SYNC_KEYS[item.key];
    if (!field) return;
    const profile = await this.getProfile(item.user_id);
    if (field === "answer_style") {
      profile.preferences["answer_style"] = item.content;
    } else {
      profile[field] = item.content;
    }
    if (item.type === "weakness" && item.tags.length > 0) {
      profile.weak_tags = [...new Set([...profile.weak_tags, ...item.tags])].sort();
    }
    profile.updated_at = utcNow();
    await this.store.put(this.profileNs(item.user_id), "profile", profile);
  }

  // ---------- 写入决策 ----------
  /** 返回 [action, 实际生效的条目]。action ∈ added / superseded / merged / skipped。 */
  async add(item: MemoryItem): Promise<[WriteAction, MemoryItem]> {
    const actives = await this.listItems(item.user_id);

    const sameKey = actives.filter((m) => m.key === item.key);
    if (sameKey.length > 0) {
      const old = sameKey[0];
      if (old.type === item.type && similarity(old.content, item.content) >= 0.9) {
        old.confidence = Math.max(old.confidence, item.confidence);
        old.evidence = item.evidence ?? old.evidence;
        old.importance = Math.max(old.importance, item.importance);
        await this.save(old);
        return ["skipped", old];
      }
      old.status = "superseded";
      await this.save(old);
      item.supersedes = old.id;
      await this.save(item);
      await this.syncProfile(item);
      return ["superseded", item];
    }

    for (const m of actives) {
      if (m.type === item.type && similarity(m.content, item.content) >= this.dedupeThreshold) {
        if (item.confidence > m.confidence) {
          m.content = item.content;
          m.evidence = item.evidence ?? m.evidence;
          m.confidence = item.confidence;
        }
        m.importance = Math.max(m.importance, item.importance);
        m.tags = [...new Set([...m.tags, ...item.tags])].sort();
        await this.save(m);
        return ["merged", m];
      }
    }

    await this.save(item);
    await this.syncProfile(item);
    return ["added", item];
  }

  // ---------- 用户纠错 ----------
  async correct(
    userId: string,
    key: string,
    newContent: string,
    opts: { evidence?: string; sessionId?: string } = {},
  ): Promise<MemoryItem> {
    const actives = await this.listItems(userId);
    const olds = actives.filter((m) => m.key === key);
    const seed = `${userId}|${key}|${newContent}|${utcNow()}`;
    const newItem = MemoryItemSchema.parse({
      id: "m_" + createHash("sha1").update(seed, "utf8").digest("hex").slice(0, 10),
      user_id: userId,
      type: olds[0]?.type ?? "fact",
      key,
      content: newContent,
      confidence: 1.0,
      importance: 5,
      source: "user_correction",
      session_id: opts.sessionId ?? null,
      evidence: opts.evidence ?? "",
      supersedes: olds[0]?.id ?? null,
    });
    for (const old of olds) {
      old.status = "superseded";
      await this.save(old);
    }
    await this.save(newItem);
    await this.syncProfile(newItem);

    const oldText = olds.length > 0 ? olds[0].content : "无";
    const corr = MemoryItemSchema.parse({
      id: "m_" + createHash("sha1").update(seed + "|corr", "utf8").digest("hex").slice(0, 10),
      user_id: userId,
      type: "correction",
      key: `correction:${key}`,
      content: `用户于 ${utcNow().slice(0, 10)} 纠正：${key} 应为「${newContent}」（原记录：${oldText}）`,
      confidence: 1.0,
      importance: 5,
      source: "user_correction",
      session_id: opts.sessionId ?? null,
      evidence: opts.evidence ?? "",
    });
    await this.save(corr);
    return newItem;
  }

  // ---------- 遗忘 ----------
  async forget(
    userId: string,
    opts: { memoryId?: string; key?: string; mode?: "soft" | "hard" } = {},
  ): Promise<number> {
    const { memoryId, key, mode = "soft" } = opts;
    if (!memoryId && !key) {
      throw new Error("memoryId 和 key 至少给一个");
    }
    const targets = (await this.listItems(userId, true)).filter(
      (m) =>
        (memoryId !== undefined && m.id === memoryId) || (key !== undefined && m.key === key),
    );
    for (const m of targets) {
      if (mode === "hard") {
        await this.store.delete(this.memNs(userId), m.id);
        // 审计只留哈希与时间，不留正文
        await this.store.put(this.auditNs(userId), `del_${m.id}`, {
          action: "hard_delete",
          key: m.key,
          deleted_at: utcNow(),
          content_sha256_16: createHash("sha256").update(m.content, "utf8").digest("hex").slice(0, 16),
        });
      } else {
        m.status = "deleted";
        await this.save(m);
      }
    }

    // 画像是指向记忆的物化视图：删了记忆，画像字段也得清
    for (const m of targets) {
      const field = PROFILE_SYNC_KEYS[m.key];
      if (!field) continue;
      const profile = await this.getProfile(userId);
      if (field === "answer_style") {
        delete profile.preferences["answer_style"];
      } else {
        profile[field] = null;
      }
      profile.updated_at = utcNow();
      await this.store.put(this.profileNs(userId), "profile", profile);
    }
    return targets.length;
  }

  /** 软删除满 N 天后物理清除。 */
  async purgeDeleted(userId: string, olderThanDays = 30): Promise<number> {
    let removed = 0;
    const cutoff = Date.now() - olderThanDays * DAY_MS;
    for (const m of await this.listItems(userId, true)) {
      if (m.status === "deleted" && new Date(m.updated_at).getTime() < cutoff) {
        await this.store.delete(this.memNs(userId), m.id);
        removed += 1;
      }
    }
    return removed;
  }

  // ---------- 过期与衰减 ----------
  async purgeExpired(userId: string): Promise<string[]> {
    const expiredIds: string[] = [];
    for (const m of await this.listItems(userId)) {
      if (m.expires_at && new Date(m.expires_at).getTime() <= Date.now()) {
        m.status = "expired";
        await this.save(m);
        expiredIds.push(m.id);
      }
    }
    return expiredIds;
  }

  /** 置信度随时间衰减：每过 halfLifeDays 减半；重要度高的衰减慢一点。 */
  effectiveConfidence(item: MemoryItem, halfLifeDays = 60): number {
    const ageDays = Math.max(0, (Date.now() - new Date(item.updated_at).getTime()) / DAY_MS);
    const decayed = item.confidence * 0.5 ** (ageDays / halfLifeDays);
    return Math.round(Math.min(1.0, decayed * (0.8 + 0.05 * item.importance)) * 1000) / 1000;
  }

  /** active 超过上限时，按 重要度×0.4 + 衰减后置信度×0.6 从低到高归档。 */
  async enforceCapacity(userId: string): Promise<string[]> {
    const actives = await this.listItems(userId);
    if (actives.length <= this.maxActive) return [];
    const score = (m: MemoryItem) => (m.importance / 5) * 0.4 + this.effectiveConfidence(m) * 0.6;
    actives.sort((a, b) => score(a) - score(b));
    const archived: string[] = [];
    for (const m of actives.slice(0, actives.length - this.maxActive)) {
      m.status = "expired";
      await this.save(m);
      archived.push(m.id);
    }
    return archived;
  }
}
```

这段代码里有几个设计点，值得你停下来多想两秒：

- **旧值不删，只标 `superseded`**。用户改主意了，你改的是「当前值」，但「他 11 月还想面后端」是有用的历史信息（可能还会改回来，也可能用于复盘）。真要删，走 `forget`。
- **画像和记忆要同步**：`syncProfile` 在 add / supersede / correct 时同步 `UserProfile`；`forget` 时反向清理画像字段。少了一半，就会出现「记忆里是算法岗，画像里还是后端」的精分现场。
- **`correction` 单独成条**：用户纠错时，除了新值，还写一条 `correction:xxx` 记忆。它的作用是给模型「打预防针」——召回时优先带上它，system prompt 里就可以说「注意：用户曾纠正过 XXX，不要再用旧说法」。
- **硬删除的审计只留哈希**：合规要「能证明删过」，又不能再留内容。留 `key + 时间 + 内容哈希前 16 位` 就够了，哈希不可逆，不算个人信息。

## 测试用例

给 `MemoryManager` 写一组不依赖模型的单元测试，文件名 `test-memory-manager.ts`。用 `npx tsx test-memory-manager.ts` 就能直接跑（也可以交给 `node:test` 或 vitest 托管）。

```ts
// test-memory-manager.ts
import { createHash } from "node:crypto";
import assert from "node:assert/strict";

import { InMemoryStore } from "@langchain/langgraph";

import { MemoryManager, similarity } from "./memory-manager";
import { MemoryItemSchema, type MemoryItem } from "./models";

/** N 天前的 UTC 秒级时间戳，格式与 models.ts 里 utcNow() 一致。 */
function ago(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19) + "+00:00";
}

function make(kw: Partial<MemoryItem> = {}, uid = "u_1001"): MemoryItem {
  const id = "m_" + createHash("sha1").update(JSON.stringify(kw), "utf8").digest("hex").slice(0, 8);
  return MemoryItemSchema.parse({
    id,
    user_id: uid,
    type: "preference",
    key: "preference:answer_style",
    content: "先结论后展开",
    confidence: 0.85,
    importance: 4,
    ...kw, // 显式传入的字段覆盖上面的默认值
  });
}

function fresh(): [MemoryManager, InMemoryStore] {
  const store = new InMemoryStore();
  return [new MemoryManager(store), store];
}

async function test_duplicate_skipped(): Promise<void> {
  const [mm] = fresh();
  const [a1, first] = await mm.add(make());
  const [a2, item] = await mm.add(make({ id: "m_dup" })); // 同 key、同 type、内容一致
  assert.equal(a1, "added");
  assert.equal(a2, "skipped", a2);
  assert.equal(item.id, first.id);
  assert.equal((await mm.listItems("u_1001")).length, 1);
}

async function test_same_key_superseded_and_profile_synced(): Promise<void> {
  const [mm] = fresh();
  await mm.add(make({ type: "goal", key: "goal:target_role", content: "后端开发", importance: 5 }));
  const [action] = await mm.add(
    make({ id: "m_new", type: "goal", key: "goal:target_role", content: "算法工程师" }),
  );
  assert.equal(action, "superseded");
  const actives = await mm.listItems("u_1001");
  assert.ok(actives.length === 1 && actives[0].content === "算法工程师");
  assert.equal((await mm.listItems("u_1001", true)).length, 2); // 旧的还在，标 superseded
  assert.equal((await mm.getProfile("u_1001")).target_role, "算法工程师");
}

async function test_similar_content_merged(): Promise<void> {
  const [mm] = fresh();
  const c1 = "联合索引最左前缀顺序总是记反";
  const c2 = "联合索引最左前缀顺序老是记反";
  assert.ok(similarity(c1, c2) >= 0.72);
  await mm.add(make({ type: "weakness", key: "weakness:sql_index", content: c1, confidence: 0.8, tags: ["sql_index"] }));
  const [action] = await mm.add(
    make({ id: "m_sim", type: "weakness", key: "weakness:joint_index", content: c2, confidence: 0.9, tags: ["database"] }),
  );
  assert.equal(action, "merged", action);
  const actives = await mm.listItems("u_1001");
  assert.equal(actives.length, 1);
  assert.ok(actives[0].content === c2 && actives[0].confidence === 0.9);
  assert.ok(actives[0].tags.includes("database") && actives[0].tags.includes("sql_index"));
}

async function test_user_correction(): Promise<void> {
  const [mm] = fresh();
  await mm.add(make({ type: "goal", key: "goal:target_role", content: "算法工程师" }));
  const item = await mm.correct("u_1001", "goal:target_role", "后端开发", {
    evidence: "我投的是后端开发岗",
  });
  const actives = await mm.listItems("u_1001");
  assert.equal(item.content, "后端开发");
  assert.ok(actives.some((m) => m.type === "correction"));
  assert.equal((await mm.getProfile("u_1001")).target_role, "后端开发");
  // 原记录被 superseded，不再出现在 active 里
  const old = (await mm.listItems("u_1001", true)).filter((m) => m.content === "算法工程师")[0];
  assert.equal(old.status, "superseded");
}

async function test_soft_then_hard_forget_clears_profile(): Promise<void> {
  const [mm, store] = fresh();
  await mm.add(make({ type: "goal", key: "goal:target_city", content: "上海", id: "m_city" }));
  assert.equal(await mm.forget("u_1001", { key: "goal:target_city" }), 1);
  assert.deepEqual(await mm.listItems("u_1001"), []);
  assert.equal((await mm.getProfile("u_1001")).target_city, null);
  assert.equal((await mm.listItems("u_1001", true)).length, 1);

  // 再硬删一次（含已删除的），审计只留哈希
  await mm.forget("u_1001", { key: "goal:target_city", mode: "hard" });
  assert.deepEqual(await mm.listItems("u_1001", true), []);
  const audit = await store.search(["interview_coach", "u_1001", "audit"]);
  assert.ok(audit.length === 1 && "content_sha256_16" in (audit[0].value as Record<string, unknown>));
  assert.ok(!JSON.stringify(audit[0].value).includes("上海"));
}

async function test_expire_and_decay(): Promise<void> {
  const [mm, store] = fresh();
  const past = ago(1);
  const old = ago(120);
  await mm.add(
    make({ id: "m_exp", key: "fact:interview_date", type: "fact", content: "1 月 15 日面试", expires_at: past }),
  );
  await mm.add(
    make({
      id: "m_old",
      key: "weakness:redis_persist",
      type: "weakness",
      content: "RDB 和 AOF 总是混",
      confidence: 0.9,
      importance: 3,
    }),
  );

  // save 会把 updated_at 刷成当前时间，这里直接改 store 里的值来模拟「120 天没被碰过」
  const ns = ["interview_coach", "u_1001", "memories"];
  const raw = (await store.get(ns, "m_old"))!.value as Record<string, unknown>;
  raw["updated_at"] = old;
  await store.put(ns, "m_old", raw);

  const byId = new Map((await mm.listItems("u_1001")).map((m) => [m.id, m]));
  assert.ok(mm.effectiveConfidence(byId.get("m_exp")!) > 0.75);
  assert.ok(mm.effectiveConfidence(byId.get("m_old")!) < 0.45); // 衰减后明显下降

  const expired = await mm.purgeExpired("u_1001");
  assert.deepEqual(expired, ["m_exp"]);
  assert.ok((await mm.listItems("u_1001")).every((m) => m.id !== "m_exp"));
  assert.ok((await mm.listItems("u_1001", true)).some((m) => m.status === "expired"));
}

// 逐个执行，名字排好序，输出稳定
const tests: Record<string, () => Promise<void>> = {
  test_duplicate_skipped,
  test_expire_and_decay,
  test_same_key_superseded_and_profile_synced,
  test_similar_content_merged,
  test_soft_then_hard_forget_clears_profile,
  test_user_correction,
};

const names = Object.keys(tests).sort();
for (const name of names) {
  await tests[name]();
  console.log("PASS", name);
}
console.log(`\n${names.length} passed`);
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

1. **软删除优先**：默认 `status="deleted"`，召回、画像渲染、记忆列表统统过滤掉。留 30 天用于「误删恢复」，之后 `purgeDeleted` 物理清除；
2. **用户明确要求删除 → 直接硬删除**：读不到、搜不到、恢复不了；
3. **级联清理**：记忆不是孤岛。删掉「离职原因」这条记忆，还得检查：
   - `UserProfile` 对应字段是否清了（`forget` 已处理）；
   - `sessions` 里的 `summary`、`report` 是否原样摘抄了这句话——如果会，要么用相同文本去摘要里做替换，要么重新生成该场摘要；
   - 审计日志只留哈希，不留正文（上面代码已经这么做）；
   - 有向量索引的话，确认 `delete` 把索引也删了（`PostgresStore.delete` 会一并处理，自建向量库要自己删）。
4. **给用户查询入口**：「你记得我哪些事」应该是用户可见、可逐条删除的。这个功能在面试教练里就挺加分——用户能看到记忆，信任感完全不同。

```ts
// 级联清理的骨架（6.10 会接到项目里）
async function forgetWithCascade(
  mm: MemoryManager,
  userId: string,
  key: string,
  phrase: string | null = null,
): Promise<number> {
  const n = await mm.forget(userId, { key, mode: "hard" });
  if (phrase) {
    // 会话记录里的摘要/报告，用同一短语做兜底替换
    const sessionsNs = [mm.app, userId, "sessions"];
    for (const it of await mm.store.search(sessionsNs, { limit: 100 })) {
      const v = { ...(it.value as Record<string, unknown>) };
      let changed = false;
      for (const field of ["summary", "report"]) {
        const val = v[field];
        if (typeof val === "string" && val.includes(phrase)) {
          v[field] = val.replaceAll(phrase, "[用户已要求删除]");
          changed = true;
        }
      }
      if (changed) {
        await mm.store.put(sessionsNs, it.key, v);
      }
    }
  }
  return n;
}
```

## 遗忘的另外三种形态

除了用户主动要求，遗忘还可以更主动、更自然：

- **过期归档**：有保质期的记忆（面试日期、某次截止时间）写入时带 `expires_at`；`purgeExpired` 到期把 `status` 改成 `expired`，不再召回。这比「靠模型自己判断这个信息过期了没」靠谱得多。
- **置信度衰减**：长期没被验证、没被使用的记忆，权重自然下降。公式很简单：`effectiveConfidence = base × 0.5^(ageDays / halfLife)`，再按重要度微调。**注意别自动提权**——「被召回一次就给它加分」会形成自我强化的闭环，一条偶然被用到的错误记忆会越用越「可信」。
- **容量淘汰**：每个用户的 active 记忆设上限（比如 200 条），超了按 `重要度 × 0.4 + 衰减后置信度 × 0.6` 从低到高归档。这是防止记忆无限膨胀的最后一道闸。

## 常见坑

- **直接 `put` 覆盖，不留旧值**：看起来干净，但用户哪天说「我改回来了」，你没法解释历史；审计和纠错审计也都没了。覆盖要标 `superseded`，不是物理替换。
- **只改记忆不同步画像**：开场 prompt 读的是 `UserProfile`，结果用户改了岗位，教练还是按旧岗位出题。写入路径统一走 `MemoryManager`，别绕过它直接 `store.put`。
- **删除只删了 `memories`**：profile、session summary、向量索引里还有。要做级联。
- **把「弱项已改善」当成删除**：直接删掉就无法在复测里对比「上次 4 分、这次 8 分」。做法是更新内容和证据、调整重要度，等复测确认再降权或标 `improved`（6.11 会实现）。
- **相似度阈值太松或太紧**：太松（0.5）会把「索引失效」和「索引下推」合并成一条；太紧（0.9）同义改写全过不去。从 0.72 起，用真实数据调。
- **衰减公式里乘了重要度但没上限**：算出来超过 1 就很难排序。`Math.min(1.0, ...)` 兜一下。
- **审计日志留了原文**：「已删除」的表里还躺着一行「离职原因：和领导冲突」，等于没删。只留哈希。
- **忘记跨用户隔离**：`forget(userId, { key })` 必须带 `userId`，别写出一个全局按 key 删的方法，迟早出事。

## 本节小结

- 冲突分六类：值冲突覆盖、程度变化保留证据、表述重复合并、错误纠正立刻改、来源冲突以用户为准、时效过期归档。不同冲突不同策略，不能一律删旧。
- 写入决策是 `add / superseded / merged / skipped` 四选一：同 key 看内容是否几乎相同，不同 key 看同 type 的内容相似度；画像同步字段（`goal:target_role`、`goal:target_city`、`preference:answer_style`）在 add/supersede/correct 时同步 `UserProfile`，删除时反向清理。
- 相似度先用零依赖的字符 bigram Jaccard（阈值约 0.72），接口独立写好，未来换 embedding 只改一个函数。
- `MemoryManager` 提供 `add / correct / forget / purgeDeleted / purgeExpired / effectiveConfidence / enforceCapacity`；旧值标 `superseded` 留审计，用户纠错写 `correction` 记忆，硬删除审计只留哈希。
- 遗忘四种形态：软删除→硬删除（含级联清理摘要与画像）、TTL 过期归档、置信度随时间的半衰衰减（不要自动提权）、容量淘汰；6 个单元测试覆盖了去重、覆盖、合并、纠错、删除、过期。
