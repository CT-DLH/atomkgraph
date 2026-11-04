// 答案回填：给「已抽好的题目清单」+「答案解析原文」，把答案按题号落到题目上
//
// 为什么必须单独一次调用（而不是和抽题合在一起）：
//   竞赛卷的答案册动辄 7000+ 字，且每道解答本身就是完整论证。实测把「试题 2004 字 +
//   答案册 7368 字」一次性送进抽题，要求同时产出 11 道题的题干和解答 → 180s 超时，
//   整组白跑（重试一次还是超时）。拆开之后两次调用的输入输出都小一半以上。
//   这和「结构整形必须单独一次调用」是同一条教训：**一件事一次调用**。
//
// 与 `exercise-sheet.ts::bindAnswers` 的分工：
//   那个是确定性配对（`01.` 题号 + 同号答案），适合排版规整的习题册；
//   这里是模型配对，适合「一、二、」大题号 + 答案册页码打乱 + 公式 LaTeX 化的竞赛卷。
//   能用确定性的地方不用模型；用模型的地方，边界必须由代码守（见 normalizeBind）。

import { chat, loadConfig, LLMError } from '../llm/client.js'
import { repairJsonText, salvageJsonObjects } from '../llm/json-repair.js'
import { withTransientRetry } from '../llm/retry.js'

export interface BindQuestion {
  index: number
  /** 题干（给模型看前 120 字就够，太长会把上下文挤爆） */
  content: string
  type: string
}

export interface BindItem {
  index: number
  answer: string
  analysis: string
}

export interface BindResult {
  items: BindItem[]
  /** 答案册里对不上的题目下标 */
  unmatched: number[]
  /** 代码拦下的问题（一稿多投、编造编号…），要让人看见 */
  problems: string[]
  llm_calls: number
}

const EXCERPT = 120

/**
 * 一次调用回填几道题。
 *
 * 实测 11 题一次送出要 322s（含一次重试）——已贴超时边界；再大一点就是「整组白跑」。
 * 拆成 6 题一批后，单次输入不变（答案册要整份给），但**输出**只有原来的六成，
 * 于是「生成太慢超时」和「输出被 maxTokens 截断」两个风险同时下降。
 *
 * 为什么不按答案册切：答案册的段落边界和题号不是一一对应（「一、」「(2)」「解：」混用），
 * 切错了会把某段解答整个丢掉，而这种丢法在结果里看不出来——只是某几题「无对应解答」。
 */
export const DEFAULT_BIND_BATCH = 6

export const ANSWER_BIND_SYSTEM_PROMPT = `你是答案回填器。输入有两部分：一份**已经抽好的题目清单**（编号 + 题干开头），
和一份**答案解析原文**（来自另一份文件）。你的任务是把答案册里的解答按题号对到清单里的题目上。

规则（按优先级）：
1. **只能输出清单里出现过的编号**。不要新增题目，不要重排，不要合并两道题。
2. **一份答案只能给一道题**。答案册的某一段只能用一次，不能同时贴给两道题。
3. 题号对应关系要自己判断：答案册的「一、二、」「第 N 题」「(1)(2)」与清单里的题目
   按顺序和题干内容对齐。题干开头相同、条件相同的才是同一道题。
4. **对不上就留空**：答案册里找不到对应解答的题目，answer 填 ""，并在 issues 里写明
   「第 N 题无对应解答」。宁可空着，也不要把相邻题的解答挪过来。
5. answer 放原文解答（完整，不改写、不缩写、不补步骤）；同一段内容不要写两遍。
   - 解答题 / 证明题：整段解答进 answer，analysis 留空；
   - 选择题 / 填空题：答案行进 answer，其余讲解进 analysis。
6. 「本题满分 N 分」「评分标准」「得分点」不要写进 answer。

只输出 JSON，不要解释，不要代码围栏：
{"items":[{"index":1,"answer":"...","analysis":""}],"issues":["第 3 题无对应解答"]}`

