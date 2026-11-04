// 难度系数（R22）的展示辅助。
//
// 语义：**得分期望比例**，取值 [0,1]，**越大越简单**（0.9 = 送分题，0.3 = 难题）。
// 数值本身是反直觉的（数字大反而简单），所以 UI 上凡是露出数字的地方都配一个
// 中文档位标签，避免用户按「1-5 等级」的旧直觉误读。
//
// 注意：这里只是**展示**分档，不参与任何计算；真正的归一化与加权在
// `@atomkgraph/core` 的 difficulty.ts（web 不依赖 core，故此处单列一份）。

/** 难度系数 → 中文档位标签（展示用）。 */
export function difficultyLabel(rate: number): string {
  if (!Number.isFinite(rate)) return '未知'
  if (rate >= 0.85) return '送分'
  if (rate >= 0.7) return '简单'
  if (rate >= 0.5) return '中等'
  if (rate >= 0.3) return '较难'
  return '困难'
}

/** 悬停提示：把「越大越简单」这层反直觉说清楚。 */
export const DIFFICULTY_HINT = '难度系数 0-1：得分期望比例，越大越简单（0.9=送分题，0.3=难题，0=完全不会，1=必会）'

/** 统一的两段式展示：「0.3（较难）」。 */
export function difficultyText(rate: number): string {
  return `${rate}（${difficultyLabel(rate)}）`
}
