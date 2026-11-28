// 存量优化分析：图谱**内部**的结构问题（与增量录入无关）。
//
// 增量流水线负责「从外部材料加内容、不遗漏」；本模块负责「图谱已经长歪了，怎么理顺」：
//   ① 重名重复——历史遗留的中英双版本（「字符计数法」/「字符计数法（English）」）；
//   ② 扁平化——只有一个子节点的容器，多一层壳没有信息量；
//   ③ 过深链——连续单子节点形成的长链，读者要点很多次才够到正文。
//
// 本模块**只读、纯分析**，不写库、不调 LLM。修复交给 RepairService（apply_batch 可回滚）。
// 所有判据留痕，便于人工审阅后再决定是否修复。

import { createHash } from 'node:crypto'
import type { DB } from '../db/connection.js'
import { mergeKey } from './knowledge-merge.js'
import { scanDoctor, textSimilarity, type DoctorReport } from './kg-doctor.js'
import { pickKeeper, type RepairProposal } from '../services/repair-service.js'

/** 改了判据就 +1（报告与测试带上）。 */
export const OPTIMIZER_VERSION = 2

export interface OptNode {
  knowledge_id: string
  title: string
  parent_id: string | null
  content: string
  edit_count: number
  depth: number
  /** 是否落在本次处理的子树范围内（全量模式恒为 true）。范围外的节点**只参与比对，不允许被改动**。 */
  inScope: boolean
  /** 正文指纹，判「完全相同」比相似度更硬 */
  content_hash: string
}

export interface DuplicateCluster {
  /** 归一标题键 */
  key: string
  nodes: OptNode[]
  /** 组内最高正文相似度 */
  similarity: number
  /**
   * **原始信号，别直接拿来下判断**（只说正文像不像，不知道父路径、也不知道
   * 归一键是否被括号吃掉）。要不要合并/改名，看 `proposeOptimizations` 的分档：
   * 这里判 rename 的组，提案层多半归成 observe（假重名 / 跨父同名 / 同一概念两写法）。
   * - merge：正文高度相似（≥ 阈值），多半是同一份抽了两遍
   * - rename：同名但正文差异大，是同名不同内容
   */
  action: 'merge' | 'rename'
  reason: string
  /** 组内落在范围内的节点数。=0 的组在范围模式下直接不出现 */
  inScopeCount: number
  /** 组内节点的父路径（标题），给提案层判「同父 / 跨父 / 双挂载」用 */
  parentTitles: Array<string | null>
}

export interface FlattenCandidate {
  /** 只有一个子节点的容器 */
  container: OptNode
  child: OptNode
  /** 容器自身是否有实质正文（导读）。有内容时扁平化要把内容上提，不能简单删 */
  containerHasContent: boolean
  reason: string
}

export interface DeepChain {
  /** 从链首到链尾（父子都是单子节点） */
  ids: string[]
  titles: string[]
  depth: number
}

export interface OptimizeReport {
  nodes: number
  /** 本次范围内的节点数（全量模式等于 nodes） */
  scopedNodes: number
  /** 范围（null = 全量） */
  scope: ScopeInfo | null
  /** 重名分组（含建议动作） */
  duplicates: DuplicateCluster[]
  flatten: FlattenCandidate[]
  deepChains: DeepChain[]
  /** 原始体检报告（复用 kg-doctor，供对照） */
  doctor: DoctorReport
  stats: {
    duplicateGroups: number
    mergeCandidates: number
    renameCandidates: number
    flattenCandidates: number
    deepChains: number
  }
}

// ---------------- 子树范围 ----------------

export interface ScopeInfo {
  roots: Array<{ id: string; title: string }>
  /** 只处理到相对根的第几层（undefined = 整棵子树） */
  depth?: number
}

export interface ScopeResolution extends ScopeInfo {
  /** 范围内全部节点 id（含根） */
  ids: Set<string>
  /** 按标题查不到 / 按 id 查不到的 spec */
  missing: string[]
  /** 标题命中多个、不敢替用户选 */
  ambiguous: Array<{ spec: string; candidates: Array<{ id: string; title: string }> }>
}

/**
 * 把用户给的 `--scope` 解析成一组子树 id。
 *
 * 支持 id（`kn_xxx`）和标题两种写法 —— 手敲的时候记不住 id，这是主要用法。
 * 标题命中多个时**报歧义而不是替用户挑一个**：`数据链路层` 与
 * `数据链路层（Data Link Layer）` 都在库里，猜错了就是改了另一棵树。
 */
