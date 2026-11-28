// 体检结果的修复器（R52）。
//
// kg-doctor 只报不改：报出「含√的积分有 3 份」「中继器父子同名」「某节点挂在已删父节点下」之后，
// 还是得人手一条条改，改错了也没有回头路。这个文件把三件事做成**可执行 + 可整批回滚**：
//
//   merge    把重复节点并入保留节点（子节点上提 / 挂载边、关系边重定向 / 正文合并 / 软删源节点）
//   rename   同父同名但其实是两个概念 → 改名消歧（OSI 和 TCP/IP 各有一个「应用层」不应合并）
//   reparent 修坏节点：父被软删 / 父不存在 / 父链成环
//
// 分工与整条流水线一致：**选哪个留下、合不合，由计划（人或模型）决定；
// 「会不会挂成环」「标题是不是又撞了」「能不能还原」由代码守**。
//
// 两条硬约束：
//   1. dry-run **绝对不能产生任何写**（从 R49 的教训：dry-run 真建了节点却不记账，回滚找不到它）。
//   2. 每一步都要能还原 —— 记账走 apply_batch/apply_batch_item，回滚因此精确到「哪一行被改成什么」。

import type { ApplyBatch, DraftNodeAction, Knowledge, Relation } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { contentHash, nowIso } from '../db/util.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { RelationRepository } from '../repositories/relation-repo.js'
import { ApplyBatchRepository } from '../repositories/apply-batch-repo.js'
import { mergeKey } from '../ingest/knowledge-merge.js'
import type { DoctorReport, DuplicateGroup } from '../ingest/kg-doctor.js'

/** 合并时 keeper 的正文怎么处理。 */
export type MergeContentPolicy =
  /** 保留 keeper 现有正文，源节点的正文丢弃（源节点是空壳时用它） */
  | 'keep'
  /** 两边取长的那份（同一份内容抽了两遍，常有一份漏了后半段） */
  | 'longest'
  /** 两边都留，源节点正文追加到 keeper 后面（怕丢内容时的保守选项） */
  | 'union'
  /**
   * 用 `replacementContent` 整体替换 keeper 正文（模型把两版改写成通顺的一版）。
   *
   * 与 union 的区别不是「拼得好看不好看」，而是**正文由谁负责**：
   * union 的产物是两份原文的机械拼接，逐字可追溯；rewrite 的产物是模型新写的，
   * 一旦模型漏了事实，库里就真的没有了。所以：rewrite 永远进不了 auto，
   * 且必须过长度下限（防截断）才允许落库。
   */
  | 'rewrite'

export type RepairKind = 'merge' | 'rename' | 'reparent' | 'collapse' | 'rewrite'

/** 改写正文的硬下限：再短就只能是从原文里掉了一大段，不是「写得更精炼」。 */
export const REWRITE_MIN_CHARS = 20
/** 改写稿字数 ÷ 原文最长一版字数 的硬下限（低于它视为模型输出被截断）。 */
export const REWRITE_MIN_RATIO = 0.35
export const REWRITE_MAX_CHARS = 200_000

/**
 * 容器正文并进子节点时放哪。
 *
 * - `keep`    容器正文丢弃。**只允许空壳容器**，非空会被拒（丢内容是不可回滚的语义错误）。
 * - `prepend` 作为一段前言放在子节点开头。容器通常是上位主题的导读（「本主题讨论…」），
 *             放开头读起来才顺；但要人先改写成承接句，所以默认 tier 是 review。
 * - `append`  追加到子节点末尾。
 */
export type CollapseContentPolicy = 'keep' | 'prepend' | 'append'

export interface MergeProposal {
  kind: 'merge'
  keepId: string
  absorbIds: string[]
  contentPolicy?: MergeContentPolicy
  /**
   * `contentPolicy='rewrite'` 时的替换正文。
   *
   * 必填非空：说了「改写」却拿不出改写稿，只能拒 ——
   * 悄悄退回 longest 等于把模型的判断丢掉，而调用方以为执行的是改写稿。
   */
  replacementContent?: string
}

export interface RenameProposal {
  kind: 'rename'
  id: string
  /** null = 待定（同名一组里还没决定谁改成什么），这种条目 apply 阶段会被拦下 */
  title: string | null
}

export interface ReparentProposal {
  kind: 'reparent'
  id: string
  /** null = 挂到根级 */
  toParentId: string | null
}

/**
 * 容器塌缩进它唯一的子节点。
 *
 * 为什么不复用 merge：merge 的 keeper 是「存活的吸收方」，源节点并进来；
 * 这里被吸收的是**祖先**，keeper 是它的后代 —— `isAncestor` 护栏会直接拒掉，
 * 因为「把源的孩子提给 keeper」那条路径在祖先被吸收时不成立（keeper 会挂到自己原来的位置上）。
 * 真正的动作是：子节点顶替容器的位置，容器连同正文一起消失。
 */
export interface CollapseProposal {
  kind: 'collapse'
  /** 被塌缩掉的容器，处理后软删 */
  containerId: string
  /** 容器的唯一子节点，提升到容器原来的位置 */
  childId: string
  contentPolicy?: CollapseContentPolicy
}

/**
 * 原地改写一个节点的正文（第 3 步「优化节点内容」）。
 *
 * 为什么不复用 merge：merge 必须吸收另一个节点，而这里只动**一个**节点的正文
 * （比如内容还是半成品、缺步骤/表格/易错点，但没有可合并的对象）。
 * 为什么不复用 rename：rename 只改标题，正文改动要按自己的口径记账 ——
 * 回滚时要还原 content / title / edit_count / content_hash 四项，
 * 借用 rename 的 item 会只还原标题，正文改了却看不出来。
 */
export interface RewriteProposal {
  kind: 'rewrite'
  id: string
  /** 新正文（必填、非空） */
  content: string
  /** 可选：正文重写后原标题不再贴切时一并改 */
  title?: string | null
  /**
   * 可选乐观锁：与库里当前 content_hash 不一致就拒。
   *
   * 全库 graphFingerprint 已经挡「拿旧提案改新库」，但它的粒度是整棵树；
   * 这里再挡一层，是为了让错误信息具体到「这个节点的正文在提案生成后被改过」。
   */
  expectContentHash?: string
}

export type RepairProposal =
  | MergeProposal
  | RenameProposal
  | ReparentProposal
  | CollapseProposal
  | RewriteProposal

export interface RepairPlanMeta {
  /** 从哪类体检结论来的：actionable / nested / suspicious / near-dup / broken */
  from: string
  reason: string
}

export type RepairPlanItem =
  | (MergeProposal & RepairPlanMeta)
  | (RenameProposal & RepairPlanMeta)
  | (ReparentProposal & RepairPlanMeta)
  | (CollapseProposal & RepairPlanMeta)
  | (RewriteProposal & RepairPlanMeta)

export interface RepairItemResult {
  ok: boolean
  proposal: RepairProposal
  /** 失败原因（ok=false 时非空）；单条失败不拦整批 */
  error?: string
  detail?: Record<string, number | string | boolean>
}

export interface RepairRunResult {
  batch: ApplyBatch
  dryRun: boolean
  items: RepairItemResult[]
  stats: Record<string, number>
  /** 正文变了、需要重建向量的节点 id（不补索引的话，合并后的内容是搜不到的） */
  reindex: string[]
}

