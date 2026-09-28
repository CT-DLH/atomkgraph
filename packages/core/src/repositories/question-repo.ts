// 题库 Repository：question 表（计划书 5.2）
// 知识库与题库两库分离，通过 relate_knowledge_ids 做多对多关联。

import type { Question, QuestionType, ReviewStatus } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, contentHash, nowIso, parseJsonArray } from '../db/util.js'

interface QuestionRow {
  question_id: string
  type: string
  content: string
  options: string
  answer: string
  analysis: string
  difficulty: number
  relate_knowledge_ids: string
  diagnosis_hint: string
  pitfall: string
  review_status: string
  content_hash: string
  deleted_at: string | null
  source: string
  create_time: string
  update_time: string
}

function rowToQuestion(r: QuestionRow, knowledgeIds?: string[]): Question {
  return {
    question_id: r.question_id,
    type: r.type as QuestionType,
    content: r.content,
    options: parseJsonArray(r.options),
    answer: r.answer,
    analysis: r.analysis,
    difficulty: r.difficulty,
    relate_knowledge_ids: knowledgeIds ?? parseJsonArray(r.relate_knowledge_ids),
    diagnosis_hint: r.diagnosis_hint ?? '',
    pitfall: r.pitfall ?? '',
    review_status: r.review_status as ReviewStatus,
    content_hash: r.content_hash,
    deleted_at: r.deleted_at,
    source: r.source as 'ai' | 'manual',
  }
}

export interface CreateQuestionInput {
  content: string
  type?: QuestionType
  options?: string[]
  answer?: string
  analysis?: string
  difficulty?: number
  relate_knowledge_ids?: string[]
  diagnosis_hint?: string
  pitfall?: string
  source?: 'ai' | 'manual'
}

export type UpdateQuestionInput = Partial<
  Pick<Question, 'content' | 'type' | 'options' | 'answer' | 'analysis' | 'difficulty' | 'relate_knowledge_ids' | 'diagnosis_hint' | 'pitfall' | 'review_status'>
>

export class QuestionRepository {
  constructor(private db: DB) {}

  create(input: CreateQuestionInput): Question {
    const now = nowIso()
    const entity: Question = {
      question_id: newId('q'),
      type: input.type ?? 'single',
      content: input.content,
      options: input.options ?? [],
      answer: input.answer ?? '',
      analysis: input.analysis ?? '',
      difficulty: input.difficulty ?? 3,
      relate_knowledge_ids: input.relate_knowledge_ids ?? [],
      diagnosis_hint: input.diagnosis_hint ?? '',
      pitfall: input.pitfall ?? '',
      review_status: 'default',
      content_hash: contentHash(input.content),
      deleted_at: null,
      source: input.source ?? 'manual',
    }
    this.db
      .prepare(
        `INSERT INTO question (question_id, type, content, options, answer, analysis, difficulty,
          relate_knowledge_ids, diagnosis_hint, pitfall, review_status, content_hash, deleted_at, source, create_time, update_time)
         VALUES (@question_id, @type, @content, @options, @answer, @analysis, @difficulty,
          @relate_knowledge_ids, @diagnosis_hint, @pitfall, @review_status, @content_hash, @deleted_at, @source, @create_time, @update_time)`,
      )
      .run({
        ...entity,
        options: JSON.stringify(entity.options),
        relate_knowledge_ids: JSON.stringify(entity.relate_knowledge_ids),
        create_time: now,
        update_time: now,
      })
    this.syncKnowledgeLinks(entity.question_id, entity.relate_knowledge_ids, 'manual')
    return entity
  }

  /** 同步题目-知识点关联表（整体替换指定 question 的关联；source 默认 manual）。
   *  只写入仍存在的知识点，避免悬空外键。 */
  syncKnowledgeLinks(questionId: string, knowledgeIds: string[], source = 'manual'): void {
    const exists = this.db.prepare(
      'SELECT 1 FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL',
    )
    const del = this.db.prepare('DELETE FROM question_knowledge WHERE question_id = ?')
    const ins = this.db.prepare(
      'INSERT OR IGNORE INTO question_knowledge (question_id, knowledge_id, source, create_time) VALUES (?, ?, ?, ?)',
    )
    const now = nowIso()
    const run = this.db.transaction(() => {
      del.run(questionId)
      for (const kid of knowledgeIds) {
        if (exists.get(kid)) ins.run(questionId, kid, source, now)
      }
    })
    run()
  }