export function resolveScope(db: DB, specs: string[], depth?: number): ScopeResolution {
  const rows = db
    .prepare(`SELECT knowledge_id, title, parent_id FROM knowledge WHERE deleted_at IS NULL`)
    .all() as Array<{ knowledge_id: string; title: string; parent_id: string | null }>
  const byId = new Map(rows.map((r) => [r.knowledge_id, r]))
  const kids = new Map<string, string[]>()
  for (const r of rows) {
    if (!r.parent_id) continue
    const list = kids.get(r.parent_id)
    if (list) list.push(r.knowledge_id)
    else kids.set(r.parent_id, [r.knowledge_id])
  }

  const roots: Array<{ id: string; title: string }> = []
  const missing: string[] = []
  const ambiguous: ScopeResolution['ambiguous'] = []
  const picked = new Set<string>()

  for (const raw of specs) {
    const spec = raw.trim()
    if (!spec) continue
    let hit: string | null = null
    if (byId.has(spec)) {
      hit = spec
    } else {
      // 精确标题 → 归一标题（去括号/空格）两级匹配，仍不唯一就报歧义
      const exact = rows.filter((r) => r.title === spec)
      const candidates = exact.length > 0 ? exact : rows.filter((r) => mergeKey(r.title) === mergeKey(spec))
      if (candidates.length === 1) hit = candidates[0]!.knowledge_id
      else if (candidates.length > 1) {
        ambiguous.push({
          spec,
          candidates: candidates.slice(0, 8).map((c) => ({ id: c.knowledge_id, title: c.title })),
        })
        continue
      }
    }
    if (hit) {
      if (!picked.has(hit)) {
        picked.add(hit)
        roots.push({ id: hit, title: byId.get(hit)!.title })
      }
    } else {
      missing.push(spec)
    }
  }

  // 逐根 BFS 收子树。depth 是「相对根往下几层」，1 = 只要根本身。
  const ids = new Set<string>()
  for (const root of roots) {
    const queue: Array<{ id: string; level: number }> = [{ id: root.id, level: 1 }]
    while (queue.length > 0) {
      const cur = queue.shift()!
      if (ids.has(cur.id)) continue
      ids.add(cur.id)
      if (depth !== undefined && cur.level >= depth) continue
      for (const k of kids.get(cur.id) ?? []) queue.push({ id: k, level: cur.level + 1 })
    }
  }

  return { roots, ids, depth, missing, ambiguous }
}

/** 正文相似到什么程度算「同一份抽两遍」（可合并）。与 kg-doctor 的 NEAR_DUP_THRESHOLD 对齐。 */
export const MERGE_SIMILARITY = 0.6
/** 扁平化时，容器正文少于这个字数视为「没有实质内容」（只有导读壳） */
export const CONTAINER_EMPTY_CHARS = 40
/**
 * 多深算「过深链」（连续 ≥4 层单子节点）。
 *
 * 定 4 不定 3：实测全库剩下的 5 条全是 3 层，而且都是「主题 → 子主题 → 具体方法」的
 * 正常稀疏形态（`差错控制 → 检错编码 → 循环冗余码`，中间层本该有兄弟节点，只是还没录）。
 * 把 3 层当缺陷会让人去拆掉正确的分类层级。原先那条 4 层链
 * （`虚拟载波监听机制 → CSMA/CA → 802.11 帧 → 地址字段`）是双挂载的下游，已随 P2 合并消掉。
 */
export const DEEP_CHAIN_MIN = 4
/** 跨父同名但正文完全一致 → 判「双挂载」（同一知识被两个上级主题都需要） */
export const DUAL_MOUNT_SIMILARITY = 0.95

/** 标题归一：保留括号内容，只去空白与标点。用于判「父子名字是否冗余」。 */
function normTitle(s: string): string {
  return String(s ?? '')
    .replace(/[\s（）()·、,，:：;；\-—_/]/g, '')
    .toLowerCase()
}

function loadNodes(db: DB, inScope?: Set<string>): OptNode[] {
  const rows = db
    .prepare(
      `SELECT knowledge_id, title, parent_id, content, edit_count, content_hash
       FROM knowledge WHERE deleted_at IS NULL ORDER BY create_time`,
    )
    .all() as Array<{
    knowledge_id: string; title: string; parent_id: string | null
    content: string; edit_count: number; content_hash: string
  }>
  const byId = new Map(rows.map((r) => [r.knowledge_id, r]))
  const depthMemo = new Map<string, number>()
  const depth = (id: string, seen = new Set<string>()): number => {
    if (depthMemo.has(id)) return depthMemo.get(id)!
    if (seen.has(id)) return 1
    seen.add(id)
    const p = byId.get(id)?.parent_id
    const d = p && byId.has(p) ? 1 + depth(p, seen) : 1
    depthMemo.set(id, d)
    return d
  }
  return rows.map((r) => ({
    ...r,
    depth: depth(r.knowledge_id),
    inScope: inScope ? inScope.has(r.knowledge_id) : true,
  }))
}

