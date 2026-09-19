// 导入导出服务（计划书模块6 / Phase 4）：JSON 全库备份 + Markdown 导出。
// 计划书 8B：「数据导出格式 JSON + Markdown 优先」。

import type { Knowledge, Question, Relation, Tag } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { RelationRepository } from '../repositories/relation-repo.js'
import { TagRepository } from '../repositories/tag-repo.js'

export interface ExportBundle {
  version: number
  exported_at: string
  knowledge: Knowledge[]
  questions: Question[]
  relations: Relation[]
  tags: Tag[]
}

export interface RestoreResult {
  knowledge: number
  questions: number
  relations: number
  tags: number
  skipped: number
}

export class ExportService {
  private knowledge: KnowledgeRepository
  private questions: QuestionRepository
  private relations: RelationRepository
  private tags: TagRepository

  constructor(private db: DB) {
    this.knowledge = new KnowledgeRepository(db)
    this.questions = new QuestionRepository(db)
    this.relations = new RelationRepository(db)
    this.tags = new TagRepository(db)
  }

  /** 导出全库为 JSON bundle。 */
  exportJson(): ExportBundle {
    return {
      version: 1,
      exported_at: new Date().toISOString(),
      knowledge: this.knowledge.findAll(),
      questions: this.questions.findAll(),
      relations: this.relations.findAll(),
      tags: this.tags.findAll(),
    }
  }

  /** 导出知识点树为 Markdown（含标题、类型、内容、题目）。 */
  exportTreeMarkdown(rootId?: string): string {
    const all = this.knowledge.findAll()
    const byParent = new Map<string | null, Knowledge[]>()
    for (const k of all) {
      const arr = byParent.get(k.parent_id)
      if (arr) arr.push(k)
      else byParent.set(k.parent_id, [k])
    }
    const lines: string[] = []
    const render = (node: Knowledge, depth: number): void => {
      lines.push(`${'#'.repeat(Math.min(6, depth + 1))} ${node.title}`)
      lines.push('')
      lines.push(`> 类型：${node.knowledge_type} · 难度：${node.difficulty}`)
      lines.push('')
      if (node.content) {
        lines.push(node.content)
        lines.push('')
      }
      // 关联题目
      const qs = this.questions.findByKnowledge(node.knowledge_id)
      if (qs.length > 0) {
        lines.push(`**配套题目（${qs.length}）**`)
        lines.push('')
        qs.forEach((q, i) => {
          lines.push(`${i + 1}. ${q.content}`)
          if (q.answer) lines.push(`   - 答案：${q.answer}`)
          if (q.analysis) lines.push(`   - 解析：${q.analysis}`)
        })
        lines.push('')
      }
      for (const c of (byParent.get(node.knowledge_id) ?? [])) render(c, depth + 1)
    }
    if (rootId) {
      const root = this.knowledge.findById(rootId)
      if (root) render(root, 0)
    } else {
      for (const root of byParent.get(null) ?? []) render(root, 0)
    }
    return lines.join('\n')
  }

  /**
   * 从 JSON bundle 导入（恢复/迁移）。
   * 幂等：已存在的 ID 跳过（INSERT OR IGNORE），可重复导入。
   */
  importJson(bundle: ExportBundle): RestoreResult {
    const result: RestoreResult = { knowledge: 0, questions: 0, relations: 0, tags: 0, skipped: 0 }
    const tx = this.db.transaction(() => {
      // 标签
      const insTag = this.db.prepare(
        `INSERT OR IGNORE INTO tag (tag_id, name, parent_tag_id, description, sort_order, create_time, update_time)
         VALUES (@tag_id, @name, @parent_tag_id, @description, 0, @t, @t)`,
      )
      for (const t of bundle.tags ?? []) {
        const r = insTag.run({ ...t, t: new Date().toISOString() })
        r.changes > 0 ? result.tags++ : result.skipped++
      }
      // 知识点
      const insK = this.db.prepare(
        `INSERT OR IGNORE INTO knowledge (
          knowledge_id, title, content, parent_id, tag_ids, knowledge_type, weight, difficulty,
          sort_order, review_status, edit_count, content_hash, deleted_at, pos_x, pos_y, pos_pinned,
          ease_factor, interval_days, last_review_at, repetitions, source, create_time, update_time)
         VALUES (@knowledge_id, @title, @content, @parent_id, @tag_ids, @knowledge_type, @weight, @difficulty,
          @sort_order, @review_status, @edit_count, @content_hash, @deleted_at, @pos_x, @pos_y, @pos_pinned,
          @ease_factor, @interval_days, @last_review_at, @repetitions, @source, @create_time, @update_time)`,
      )
      for (const k of bundle.knowledge ?? []) {
        const r = insK.run({ ...k, tag_ids: JSON.stringify(k.tag_ids ?? []), pos_pinned: k.pos_pinned ? 1 : 0 })
        r.changes > 0 ? result.knowledge++ : result.skipped++
      }
      // 题目
      const insQ = this.db.prepare(
        `INSERT OR IGNORE INTO question (
          question_id, type, content, answer, analysis, difficulty, relate_knowledge_ids,
          review_status, content_hash, deleted_at, source, create_time, update_time)
         VALUES (@question_id, @type, @content, @answer, @analysis, @difficulty, @relate_knowledge_ids,
          @review_status, @content_hash, @deleted_at, @source, @t, @t)`,
      )
      for (const q of bundle.questions ?? []) {
        const r = insQ.run({ ...q, relate_knowledge_ids: JSON.stringify(q.relate_knowledge_ids ?? []), t: new Date().toISOString() })
        r.changes > 0 ? result.questions++ : result.skipped++
      }
      // 关系
      const insR = this.db.prepare(
        `INSERT OR IGNORE INTO relation (relation_id, source_id, target_id, relation_type, weight, source, review_status, create_time)
         VALUES (@relation_id, @source_id, @target_id, @relation_type, @weight, @source, @review_status, @create_time)`,
      )
      for (const rel of bundle.relations ?? []) {
        const r = insR.run(rel)
        r.changes > 0 ? result.relations++ : result.skipped++
      }
    })
    tx()
    return result
  }
}
