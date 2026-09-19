// 掌握度聚合与工具（计划书 5.0 层级规则）

import { createHash } from 'node:crypto'

/** 内容指纹（计划书 5.1 content_hash） */
export function contentHash(text: string): string {
  const normalized = text.trim().replace(/\s+/g, ' ')
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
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
