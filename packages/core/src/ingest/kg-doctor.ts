// 知识点体检：找出「结构上大概率有问题」的记录。**只读，不改库**。
//
// 起因：第二章落库后库里有 5 对同名节点，但只有一部分是真的重复 ——
// OSI 和 TCP/IP 各有一个「应用层」、Tomasulo 和 Scoreboard 各有一个「实例与评价」，
// 这些同名是对的。只按标题报重复会把自己淹掉，所以分级：
//
//   actionable  同一父节点下同名 → 必须处理。相似度高（≥0.6）多半是同一份内容抽了两遍 → 合并；
//               相似度低多半是同一系列被拆成多份、共用一个泛名（实测「含√的积分」3 份，相似度 0.35）→ 改名
//   nested      一个节点是另一个的祖先且同名 → 分组层和它唯一的子节点取了同一个名字，
//               两层留一层就够（实测「中继器」「缩短命中时间」都是这个形态）
//   suspicious  不同父节点、同名、正文高度重合 → 疑似重复（洗稿式重述）
//   info        不同父节点、同名、正文不像 → 多半合法（每章的「本章小结」、两种模型各自的「应用层」）
//
// 注意「同名」不等于「重复」：实测两个「香农定理」（417 字 / 238 字）正文相似度只有 0.077，
// 同一概念的两份不同写法。所以相似度只用来提示「该合并还是该改名」，不用来判决。
//
// 相似度用字符二元组 Jaccard，不调 embedding：体检要能离线跑、要可复现，
// 而且这一层的用途只是「排序给人看」，不是判决。

import type { DB } from '../db/connection.js'
import { mergeKey } from './knowledge-merge.js'

export interface DoctorNode {
  knowledge_id: string
  title: string
  parent_id: string | null
  /** 从根到自己的标题链（含自身），出问题时便于直接定位。 */
  path: string[]
  contentLength: number
  editCount: number
}

export type DupLevel = 'actionable' | 'nested' | 'suspicious' | 'info'

export interface DuplicateGroup {
  /** 归一后的标题键（剥节号/标点/括注），用来解释「凭什么算同名」。 */
  key: string
  level: DupLevel
  /** 组内两两正文相似度的最高值（0~1）。**只用于提示合并还是改名，不作判决**。 */
  similarity: number
  nodes: DoctorNode[]
}

export interface BrokenNode extends DoctorNode {
  /** 为什么算坏：父节点已软删（面板查不到它）/ 父节点不存在 / 父母链成环。 */
  reason: 'parent-deleted' | 'parent-missing' | 'cycle'
}

export interface DoctorReport {
  duplicateGroups: DuplicateGroup[]
  /** 不同父节点但正文高度重合（标题不同也算）——最容易漏的一类重复。 */
  nearDuplicates: Array<{ similarity: number; a: DoctorNode; b: DoctorNode }>
  broken: BrokenNode[]
  /** 正文为空的叶子（容器允许为空，它的作用是分组）。 */
  emptyLeaves: DoctorNode[]
  counts: { nodes: number; duplicateGroups: number; nearDuplicates: number; broken: number; emptyLeaves: number }
}

/** 正文高度重合的判定线。0.6 是同源改写的典型区间（洗稿/两节各抽一遍）。 */
export const NEAR_DUP_THRESHOLD = 0.6

interface Row {
  knowledge_id: string
  title: string
  parent_id: string | null
  content: string
  edit_count: number
  deleted_at: string | null
}

function bigrams(text: string): Set<string> {
  const t = text.replace(/\s+/g, '').replace(/[，。、；：！？（）()“”‘’《》【】<>.,;:!?]/g, '')
  const set = new Set<string>()
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2))
  return set
}

/** 字符二元组 Jaccard：0=毫无重合，1=完全一致。对改写/增删句敏感但不会因换行标点抖。 */
export function textSimilarity(a: string, b: string): number {
  const A = bigrams(a)
  const B = bigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  return inter / (A.size + B.size - inter)
}

