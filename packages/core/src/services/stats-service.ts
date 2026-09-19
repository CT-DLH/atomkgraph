// 学习数据统计服务（计划书模块5：学习仪表盘）
// 汇总总时长、知识点计数、掌握度分布、各顶层节点进度，供 Web 仪表盘展示。

import type { DB } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { LearningRecordRepository } from '../repositories/learning-repo.js'
import { ReviewService } from './review-service.js'

export interface MasteryBucket {
  label: string
  count: number
}

export interface ChapterProgress {
  knowledge_id: string
  title: string
  score: number
  childCount: number
}

export interface DashboardStats {
  totalDurationSec: number
  totalKnowledge: number
  mastered: number
  weak: number
  learning: number
  untouched: number
  /** 掌握度分布直方图（0-20/20-40/40-60/60-80/80-100） */
  distribution: MasteryBucket[]
  /** 各顶层节点进度 */
  chapters: ChapterProgress[]
}

export class StatsService {
  private knowledge: KnowledgeRepository
  private records: LearningRecordRepository
  private review: ReviewService

  constructor(db: DB, review?: ReviewService) {
    this.knowledge = new KnowledgeRepository(db)
    this.records = new LearningRecordRepository(db)
    this.review = review ?? new ReviewService(db)
  }

  /** 汇总仪表盘数据。 */
  dashboard(): DashboardStats {
    const all = this.knowledge.findAll()
    const progress = this.review.aggregateProgress()

    let mastered = 0
    let weak = 0
    let learning = 0
    let untouched = 0
    const buckets = [0, 0, 0, 0, 0]

    for (const k of all) {
      const score = progress.get(k.knowledge_id) ?? 0
      const hasRecord = this.records.findByTarget(k.knowledge_id).length > 0
      if (!hasRecord && score === 0) untouched++
      else if (score >= 80) mastered++
      else if (score < 40) weak++
      else learning++
      const idx = Math.min(4, Math.floor(score / 20))
      buckets[idx] = (buckets[idx] ?? 0) + 1
    }

    const distribution: MasteryBucket[] = [
      { label: '0-20', count: buckets[0] ?? 0 },
      { label: '20-40', count: buckets[1] ?? 0 },
      { label: '40-60', count: buckets[2] ?? 0 },
      { label: '60-80', count: buckets[3] ?? 0 },
      { label: '80-100', count: buckets[4] ?? 0 },
    ]

    const childrenOf = new Map<string | null, number>()
    for (const k of all) {
      childrenOf.set(k.parent_id, (childrenOf.get(k.parent_id) ?? 0) + 1)
    }
    const chapters: ChapterProgress[] = all
      .filter((k) => k.parent_id === null)
      .map((k) => ({
        knowledge_id: k.knowledge_id,
        title: k.title,
        score: progress.get(k.knowledge_id) ?? 0,
        childCount: childrenOf.get(k.knowledge_id) ?? 0,
      }))
      .sort((a, b) => a.score - b.score)

    return {
      totalDurationSec: this.records.totalDuration(),
      totalKnowledge: all.length,
      mastered,
      weak,
      learning,
      untouched,
      distribution,
      chapters,
    }
  }
}
