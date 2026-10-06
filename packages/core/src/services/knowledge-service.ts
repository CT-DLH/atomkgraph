// 知识库服务（唯一业务实现处，计划书模块1/3）
// 职责：编排 Repository + 布局算法，提供构建、树/列表查询、讲解取数等业务能力。

import type { Knowledge, KnowledgeType, KnowledgeSource, KnowledgeRevision } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository, type UpdateKnowledgeInput } from '../repositories/knowledge-repo.js'
import { TagRepository } from '../repositories/tag-repo.js'
import { RelationRepository } from '../repositories/relation-repo.js'
import { RevisionRepository } from '../repositories/revision-repo.js'
import { assignPosition, assignOrphanPosition, SpatialGrid, type PositionedNode } from '../layout.js'

/** 树视图节点（含子节点递归）。 */
export interface KnowledgeTreeNode {
  knowledge: Knowledge
  children: KnowledgeTreeNode[]
}

/**
 * 树视图的「瘦身版」节点：**只给名称与结构，不给讲解正文**。
 *
 * 为什么需要它：完整 `KnowledgeTreeNode` 每个节点都带 `content`（Markdown 讲解）、
 * `content_hash`、SM-2 参数、阅读计数、时间戳等 20+ 字段。浏览一个几百节点的
 * 知识体系时，正文占返回体积的 95% 以上，而调用方（AI / MCP）此时只想知道
 * 「有哪些节点、怎么组织」——正文需要时再用 `detail(id)` 单点取。
 *
 * 字段全部短名（`id` / `title` / `child_count`），因为这个结构会被直接
 * 序列化进模型上下文，键名本身也是上下文成本。
 */
export interface KnowledgeOutlineNode {
  id: string
  title: string
  /** 直接子节点总数（不受 maxChildren 截断影响，用于判断「下面还有多少」） */
  child_count: number
  knowledge_type: KnowledgeType
  /** R10：未归档的孤立点（渐进式建树暂存区） */
  is_orphan?: true
  /** 标签名（不是 ID）——「#数学 #级数」是判断该挂哪儿的直接线索 */
  tags?: string[]
  /** 仅 includeContent 时返回，且按 contentChars 截断 */
  content?: string
  content_truncated?: true
  children?: KnowledgeOutlineNode[]
  /** 子节点因 maxChildren / filter 被截断（还有更多没列出来） */
  truncated?: true
}

/** 树视图瘦身版的返回体（含统计，便于调用方判断要不要继续下钻）。 */
export interface KnowledgeOutline {
  roots: KnowledgeOutlineNode[]
  /** 图谱中未删除的知识点总数 */
  total_nodes: number
  /** 本次实际返回的节点数 */
  returned_nodes: number
  /** 生效的深度上限（null = 不限） */
  depth_limit: number | null
  /** 生效的每节点子节点上限（null = 不限） */
  children_limit: number | null
  /** 生效的标题关键词过滤（null = 无） */
  filter: string | null
}

export interface KnowledgeOutlineOptions {
  /** 展开的最大深度（根为第 1 层）。默认 2；<=0 视为不限。 */
  maxDepth?: number
  /** 每个节点最多返回的子节点数。默认 20；<=0 视为不限。 */
  maxChildren?: number
  /** 标题关键词（大小写不敏感）：只保留标题命中的节点及其祖先链。 */
  filter?: string
  /** 是否带回讲解正文（默认 false）。 */
  includeContent?: boolean
  /** includeContent 时的正文截断长度，默认 200。 */
  contentChars?: number
}

/** 列表瘦身版：只给「定位 + 判断」所需字段，不含正文。 */
export interface KnowledgeBrief {
  id: string
  title: string
  parent_id: string | null
  knowledge_type: KnowledgeType
  is_orphan: boolean
  tags: string[]
  /** 正文长度（0 = 还没写讲解），提示是否值得再取 detail */
  content_length: number
}