export function scanDoctor(db: DB): DoctorReport {
  const rows = db
    .prepare(
      `SELECT knowledge_id, title, parent_id, content, edit_count, deleted_at
       FROM knowledge ORDER BY create_time`,
    )
    .all() as Row[]

  const all = new Map<string, Row>()
  for (const r of rows) all.set(r.knowledge_id, r)
  const live = rows.filter((r) => r.deleted_at === null)

  const hasChildren = new Set<string>()
  for (const r of live) if (r.parent_id) hasChildren.add(r.parent_id)

  /** 从根到自身的标题链；父链成环时截断并标记。 */
  const pathOf = (r: Row): { path: string[]; cycle: boolean } => {
    const chain: string[] = []
    const seen = new Set<string>([r.knowledge_id])
    let cur = r
    chain.push(cur.title)
    while (cur.parent_id) {
      const p = all.get(cur.parent_id)
      if (!p) break
      if (seen.has(p.knowledge_id)) return { path: chain.reverse(), cycle: true }
      seen.add(p.knowledge_id)
      chain.push(p.title)
      cur = p
    }
    return { path: chain.reverse(), cycle: false }
  }

  /** b 是不是 a 的祖先。 */
  const isAncestor = (a: string, b: string): boolean => {
    let cur = all.get(b)
    const seen = new Set<string>()
    while (cur?.parent_id) {
      if (cur.parent_id === a) return true
      if (seen.has(cur.parent_id)) return false
      seen.add(cur.parent_id)
      cur = all.get(cur.parent_id)
    }
    return false
  }

  const toNode = (r: Row): DoctorNode => ({
    knowledge_id: r.knowledge_id,
    title: r.title,
    parent_id: r.parent_id,
    path: pathOf(r).path,
    contentLength: r.content.length,
    editCount: r.edit_count,
  })

  // ---- 1. 同名分组 ----
  const groups = new Map<string, Row[]>()
  for (const r of live) {
    const k = mergeKey(r.title)
    if (!k) continue // 「」「2.3」这类只剩编号的标题不参与，它们不是概念
    const arr = groups.get(k)
    if (arr) arr.push(r)
    else groups.set(k, [r])
  }

  const duplicateGroups: DuplicateGroup[] = []
  for (const [key, list] of groups) {
    if (list.length < 2) continue
    let best = 0
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const s = textSimilarity(list[i]!.content, list[j]!.content)
        if (s > best) best = s
      }
    }
    const sameParent = new Set(list.map((r) => r.parent_id)).size === 1
    const nested =
      !sameParent &&
      list.some((x) => list.some((y) => x !== y && isAncestor(x.knowledge_id, y.knowledge_id)))
    const level: DupLevel = sameParent
      ? 'actionable'
      : nested
        ? 'nested'
        : best >= NEAR_DUP_THRESHOLD
          ? 'suspicious'
          : 'info'
    duplicateGroups.push({ key, level, similarity: Number(best.toFixed(3)), nodes: list.map(toNode) })
  }
  // 必须处理的排前面，其次相似度高的
  const rank: Record<DupLevel, number> = { actionable: 0, nested: 1, suspicious: 2, info: 3 }
  duplicateGroups.sort((a, b) => rank[a.level] - rank[b.level] || b.similarity - a.similarity)

  // ---- 2. 标题不同但正文高度重合 ----
  // 只比叶子、且只比同一父节点/同一节内的：跨章比会命中「每章小结」这类模板文，
  // O(n²) 全比也不现实（上千节点就是百万次）。
  const siblings = new Map<string, Row[]>()
  for (const r of live) {
    if (hasChildren.has(r.knowledge_id)) continue // 容器正文是导读，本来就会互相像
    if (r.content.trim().length < 80) continue // 太短的两段「定义」容易偶然重合
    const k = r.parent_id ?? '(root)'
    const arr = siblings.get(k)
    if (arr) arr.push(r)
    else siblings.set(k, [r])
  }
  const nearDuplicates: Array<{ similarity: number; a: DoctorNode; b: DoctorNode }> = []
  for (const list of siblings.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]!
        const b = list[j]!
        if (mergeKey(a.title) === mergeKey(b.title)) continue // 同名已在上面报过
        const s = textSimilarity(a.content, b.content)
        if (s >= NEAR_DUP_THRESHOLD) {
          nearDuplicates.push({ similarity: Number(s.toFixed(3)), a: toNode(a), b: toNode(b) })
        }
      }
    }
  }
  nearDuplicates.sort((x, y) => y.similarity - x.similarity)

  // ---- 3. 坏节点：父已软删 / 父不存在 / 父链成环 ----
  // 父被软删而子还活着时，面板的 JOIN 会把子一起过滤掉——数据还在，但人看不见。
  const broken: BrokenNode[] = []
  for (const r of live) {
    if (!r.parent_id) continue
    const p = all.get(r.parent_id)
    if (!p) broken.push({ ...toNode(r), reason: 'parent-missing' })
    else if (p.deleted_at !== null) broken.push({ ...toNode(r), reason: 'parent-deleted' })
    else if (pathOf(r).cycle) broken.push({ ...toNode(r), reason: 'cycle' })
  }

  // ---- 4. 空叶子 ----
  const emptyLeaves = live
    .filter((r) => !hasChildren.has(r.knowledge_id) && r.content.trim().length === 0)
    .map(toNode)

  return {
    duplicateGroups,
    nearDuplicates,
    broken,
    emptyLeaves,
    counts: {
      nodes: live.length,
      duplicateGroups: duplicateGroups.filter((g) => g.level !== 'info').length,
      nearDuplicates: nearDuplicates.length,
      broken: broken.length,
      emptyLeaves: emptyLeaves.length,
    },
  }
}
