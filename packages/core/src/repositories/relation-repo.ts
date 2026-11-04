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

/** 对端已被软删时的标题占位——总比渲染一个空白强。 */
export const DELETED_TITLE = '(已删除)'

export interface CreateRelationInput {
  source_id: string
  target_id: string
  relation_type?: RelationType
  weight?: number
  source?: 'ai' | 'manual'
}

/** 关系 + 两端标题（详情页「关联关系」面板用）。 */
export interface RelationWithTitles extends Relation {
  source_title: string
  target_title: string
}

/** `createWithStatus()` 的结果：关系本身 + 是否是「已存在直接复用」。 */
export interface CreateRelationStatus {
  relation: Relation
  /**
   * true = 同向同类型的关系**早就存在**，本次没有新建（幂等命中）。
   *
   * 为什么必须回显：调用方（尤其 AI 批量录关系）修正笔误后重发时，需要能确认
   * 「我这条到底是新建了还是撞了旧的」——否则无法判断自己的重发有没有生效。
   */
  duplicated: boolean
}

/** `createMany()` 的逐项结果（与输入同序）。 */
export type CreateRelationItemResult =
  | ({ ok: true; relation: Relation } & { duplicated: boolean })
  | { ok: false; error: string }

/**
 * 关系编辑的入参（**PATCH 语义**：只给要改的字段）。
 *
 * 刻意**不含** `relation_id`——ID 是这条边的身份，改它没有意义；
 * 想换一条边就删掉重建（建关系是幂等的，重建成本很低）。
 */
export interface UpdateRelationInput {
  source_id?: string
  target_id?: string
  relation_type?: RelationType
  weight?: number
  source?: 'ai' | 'manual'
  review_status?: ReviewStatus
}

/** 关系编辑的结果。 */
export type UpdateRelationResult =
  | { ok: true; relation: Relation; changed: string[] }
  | { ok: false; error: string }

export class RelationRepository {
  constructor(private db: DB) {}

  /**
   * 创建关系，并说明本次是**新建**还是**命中已有**。
   *
   * 同向同类型已存在时直接返回既有记录（幂等，防 AI 重复生成）——
   * 但要把「命中了」这件事告诉调用方，而不是让它以为又建了一条。
   */
  createWithStatus(input: CreateRelationInput): CreateRelationStatus {
    const type = input.relation_type ?? 'related'
    const existing = this.db
      .prepare(
        'SELECT * FROM relation WHERE source_id = ? AND target_id = ? AND relation_type = ?',
      )
      .get(input.source_id, input.target_id, type) as RelationRow | undefined
    if (existing) return { relation: rowToRelation(existing), duplicated: true }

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
    return { relation: entity, duplicated: false }
  }

  /** 创建关系；同向同类型已存在时直接返回既有记录（幂等，防 AI 重复生成）。 */
  create(input: CreateRelationInput): Relation {
    return this.createWithStatus(input).relation
  }

