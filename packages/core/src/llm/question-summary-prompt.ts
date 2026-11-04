// 题目概述生成 Prompt（R19）：为一道题写「一句话考点概述」，供列表折叠行显示。
//
// 存在的理由：折叠行此前是对题干做字符截断，结果是「设曲面 Sigma 是平面 y+z=5
// 被柱面 x^2+y^2=25 所截得的部」这种半截话——既没说清考什么，又断得难看。
// 概述应该是**考点级别的抽象**（"利用对称性化简二重积分"），而不是题干的残片。

import type { Question } from '@atomkgraph/shared'

export const QUESTION_SUMMARY_SYSTEM_PROMPT = `你在为「题目列表」写折叠状态下显示的一句话概述。

【要求】
- 用简体中文，**一句话**，不超过 40 个字
- 要点明这道题**考什么**（考点 / 方法 / 判断依据），而不是把题干砍一半
- 不要复述题干原文，不要出现「本题考查」「这道题是」之类的前缀
- **不要使用任何 LaTeX 或公式符号**（$、\\frac、^ 等），也不要 Markdown 标记——
  折叠行是纯文本，符号只会变成噪声。需要提到公式时用文字描述，如「面积元素系数」
- 只输出这一句话本身，不要引号、不要标点以外的任何解释
- 若题干信息不足以判断，就概括它要求什么（如「求二重积分的值」）`

/** 概述里允许出现的最大字符数（超出即硬截断，防止模型不守规矩）。 */
export const MAX_SUMMARY_CHARS = 60

export interface QuestionSummaryContext {
  content: string
  options?: string[]
  answer?: string
  /** 所有解析块（一题多解时会有多条）。 */
  analyses?: string[]
  pitfall?: string
  type?: string
}

/** 由实体构造概述上下文（自动拼装一题多解的多条解析）。 */
export function summaryContextOf(q: Question): QuestionSummaryContext {
  const analyses =
    q.analyses.length > 0
      ? q.analyses.map((a) => (a.title ? `【${a.title}】${a.content}` : a.content))
      : q.analysis
        ? [q.analysis]
        : []
  return {
    content: q.content,
    options: q.options,
    answer: q.answer,
    analyses,
    pitfall: q.pitfall,
    type: q.type,
  }
}

export function buildQuestionSummaryPrompt(ctx: QuestionSummaryContext): string {
  const parts: string[] = [`【题干】\n${ctx.content}`]
  if (ctx.options && ctx.options.length > 0) {
    parts.push(`【选项】\n${ctx.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join('\n')}`)
  }
  if (ctx.answer) parts.push(`【答案】\n${ctx.answer}`)
  if (ctx.analyses && ctx.analyses.length > 0) {
    parts.push(`【解析】\n${ctx.analyses.join('\n\n')}`)
  }
  if (ctx.pitfall) parts.push(`【易错点】\n${ctx.pitfall}`)
  parts.push('\n请给出这道题的一句话概述。')
  return parts.join('\n\n')
}

/**
 * 清洗模型返回的概述：
 * - 去掉包裹的引号 / 书名号
 * - 去掉「概述：」「答案：」这类前缀
 * - 压平换行（折叠行是单行）
 * - 超长则按 MAX_SUMMARY_CHARS 截断
 */
export function cleanSummary(raw: string): string {
  let s = (raw ?? '').trim()
  // 只取第一行（模型偶尔会多写一行解释）
  s = s.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? ''
  s = s.replace(/^[「『"'（(【\[]*/, '').replace(/[」』"'）)】\]]*$/, '')
  s = s.replace(/^(概述|摘要|总结|考点)\s*[:：]\s*/, '')
  s = s.trim()
  if (s.length > MAX_SUMMARY_CHARS) s = s.slice(0, MAX_SUMMARY_CHARS) + '…'
  return s
}