export interface RepairRollbackResult {
  batch: ApplyBatch | null
  /** 恢复（取消软删）的节点 */
  restored: string[]
  /** 回改的字段数（children / rename / reparent / content） */
  reverted: number
  /** 迁移回源的挂载边 / 关系边数 */
  linksBack: number
  /**
   * 想还原但没能还原的（比如同名边后来又被建过一条）。
   * 回滚做不到完美，但**不能假装完美** —— 记下来让人知道还剩什么。
   */
  skipped: Array<{ target: string; why: string }>
}

interface RawNode {
  knowledge_id: string
  title: string
  content: string
  parent_id: string | null
  deleted_at: string | null
  sort_order: number
  create_time: string
  /** 快照里存原值：回滚时**直接写回**，不靠重算（口径变了就还原不了） */
  content_hash: string
  /**
   * 一并记进快照：回滚要把 edit_count 也还原回去。
   *
   * repo.update() 每次调用都会 edit_count + 1，回滚本身也是一次 update。
   * 不还原它，反复试一次合并就把「编辑次数」刷上去了 —— 面板上看着像被反复改过，
   * 而实际什么都没留下。
   */
  edit_count: number
}

interface QkRow {
  question_id: string
  knowledge_id: string
  source: string
  confidence: number
  create_time: string
}

/** 正文叠加。子串情形直接取长的那份，避免把一段话贴两遍。 */
export function combineContent(
  keeperText: string,
  srcText: string,
  policy: MergeContentPolicy = 'keep',
): string {
  const a = (keeperText ?? '').trim()
  const b = (srcText ?? '').trim()
  if (policy === 'keep') return a
  if (policy === 'rewrite') {
    // 改写稿必须由调用方显式给（MergeProposal.replacementContent）。
    // 这里抛错而不是返回 a：静默退回「保留原文」会让 apply 报告成功、
    // 库里却还是旧正文，事后没人查得出来。
    throw new Error('rewrite 策略要显式传入改写稿，combineContent 不负责生成正文')
  }
  if (policy === 'longest') return b.length > a.length ? b : a
  if (!b) return a
  if (!a) return b
  if (a.includes(b) || b.includes(a)) return a.length >= b.length ? a : b
  return `${a}\n\n${b}`
}

/** 改写稿的字数下限（截断护栏，不是质量判断）。 */
export function minRewriteChars(basisChars: number, ratio = REWRITE_MIN_RATIO): number {
  return Math.max(REWRITE_MIN_CHARS, Math.ceil(Math.max(0, basisChars) * ratio))
}

export type RelationMoveOutcome = 'move' | 'drop-self-loop' | 'drop-duplicate'

export interface RelationMoveStep {
  relation_id: string
  outcome: RelationMoveOutcome
  next_source: string
  next_target: string
}

/**
 * 合并时每条关系边该去哪 —— **纯函数**，dry-run 和真跑共用同一份计划。
 *
 * 两类不能直接迁的：
 *   self-loop  迁完两端变成同一个节点（源↔keeper 本来就互相连着），留着没意义
 *   duplicate  keeper 那侧已经有一条同向同类型的边，表上的 UNIQUE 约束会炸，
 *              而且本质上「同一条关系记两遍」，丢掉旧的那份是对的
 */
export function planRelationMove(
  rels: Relation[],
  fromId: string,
  toId: string,
  exists: (sourceId: string, targetId: string, relationType: string) => boolean,
): RelationMoveStep[] {
  const claimed = new Set<string>()
  return rels.map((r) => {
    const ns = r.source_id === fromId ? toId : r.source_id
    const nt = r.target_id === fromId ? toId : r.target_id
    const base = { relation_id: r.relation_id, next_source: ns, next_target: nt }
    if (ns === nt) return { ...base, outcome: 'drop-self-loop' as const }
    const key = `${ns}|${nt}|${r.relation_type}`
    // 除了库里已有的，还要看**这批里前面那条刚迁过来的**：
    // 只查库的话，源节点上挂着两条等价边时会双双判定为「可迁」，第二条撞主键。
    if (claimed.has(key) || exists(ns, nt, r.relation_type)) {
      return { ...base, outcome: 'drop-duplicate' as const }
    }
    claimed.add(key)
    return { ...base, outcome: 'move' as const }
  })
}

const REPAIR_SOURCE = 'repair'

/** 去掉正文开头「# <title>」那一行（标题只是把节点名又说了一遍，合并后会变成第二个 H1）。 */
export function stripLeadingHeading(text: string, title: string): string {
  const lines = text.split('\n')
  const i = lines.findIndex((l) => l.trim().length > 0)
  if (i < 0) return text
  const m = /^#{1,6}\s+(.+)$/.exec(lines[i]!.trim())
  if (!m) return text
  if (m[1]!.trim() !== title.trim()) return text
  return lines.slice(i + 1).join('\n').trim()
}

export class RepairService {
  private knowledge: KnowledgeRepository
  private relations: RelationRepository
  private batches: ApplyBatchRepository

  constructor(private db: DB) {
    this.knowledge = new KnowledgeRepository(db)
    this.relations = new RelationRepository(db)
    this.batches = new ApplyBatchRepository(db)
  }

  // ---------------- 只读工具（能看见已软删的行，修坏节点必须） ----------------

  /** 直读一行（**不过滤 deleted_at**）：判断成环、恢复源节点都要用。 */
  raw(id: string): RawNode | null {
    if (!id) return null
    const r = this.db
      .prepare(
        `SELECT knowledge_id, title, content, parent_id, deleted_at, sort_order, create_time,
                edit_count, content_hash
         FROM knowledge WHERE knowledge_id = ?`,
      )
      .get(id) as RawNode | undefined
    return r ?? null
  }

  /** ancestorId 是不是 nodeId 的祖先（含自身相等返回 false）。 */
  isAncestor(ancestorId: string, nodeId: string): boolean {
    let cur = this.raw(nodeId)
    const seen = new Set<string>([nodeId])
    while (cur?.parent_id) {
      if (cur.parent_id === ancestorId) return true
      if (seen.has(cur.parent_id)) return false
      seen.add(cur.parent_id)
      cur = this.raw(cur.parent_id)
    }
    return false
  }

  /** 从根到自己的 id 链（含自身）。 */
  chainToRoot(id: string): string[] {
    const chain: string[] = []
    let cur = this.raw(id)
    const seen = new Set<string>()
    while (cur) {
      if (seen.has(cur.knowledge_id)) return chain // 成环就截断
      seen.add(cur.knowledge_id)
      chain.unshift(cur.knowledge_id)
      cur = cur.parent_id ? this.raw(cur.parent_id) : null
    }
    return chain
  }

  private questionsOf(id: string): QkRow[] {
    return this.db
      .prepare('SELECT * FROM question_knowledge WHERE knowledge_id = ?')
      .all(id) as QkRow[]
  }

  private relationsOf(id: string): Relation[] {
    return this.relations.findByKnowledge(id)
  }

  /** 两点之间是否已有同类边（合并时会因此撞车）。 */
  private findRelationByEnds(sourceId: string, targetId: string, type: string): boolean {
    const r = this.db
      .prepare(
        'SELECT 1 AS x FROM relation WHERE source_id = ? AND target_id = ? AND relation_type = ?',
      )
      .get(sourceId, targetId, type)
    return r !== undefined
  }

