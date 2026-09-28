// 复习调度与掌握度服务（计划书模块4/5）
// 编排 SM-2 算法 + 学习记录 + 复习队列，提供答题反馈、到期复习、进度聚合能力。

import type { Mastery } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import {
  LearningRecordRepository,
  ReviewQueueRepository,
  ReviewHistoryRepository,
  type ReviewQueueItem,
} from '../repositories/learning-repo.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { sm2Update, type SM2State } from '../sm2.js'
import { aggregateMastery, compositeMastery, weightedAccuracy } from '../mastery.js'


/** 掌握度阈值（薄弱线 / 已掌握线），计划书要求可由设置覆盖，此处给默认值。 */
export interface MasteryThresholds {
  weak: number
  mastered: number
}

export const DEFAULT_THRESHOLDS: MasteryThresholds = { weak: 40, mastered: 80 }

export interface AnswerFeedback {
  knowledge_id: string
  grade: number
  sm2: SM2State
  mastery: Mastery
  nextReviewAt: string
}

export class ReviewService {
  private knowledge: KnowledgeRepository
  private records: LearningRecordRepository
  private queue: ReviewQueueRepository
  private questions: QuestionRepository
  private history: ReviewHistoryRepository

  constructor(
    db: DB,
    private thresholds: MasteryThresholds = DEFAULT_THRESHOLDS,
  ) {
    this.knowledge = new KnowledgeRepository(db)
    this.records = new LearningRecordRepository(db)
    this.queue = new ReviewQueueRepository(db)
    this.questions = new QuestionRepository(db)
    this.history = new ReviewHistoryRepository(db)
  }

  /**
   * 收集某知识点的全部答题结果（含直接挂知识点 + 挂在关联题目上的）。
   * 返回 {correct, difficulty} 供难度加权正确率使用。
   */
  private collectAnswers(knowledgeId: string, knowledgeDifficulty: number): Array<{ correct: boolean; difficulty: number }> {
    const out: Array<{ correct: boolean; difficulty: number }> = []
    // 直接挂在知识点上的答题
    for (const r of this.records.findByTarget(knowledgeId)) {
      if (r.type !== 'answer') continue
      out.push({ correct: Number(r.result) >= 3, difficulty: knowledgeDifficulty })
    }
    // 挂在关联题目上的答题（用题目自身难度）
    for (const q of this.questions.findByKnowledge(knowledgeId)) {
      for (const r of this.records.findByTarget(q.question_id)) {
        if (r.type !== 'answer') continue
        out.push({ correct: Number(r.result) >= 3, difficulty: q.difficulty })
      }
    }
    return out
  }

  /** 由 SM-2 参数派生掌握度（0-100）与状态，不落库（纯 SM-2 分，作为综合分的退化基准）。 */
  deriveMastery(state: SM2State): Mastery {
    // 以 interval_days 为主因子映射到 0-100：interval 0→0，约 60 天→100
    const intervalScore = Math.min(100, Math.round((state.interval_days / 60) * 100))
    const repsBonus = Math.min(20, state.repetitions * 5)
    const score = Math.min(100, Math.round(intervalScore * 0.8 + repsBonus))
    let status: Mastery['status']
    if (state.repetitions === 0 && state.interval_days === 0) status = 'new'
    else if (score < this.thresholds.weak) status = 'weak'
    else if (score >= this.thresholds.mastered) status = 'mastered'
    else status = 'learning'
    return { score, status }
  }

  /**
   * 综合掌握度（计划书模块4）：难度加权正确率 + SM-2 + 学习投入 + 阅读（R5）修正。
   * 无任何答题记录时退化为纯 SM-2 派生分。
   */
  deriveMasteryForKnowledge(knowledgeId: string, state: SM2State, difficulty = 3): Mastery {
    if (state.repetitions === 0 && !state.last_review_at) {
      return { score: 0, status: 'new' }
    }
    const sm2Score = this.deriveMastery(state).score
    const recs = this.records.findByTarget(knowledgeId)
    const answers = this.collectAnswers(knowledgeId, difficulty)
    const accuracy = weightedAccuracy(answers)
    const studyMinutes =
      recs.filter((r) => r.type === 'study').reduce((s, r) => s + (r.duration ?? 0), 0) / 60
    const askCount = recs.filter((r) => r.type === 'ask').length
    // R5：阅读维度（次数 + 累计停留秒数）——单独一维，权重给低
    const k = this.knowledge.findById(knowledgeId)
    return compositeMastery({
      sm2Score,
      accuracy,
      studyMinutes,
      askCount,
      readCount: k?.read_count ?? 0,
      readDurationSec: k?.read_duration_sec ?? 0,
      weakThreshold: this.thresholds.weak,
      masteredThreshold: this.thresholds.mastered,
    })
  }