/** 重名分组 → 合并/改名建议。只处理 ≥2 个节点的组。 */
function analyzeDuplicates(
  nodes: OptNode[],
  titleById: Map<string, string>,
  scoped: boolean,
): DuplicateCluster[] {
  const byKey = new Map<string, OptNode[]>()
  for (const n of nodes) {
    const k = mergeKey(n.title)
    if (!k) continue
    const list = byKey.get(k)
    if (list) list.push(n)
    else byKey.set(k, [n])
  }
  const out: DuplicateCluster[] = []
  for (const [key, list] of byKey) {
    if (list.length < 2) continue
    const inScopeCount = list.filter((n) => n.inScope).length
    // 范围模式下，跟自己完全无关的组不出现（否则「只看数据链路层」会列出整库的重名）
    if (scoped && inScopeCount === 0) continue
    let similarity = 0
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        similarity = Math.max(similarity, textSimilarity(list[i]!.content, list[j]!.content))
      }
    }
    const action = similarity >= MERGE_SIMILARITY ? 'merge' : 'rename'
    out.push({
      key,
      nodes: list,
      similarity: Number(similarity.toFixed(3)),
      action,
      reason:
        action === 'merge'
          ? `同名且正文相似度 ${(similarity * 100).toFixed(0)}%（≥${MERGE_SIMILARITY * 100}%），判定为同一份抽两遍，可合并`
          : `同名但正文相似度只有 ${(similarity * 100).toFixed(0)}%，是不同内容，应各自改名而非合并`,
      inScopeCount,
      parentTitles: list.map((n) => (n.parent_id ? titleById.get(n.parent_id) ?? null : null)),
    })
  }
  out.sort((a, b) => b.similarity - a.similarity)
  return out
}

/** 单子节点容器 → 扁平化候选。范围模式下要求容器和子节点都在范围内。 */
function analyzeFlatten(nodes: OptNode[], scoped: boolean): FlattenCandidate[] {
  const children = new Map<string, OptNode[]>()
  for (const n of nodes) {
    if (!n.parent_id) continue
    const list = children.get(n.parent_id)
    if (list) list.push(n)
    else children.set(n.parent_id, [n])
  }
  const byId = new Map(nodes.map((n) => [n.knowledge_id, n]))
  const out: FlattenCandidate[] = []
  for (const [parentId, kids] of children) {
    if (kids.length !== 1) continue
    const container = byId.get(parentId)
    const child = kids[0]!
    if (!container) continue
    if (scoped && (!container.inScope || !child.inScope)) continue
    const hasContent = container.content.trim().length >= CONTAINER_EMPTY_CHARS
    out.push({
      container,
      child,
      containerHasContent: hasContent,
      reason: hasContent
        ? `容器只有一个子节点，但自身有 ${container.content.trim().length} 字正文，扁平化时要把内容上提`
        : `容器只有一个子节点且自身没有实质正文，可直接把子节点提升一层`,
    })
  }
  // 有内容的排前面（更需谨慎处理）
  out.sort((a, b) => Number(b.containerHasContent) - Number(a.containerHasContent))
  return out
}

/** 连续单子节点形成的过深链：从每个**叶子**往上追溯完整单子链，取最长的一条。 */
function analyzeDeepChains(nodes: OptNode[], scoped: boolean): DeepChain[] {
  const children = new Map<string, OptNode[]>()
  for (const n of nodes) {
    if (!n.parent_id) continue
    const list = children.get(n.parent_id)
    if (list) list.push(n)
    else children.set(n.parent_id, [n])
  }
  const byId = new Map(nodes.map((n) => [n.knowledge_id, n]))
  const out: DeepChain[] = []
  const seen = new Set<string>()
  // 只从叶子（没有孩子）起步——单子链的底端一定是叶子，从这里往上能拿到完整链
  const leaves = nodes.filter((n) => !children.has(n.knowledge_id))
  for (const leaf of leaves) {
    const chain: OptNode[] = [leaf]
    let cur: OptNode = leaf
    // 沿「父节点恰好一个孩子」往上走，把父节点接进链首
    while (cur.parent_id) {
      const parent = byId.get(cur.parent_id)
      if (!parent) break
      const siblings = children.get(cur.parent_id) ?? []
      if (siblings.length !== 1) break // 父还有别的孩子 → 链在此结束（父不算进单子链）
      chain.unshift(parent)
      cur = parent
    }
    if (chain.length >= DEEP_CHAIN_MIN) {
      // 范围模式：链上任何一节在范围外都不算（改它就越界了）
      if (scoped && !chain.every((c) => c.inScope)) continue
      const key = chain.map((c) => c.knowledge_id).join('>')
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        ids: chain.map((c) => c.knowledge_id),
        titles: chain.map((c) => c.title),
        depth: chain.length,
      })
    }
  }
  out.sort((a, b) => b.depth - a.depth)
  return out
}

/**
 * 存量分析（只读）。
 *
 * `scope` 只限制**哪些节点可以被改动**；比对池仍是全库 ——
 * 否则「只看数据链路层」会看不到「这棵树里的节点跟物理层下某个节点完全重复」。
 */
