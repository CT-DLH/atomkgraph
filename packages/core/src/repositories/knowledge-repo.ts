// 知识库 Repository：knowledge 表的读写
// 仅做数据访问与行<->领域对象映射，业务规则放在 services 层。

import type { Knowledge, KnowledgeType, KnowledgeSource, ReviewStatus } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, contentHash, nowIso, toBool, fromBool, parseJsonArray } from '../db/util.js'

/** 数据库行（snake_case，布尔为 0/1，数组为 JSON 文本）。 */
interface KnowledgeRow {
  knowledge_id: string
  title: string
  content: string
  parent_id: string | null
  tag_ids: string
  knowledge_type: string
  weight: number
  difficulty: number
  sort_order: number
  review_status: string
  edit_count: number
  content_hash: string
  deleted_at: string | null
  pos_x: number
  pos_y: number
  pos_pinned: number
  is_orphan: number
  ease_factor: number
  interval_days: number
  last_review_at: string | null
  repetitions: number
  source: string
  read_count: number
  last_read_at: string | null
  read_duration_sec: number
  create_time: string
  update_time: string
}

function rowToKnowledge(r: KnowledgeRow): Knowledge {
  return {
    knowledge_id: r.knowledge_id,
    title: r.title,
    content: r.content,
    parent_id: r.parent_id,
    tag_ids: parseJsonArray(r.tag_ids),
    knowledge_type: r.knowledge_type as KnowledgeType,
    weight: r.weight,
    difficulty: r.difficulty,
    sort_order: r.sort_order,
    review_status: r.review_status as ReviewStatus,
    edit_count: r.edit_count,
    content_hash: r.content_hash,
    deleted_at: r.deleted_at,
    pos_x: r.pos_x,
    pos_y: r.pos_y,
    pos_pinned: toBool(r.pos_pinned),
    is_orphan: toBool(r.is_orphan),
    ease_factor: r.ease_factor,
    interval_days: r.interval_days,
    last_review_at: r.last_review_at,
    repetitions: r.repetitions,
    source: r.source as KnowledgeSource,
    read_count: r.read_count,
    last_read_at: r.last_read_at,
    read_duration_sec: r.read_duration_sec,
    create_time: r.create_time,
    update_time: r.update_time,
  }
}

/** 创建知识点时的入参（仅需必填项，其余走默认）。 */
export interface CreateKnowledgeInput {
  title: string
  content?: string
  parent_id?: string | null
  tag_ids?: string[]
  knowledge_type?: KnowledgeType
  weight?: number
  difficulty?: number
  sort_order?: number
  pos_x?: number
  pos_y?: number
  source?: KnowledgeSource
  /** R10：是否标记为「未归档」孤立点（默认 false = 正式顶层根）。 */
  is_orphan?: boolean
}

/** 可更新字段（编辑时自动累加 edit_count）。 */
export type UpdateKnowledgeInput = Partial<
  Pick<
    Knowledge,
    | 'title' | 'content' | 'parent_id' | 'tag_ids' | 'knowledge_type'
    | 'weight' | 'difficulty' | 'sort_order' | 'review_status'
    | 'pos_x' | 'pos_y' | 'pos_pinned' | 'is_orphan'
  >
>

export class KnowledgeRepository {
  constructor(private db: DB) {}

  /** 新建知识点，返回完整实体。位置未指定时由调用方（layout）分配，此处默认 0。 */
  create(input: CreateKnowledgeInput): Knowledge {
    const now = nowIso()
    const entity: Knowledge = {
      knowledge_id: newId('kn'),
      title: input.title,
      content: input.content ?? '',
      parent_id: input.parent_id ?? null,
      tag_ids: input.tag_ids ?? [],
      knowledge_type: input.knowledge_type ?? 'fact',
      weight: input.weight ?? 1.0,
      difficulty: input.difficulty ?? 3,
      sort_order: input.sort_order ?? 0,
      review_status: 'default',
      edit_count: 0,
      content_hash: contentHash(`${input.title}\n${input.content ?? ''}`),
      deleted_at: null,
      pos_x: input.pos_x ?? 0,
      pos_y: input.pos_y ?? 0,
      pos_pinned: false,
      is_orphan: input.is_orphan ?? false,
      ease_factor: 2.5,
      interval_days: 0,
      last_review_at: null,
      repetitions: 0,
      source: input.source ?? 'manual',
      read_count: 0,
      last_read_at: null,
      read_duration_sec: 0,
      create_time: now,
      update_time: now,
    }
    this.db
      .prepare(
        `INSERT INTO knowledge (
          knowledge_id, title, content, parent_id, tag_ids, knowledge_type,
          weight, difficulty, sort_order, review_status, edit_count, content_hash,
          deleted_at, pos_x, pos_y, pos_pinned, is_orphan, ease_factor, interval_days,
          last_review_at, repetitions, source, create_time, update_time
        ) VALUES (
          @knowledge_id, @title, @content, @parent_id, @tag_ids, @knowledge_type,
          @weight, @difficulty, @sort_order, @review_status, @edit_count, @content_hash,
          @deleted_at, @pos_x, @pos_y, @pos_pinned, @is_orphan, @ease_factor, @interval_days,
          @last_review_at, @repetitions, @source, @create_time, @update_time
        )`,
      )
      .run({
        ...entity,
        tag_ids: JSON.stringify(entity.tag_ids),
        pos_pinned: fromBool(entity.pos_pinned),
        is_orphan: fromBool(entity.is_orphan),
      })
    return entity
  }

  /** 按 id 取未删除的知识点。 */
  findById(id: string): Knowledge | null {
    const row = this.db
      .prepare('SELECT * FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL')
      .get(id) as KnowledgeRow | undefined
    return row ? rowToKnowledge(row) : null
  }

