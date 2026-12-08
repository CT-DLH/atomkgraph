// 学习记录 + 复习队列 Repository（计划书 5.4 / 5.5）
// 两者都是「学习行为」类数据，放在同一模块便于复习调度协同。

import type { LearningRecord, RecordType } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'

interface RecordRow {
  record_id: string
  type: string
  target_id: string
  result: string | null
  duration: number
  timestamp: string
}

function rowToRecord(r: RecordRow): LearningRecord {
  return {
    record_id: r.record_id,
    type: r.type as RecordType,
    target_id: r.target_id,
    result: r.result,
    duration: r.duration,
    timestamp: r.timestamp,
  }
}

export interface CreateRecordInput {
  type: RecordType
  target_id: string
  result?: string | null
  duration?: number
}

export class LearningRecordRepository {
  constructor(private db: DB) {}

  create(input: CreateRecordInput): LearningRecord {
    const entity: LearningRecord = {
      record_id: newId('rec'),
      type: input.type,
      target_id: input.target_id,
      result: input.result ?? null,
      duration: input.duration ?? 0,
      timestamp: nowIso(),
    }
    this.db
      .prepare(
        `INSERT INTO learning_record (record_id, type, target_id, result, duration, timestamp)
         VALUES (@record_id, @type, @target_id, @result, @duration, @timestamp)`,
      )
      .run(entity)
    return entity
  }

  findById(id: string): LearningRecord | null {
    const row = this.db.prepare('SELECT * FROM learning_record WHERE record_id = ?').get(id) as
      | RecordRow
      | undefined
    return row ? rowToRecord(row) : null
  }

  /** 某知识点的全部学习记录（时间倒序），用于掌握度计算与学习轨迹。 */
  findByTarget(targetId: string): LearningRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM learning_record WHERE target_id = ? ORDER BY timestamp DESC')
      .all(targetId) as RecordRow[]
    return rows.map(rowToRecord)
  }

  findByType(type: RecordType, limit = 100): LearningRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM learning_record WHERE type = ? ORDER BY timestamp DESC LIMIT ?')
      .all(type, limit) as RecordRow[]
    return rows.map(rowToRecord)
  }

  /** 总学习时长（秒），供仪表盘使用。 */
  totalDuration(): number {
    const r = this.db.prepare('SELECT COALESCE(SUM(duration), 0) AS total FROM learning_record').get() as {
      total: number
    }
    return r.total
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM learning_record').get() as { c: number }).c
  }
}

// ---- 复习队列 ----

interface QueueRow {
  queue_id: string
  knowledge_id: string
  due_at: string
  priority: number
  status: string
  create_time: string
}

export interface ReviewQueueItem {
  queue_id: string
  knowledge_id: string
  due_at: string
  priority: number
  status: 'pending' | 'done' | 'skipped'
  create_time: string
}

function rowToQueue(r: QueueRow): ReviewQueueItem {
  return {
    queue_id: r.queue_id,
    knowledge_id: r.knowledge_id,
    due_at: r.due_at,
    priority: r.priority,
    status: r.status as ReviewQueueItem['status'],
    create_time: r.create_time,
  }
}

export class ReviewQueueRepository {
  constructor(private db: DB) {}

  /** 入队；同一知识点已有 pending 项时更新其到期时间，避免重复堆积。 */
  enqueue(knowledgeId: string, dueAt: string, priority = 0): ReviewQueueItem {
    const existing = this.db
      .prepare("SELECT * FROM review_queue WHERE knowledge_id = ? AND status = 'pending'")
      .get(knowledgeId) as QueueRow | undefined
    if (existing) {
      this.db
        .prepare('UPDATE review_queue SET due_at = ?, priority = ? WHERE queue_id = ?')
        .run(dueAt, priority, existing.queue_id)
      return { ...rowToQueue(existing), due_at: dueAt, priority }
    }
    const item: ReviewQueueItem = {
      queue_id: newId('rq'),
      knowledge_id: knowledgeId,
      due_at: dueAt,
      priority,
      status: 'pending',
      create_time: nowIso(),
    }
    this.db
      .prepare(
        `INSERT INTO review_queue (queue_id, knowledge_id, due_at, priority, status, create_time)
         VALUES (@queue_id, @knowledge_id, @due_at, @priority, @status, @create_time)`,
      )
      .run(item)
    return item
  }