export function analyzeGraph(
  db: DB,
  opts: { scope?: ScopeResolution } = {},
): OptimizeReport {
  const scope = opts.scope
  const nodes = loadNodes(db, scope?.ids)
  const all = loadNodes(db)
  const titleById = new Map(all.map((n) => [n.knowledge_id, n.title]))
  const scoped = scope !== undefined && scope.ids.size > 0
  const doctor = scanDoctor(db)
  const duplicates = analyzeDuplicates(nodes, titleById, scoped)
  const flatten = analyzeFlatten(nodes, scoped)
  const deepChains = analyzeDeepChains(nodes, scoped)
  return {
    nodes: all.length,
    scopedNodes: scoped ? scope!.ids.size : all.length,
    scope: scope ? { roots: scope.roots, depth: scope.depth } : null,
    duplicates,
    flatten,
    deepChains,
    doctor,
    stats: {
      duplicateGroups: duplicates.length,
      mergeCandidates: duplicates.filter((d) => d.action === 'merge').length,
      renameCandidates: duplicates.filter((d) => d.action === 'rename').length,
      flattenCandidates: flatten.length,
      deepChains: deepChains.length,
    },
  }
}

// ---------------- 提案与分档 ----------------

/**
 * 分档含义（决定谁来拍板）：
 * - auto     判据硬、无信息损失，可以一条命令跑完
 * - review   需要人看一眼（内容有差异、要选主位置）
 * - manual   有已知风险或缺少动作，只产出提案供人工处理
 * - observe  只报告不改动（同名不同处之类）
 */
export type OptimizeTier = 'auto' | 'review' | 'manual' | 'observe'

export type OptimizeKind = 'merge' | 'collapse' | 'rename' | 'reindex' | 'observe'

export interface OptimizeProposal {
  /** 稳定 id：sha1(kind + 涉及节点 id 排序)，跨轮比对与审阅稿引用都用它 */
  id: string
  kind: OptimizeKind
  tier: OptimizeTier
  /** 一句话给人看的理由，带关键数字 */
  reason: string
  /** 判据留痕（相似度 / 字数 / 父路径 / 正文指纹） */
  evidence: Record<string, unknown>
  /** 风险提示：跨范围 / 通用标题 / 有挂载题 / 需人工补边 */
  warnings: string[]
  /** 涉及的节点 id */
  targetIds: string[]
  /** 可直接交给 RepairService.run 的载荷（observe / 未实现动作为空） */
  repair?: RepairProposal
  /** kind=reindex：需要重建索引的节点 */
  reindexIds?: string[]
  /** 已知但本轮不能执行的原因 */
  blocked?: string
}

export interface OptimizePlan {
  version: number
  createdAt: string
  scope: ScopeInfo | null
  nodes: number
  scopedNodes: number
  /** 生成时的全库指纹：apply 前校验，防止拿几天前的提案改今天的库 */
  graphFingerprint: string
  /** 提案集合的指纹：--confirm 用它，确保人确认的就是这批 */
  planHash: string
  proposals: OptimizeProposal[]
  stats: Record<OptimizeTier, number>
}

export interface IndexStaleReport {
  /** 有索引表才可信；表不存在时 available=false，其余字段为空 */
  available: boolean
  unindexed: string[]
  outdated: string[]
}

/** 全库指纹：节点集合 + 标题 + 父子 + 正文 hash。任何结构或正文改动都会变。 */
export function graphFingerprint(db: DB): string {
  const rows = db
    .prepare(
      `SELECT knowledge_id, parent_id, title, content_hash
       FROM knowledge WHERE deleted_at IS NULL ORDER BY knowledge_id`,
    )
    .all() as Array<{
    knowledge_id: string; parent_id: string | null; title: string; content_hash: string
  }>
  const h = createHash('sha1')
  for (const r of rows) {
    h.update(`${r.knowledge_id}|${r.parent_id ?? ''}|${r.title}|${r.content_hash}\n`)
  }
  return h.digest('hex').slice(0, 16)
}

/** 索引漂移：正文改过没重建 / 从没建过。批量脚本绕过 autoIndex 时静默产生。 */
export function indexStale(db: DB, scopeIds?: Set<string>): IndexStaleReport {
  let rows: Array<{ knowledge_id: string; content_hash: string; idx_hash: string | null }>
  try {
    rows = db
      .prepare(
        `SELECT k.knowledge_id, k.content_hash, s.content_hash AS idx_hash
         FROM knowledge k
         LEFT JOIN vec_index_state s ON s.knowledge_id = k.knowledge_id
         WHERE k.deleted_at IS NULL
         ORDER BY k.knowledge_id`,
      )
      .all() as typeof rows
  } catch {
    // 没装 sqlite-vec 的库没有这张表 —— 不是错误，只是这档提案不可用
    return { available: false, unindexed: [], outdated: [] }
  }
  const unindexed: string[] = []
  const outdated: string[] = []
  for (const r of rows) {
    if (scopeIds && !scopeIds.has(r.knowledge_id)) continue
    if (r.idx_hash === null || r.idx_hash === undefined) unindexed.push(r.knowledge_id)
    else if (r.idx_hash !== r.content_hash) outdated.push(r.knowledge_id)
  }
  return { available: true, unindexed, outdated }
}

