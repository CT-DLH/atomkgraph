// 题库服务（计划书模块4：习题练习与掌握度评估）
// 职责：出题查询（按知识点/薄弱点）、自动批改、错题集。
// 批改后经 ReviewService.recordAnswer 更新 SM-2 与掌握度（唯一事实源）。

import type { Question } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { LearningRecordRepository } from '../repositories/learning-repo.js'
import { ReviewService, type AnswerFeedback } from './review-service.js'
import { gradeAnswer, toSm2Grade, type GradeResult } from '../quiz.js'

/** 一次作答的批改 + 掌握度反馈。 */
export interface QuizAttemptResult extends GradeResult {
  question_id: string
  /** 不可判分（简答）时为 null */
  feedback: AnswerFeedback | null
  /** 错题集是否已收录此题 */
  addedToWrongSet: boolean
}

export class QuizService {
  private questions: QuestionRepository
  private records: LearningRecordRepository
  private review: ReviewService

  constructor(db: DB, review?: ReviewService) {
    this.questions = new QuestionRepository(db)
    this.records = new LearningRecordRepository(db)
    this.review = review ?? new ReviewService(db)
  }

  /** 按知识点出题（多对多一侧）。 */
  questionsForKnowledge(knowledgeId: string): Question[] {
    return this.questions.findByKnowledge(knowledgeId)
  }

  /** 随机抽题：给定知识点集合，抽取若干题（可选按难度过滤）。 */
  drawQuestions(knowledgeIds: string[], count = 10, opts: { maxDifficulty?: number } = {}): Question[] {
    const pool: Question[] = []
    const seen = new Set<string>()
    for (const kid of knowledgeIds) {
      for (const q of this.questions.findByKnowledge(kid)) {
        if (seen.has(q.question_id)) continue
        if (opts.maxDifficulty != null && q.difficulty > opts.maxDifficulty) continue
        seen.add(q.question_id)
        pool.push(q)
      }
    }
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = pool[i]!
      pool[i] = pool[j]!
      pool[j] = tmp
    }
    return pool.slice(0, count)
  }

  /**
   * 作答并批改：
   *  1) 取题 → gradeAnswer 判分
   *  2) 可判分时经 ReviewService 更新 SM-2 + 掌握度（题目关联的首个知识点）
   *  3) 答错时 addedToWrongSet=true
   */
  submitAnswer(questionId: string, got: string, opts: { duration?: number } = {}): QuizAttemptResult | null {
    const q = this.questions.findById(questionId)
    if (!q) return null

    const graded = gradeAnswer(q.type, q.answer, got)
    let feedback: AnswerFeedback | null = null

    if (graded.autoGradable) {
      const grade = toSm2Grade(graded.correct, q.difficulty)
      const targetKid = q.relate_knowledge_ids[0]
      if (grade != null && targetKid) {
        feedback = this.review.recordAnswer(targetKid, grade, {
          questionId,
          duration: opts.duration,
        })
      }
    }

    return {
      ...graded,
      question_id: questionId,
      feedback,
      addedToWrongSet: graded.correct === false,
    }
  }

  /**
   * 错题集：从学习记录里筛出「答错」的题目（grade<3 且 target 是题目）。
   * 同一题多次错只保留最近一次，附最近一次错误时间与错误次数。
   */
  wrongSet(): Array<{ question: Question; lastWrongAt: string; wrongCount: number }> {
    const all = this.records.findByType('answer', 10000)
    const byQuestion = new Map<string, { lastWrongAt: string; wrongCount: number }>()
    for (const r of all) {
      if (!r.target_id.startsWith('q')) continue
      const grade = Number(r.result)
      if (Number.isNaN(grade) || grade >= 3) continue
      const cur = byQuestion.get(r.target_id)
      if (cur) {
        cur.wrongCount++
        if (r.timestamp > cur.lastWrongAt) cur.lastWrongAt = r.timestamp
      } else {
        byQuestion.set(r.target_id, { lastWrongAt: r.timestamp, wrongCount: 1 })
      }
    }
    const out: Array<{ question: Question; lastWrongAt: string; wrongCount: number }> = []
    for (const entry of byQuestion) {
      const q = this.questions.findById(entry[0])
      if (q) out.push({ question: q, lastWrongAt: entry[1].lastWrongAt, wrongCount: entry[1].wrongCount })
    }
    return out.sort((a, b) => b.lastWrongAt.localeCompare(a.lastWrongAt))
  }
}