function buildUserPrompt(questions: BindQuestion[], answerBook: string): string {
  const lines = questions.map((q) => {
    const excerpt = q.content.replace(/\s+/g, ' ').slice(0, EXCERPT)
    return `#${q.index + 1} [${q.type}] ${excerpt}`
  })
  return `题目清单（共 ${questions.length} 题）：\n${lines.join('\n')}\n\n答案册原文：\n---\n${answerBook}\n---`
}

function stripFence(s: string): string {
  const m = s.match(/```(?:json)?\s*([\s\S]*?)```/)
  return (m?.[1] ?? s).trim()
}

interface RawBind {
  items?: Array<{ index?: unknown; answer?: unknown; analysis?: unknown }>
  issues?: unknown
}

export interface BindOptions {
  maxTokens?: number
  /** 一次调用回填几题，默认 DEFAULT_BIND_BATCH */
  batchSize?: number
  /** 单次调用超时。默认 300s：6 道完整解答的生成时间明显长于抽题 */
  timeoutMs?: number
  onRetry?: (i: { attempt: number; kind: string; delayMs: number }) => void
  /**
   * 测试注入：替换真实 chat。
   * 分批、跨批去重、失败中止这三条只有注入假模型才测得了——真模型不会稳定复现
   * 「第 7 题被贴成第 2 题的解答」。
   */
  chat?: typeof chat
}

/**
 * 回填 + 校验。
 *
 * 校验全在代码里：编号越界、一稿多投、空答案——这些模型都可能做出来，
 * 而一旦落库就是「两道题答案一样」或「答案凭空多出一条」，事后很难查。
 *
 * 分批只影响「送几次」，不影响判定口径：批内校验在 normalizeBind，跨批的一稿多投在这里补一次。
 */
export async function bindAnswersToQuestions(
  questions: BindQuestion[],
  answerBook: string,
  opts: BindOptions = {},
): Promise<BindResult> {
  if (questions.length === 0) return { items: [], unmatched: [], problems: [], llm_calls: 0 }
  if (!answerBook.trim()) {
    return {
      items: [],
      unmatched: questions.map((q) => q.index),
      problems: ['答案册是空文本'],
      llm_calls: 0,
    }
  }

  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BIND_BATCH)
  const collected: BindItem[] = []
  const problems: string[] = []
  let llmCalls = 0

  for (let start = 0; start < questions.length; start += batchSize) {
    const batch = questions.slice(start, start + batchSize)
    const range = batch.length === 1 ? `第 ${start + 1} 题` : `第 ${start + 1}–${start + batch.length} 题`
    let r: BindResult
    try {
      r = await bindOneBatch(batch, answerBook, opts)
    } catch (e) {
      // 不回填就落库，结果是「一批题答案全空」——那比整组不写更糟：库里多了 11 道无答案题，
      // 而且下次想补答案只能先删。所以这里中止，一个字节都不写。
      // 中止后重跑**不需要 --force**（这组还没写过）。
      throw new Error(`${range} 回填失败，本次未写库：${(e as Error).message}`)
    }
    llmCalls += r.llm_calls
    for (const it of r.items) {
      const origin = batch[it.index]
      if (!origin) continue
      collected.push({ ...it, index: origin.index })
    }
    for (const p of r.problems) problems.push(`${range}：${p}`)
  }

  // 跨批一稿多投：同一段解答被两个批次分别贴给了不同的题。
  // 批内已由 normalizeBind 拦过一次，但「同题号范围不同」的错配只有合并后才看得见。
  const firstOwner = new Map<string, number>()
  const items: BindItem[] = []
  for (const it of collected) {
    if (it.answer.length > 40) {
      const owner = firstOwner.get(it.answer)
      if (owner !== undefined) {
        problems.push(`第 ${it.index + 1} 题与第 ${owner + 1} 题拿到同一段答案（跨批），已丢弃后者`)
        continue
      }
      firstOwner.set(it.answer, it.index)
    }
    items.push(it)
  }

  const got = new Set(items.map((i) => i.index))
  const unmatched = questions.map((q) => q.index).filter((i) => !got.has(i))
  return { items, unmatched, problems, llm_calls: llmCalls }
}