  /**
   * 把整行还原到指定值（**含 edit_count / content_hash**）。
   *
   * 没走 KnowledgeRepository.update()：那边每次调用都 edit_count + 1 并把回滚本身也记成一次
   * 「编辑」，回滚完留下的痕迹比没回滚时还多。这里一次性写成行；
   * content_hash 按与 update 相同的口径重算（`title\ncontent`），否则索引新鲜度会因为
   * 正文回到旧版本而误判。
   */
  private restoreRow(
    id: string,
    patch: Partial<
      Pick<
        RawNode,
        'title' | 'content' | 'parent_id' | 'deleted_at' | 'edit_count' | 'content_hash'
      >
    >,
  ): boolean {
    const cur = this.raw(id)
    if (!cur) return false
    const sets: string[] = ['update_time = ?']
    const vals: unknown[] = [nowIso()]
    const put = (col: string, v: unknown): void => {
      sets.push(`${col} = ?`)
      vals.push(v)
    }
    if (patch.title !== undefined) put('title', patch.title)
    if (patch.content !== undefined) put('content', patch.content)
    if (patch.parent_id !== undefined) put('parent_id', patch.parent_id)
    if (patch.deleted_at !== undefined) put('deleted_at', patch.deleted_at)
    if (patch.edit_count !== undefined) put('edit_count', patch.edit_count)
    // 给了原值就写回原值；没给（旧批次）才按与 update 相同的口径重算
    if (patch.content_hash !== undefined) put('content_hash', patch.content_hash)
    else if (patch.title !== undefined || patch.content !== undefined) {
      put('content_hash', contentHash(`${patch.title ?? cur.title}\n${patch.content ?? cur.content}`))
    }
    vals.push(id)
    this.db.prepare(`UPDATE knowledge SET ${sets.join(', ')} WHERE knowledge_id = ?`).run(...vals)
    return true
  }

  // ---------------- 执行 ----------------

  /**
   * 执行一批修复建议，**一个批次一条舟**。
   *
   * 单条失败不拦后面（一条标题撞车不该让整批合并作废），失败的进 `items[].error`。
   */
  run(proposals: RepairProposal[], opts: { dryRun?: boolean; note?: string } = {}): RepairRunResult {
    const dryRun = opts.dryRun === true
    // dry-run **不建批次**：建了就会留下一条 stats 写着「合并 2」的空记录，
    // 事后看批次列表像真做过，而且它没有任何 item，回滚也无从下手。
    // 给个虚拟 id（`dry-run`）让调用方的日志/断言有东西可打。
    const batch: ApplyBatch = dryRun
      ? {
          batch_id: 'dry-run',
          draft_id: null,
          source: REPAIR_SOURCE,
          note: opts.note ?? '',
          stats: {},
          rolled_back_at: null,
          create_time: nowIso(),
        }
      : this.batches.create({ source: REPAIR_SOURCE, note: opts.note ?? '' })
    const items: RepairItemResult[] = []
    const reindex = new Set<string>()
    const stats: Record<string, number> = {
      merge: 0,
      rename: 0,
      reparent: 0,
      collapse: 0,
      rewrite: 0,
      failed: 0,
    }

    for (const p of proposals) {
      try {
        if (p.kind === 'merge') {
          const r = this.mergeInto(batch.batch_id, p, dryRun)
          // 校验没过的那条不能算进成功计数：报告写着「合并 1 次」其实一条没动，
          // 比直接报错还难查（人以为成功了）。
          if (r.ok) stats.merge = (stats.merge ?? 0) + 1
          else stats.failed = (stats.failed ?? 0) + 1
          if (r.ok && r.detail?.content_changed === true) reindex.add(p.keepId)
          items.push(r)
        } else if (p.kind === 'rename') {
          const r = this.renameInto(batch.batch_id, p, dryRun)
          if (r.ok) stats.rename = (stats.rename ?? 0) + 1
          else stats.failed = (stats.failed ?? 0) + 1
          if (r.ok && r.detail?.content_changed === true) reindex.add(p.id)
          items.push(r)
        } else if (p.kind === 'reparent') {
          const r = this.reparentInto(batch.batch_id, p, dryRun)
          if (r.ok) stats.reparent = (stats.reparent ?? 0) + 1
          else stats.failed = (stats.failed ?? 0) + 1
          items.push(r)
        } else if (p.kind === 'collapse') {
          const r = this.collapseInto(batch.batch_id, p, dryRun)
          if (r.ok) stats.collapse = (stats.collapse ?? 0) + 1
          else stats.failed = (stats.failed ?? 0) + 1
          if (r.ok && r.detail?.content_changed === true) reindex.add(p.childId)
          items.push(r)
        } else {
          const r = this.rewriteInto(batch.batch_id, p, dryRun)
          if (r.ok) stats.rewrite = (stats.rewrite ?? 0) + 1
          else stats.failed = (stats.failed ?? 0) + 1
          // 改写了正文就一定得重建向量，否则新内容在语义召回里搜不到
          if (r.ok) reindex.add(p.id)
          items.push(r)
        }
      } catch (e) {
        stats.failed = (stats.failed ?? 0) + 1
        items.push({ ok: false, proposal: p, error: e instanceof Error ? e.message : String(e) })
      }
    }

    if (dryRun) return { batch, dryRun, items, stats, reindex: [...reindex] }
    this.batches.setStats(batch.batch_id, stats)
    return {
      batch: this.batches.findById(batch.batch_id)!,
      dryRun,
      items,
      stats,
      reindex: [...reindex],
    }
  }

