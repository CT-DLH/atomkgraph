// 习题批改（计划书模块4）：客观题自动判分。
// 纯函数、零依赖，便于独立测试。
//
// 题型：judge(判断) / single(单选) / multiple(多选) / short(简答，需人工/AI 判分)
// 答案规范化策略：
//   - 去首尾空白、统一小写
//   - 判断题归一：正确/对/true/t/是/√/1 → 'true'；错误/错/false/f/否/×/0 → 'false'
//   - 多选题：按分隔符拆分后排序去重，集合相等即正确

import type { QuestionType, SubQuestion } from '@atomkgraph/shared'
import {
  isGradableSub,
  resolveSubScores,
  subDisplayLabel,
  subQuestionType,
  SUB_PASS_RATIO,
} from '@atomkgraph/shared'
import { clampDifficulty, DEFAULT_DIFFICULTY } from './difficulty.js'

export interface GradeResult {
  /** 是否可自动判分（short 题型为 false） */
  autoGradable: boolean
  /** 是否正确（不可自动判分时为 null） */
  correct: boolean | null
  /** 规范化后的标准答案（供展示） */
  expected: string
  /** 规范化后的用户答案 */
  got: string
}

const TRUE_TOKENS = new Set(['正确', '对', 'true', 't', '是', '√', '1', 'yes', 'y'])
const FALSE_TOKENS = new Set(['错误', '错', 'false', 'f', '否', '×', 'x', '0', 'no', 'n'])

/** 规范化判断题答案。无法识别时返回原串小写。 */
export function normalizeJudge(raw: string): string {
  const s = String(raw ?? '').trim().toLowerCase()
  if (TRUE_TOKENS.has(s)) return 'true'
  if (FALSE_TOKENS.has(s)) return 'false'
  return s
}

