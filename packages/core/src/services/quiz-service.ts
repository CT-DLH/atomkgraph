// 题库服务（计划书模块4：习题练习与掌握度评估）
// 职责：出题查询（按知识点/薄弱点）、自动批改、错题集。
// 批改后经 ReviewService.recordAnswer 更新 SM-2 与掌握度（唯一事实源）。

import type { Question, QuestionAttempt } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { QuestionAttemptRepository, QuestionRepository } from '../repositories/question-repo.js'
import { LearningRecordRepository } from '../repositories/learning-repo.js'
import { ReviewService, type AnswerFeedback } from './review-service.js'
import { dedupeFamilies } from './variant-service.js'
import { gradeAnswer, gradeSubQuestions, toSm2Grade, type GradeResult, type SubGradeDetail } from '../quiz.js'

/** 一次作答的批改 + 掌握度反馈。 */
export interface QuizAttemptResult extends GradeResult {
  question_id: string
  /** 不可判分（简答）时为 null */
  feedback: AnswerFeedback | null
  /** 错题集是否已收录此题 */
  addedToWrongSet: boolean
  /** R20：这是该题的第几次作答（含本次）。「再做一次」时用来提示「第 2 次作答」。 */
  attempt_no: number
  /**
   * R41：一题多问的逐问批改明细（普通单问题时为 undefined）。
   *
   * 前端要靠它逐问回显「对/错 + 得分」——只回一个总分的话，用户看不到
   * 是哪一问错了，等于白判。不可判分小问也在这里（`gradable:false`），
   * 这样前端能显示「本问需自评」而不是默默算 0 分。
   */
  subs?: SubGradeDetail[]
  /** R41：可判分部分实得总分（一题多问时才有意义）。 */
  earned?: number
  /** R41：可判分部分满分。 */
  total?: number
  /** R41：得分率 = earned / total。 */
  ratio?: number
}

export class QuizService {
  private questions: QuestionRepository
  private records: LearningRecordRepository
  private review: ReviewService
  private attempts: QuestionAttemptRepository

  constructor(db: DB, review?: ReviewService) {
    this.questions = new QuestionRepository(db)
    this.records = new LearningRecordRepository(db)
    this.attempts = new QuestionAttemptRepository(db)
    this.review = review ?? new ReviewService(db)
  }

  /** 按知识点出题（多对多一侧）。 */
  questionsForKnowledge(knowledgeId: string): Question[] {
    return this.questions.findByKnowledge(knowledgeId)
  }

  /**
   * 随机抽题：给定知识点集合，抽取若干题。
   *
   * R22：难度过滤参数由「等级上限 1-5」改为 **`minScoreRate`（得分期望比例下限）**。
   * 语义变了，名字必须跟着变——旧名 `maxDifficulty: 0.4` 会被误读成
   * 「最难的题不超过 0.4（= 很简单的题）」，而新语义下它其实是「只抽难题」。
   * 这种歧义靠注释救不回来，只能换名。
   *
   * R61-P5：`dedupeVariantFamilies` —— 同一**变式族**只抽一道。
   * 默认开。这是「整合变式题」的最终落点：同一道题抽三遍，测出来的是记忆力。
   * `keepRoot: false` 时优先抽变式（想练迁移而不是回忆原题）。
   *
   * 去重放在**打乱之前**（先按族收敛池子，再随机取）——
   * 反过来的话，随机会先把同族题散开，「取前 N 条」仍可能拿到同族的多道。
   */
  drawQuestions(
    knowledgeIds: string[],
    count = 10,
    opts: { minScoreRate?: number; dedupeVariantFamilies?: boolean; keepVariantRoot?: boolean } = {},
  ): Question[] {
    const pool: Question[] = []
    const seen = new Set<string>()
    for (const kid of knowledgeIds) {
      for (const q of this.questions.findByKnowledge(kid)) {
        if (seen.has(q.question_id)) continue
        // 难度系数越大越简单：下限过滤掉「太难的题」
        if (opts.minScoreRate != null && q.difficulty < opts.minScoreRate) continue
        seen.add(q.question_id)
        pool.push(q)
      }
    }
    // 族去重先于随机：见方法注释
    const deduped =
      opts.dedupeVariantFamilies === false
        ? pool
        : dedupeFamilies(pool, { keepRoot: opts.keepVariantRoot !== true })
    for (let i = deduped.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = deduped[i]!
      deduped[i] = deduped[j]!
      deduped[j] = tmp
    }
    return deduped.slice(0, count)
  }

