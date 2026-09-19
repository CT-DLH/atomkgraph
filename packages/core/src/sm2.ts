// SM-2 间隔重复算法（计划书 5.1 掌握度事实源）
// 依据 SuperMemo SM-2：grade 0-5，EF 初始 2.5，最低 1.3

import type { Mastery } from '@atomkgraph/shared'

export interface SM2State {
  ease_factor: number
  interval_days: number
  repetitions: number
  last_review_at: string | null
}

export const INITIAL_SM2: SM2State = {
  ease_factor: 2.5,
  interval_days: 0,
  repetitions: 0,
  last_review_at: null,
}

/** 一次复习后返回新的 SM-2 状态 */
export function sm2Update(
  state: SM2State,
  grade: number,
  now: Date = new Date(),
): SM2State {
  const g = Math.max(0, Math.min(5, Math.round(grade)))
  let { ease_factor: ef, interval_days: interval, repetitions: reps } = state

  if (g < 3) {
    // 答错：重置重复次数，间隔归 1 天
    reps = 0
    interval = 1
  } else {
    reps += 1
    if (reps === 1) interval = 1
    else if (reps === 2) interval = 6
    else interval = Math.round(interval * ef)
  }

  // 更新难度因子
  ef = ef + (0.1 - (5 - g) * (0.08 + (5 - g) * 0.02))
  if (ef < 1.3) ef = 1.3

  return {
    ease_factor: Number(ef.toFixed(3)),
    interval_days: interval,
    repetitions: reps,
    last_review_at: now.toISOString(),
  }
}

/** 由 SM-2 状态派生掌握度（0-100），不存储（计划书 5.1） */
export function deriveMastery(
  state: SM2State,
  weakThreshold = 40,
  masteredThreshold = 80,
  now: Date = new Date(),
): Mastery {
  if (state.repetitions === 0 && !state.last_review_at) {
    return { score: 0, status: 'new' }
  }

  // 基础分：由重复次数与 EF 决定
  const repScore = Math.min(1, state.repetitions / 5) * 60
  const efScore = Math.min(1, (state.ease_factor - 1.3) / (2.5 - 1.3)) * 40
  let score = repScore + efScore

  // 按遗忘曲线衰减：距上次复习超过 interval_days 后开始衰减
  if (state.last_review_at) {
    const elapsedDays =
      (now.getTime() - new Date(state.last_review_at).getTime()) / 86400000
    const overdue = elapsedDays - state.interval_days
    if (overdue > 0) {
      const decay = Math.min(1, overdue / Math.max(1, state.interval_days))
      score *= 1 - 0.5 * decay
    }
  }

  score = Math.max(0, Math.min(100, Math.round(score)))
  let status: Mastery['status'] = 'learning'
  if (score < weakThreshold) status = 'weak'
  else if (score >= masteredThreshold) status = 'mastered'
  return { score, status }
}

/** 是否到期需要复习 */
export function isDue(state: SM2State, now: Date = new Date()): boolean {
  if (!state.last_review_at) return true
  const elapsedDays =
    (now.getTime() - new Date(state.last_review_at).getTime()) / 86400000
  return elapsedDays >= state.interval_days
}
