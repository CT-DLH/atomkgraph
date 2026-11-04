// L3.5 查重判定（R39）：把「疑似同一道题」的候选召回，交模型判定是重复 / 小问 / 变式 / 不同题。
//
// 为什么不在这一层写阈值判定：
// 实测（11 道数学竞赛真题，nvidia/nemotron-3-embed-1b）拿到这组距离——
//   OCR 错字 0.0042｜加一句提示 0.0166｜改 −2→−1 0.0124｜改 ∫ 上限 0.0148｜改 3x²→5x² 0.0340
// **该判重的（前两个）比不该判重的（后三个）还远**，任何单条阈值都会同时误判两边。
// 根因是 embedding 把数字当低信息量 token，而数学题里数字就是题。
//
// 所以分工是：
//   代码   → 召回候选（骨架精确匹配 + 向量近邻），负责「别漏」
//   模型   → 判定关系（看完整题干/选项/答案），负责「别错」
//   指纹   → 逐字相同直接判重，不花模型调用（在 apply.ts 里，早于本模块）
//
// 保守原则：模型输出不合规、目标不存在、字段缺失，一律降级为 `distinct`（新建）。
// 误判 duplicate 会让一道题永久消失，误判 distinct 只是多一道可删的题——两者代价不对称。

import type { LLMConfig } from '../llm/client.js'
import { chatDetailed, loadConfig } from '../llm/client.js'
import { withTransientRetry } from '../llm/retry.js'
import type { DB } from '../db/connection.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { normalizeQuestionFields, questionFingerprint, questionSkeleton } from '../question-normalize.js'
import type { ChatFn, ExtractedQuestion } from './extract.js'

/** 新题与某道已有题的关系。 */
export type DupVerdict =
  /** 数学实质完全相同，只是排版/OCR 差异 → 跳过不建 */
  | 'duplicate'
  /** 新题是已有题的某一小问 → 合并进已有题的 sub_questions */
  | 'sub_question'
  /** 同考点的变式，改了数字/条件/问法 → **是另一道题**，新建并记录 variant_of */
  | 'variant'
  /** 只是话题相近 → 新建 */
  | 'distinct'

export interface DupCandidate {
  question_id: string
  content: string
  options: string[]
  answer: string
  sub_questions: Array<{ label: string; content: string }>
  /** 1 - 余弦距离（骨架命中记为 1）。只用于排序，不参与判定。 */
  similarity: number
  via: 'skeleton' | 'vector'
}

export interface MergedSubQuestion {
  label?: string
  content: string
  answer?: string
}

export interface DupDecision {
  index: number
  verdict: DupVerdict
  /** verdict != distinct 时指向的已有题；其余为空串 */
  target_id: string
  reason: string
  candidates: DupCandidate[]
  /**
   * 仅 verdict = sub_question 时存在：模型给出的合并结果。
   * 校验不过时 `merged` 会被丢弃、verdict 降级为 variant（见 normalizeVerdict）。
   */
  merged?: { content: string; sub_questions: MergedSubQuestion[] }
}

/** 向量召回注入点。省略 = 只用骨架召回（没配 embedding key 时的降级路径）。 */
export type EmbedFn = (text: string) => Promise<number[]>

export interface DedupeOptions {
  cfg?: LLMConfig
  /** 注入替代 chat（测试用） */
  chat?: ChatFn
  /** 注入向量编码；省略 = 不走向量召回 */
  embed?: EmbedFn
  /** 骨架/向量各召回几条（合并后截断）。默认 3 + 3，最终最多喂 5 条给模型 */
  recallPerSource?: number
  /** 喂给模型的候选上限。默认 5 */
  maxCandidates?: number
  /** false = 只召回不判定（预览候选用，不花模型调用）。默认 true */
  useLLM?: boolean
  /** 模型采样温度，默认 0（同一批重复跑要给同一结论） */
  temperature?: number
  /** 单次判定超时，默认 300s（默认的 180s 在这个端点上会整批超时） */
  timeoutMs?: number
}

