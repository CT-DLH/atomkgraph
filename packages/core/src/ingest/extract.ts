// L2 抽取（docs/15 §六）：Segment[] → ExtractResult（题目预览，不落库）
//
// 与拆解共用同一套「失败可见」设施（chatDetailed + repairJsonText + salvageJsonObjects），
// 因为失败形态完全一样：推理模型空转、JSON 被撑爆、输出被截断。

import { chatDetailed, loadConfig, LLMError, type LLMConfig } from '../llm/client.js'

import { withTransientRetry } from '../llm/retry.js'
import { repairJsonText, salvageJsonObjects } from '../llm/json-repair.js'
import {
  QUESTION_EXTRACT_SYSTEM_PROMPT,
  buildQuestionExtractUserPrompt,
} from '../llm/question-extract-prompt.js'
import type { Segment } from './segment.js'

export type ExtractedQuestionType = 'judge' | 'single' | 'multiple' | 'short'
export type AnswerOrigin = 'original' | 'missing' | 'ocr'

export interface ExtractedSubQuestion {
  /** 与 shared 的 SubQuestion 同口径：空串 = 未标号（前端按顺序补 (1)(2)） */
  label: string
  content: string
  type?: ExtractedQuestionType
  options?: string[]
  answer?: string
  analysis?: string
}

export interface ExtractedQuestion {
  content: string
  options: string[]
  type: ExtractedQuestionType
  answer: string
  /** 答案从哪来。missing 表示原文就没有——不允许模型自己造。 */
  answer_origin: AnswerOrigin
  analysis?: string
  sub_questions?: ExtractedSubQuestion[]
  difficulty?: number
  source_detail: string
  /**
   * 原卷题号（结构层给的，**不是模型输出**）。
   *
   * 只有「一题一段」的批次才有：结构层已经把卷子按原卷题号切开，题号就是已知事实。
   * 下游靠它把配图、溯源指回具体那道题——只靠 source_detail 的字符串反解，
   * 改一次格式就会静默失配。
   */
  question_no?: string
  /**
   * 卷内大题标题（R61），如「一、单项选择题」。
   *
   * 只有「确定性切分」那条路（`exercise-sheet.ts` 的 `SheetGroup.title`）才有——
   * 它同时决定了落库时的 `paper_part` 归属。模型抽题那条路不给（模型认出来的
   * 分组标题不稳定，两次跑可能不一样）。
   */
  paper_part?: string
  needs_review?: boolean
  issues?: string[]
}

export interface ExtractIssue {
  /** 题目在 questions 里的下标；-1 表示整批级问题 */
  index: number
  kind:
    | 'formula_uncertain'
    | 'answer_missing'
    | 'option_parse'
    | 'truncated'
    | 'parse_failed'
    | 'content_drift'
    /** 一题一段的批次里「喂 N 题、回 M 题」——题号对不上，配图/溯源会指错题 */
    | 'count_mismatch'
  detail: string
}

export interface ExtractResult {
  questions: ExtractedQuestion[]
  issues: ExtractIssue[]
  stats: {
    segments: number
    llm_calls: number
    dropped: number
    drifted: number
    duplicates_removed: number
    /** 瞬时故障（网络/超时/5xx）重试次数：平时 0，抖动时能在统计行里看见 */
    retries: number
    /** 重试后仍失败的块数：>0 表示这批题不完整，调用方必须能看见 */
    failed_blocks: number
  }
}

/**
 * 单次调用喂几段。
 *
 * paper 模式已改成「按字数分块」：一块约 2600 字、含 8~12 道大题，所以一次只喂一块。
 * 曾经这里是 6——那时一段就是一道题（约 300 字）。现在 6 块 ≈ 1.5 万字，
 * 输出必然被 finish_reason=length 截断（R30 实测 JSON 撑爆：Unterminated string at 6962）。
 */
const DEFAULT_BATCH_SIZE = 1