  /**
   * 记录一次答题：写入学习记录 → 更新 SM-2 → 重算掌握度 → 排下一次复习。
   * grade 采用 SM-2 的 0-5 分制（客观题可按正确/错误映射）。
   */
  recordAnswer(
    knowledgeId: string,
    grade: number,
    opts: { questionId?: string; duration?: number; now?: Date } = {},
  ): AnswerFeedback | null {
    const k = this.knowledge.findById(knowledgeId)
    if (!k) return null

    const now = opts.now ?? new Date()
    this.records.create({
      type: 'answer',
      target_id: opts.questionId ?? knowledgeId,
      result: String(grade),
      duration: opts.duration ?? 0,
    })

    const prev: SM2State = {
      ease_factor: k.ease_factor,
      interval_days: k.interval_days,
      repetitions: k.repetitions,
      last_review_at: k.last_review_at,
    }
    const next = sm2Update(prev, grade, now)
    // 掌握度「复习前」值（用旧 SM-2 状态派生）
    const masteryBefore = this.deriveMasteryForKnowledge(knowledgeId, prev, k.difficulty).score
    const mastery = this.deriveMasteryForKnowledge(knowledgeId, next, k.difficulty)

    // 记录复习轨迹（掌握度前后 + 评分），供掌握度曲线/错因分析
    this.history.create({
      knowledge_id: knowledgeId,
      quality: grade,
      mastery_before: masteryBefore,
      mastery_after: mastery.score,
    })

    // 写回 SM-2 参数（掌握度事实源）
    this.knowledge.updateSM2(knowledgeId, {
      ease_factor: next.ease_factor,
      interval_days: next.interval_days,
      repetitions: next.repetitions,
      last_review_at: next.last_review_at,
    })

    const dueAt = new Date(now.getTime() + next.interval_days * 86400000).toISOString()
    this.queue.enqueue(knowledgeId, dueAt, Math.round(100 - mastery.score))

    return { knowledge_id: knowledgeId, grade, sm2: next, mastery, nextReviewAt: dueAt }
  }

  /** 取当前到期复习队列。 */
  dueReviews(limit = 50): ReviewQueueItem[] {
    return this.queue.findDue(new Date().toISOString(), limit)
  }

  /** 标记复习完成。 */
  completeReview(queueId: string): boolean {
    return this.queue.markStatus(queueId, 'done')
  }

  /**
   * 自底向上进度聚合（计划书模块5）：
   * 从叶子节点掌握度按「权重 × 难度」逐级汇总到父节点。
   * 返回每个知识点的聚合掌握度（0-100）。
   */
  aggregateProgress(thresholds: MasteryThresholds = this.thresholds): Map<string, number> {
    const all = this.knowledge.findAll()
    const byParent = new Map<string | null, typeof all>()
    for (const k of all) {
      const arr = byParent.get(k.parent_id)
      if (arr) arr.push(k)
      else byParent.set(k.parent_id, [k])
    }

    const result = new Map<string, number>()

    const compute = (k: (typeof all)[number]): number => {
      const children = byParent.get(k.knowledge_id) ?? []
      const selfState: SM2State = {
        ease_factor: k.ease_factor,
        interval_days: k.interval_days,
        repetitions: k.repetitions,
        last_review_at: k.last_review_at,
      }
      // 「自身记录」含直接挂知识点的记录 + 挂在关联题目上的答题
      const hasOwnRecord =
        this.records.findByTarget(k.knowledge_id).length > 0 ||
        this.questions.findByKnowledge(k.knowledge_id).length > 0
      const selfScore = hasOwnRecord
        ? this.deriveMasteryForKnowledge(k.knowledge_id, selfState, k.difficulty).score
        : null
      const childScores = children.map((c) => ({
        score: compute(c),
        weight: c.weight,
        difficulty: c.difficulty,
      }))
      const score = aggregateMastery(selfScore, childScores)
      result.set(k.knowledge_id, score)
      return score
    }

    for (const root of byParent.get(null) ?? []) compute(root)
    void thresholds
    return result
  }

  /** 薄弱点识别：聚合掌握度低于薄弱线的知识点。 */
  weakPoints(): Array<{ knowledge_id: string; title: string; score: number }> {
    const progress = this.aggregateProgress()
    const out: Array<{ knowledge_id: string; title: string; score: number }> = []
    for (const k of this.knowledge.findAll()) {
      const score = progress.get(k.knowledge_id) ?? 0
      if (score < this.thresholds.weak) {
        out.push({ knowledge_id: k.knowledge_id, title: k.title, score })
      }
    }
    return out.sort((a, b) => a.score - b.score)
  }
}
