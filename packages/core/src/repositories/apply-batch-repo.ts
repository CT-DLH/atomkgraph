// 落库批次 Repository（R49）：apply_batch + apply_batch_item。
//
// 为什么单独记账：knowledge_revision 是按**知识点**存的快照链，
// 一次录入建 20 个节点、改 5 个，用 revision 拼不出「这一批到底动了什么」，
// 更没法整批撤。批次表记的是**一次操作**，回滚按它逆序执行。

import type { ApplyBatch, ApplyBatchItem, DraftNodeAction } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'

interface BatchRow {
  batch_id: string
  draft_id: string | null
  source: string
  note: string
  stats_json: string
  rolled_back_at: string | null
  create_time: string
}

interface ItemRow {
  item_id: number
  batch_id: string
  action: string
  knowledge_id: string
  before_json: string
  after_json: string
}

function parseJson(raw: string): Record<string, unknown> {
  if (!raw || raw === '{}') return {}
  try {
    const v = JSON.parse(raw) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * R52 起新增了三种**体检修复**动作（merge/rename/reparent）。
 *
 * 别在这里把它们折叠成 `create`：那样回滚时会按「删掉这个节点」处理，
 * 而 merge 的语义是「并入另一个节点」，一刀下去是丢数据。
 * 未识别的值才降级 create（老数据兼容）。
 */
function asAction(v: string): DraftNodeAction {
  if (v === 'update' || v === 'link' || v === 'skip') return v
  // collapse / rewrite 必须在这里登记：漏了会被默认成 'create'，回滚时读回来的动作就跟
  // 写下去的不是一回事（本文件上方 `rowToBatch` 依赖它）。after.kind 才是回滚分派依据。
  if (v === 'merge' || v === 'rename' || v === 'reparent' || v === 'collapse' || v === 'rewrite') return v
  return 'create'
}

function rowToBatch(r: BatchRow): ApplyBatch {
  let stats: Record<string, number> = {}
  try {
    const v = JSON.parse(r.stats_json) as unknown
    if (v && typeof v === 'object') stats = v as Record<string, number>
  } catch {
    stats = {}
  }
  return {
    batch_id: r.batch_id,
    draft_id: r.draft_id,
    source: r.source,
    note: r.note,
    stats,
    rolled_back_at: r.rolled_back_at,
    create_time: r.create_time,
  }
}

function rowToItem(r: ItemRow): ApplyBatchItem {
  return {
    item_id: r.item_id,
    batch_id: r.batch_id,
    action: asAction(r.action),
    knowledge_id: r.knowledge_id,
    before: parseJson(r.before_json),
    after: parseJson(r.after_json),
  }
}

export interface CreateBatchInput {
  draft_id?: string | null
  source?: string
  note?: string
}

/** 一条动作记录：before 是动作前的整实体快照（create 传空对象）。 */
export interface AddBatchItemInput {
  action: DraftNodeAction
  knowledge_id: string
  before?: Record<string, unknown>
  after?: Record<string, unknown>
}

export class ApplyBatchRepository {
  constructor(private db: DB) {}

  create(input: CreateBatchInput = {}): ApplyBatch {
    const now = nowIso()
    const id = newId('batch')
    this.db
      .prepare(
        `INSERT INTO apply_batch (batch_id, draft_id, source, note, stats_json, rolled_back_at, create_time)
         VALUES (?, ?, ?, ?, '{}', NULL, ?)`,
      )
      .run(id, input.draft_id ?? null, input.source ?? 'ingest', input.note ?? '', now)
    return this.findById(id)!
  }

  findById(batchId: string): ApplyBatch | null {
    const r = this.db.prepare('SELECT * FROM apply_batch WHERE batch_id = ?').get(batchId) as
      | BatchRow
      | undefined
    return r ? rowToBatch(r) : null
  }

  /** 最近的批次（倒序）。 */
  findRecent(limit = 20): ApplyBatch[] {
    const rows = this.db
      .prepare('SELECT * FROM apply_batch ORDER BY create_time DESC, rowid DESC LIMIT ?')
      .all(limit) as BatchRow[]
    return rows.map(rowToBatch)
  }

  /** 某草稿最近一次的批次（重复 apply 前用它挡）。 */
  findLatestByDraft(draftId: string): ApplyBatch | null {
    const r = this.db
      .prepare('SELECT * FROM apply_batch WHERE draft_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(draftId) as BatchRow | undefined
    return r ? rowToBatch(r) : null
  }

  addItem(batchId: string, item: AddBatchItemInput): number {
    return this.db
      .prepare(
        `INSERT INTO apply_batch_item (batch_id, action, knowledge_id, before_json, after_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        batchId,
        item.action,
        item.knowledge_id,
        JSON.stringify(item.before ?? {}),
        JSON.stringify(item.after ?? {}),
      ).lastInsertRowid as number
  }

  addItems(batchId: string, items: AddBatchItemInput[]): void {
    const tx = this.db.transaction(() => {
      for (const it of items) this.addItem(batchId, it)
    })
    tx()
  }

  /** 明细按 **item_id 倒序**：回滚必须逆着做的顺序来。 */
  findItems(batchId: string): ApplyBatchItem[] {
    const rows = this.db
      .prepare('SELECT * FROM apply_batch_item WHERE batch_id = ? ORDER BY item_id DESC')
      .all(batchId) as ItemRow[]
    return rows.map(rowToItem)
  }

  setStats(batchId: string, stats: Record<string, number>): void {
    this.db
      .prepare('UPDATE apply_batch SET stats_json = ? WHERE batch_id = ?')
      .run(JSON.stringify(stats), batchId)
  }

  markRolledBack(batchId: string, when = nowIso()): void {
    this.db.prepare('UPDATE apply_batch SET rolled_back_at = ? WHERE batch_id = ?').run(when, batchId)
  }
}