export interface CreateKnowledgeWithLayoutInput {
  title: string
  content?: string
  parent_id?: string | null
  tag_ids?: string[]
  knowledge_type?: KnowledgeType
  weight?: number
  difficulty?: number
  source?: KnowledgeSource
  /**
   * R10「渐进式建树」：显式存为未归档的孤立点（走未归档岛落位）。
   *
   * 三态语义（对应三种录入意图）：
   * - `false`（默认）—— 有 `parent_id` → 挂在该父节点下；无 `parent_id` → 它就是**顶层根**（如 数学）
   * - `true` —— 明确标记为未归档：即便将来有了 `parent_id`，在挂接前仍归入「未归档岛」
   * - 挂接后（设了 `parent_id` 并把 `is_orphan` 置 false）自动升级为树中节点
   */
  is_orphan?: boolean
}

/** 阅读计数冷却窗口：同一知识点每小时最多计入一次（防刷）。 */
export const READ_COOLDOWN_MS = 60 * 60 * 1000

/** 一次阅读上报的结果。 */
export interface ReadResult {
  knowledge_id: string
  /** 本次是否计入阅读次数（冷却窗口内为 false，仅累加时长） */
  counted: boolean
  read_count: number
  last_read_at: string | null
  read_duration_sec: number
}

export class KnowledgeService {
  private repo: KnowledgeRepository
  private tags: TagRepository
  private relations: RelationRepository
  private revisions: RevisionRepository

  constructor(db: DB) {
    this.repo = new KnowledgeRepository(db)
    this.tags = new TagRepository(db)
    this.relations = new RelationRepository(db)
    this.revisions = new RevisionRepository(db)
  }

  /**
   * 创建知识点并自动分配固定位置（计划书模块2「固定位置增量布局」）。
   *
   * 两条落位路径（R10）：
   * - **有父节点**：以父节点为中心做黄金角螺旋采样，落在父节点周边空地；
   * - **孤立节点**（`parent_id` 为空）：走 `assignOrphanPosition`——以「已有
   *   孤立节点簇的质心」为中心落位，使孤立点自聚成「未归档岛」，与树区域分离。
   *   若沿用普通路径，所有孤立点会在原点 (0,0) 打转并压住树的首根位置。
   *
   * 两种路径都保证局部稳定、不重排已有节点。
   */
  create(input: CreateKnowledgeWithLayoutInput): Knowledge {
    const existing = this.repo.findAll()
    const positioned: PositionedNode[] = existing.map((k) => ({
      knowledge_id: k.knowledge_id,
      parent_id: k.parent_id,
      pos_x: k.pos_x,
      pos_y: k.pos_y,
      is_orphan: k.is_orphan,
    }))
    const grid = new SpatialGrid()
    for (const p of positioned) grid.add({ x: p.pos_x, y: p.pos_y })

    // 落位路径由 is_orphan 决定（R10），而非「parent_id 是否为空」——
    // 顶层根（数学 / 计算机）与未归档孤立点都是 parent_id=null，但前者要落在
    // 树区域、后者要落在「未归档岛」，必须显式区分。
    const isOrphan = input.is_orphan === true
    let parentCenter: { x: number; y: number } | undefined
    if (input.parent_id) {
      const parent = existing.find((k) => k.knowledge_id === input.parent_id)
      if (parent) parentCenter = { x: parent.pos_x, y: parent.pos_y }
    }

    const pos = isOrphan
      ? assignOrphanPosition(positioned, grid)
      : assignPosition(input.parent_id ?? null, positioned, grid, parentCenter)

    return this.repo.create({
      title: input.title,
      content: input.content,
      parent_id: input.parent_id ?? null,
      tag_ids: input.tag_ids,
      knowledge_type: input.knowledge_type,
      weight: input.weight,
      difficulty: input.difficulty,
      pos_x: pos.x,
      pos_y: pos.y,
      source: input.source,
      is_orphan: isOrphan,
    })
  }

  get(id: string): Knowledge | null {
    return this.repo.findById(id)
  }

  list(): Knowledge[] {
    return this.repo.findAll()
  }

  /**
   * 孤立知识点列表（R10「未归档岛」）：`parent_id` 为空、尚未归入树的节点。
   *
   * 这些节点是**渐进式建树的暂存区**——用户学到一条知识但还不知道挂在哪个
   * 分支时先记在这里，后续通过标签建议归并或手动挂接升级为树中的节点。
   * 附带其标签名，供侧栏直接展示「#数学 #级数」这样的归属线索。
   */
  orphans(): Array<{ knowledge: Knowledge; tags: Array<{ tag_id: string; name: string }> }> {
    return this.repo
      .findOrphans()
      .map((knowledge) => ({
        knowledge,
        tags: knowledge.tag_ids
          .map((tid) => this.tags.findById(tid))
          .filter((t): t is NonNullable<typeof t> => t !== null)
          .map((t) => ({ tag_id: t.tag_id, name: t.name })),
      }))
      .sort((a, b) => a.knowledge.create_time.localeCompare(b.knowledge.create_time))
  }

