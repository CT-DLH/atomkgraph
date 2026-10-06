// 召回层：多路互补召回 + RRF 融合。
//
// 设计前提（实证结论）：**没有任何单一信号能可靠区分「该归并」与「该新增」**。
//   - 词法单独用会误判：`线程管理` 与 `进程管理` 共享「程管理」，字面相似度 0.75，
//     高于真正该归并的 `进程调度算法`（0.41）——陷阱项分数反而更高。
//   - 向量单独用，距离阈值不可跨模型/语料迁移，且短标题区分度弱。
// 所以本层**只负责把候选从 N 降到 10，不做任何判定**：
//   1. 各路独立召回，各展所长；
//   2. 按排名融合（RRF），而不是按分数阈值——排名是相对的，不需要标定；
//   3. 输出带「命中来源」标注，交判定层（LLM）决策。
//
// RRF：score = Σ 1/(k + rank)。k 取 10（候选集通常只有几十条，标准值 60 会让
// 头部排名几乎无区分度）。

import type { DB } from '../db/connection.js'
import { contentHash, parseJsonArray } from '../db/util.js'
import type { SearchService } from './search-service.js'
import type { SettingsService } from './settings-service.js'

/** RRF 平滑常数。 */
const RRF_K = 10
/** 每个通道最多取多少条进入融合——防止单一通道用长尾淹没其他通道。 */
const PER_CHANNEL = 30

// ---------------------------------------------------------------- 文本工具

/** 全角转半角。 */
export function toHalfWidth(s: string): string {
  return s.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
}

/**
 * 归一化：全角转半角 + 小写 + 去空白 + 去标点符号。
 * 目的：让「泰勒展开」「泰勒 展开」「泰勒展开。」归一为同一个键。
 */
export function normalizeForMatch(s: string): string {
  return toHalfWidth(s)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[\p{P}\p{S}]/gu, '')
}

/**
 * 中文友好的 bigram 切分。
 *
 * 不用 FTS5 内置 trigram：中文词多为 2 字（进程 / 内存 / 级数），
 * 3-gram 匹配不到这类共享词——实测对短标题几乎全部落空。
 */
export function bigrams(s: string): string[] {
  const t = normalizeForMatch(s)
  if (t.length === 0) return []
  if (t.length <= 2) return [t]
  const out: string[] = []
  for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2))
  return out
}

// ---------------------------------------------------------------- 类型

export interface RecallInput {
  title: string
  content?: string
  tag_ids?: string[]
  /** 排除自身（编辑已有知识点时避免召回自己）。 */
  exclude_id?: string
}

/** 命中的一路来源。 */
export type RecallChannel = 'hash' | 'title' | 'lexical' | 'vector' | 'tag'

export interface RecallHit {
  knowledge_id: string
  title: string
  /** 树路径面包屑，如「数学 › 高等数学 › 级数」。 */
  path: string
  /** 标签名列表。 */
  tags: string[]
  /** 内容摘要。 */
  excerpt: string
  /** 该候选命中过哪些通道（判定层的重要输入）。 */
  sources: RecallChannel[]
  /** RRF 融合分。 */
  score: number
  /** 各通道内的排名（1 起）。 */
  ranks: Partial<Record<RecallChannel, number>>
}

export interface ChannelDiagnostic {
  channel: RecallChannel
  /** 该通道是否正常执行（关闭或报错时为 false）。 */
  ok: boolean
  hits: number
  error?: string
}

export interface RecallResult {
  candidates: RecallHit[]
  diagnostics: ChannelDiagnostic[]
  /** 实际参与融合的候选总数（融合前去重）。 */
  merged: number
}

interface NodeLite {
  knowledge_id: string
  title: string
  content: string
  parent_id: string | null
  tag_ids: string[]
  content_hash: string
}

// ---------------------------------------------------------------- 服务

export class RecallService {
  private lexCache: {
    sig: string
    postings: Map<string, Set<string>>
    docLen: Map<string, number>
  } | null = null

  constructor(
    private db: DB,
    private settings: SettingsService,
    private search: SearchService | null = null,
  ) {}

