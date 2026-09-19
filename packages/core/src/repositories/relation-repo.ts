// 关联关系 Repository：relation 表（计划书 5.6）
// 承载网状图的多对多边：prerequisite / related / confusable。

import type { Relation, RelationType, ReviewStatus } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'

interface RelationRow {
  relation_id: string
  source_id: string
  target_id: string
  relation_type: string
  weight: number
  source: string
  review_status: string
  create_time: string
}

function rowToRelation(r: RelationRow): Relation {
  return {
    relation_id: r.relation_id,
    source_id: r.source_id,
    target_id: r.target_id,
    relation_type: r.relation_type as RelationType,
    weight: r.weight,
    source: r.source as 'ai' | 'manual',
    review_status: r.review_status as ReviewStatus,
    create_time: r.create_time,
  }
}

export interface CreateRelationInput {
  source_id: string
  target_id: string
  relation_type?: RelationType
  weight?: number
  source?: 'ai' | 'manual'
}

export class RelationRepository {
  constructor(private db: DB) {}

  /** 创建关系；同向同类型已存在时直接返回既有记录（幂等，防 AI 重复生成）。 */
  create(input: CreateRelationInput): Relation {
    const type = input.relation_type ?? 'related'
    const existing = this.db
      .prepare(
        'SELECT * FROM relation WHERE source_id = ? AND target_id = ? AND relation_type = ?',
      )
      .get(input.source_id, input.target_id, type) as RelationRow | undefined
    if (existing) return rowToRelation(existing)

    const entity: Relation = {
      relation_id: newId('rel'),
      source_id: input.source_id,
      target_id: input.target_id,
      relation_type: type,
      weight: input.weight ?? 1.0,
      source: input.source ?? 'ai',
      review_status: 'default',
      create_time: nowIso(),
    }
    this.db
      .prepare(
        `INSERT INTO relation (relation_id, source_id, target_id, relation_type, weight, source, review_status, create_time)
         VALUES (@relation_id, @source_id, @target_id, @relation_type, @weight, @source, @review_status, @create_time)`,
      )
      .run(entity)
    return entity
  }

  findById(id: string): Relation | null {
    const row = this.db.prepare('SELECT * FROM relation WHERE relation_id = ?').get(id) as
      | RelationRow
      | undefined
    return row ? rowToRelation(row) : null
  }

  /** 查询与某知识点相连的全部关系（出边 + 入边），用于图谱渲染。 */
  findByKnowledge(knowledgeId: string): Relation[] {
    const rows = this.db
      .prepare('SELECT * FROM relation WHERE source_id = ? OR target_id = ?')
      .all(knowledgeId, knowledgeId) as RelationRow[]
    return rows.map(rowToRelation)
  }

  findByType(relationType: RelationType): Relation[] {
    const rows = this.db
      .prepare('SELECT * FROM relation WHERE relation_type = ?')
      .all(relationType) as RelationRow[]
    return rows.map(rowToRelation)
  }

  findAll(): Relation[] {
    const rows = this.db.prepare('SELECT * FROM relation').all() as RelationRow[]
    return rows.map(rowToRelation)
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM relation WHERE relation_id = ?').run(id).changes > 0
  }
}
