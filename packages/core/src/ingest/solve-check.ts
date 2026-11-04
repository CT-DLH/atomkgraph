// 让模型独立解一遍题，再和官方答案对照（R44）。
//
// 为什么要这一步：题目从扫描件转录而来，官方答案也是。转录错一个字（`10^8`→`10°`、
// 选项 `干扰`→`千扰`）就可能让一道题「按官方答案看是对的、按题面算却是错的」。
// 让模型只看题面重新解一遍，两边不一致的题**自动浮出来**——这比人工逐题核对 58 道题靠谱。
//
// 三条设计约束，都是踩过的坑：
//   1. **不把官方答案给模型**。给了它就会附和（尤其是选择题，四个选项总能自圆其说），
//      「一致」变成自我实现的预言，这一步就完全失去意义。
//   2. **不一致 ≠ 题目错**。可能是教材错、可能是模型错、也可能是我们转录错了。
//      所以只标记、不改答案，交人复核——`answer` 字段永远是官方答案。
//   3. **简答题不自动判**。文字答案没法做字符串比较，硬判只会制造噪声；
//      这类返回 `agree: null`，只留模型的解题过程给人看。

import type { ChatFn } from './extract.js'
import { chatDetailed, loadConfig, type LLMConfig } from '../llm/client.js'

export interface SolveInput {
  /** 题号，用于把结果对回原题（`01`） */
  no: string
  /** `single` / `multiple` / `judge` / `short` */
  type: string
  content: string
  options: string[]
  /** 官方答案。**不进提示词**，只用于本地比对 */
  official_answer: string
}

export interface SolveVerdict {
  no: string
  /** 模型给出的答案（选择题是字母，简答题是文字） */
  model_answer: string
  /** 模型的解题思路（一两句） */
  reasoning: string
  /**
   * 与官方答案是否一致。
   * `null` = 无法自动判定（简答题、答案缺失、模型说题目有问题）。
   */
  agree: boolean | null
  /** 模型认为题面本身有问题（选项缺失、题干截断、乱码）——这类要人工看 */
  unsure: boolean
  official_answer: string
}

export interface SolveCheckStats {
  llm_calls: number
  /** 模型调用失败 / 输出解析不了的批次（这些题没有结论） */
  failed: number
  agree: number
  disagree: number
  /** 简答题等无法自动判定的 */
  undecided: number
  /** 模型说题面有问题的 */
  unsure: number
}

const SYSTEM_PROMPT = `你是考研「计算机网络」的命题老师，正在**独立**做一批题。

铁律：
1. **只根据题面作答**。你没有参考答案，也不要去猜「标准答案可能是哪个」——按你自己的判断解。
2. 选择题答字母（单选一个字母，多选按字母顺序连写，如 \`AC\`）；判断题答 \`正确\` 或 \`错误\`；简答题答结论与关键算式。
3. 如果题面本身有问题（选项缺失、题干被截断、明显的 OCR 乱码、缺图导致无法计算），
   把 \`unsure\` 设为 true，并在 \`reasoning\` 里说清**缺什么**，不要硬答。
4. \`reasoning\` 一两句即可，写清关键依据（用了哪个公式、排除了哪个选项）。

只输出 JSON，不要解释：
{"answers":[{"no":"01","answer":"B","reasoning":"一句话","unsure":false}]}`

function buildUserMessage(batch: SolveInput[]): string {
  const items = batch.map((q) => ({
    no: q.no,
    type: q.type,
    content: q.content,
    options: q.options,
  }))
  return `【题目】\n${JSON.stringify(items, null, 1)}`
}