/** 真实调用签名。测试注入假模型时必须满足同一形状。 */
export type ChatFn = typeof chatDetailed

export interface ExtractOptions {
  cfg?: LLMConfig
  maxTokens?: number
  batchSize?: number
  /** 采样温度，默认 0（同一份卷子重复导入必须给出同一批题，否则查重全线失效） */
  temperature?: number
  /**
   * 单次抽题调用超时，默认 300s。
   *
   * 客户端全局默认 180s，而这个端点的抽题调用稳定在 110–300s（跟输入长度几乎无关）。
   * 实测导入初中资料时第 4 块连撞两次 180s → 整个进程抛错退出，前 3 块全白跑。
   * layout / answer-bind / dedupe / link 都已显式给 300s，这里不能留默认。
   */
  timeoutMs?: number
  /**
   * 测试注入：替换真实的 chatDetailed。
   * 「题干被改写 → 标 needs_review」这条逻辑只能靠假模型验证——
   * 真模型不会稳定复现改写行为，测它等于没测。
   */
  chat?: ChatFn
  /**
   * 覆盖 system prompt（默认 `QUESTION_EXTRACT_SYSTEM_PROMPT`）。
   * 唯一用途：试题和答案册分成两份文件时，要额外告诉模型「答案册里的段落不是题目，
   * 只按题号回填」。其余约束一字不改，所以只能**追加**，不能另写一份。
   */
  systemPrompt?: string
}

const VALID_TYPES: ExtractedQuestionType[] = ['judge', 'single', 'multiple', 'short']

/** 难度收敛到 0-1；非数字回落 0.6（与难度系数的既有口径一致：越界收敛不抛错）。 */
function normalizeDifficulty(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return 0.6
  return Math.min(1, Math.max(0, n))
}

function parseQuestions(content: string, truncated: boolean): Array<Record<string, unknown>> {
  const cleaned = repairJsonText(content)
  try {
    const parsed = JSON.parse(cleaned) as { questions?: unknown }
    const arr = Array.isArray(parsed?.questions) ? parsed.questions : []
    return arr.filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
  } catch (e) {
    if (truncated) {
      // 截断时残片里可能有写完整的题：至少要 content 才算数
      const salvaged = salvageJsonObjects<Record<string, unknown>>(cleaned).filter(
        (o) => typeof o.content === 'string' && o.content.trim().length > 0,
      )
      if (salvaged.length) return salvaged
    }
    throw new LLMError('LLM_BAD_JSON', `抽取结果不是合法 JSON：${(e as Error).message}`, {
      raw: (content ?? '').slice(0, 3000),
    })
  }
}