  /**
   * 把源节点整体并入 keeper。顺序刻意排过：
   * 先搬孩子 → 再搬挂载边/关系边 → 最后才软删源（早删的话这批子节点就成了「挂在已删父下的孤儿」）。
   */
  private mergeInto(
    batchId: string,
    p: MergeProposal,
    dryRun: boolean,
  ): RepairItemResult {
    const keeper = this.raw(p.keepId)
    if (!keeper) return { ok: false, proposal: p, error: `保留节点 ${p.keepId} 不存在` }
    if (keeper.deleted_at !== null) {
      return { ok: false, proposal: p, error: `保留节点 ${p.keepId} 已被删除，不能作为合并目标` }
    }

    const policy = p.contentPolicy ?? 'keep'
    const childrenBatches: Array<{ id: string; parent_id: string | null; edit_count: number }> = []
    const questionsBatches: Array<{ src: string; moved: string[]; dropped: string[] }> = []
    const relationsBatches: Array<{ src: string; moved: string[]; dropped: string[] }> = []
    const sourceSnapshots: Array<{
      node: RawNode
      children: Array<{ knowledge_id: string; parent_id: string | null; edit_count: number }>
      questions: QkRow[]
      relations: Relation[]
    }> = []
    let childrenMoved = 0
    let questionsMoved = 0
    let questionsDropped = 0
    let relationsMoved = 0
    let relationsDropped = 0
    let contentChanged = false

    // ---- 先全量校验：不让「一半合并一半报错」这种半成品状态出现 ----
    const sources: RawNode[] = []
    for (const id of p.absorbIds) {
      if (id === p.keepId) return { ok: false, proposal: p, error: `源节点不能就是保留节点 ${id}` }
      const src = this.raw(id)
      if (!src) return { ok: false, proposal: p, error: `源节点 ${id} 不存在` }
      if (src.deleted_at !== null) {
        return { ok: false, proposal: p, error: `源节点 ${id} 已被删除，无需重复合并` }
      }
      // keeper 若是 src 的后代，把 src 的孩子提给 keeper 会让 keeper 挂到自己的后代下 → 树成环
      if (this.isAncestor(id, p.keepId)) {
        return { ok: false, proposal: p, error: `源节点 ${id} 是保留节点的祖先，合并会让树成环` }
      }
      sources.push(src)
    }
    if (sources.length === 0) return { ok: false, proposal: p, error: '没有要合并的源节点' }

    // 改写稿要在事务外就校验完：进了事务再抛错，前面已经执行的搬孩子/搬边会留在库里
    // （run() 只 catch 到异常，不会自动回滚已提交的部分 —— 于是合并做了一半）。
    let replacement = ''
    if (policy === 'rewrite') {
      replacement = (p.replacementContent ?? '').trim()
      if (!replacement) {
        return {
          ok: false,
          proposal: p,
          error: "contentPolicy='rewrite' 必须给 replacementContent（改写稿），不能空着让它退回保留原文",
        }
      }
      if (replacement.length > REWRITE_MAX_CHARS) {
        return { ok: false, proposal: p, error: `改写稿过长（${replacement.length} 字）` }
      }
      if (replacement === keeper.content.trim()) {
        // 改写稿等于 keeper 原文 → 被并入方的正文一个字都没进来，等于静默丢内容。
        // 这种情况该用 longest/keep，不是 rewrite。
        return {
          ok: false,
          proposal: p,
          error: '改写稿与 keeper 原文完全相同 —— 被并入方的正文没有被吸收，应改用 longest/union 或重新改写',
        }
      }
      const basis = Math.max(keeper.content.trim().length, ...sources.map((s) => s.content.trim().length))
      const floor = minRewriteChars(basis)
      if (replacement.length < floor) {
        return {
          ok: false,
          proposal: p,
          error:
            `改写稿只有 ${replacement.length} 字，原文最长 ${basis} 字（下限 ${floor}）——` +
            '更像模型输出被截断而不是写得更精炼；请检查模型返回或改用 longest/union',
        }
      }
    }

    for (const src of sources) {
      const kids = this.knowledge
        .findChildren(src.knowledge_id)
        .filter((c) => c.knowledge_id !== p.keepId)
        .map((c) => ({
          knowledge_id: c.knowledge_id,
          parent_id: c.parent_id,
          edit_count: c.edit_count,
        }))
      // 快照**不看 dryRun**：dry-run 的报告必须和真跑一模一样，否则「预演」
      // 就成了另一个版本的执行（曾经在别处踩过 dry-run 真建节点的坑）。
      sourceSnapshots.push({
        node: { ...src },
        children: kids,
        questions: this.questionsOf(src.knowledge_id),
        relations: this.relationsOf(src.knowledge_id),
      })
    }

    const run = this.db.transaction(() => {
      const beforeKeeper = keeper.content
      let keeperText = keeper.content

      for (const snap of sourceSnapshots) {
        const src = snap.node
        // 1. 孩子上提
        for (const kid of snap.children) {
          if (!dryRun) this.knowledge.update(kid.knowledge_id, { parent_id: p.keepId })
          childrenBatches.push({ id: kid.knowledge_id, parent_id: kid.parent_id, edit_count: kid.edit_count })
          childrenMoved++
        }

        // 2. 挂载边：keeper 上已有同一道题的就丢掉旧边（留着就是指向已删节点的悬空边）
        const existing = new Set(
          this.questionsOf(p.keepId).map((q) => q.question_id),
        )
        const movedQ: string[] = []
        const droppedQ: string[] = []
        for (const q of snap.questions) {
          if (existing.has(q.question_id)) {
            if (!dryRun) {
              this.db
                .prepare(
                  'DELETE FROM question_knowledge WHERE question_id = ? AND knowledge_id = ?',
                )
                .run(q.question_id, src.knowledge_id)
            }
            droppedQ.push(q.question_id)
            questionsDropped++
          } else {
            if (!dryRun) {
              this.db
                .prepare(
                  'UPDATE question_knowledge SET knowledge_id = ? WHERE question_id = ? AND knowledge_id = ?',
                )
                .run(p.keepId, q.question_id, src.knowledge_id)
            }
            existing.add(q.question_id)
            movedQ.push(q.question_id)
            questionsMoved++
          }
        }
        questionsBatches.push({ src: src.knowledge_id, moved: movedQ, dropped: droppedQ })

        // 3. 关系边：先算每条的归宿，再照着执行。
        //
        //    刻意没直接用 relations.migrate()：它只回 moved/dropped 两个计数，
        //    拼不出「具体哪一条迁走了、哪一条因为重复被删了」——
        //    记账不全的东西回滚时就真的还原不回来（记个 COUNT 等于没记）。
        const steps = planRelationMove(snap.relations, src.knowledge_id, p.keepId, (sid, tid, type) =>
          this.findRelationByEnds(sid, tid, type),
        )
        for (const step of steps) {
          if (dryRun) continue
          if (step.outcome === 'move') {
            this.db
              .prepare('UPDATE relation SET source_id = ?, target_id = ? WHERE relation_id = ?')
              .run(step.next_source, step.next_target, step.relation_id)
          } else {
            this.db.prepare('DELETE FROM relation WHERE relation_id = ?').run(step.relation_id)
          }
        }
        relationsBatches.push({
          src: src.knowledge_id,
          moved: steps.filter((s) => s.outcome === 'move').map((s) => s.relation_id),
          dropped: steps.filter((s) => s.outcome !== 'move').map((s) => s.relation_id),
        })
        relationsMoved += steps.filter((s) => s.outcome === 'move').length
        relationsDropped += steps.filter((s) => s.outcome !== 'move').length

        // 4. 正文：rewrite 直接用改写稿（多源时也只有一版，模型已把全部源并进来）
        keeperText = policy === 'rewrite' ? replacement : combineContent(keeperText, src.content, policy)

        // 5. 软删源节点
        if (!dryRun) this.knowledge.softDelete(src.knowledge_id)
      }

      contentChanged = keeperText !== beforeKeeper
      if (contentChanged && !dryRun) {
        this.knowledge.update(p.keepId, { content: keeperText })
      }

      if (dryRun) return

      // ---- 记账：source 一条（含边快照），孩子/正文各一条 ----
      for (let i = 0; i < sourceSnapshots.length; i++) {
        const snap = sourceSnapshots[i]!
        this.batches.addItem(batchId, {
          action: 'merge',
          knowledge_id: snap.node.knowledge_id,
          before: {
            kind: 'merge-source',
            node: snap.node,
            children: snap.children,
            questions: snap.questions,
            relations: snap.relations,
          },
          after: {
            kind: 'merge-source',
            keep_id: p.keepId,
            deleted_at: nowIso(),
            moved_children: childrenBatches.map((c) => c.id),
            moved_questions: questionsBatches[i]?.moved ?? [],
            dropped_questions: questionsBatches[i]?.dropped ?? [],
            moved_relations: relationsBatches[i]?.moved ?? [],
            dropped_relations: relationsBatches[i]?.dropped ?? [],
          },
        })
      }
      for (const kid of childrenBatches) {
        this.batches.addItem(batchId, {
          action: 'reparent',
          knowledge_id: kid.id,
          before: { kind: 'merge-child', parent_id: kid.parent_id, edit_count: kid.edit_count },
          after: { kind: 'merge-child', parent_id: p.keepId },
        })
      }
      if (contentChanged) {
        this.batches.addItem(batchId, {
          action: 'update',
          knowledge_id: p.keepId,
          before: {
            kind: 'merge-content',
            content: keeper.content,
            edit_count: keeper.edit_count,
            content_hash: keeper.content_hash,
          },
          after: { kind: 'merge-content', content: keeperText },
        })
      }
    })

    run()

    return {
      ok: true,
      proposal: p,
      detail: {
        children_moved: childrenMoved,
        questions_moved: questionsMoved,
        questions_dropped: questionsDropped,
        relations_moved: relationsMoved,
        relations_dropped: relationsDropped,
        content_changed: contentChanged,
      },
    }
  }

