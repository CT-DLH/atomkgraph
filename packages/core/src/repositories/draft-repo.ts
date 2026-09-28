// 草稿 Repository：draft 表（R1 缓存区）
// 职责：暂存未处理材料的增删查改 + 归档/转回 + 记录处理结果。
// 只做持久化，不含 AI 逻辑（拆解在 DraftService）。

import type { Draft, DraftStatus, DraftProcessResult } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'

interface DraftRow {
  draft_id: string
  title: string
  content: string
  status: string
  processed_at: string | null
  result_json: string
  note: string
  create_time: string
  update_time: string
}

/** 解析结果 JSON（容错：脏数据返回 null）。 */
function parseResult(raw: string): DraftProcessResult | null {
  if (!raw || raw === '{}') return null
  try {
    const v = JSON.parse(raw) as DraftProcessResult
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

function rowToDraft(r: DraftRow): Draft {
  return {
    draft_id: r.draft_id,
    title: r.title,
    content: r.content,
    status: r.status === 'archived' ? 'archived' : 'active',
    processed_at: r.processed_at,
    result: parseResult(r.result_json),
    note: r.note,
    create_time: r.create_time,
    update_time: r.update_time,
  }
}

export interface CreateDraftInput {
  content: string
  title?: string
  note?: string
}

export type UpdateDraftInput = Partial<Pick<Draft, 'title' | 'content' | 'note' | 'status'>>

export class DraftRepository {
  constructor(private db: DB) {}

  create(input: CreateDraftInput): Draft {
    const now = nowIso()
    const draft: Draft = {
      draft_id: newId('draft'),
      title: input.title ?? '',
      content: input.content,
      status: 'active',
      processed_at: null,
      result: null,
      note: input.note ?? '',
      create_time: now,
      update_time: now,
    }
    this.db
      .prepare(
        `INSERT INTO draft (draft_id, title, content, status, processed_at, result_json, note, create_time, update_time)
         VALUES (@draft_id, @title, @content, @status, @processed_at, @result_json, @note, @create_time, @update_time)`,
      )
      .run({
        draft_id: draft.draft_id,
        title: draft.title,
        content: draft.content,
        status: draft.status,
        processed_at: null,
        result_json: '{}',
        note: draft.note,
        create_time: now,
        update_time: now,
      })
    return draft
  }

  findById(id: string): Draft | null {
    const row = this.db.prepare('SELECT * FROM draft WHERE draft_id = ?').get(id) as DraftRow | undefined
    return row ? rowToDraft(row) : null
  }

  /** 按状态列出（活动在前、最近更新优先）。status 省略时返回全部。 */
  findAll(status?: DraftStatus): Draft[] {
    const rows = (
      status
        ? this.db
            .prepare('SELECT * FROM draft WHERE status = ? ORDER BY update_time DESC, rowid DESC')
            .all(status)
        : this.db.prepare('SELECT * FROM draft ORDER BY update_time DESC, rowid DESC').all()
    ) as DraftRow[]
    return rows.map(rowToDraft)
  }

  /** 活动草稿数量（前端角标用）。 */
  countActive(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM draft WHERE status = 'active'").get() as { n: number }
    return row.n
  }

  update(id: string, patch: UpdateDraftInput): Draft | null {
    const current = this.findById(id)
    if (!current) return null
    const merged = { ...current, ...patch }
    this.db
      .prepare(
        `UPDATE draft SET title = @title, content = @content, note = @note, status = @status, update_time = @update_time
         WHERE draft_id = @draft_id`,
      )
      .run({
        draft_id: id,
        title: merged.title,
        content: merged.content,
        note: merged.note,
        status: merged.status,
        update_time: nowIso(),
      })
    return this.findById(id)
  }

  /** 记录一次处理结果（不改动 content，仅记时间与结果摘要）。 */
  markProcessed(id: string, result: Omit<DraftProcessResult, 'processed_at'>): Draft | null {
    const existing = this.findById(id)
    if (!existing) return null
    const at = nowIso()
    const full: DraftProcessResult = { ...result, processed_at: at }
    this.db
      .prepare(
        'UPDATE draft SET processed_at = @processed_at, result_json = @result_json, update_time = @update_time WHERE draft_id = @draft_id',
      )
      .run({ draft_id: id, processed_at: at, result_json: JSON.stringify(full), update_time: at })
    return this.findById(id)
  }

  /** 归档 / 转回活动。 */
  setStatus(id: string, status: DraftStatus): Draft | null {
    const ok = this.db
      .prepare('UPDATE draft SET status = ?, update_time = ? WHERE draft_id = ?')
      .run(status, nowIso(), id).changes
    return ok > 0 ? this.findById(id) : null
  }

  /** 硬删除草稿（材料已入库或不再需要，无需软删）。 */
  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM draft WHERE draft_id = ?').run(id).changes > 0
  }
}