/** 逐题归一：缺字段补默认、类型非法回落 short（安全终态）、答案来源以「有没有答案」为准。 */
export function normalizeExtracted(raw: Record<string, unknown>, fallbackSource: string): ExtractedQuestion | null {
  const content = typeof raw.content === 'string' ? raw.content.trim() : ''
  if (!content) return null // 没有题干的条目直接丢，不算入 dropped 统计之外

  const options = Array.isArray(raw.options)
    ? raw.options.filter((o): o is string => typeof o === 'string').map((o) => o.trim()).filter(Boolean)
    : []
  const declaredType = raw.type as ExtractedQuestionType
  const type: ExtractedQuestionType = VALID_TYPES.includes(declaredType) ? declaredType : 'short'

  const answer = typeof raw.answer === 'string' ? raw.answer.trim() : ''
  // 答案来源只信「有没有答案」这一个客观事实，不信模型的自述：
  // 实测中模型会一边编答案一边把来源写成 original，所以有答案才可能是 original。
  const declaredOrigin = raw.answer_origin as AnswerOrigin
  const answer_origin: AnswerOrigin = answer
    ? declaredOrigin === 'ocr' || declaredOrigin === 'missing'
      ? declaredOrigin
      : 'original'
    : 'missing'

  const analysis = typeof raw.analysis === 'string' && raw.analysis.trim() ? raw.analysis.trim() : undefined
  const needs_review = raw.needs_review === true
  const issues = Array.isArray(raw.issues)
    ? raw.issues.filter((s): s is string => typeof s === 'string')
    : []

  const subs = Array.isArray(raw.sub_questions)
    ? raw.sub_questions
        .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
        .map((s) => ({
          label: typeof s.label === 'string' ? s.label : '',
          content: typeof s.content === 'string' ? s.content : '',
          ...(VALID_TYPES.includes(s.type as ExtractedQuestionType) ? { type: s.type as ExtractedQuestionType } : {}),
          ...(Array.isArray(s.options)
            ? { options: s.options.filter((o): o is string => typeof o === 'string') }
            : {}),
          ...(typeof s.answer === 'string' ? { answer: s.answer } : {}),
          ...(typeof s.analysis === 'string' ? { analysis: s.analysis } : {}),
        }))
        .filter((s) => s.content.trim())
    : []

  return {
    content,
    options,
    type,
    answer,
    answer_origin,
    ...(analysis ? { analysis } : {}),
    ...(subs.length ? { sub_questions: subs } : {}),
    difficulty: normalizeDifficulty(raw.difficulty),
    source_detail: typeof raw.source_detail === 'string' && raw.source_detail.trim()
      ? raw.source_detail.trim()
      : fallbackSource,
    ...(needs_review ? { needs_review: true } : {}),
    ...(issues.length ? { issues } : {}),
  }
}

/**
 * 题干保真度：模型有没有把原文改写掉。
 *
 * paper 模式不再按题号切段，整块原文交给模型——好处是任何题号格式都能认，
 * 代价是模型可能「顺手润色」。把 `己知` 改成 `已知` 无所谓（那正是我们要的 OCR 纠错），
 * 但把 `x→0` 写成 `x→∞`、把积分上下限重排一遍，就是把一道题变成另一道题。
 *
 * 判据：取出题干里所有「连续中文片段」（≥3 字），逐个拿前 8 字去原文里找，
 * 命中片段的中文字数占题干中文字数的 60% 以上才算忠实。
 *   - 用中文片段而不是整串字符：模型必然把数学符号转成 LaTeX（`x→0` → `$x \to 0$`），
 *     整串比对会全军覆没。
 *   - 用比例而不是「必须全部命中」：模型会删掉「（本题满分 10 分）」这类标注，也会补连接词。
 *   - 纯公式题干（没有 3 字以上连续中文）无从判定 → 返回 true，不制造假警报。
 */
export function isFaithfulContent(content: string, source: string): boolean {
  const runs = content.match(/[\u4e00-\u9fa5]{3,}/g) ?? []
  if (runs.length === 0) return true
  const hay = source.replace(/\s+/g, '')
  let total = 0
  let hit = 0
  for (const run of runs) {
    total += run.length
    if (hay.includes(run.slice(0, 8))) hit += run.length
  }
  return total > 0 && hit / total >= 0.6
}

/**
 * 题干归一化后的前缀键。用于比对「两块抽出来的到底是不是同一道题」。
 *
 * 为什么不能直接比字符串：模型两次输出的写法会差一点，实测踩到三处：
 *   · LaTeX 命令不同：`\dfrac` / `\frac`、`\leqslant` / `\le`、`\lim` / `\lim\limits`；
 *   · **标点全角/半角混用**：同一道题一块写 `,`、另一块写 `，`——这一条让第 3 题在
 *     去重时被判成两道题，11 题变 12 题（其中一道还是被截断的残片）；
 *   · 空白有无。
 * 所以：剥掉 LaTeX 命令、上下标符号（`_`/`^`）、所有标点与空白，只留汉字/字母/数字，
 * 再取前缀。**保留 `+ - =` 与数字**——它们是题干的一部分，抹掉会让「求 f(1)」和
 * 「求 f(-1)」变成同一题。
 */