  /** 改名消歧。标题不是「随便起」：撞车（含剥掉括注后撞车）一律拒。 */
  private renameInto(batchId: string, p: RenameProposal, dryRun: boolean): RepairItemResult {
    const node = this.raw(p.id)
    if (!node) return { ok: false, proposal: p, error: `节点 ${p.id} 不存在` }
    if (node.deleted_at !== null) return { ok: false, proposal: p, error: `节点 ${p.id} 已被删除` }
    const next = (p.title ?? '').trim()
    if (!next) return { ok: false, proposal: p, error: '未指定新标题（区分两个同名概念必须先定名）' }
    if (next === node.title.trim()) {
      return { ok: false, proposal: p, error: '新标题与旧标题完全相同，不产生任何区分效果' }
    }
    if (next.length > 60) return { ok: false, proposal: p, error: `标题过长（${next.length} 字，上限 60）` }
    const wantKey = mergeKey(next)
    if (!wantKey) return { ok: false, proposal: p, error: '新标题去掉编号/标点/括注后为空' }
    const siblings = this.knowledge.findChildren(node.parent_id)
    for (const s of siblings) {
      if (s.knowledge_id === p.id) continue
      if (mergeKey(s.title) === wantKey) {
        return {
          ok: false,
          proposal: p,
          // 要说清「凭什么算撞名」：只加括注/改标点不改核心词，剥完之后还是同一个名字
          error:
            `剥掉编号、标点与括注后仍是「${wantKey}」，和同层的「${s.title}」（${s.knowledge_id}）` +
            '撞在一起；换个说法等于没改。要改的是核心词（适用情形/方法名/章节语境），例如「含根号的积分：三角代换」。',
        }
      }
    }

    if (!dryRun) {
      this.knowledge.update(p.id, { title: next })
      this.batches.addItem(batchId, {
        action: 'rename',
        knowledge_id: p.id,
        before: {
          kind: 'rename',
          title: node.title,
          edit_count: node.edit_count,
          content_hash: node.content_hash,
        },
        after: { kind: 'rename', title: next },
      })
    }
    return { ok: true, proposal: p, detail: { from: node.title, to: next, content_changed: false } }
  }

  /** 改挂父节点（修「父被删/父不存在/父链成环」）。 */
  private reparentInto(batchId: string, p: ReparentProposal, dryRun: boolean): RepairItemResult {
    const node = this.raw(p.id)
    if (!node) return { ok: false, proposal: p, error: `节点 ${p.id} 不存在` }
    if (node.deleted_at !== null) return { ok: false, proposal: p, error: `节点 ${p.id} 已被删除` }
    if (p.toParentId !== null) {
      const target = this.raw(p.toParentId)
      if (!target) return { ok: false, proposal: p, error: `目标父节点 ${p.toParentId} 不存在` }
      if (target.deleted_at !== null) {
        return { ok: false, proposal: p, error: `目标父节点 ${p.toParentId} 已被删除` }
      }
      if (p.toParentId === p.id) return { ok: false, proposal: p, error: '不能挂到自己身上' }
      // 挂到自己的后代下面 = 父链成环，父级 JOIN 会把整条链查崩
      if (this.isAncestor(p.id, p.toParentId)) {
        return { ok: false, proposal: p, error: `目标 ${p.toParentId} 是自己子树里的节点，改挂会成环` }
      }
    }
    if (node.parent_id === p.toParentId) {
      return { ok: false, proposal: p, error: '父节点没有变化，无需改挂' }
    }

    if (!dryRun) {
      this.knowledge.update(p.id, { parent_id: p.toParentId })
      this.batches.addItem(batchId, {
        action: 'reparent',
        knowledge_id: p.id,
        before: { kind: 'reparent', parent_id: node.parent_id, edit_count: node.edit_count },
        after: { kind: 'reparent', parent_id: p.toParentId },
      })
    }
    return { ok: true, proposal: p, detail: { content_changed: false } }
  }

  /**
   * 容器塌缩进唯一子节点：子上提一层顶替容器，容器（连同正文）消失。
   *
   * 校验刻意严：只要有第二个孩子就拒 —— 那说明这个容器正在做分组，
   * 塌掉它会把兄弟节点全变成孤儿。
   */
  private collapseInto(batchId: string, p: CollapseProposal, dryRun: boolean): RepairItemResult {
    const container = this.raw(p.containerId)
    if (!container) return { ok: false, proposal: p, error: `容器 ${p.containerId} 不存在` }
    if (container.deleted_at !== null) {
      return { ok: false, proposal: p, error: `容器 ${p.containerId} 已被删除` }
    }
    const child = this.raw(p.childId)
    if (!child) return { ok: false, proposal: p, error: `子节点 ${p.childId} 不存在` }
    if (child.deleted_at !== null) return { ok: false, proposal: p, error: `子节点 ${p.childId} 已被删除` }
    if (child.parent_id !== p.containerId) {
      return {
        ok: false,
        proposal: p,
        error: `子节点当前挂在 ${child.parent_id ?? '<根>'} 下，不是 ${p.containerId} 的孩子`,
      }
    }
    const kids = this.knowledge.findChildren(p.containerId).filter((c) => c.deleted_at === null)
    if (kids.length !== 1) {
      return {
        ok: false,
        proposal: p,
        error: `容器有 ${kids.length} 个存活子节点，塌缩会让其余 ${kids.length - 1} 个变成孤儿；只有唯一子节点才能塌`,
      }
    }

    const containerText = container.content.trim()
    const policy: CollapseContentPolicy =
      p.contentPolicy ?? (containerText.length === 0 ? 'keep' : 'prepend')
    if (policy === 'keep' && containerText.length > 0) {
      // 「丢正文」不能是默认行为，也不能靠调用方记得传对参数
      return {
        ok: false,
        proposal: p,
        error: `容器有 ${containerText.length} 字正文，contentPolicy='keep' 会把它丢掉；改用 prepend/append`,
      }
    }
    // 容器正文若以「# 容器标题」开头，并进子节点后就是一个节点里挂两个 H1，
    // 而且那行标题只是把父名又说了一遍。剥掉它再拼。
    const containerBody = stripLeadingHeading(containerText, container.title)

    // 边先算好再执行，dry-run 与真跑共用同一份计划
    const questions = this.questionsOf(container.knowledge_id)
    const relations = this.relationsOf(container.knowledge_id)
    const existingQ = new Set(this.questionsOf(child.knowledge_id).map((q) => q.question_id))
    const movedQ: string[] = []
    const droppedQ: string[] = []
    for (const q of questions) {
      if (existingQ.has(q.question_id)) droppedQ.push(q.question_id)
      else {
        existingQ.add(q.question_id)
        movedQ.push(q.question_id)
      }
    }
    const steps = planRelationMove(relations, container.knowledge_id, child.knowledge_id, (sid, tid, type) =>
      this.findRelationByEnds(sid, tid, type),
    )
    const movedR = steps.filter((s) => s.outcome === 'move').map((s) => s.relation_id)
    const droppedR = steps.filter((s) => s.outcome !== 'move').map((s) => s.relation_id)

    const nextContent =
      policy === 'keep'
        ? child.content
        : policy === 'prepend'
          ? `${containerBody}\n\n${child.content}`.trim()
          : `${child.content.trimEnd()}\n\n${containerBody}`.trim()
    const contentChanged = nextContent !== child.content
    const nextParent = container.parent_id

    const run = this.db.transaction(() => {
      if (dryRun) return
      // 顺序与 merge 同理：先搬边 → 再改子节点 → 最后软删容器
      for (const q of movedQ) {
        this.db
          .prepare('UPDATE question_knowledge SET knowledge_id = ? WHERE question_id = ? AND knowledge_id = ?')
          .run(child.knowledge_id, q, container.knowledge_id)
      }
      for (const q of droppedQ) {
        this.db
          .prepare('DELETE FROM question_knowledge WHERE question_id = ? AND knowledge_id = ?')
          .run(q, container.knowledge_id)
      }
      for (const step of steps) {
        if (step.outcome === 'move') {
          this.db
            .prepare('UPDATE relation SET source_id = ?, target_id = ? WHERE relation_id = ?')
            .run(step.next_source, step.next_target, step.relation_id)
        } else {
          this.db.prepare('DELETE FROM relation WHERE relation_id = ?').run(step.relation_id)
        }
      }
      // 正文没变就别写 content：update 每次调用都会 edit_count+1，
      // 空壳容器塌缩时正文其实一个字没动，不该留下「编辑过」的痕迹。
      this.knowledge.update(
        child.knowledge_id,
        contentChanged ? { parent_id: nextParent, content: nextContent } : { parent_id: nextParent },
      )
      this.knowledge.softDelete(container.knowledge_id)

      // 一条 item 装下整件事：容器快照（含边） + 子节点原貌。
      // 拆成三条会让 rollback 的三趟各管一段，中间任一条缺失就还原不全。
      this.batches.addItem(batchId, {
        action: 'collapse',
        knowledge_id: container.knowledge_id,
        before: {
          kind: 'collapse',
          container,
          child: {
            knowledge_id: child.knowledge_id,
            parent_id: child.parent_id,
            content: child.content,
            edit_count: child.edit_count,
            content_hash: child.content_hash,
          },
          questions,
          relations,
        },
        after: {
          kind: 'collapse',
          container_id: container.knowledge_id,
          child_id: child.knowledge_id,
          deleted_at: nowIso(),
          content_policy: policy,
          moved_questions: movedQ,
          dropped_questions: droppedQ,
          moved_relations: movedR,
          dropped_relations: droppedR,
          content_changed: contentChanged,
        },
      })
    })
    run()

    return {
      ok: true,
      proposal: p,
      detail: {
        child_moved_to: nextParent ?? '<root>',
        content_policy: policy,
        questions_moved: movedQ.length,
        questions_dropped: droppedQ.length,
        relations_moved: movedR.length,
        relations_dropped: droppedR.length,
        content_changed: contentChanged,
      },
    }
  }