function proposalId(kind: string, ids: string[]): string {
  const h = createHash('sha1').update(`${kind}|${[...ids].sort().join(',')}`).digest('hex')
  return `op_${h.slice(0, 10)}`
}

/** 组内两两最低相似度：合并到 keeper 时，最不像的那对决定内容策略。 */
function minPairSimilarity(nodes: OptNode[]): number {
  let min = 1
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      min = Math.min(min, textSimilarity(nodes[i]!.content, nodes[j]!.content))
    }
  }
  return nodes.length < 2 ? 1 : min
}

/** 组内两两最高相似度：跨父判定用（同父那部分已被拆走，不能沿用整组的 similarity）。 */
function maxPairSimilarity(nodes: OptNode[]): number {
  let max = 0
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      max = Math.max(max, textSimilarity(nodes[i]!.content, nodes[j]!.content))
    }
  }
  return max
}

/** 章级通用标题：不同章各有一份是小结的正常形态，绝不能合并。 */
const GENERIC_TITLE = /小结|总结|习题|练习|答案|导读|概述|简介|目录|前言|导论/

/**
 * 一组撞了归一键的标题，到底是同一概念的不同写法，还是纯属归一化撞车。
 *
 * - same    标题完全一致（真的抽了两遍）
 * - variant 一个标题是另一个的前缀：「中继器」/「中继器（Repeater）」、
 *           「Tomasulo算法」/「Tomasulo 算法（基础版）」——同一概念的两种命名
 * - distinct 互不为前缀：「含 √(x²+a²) 的积分」/「含 √(x²−a²) 的积分」，
 *           三个不同的公式族被 mergeKey 删掉括号后撞在一起，根本不是重名
 */
function titleGroupKind(titles: string[]): 'same' | 'variant' | 'distinct' {
  if (new Set(titles).size === 1) return 'same'
  const strip = (s: string): string => s.replace(/\s+/g, '')
  const sorted = [...titles].sort((a, b) => a.length - b.length)
  const base = strip(sorted[0]!)
  if (!base) return 'distinct'
  const allVariant = sorted.every((t) => {
    const s = strip(t)
    return s.startsWith(base) || base.startsWith(s)
  })
  return allVariant ? 'variant' : 'distinct'
}