export interface DedupeResult {
  decisions: DupDecision[]
  stats: {
    /** 有新题拿到候选的数量 */
    with_candidates: number
    llm_calls: number
    /** 向量召回不可用（未注入 embed 或表不存在）而降级为纯骨架的次数 */
    vector_skipped: number
    /** 模型输出不合规、被降级处理的条数 */
    downgraded: number
    /** 判定调用本身失败（超时 / 502 / finish_reason=length）的条数 */
    judge_failed: number
  }
}

const VERDICTS: readonly DupVerdict[] = ['duplicate', 'sub_question', 'variant', 'distinct']

const JUDGE_SYSTEM_PROMPT = `你是题库查重员。给你一道【新题】和若干【已有题目】，判断新题与其中哪一道是什么关系。

四选一，按优先级判断：

1. duplicate — 数学实质完全相同。只有排版、标点、LaTeX 写法（\\dfrac 与 \\frac）、空格、OCR 错字的差异；**数字、条件、问法、选项、答案全部一致**。
2. sub_question — 新题是某道已有题的某一小问，即同一道大题下的第 (1)、(2) 问。
3. variant — 同一考点的变式：改动了数字、系数、常数、区间、条件或问法，但解题思路相同。**这是另一道题，必须保留。**
4. distinct — 只是题型或话题相近，实质不同。

铁律：
- **数字不同一律不是 duplicate。** 数学题改一个数字就是另一道题。
- 选项集合不同、答案不同，也不是 duplicate。
- 拿不准时选 variant 或 distinct。判错 duplicate 会让一道真题永久消失，判错 distinct 只是多一道能删的题。
- target_id 必须从给出的候选里选，不能编造。

只输出 JSON，不要解释：
{"verdict":"duplicate|sub_question|variant|distinct","target_id":"候选的 question_id 或空串","reason":"一句话说明依据"}

当且仅当 verdict = sub_question 时，额外给 merged 字段——合并后的完整题目：
{"verdict":"sub_question","target_id":"q_xxx","reason":"...","merged":{"content":"公共题干","sub_questions":[{"label":"(1)","content":"第一问"},{"label":"(2)","content":"第二问"}],"answer":"","analysis":""}}
merged.sub_questions 至少 2 条，content 是公共题干（不含各小问的提问）。`

/** 单题送进模型的最大字符数。超长题干（整段材料题）截断，判定只依赖开头就够。 */
const MAX_CONTENT_CHARS = 1200

function clip(s: string, n = MAX_CONTENT_CHARS): string {
  const t = s ?? ''
  return t.length <= n ? t : `${t.slice(0, n)}…（后略）`
}

function describeCandidate(c: DupCandidate, i: number): string {
  const opts = c.options.length ? `\n选项：${c.options.join(' / ')}` : ''
  const subs = c.sub_questions.length
    ? `\n已有小问：${c.sub_questions.map((s) => `${s.label || '(未编号)'} ${clip(s.content, 120)}`).join('；')}`
    : ''
  const ans = c.answer ? `\n答案：${c.answer}` : ''
  return `--- 候选 ${i + 1}（id=${c.question_id}）---\n${clip(c.content)}${opts}${subs}${ans}`
}

/**
 * 骨架召回：等值匹配为主，长前缀匹配为辅。
 *
 * 为什么要前缀召回：骨架是**全串**等值，而「同一道大题的第 (1) 问」与「第 (2) 问」
 * 只在尾部不同——等值匹配会把正好需要识别的 sub_question 全部漏掉
 * （跨块把一道多问题切断时也是同一个形态）。前缀相同就说明题干主干是同一段文字，
 * 尾部差异交给模型判 duplicate / sub_question / variant。
 *
 * 这里刻意不排序、不限相似度，只限条数：召回多几条的代价是一次模型调用里的几十字，
 * 漏召回一条的代价是一道题永久重复入库。
 */
const SKELETON_PREFIX = 24

