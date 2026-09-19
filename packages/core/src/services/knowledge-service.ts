// 知识库服务（唯一业务实现处，计划书模块1/3）
// 职责：编排 Repository + 布局算法，提供构建、树/列表查询、讲解取数等业务能力。

import type { Knowledge, KnowledgeType, KnowledgeSource } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository, type UpdateKnowledgeInput } from '../repositories/knowledge-repo.js'
import { TagRepository } from '../repositories/tag-repo.js'
import { RelationRepository } from '../repositories/relation-repo.js'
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

export class KnowledgeService {
  private repo: KnowledgeRepository
  private tags: TagRepository
  private relations: RelationRepository

  constructor(db: DB) {
    this.repo = new KnowledgeRepository(db)
    this.tags = new TagRepository(db)
    this.relations = new RelationRepository(db)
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

  update(id: string, patch: UpdateKnowledgeInput): Knowledge | null {
    return this.repo.update(id, patch)
  }

  /** 软删除（可追溯，防 AI 重复生成）。 */
  remove(id: string): boolean {
    return this.repo.softDelete(id)
  }
}