  /** 取到期项（按优先级降序、到期时间升序），供复习提醒生成队列。 */
  findDue(now: string = nowIso(), limit = 50): ReviewQueueItem[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM review_queue WHERE status = 'pending' AND due_at <= ? ORDER BY priority DESC, due_at ASC LIMIT ?",
      )
      .all(now, limit) as QueueRow[]
    return rows.map(rowToQueue)
  }

  markStatus(queueId: string, status: ReviewQueueItem['status']): boolean {
    return (
      this.db.prepare('UPDATE review_queue SET status = ? WHERE queue_id = ?').run(status, queueId)
        .changes > 0
    )
  }

  findAll(): ReviewQueueItem[] {
    const rows = this.db
      .prepare('SELECT * FROM review_queue ORDER BY due_at')
      .all() as QueueRow[]
    return rows.map(rowToQueue)
  }
}

// ---- 复习历史轨迹（Phase 4） ----

export interface ReviewHistoryItem {
  id: number
  knowledge_id: string
  reviewed_at: string
  quality: number | null
  mastery_before: number | null
  mastery_after: number | null
  misconception_detected: string | null
  notes: string | null
}

export interface CreateReviewHistoryInput {
  knowledge_id: string
  quality?: number
  mastery_before?: number
  mastery_after?: number
  misconception_detected?: string
  notes?: string
}

interface RevHistRow {
  id: number
  knowledge_id: string
  reviewed_at: string
  quality: number | null
  mastery_before: number | null
  mastery_after: number | null
  misconception_detected: string | null
  notes: string | null
}

function rowToRevHist(r: RevHistRow): ReviewHistoryItem {
  return { ...r }
}

export class ReviewHistoryRepository {
  constructor(private db: DB) {}

  create(input: CreateReviewHistoryInput): ReviewHistoryItem {
    const r = this.db
      .prepare(
        `INSERT INTO review_history (knowledge_id, reviewed_at, quality, mastery_before, mastery_after, misconception_detected, notes)
         VALUES (@knowledge_id, @reviewed_at, @quality, @mastery_before, @mastery_after, @misconception_detected, @notes)`,
      )
      .run({
        knowledge_id: input.knowledge_id,
        reviewed_at: nowIso(),
        quality: input.quality ?? null,
        mastery_before: input.mastery_before ?? null,
        mastery_after: input.mastery_after ?? null,
        misconception_detected: input.misconception_detected ?? null,
        notes: input.notes ?? null,
      })
    const row = this.db
      .prepare('SELECT * FROM review_history WHERE id = ?')
      .get(r.lastInsertRowid) as RevHistRow
    return rowToRevHist(row)
  }

  /**
   * 某知识点的复习轨迹（时间倒序），用于掌握度曲线。
   *
   * **必须带 `rowid DESC` 次序判据**：`reviewed_at` 只到秒，连答两题落在同一秒时
   * 排序退化成库内顺序、不确定，掌握度曲线的「最新一条」会随机翻（test-chunking
   * 因此偶发红：单跑过、全量跑红）。
   */
  findByKnowledge(knowledgeId: string, limit = 100): ReviewHistoryItem[] {
    const rows = this.db
      .prepare('SELECT * FROM review_history WHERE knowledge_id = ? ORDER BY reviewed_at DESC, rowid DESC LIMIT ?')
      .all(knowledgeId, limit) as RevHistRow[]
    return rows.map(rowToRevHist)
  }
}