  /** 列表视图：扁平数组按 parent_id 组织成森林。 */
  tree(rootId: string | null = null): KnowledgeTreeNode[] {
    const all = this.repo.findAll()
    const byParent = new Map<string | null, Knowledge[]>()
    for (const k of all) {
      const key = k.parent_id
      const arr = byParent.get(key)
      if (arr) arr.push(k)
      else byParent.set(key, [k])
    }
    const build = (parentId: string | null): KnowledgeTreeNode[] =>
      (byParent.get(parentId) ?? [])
        .sort((a, b) => a.sort_order - b.sort_order || a.create_time.localeCompare(b.create_time))
        .map((k) => ({ knowledge: k, children: build(k.knowledge_id) }))
    if (rootId === null) return build(null)
    const root = this.repo.findById(rootId)
    return root ? [{ knowledge: root, children: build(rootId) }] : []
  }

  /**
   * 树视图「瘦身版」：只返回名称 / 结构 / 标签，不返回讲解正文。
   *
   * 与 `tree()` 的分工：
   * - `tree()` —— 完整实体（含 content），给 Web 前端渲染详情用；
   * - `outline()` —— 精简骨架，给 AI / MCP 浏览图谱用，正文按需再取 detail。
   *
   * 三道省上下文的闸门：
   * 1. **字段裁剪**：每节点只留 id/title/child_count/type/tags；
   * 2. **深度与广度截断**：`maxDepth`（默认 2 层）+ `maxChildren`（默认 20），
   *    避免宽扇出的大分支一次性灌满上下文；
   * 3. **关键词剪枝**：`filter` 命中标题的节点及其**祖先链**才保留——
   *    找「级数」时不会把整个数学体系都搬回来。
   */
  outline(rootId: string | null = null, opts: KnowledgeOutlineOptions = {}): KnowledgeOutline {
    const all = this.repo.findAll()
    const byParent = new Map<string | null, Knowledge[]>()
    for (const k of all) {
      const arr = byParent.get(k.parent_id)
      if (arr) arr.push(k)
      else byParent.set(k.parent_id, [k])
    }
    const sortSiblings = (arr: Knowledge[]): Knowledge[] =>
      [...arr].sort((a, b) => a.sort_order - b.sort_order || a.create_time.localeCompare(b.create_time))

    const rawMaxDepth = opts.maxDepth ?? 2
    const rawMaxChildren = opts.maxChildren ?? 20
    const depthLimit = rawMaxDepth > 0 ? Math.floor(rawMaxDepth) : null
    const childrenLimit = rawMaxChildren > 0 ? Math.floor(rawMaxChildren) : null
    const filter = opts.filter?.trim().toLowerCase() || null
    const includeContent = opts.includeContent === true
    const contentChars = Math.max(0, opts.contentChars ?? 200)

    // 标签名缓存：outline 会遍历大量节点，逐个查库会放大 N 次查询
    const tagNameCache = new Map<string, string>()
    const tagNames = (ids: string[]): string[] =>
      ids
        .map((tid) => {
          if (!tagNameCache.has(tid)) {
            const t = this.tags.findById(tid)
            tagNameCache.set(tid, t?.name ?? '')
          }
          return tagNameCache.get(tid) ?? ''
        })
        .filter((n) => n !== '')

    /**
     * 判断某节点的整棵子树里是否存在标题命中 filter 的节点。
     * 用后序遍历 + 记忆化，命中即短路，代价与命中数成正比而非全树。
     */
    const subtreeHasHit = new Map<string, boolean>()
    const hasHit = (k: Knowledge, guard: Set<string>): boolean => {
      if (filter === null) return true
      const cached = subtreeHasHit.get(k.knowledge_id)
      if (cached !== undefined) return cached
      // 防御脏数据造成的环：环上的节点视为不命中，避免无限递归
      if (guard.has(k.knowledge_id)) return false
      guard.add(k.knowledge_id)
      let hit = k.title.toLowerCase().includes(filter)
      if (!hit) {
        for (const c of byParent.get(k.knowledge_id) ?? []) {
          if (hasHit(c, guard)) {
            hit = true
            break
          }
        }
      }
      guard.delete(k.knowledge_id)
      subtreeHasHit.set(k.knowledge_id, hit)
      return hit
    }

    let returned = 0

    /**
     * 展开路径上的节点 id：用于防御「父指针成环」的脏数据。
     *
     * `hasHit` 只在 filter 生效时才有环保护，但 `build`/`makeNode` 的递归展开
     * 在任何 filter 下都可能顺着环无限下去（脏数据或并发改 parent_id 都可能
     * 造成 A→B→C→A）。因此这里独立维护一条路径集合：节点若已在当前路径上，
     * 就不再展开它的子节点，保留该节点但截断子树。
     */
    const path = new Set<string>()

    /** 构造单个精简节点（含可选子节点递归）。level 为该节点自身所在层（根 = 1）。 */
    const makeNode = (k: Knowledge, level: number): KnowledgeOutlineNode => {
      returned++
      const kids = byParent.get(k.knowledge_id) ?? []
      const node: KnowledgeOutlineNode = {
        id: k.knowledge_id,
        title: k.title,
        child_count: kids.length,
        knowledge_type: k.knowledge_type,
      }
      if (k.is_orphan) node.is_orphan = true
      const tags = tagNames(k.tag_ids)
      if (tags.length > 0) node.tags = tags
      if (includeContent && k.content) {
        node.content =
          k.content.length > contentChars ? `${k.content.slice(0, contentChars)}…` : k.content
        if (k.content.length > contentChars) node.content_truncated = true
      }
      const inCycle = path.has(k.knowledge_id)
      const mayExpand = !inCycle && (depthLimit === null || level < depthLimit)
      if (mayExpand && kids.length > 0) {
        // 先按 filter 剪枝，再按广度上限截断——两者含义不同，标注也不同
        const kept = kids.filter((c) => hasHit(c, new Set()))
        path.add(k.knowledge_id)
        const children = build(k.knowledge_id, level + 1)
        path.delete(k.knowledge_id)
        if (children.length > 0) {
          node.children = children
          // 因广度上限被砍掉 → 还有更多兄弟节点没列出来
          if (children.length < kept.length) node.truncated = true
        }
      } else if (kids.length > 0) {
        // 深度到底（或成环）但确实还有子节点：明确告诉调用方「还有没列出来的」
        node.truncated = true
      }
      return node
    }

    const build = (parentId: string | null, level: number): KnowledgeOutlineNode[] => {
      const siblings = sortSiblings(byParent.get(parentId) ?? []).filter((k) => hasHit(k, new Set()))
      const shown = childrenLimit === null ? siblings : siblings.slice(0, childrenLimit)
      return shown.map((k) => makeNode(k, level))
    }

    let roots: KnowledgeOutlineNode[]
    if (rootId === null) {
      roots = build(null, 1)
    } else {
      const root = this.repo.findById(rootId)
      roots = root ? [makeNode(root, 1)] : []
    }

    return {
      roots,
      total_nodes: all.length,
      returned_nodes: returned,
      depth_limit: depthLimit,
      children_limit: childrenLimit,
      filter,
    }
  }