  /**
   * 批量创建关系（**单事务**）。
   *
   * 为什么要有它：逐条 `create()` 需要 N 次 HTTP 往返，而并发发 N 个请求时
   * SQLite 会撞 `SQLITE_BUSY`（写锁互斥）。放进一个事务既省往返又天然串行，
   * 从根上避开「并行建关系随机失败」。
   *
   * 语义：**逐项独立**——单条失败（如引用了不存在的知识点）只记进结果的
   * `failed`，不回滚已成功的其他条。返回 `{ ok, results }`，`results` 与输入
   * **同序**，便于调用方按位置对号入座。
   *
   * 错误信息**必须带字段名和出错的 ID 值**：「知识点不存在」这种说法在批量
   * 10 条错 1 条时等于没说——调用方得自己逐条比对才能定位是哪条（R26）。
   */
  createMany(
    inputs: CreateRelationInput[],
    opts: { knowledgeExists?: (id: string) => boolean } = {},
  ): { ok: boolean; results: CreateRelationItemResult[] } {
    const run = this.db.transaction((): CreateRelationItemResult[] => {
      return inputs.map((input) => {
        if (!input.source_id) {
          return { ok: false as const, error: 'source_id 不能为空（每条关系都要有起点）' }
        }
        if (!input.target_id) {
          return { ok: false as const, error: 'target_id 不能为空（每条关系都要有终点）' }
        }
        if (input.source_id === input.target_id) {
          return {
            ok: false as const,
            error: `不能连自己：source_id 与 target_id 都是 "${input.source_id}"`,
          }
        }
        if (opts.knowledgeExists) {
          // 分别报「哪一个」不存在，并带上值——批量场景下这是唯一能省去
          // 人工逐条比对的信息（R26：优化待做「关联创建报错不回显是哪个 ID」）。
          if (!opts.knowledgeExists(input.source_id)) {
            return { ok: false as const, error: `source_id "${input.source_id}" 不存在（ID 可能打错，或该节点已被删除）` }
          }
          if (!opts.knowledgeExists(input.target_id)) {
            return { ok: false as const, error: `target_id "${input.target_id}" 不存在（ID 可能打错，或该节点已被删除）` }
          }
        }
        const { relation, duplicated } = this.createWithStatus(input)
        return { ok: true as const, relation, duplicated }
      })
    })
    const results = run()
    return { ok: results.every((r) => r.ok), results }
  }

  /**
   * 修改一条已存在的关系：换类型、调权重、改端点、标审核状态。
   *
   * 三道校验**全部前置**，不让 SQL 抛错来兜底：
   *   1. 改过的端点必须真实存在——关系不能指向空气；
   *   2. 改完不能是自环——`source === target` 的边没有意义；
   *   3. 改完不能与**另一条**关系等价——(source, target, type) 上有唯一约束，
   *      撞车了要由调用方先删掉冲突那条，而不是收到一句 `UNIQUE constraint failed`。
   *
   * 返回 `changed`（真正发生变化的字段名列表）：值没变的不算改动，
   * 于是「重复提交同一条修改」不会白留一条历史记录（与 R21 的 `EMPTY_UPDATE` 同源）。
   */
  update(
    id: string,
    patch: UpdateRelationInput,
    opts: { knowledgeExists: (kid: string) => boolean },
  ): UpdateRelationResult {
    const current = this.findById(id)
    if (!current) return { ok: false, error: `关系不存在: ${id}` }

    const next: Relation = { ...current }
    const changed: string[] = []
    // 逐个字段「只在值真的不同时才记一笔」——省略的字段保持原值（PATCH 语义），
    // 传了但与现状相同的字段不算变更。
    const assign = (field: keyof Relation, value: unknown): void => {
      if (value === undefined) return
      if (next[field] === value) return
      ;(next as unknown as Record<string, unknown>)[field as string] = value
      changed.push(field as string)
    }
    assign('source_id', patch.source_id)
    assign('target_id', patch.target_id)
    assign('relation_type', patch.relation_type)
    assign('weight', patch.weight)
    assign('source', patch.source)
    assign('review_status', patch.review_status)

    if (changed.length === 0) {
      return {
        ok: false,
        error: '没有任何可更新字段（值与现状相同，或字段不被支持）',
      }
    }

    for (const field of ['source_id', 'target_id'] as const) {
      if (changed.includes(field) && !opts.knowledgeExists(next[field])) {
        return {
          ok: false,
          error: `${field} "${next[field]}" 不存在（ID 可能打错，或该节点已被删除）`,
        }
      }
    }
    if (next.source_id === next.target_id) {
      return {
        ok: false,
        error: `改完会变成自环：source_id 与 target_id 都是 "${next.source_id}"`,
      }
    }

    // 只有端点或类型变动才可能撞车；单纯调权重无需查重。
    if (changed.some((f) => f === 'source_id' || f === 'target_id' || f === 'relation_type')) {
      const dup = this.db
        .prepare(
          `SELECT * FROM relation
           WHERE source_id = ? AND target_id = ? AND relation_type = ? AND relation_id != ?`,
        )
        .get(next.source_id, next.target_id, next.relation_type, id) as RelationRow | undefined
      if (dup) {
        return {
          ok: false,
          error:
            `已存在等价关系 ${dup.relation_id}（${next.source_id} → ${next.target_id}，` +
            `${next.relation_type}）；请先删掉冲突的那条，或改为把本条删掉`,
        }
      }
    }

    this.db
      .prepare(
        `UPDATE relation
         SET source_id = ?, target_id = ?, relation_type = ?, weight = ?, source = ?, review_status = ?
         WHERE relation_id = ?`,
      )
      .run(
        next.source_id,
        next.target_id,
        next.relation_type,
        next.weight,
        next.source,
        next.review_status,
        id,
      )
    return { ok: true, relation: next, changed }
  }

