// 掌握度聚合与工具（计划书 5.0 层级规则）

// 内容指纹统一由 db/util 提供（唯一事实源），此处 re-export 保持向后兼容。
export { contentHash } from './db/util.js'
import type { Mastery } from '@atomkgraph/shared'
import { difficultyWeight } from './difficulty.js'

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
  /** R5 阅读维度权重（单独一维，权重给低：只反映"读过/看过几遍"） */
  reading: number
}

/**
 * 默认权重（R5 调整）。
 * 原 50/30/20 无阅读维度；加入「阅读」后按 45/25/18/12 重分：
 * 阅读是弱信号（看了不等于学会），故只占 12，且从各主因子等比让出。
 */
export const DEFAULT_MASTERY_WEIGHTS: MasteryWeights = {
  accuracy: 0.45,
  sm2: 0.25,
  effort: 0.18,
  reading: 0.12,
}

/**
 * 难度加权正确率（0-1）。
 * 权重由 `difficultyWeight` 给出（难度系数 0-1 → 权重 1-5，**难者权重高**）：
 * 答对一道 0.2 的难题比答对一道 0.9 的送分题更能说明水平。
 * 无答题记录时返回 null（交由上层决定是否回退到纯 SM-2）。
 */
export function weightedAccuracy(
  answers: Array<{ correct: boolean; difficulty: number }>,
): number | null {
  if (answers.length === 0) return null
  let wSum = 0
  let wCorrect = 0
  for (const a of answers) {
    const w = difficultyWeight(a.difficulty)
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
 * R5 阅读维度（0-1）：阅读次数与停留时长各占一半，均设饱和上限。
 * 次数 5 次、时长 30 分钟即饱和——阅读是弱信号，不宜无限叠加。
 * 从未阅读（次数 0）返回 0。
 */
export function readingFactor(readCount: number, readDurationSec: number): number {
  if (readCount <= 0) return 0
  const countPart = Math.min(1, readCount / 5)
  const timePart = Math.min(1, Math.max(0, readDurationSec) / 60 / 30)
  return 0.5 * countPart + 0.5 * timePart
}

/**
 * 综合掌握度（0-100）。
 * - 有答题记录：正确率×wa + sm2×ws + effort×100×we + reading×100×wr
 * - 无答题记录：退化为纯 SM-2 派生分（保持与旧行为一致）
 */
export function compositeMastery(input: {
  sm2Score: number
  accuracy: number | null
  studyMinutes?: number
  askCount?: number
  /** R5：阅读次数（打开详情页计入） */
  readCount?: number
  /** R5：累计停留秒数 */
  readDurationSec?: number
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
    const reading = readingFactor(input.readCount ?? 0, input.readDurationSec ?? 0)
    score =
      input.accuracy * 100 * w.accuracy +
      input.sm2Score * w.sm2 +
      effort * 100 * w.effort +
      reading * 100 * w.reading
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
 *
 * 孩子权重 = 显式 weight × 难度权重（难孩子更能代表整体水平，见 difficultyWeight）。
 */
export function aggregateMastery(
  self: number | null,
  children: Array<{ score: number; weight: number; difficulty: number }>,
): number {
  if (children.length === 0) return self ?? 0

  let totalWeight = 0
  let weightedSum = 0
  for (const c of children) {
    const w = Math.max(0.0001, c.weight) * difficultyWeight(c.difficulty)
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
