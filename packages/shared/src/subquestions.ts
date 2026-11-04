// 一题多问的分值（R41）：纯函数，core（判分）与 web（渲染/作答）共用同一套口径。
//
// 为什么放 shared：前端要用它决定「这一小问渲染成可点选按钮还是文本框」、
// 要显示每题多少分、要算提交后的得分明细；后端要用它按分折算。两边口径必须一致，
// 否则会出现「页面显示可判分、提交后却永远判错」这类静默错位——这类错位不会报错，
// 只会让用户觉得「明明答对了却判错」。

import type { QuestionType, SubQuestion } from './types.js'

/**
 * 一题多问里每个小问的默认分值。
 *
 * 母题写了 `full_score` 就按小问数量均分；没写（0）则每题 1 分——等价于各小问等权。
 * 选 1 而不是 0：0 分的小问会让「全对」的得分率变成 0/0，判分无处落脚。
 */
export const DEFAULT_SUB_SCORE = 1

/**
 * 得分率阈值：可判分部分得票比例 ≥ 此值算整题「对」。
 *
 * 0.6 而非 1.0：一题多问的小问常混着客观题与主观题，主观题不计分，
 * 要求满分等于要求「客观小问一个都不能错」，容错为 0；而 0.6 与常见的
 * 「及格线」直觉一致，也留出「错一个不致命」的空间。
 */
export const SUB_PASS_RATIO = 0.6

/**
 * 归一小问分值：只接受正数（含正数字符串）。
 *
 * 不接受 0 / 负数 / NaN / Infinity——这些都不是「分值」，静默丢弃比原样透传安全：
 * 一个 0 分小问会让「满分」虚低，进而在折算时把手写的分值口径整个带偏。
 */
export function normalizeSubScore(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

/**
 * 归一母题满分（R41）。
 *
 * 与 `normalizeSubScore` 的差别在 **0 是不是合法值**：
 * - 小问分值写 0 无意义（一个不计分的问等于没写）→ 丢弃；
 * - 母题满分写 0 **有意义**（= 未声明，各小问按 1 分等权）→ 保留。
 *
 * 负数 / NaN / Infinity 一律归 0（未声明），因为「-5 分的卷子」不是表达意图，
 * 是手滑；归 0 至少让后续折算有个安全落点。
 */
export function normalizeFullScore(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return n
  }
  return 0
}

/**
 * 小问的**显示标号**：写了就用写的，没写按位置补 `(1)` `(2)`…
 *
 * 抽成公共函数是因为它同时被三处用到——渲染（`QuestionPanel`）、判分（按标号对齐作答）、
 * 归一（冲突检测）。三处各写一份必然漂：界面显示 `(1)` 而判分按空串找作答，
 * 结果就是「明明填了却说没答」，且不报任何错。
 */
export function subDisplayLabel(sub: SubQuestion, index: number): string {
  return (sub.label ?? '').trim() || `(${index + 1})`
}

/**
 * 推断某个小问的题型。
 *
 * `type` 显式写了就用它（写入路径已走 `normalizeQuestionType` 归一）；
 * 没写则**按有没有选项**推断：有选项 = 单选，没选项 = 短答。
 * 这与 `SubQuestion.type` 注释里声明的口径一致（「前端只看有没有 options」）。
 */
export function subQuestionType(sub: SubQuestion): QuestionType {
  if (sub.type) return sub.type
  return (sub.options?.length ?? 0) > 0 ? 'single' : 'short'
}

/**
 * 这一小问能否**自动判分**。
 *
 * 两个条件缺一不可：
 * ① 题型不是 `short`（主观题没有唯一答案）；
 * ② 有 `answer`（没有参考答案，判分无从比对）。
 *
 * 注意这里**不看 options 是否为空**：判断题没有选项但可以判分。
 */
export function isGradableSub(sub: SubQuestion): boolean {
  if (subQuestionType(sub) === 'short') return false
  return (sub.answer ?? '').trim().length > 0
}

/**
 * 解出每个小问的最终分值（与 `subs` 一一对应）。
 *
 * 口径（按优先级）：
 * 1. 小问显式写了 `score` → 用它；
 * 2. 没写 → 母题 `fullScore > 0` 时按**小问总数**均分；
 * 3. 母题也没写 → 每题 `DEFAULT_SUB_SCORE`（1 分）。
 *
 * 为什么均分按「小问总数」而不是「未写分值的个数」：后者在「母题 100 分、
 * 小问 A 写 80 分」时会算出 B = 20 分，看似守恒，实则把用户手写的值反过来
 * 决定了未写项——手滑写错一处（如 800）会把另一项压成负数。按总数均分一定为正、
 * 且对「全都没写」的常见情形是恒等变换。
 */
export function resolveSubScores(subs: SubQuestion[], fullScore?: number): number[] {
  const n = subs.length
  if (n === 0) return []
  const per =
    typeof fullScore === 'number' && Number.isFinite(fullScore) && fullScore > 0
      ? fullScore / n
      : DEFAULT_SUB_SCORE
  return subs.map((sq) => normalizeSubScore(sq.score) ?? per)
}

/** 可判分小问的总分（主观小问不计入）。 */
export function gradableTotalScore(subs: SubQuestion[], fullScore?: number): number {
  const scores = resolveSubScores(subs, fullScore)
  return subs.reduce((acc, sq, i) => (isGradableSub(sq) ? acc + scores[i]! : acc), 0)
}

/** 全部小问的总分（含主观小问，用于展示「本题满分」）。 */
export function totalSubScore(subs: SubQuestion[], fullScore?: number): number {
  return resolveSubScores(subs, fullScore).reduce((a, b) => a + b, 0)
}
