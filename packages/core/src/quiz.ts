// 习题批改（计划书模块4）：客观题自动判分。
// 纯函数、零依赖，便于独立测试。
//
// 题型：judge(判断) / single(单选) / multiple(多选) / short(简答，需人工/AI 判分)
// 答案规范化策略：
//   - 去首尾空白、统一小写
//   - 判断题归一：正确/对/true/t/是/√/1 → 'true'；错误/错/false/f/否/×/0 → 'false'
//   - 多选题：按分隔符拆分后排序去重，集合相等即正确

import type { QuestionType } from '@atomkgraph/shared'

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
 */
export function toSm2Grade(correct: boolean | null, difficulty = 3): number | null {
  if (correct === null) return null
  if (correct) {
    // 难题答对给更高分（4-5），简单题答对给 4
    return difficulty >= 4 ? 5 : 4
  }
  return 1
}