  /**
   * 关系迁移：把某知识点上的**全部**出边/入边改指向另一个知识点。
   *
   * 用途：重建节点后旧 ID 的关系会静默失效，用它一键接管，避免手工重连 N 条。
   * 迁移后若目标节点已有一条同向同类型关系，`UNIQUE` 约束会冲突——
   * 因此改为「先查重、冲突则删旧留新」，保证幂等且不炸。
   */
  migrate(fromId: string, toId: string): { moved: number; dropped: number } {
    if (fromId === toId) return { moved: 0, dropped: 0 }
    const affected = this.findByKnowledge(fromId)
    let moved = 0
    let dropped = 0
    const run = this.db.transaction(() => {
      for (const r of affected) {
        const newSource = r.source_id === fromId ? toId : r.source_id
        const newTarget = r.target_id === fromId ? toId : r.target_id
        if (newSource === newTarget) {
          // 迁移后变成自环，没有意义，直接丢弃
          this.delete(r.relation_id)
          dropped++
          continue
        }
        const dup = this.db
          .prepare(
            'SELECT * FROM relation WHERE source_id = ? AND target_id = ? AND relation_type = ?',
          )
          .get(newSource, newTarget, r.relation_type) as RelationRow | undefined
        if (dup) {
          // 已存在等价关系：删掉旧的那条（保留已存在的，避免 id 变动）
          this.delete(r.relation_id)
          dropped++
          continue
        }
        this.db
          .prepare(
            'UPDATE relation SET source_id = ?, target_id = ? WHERE relation_id = ?',
          )
          .run(newSource, newTarget, r.relation_id)
        moved++
      }
    })
    run()
    return { moved, dropped }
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

  /**
   * 同 `findByKnowledge()`，但每条关系**带上两端知识点的标题**。
   *
   * 为什么要单独一个方法：关系表里只有 ID，前端要显示「前置 → 换元积分法」
   * 这种人话，就得为每个 ID 再发一次请求（R26 的教训：一次往返一分钱）。
   * 用一条 JOIN 在库里一次取完，顺带处理「对端已被软删」的情况——
   * 那时 `LEFT JOIN` 拿到 NULL，回落成 `(已删除)`，而不是让前端渲染空白。
   */
  findByKnowledgeWithTitles(knowledgeId: string): RelationWithTitles[] {
    const rows = this.db
      .prepare(
        `SELECT r.*, s.title AS source_title, t.title AS target_title
         FROM relation r
         LEFT JOIN knowledge s ON s.knowledge_id = r.source_id
         LEFT JOIN knowledge t ON t.knowledge_id = r.target_id
         WHERE r.source_id = ? OR r.target_id = ?`,
      )
      .all(knowledgeId, knowledgeId) as Array<RelationRow & {
      source_title: string | null
      target_title: string | null
    }>
    return rows.map((r) => ({
      ...rowToRelation(r),
      source_title: r.source_title ?? DELETED_TITLE,
      target_title: r.target_title ?? DELETED_TITLE,
    }))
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