  /** 列出直接子节点（未删除）。 */
  findChildren(parentId: string | null): Knowledge[] {
    const rows = (
      parentId === null
        ? this.db
            .prepare('SELECT * FROM knowledge WHERE parent_id IS NULL AND deleted_at IS NULL ORDER BY sort_order, create_time')
            .all()
        : this.db
            .prepare('SELECT * FROM knowledge WHERE parent_id = ? AND deleted_at IS NULL ORDER BY sort_order, create_time')
            .all(parentId)
    ) as KnowledgeRow[]
    return rows.map(rowToKnowledge)
  }

  /** 列出全部未删除知识点（图谱与树视图用）。 */
  findAll(): Knowledge[] {
    const rows = this.db
      .prepare('SELECT * FROM knowledge WHERE deleted_at IS NULL ORDER BY create_time')
      .all() as KnowledgeRow[]
    return rows.map(rowToKnowledge)
  }

  /**
   * 列出未归档的孤立知识点（R10「未归档岛」）：`is_orphan = 1`。
   *
   * 与 `findChildren(null)` 的区别：后者返回**所有**顶级节点，包括
   * 「数学 / 计算机」这类正式顶层根；这里只要真正的孤立点。
   */
  findOrphans(): Knowledge[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM knowledge WHERE is_orphan = 1 AND deleted_at IS NULL ORDER BY create_time',
      )
      .all() as KnowledgeRow[]
    return rows.map(rowToKnowledge)
  }

  /** 更新字段；未提供的字段保持原值，edit_count 自动 +1。 */
  update(id: string, patch: UpdateKnowledgeInput): Knowledge | null {
    const current = this.findById(id)
    if (!current) return null
    const merged = { ...current, ...patch }
    const hashChanged =
      patch.title !== undefined || patch.content !== undefined
    this.db
      .prepare(
        `UPDATE knowledge SET
          title = @title, content = @content, parent_id = @parent_id, tag_ids = @tag_ids,
          knowledge_type = @knowledge_type, weight = @weight, difficulty = @difficulty,
          sort_order = @sort_order, review_status = @review_status,
          edit_count = @edit_count, content_hash = @content_hash,
          pos_x = @pos_x, pos_y = @pos_y, pos_pinned = @pos_pinned,
          is_orphan = @is_orphan,
          update_time = @update_time
        WHERE knowledge_id = @knowledge_id`,
      )
      .run({
        knowledge_id: id,
        title: merged.title,
        content: merged.content,
        parent_id: merged.parent_id,
        tag_ids: JSON.stringify(merged.tag_ids),
        knowledge_type: merged.knowledge_type,
        weight: merged.weight,
        difficulty: merged.difficulty,
        sort_order: merged.sort_order,
        review_status: merged.review_status,
        edit_count: current.edit_count + 1,
        content_hash: hashChanged
          ? contentHash(`${merged.title}\n${merged.content}`)
          : current.content_hash,
        pos_x: merged.pos_x,
        pos_y: merged.pos_y,
        pos_pinned: fromBool(merged.pos_pinned),
        is_orphan: fromBool(merged.is_orphan),
        update_time: nowIso(),
      })
    return this.findById(id)
  }

  /**
   * 标记一次阅读（R5）：read_count+1、刷新 last_read_at、累加停留秒数。
   * 冷却判定由服务层负责（本方法只做无条件计数）。
   */
  markRead(id: string, at: string, durationSec = 0): boolean {
    const r = this.db
      .prepare(
        `UPDATE knowledge SET read_count = read_count + 1, last_read_at = ?, read_duration_sec = read_duration_sec + ?
         WHERE knowledge_id = ? AND deleted_at IS NULL`,
      )
      .run(at, Math.max(0, Math.round(durationSec)), id)
    return r.changes > 0
  }

  /** 只累加停留时长（不增加阅读次数，用于同一阅读会话内的续时报数）。 */
  addReadDuration(id: string, durationSec: number): boolean {
    const sec = Math.max(0, Math.round(durationSec))
    if (sec === 0) return false
    const r = this.db
      .prepare(
        'UPDATE knowledge SET read_duration_sec = read_duration_sec + ? WHERE knowledge_id = ? AND deleted_at IS NULL',
      )
      .run(sec, id)
    return r.changes > 0
  }

  /** 更新 SM-2 遗忘曲线参数（掌握度的事实源，由 ReviewService 调用）。 */
  updateSM2(id: string, state: { ease_factor: number; interval_days: number; repetitions: number; last_review_at: string | null }): boolean {
    const r = this.db
      .prepare(
        `UPDATE knowledge SET ease_factor=?, interval_days=?, repetitions=?, last_review_at=?, update_time=? WHERE knowledge_id=?`,
      )
      .run(
        state.ease_factor,
        state.interval_days,
        state.repetitions,
        state.last_review_at,
        nowIso(),
        id,
      )
    return r.changes > 0
  }

  /**
   * 把某父节点下的直接子节点改挂到新父节点（用于删除时子节点上提）。
   * 只影响未删除的直接子节点；返回受影响行数。
   */
  reparentChildren(fromParentId: string, toParentId: string | null): number {
    const r = this.db
      .prepare(
        'UPDATE knowledge SET parent_id = ?, update_time = ? WHERE parent_id = ? AND deleted_at IS NULL',
      )
      .run(toParentId, nowIso(), fromParentId)
    return r.changes
  }

  /** 软删除：写 deleted_at，保留可追溯与防重复生成。 */
  softDelete(id: string): boolean {
    const r = this.db
      .prepare('UPDATE knowledge SET deleted_at = ?, update_time = ? WHERE knowledge_id = ? AND deleted_at IS NULL')
      .run(nowIso(), nowIso(), id)
    return r.changes > 0
  }
}