  /** 读取全部未删除知识点的精简视图（一次查询，供各通道复用）。 */
  private loadNodes(): NodeLite[] {
    const rows = this.db
      .prepare(
        `SELECT knowledge_id, title, content, parent_id, tag_ids, content_hash
           FROM knowledge WHERE deleted_at IS NULL`,
      )
      .all() as Array<{
      knowledge_id: string
      title: string
      content: string
      parent_id: string | null
      tag_ids: string
      content_hash: string
    }>
    return rows.map((r) => ({
      knowledge_id: r.knowledge_id,
      title: r.title,
      content: r.content,
      parent_id: r.parent_id,
      tag_ids: parseJsonArray(r.tag_ids),
      content_hash: r.content_hash,
    }))
  }

  /** 标签 id → 名称，以及 id → 祖先链（用于路径匹配）。 */
  private loadTagIndex(): { nameOf: Map<string, string>; ancestorsOf: Map<string, string[]> } {
    const rows = this.db.prepare('SELECT tag_id, name, parent_tag_id FROM tag').all() as Array<{
      tag_id: string
      name: string
      parent_tag_id: string | null
    }>
    const nameOf = new Map<string, string>()
    const parentOf = new Map<string, string | null>()
    for (const r of rows) {
      nameOf.set(r.tag_id, r.name)
      parentOf.set(r.tag_id, r.parent_tag_id)
    }
    const ancestorsOf = new Map<string, string[]>()
    const walk = (id: string, seen: Set<string>): string[] => {
      const cached = ancestorsOf.get(id)
      if (cached) return cached
      if (seen.has(id)) return [] // 防环
      seen.add(id)
      const p = parentOf.get(id)
      const chain = p ? [p, ...walk(p, seen)] : []
      ancestorsOf.set(id, chain)
      return chain
    }
    for (const r of rows) walk(r.tag_id, new Set())
    return { nameOf, ancestorsOf }
  }

  // ------------------------------------------------------------ 各召回通道

  /** 通道 1：内容指纹完全一致 —— 真重复，最强信号。 */
  private chHash(input: RecallInput, nodes: NodeLite[]): string[] {
    // 必须与 KnowledgeRepository 写入时的口径逐字一致（title + 单个换行 + content），
    // 否则同一个知识点算出的指纹不同，通道永远空转。
    const h = contentHash(`${input.title}\n${input.content ?? ''}`)
    return nodes.filter((n) => n.content_hash && n.content_hash === h).map((n) => n.knowledge_id)
  }

  /** 通道 2：标题归一化匹配（完全相同 > 互相包含 > bigram 相似）。 */
  private chTitle(input: RecallInput, nodes: NodeLite[]): string[] {
    const nq = normalizeForMatch(input.title)
    if (!nq) return []
    const qg = new Set(bigrams(input.title))
    const scored: Array<{ id: string; s: number }> = []
    for (const n of nodes) {
      const nt = normalizeForMatch(n.title)
      if (!nt) continue
      let s = 0
      if (nt === nq) s = 1
      else if (nt.includes(nq) || nq.includes(nt)) s = 0.7
      else {
        // bigram 余弦：即使不构成包含关系，也能抓住「进程调度」vs「进程管理」这类
        const dg = bigrams(n.title)
        if (dg.length === 0) continue
        let inter = 0
        for (const g of dg) if (qg.has(g)) inter++
        s = inter / Math.sqrt(qg.size * dg.length || 1)
      }
      if (s > 0.15) scored.push({ id: n.knowledge_id, s })
    }
    return scored.sort((a, b) => b.s - a.s).map((x) => x.id)
  }