function duplicateProposals(db: DB, d: DuplicateCluster): OptimizeProposal[] {
  const out: OptimizeProposal[] = []
  const ids0 = d.nodes.map((n) => n.knowledge_id)

  // 归一键会把括号内容整个删掉（当英文注解处理），于是
  // `含 √(x²+a²) 的积分` / `含 √(x²−a²) 的积分` / `含 √(a²−x²) 的积分`
  // 三个不同的公式族归一到同一个 key。互不为前缀 → 这不是重名，别让人去改名。
  if (titleGroupKind(d.nodes.map((n) => n.title)) === 'distinct') {
    out.push({
      id: proposalId('observe', ids0),
      kind: 'observe',
      tier: 'observe',
      reason:
        `归一键相同（${d.key}）但 ${d.nodes.length} 个标题互不为前缀，` +
        `是括号/符号被归一化吃掉造成的假重名，无需处理`,
      evidence: { key: d.key, titles: d.nodes.map((n) => n.title), similarity: d.similarity },
      warnings: [`mergeKey 会删掉括号内容：「${d.nodes[0]!.title}」这类公式标题容易被误并`],
      targetIds: ids0,
    })
    return out
  }

  // ---- 同父同名：真重复 ----
  const byParent = new Map<string, OptNode[]>()
  for (const n of d.nodes) {
    const k = n.parent_id ?? '<root>'
    const list = byParent.get(k)
    if (list) list.push(n)
    else byParent.set(k, [n])
  }
  const sameParentGroups = [...byParent.values()].filter((g) => g.length >= 2)
  const handled = new Set<string>()
  for (const g of sameParentGroups) for (const n of g) handled.add(n.knowledge_id)
  // 同父那部分之外还剩谁（可能是别处的第三份副本）
  const rest = d.nodes.filter((n) => !handled.has(n.knowledge_id))
  const titleOf = (n: OptNode): string | null => d.parentTitles[d.nodes.indexOf(n)] ?? null

  for (const g of sameParentGroups) {
    const ids = g.map((n) => n.knowledge_id)
    const outside = g.filter((n) => !n.inScope)
    if (outside.length > 0) {
      out.push({
        id: proposalId('observe', ids),
        kind: 'observe',
        tier: 'observe',
        reason: `同父同名 ${g.length} 个，但其中 ${outside.length} 个在本次范围外，不能改动`,
        evidence: { titles: g.map((n) => n.title), similarity: d.similarity },
        warnings: [`范围外的节点：${outside.map((n) => n.title).join('、')}`],
        targetIds: ids,
      })
      continue
    }
    const sim = minPairSimilarity(g)
    const keepId = pickKeeper(ids, db)
    const absorbIds = ids.filter((id) => id !== keepId)

    // 同父同名但正文对不上 → 是两个不同概念，只能改名，合并会丢内容。
    // 本版不自动取名（需要读正文拟一个有区分度的后缀），只报到 manual 等人工。
    if (sim < MERGE_SIMILARITY) {
      out.push({
        id: proposalId('observe', ids),
        kind: 'observe',
        tier: 'manual',
        reason: `同父同名 ${g.length} 份但正文相似仅 ${(sim * 100).toFixed(0)}%，是两个不同概念，应各自改名而不是合并`,
        evidence: {
          key: d.key,
          parent: g[0]!.parent_id,
          similarity: Number(sim.toFixed(3)),
          chars: g.map((n) => n.content.trim().length),
        },
        warnings: ['本版不自动拟新标题：改名要读正文造一个有区分度的后缀，交给人工或后续 LLM 档'],
        targetIds: ids,
        blocked: 'needs-manual-title',
      })
      continue
    }

    const nearIdentical = sim >= 0.95
    out.push({
      id: proposalId('merge', ids),
      kind: 'merge',
      tier: nearIdentical ? 'auto' : 'review',
      reason: nearIdentical
        ? `同父同名 ${g.length} 份，正文几乎一致（最低相似 ${(sim * 100).toFixed(0)}%），合并到 keeper 取长的那份`
        : `同父同名 ${g.length} 份，正文相似 ${(sim * 100).toFixed(0)}%，合并取并集（不丢内容）`,
      evidence: {
        key: d.key,
        parent: g[0]!.parent_id,
        keepId,
        absorbIds,
        similarity: Number(sim.toFixed(3)),
        chars: g.map((n) => n.content.trim().length),
      },
      warnings: [
        ...(GENERIC_TITLE.test(g[0]!.title)
          ? ['标题像章级通用名（小结/习题类），请确认它们确实在同一父节点下']
          : []),
        ...(rest.length > 0
          ? [
              `另在「${rest.map((n) => titleOf(n) ?? '<根>').join(' / ')}」下还有 ${rest.length} 份同名节点，` +
                `未纳入本条；合并后请核对是否也要并入`,
            ]
          : []),
      ],
      targetIds: ids,
      // 几乎一样的取长的那份（短的没信息量）；有差异的取并集，宁可多留
      repair: { kind: 'merge', keepId, absorbIds, contentPolicy: nearIdentical ? 'longest' : 'union' },
    })
  }
  // 同父那部分已处理。若还剩 ≥2 个节点（同父有重复、别处还有第三份），
  // 继续按跨父判一遍 —— 直接 return 会把第三份漏报。
  if (rest.length < 2) return out

  // ---- 跨父：要么双挂载，要么同名不同处 ----
  const ids = rest.map((n) => n.knowledge_id)
  const inScope = rest.filter((n) => n.inScope)
  const outside = rest.filter((n) => !n.inScope)
  if (inScope.length === 0) return out

  const similarity = maxPairSimilarity(rest)
  const hashes = new Set(rest.map((n) => n.content_hash).filter((h) => h.length > 0))
  const identical = hashes.size === 1 && similarity >= DUAL_MOUNT_SIMILARITY
  const parents = rest.map((n) => titleOf(n) ?? '<根>')

  if (identical && outside.length === 0) {
    // 双挂载：同一知识被两个上级主题都需要。树只能有一个父 → 选主 + 合并丢失的那份，
    // 「参见」关系本版不自动建，写进 warnings 提醒人工补。
    const keepId = pickKeeper(ids, db)
    const lost = rest.filter((n) => n.knowledge_id !== keepId)
    const keeperParent = titleOf(rest.find((n) => n.knowledge_id === keepId)!)
    // 两个父本身同名（只是建了两份）→ 父副本会被更靠前的提案先合并，
    // 这条执行完两者自然就同父了。不点出来的话，审阅稿上「父路径 A / A」看着像个 bug。
    const parentIsTwin = lost.every((n) => titleOf(n) === keeperParent)
    out.push({
      id: proposalId('merge', ids),
      kind: 'merge',
      tier: 'review',
      reason:
        `同一知识挂到 ${rest.length} 个不同上级主题下（${parents.join(' / ')}），` +
        `正文完全一致（${rest[0]!.content.trim().length} 字）→ 选主位置后合并`,
      evidence: {
        parents,
        keepId,
        absorbIds: lost.map((n) => n.knowledge_id),
        contentHash: [...hashes][0],
        chars: rest.map((n) => n.content.trim().length),
      },
      warnings: [
        ...lost.map(
          (n) =>
            `「${n.title}」在「${titleOf(n) ?? '<根>'}」下的位置将消失，` +
            `合并后建议在该上级与 keeper 之间补一条 related 边（本版未自动建）`,
        ),
        ...(parentIsTwin && keeperParent
          ? [`两个父节点本身同名（${keeperParent}），父副本的合并提案排在前面；本条执行后两者自然变成同父`]
          : []),
      ],
      targetIds: ids,
      repair: { kind: 'merge', keepId, absorbIds: lost.map((n) => n.knowledge_id), contentPolicy: 'longest' },
    })
    return out
  }

  // 同名不同处：父路径已经区分了语义，不动
  const variant = titleGroupKind(rest.map((n) => n.title)) === 'variant'
  out.push({
    id: proposalId('observe', ids),
    kind: 'observe',
    tier: 'observe',
    reason: variant
      ? `同一概念的两种命名（${rest.map((n) => n.title).join(' / ')}），` +
        `分属不同上级主题（${parents.join(' / ')}），不合并；如需统一命名请人工处理`
      : `同名但父路径不同（${parents.join(' / ')}），` +
        (identical ? '内容虽一致但分属不同位置' : `正文相似 ${(similarity * 100).toFixed(0)}%，属不同内容`),
    evidence: { key: d.key, parents, similarity: Number(similarity.toFixed(3)), chars: rest.map((n) => n.content.trim().length) },
    warnings: [
      ...(GENERIC_TITLE.test(rest[0]!.title)
        ? ['章级通用标题（小结/习题类），不同章各有一份属正常，禁止合并']
        : []),
      ...(outside.length > 0 ? [`有 ${outside.length} 个节点在本次范围外，仅报告`] : []),
    ],
    targetIds: ids,
  })
  return out
}