function stemKey(content: string, len = 24): string {
  const plain = content
    .replace(/\\[a-zA-Z]+/g, '') // \dfrac \leqslant \mathrm \limits …
    .replace(/[{}$\\^_]/g, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，,。.、;；:：!！?？()（）[\]【】"'“”‘’…—]/g, '')
  return plain.slice(0, len)
}

interface DedupeResult {
  questions: ExtractedQuestion[]
  issues: ExtractIssue[]
  removed: number
}

/**
 * 跨块去重。
 *
 * 分块带 overlap（否则跨块边界的题会被两边各切掉一半），代价是**边界题被抽两遍**：
 * 实测第 3 题在块1 尾部是残片、在块2 头部是完整版，不去重就会多出一道「被截断的题」，
 * 而它带着 needs_review 标记混在题库里，比直接丢掉更坏。
 *
 * 判据：前缀键相同、或一方是另一方的前缀（= 截断）。保留**更长**的那一份，
 * 因为短的那份就是块边界切出来的残片。
 */
export function dedupeAcrossBlocks(questions: ExtractedQuestion[], issues: ExtractIssue[]): DedupeResult {
  const keep: Array<{ q: ExtractedQuestion; oldIdx: number }> = []
  let removed = 0

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!
    const key = stemKey(q.content)
    const hit =
      key.length >= 8
        ? keep.find((k) => {
            const kk = stemKey(k.q.content)
            return kk === key || kk.startsWith(key) || key.startsWith(kk)
          })
        : undefined
    if (!hit) {
      keep.push({ q, oldIdx: i })
      continue
    }
    removed++
    if (q.content.length > hit.q.content.length) {
      hit.q = q
      hit.oldIdx = i
    }
  }

  const remap = new Map<number, number>()
  keep.forEach((k, newIdx) => remap.set(k.oldIdx, newIdx))
  const keptIssues: ExtractIssue[] = []
  for (const it of issues) {
    if (it.index < 0) {
      keptIssues.push(it)
      continue
    }
    const to = remap.get(it.index)
    // 指向被合并掉的那份的 issue 一律丢弃：它描述的是残片，残片已经不在了。
    // 留着会让用户看到「#6 被截断」但 #6 其实是完整题。
    if (to !== undefined) keptIssues.push({ ...it, index: to })
  }

  return { questions: keep.map((k) => k.q), issues: keptIssues, removed }
}

/**
 * 抽取题目。只产出预览，不落库——抽完直接入库会把编造的答案固化进 SM-2 复习队列。
 *
 * 一份都没抽出来时抛错（空产出是失败）；部分批失败时其余照常返回，并在 issues 里说清楚。
 */
