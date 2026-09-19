// 状态可视化编码（计划书模块2）：节点颜色/样式标识学习状态。

import type { Mastery } from '@atomkgraph/shared'

/** 掌握度 → 状态（与 ReviewService 默认阈值一致）。 */
export function masteryStatus(score: number, weak = 40, mastered = 80): Mastery['status'] {
  if (score <= 0) return 'new'
  if (score < weak) return 'weak'
  if (score >= mastered) return 'mastered'
  return 'learning'
}

const STATUS_COLORS: Record<Mastery['status'], string> = {
  new: '#9ca3af', // 灰：未学习
  learning: '#3b82f6', // 蓝：学习中
  mastered: '#22c55e', // 绿：已掌握
  weak: '#ef4444', // 红：薄弱
}

/** 节点填充色。 */
export function colorForMastery(score: number): string {
  return STATUS_COLORS[masteryStatus(score)] ?? '#9ca3af'
}

/** 关系类型 → 边的样式（前置=实线箭头，相关=虚线，易混=点线）。 */
export function edgeStyleFor(type: string): { dash: number[]; color: string } {
  switch (type) {
    case 'prerequisite':
      return { dash: [], color: '#6b7280' }
    case 'related':
      return { dash: [6, 4], color: '#93c5fd' }
    case 'confusable':
      return { dash: [2, 3], color: '#f59e0b' }
    default:
      return { dash: [], color: '#9ca3af' }
  }
}