  /** 列表瘦身版：只给定位与判断所需字段（不含正文），见 `KnowledgeBrief`。 */
  listBrief(): KnowledgeBrief[] {
    return this.repo.findAll().map((k) => ({
      id: k.knowledge_id,
      title: k.title,
      parent_id: k.parent_id,
      knowledge_type: k.knowledge_type,
      is_orphan: k.is_orphan === true,
      tags: k.tag_ids
        .map((tid) => this.tags.findById(tid)?.name)
        .filter((n): n is string => typeof n === 'string' && n !== ''),
      content_length: k.content.length,
    }))
  }

  /** 从某节点向上回溯到根的路径（面包屑导航）。 */
  pathToRoot(id: string): Knowledge[] {
    const path: Knowledge[] = []
    let cur = this.repo.findById(id)
    const guard = new Set<string>()
    while (cur && !guard.has(cur.knowledge_id)) {
      guard.add(cur.knowledge_id)
      path.unshift(cur)
      cur = cur.parent_id ? this.repo.findById(cur.parent_id) : null
    }
    return path
  }

  /** 讲解侧栏取数：知识点 + 其关联关系 + 标签详情。 */
  detail(id: string): {
    knowledge: Knowledge
    relations: ReturnType<RelationRepository['findByKnowledge']>
    tags: ReturnType<TagRepository['findById']>[]
  } | null {
    const knowledge = this.repo.findById(id)
    if (!knowledge) return null
    return {
      knowledge,
      relations: this.relations.findByKnowledge(id),
      tags: knowledge.tag_ids.map((tid) => this.tags.findById(tid)).filter((t) => t !== null),
    }
  }