  /** 词法倒排缓存签名：条数 + 最后更新时间，变了就重建。 */
  private lexSignature(): string {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(MAX(update_time), '') AS t
           FROM knowledge WHERE deleted_at IS NULL`,
      )
      .get() as { n: number; t: string }
    return `${r.n}:${r.t}`
  }

  /** 构建（或复用）bigram 倒排索引。 */
  private buildLexical(nodes: NodeLite[]): {
    postings: Map<string, Set<string>>
    docLen: Map<string, number>
  } {
    const sig = this.lexSignature()
    if (this.lexCache && this.lexCache.sig === sig) return this.lexCache
    const postings = new Map<string, Set<string>>()
    const docLen = new Map<string, number>()
    for (const n of nodes) {
      // 标题权重高：同一条 bigram 在标题里出现，比在正文里出现更有指示性
      const grams = [...bigrams(n.title), ...bigrams(n.title), ...bigrams(n.content ?? '')]
      const uniq = new Set(grams)
      docLen.set(n.knowledge_id, uniq.size)
      for (const g of uniq) {
        let set = postings.get(g)
        if (!set) {
          set = new Set()
          postings.set(g, set)
        }
        set.add(n.knowledge_id)
      }
    }
    this.lexCache = { sig, postings, docLen }
    return this.lexCache
  }

  /** 通道 3：词法检索（TF-IDF 加权的 bigram 余弦）。 */
  private chLexical(input: RecallInput, nodes: NodeLite[]): string[] {
    const qGrams = bigrams(input.title)
    if (qGrams.length === 0) return []
    const { postings, docLen } = this.buildLexical(nodes)
    const total = nodes.length || 1
    const qSet = new Set(qGrams)
    // 候选集 = 命中至少一个 query bigram 的文档
    const cand = new Set<string>()
    for (const g of qSet) {
      const s = postings.get(g)
      if (s) for (const id of s) cand.add(id)
    }
    let qNorm = 0
    const qWeight = new Map<string, number>()
    for (const g of qSet) {
      const df = postings.get(g)?.size ?? 0
      const idf = Math.log(1 + total / (1 + df))
      qWeight.set(g, idf)
      qNorm += idf * idf
    }
    qNorm = Math.sqrt(qNorm) || 1
    const scored: Array<{ id: string; s: number }> = []
    for (const id of cand) {
      let dot = 0
      let dNorm = 0
      for (const g of qSet) {
        const w = qWeight.get(g) ?? 0
        if (postings.get(g)?.has(id)) dot += w * w
        dNorm += w * w
      }
      const dl = docLen.get(id) ?? 1
      const score = dot / (qNorm * Math.sqrt(Math.max(dNorm, dl) || 1))
      if (score > 0) scored.push({ id, s: score })
    }
    return scored.sort((a, b) => b.s - a.s).map((x) => x.id)
  }

  /** 通道 4：向量语义检索（后端不可用时返回空，不抛错）。 */
  private async chVector(input: RecallInput, excludeId?: string): Promise<string[]> {
    if (!this.search) return []
    const q = [input.title, input.content].filter(Boolean).join('\n\n')
    if (!q.trim()) return []
    const hits = await this.search.search(q, PER_CHANNEL)
    return hits.map((h) => h.knowledge_id).filter((id) => id !== excludeId)
  }

  /** 通道 5：标签路径匹配（同标签 / 共享祖先越近越强）。 */
  private chTag(input: RecallInput, nodes: NodeLite[]): string[] {
    const q = input.tag_ids ?? []
    if (q.length === 0) return []
    const { ancestorsOf } = this.loadTagIndex()
    // query 侧展开成「自身 + 全部祖先」的集合
    const qSet = new Set<string>()
    for (const t of q) {
      qSet.add(t)
      for (const a of ancestorsOf.get(t) ?? []) qSet.add(a)
    }
    const scored: Array<{ id: string; s: number }> = []
    for (const n of nodes) {
      if (n.tag_ids.length === 0) continue
      const overlap = n.tag_ids.filter((t) => qSet.has(t)).length
      if (overlap === 0) continue
      // 命中数归一化：避免「标签多的节点」靠数量取胜
      scored.push({ id: n.knowledge_id, s: overlap / Math.sqrt(n.tag_ids.length * q.length) })
    }
    return scored.sort((a, b) => b.s - a.s).map((x) => x.id)
  }

  // ------------------------------------------------------------ 主流程

  /**
   * 多路召回 + RRF 融合，返回候选列表。
   * 任一通道失败只记诊断信息，不影响其余通道 —— 检索能力是可降级的。
   */
  async recall(input: RecallInput, limit?: number): Promise<RecallResult> {
    const cfg = this.settings.get().recall
    const channels = cfg.channels
    const max = limit ?? cfg.limit
    const nodes = this.loadNodes()
    const diagnostics: ChannelDiagnostic[] = []
    const ranked: Array<[RecallChannel, string[]]> = []

    const record = async (
      ch: RecallChannel,
      enabled: boolean,
      run: () => string[] | Promise<string[]>,
    ): Promise<void> => {
      if (!enabled) {
        diagnostics.push({ channel: ch, ok: false, hits: 0, error: '已关闭' })
        return
      }
      try {
        const ids = (await run()).filter((id) => id !== input.exclude_id).slice(0, PER_CHANNEL)
        diagnostics.push({ channel: ch, ok: true, hits: ids.length })
        if (ids.length > 0) ranked.push([ch, ids])
      } catch (e) {
        diagnostics.push({ channel: ch, ok: false, hits: 0, error: (e as Error).message })
      }
    }

    await record('hash', channels.hash, () => this.chHash(input, nodes))
    await record('title', channels.title, () => this.chTitle(input, nodes))
    await record('lexical', channels.lexical, () => this.chLexical(input, nodes))
    await record('vector', channels.vector, () => this.chVector(input, input.exclude_id))
    await record('tag', channels.tag, () => this.chTag(input, nodes))

    // ---- RRF 融合：只看排名，不看绝对分数 ----
    const merged = new Map<
      string,
      { score: number; sources: RecallChannel[]; ranks: Partial<Record<RecallChannel, number>> }
    >()
    for (const [ch, ids] of ranked) {
      ids.forEach((id, i) => {
        const cur = merged.get(id) ?? { score: 0, sources: [], ranks: {} }
        cur.score += 1 / (RRF_K + i + 1)
        cur.ranks[ch] = i + 1
        if (!cur.sources.includes(ch)) cur.sources.push(ch)
        merged.set(id, cur)
      })
    }
    // 内容指纹完全一致 = 真重复，直接置顶（这不是阈值，是等价判断）
    for (const [, v] of merged) if (v.sources.includes('hash')) v.score += 1

    const tagIndex = this.loadTagIndex()
    const byId = new Map(nodes.map((n) => [n.knowledge_id, n]))

    const buildPath = (n: NodeLite): string => {
      const chain: string[] = [n.title]
      let cur = n.parent_id
      let guard = 0
      while (cur && guard++ < 64) {
        const p = byId.get(cur) ?? this.loadMissingParent(cur)
        if (!p) break
        chain.unshift(p.title)
        cur = p.parent_id
      }
      return chain.join(' › ')
    }

    const candidates: RecallHit[] = Array.from(merged.entries())
      .map(([id, v]) => {
        const n = byId.get(id)
        if (!n) return null
        return {
          knowledge_id: id,
          title: n.title,
          path: buildPath(n),
          tags: n.tag_ids.map((t) => tagIndex.nameOf.get(t) ?? t),
          excerpt: n.content.replace(/\s+/g, ' ').slice(0, 120),
          sources: v.sources,
          score: Number(v.score.toFixed(6)),
          ranks: v.ranks,
        } satisfies RecallHit
      })
      .filter((x): x is RecallHit => x !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, max)

    return { candidates, diagnostics, merged: merged.size }
  }

  /** 父节点不在未删除集合里时（如父被软删）单独查一次，且不缓存。 */
  private loadMissingParent(id: string): NodeLite | null {
    const r = this.db
      .prepare('SELECT knowledge_id, title, content, parent_id, tag_ids, content_hash FROM knowledge WHERE knowledge_id = ?')
      .get(id) as
      | {
          knowledge_id: string
          title: string
          content: string
          parent_id: string | null
          tag_ids: string
          content_hash: string
        }
      | undefined
    if (!r) return null
    return {
      knowledge_id: r.knowledge_id,
      title: r.title,
      content: r.content,
      parent_id: r.parent_id,
      tag_ids: parseJsonArray(r.tag_ids),
      content_hash: r.content_hash,
    }
  }
}