  /**
   * 原地改写一个节点的正文（可一并改标题）。
   *
   * 这里的校验全部是**防数据损失**，不是审美判断：
   * 空正文、短到像被截断、与原文一字不差、标题撞兄弟 —— 四种都拒。
   */
  private rewriteInto(batchId: string, p: RewriteProposal, dryRun: boolean): RepairItemResult {
    const node = this.raw(p.id)
    if (!node) return { ok: false, proposal: p, error: `节点 ${p.id} 不存在` }
    if (node.deleted_at !== null) return { ok: false, proposal: p, error: `节点 ${p.id} 已被删除` }

    const next = (p.content ?? '').trim()
    if (!next) {
      return { ok: false, proposal: p, error: '新正文为空 —— 改写不能把正文清空（清空请走删除，那有单独的记账）' }
    }
    if (next.length < REWRITE_MIN_CHARS) {
      return {
        ok: false,
        proposal: p,
        error: `新正文只有 ${next.length} 字（下限 ${REWRITE_MIN_CHARS}），疑似模型输出被截断`,
      }
    }
    if (next.length > REWRITE_MAX_CHARS) {
      return { ok: false, proposal: p, error: `新正文过长（${next.length} 字，上限 ${REWRITE_MAX_CHARS}）` }
    }
    if (next === node.content.trim()) {
      return { ok: false, proposal: p, error: '新正文与旧正文完全相同，不产生任何改动' }
    }
    if (p.expectContentHash && p.expectContentHash !== node.content_hash) {
      return {
        ok: false,
        proposal: p,
        error:
          `正文在提案生成后被改过（期望 ${p.expectContentHash.slice(0, 8)}，实际 ${node.content_hash.slice(0, 8)}），` +
          '请重新生成提案再执行',
      }
    }

    // 标题可选。给了就必须真的不同、且不与其他兄弟的归一键撞车
    // （同父下两个「同名」是录入事故，正是这套流水线要消灭的东西，不能自己制造）
    let nextTitle: string | null = null
    if (typeof p.title === 'string' && p.title.trim()) {
      const t = p.title.trim()
      if (t !== node.title.trim()) {
        if (t.length > 60) return { ok: false, proposal: p, error: `标题过长（${t.length} 字，上限 60）` }
        const wantKey = mergeKey(t)
        if (!wantKey) return { ok: false, proposal: p, error: '新标题去掉编号/标点/括注后为空' }
        for (const s of this.knowledge.findChildren(node.parent_id)) {
          if (s.knowledge_id === p.id) continue
          if (mergeKey(s.title) === wantKey) {
            return {
              ok: false,
              proposal: p,
              error: `同父下已有「${s.title}」（${s.knowledge_id}），改名会造出新的同名节点`,
            }
          }
        }
        nextTitle = t
      }
    }

    const run = this.db.transaction(() => {
      if (dryRun) return
      this.knowledge.update(p.id, nextTitle ? { content: next, title: nextTitle } : { content: next })
      // 一条 item 记全四项：正文 / 标题 / edit_count / content_hash。
      // 少记 content_hash，回滚后索引新鲜度会按旧 hash 重算而误判「已更新」。
      this.batches.addItem(batchId, {
        action: 'rewrite',
        knowledge_id: p.id,
        before: {
          kind: 'rewrite',
          content: node.content,
          title: node.title,
          edit_count: node.edit_count,
          content_hash: node.content_hash,
        },
        after: {
          kind: 'rewrite',
          title: nextTitle ?? node.title,
          chars_before: node.content.trim().length,
          chars_after: next.length,
        },
      })
    })
    run()

    return {
      ok: true,
      proposal: p,
      detail: {
        content_changed: true,
        chars_before: node.content.trim().length,
        chars_after: next.length,
        title_changed: nextTitle !== null,
      },
    }
  }

  // ---------------- 回滚 ----------------

