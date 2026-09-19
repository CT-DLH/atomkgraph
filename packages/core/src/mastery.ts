// 掌握度聚合与工具（计划书 5.0 层级规则）

// 内容指纹统一由 db/util 提供（唯一事实源），此处 re-export 保持向后兼容。
export { contentHash } from './db/util.js'
import type { Mastery } from '@atomkgraph/shared'

// ---- 多因子综合掌握度（计划书模块4）----
// 主因子：难度加权正确率 + SM-2 派生分；小幅修正：学习时长 + 提问次数。
// 默认权重 50/30/20（计划书 8B「三因子权重 50/30/20」，跑起来再调）。

export interface MasteryWeights {
  /** 正确率权重（主因子） */
  accuracy: number
  /** SM-2 派生分权重（主因子） */
  sm2: number
  /** 学习时长/提问次数修正权重 */
  effort: number
}

export const DEFAULT_MASTERY_WEIGHTS: MasteryWeights = { accuracy: 0.5, sm2: 0.3, effort: 0.2 }

/**
 * 难度加权正确率（0-1）。
 * 权重 = 题目难度（1-5）；难度越高，答对/答错对结果影响越大。
 * 无答题记录时返回 null（交由上层决定是否回退到纯 SM-2）。
 */
export function weightedAccuracy(
  answers: Array<{ correct: boolean; difficulty: number }>,
): number | null {
  if (answers.length === 0) return null
  let wSum = 0
  let wCorrect = 0
  for (const a of answers) {
    const w = Math.max(1, Math.min(5, a.difficulty))
    wSum += w
    if (a.correct) wCorrect += w
  }
  return wSum > 0 ? wCorrect / wSum : null
}

/**
 * 学习投入修正项（0-1）：时长与提问次数各占一半，均设饱和上限。
 * 时长 120 分钟、提问 20 次即达饱和，避免刷时长堆分。
 */
export function effortFactor(studyMinutes: number, askCount: number): number {
  const timePart = Math.min(1, Math.max(0, studyMinutes) / 120)
  const askPart = Math.min(1, Math.max(0, askCount) / 20)
  return 0.5 * timePart + 0.5 * askPart
}

/**
 * 综合掌握度（0-100）。
 * - 有答题记录：正确率×w.accuracy + sm2×w.sm2 + effort×100×w.effort
 * - 无答题记录：退化为纯 SM-2 派生分（保持与旧行为一致）
 */
export function compositeMastery(input: {
  sm2Score: number
  accuracy: number | null
  studyMinutes?: number
  askCount?: number
  weakThreshold?: number
  masteredThreshold?: number
  weights?: MasteryWeights
}): Mastery {
  const weak = input.weakThreshold ?? 40
  const mastered = input.masteredThreshold ?? 80
  const w = input.weights ?? DEFAULT_MASTERY_WEIGHTS

  let score: number
  if (input.accuracy === null) {
    score = input.sm2Score
  } else {
    const effort = effortFactor(input.studyMinutes ?? 0, input.askCount ?? 0)
    score = input.accuracy * 100 * w.accuracy + input.sm2Score * w.sm2 + effort * 100 * w.effort
  }
  score = Math.max(0, Math.min(100, Math.round(score)))
  let status: Mastery['status'] = 'learning'
  if (score < weak) status = 'weak'
  else if (score >= mastered) status = 'mastered'
  return { score, status }
}

/** 父节点掌握度聚合（计划书 5.0）：
 *  有自身答题记录时 = 0.3×自身 + 0.7×子节点加权聚合
 *  无自身答题记录时 = 1.0×子节点加权聚合
 */
export function aggregateMastery(
  self: number | null,
  children: Array<{ score: number; weight: number; difficulty: number }>,
): number {
  if (children.length === 0) return self ?? 0

  let totalWeight = 0
  let weightedSum = 0
  for (const c of children) {
    const w = Math.max(0.0001, c.weight) * Math.max(1, c.difficulty)
    totalWeight += w
    weightedSum += c.score * w
  }
  const childAgg = totalWeight > 0 ? weightedSum / totalWeight : 0

  if (self === null) return Math.round(childAgg)
  return Math.round(0.3 * self + 0.7 * childAgg)
}

/** 冷启动智能推断（计划书模块4）：
 *  父节点已掌握 → 子节点推断为已掌握（来源标记 inferred）
 *  默认仅向上/向下推断一层，保守起步
 */
export function inferFromParent(
  parentMastery: number,
  masteredThreshold = 80,
): { shouldInfer: boolean; inferredScore: number } {
  if (parentMastery >= masteredThreshold) {
    return { shouldInfer: true, inferredScore: parentMastery }
  }
  return { shouldInfer: false, inferredScore: 0 }
}
