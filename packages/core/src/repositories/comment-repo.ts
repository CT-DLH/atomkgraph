// 评论 Repository（R4）：comment 表的增删查改。
// 只做持久化，不含 AI 逻辑（模拟学生的生成在 CommentService）。

import type { Comment, CommentTargetType, CommentStatus } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'

interface CommentRow {
  comment_id: string
  target_type: string
  target_id: string
  role: string
  persona: string
  content: string
  suggestion: string
  status: string
  source: string
  model: string
  create_time: string
}

function rowToComment(r: CommentRow): Comment {
  return {
    comment_id: r.comment_id,
    target_type: r.target_type === 'question' ? 'question' : 'knowledge',
    target_id: r.target_id,
    role: r.role,
    persona: r.persona,
    content: r.content,
    suggestion: r.suggestion,
    status: (['open', 'adopted', 'dismissed'].includes(r.status) ? r.status : 'open') as CommentStatus,
    source: r.source === 'manual' ? 'manual' : 'ai',
    model: r.model,
    create_time: r.create_time,
  }
}

export interface CreateCommentInput {
  target_type: CommentTargetType
  target_id: string
  content: string
  role?: string
  persona?: string
  suggestion?: string
  source?: 'ai' | 'manual'
  model?: string
}

export type UpdateCommentInput = Partial<Pick<Comment, 'content' | 'suggestion' | 'status'>>

export class CommentRepository {
  constructor(private db: DB) {}

  create(input: CreateCommentInput): Comment {
    const now = nowIso()
    const entity: Comment = {
      comment_id: newId('cmt'),
      target_type: input.target_type,
      target_id: input.target_id,
      role: input.role ?? '学生',
      persona: input.persona ?? '',
      content: input.content,
      suggestion: input.suggestion ?? '',
      status: 'open',
      source: input.source ?? 'ai',
      model: input.model ?? '',
      create_time: now,
    }
    this.db
      .prepare(
        `INSERT INTO comment (
          comment_id, target_type, target_id, role, persona, content, suggestion, status, source, model, create_time
        ) VALUES (
          @comment_id, @target_type, @target_id, @role, @persona, @content, @suggestion, @status, @source, @model, @create_time
        )`,
      )
      .run(entity)
    return entity
  }

  findById(id: string): Comment | null {
    const row = this.db.prepare('SELECT * FROM comment WHERE comment_id = ?').get(id) as
      | CommentRow
      | undefined
    return row ? rowToComment(row) : null
  }

  /** 按目标列出评论（最近优先）。status 省略返回全部。 */
  findByTarget(targetType: CommentTargetType, targetId: string, status?: CommentStatus): Comment[] {
    const rows = (
      status
        ? this.db
            .prepare(
              'SELECT * FROM comment WHERE target_type = ? AND target_id = ? AND status = ? ORDER BY create_time DESC, rowid DESC',
            )
            .all(targetType, targetId, status)
        : this.db
            .prepare(
              'SELECT * FROM comment WHERE target_type = ? AND target_id = ? ORDER BY create_time DESC, rowid DESC',
            )
            .all(targetType, targetId)
    ) as CommentRow[]
    return rows.map(rowToComment)
  }

  /** 全部评论（调试/统计用）。 */
  findAll(): Comment[] {
    const rows = this.db
      .prepare('SELECT * FROM comment ORDER BY create_time DESC, rowid DESC')
      .all() as CommentRow[]
    return rows.map(rowToComment)
  }

  /** 目标的评论计数（前端角标：待处理 / 总数）。 */
  countByTarget(targetType: CommentTargetType, targetId: string): { open: number; total: number } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open
         FROM comment WHERE target_type = ? AND target_id = ?`,
      )
      .get(targetType, targetId) as { total: number; open: number | null }
    return { open: row.open ?? 0, total: row.total }
  }

  update(id: string, patch: UpdateCommentInput): Comment | null {
    const current = this.findById(id)
    if (!current) return null
    const merged = { ...current, ...patch }
    this.db
      .prepare(
        'UPDATE comment SET content = @content, suggestion = @suggestion, status = @status WHERE comment_id = @comment_id',
      )
      .run({
        comment_id: id,
        content: merged.content,
        suggestion: merged.suggestion,
        status: merged.status,
      })
    return this.findById(id)
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM comment WHERE comment_id = ?').run(id).changes > 0
  }

  /** 删除某目标的全部评论（目标被删除时清理）。 */
  deleteByTarget(targetType: CommentTargetType, targetId: string): number {
    return this.db
      .prepare('DELETE FROM comment WHERE target_type = ? AND target_id = ?')
      .run(targetType, targetId).changes
  }
}