export async function extractQuestions(
  segments: Segment[],
  opts: ExtractOptions = {},
): Promise<ExtractResult> {
  const conf = opts.cfg ?? loadConfig('SPLIT')
  const maxTokens = opts.maxTokens ?? 8192
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE
  const chat = opts.chat ?? chatDetailed

  const questions: ExtractedQuestion[] = []
  const issues: ExtractIssue[] = []
  let llmCalls = 0
  let dropped = 0
  let retries = 0
  let failedBlocks = 0

  for (let i = 0; i < segments.length; i += batchSize) {
    const batch = segments.slice(i, i + batchSize)
    const text = batch.map((s) => s.text).join('\n\n')
    // 不再告诉模型「这是第几题」——一段现在是一整块原文，题号得它自己从正文里认。
    //
    // 例外：L1.5 结构层已经把卷子切成一题一段（带 questionNo）。这时题号是**已知事实**，
    // 而且必须告诉模型「这一段就是一道完整的题」——否则它还会按「一块里通常有多道题」
    // 的老习惯去找边界，把解答里的 (1)(2) 拆成新题。
    const aligned = batch.length > 0 && batch.every((s) => s.questionNo)
    const nos = batch.map((s) => s.questionNo).filter((x): x is string => !!x)
    const hint = aligned
      ? batch.length === 1
        ? `这是原卷第 ${nos[0]} 题的完整原文（全文共 ${segments.length} 题，已按原卷题号切好）。` +
          '题干、选项、参考解答都在这一段里。只产出这一题：不要拆成多题，也不要合并相邻题目。'
        : `以下是原卷第 ${nos[0]}–${nos[nos.length - 1]} 题（全文共 ${segments.length} 题，已按原卷题号逐题切好）。` +
          '逐题输出，每题一条，不要合并、不要拆分。'
      : batch.length === 1
        ? `这是试卷原文第 ${(batch[0]?.index ?? i) + 1} 块（全文共 ${segments.length} 块）。`
          + '一块里通常有多道题，请逐题识别：不要漏题，也不要把相邻两题合成一题。'
        : `以下是全文 ${segments.length} 块中的第 ${i + 1}–${i + batch.length} 块。逐块识别其中所有题目，逐题输出。`

    // 70 份卷子跑下来，抽题阶段会随机撞上 fetch failed / 超时。一次就放弃的代价是
    // 前面几分钟的视觉 OCR 白跑，所以瞬时故障重试、确定性错误（400/鉴权）立刻放弃。
    let r: Awaited<ReturnType<ChatFn>>
    try {
      r = await withTransientRetry(
        () =>
          chat(
            conf,
            [
              { role: 'system', content: opts.systemPrompt ?? QUESTION_EXTRACT_SYSTEM_PROMPT },
              { role: 'user', content: buildQuestionExtractUserPrompt(text, hint) },
            ],
            { json: true, maxTokens, temperature: opts.temperature ?? 0, timeoutMs: opts.timeoutMs ?? 300_000 },
          ),
        {
          onRetry: (info) => {
            retries++
            console.warn(
              `    ↻ 第 ${i + 1}–${i + batch.length} 块第 ${info.attempt} 次调用${
                info.kind === 'timeout' ? '超时' : '网络失败'
              }，${info.delayMs}ms 后重试`,
            )
          },
        },
      )
      llmCalls++
      if (!r.content.trim()) {
        throw new LLMError(
          'LLM_EMPTY',
          (r.reasoning?.length ?? 0) > 0
            ? `模型没有返回正文（reasoning 用了 ${r.reasoning!.length} 字，预算被思维链吃光）。请换非推理模型。`
            : `模型没有返回任何正文（finish_reason=${r.finish_reason ?? 'null'}）。`,
          { provider: conf.provider, model: conf.model, finish_reason: r.finish_reason, reasoning_chars: r.reasoning?.length ?? 0 },
        )
      }
    } catch (e) {
      // 单块失败不能让整组前功尽弃：实测第 4 块超时后直接 throw，前 3 块白跑、一题没写。
      // 继续跑后面的块，但「这批不完整」必须显式记账，绝不假装成功。
      failedBlocks++
      issues.push({
        index: -1,
        kind: 'parse_failed',
        detail: `第 ${i + 1}–${i + batch.length} 块抽题失败（重试后仍不可用）：${(e as Error).message.slice(0, 160)}`,
      })
      console.warn(`    ✗ 第 ${i + 1}–${i + batch.length} 块抽题失败，跳过该块：${(e as Error).message.slice(0, 120)}`)
      continue
    }

    if (r.truncated) {
      issues.push({ index: -1, kind: 'truncated', detail: `第 ${i + 1}–${i + batch.length} 段输出被截断，已按完整题目救回` })
    }

    let raws: Array<Record<string, unknown>>
    try {
      raws = parseQuestions(r.content, r.truncated)
    } catch (e) {
      if (e instanceof LLMError) {
        issues.push({
          index: -1,
          kind: 'parse_failed',
          detail: `第 ${i + 1}–${i + batch.length} 段解析失败：${e.message.slice(0, 160)}`,
        })
        continue
      }
      throw e
    }

    // 溯源自标由代码给：模型看到的是一整块原文，它并不知道「这是第几题、在第几页」。
    // 实测 11 道题的 source_detail 全被填成「第 1 题（p1）」——比不填更糟，因为它看起来像真的。
    const batchBlock = batch[0]?.label ?? `块${i + 1}`
    // 一题一段的批次里，模型按顺序回满 N 题就一一对上（题号在原文里，顺序是它唯一的输出顺序）。
    // 不这样做的后果很硬：3 题共用一个「第 1 题」标签 → 取图、溯源全指到错题上，
    // 而统计行看起来完全正常。回不满 N 题就退回整批标签，并留一条 issue 让人看得见。
    const perSeg = aligned && raws.length === batch.length ? batch : null
    if (aligned && !perSeg) {
      issues.push({
        index: -1,
        kind: 'count_mismatch',
        detail: `第 ${i + 1}–${i + batch.length} 段：喂 ${batch.length} 题、回 ${raws.length} 题，题号无法逐题对齐`,
      })
    }

    for (const [k, raw] of raws.entries()) {
      const seg = perSeg?.[k]
      const block = seg?.label ?? batchBlock
      const q = normalizeExtracted(raw, block)
      if (!q) {
        dropped++
        continue
      }

      const idx = questions.length
      // 模型自填的 source_detail 一律覆盖（见上）：块的标识 + 块内序号 + 页码，一定能定位回原文
      const firstPage = seg?.page_from ?? batch[0]?.page_from ?? 1
      const lastPage = seg?.page_to ?? batch[batch.length - 1]?.page_to ?? firstPage
      const pageTag = firstPage === lastPage ? `p${firstPage}` : `p${firstPage}-${lastPage}`
      q.source_detail = `${block} #${idx + 1}（${pageTag}）`
      if (seg?.questionNo) q.question_no = seg.questionNo

      // 整块原文交给模型，就必须验一遍它有没有把题干改写掉（见 isFaithfulContent）
      const modelFlagged = q.needs_review === true
      const faithful = isFaithfulContent(q.content, text)
      if (!faithful) {
        q.needs_review = true
        q.issues = [...(q.issues ?? []), '题干与原文重合度过低（疑似被改写），请对照原文复核']
      }

      questions.push(q)

      if (!faithful) {
        issues.push({
          index: idx,
          kind: 'content_drift',
          detail: `${q.source_detail}：题干中文与原文重合度 < 60%，疑似改写`,
        })
      }
      if (!q.answer) {
        issues.push({ index: idx, kind: 'answer_missing', detail: `${q.source_detail}：原文无答案，已留空（未编造）` })
      }
      if (modelFlagged) {
        issues.push({ index: idx, kind: 'formula_uncertain', detail: `${q.source_detail}：模型标记公式不确定` })
      }
    }
  }

  if (questions.length === 0) {
    // 单独一个错误码，不用 LLM_BAD_JSON：调用方要靠它区分「模型写坏了 JSON」和
    // 「模型交了白卷」——前者重跑没用，后者换视觉路线就能救回来。
    throw new LLMError(
      'LLM_NO_QUESTION',
      `一份题都没抽出来（${segments.length} 段 / ${llmCalls} 次调用，丢弃 ${dropped} 条）`,
      {},
    )
  }

  // 分块 overlap 会让边界题被抽两遍，见 dedupeAcrossBlocks
  const deduped = dedupeAcrossBlocks(questions, issues)
  // drifted 从 issues 里数，而不是循环里累加：被去重合并掉的那份不该继续计数
  const drifted = deduped.issues.filter((i) => i.kind === 'content_drift').length

  return {
    questions: deduped.questions,
    issues: deduped.issues,
    stats: {
      segments: segments.length,
      llm_calls: llmCalls,
      dropped,
      drifted,
      duplicates_removed: deduped.removed,
      retries,
      failed_blocks: failedBlocks,
    },
  }
}