function recallBySkeleton(db: DB, skeleton: string, limit: number): DupCandidate[] {
  if (!skeleton) return []
  // 等值必须用 `=`，不能用 LIKE：题干里的 `\int` 在 `LIKE ... ESCAPE '\'` 下会被读成
  // 「转义 i」，于是带反斜杠的数学题永远匹配不到（实测 8-2 全靠前缀分支兜住才看起来正常）。
  const exactStmt = db.prepare(
    `SELECT question_id, content, options, answer, sub_questions
       FROM question
      WHERE deleted_at IS NULL AND content_skeleton = ?
      ORDER BY rowid DESC LIMIT ?`,
  )
  const prefixStmt = db.prepare(
    `SELECT question_id, content, options, answer, sub_questions
       FROM question
      WHERE deleted_at IS NULL AND content_skeleton LIKE ? ESCAPE '\\'
      ORDER BY rowid DESC LIMIT ?`,
  )
  type Row = {
    question_id: string
    content: string
    options: string
    answer: string
    sub_questions: string
  }
  const seen = new Set<string>()
  const out: DupCandidate[] = []
  const push = (rows: Row[], similarity: number) => {
    for (const r of rows) {
      if (seen.has(r.question_id)) continue
      seen.add(r.question_id)
      out.push({
        question_id: r.question_id,
        content: r.content,
        options: parseArray(r.options),
        answer: r.answer,
        sub_questions: parseSubs(r.sub_questions),
        similarity,
        via: 'skeleton' as const,
      })
      if (out.length >= limit) return true
    }
    return false
  }

  // 等值优先（similarity=1），再补前缀命中
  if (push(exactStmt.all(skeleton, limit) as Row[], 1)) return out
  const prefix = skeleton.slice(0, SKELETON_PREFIX)
  if (prefix) push(prefixStmt.all(`${escapeLike(prefix)}%`, limit) as Row[], 0.9)
  return out
}

/** LIKE 里的 % _ \ 要转义，否则题干里的下划线（LaTeX 下标）会变成通配符。 */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/**
 * 向量召回：KNN 取 top-K，再按距离过滤。
 *
 * 阈值刻意放宽（0.35）——这里只要「别漏」，不是「判重」。
 * 实测不同题目的最近距离是 0.2583，中位 0.4639，所以 0.35 能把大部分相关题捞回来，
 * 同时又不会把整库都拖进来。
 */
const VECTOR_RECALL_MAX_DISTANCE = 0.35

function recallByVector(db: DB, vec: number[], limit: number): DupCandidate[] {
  let raw: Array<{ rowid: number; distance: number }>
  try {
    raw = db
      .prepare(
        `SELECT rowid, distance FROM question_vec WHERE embedding MATCH ? ORDER BY distance LIMIT ?`,
      )
      .all(JSON.stringify(vec), limit * 3) as Array<{ rowid: number; distance: number }>
  } catch {
    // question_vec 是懒创建的虚拟表；没建过索引的库直接查会抛 no such table
    return []
  }
  const repo = new QuestionRepository(db)
  const out: DupCandidate[] = []
  for (const r of raw) {
    if (r.distance > VECTOR_RECALL_MAX_DISTANCE) break
    const m = db
      .prepare('SELECT question_id FROM question_vec_map WHERE row_id = ?')
      .get(r.rowid) as { question_id: string } | undefined
    if (!m) continue
    const q = repo.findById(m.question_id)
    if (!q) continue
    out.push({
      question_id: q.question_id,
      content: q.content,
      options: q.options,
      answer: q.answer,
      sub_questions: q.sub_questions.map((s) => ({ label: s.label, content: s.content })),
      similarity: 1 - r.distance,
      via: 'vector',
    })
    if (out.length >= limit) break
  }
  return out
}

function parseArray(json: string | null): string[] {
  try {
    const v = JSON.parse(json ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function parseSubs(json: string | null): Array<{ label: string; content: string }> {
  try {
    const v = JSON.parse(json ?? '[]')
    if (!Array.isArray(v)) return []
    return v
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        label: typeof x.label === 'string' ? x.label : '',
        content: typeof x.content === 'string' ? x.content : '',
      }))
      .filter((x) => x.content)
  } catch {
    return []
  }
}

/** 合并两路召回，按 id 去重（骨架命中优先，保持 similarity=1）。 */
function mergeCandidates(a: DupCandidate[], b: DupCandidate[], max: number): DupCandidate[] {
  const seen = new Set<string>()
  const out: DupCandidate[] = []
  for (const c of [...a, ...b]) {
    if (seen.has(c.question_id)) continue
    seen.add(c.question_id)
    out.push(c)
    if (out.length >= max) break
  }
  return out
}