/** 拆分多选题答案为集合（按 , ，; ；| 等分隔，排序去重）。 */
export function normalizeMultiple(raw: string): string {
  return Array.from(
    new Set(
      String(raw ?? '')
        .split(/[,，;；|\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  )
    .sort()
    .join(',')
}

/** 规范化单选/简答答案为去空白小写。 */
export function normalizeText(raw: string): string {
  return String(raw ?? '').trim().toLowerCase()
}

/** 规范化某题型的答案。 */
export function normalizeAnswer(type: QuestionType, raw: string): string {
  switch (type) {
    case 'judge':
      return normalizeJudge(raw)
    case 'multiple':
      return normalizeMultiple(raw)
    default:
      return normalizeText(raw)
  }
}

/**
 * 批改一题。
 * - judge / single / multiple：自动判分
 * - short：不可自动判分（autoGradable=false），交由人工/AI
 */
export function gradeAnswer(type: QuestionType, expected: string, got: string): GradeResult {
  const ne = normalizeAnswer(type, expected)
  const ng = normalizeAnswer(type, got)
  if (type === 'short') {
    return { autoGradable: false, correct: null, expected: ne, got: ng }
  }
  return { autoGradable: true, correct: ne === ng, expected: ne, got: ng }
}

/**
 * 由批改结果映射为 SM-2 grade（0-5）。
 * 对错二值 → 4（正确）/ 1（错误），供 ReviewService.recordAnswer 使用。
 * correct 为 null（不可判分）时返回 null，表示不触发 SM-2 更新。
 *
 * R22：难度系数改为 0-1 的**得分期望比例**，所以「难题」= 数值低。
 * 难题答对给 5 分（0.4 及以下，约等于迁移前的老 4-5 级），简单题答对给 4。
 */
export function toSm2Grade(correct: boolean | null, difficulty = DEFAULT_DIFFICULTY): number | null {
  if (correct === null) return null
  if (correct) {
    return clampDifficulty(difficulty) <= 0.4 ? 5 : 4
  }
  return 1
}

// ---- 一题多问的按分判分（R41） ----

/** 单个小问的批改明细（前端逐问回显「对/错 + 得分」用）。 */
export interface SubGradeDetail {
  /** 显示标号（写了用写的，没写按位置补 `(1)`） */
  label: string
  /** 是否可自动判分；false = 主观小问，**不计分也不判分** */
  gradable: boolean
  /** 本问分值 */
  score: number
  /** 本问实得（不可判分或答错均为 0） */
  earned: number
  /** 是否正确；不可判分时为 null */
  correct: boolean | null
  /** 用户本问作答（规范化后） */
  got: string
  /** 本问标准答案（规范化后） */
  expected: string
}

/** 一题多问的整卷批改结果（在 GradeResult 之上补逐问明细与得分）。 */
export interface SubGradeResult extends GradeResult {
  subs: SubGradeDetail[]
  /** 可判分部分实得总分 */
  earned: number
  /** 可判分部分满分 */
  total: number
  /** 得分率 = earned / total（total 为 0 时 0） */
  ratio: number
}

/**
 * 解析结构化作答：期望 `{ "(1)": "-1", "(2)": "2x-2" }`（前端与 API 的共同约定）。
 *
 * 容错三层：
 * - 对象 → 按标号取值（主路径）；
 * - 数组 → 按下标对应各小问（AI 偶尔这么写）；
 * - 都不是（含空串）→ 返回 null，**退回「不可判分」而不是「全判错」**。
 *
 * 最后一条是刻意的：把「格式没对上」直接判成错，会静默污染掌握度——
 * 用户看到的是「我明明全填了却判 0 分」，而真正的原因在作答格式上，
 * 这种错配靠日志查不出来（两条路径都「正常返回」）。
 */
function parseSubAnswers(got: string): Record<string, string> | null {
  const s = String(got ?? '').trim()
  if (!s) return null
  let v: unknown
  try {
    v = JSON.parse(s)
  } catch {
    return null
  }
  const toStr = (val: unknown): string =>
    val == null ? '' : typeof val === 'string' ? val : String(val)
  if (Array.isArray(v)) {
    const out: Record<string, string> = {}
    v.forEach((val, i) => {
      out[String(i)] = toStr(val)
    })
    return out
  }
  if (v && typeof v === 'object') {
    const out: Record<string, string> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = toStr(val)
    return out
  }
  return null
}

/**
 * 批改「一题多问」（R41）：逐小问判分 → 按分值折算 → 算得分率。
 *
 * 口径：
 * - **只判客观小题**：主观小问（`type=short` 或无 `answer`）既不计分也不参与判分；
 * - **比例阈值判定**：`得分率 ≥ SUB_PASS_RATIO`（0.6）算整题「对」，反之为「错」；
 * - **默认分值**：小问 `score` 优先；没写则母题 `full_score` 按小问数均分；都没有则每题 1 分。
 *
 * 若一道题**没有任何可判分小问**（全是主观题），返回 `autoGradable:false`，
 * 与简答题同待遇：只记录作答、不进 SM-2（否则「没法判」会被当成「判错」）。
 */
export function gradeSubQuestions(
  subs: SubQuestion[],
  got: string,
  fullScore?: number,
): SubGradeResult {
  const answers = parseSubAnswers(got)
  const scores = resolveSubScores(subs, fullScore)

  const details: SubGradeDetail[] = subs.map((sq, i) => {
    const label = subDisplayLabel(sq, i)
    const score = scores[i] ?? 0
    if (!isGradableSub(sq)) {
      return { label, gradable: false, score, earned: 0, correct: null, got: '', expected: '' }
    }
    // 按标号取值；取不到时退到「第 i 项」（兼容数组式作答）
    const mine = answers?.[label] ?? answers?.[String(i)] ?? ''
    const r = gradeAnswer(subQuestionType(sq), sq.answer ?? '', mine)
    return {
      label,
      gradable: true,
      score,
      earned: r.correct ? score : 0,
      correct: r.correct,
      got: r.got,
      expected: r.expected,
    }
  })

  const judgeable = details.filter((d) => d.gradable)
  const earned = judgeable.reduce((a, d) => a + d.earned, 0)
  const total = judgeable.reduce((a, d) => a + d.score, 0)

  // 无可判分小问，或作答根本不是结构化格式 → 不判分（与简答题同待遇）
  if (judgeable.length === 0 || answers === null) {
    return {
      autoGradable: false,
      correct: null,
      expected: '',
      got: '',
      subs: details,
      earned: 0,
      total,
      ratio: 0,
    }
  }

  const ratio = total > 0 ? earned / total : 0
  return {
    autoGradable: true,
    correct: ratio >= SUB_PASS_RATIO,
    expected: judgeable.map((d) => `${d.label} ${d.expected}`).join('；'),
    got: judgeable.map((d) => `${d.label} ${d.got}`).join('；'),
    subs: details,
    earned,
    total,
    ratio,
  }
}