function parseJson(raw: string): Record<string, unknown> | null {
  const t = (raw ?? '').trim()
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = fenced?.[1]?.trim() ?? t
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

/** 答案里的字母集合：`B`、`b`、`选 B`、`A、C`、`AC` 都归一成 `AC` */
function lettersOf(s: string): string {
  const set = new Set((s.toUpperCase().match(/[A-H]/g) ?? []).map((c) => c))
  return [...set].sort().join('')
}

/** 判断题的两种写法：`正确/错误` 与 `A/B`（很多教材用 A 表示正确） */
function judgeOf(s: string): string {
  const t = s.trim()
  if (/^(正确|对|是|√|T|true|A)$/i.test(t)) return 'T'
  if (/^(错误|错|否|×|F|false|B)$/i.test(t)) return 'F'
  return lettersOf(t)
}

/**
 * 判分。返回 `null` 表示**不该自动判**（简答题 / 官方答案为空 / 模型没答）。
 *
 * 注意 `single` 与 `multiple` 都走字母集合比较：多选答 `AC`、官方写 `A、C` 要算一致。
 */
export function judgeAnswer(type: string, modelAnswer: string, official: string): boolean | null {
  const model = (modelAnswer ?? '').trim()
  const off = (official ?? '').trim()
  if (!model || !off) return null
  if (type === 'short') return null
  if (type === 'judge') return judgeOf(model) === judgeOf(off)
  return lettersOf(model) === lettersOf(off)
}

/**
 * 批量解题并对照。**不修改任何题目**——只产出结论，由调用方决定怎么标记。
 *
 * 失败语义：单批失败只计数（`failed`），不让整轮崩掉——58 道题里挂一批不代表全错。
 */
export async function checkAnswers(
  items: SolveInput[],
  opts: {
    chat?: ChatFn
    cfg?: LLMConfig
    /** 一次送几道，默认 8。太多会让模型串号，太少则调用次数翻倍 */
    batchSize?: number
    onProgress?: (msg: string) => void
  } = {},
): Promise<{ verdicts: SolveVerdict[]; stats: SolveCheckStats }> {
  const chatFn = opts.chat ?? chatDetailed
  const conf = opts.cfg ?? loadConfig('CHAT')
  const size = Math.max(1, opts.batchSize ?? 8)
  const stats: SolveCheckStats = { llm_calls: 0, failed: 0, agree: 0, disagree: 0, undecided: 0, unsure: 0 }
  const verdicts: SolveVerdict[] = []

  for (let i = 0; i < items.length; i += size) {
    const batch = items.slice(i, i + size)
    try {
      const r = await chatFn(
        conf,
        [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserMessage(batch) },
        ],
        { json: true, maxTokens: 2048, temperature: 0 },
      )
      stats.llm_calls++
      const parsed = parseJson(r.content)
      const list = parsed && Array.isArray(parsed.answers) ? parsed.answers : null
      if (!list) {
        stats.failed++
        opts.onProgress?.(`第 ${i + 1}-${i + batch.length} 题：模型输出无法解析`)
        continue
      }
      const byNo = new Map<string, Record<string, unknown>>()
      for (const raw of list) {
        if (raw && typeof raw === 'object') {
          const o = raw as Record<string, unknown>
          const no = String(o.no ?? '').trim()
          if (no) byNo.set(no, o)
        }
      }
      for (const q of batch) {
        const v = byNo.get(q.no)
        if (!v) continue
        const unsure = v.unsure === true
        const modelAnswer = String(v.answer ?? '').trim()
        const agree = unsure ? null : judgeAnswer(q.type, modelAnswer, q.official_answer)
        const verdict: SolveVerdict = {
          no: q.no,
          model_answer: modelAnswer,
          reasoning: String(v.reasoning ?? '').trim(),
          agree,
          unsure,
          official_answer: q.official_answer,
        }
        verdicts.push(verdict)
        if (unsure) stats.unsure++
        if (agree === true) stats.agree++
        else if (agree === false) stats.disagree++
        else stats.undecided++
      }
      opts.onProgress?.(
        `第 ${i + 1}-${i + batch.length} 题：一致 ${verdicts.filter((x) => x.agree === true).length} / ` +
          `不一致 ${verdicts.filter((x) => x.agree === false).length}`,
      )
    } catch (e) {
      stats.failed++
      opts.onProgress?.(`第 ${i + 1}-${i + batch.length} 题调用失败：${(e as Error).message}`)
    }
  }

  return { verdicts, stats }
}