/** 宽松解析模型输出：可能是裸 JSON，也可能裹在 ```json 里。 */
function parseJudge(raw: string): Record<string, unknown> | null {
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

/** merged 是否符合落库要求：公共题干非空 + 至少两个非空小问。 */
function validMerged(m: unknown): m is { content: string; sub_questions: MergedSubQuestion[] } {
  if (!m || typeof m !== 'object') return false
  const o = m as Record<string, unknown>
  if (typeof o.content !== 'string' || !o.content.trim()) return false
  if (!Array.isArray(o.sub_questions) || o.sub_questions.length < 2) return false
  for (const s of o.sub_questions) {
    if (!s || typeof s !== 'object') return false
    const sq = s as Record<string, unknown>
    if (typeof sq.content !== 'string' || !sq.content.trim()) return false
  }
  return true
}

/**
 * 把模型输出收敛成一个合法决策。
 *
 * 三种降级，都算 `downgraded`：
 * - verdict 不合法 → distinct
 * - target_id 不在候选中 → distinct（模型编造了一个不存在的 id）
 * - sub_question 但 merged 不合规 → variant（保留新题，只是不合并）
 */
function normalizeVerdict(
  parsed: Record<string, unknown> | null,
  candidates: DupCandidate[],
): { verdict: DupVerdict; target_id: string; reason: string; merged?: DupDecision['merged']; downgraded: boolean } {
  if (!parsed) return { verdict: 'distinct', target_id: '', reason: '模型输出无法解析，按新题处理', downgraded: true }
  const rawVerdict = typeof parsed.verdict === 'string' ? parsed.verdict.trim() : ''
  const verdict = VERDICTS.includes(rawVerdict as DupVerdict) ? (rawVerdict as DupVerdict) : null
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 200) : ''
  if (!verdict || verdict === 'distinct') {
    return {
      verdict: 'distinct',
      target_id: '',
      reason: verdict === 'distinct' ? reason || '模型判为不同题' : `判词不合法（${rawVerdict || '空'}），按新题处理`,
      downgraded: !verdict,
    }
  }
  const targetId = typeof parsed.target_id === 'string' ? parsed.target_id.trim() : ''
  if (!candidates.some((c) => c.question_id === targetId)) {
    return { verdict: 'distinct', target_id: '', reason: `目标 ${targetId || '(空)'} 不在候选中，按新题处理`, downgraded: true }
  }
  if (verdict === 'sub_question') {
    if (!validMerged(parsed.merged)) {
      // 合并信息不全就不能动已有题——降级为变式，新题独立保留
      return {
        verdict: 'variant',
        target_id: targetId,
        reason: `${reason || '疑似小问'}（合并信息不完整，按变式保留）`,
        downgraded: true,
      }
    }
    return { verdict, target_id: targetId, reason: reason || '判为同一大题的不同小问', merged: parsed.merged, downgraded: false }
  }
  return { verdict, target_id: targetId, reason: reason || `判为${verdict === 'duplicate' ? '重复' : '变式'}`, downgraded: false }
}

/**
 * 对一批待落库的题目做查重判定。
 *
 * 只读不写：返回每题的决策，由 `applyQuestions` 执行。
 * 这样 dry-run 可以完整预览「会发生什么」，且判定与写入各自可测。
 */
