// 难度系数（R22）：**得分期望比例**，取值 [0,1]。
//
// 语义（这是本模块存在的全部理由，别再退回「1-5 等级」的直觉）：
//   - 数值 = 预期能拿到的分数比例。0.9 = 送分题（九成人做对），0.3 = 难题。
//   - 所以 **越大越简单**，与「难度等级」的直觉相反。
//   - 0 = 完全不会，1 = 必然会。
//
// 为什么不用 1-5：
//   - 比例是**可算的**：某题历史正确率 30%，它就是 0.3，不需要人为拍一个等级。
//   - 等级是**序数**，不能做算术；而掌握度加权、SM-2 映射都需要真实权重。
//
// 迁移：老的 1-5 等级按 `1 - (d-1)*0.2` 线性映射到 [0.2,1]（见 db/connection.ts），
// 保证「难的老题仍然更难」的序关系不变。

/** 未指定时的默认难度（中等偏易）。 */
export const DEFAULT_DIFFICULTY = 0.6

/** 难度系数的合法区间。 */
export const DIFFICULTY_MIN = 0
export const DIFFICULTY_MAX = 1

/**
 * 归一化难度到 [0,1]：非数字 / NaN / 越界一律收敛，绝不抛错。
 *
 * 为什么是「收敛」而不是「拒绝」：难度是元信息，不是业务不变量。
 * 一个脏值（老数据里的 3、前端传的 "0.7"）不该让整次更新失败——
 * 那是把数据清洗问题升级成可用性问题。
 */
export function clampDifficulty(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return DEFAULT_DIFFICULTY
  if (n < DIFFICULTY_MIN) return DIFFICULTY_MIN
  if (n > DIFFICULTY_MAX) return DIFFICULTY_MAX
  // 消掉浮点噪声：0.30000000000000004 之类的值显示与比较都很难看
  return Math.round(n * 100) / 100
}

/**
 * 难度 → 权重（1-5）。
 *
 * **难者权重高**：答对一道 0.2 的难题，比答对一道 0.9 的送分题更能说明水平；
 * 所以权重取 `1 + 4×(1 - 难度)`，难度 1 → 1、难度 0 → 5。
 * 这个 1-5 区间刻意与迁移前的「难度等级当权重」对齐，迁移前后掌握度不会跳变。
 */
export function difficultyWeight(difficulty: unknown): number {
  return 1 + 4 * (1 - clampDifficulty(difficulty))
}