  /**
   * 作答并批改：
   *  1) 取题 → gradeAnswer 判分
   *  2) 可判分时经 ReviewService 更新 SM-2 + 掌握度（题目关联的首个知识点）
   *  3) 答错时 addedToWrongSet=true
   *  4) **每次作答都写入作答历史**（R20）——「再做一次」才有可比对的轨迹
   */
  submitAnswer(questionId: string, got: string, opts: { duration?: number } = {}): QuizAttemptResult | null {
    const q = this.questions.findById(questionId)
    if (!q) return null

    // R41：一题多问（有 sub_questions）走**按分折算**判分——逐小问比对、只判客观小题、
    // 按分值加权算得分率，≥ `SUB_PASS_RATIO` 整题算对。
    //
    // R29 时这里一律按「不可自动判分」处理：那时没有分值概念，多段作答无从比对，
    // 硬拿整段跟母题 answer 比只会永远判错、还把错误记进 SM-2（掌握度被莫名拉低）。
    // 现在有了 `score` / `full_score`，才具备「客观小问自动判分」的条件。
    //
    // ⚠️ 注意 `graded` 的类型是 `GradeResult`（子判分结果是它的超集）：
    // 下游只看 autoGradable / correct，逐问明细另行透传，不改这条链路。
    const subGraded =
      (q.sub_questions?.length ?? 0) > 0
        ? gradeSubQuestions(q.sub_questions!, got, q.full_score)
        : null
    const graded: GradeResult = subGraded ?? gradeAnswer(q.type, q.answer, got)
    let feedback: AnswerFeedback | null = null
    let grade: number | null = null

    if (graded.autoGradable) {
      grade = toSm2Grade(graded.correct, q.difficulty)
      // 落点取**最深**的关联节点：一道题可能同时挂着「节」和「原子点」，
      // 取 `relate_knowledge_ids[0]` 等于按插入顺序决定，掌握度会记在容器上。
      const targetKid = this.questions.deepestKnowledgeId(questionId) ?? q.relate_knowledge_ids[0]
      if (grade != null && targetKid) {
        feedback = this.review.recordAnswer(targetKid, grade, {
          questionId,
          duration: opts.duration,
        })
      }
    }

    // 不可判分的题型（简答/计算）correct 存 null —— 「没法判」不等于「判错」
    this.attempts.create({
      question_id: questionId,
      answer: got,
      correct: graded.autoGradable ? graded.correct : null,
      grade,
      duration: opts.duration ?? 0,
    })

    // 先落库再计数：本次就是第 N 次作答（N 含本次）
    return {
      ...graded,
      question_id: questionId,
      feedback,
      addedToWrongSet: graded.correct === false,
      attempt_no: this.attempts.countByQuestion(questionId),
      // R41：逐问明细只在「一题多问」时才有——普通单问题不带这几个键，
      // 免得前端要分辨「空数组」与「没有这个概念」。
      ...(subGraded
        ? {
            subs: subGraded.subs,
            earned: subGraded.earned,
            total: subGraded.total,
            ratio: subGraded.ratio,
          }
        : {}),
    }
  }

  /** R20：某题的作答历史（时间倒序）。 */
  attemptsFor(questionId: string, limit = 20): QuestionAttempt[] {
    return this.attempts.findByQuestion(questionId, limit)
  }

  /** 全部有过作答记录的题目 id（题库列表一次标记「已作答」用）。 */
  attemptedQuestionIds(): string[] {
    return this.attempts.attemptedQuestionIds()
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

  /** 全部已手动标记掌握度的题目（方便后续定位复习）。 */
  masteryFlags(): Question[] {
    return this.questions.masteryFlags()
  }
}