export async function dedupeQuestions(
  db: DB,
  questions: ExtractedQuestion[],
  opts: DedupeOptions = {},
): Promise<DedupeResult> {
  const recallPerSource = Math.max(1, opts.recallPerSource ?? 3)
  const maxCandidates = Math.max(1, opts.maxCandidates ?? 5)
  const useLLM = opts.useLLM !== false
  // 缺省读环境配置，与 extract 的 `opts.cfg ?? loadConfig('SPLIT')` 保持同一口径。
  // 不能写成「没有 cfg 就不判定」：那样 CLI 少传一个参数，查重就静默降级成「只召回」，
  // 打印出的统计是「判定 0 次 / 将新建 11 题」，看起来像「库里没重复」——最坏的一种失败。
  const conf = opts.cfg ?? loadConfig('CHAT')
  const chatFn: ChatFn = opts.chat ?? chatDetailed

  const decisions: DupDecision[] = []
  const stats = { with_candidates: 0, llm_calls: 0, vector_skipped: 0, downgraded: 0, judge_failed: 0 }

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]
    if (!q) continue

    // 骨架必须在**归一后**的题干上算，与 repo.create 写入时的口径一致
    const choiceLike = q.type === 'single' || q.type === 'multiple' || q.type === 'judge'
    const norm = normalizeQuestionFields(
      { type: q.type, content: q.content, options: q.options },
      { extractInline: choiceLike },
    )
    const skeleton = questionSkeleton(norm.content)

    const bySkeleton = recallBySkeleton(db, skeleton, recallPerSource)

    let byVector: DupCandidate[] = []
    if (opts.embed) {
      try {
        const vec = await opts.embed(`${norm.content}${norm.options.length ? '\n' + norm.options.join('\n') : ''}`)
        if (vec.length > 0) byVector = recallByVector(db, vec, recallPerSource)
        else stats.vector_skipped++
      } catch {
        // embedding 挂了不能让整批导入失败——降级为纯骨架召回
        stats.vector_skipped++
      }
    } else {
      stats.vector_skipped++
    }

    const candidates = mergeCandidates(bySkeleton, byVector, maxCandidates)
    if (candidates.length > 0) stats.with_candidates++

    // 没候选 = 一定是新题，不用花模型调用
    if (candidates.length === 0) {
      decisions.push({ index: i, verdict: 'distinct', target_id: '', reason: '库中无相似题目', candidates: [] })
      continue
    }
    if (!useLLM) {
      decisions.push({
        index: i,
        verdict: 'distinct',
        target_id: '',
        reason: `召回 ${candidates.length} 条候选（未判定）`,
        candidates,
      })
      continue
    }

    const userMsg = `【新题】\n${clip(norm.content)}${
      norm.options.length ? `\n选项：${norm.options.join(' / ')}` : ''
    }${q.answer ? `\n答案：${q.answer}` : ''}\n\n【已有题目】\n${candidates
      .map((c, k) => describeCandidate(c, k))
      .join('\n\n')}`

    let parsed: Record<string, unknown> | null = null
    try {
      // 单题判定也要重试：一次网络抖动就判「新题」，等于凭空造一道重复题——
      // 而这道题之后再也对不上原题（指纹不同、骨架差一点），只能靠体检人工捞。
      const r = await withTransientRetry(() =>
        chatFn(
          conf,
          [
            { role: 'system', content: JUDGE_SYSTEM_PROMPT },
            { role: 'user', content: userMsg },
          ],
          // 超时显式给 300s：默认 180s 在这个端点上实测会整批判定失败
          // （实测 9 题 3 题判定失败 → 按新题写入 = 3 条可能重复的题落库）。
          // 参照：layout 层用 300s 时基本都能回来。
          { json: true, maxTokens: 1024, temperature: opts.temperature ?? 0, timeoutMs: opts.timeoutMs ?? 300_000 },
        ),
      )
      stats.llm_calls++
      parsed = parseJudge(r.content)
    } catch (e) {
      // 单题判定失败不该拖垮整批：按新题处理，但**必须留下原因**。
      // 一开始这里写死「模型判定失败」，结果 2/9 题静默判新、查不出是超时还是爆 token。
      const msg = (e as Error)?.message ?? String(e)
      stats.judge_failed++
      decisions.push({
        index: i,
        verdict: 'distinct',
        target_id: '',
        reason: `模型判定失败（${msg.slice(0, 160)}），按新题处理`,
        candidates,
      })
      continue
    }

    const v = normalizeVerdict(parsed, candidates)
    if (v.downgraded) stats.downgraded++
    decisions.push({
      index: i,
      verdict: v.verdict,
      target_id: v.target_id,
      reason: v.reason,
      candidates,
      ...(v.merged ? { merged: v.merged } : {}),
    })
  }

  return { decisions, stats }
}