  /**
   * 按批次还原。刻意分三趟：
   *   1. 先把被软删的源节点取消删除（孩子的 parent_id 要指回它还活着的节点）
   *   2. 再倒序还原字段（孩子挂回 / 标题 / 父节点 / keeper 正文）
   *   3. 最后把挂载边和关系边搬回源节点
   *
   * 合并时有冲突的边被删掉了（比如 keeper 上已有同一道题），重建时可能再次撞车 ——
   * 这种记为 skipped，**绝不用「删掉新边换旧边」的方式强行还原**。
   */
  rollback(batchId: string, opts: { dryRun?: boolean } = {}): RepairRollbackResult {
    const batch = this.batches.findById(batchId)
    if (!batch) return { batch: null, restored: [], reverted: 0, linksBack: 0, skipped: [] }
    if (batch.source !== REPAIR_SOURCE) {
      throw new Error(`批次 ${batchId} 来源为 ${batch.source}，不是体检修复批次，不能用 kg-repair 回滚`)
    }
    if (batch.rolled_back_at) {
      throw new Error(`批次 ${batchId} 已于 ${batch.rolled_back_at} 回滚过，不重复执行`)
    }
    const items = this.batches.findItems(batchId)
    const dryRun = opts.dryRun === true
    const restored: string[] = []
    const skipped: Array<{ target: string; why: string }> = []
    let reverted = 0
    let linksBack = 0

    const run = this.db.transaction(() => {
      // 趟 1：取消软删
      for (const it of items) {
        const kind1 = (it.after as Record<string, unknown>)?.kind
        if (kind1 !== 'merge-source' && kind1 !== 'collapse') continue
        const b = it.before as Record<string, unknown>
        // collapse 的容器快照在 before.container，merge 的在 before.node
        const node = (kind1 === 'collapse' ? b.container : b.node) as RawNode | undefined
        if (!node) continue
        if (!dryRun) {
          this.restoreRow(it.knowledge_id, {
            parent_id: node.parent_id,
            title: node.title,
            content: node.content,
            deleted_at: node.deleted_at,
            edit_count: node.edit_count,
            content_hash: node.content_hash,
          })
        }
        restored.push(it.knowledge_id)
      }

      // 趟 2：字段还原（倒序）
      for (const it of items) {
        const after = it.after as Record<string, unknown>
        const before = it.before as Record<string, unknown>
        const kind = after.kind
        if (kind === 'merge-source') continue
        if (kind !== 'collapse' && !this.raw(it.knowledge_id)) {
          skipped.push({ target: it.knowledge_id, why: '节点已不存在' })
          continue
        }
        if (kind === 'collapse') {
          // collapse 的 item 记在容器 id 上，要还原的却是子节点
          const after2 = it.after as Record<string, unknown>
          const childId = typeof after2.child_id === 'string' ? after2.child_id : null
          const childSnap = before.child as Record<string, unknown> | undefined
          if (childId && childSnap && this.raw(childId)) {
            if (!dryRun) {
              this.restoreRow(childId, {
                parent_id: typeof childSnap.parent_id === 'string' ? childSnap.parent_id : null,
                content: typeof childSnap.content === 'string' ? childSnap.content : undefined,
                edit_count:
                  typeof childSnap.edit_count === 'number' ? childSnap.edit_count : undefined,
                content_hash:
                  typeof childSnap.content_hash === 'string' ? childSnap.content_hash : undefined,
              })
            }
            reverted++
          } else {
            skipped.push({ target: childId ?? it.knowledge_id, why: '子节点已不存在，无法还原父位置与正文' })
          }
          continue
        }
        if (kind === 'merge-child' || kind === 'reparent') {
          const prev = typeof before.parent_id === 'string' ? before.parent_id : null
          if (!dryRun) {
            this.restoreRow(it.knowledge_id, {
              parent_id: prev,
              edit_count: typeof before.edit_count === 'number' ? before.edit_count : undefined,
              content_hash: typeof before.content_hash === 'string' ? before.content_hash : undefined,
            })
          }
          reverted++
        } else if (kind === 'rename') {
          if (typeof before.title === 'string' && !dryRun) {
            this.restoreRow(it.knowledge_id, {
              title: before.title,
              edit_count: typeof before.edit_count === 'number' ? before.edit_count : undefined,
              content_hash: typeof before.content_hash === 'string' ? before.content_hash : undefined,
            })
          }
          reverted++
        } else if (kind === 'merge-content') {
          if (typeof before.content === 'string' && !dryRun) {
            this.restoreRow(it.knowledge_id, {
              content: before.content,
              edit_count: typeof before.edit_count === 'number' ? before.edit_count : undefined,
              content_hash: typeof before.content_hash === 'string' ? before.content_hash : undefined,
            })
          }
          reverted++
        } else if (kind === 'rewrite') {
          if (!dryRun) {
            // 正文和标题都可能被改过，两个都还原；restoreRow 只在字段存在时才写，
            // 所以没改标题的那次不会把标题误写成 undefined。
            this.restoreRow(it.knowledge_id, {
              content: typeof before.content === 'string' ? before.content : undefined,
              title: typeof before.title === 'string' ? before.title : undefined,
              edit_count: typeof before.edit_count === 'number' ? before.edit_count : undefined,
              content_hash: typeof before.content_hash === 'string' ? before.content_hash : undefined,
            })
          }
          reverted++
        }
      }

      // 趟 3：边搬回去
      for (const it of items) {
        const after = it.after as Record<string, unknown>
        // collapse 的边是从容器搬到 child，还原方向相反但结构一致：
        // src 仍是 item 的 knowledge_id（容器），吸收方是 after.child_id
        if (after.kind !== 'merge-source' && after.kind !== 'collapse') continue
        const before = it.before as Record<string, unknown>
        const src = it.knowledge_id
        const keepId =
          typeof after.keep_id === 'string'
            ? after.keep_id
            : typeof after.child_id === 'string'
              ? after.child_id
              : null
        if (!keepId) continue

        const qs = (before.questions ?? []) as QkRow[]
        // 必须分「当时是搬走还是丢弃」，不能只看这条边现在在哪：
        // keeper 本来就挂着 q1、源上也有 q1（合并时源那份被判重复丢掉了）。
        // 若回滚时只问「q1 现在在哪」，就会把 keeper 自有那条当成搬过去的、顺手搬走——
        // 表面上还原了，实际把 keeper 原有的挂载弄丢了。
        const movedQ = new Set((after.moved_questions ?? []) as string[])
        const droppedQ = new Set((after.dropped_questions ?? []) as string[])
        for (const q of qs) {
          const rows = this.db
            .prepare('SELECT knowledge_id AS k FROM question_knowledge WHERE question_id = ?')
            .all(q.question_id) as Array<{ k: string }>
          const at = rows.map((x) => x.k)
          if (at.includes(src)) continue // 已经回到源节点上
          const wasDropped = droppedQ.has(q.question_id)
          const wasMoved = movedQ.has(q.question_id) || (!wasDropped && at.includes(keepId))
          if (!wasMoved && !wasDropped) continue
          if (dryRun) {
            linksBack++
            continue
          }
          if (wasMoved && at.includes(keepId)) {
            this.db
              .prepare(
                'UPDATE question_knowledge SET knowledge_id = ? WHERE question_id = ? AND knowledge_id = ?',
              )
              .run(src, q.question_id, keepId)
          } else {
            // 被丢掉的那份（或搬走后又被别人删了）重新插回源节点
            try {
              this.db
                .prepare(
                  `INSERT INTO question_knowledge (question_id, knowledge_id, source, confidence, create_time)
                   VALUES (?, ?, ?, ?, ?)`,
                )
                .run(q.question_id, src, q.source, q.confidence, q.create_time)
            } catch {
              skipped.push({ target: `qk:${q.question_id}->${src}`, why: '源节点上已存在同一条挂载边' })
              continue
            }
          }
          linksBack++
        }

        const rels = (before.relations ?? []) as Relation[]
        const movedR = new Set((after.moved_relations ?? []) as string[])
        const droppedR = new Set((after.dropped_relations ?? []) as string[])
        for (const r of rels) {
          const cur = this.relations.findById(r.relation_id)
          if (cur && cur.source_id === r.source_id && cur.target_id === r.target_id) continue
          const wasDropped = droppedR.has(r.relation_id)
          const wasMoved = movedR.has(r.relation_id) || (!wasDropped && cur !== null)
          if (!wasMoved && !wasDropped) continue
          if (dryRun) {
            linksBack++
            continue
          }
          // 边还在（当时是 move）→ 把端点改回去；边没了（当时因自环/重复被删）→ 重建
          if (wasMoved && cur) {
            this.db
              .prepare('UPDATE relation SET source_id = ?, target_id = ? WHERE relation_id = ?')
              .run(r.source_id, r.target_id, r.relation_id)
            linksBack++
          } else {
            try {
              this.db
                .prepare(
                  `INSERT INTO relation (relation_id, source_id, target_id, relation_type, weight, source, review_status, create_time)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  r.relation_id,
                  r.source_id,
                  r.target_id,
                  r.relation_type,
                  r.weight,
                  r.source,
                  r.review_status,
                  r.create_time,
                )
              linksBack++
            } catch {
              skipped.push({ target: `rel:${r.relation_id}`, why: '关系边无法重建（可能已存在等价边）' })
            }
          }
        }
      }

      if (!dryRun) this.batches.markRolledBack(batchId)
    })

    run()
    return { batch: this.batches.findById(batchId), restored, reverted, linksBack, skipped }
  }

  // ---------------- 计划生成 ----------------

  /**
   * 体检报告 → 修复建议。**不碰库**，生成的东西要人过一眼再 apply。
   *
   * 定「保留谁」全由代码算（有子树的优先 > 正文长 > 挂载题多 > 建得早），不给模型：
   * 这一步如果让模型挑，同样的输入两次可能给两个答案，回滚时就没法复现。
   */
  planFromReport(
    report: DoctorReport,
    opts: { includeSuspicious?: boolean; brokenFallbackToRoot?: boolean } = {},
  ): RepairPlanItem[] {
    const out: RepairPlanItem[] = []
    const includeSuspicious = opts.includeSuspicious === true

    for (const g of report.duplicateGroups) {
      if (g.level === 'info') continue
      if (g.level === 'suspicious' && !includeSuspicious) continue

      if (g.level === 'nested') {
        // 父子同名：留父（它是那一层的分组），给子节点改名
        const parentId = pickContainer(g, this.db)
        for (const n of g.nodes) {
          if (n.knowledge_id === parentId) continue
          out.push({
            kind: 'rename',
            id: n.knowledge_id,
            title: null,
            from: 'nested',
            reason: `父子同名「${g.key}」，保留「${g.nodes.find((x) => x.knowledge_id === parentId)?.title ?? parentId}」为分组名，子节点待改名`,
          })
        }
        continue
      }

      const ids = g.nodes.map((n) => n.knowledge_id)
      const keepId = pickKeeper(ids, this.db)
      if (g.similarity >= 0.6) {
        out.push({
          kind: 'merge',
          keepId,
          absorbIds: ids.filter((x) => x !== keepId),
          contentPolicy: 'longest',
          from: g.level,
          reason: `同名且正文重合 ${g.similarity} → 合并到正文最全的一份`,
        })
      } else {
        // 相似度低：多半是同一张母表拆成了几份、名字却都用了表名（实测「含√的积分」3 份，0.35）
        for (const id of ids) {
          if (id === keepId) continue
          out.push({
            kind: 'rename',
            id,
            title: null,
            from: g.level,
            reason: `与「${g.nodes.find((n) => n.knowledge_id === keepId)?.title ?? keepId}」同名但正文只重合 ${g.similarity}，是不同内容 → 各自改名`,
          })
        }
      }
    }

    for (const p of report.nearDuplicates) {
      const ids = [p.a.knowledge_id, p.b.knowledge_id]
      const keep = pickKeeper(ids, this.db)
      out.push({
        kind: 'merge',
        keepId: keep,
        absorbIds: ids.filter((x) => x !== keep),
        contentPolicy: 'union',
        from: 'near-dup',
        reason: `标题不同但正文重合 ${p.similarity} → 疑似同一份内容抽了两遍（正文两边都留）`,
      })
    }

    for (const b of report.broken) {
      const target = this.nearestLiveAncestor(b.knowledge_id, opts.brokenFallbackToRoot !== false)
      if (target === undefined) continue
      out.push({
        kind: 'reparent',
        id: b.knowledge_id,
        toParentId: target,
        from: 'broken',
        reason: brokenReasonText(b.reason, target),
      })
    }

    return out
  }

  /**
   * 往上找第一个还活着的祖先；根都不行的话返回 null（挂到根级）。
   * 返回 undefined = 无从下手（节点自身就在链里套着，不敢动）。
   */
  nearestLiveAncestor(id: string, fallbackToRoot: boolean): string | null | undefined {
    const chain = this.chainToRoot(id)
    // chain 里最后一个是自己，往前找第一个存在的父级
    for (let i = chain.length - 2; i >= 0; i--) {
      const p = this.raw(chain[i]!)
      if (p && p.deleted_at === null) return p.knowledge_id
    }
    return fallbackToRoot ? null : undefined
  }
}

function brokenReasonText(reason: string, target: string | null): string {
  const base =
    reason === 'parent-deleted'
      ? '父节点已被删除（面板 JOIN 后连它一起查不出来）'
      : reason === 'parent-missing'
        ? '父节点不存在'
        : '父链成环'
  return `${base} → ${target ? '上提到最近的存活祖先' : '挂到根级'}`
}

/** 同一组里谁是「容器」（有子节点的那个）：父子同名时留它当分组名更有信息量。 */
function pickContainer(g: DuplicateGroup, db: DB): string {
  for (const n of g.nodes) {
    const r = db
      .prepare('SELECT COUNT(*) AS c FROM knowledge WHERE parent_id = ? AND deleted_at IS NULL')
      .get(n.knowledge_id) as { c: number }
    if (r.c > 0) return n.knowledge_id
  }
  return g.nodes[0]!.knowledge_id
}

/**
 * 合并时保留谁：有子树的 > 正文长的 > 挂载题多的 > 建得早的。
 * 全程确定性排序，同一份报告必须算出同一个 keeper。
 */
export function pickKeeper(ids: string[], db: DB): string {
  const scored = ids.map((id) => {
    const row = db
      .prepare(
        `SELECT k.content AS content, k.create_time AS create_time,
                (SELECT COUNT(*) FROM knowledge c WHERE c.parent_id = k.knowledge_id AND c.deleted_at IS NULL) AS kids,
                (SELECT COUNT(*) FROM question_knowledge q WHERE q.knowledge_id = k.knowledge_id) AS qs
         FROM knowledge k WHERE k.knowledge_id = ?`,
      )
      .get(id) as { content: string; create_time: string; kids: number; qs: number } | undefined
    return {
      id,
      kids: row?.kids ?? 0,
      len: (row?.content ?? '').trim().length,
      qs: row?.qs ?? 0,
      create_time: row?.create_time ?? '',
    }
  })
  scored.sort(
    (a, b) =>
      b.kids - a.kids || b.len - a.len || b.qs - a.qs || a.create_time.localeCompare(b.create_time),
  )
  return scored[0]!.id
}