/** 一批就一次调用。批内编号从 1 重新开始，见函数内注释。 */
async function bindOneBatch(
  batch: BindQuestion[],
  answerBook: string,
  opts: BindOptions,
): Promise<BindResult> {
  // 批内重新编号：模型看到 `#1..#6` 才不会把「第 7 题」当成整卷第七题去找
  // （给它全局编号，它会去答案册里找不存在的题号，然后整批报「无对应解答」）。
  const local = batch.map((q, i) => ({ ...q, index: i }))
  const conf = loadConfig('SPLIT')
  const chatFn = opts.chat ?? chat
  const raw = await withTransientRetry(
    () =>
      chatFn(
        conf,
        [
          { role: 'system', content: ANSWER_BIND_SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(local, answerBook) },
        ],
        { json: true, maxTokens: opts.maxTokens ?? 8192, timeoutMs: opts.timeoutMs ?? 300_000 },
      ),
    opts.onRetry ? { onRetry: opts.onRetry } : {},
  )

  let parsed: RawBind
  try {
    const text = stripFence(raw)
    try {
      parsed = JSON.parse(repairJsonText(text)) as RawBind
    } catch {
      // 输出被截断时残片里仍可能有写完整的条目，能救就救（与抽题同策略）
      const salvaged = salvageJsonObjects<Record<string, unknown>>(repairJsonText(text)).filter(
        (o) => typeof o.index === 'number',
      )
      if (!salvaged.length) throw new Error('没有可救的完整条目')
      parsed = { items: salvaged as RawBind['items'] }
    }
  } catch (e) {
    throw new LLMError('LLM_BAD_JSON', `答案回填结果不是合法 JSON：${(e as Error).message}`, {
      raw: raw.slice(0, 3000),
    })
  }

  return normalizeBind(local, parsed)
}

/** 把模型的自由输出收敛成可落库的条目，所有不合规点记进 problems。 */
export function normalizeBind(questions: BindQuestion[], raw: RawBind): BindResult {
  const valid = new Set(questions.map((q) => q.index))
  const claimed = new Map<number, string>() // index → 已占用的答案（用于一稿多投检测）
  const items: BindItem[] = []
  const problems: string[] = []

  for (const it of Array.isArray(raw.items) ? raw.items : []) {
    const idx = typeof it.index === 'number' ? it.index - 1 : NaN // 模型按 1-based 输出
    if (!Number.isInteger(idx) || !valid.has(idx)) {
      problems.push(`编号 ${String(it.index)} 不在题目清单里`)
      continue
    }
    const answer = typeof it.answer === 'string' ? it.answer.trim() : ''
    const analysis = typeof it.analysis === 'string' ? it.analysis.trim() : ''
    if (!answer && !analysis) continue // 空条目等于没回填，交给 unmatched
    if (claimed.has(idx)) {
      problems.push(`第 ${idx + 1} 题被回填了两次，保留第一次`)
      continue
    }
    // 一稿多投：同一段解答给两道题，通常是把「(1) 的解答」挪给了 (2)
    const dup = [...claimed.entries()].find(([, a]) => a === answer && answer.length > 40)
    if (dup) {
      problems.push(`第 ${idx + 1} 题与第 ${dup[0] + 1} 题拿到同一段答案，已丢弃后者`)
      continue
    }
    claimed.set(idx, answer)
    items.push({ index: idx, answer, analysis })
  }

  const got = new Set(items.map((i) => i.index))
  const unmatched = questions.map((q) => q.index).filter((i) => !got.has(i))
  const issues = Array.isArray(raw.issues) ? raw.issues.filter((s): s is string => typeof s === 'string') : []
  for (const s of issues) problems.push(`模型报告：${s}`)

  return { items, unmatched, problems, llm_calls: 1 }
}