/**
 * 扁平化：只有「父子名字冗余」才值得做，标题无关的单子容器等它自然长出第二个孩子。
 *
 * `trustTitle` 给 LLM 结构判断用：调用方已经确认父子同义，跳过 `namingVariant` 这道
 * 字面启发式。**只跳这一道**——「容器有实质正文不能直接塌」那条仍然生效，
 * 因为它是信息损失护栏，不是命名判据。
 */
export function collapseProposal(
  f: FlattenCandidate,
  opts: { trustTitle?: boolean } = {},
): OptimizeProposal | null {
  if (!opts.trustTitle && !namingVariant(f.container.title, f.child.title)) return null

  const chars = f.container.content.trim().length
  const ids = [f.container.knowledge_id, f.child.knowledge_id]
  const base = {
    id: proposalId('collapse', ids),
    targetIds: ids,
    evidence: {
      containerId: f.container.knowledge_id,
      childId: f.child.knowledge_id,
      containerTitle: f.container.title,
      childTitle: f.child.title,
      containerChars: chars,
    },
  }

  // 空壳容器：塌掉没有任何信息损失
  if (chars === 0) {
    return {
      ...base,
      kind: 'collapse',
      tier: 'auto',
      reason: `父子同一概念的两种写法（${f.container.title} → ${f.child.title}），容器无正文`,
      warnings: [],
      repair: {
        kind: 'collapse',
        containerId: f.container.knowledge_id,
        childId: f.child.knowledge_id,
        contentPolicy: 'keep',
      },
    }
  }

  // 容器那段是「本节将介绍…」式导读：并到子节点开头正好是承接句
  if (chars <= GUIDE_MAX_CHARS || GUIDE_TEXT.test(f.container.content)) {
    return {
      ...base,
      kind: 'collapse',
      tier: 'review',
      reason:
        `父子同一概念的两种写法（${f.container.title} → ${f.child.title}），` +
        `容器 ${chars} 字是导读/一句话铺垫，可并到子节点开头`,
      warnings: [
        '导读会原样拼到子节点开头，读起来若像突兀的开场白，合并后手动润色',
        '反转：kg-optimize rollback --batch <batchId> 可整批还原',
      ],
      repair: {
        kind: 'collapse',
        containerId: f.container.knowledge_id,
        childId: f.child.knowledge_id,
        contentPolicy: 'prepend',
      },
    }
  }

  // 容器那段是**同一主题的另一版正文**（实测相似度只有 0.06~0.19，字面判不出来）。
  // 这种不能塌：prepend 等于把同一段说明写两遍，keep 会丢掉容器独有的细节。
  // 正确顺序是先做语义归并（LLM 改写成一版），归并完容器就空了，下一轮自然进 auto。
  return {
    ...base,
    kind: 'observe',
    tier: 'observe',
    reason:
      `父子同一概念的两种写法（${f.container.title} → ${f.child.title}），` +
      `但容器有 ${chars} 字独立正文，与子节点是同一主题的两个版本`,
    warnings: [
      '先把容器正文与子节点做语义归并（不是拼接），归并后容器变空壳，下一轮扫描会落进 auto',
      '直接塌缩只有两个结果：拼接＝同一段话写两遍，丢弃＝丢失容器独有细节',
    ],
    blocked: 'needs-content-merge',
  }
}