  /** 追加一条题目-知识点关联（不删除已有；用于向量自动关联）。 */
  addKnowledgeLink(questionId: string, knowledgeId: string, source = 'vector'): boolean {
    const exists = this.db
      .prepare('SELECT 1 FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL')
      .get(knowledgeId)
    if (!exists) return false
    const r = this.db
      .prepare(
        'INSERT OR IGNORE INTO question_knowledge (question_id, knowledge_id, source, create_time) VALUES (?, ?, ?, ?)',
      )
      .run(questionId, knowledgeId, source, nowIso())
    return r.changes > 0
  }

  /** 读取题目关联的知识点 ID（走关联表，非 JSON 字段）。 */
  findKnowledgeIds(questionId: string): string[] {
    const rows = this.db
      .prepare('SELECT knowledge_id FROM question_knowledge WHERE question_id = ? ORDER BY create_time')
      .all(questionId) as Array<{ knowledge_id: string }>
    return rows.map((r) => r.knowledge_id)
  }

  /** 用关联表数据填充题目的 relate_knowledge_ids（关联表为事实源）。 */
  private hydrate(q: Question): Question {
    return { ...q, relate_knowledge_ids: this.findKnowledgeIds(q.question_id) }
  }

  findById(id: string): Question | null {
    const row = this.db
      .prepare('SELECT * FROM question WHERE question_id = ? AND deleted_at IS NULL')
      .get(id) as QuestionRow | undefined
    return row ? this.hydrate(rowToQuestion(row)) : null
  }

  findAll(): Question[] {
    const rows = this.db
      .prepare('SELECT * FROM question WHERE deleted_at IS NULL ORDER BY create_time')
      .all() as QuestionRow[]
    return rows.map((r) => this.hydrate(rowToQuestion(r)))
  }

  /** 按知识点反查关联题目（多对多的一侧）：走关联表 JOIN 索引，替代 LIKE 全表扫。 */
  findByKnowledge(knowledgeId: string): Question[] {
    const rows = this.db
      .prepare(
        `SELECT q.* FROM question q
         JOIN question_knowledge qk ON qk.question_id = q.question_id
         WHERE qk.knowledge_id = ? AND q.deleted_at IS NULL
         ORDER BY q.create_time`,
      )
      .all(knowledgeId) as QuestionRow[]
    return rows.map((r) => this.hydrate(rowToQuestion(r)))
  }

  update(id: string, patch: UpdateQuestionInput): Question | null {
    const current = this.findById(id)
    if (!current) return null
    const merged = { ...current, ...patch }
    this.db
      .prepare(
        `UPDATE question SET type = @type, content = @content, options = @options, answer = @answer, analysis = @analysis,
          difficulty = @difficulty, relate_knowledge_ids = @relate_knowledge_ids,
          diagnosis_hint = @diagnosis_hint, pitfall = @pitfall,
          review_status = @review_status, content_hash = @content_hash, update_time = @update_time
         WHERE question_id = @question_id`,
      )
      .run({
        question_id: id,
        type: merged.type,
        content: merged.content,
        options: JSON.stringify(merged.options),
        answer: merged.answer,
        analysis: merged.analysis,
        difficulty: merged.difficulty,
        relate_knowledge_ids: JSON.stringify(merged.relate_knowledge_ids),
        diagnosis_hint: merged.diagnosis_hint,
        pitfall: merged.pitfall,
        review_status: merged.review_status,
        content_hash:
          patch.content !== undefined ? contentHash(merged.content) : current.content_hash,
        update_time: nowIso(),
      })
    if (patch.relate_knowledge_ids !== undefined) {
      this.syncKnowledgeLinks(id, merged.relate_knowledge_ids, 'manual')
    }
    return this.findById(id)
  }

  softDelete(id: string): boolean {
    const r = this.db
      .prepare('UPDATE question SET deleted_at = ?, update_time = ? WHERE question_id = ? AND deleted_at IS NULL')
      .run(nowIso(), nowIso(), id)
    return r.changes > 0
  }
}
