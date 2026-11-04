// 知识库 Repository：knowledge 表的读写
// 仅做数据访问与行<->领域对象映射，业务规则放在 services 层。

import type {
  Knowledge,
  KnowledgeType,
  KnowledgeSource,
  ReviewStatus,
  KnowledgeVisual,
} from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, contentHash, nowIso, toBool, fromBool, parseJsonArray } from '../db/util.js'
import { clampDifficulty, DEFAULT_DIFFICULTY } from '../difficulty.js'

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
  /** R24 参考文献。列名刻意是 `refs`——`references` 是 SQL 保留字（见 db/schema.ts）。 */
  refs: string
  /** R53 交互可视化。列名 `viz`（同 refs 的短名约定）。存 KnowledgeVisual[] 的 JSON。 */
  viz: string
  create_time: string
  update_time: string
}

/**
 * R53：解析 `viz` 列（对象数组）。
 *
 * 与 `parseJsonArray`（字符串数组专用）分开：这里每一项是对象，直接按 string[] 解析
 * 会把整列读成空数组，可视化静默消失。解析失败一律回退空数组（读侧同样**不归一**，
 * 归一只有写路径一个入口——R23 的教训）。
 */
function parseVizColumn(raw: unknown): KnowledgeVisual[] {
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? (v as KnowledgeVisual[]) : []
  } catch {
    return []
  }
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
    // R24 参考文献：只做 JSON 解析，**不在读侧归一**——归一只有写路径一个入口，
    // 否则「读出来看着干净、库里其实是脏的」会把落库问题藏起来（R23 的教训）。
    references: parseJsonArray(r.refs),
    visualizations: parseVizColumn(r.viz),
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
  /** R24 参考文献（每一行一条）。写入前由服务层归一（剥列表标记 / 去重 / 去空行）。 */
  references?: string[]
  /** R53 交互可视化。写入前由服务层归一（剔脏 / 限条数 / 限字节）。 */
  visualizations?: KnowledgeVisual[]
  /** R10：是否标记为「未归档」孤立点（默认 false = 正式顶层根）。 */
  is_orphan?: boolean
  /**
   * 「重建节点」时从旧节点继承的**学习状态**（SM-2 + 阅读统计）。
   *
   * 默认全走初始值（ease 2.5、repetitions 0…），即新节点是「白纸」。
   * 只有显式传入才继承——重建节点不该白白丢掉复习进度。
   */
  ease_factor?: number
  interval_days?: number
  repetitions?: number
  last_review_at?: string | null
  read_count?: number
  last_read_at?: string | null
  read_duration_sec?: number
}

/** 可更新字段（编辑时自动累加 edit_count）。 */
export type UpdateKnowledgeInput = Partial<
  Pick<
    Knowledge,
    | 'title' | 'content' | 'parent_id' | 'tag_ids' | 'knowledge_type'
    | 'weight' | 'difficulty' | 'sort_order' | 'review_status'
    | 'pos_x' | 'pos_y' | 'pos_pinned' | 'is_orphan' | 'references' | 'visualizations'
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
      // R22：难度系数 = 得分期望比例（0-1）。写入时统一收敛，避免脏值进库。
      difficulty: clampDifficulty(input.difficulty ?? DEFAULT_DIFFICULTY),
      sort_order: input.sort_order ?? 0,
      review_status: 'default',
      edit_count: 0,
      content_hash: contentHash(`${input.title}\n${input.content ?? ''}`),
      deleted_at: null,
      pos_x: input.pos_x ?? 0,
      pos_y: input.pos_y ?? 0,
      pos_pinned: false,
      is_orphan: input.is_orphan ?? false,
      ease_factor: input.ease_factor ?? 2.5,
      interval_days: input.interval_days ?? 0,
      last_review_at: input.last_review_at ?? null,
      repetitions: input.repetitions ?? 0,
      source: input.source ?? 'manual',
      read_count: input.read_count ?? 0,
      last_read_at: input.last_read_at ?? null,
      read_duration_sec: input.read_duration_sec ?? 0,
      references: input.references ?? [],
      visualizations: input.visualizations ?? [],
      create_time: now,
      update_time: now,
    }
    this.db
      .prepare(
        `INSERT INTO knowledge (
          knowledge_id, title, content, parent_id, tag_ids, knowledge_type,
          weight, difficulty, sort_order, review_status, edit_count, content_hash,
          deleted_at, pos_x, pos_y, pos_pinned, is_orphan, ease_factor, interval_days,
          last_review_at, repetitions, source, refs, viz, create_time, update_time
        ) VALUES (
          @knowledge_id, @title, @content, @parent_id, @tag_ids, @knowledge_type,
          @weight, @difficulty, @sort_order, @review_status, @edit_count, @content_hash,
          @deleted_at, @pos_x, @pos_y, @pos_pinned, @is_orphan, @ease_factor, @interval_days,
          @last_review_at, @repetitions, @source, @refs, @viz, @create_time, @update_time
        )`,
      )
      .run({
        ...entity,
        tag_ids: JSON.stringify(entity.tag_ids),
        refs: JSON.stringify(entity.references ?? []),
        viz: JSON.stringify(entity.visualizations ?? []),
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

  /**
   * R26：同父 + 同名的**未删**节点（建节点查重用）。
   *
   * 关系同向同类型是幂等的，但 `create` 此前去重——手滑重复建一个
   * 「双元法」不会有任何提示（优化待做「创建没有查重」）。这里只做**软提示**：
   * 返回既有节点让调用方自己决定是复用、改名还是坚持新建，不拦。
   * 标题比较忽略首尾空白；大小写不折叠（中文语境下意义不大，英文大小写
   * 往往是有意的区分，如 `TCP` vs `tcp`）。
   */
  findSameTitleSiblings(
    parentId: string | null,
    title: string,
  ): Array<{ knowledge_id: string; title: string }> {
    const rows = (
      parentId === null
        ? this.db
            .prepare(
              'SELECT knowledge_id, title FROM knowledge WHERE parent_id IS NULL AND deleted_at IS NULL',
            )
            .all()
        : this.db
            .prepare(
              'SELECT knowledge_id, title FROM knowledge WHERE parent_id = ? AND deleted_at IS NULL',
            )
            .all(parentId)
    ) as Array<{ knowledge_id: string; title: string }>
    const want = title.trim()
    return rows.filter((r) => r.title.trim() === want)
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
          is_orphan = @is_orphan, refs = @refs, viz = @viz,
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
        difficulty: clampDifficulty(merged.difficulty),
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
        refs: JSON.stringify(merged.references ?? []),
        viz: JSON.stringify(merged.visualizations ?? []),
        update_time: nowIso(),
      })
    return this.findById(id)
  }

  /**
   * 只改 `sort_order`（轻量写）。
   *
   * 与 `update({sort_order})` 的区别：**不动** `edit_count` / `content_hash` /
   * 不产生历史版本——重排兄弟是纯结构操作，不该把每个被波及的节点都记成「被编辑过」。
   */
  setSortOrder(id: string, sortOrder: number): boolean {
    const r = this.db
      .prepare('UPDATE knowledge SET sort_order = ?, update_time = ? WHERE knowledge_id = ? AND deleted_at IS NULL')
      .run(sortOrder, nowIso(), id)
    return r.changes > 0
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