/** 去掉括注（中英对照 / 补充说明）与空白后的标题核心。 */
function coreTitle(s: string): string {
  return String(s ?? '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s\u3000]+/g, '')
    .toLowerCase()
}

/** 「概述/简介」类后缀：子标题只是给同一概念加了个通用的说明词，不是限定了子情形。 */
const GENERIC_SUFFIX = /^(概述|简介|导论|导读|总览|概要|入门|基础|overview|introduction)$/i

/**
 * 父子是不是**同一个概念的两种写法**（中英对照、加括注、加「概述」）。
 *
 * 这一条把「结构冗余」和「子主题」分开：`中继器 → 中继器（Repeater）` 是冗余，
 * 但 `泰勒公式 → 泰勒公式的一般形式`、`欧拉方程 → 二阶欧拉方程`、`中值定理 → 多中值点问题`
 * 是**上位主题与它的一个分支**，塌掉容器等于把整层主题拆了。
 */
function namingVariant(containerTitle: string, childTitle: string): boolean {
  const c = coreTitle(containerTitle)
  const k = coreTitle(childTitle)
  if (!c || !k) return false
  if (c === k) return true
  if (!k.startsWith(c)) return false
  const rest = k.slice(c.length)
  return rest.length <= 6 && GENERIC_SUFFIX.test(rest)
}

/** 短到只够一句话铺垫：并进子节点开头不会造成重复叙述。 */
const GUIDE_MAX_CHARS = 80
/** 「本节将介绍…」式导读。 */
const GUIDE_TEXT = /本节|本章|本篇|本讲|下面|接下来|首先介绍|将介绍|将讨论|主要介绍|主要讨论|分为|包括以下几个/

export interface ProposeOptions {
  scope?: ScopeResolution
  /** 关掉索引提案（库没装 sqlite-vec 时） */
  withIndex?: boolean
}

/** 存量优化提案：检测 → 分档 → 可执行载荷。纯读，不写库。 */
export function proposeOptimizations(db: DB, opts: ProposeOptions = {}): OptimizePlan {
  const analysis = analyzeGraph(db, { scope: opts.scope })
  const proposals: OptimizeProposal[] = []

  for (const d of analysis.duplicates) proposals.push(...duplicateProposals(db, d))

  const collapsed = new Set<string>()
  for (const f of analysis.flatten) {
    const p = collapseProposal(f)
    if (!p) continue
    proposals.push(p)
    collapsed.add(f.container.knowledge_id)
  }

  // 过深链：中间层若已被扁平化覆盖，就别重复提；本版没有连续塌缩动作，一律只报告
  for (const chain of analysis.deepChains) {
    const middle = chain.ids.slice(0, -1)
    const uncovered = middle.filter((id) => !collapsed.has(id))
    proposals.push({
      id: proposalId('observe', chain.ids),
      kind: 'observe',
      tier: 'manual',
      reason: `连续单子链 ${chain.depth} 层：${chain.titles.join(' → ')}`,
      evidence: { ids: chain.ids, depth: chain.depth, uncoveredMiddle: uncovered },
      warnings: [
        uncovered.length === 0
          ? '中间层都已在扁平化提案里，处理完那些再看这里'
          : '需要连续 collapse，本版未实现，建议逐条人工判断',
      ],
      targetIds: chain.ids,
      blocked: 'needs-chain-collapse',
    })
  }

  if (opts.withIndex !== false) {
    const idx = indexStale(db, opts.scope?.ids)
    const ids = [...idx.unindexed, ...idx.outdated]
    if (idx.available && ids.length > 0) {
      proposals.push({
        id: proposalId('reindex', ids),
        kind: 'reindex',
        tier: 'auto',
        reason: `向量索引漂移：${idx.outdated.length} 条正文改过未重建、${idx.unindexed.length} 条从未建`,
        evidence: {
          outdated: idx.outdated.length,
          unindexed: idx.unindexed.length,
          sample: ids.slice(0, 10),
        },
        warnings: ['批量脚本绕过 autoIndex 的遗留；不补的话这些节点在语义召回里等于不存在'],
        targetIds: ids,
        reindexIds: ids,
      })
    }
  }

  // 排序：auto → review → manual → observe，同档内按 id 稳定排序
  const order: Record<OptimizeTier, number> = { auto: 0, review: 1, manual: 2, observe: 3 }
  proposals.sort((a, b) => order[a.tier] - order[b.tier] || a.id.localeCompare(b.id))

  const fp = graphFingerprint(db)
  const stats: Record<OptimizeTier, number> = { auto: 0, review: 0, manual: 0, observe: 0 }
  for (const p of proposals) stats[p.tier]++

  return {
    version: OPTIMIZER_VERSION,
    createdAt: new Date().toISOString(),
    scope: analysis.scope,
    nodes: analysis.nodes,
    scopedNodes: analysis.scopedNodes,
    graphFingerprint: fp,
    planHash: createHash('sha1')
      .update(proposals.map((p) => p.id).join(',') + '|' + fp)
      .digest('hex')
      .slice(0, 16),
    proposals,
    stats,
  }
}
