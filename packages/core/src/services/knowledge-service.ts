// 知识库服务（唯一业务实现处，计划书模块1/3）
// 职责：编排 Repository + 布局算法，提供构建、树/列表查询、讲解取数等业务能力。

import type { Knowledge, KnowledgeType, KnowledgeSource, KnowledgeRevision } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository, type UpdateKnowledgeInput } from '../repositories/knowledge-repo.js'
import { TagRepository } from '../repositories/tag-repo.js'
import { RelationRepository } from '../repositories/relation-repo.js'
import { RevisionRepository } from '../repositories/revision-repo.js'
import { assignPosition, SpatialGrid, type PositionedNode } from '../layout.js'

/** 树视图节点（含子节点递归）。 */
export interface KnowledgeTreeNode {
  knowledge: Knowledge
  children: KnowledgeTreeNode[]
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
   * 以父节点为中心做黄金角螺旋采样，保证局部稳定、不重排已有节点。
   */
  create(input: CreateKnowledgeWithLayoutInput): Knowledge {
    const existing = this.repo.findAll()
    const positioned: PositionedNode[] = existing.map((k) => ({
      knowledge_id: k.knowledge_id,
      parent_id: k.parent_id,
      pos_x: k.pos_x,
      pos_y: k.pos_y,
    }))
    const grid = new SpatialGrid()
    for (const p of positioned) grid.add({ x: p.pos_x, y: p.pos_y })

    let parentCenter: { x: number; y: number } | undefined
    if (input.parent_id) {
      const parent = existing.find((k) => k.knowledge_id === input.parent_id)
      if (parent) parentCenter = { x: parent.pos_x, y: parent.pos_y }
    }

    const pos = assignPosition(input.parent_id ?? null, positioned, grid, parentCenter)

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
    })
  }

  get(id: string): Knowledge | null {
    return this.repo.findById(id)
  }

  list(): Knowledge[] {
    return this.repo.findAll()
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

  /** 更新字段；更新前先把当前状态存为历史版本（便于回滚）。 */
  update(id: string, patch: UpdateKnowledgeInput): Knowledge | null {
    const current = this.repo.findById(id)
    if (!current) return null
    this.revisions.create(current, `edit #${current.edit_count + 1}`)
    return this.repo.update(id, patch)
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