  /**
   * 更新字段；更新前先把当前状态存为历史版本（便于回滚）。
   *
   * R10「挂接即升级」：一旦显式设置了 `parent_id`，就自动清除 `is_orphan`——
   * 用户把孤立点挂到某个父节点下，语义上它已经进入树，不再属于「未归档岛」。
   * （位置保持不变：固定位置布局原则，升级归位不重排。）
   */
  update(id: string, patch: UpdateKnowledgeInput): Knowledge | null {
    const current = this.repo.findById(id)
    if (!current) return null
    this.revisions.create(current, `edit #${current.edit_count + 1}`)
    const effective: UpdateKnowledgeInput = { ...patch }
    if (effective.parent_id != null && effective.is_orphan === undefined) {
      effective.is_orphan = false
    }
    return this.repo.update(id, effective)
  }

  /**
   * 记录一次阅读（R5）：打开详情页时调用。
   * - 冷却机制：距上次阅读不足 1 小时只累加停留时长，不增加次数（防刷）。
   * - durationSec：本次停留秒数（前端离开页面/定时上报时回传）。
   */
  recordRead(id: string, opts: { durationSec?: number; now?: Date } = {}): ReadResult | null {
    const current = this.repo.findById(id)
    if (!current) return null
    const now = opts.now ?? new Date()
    const durationSec = Math.max(0, Math.round(opts.durationSec ?? 0))
    const lastMs = current.last_read_at ? Date.parse(current.last_read_at) : NaN
    const withinCooldown = Number.isFinite(lastMs) && now.getTime() - lastMs < READ_COOLDOWN_MS

    if (withinCooldown) {
      this.repo.addReadDuration(id, durationSec)
    } else {
      this.repo.markRead(id, now.toISOString(), durationSec)
    }
    const after = this.repo.findById(id)
    return after
      ? {
          knowledge_id: id,
          counted: !withinCooldown,
          read_count: after.read_count,
          last_read_at: after.last_read_at,
          read_duration_sec: after.read_duration_sec,
        }
      : null
  }

  /** 某知识点的历史版本（最近优先）。 */
  listRevisions(id: string): KnowledgeRevision[] {
    return this.revisions.findByKnowledge(id)
  }

  /** 回滚到指定历史版本：先存当前状态为新版本，再套用快照。 */
  rollback(id: string, revisionId: string): Knowledge | null {
    const current = this.repo.findById(id)
    if (!current) return null
    const rev = this.revisions.findById(revisionId)
    if (!rev || rev.knowledge_id !== id) return null
    const snap = RevisionRepository.parseSnapshot(rev)
    this.revisions.create(current, `before rollback to ${revisionId}`)
    return this.repo.update(id, {
      title: snap.title,
      content: snap.content,
      tag_ids: snap.tag_ids,
      knowledge_type: snap.knowledge_type,
      weight: snap.weight,
      difficulty: snap.difficulty,
    })
  }

  /**
   * 软删除（可追溯，防 AI 重复生成）。
   * 删除前把该节点的直接子节点上提挂到它的父节点，避免产生孤儿节点：
   * 子节点的向量只编码 title+content（不含 parent_id），故上提后无需重建索引。
   */
  remove(id: string): boolean {
    const node = this.repo.findById(id)
    if (!node) return false
    // 子节点上提：挂到被删节点的父节点（顶层节点删除则子节点变顶层）
    this.repo.reparentChildren(id, node.parent_id)
    return this.repo.softDelete(id)
  }
}
