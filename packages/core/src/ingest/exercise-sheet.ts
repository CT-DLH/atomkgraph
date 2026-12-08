// 习题册 / 答案解析的**确定性**切分与配对（统一录入的题目侧）。
//
// 为什么不用模型切题：题目边界和答案是**原文里就有的结构**——`一、单项选择题` 分组、
// `01.` 顺序编号、`01. B` 同号答案。让模型做这件事的唯一结果是「同一份文件两次导入
// 切出不同的题」，而这正是过去跨文件查重失效的来源（R39 实测 11 题漏召回 2 题）。
// 这里只做「按结构切」；切完再用**规则**收拾排版（`text-clean.ts`：硬换行/图注/括号），
// 仍然不改写内容——改写留给下游可选的模型润色，且那一步要过「数字串不变」的校验。
//
// 三条判据都来自真实语料（2027 王道计网 · 第1章）：
//   1. **题号必须递增**（允许跳号 ≤2）。否则 `0.08ms。`、`1.776s。` 这种续行会被当成新题
//      ——它们在答案节里成片出现，而 `0.` 和 `1.` 恰好是合法题号。
//   2. **点号后不能紧跟数字**（`(?!\d)`）：`0.08` 是小数不是题号。
//   3. **页眉要剥**：`102027年计算机网络考研复习指导` / `第 1章  计算机网络体系结构11`
//      落在正文中间，不剥就会混进题干（且随页码变化，查重永远对不上）。

import {
  isPageNumberLine,
  isRunningHeaderLine,
  normalizeOption,
  normalizeProse,
  normalizeStem,
  stripMarkdownMarks,
} from './text-clean.js'
import { splitInlineOptions } from '../question-normalize.js'

export type SheetQuestionKind = 'choice' | 'multiple' | 'judge' | 'blank' | 'short'

export interface SheetItem {
  /** 组内题号，保留原样（`01` / `1`） */
  no: string
  /** 题干原文（含内嵌选项与换行），未改写 */
  text: string
}

export interface SheetGroup {
  /** 原样组标题，如「一、单项选择题」 */
  title: string
  kind: SheetQuestionKind
  questions: SheetItem[]
}

export interface ParsedSheet {
  groups: SheetGroup[]
  /** 被当成页眉丢掉的噪声行数 */
  header_lines: number
  /** 第一个分组之前的内容（前言、说明），通常为空 */
  preamble: string
  /** 切分过程中的可疑点（跳号、空组），供上层决定是否降级到模型 */
  warnings: string[]
}

/** 行首编号 + 分隔符；分隔符后不能是数字（排除 `0.08ms` 这类小数续行）。 */
const QUESTION_NO_RE = /^\s*(\d{1,2})\s*[.．、。]\s*(?!\d)(.*)$/
/** `一、单项选择题` / `二、 综合应用题` */
const GROUP_RE = /^\s*([一二三四五六七八九十]{1,3})\s*[、.．]\s*(.{1,24})$/
/**
 * 没有序号的分组标题：`单项选择题` / `综合应用题`。
 *
 * 1.2.4 整节就是这个形态（OCR 把 `一、` 吃了），不认它就会退化成「隐式 short 组」，
 * 于是 17 道单选题全被当成不能判分的简答题。
 */
const BARE_GROUP_RE =
  /^\s*((?:单项|多项|不定项)?选择题|判断题|填空题|简答题|综合应用题|分析题|计算题|应用题|论述题)\s*$/
const GROUP_KEYWORDS = /选择|判断|填空|简答|应用|计算|分析|证明|综合|问答|论述|操作/

/**
 * 页眉判据：页码+书名，或 `第N章 章名+页码`。
 * 两条都只匹配「整行就是页眉」的形态，不会吃掉正文句子。
 */
/**
 * 页眉判据共用 `text-clean.ts` 的 `RUNNING_HEADER_RES`（原来这里把「计算机网络」
 * 写死在正则里，换一本教材就整条失效；且和清洗层各有一套规则，剥得不齐）。
 * 习题册的行流里独立 1–3 位数字行基本只可能是页码——题号都带 `.`/`、`，选项带 `A.`。
 */
function isRunningHeader(line: string): boolean {
  return isRunningHeaderLine(line) || isPageNumberLine(line)
}

/** 分组标题 → 题型。认不出就按 `choice`（有选项）还是 `short` 由调用方按内容再判。 */
export function kindOfGroup(title: string): SheetQuestionKind {
  if (/判断/.test(title)) return 'judge'
  if (/多选|多项选择|不定项/.test(title)) return 'multiple'
  if (/选择/.test(title)) return 'choice'
  if (/填空/.test(title)) return 'blank'
  return 'short'
}

/**
 * 切一段「习题精选」或「答案与解析」。
 *
 * `maxSkip` = 允许跳过的题号数。习题册偶尔缺一道题（OCR 丢行），跳号容忍 2；
 * 容忍度太大则小数续行会被误认成新题，太小则丢一道之后整节并成一道。
 */
export function parseSheet(text: string, opts: { maxSkip?: number } = {}): ParsedSheet {
  const maxSkip = opts.maxSkip ?? 2
  const warnings: string[] = []
  let headerLines = 0

  const groups: SheetGroup[] = []
  let cur: SheetGroup | null = null
  let curItem: SheetItem | null = null
  let expected = 1
  const pre: string[] = []

  const closeItem = (): void => {
    if (curItem && cur) {
      curItem.text = curItem.text.replace(/\s+$/g, '')
      // 只收「有正文」的条目：纯编号行（`01.` 后面换页）不该成为一道空题
      if (curItem.text.trim()) cur.questions.push(curItem)
    }
    curItem = null
  }
  const closeGroup = (): void => {
    closeItem()
    if (cur) groups.push(cur)
    cur = null
  }

  // 视觉模型转录出来的是 Markdown（题号 `**04.**`、分组 `**一、单项选择题**`），
  // 不剥标记的话行首是 `*`，题号正则一条都命中不了 → 整节切成 0 题。
  const lines = stripMarkdownMarks(text.replace(/\r\n/g, '\n')).split('\n')
  for (const raw of lines) {
    if (isRunningHeader(raw)) {
      headerLines++
      continue
    }
    if (!raw.trim()) {
      if (curItem) curItem.text += '\n'
      continue
    }

    const gm = raw.match(GROUP_RE) ?? raw.match(BARE_GROUP_RE)
    if (gm && GROUP_KEYWORDS.test(gm[2] ?? gm[1] ?? '')) {
      closeGroup()
      const title = ((gm[2] ?? gm[1]) ?? '').trim()
      cur = { title, kind: kindOfGroup(title), questions: [] }
      expected = 1
      continue
    }

    const qm = raw.match(QUESTION_NO_RE)
    if (qm) {
      const no = Number(qm[1])
      const isFirst = !curItem && (cur?.questions.length ?? 0) === 0
      const matchesSeq = isFirst || (no >= expected && no <= expected + maxSkip)
      // 每组第一道题（还没切出任何题）无条件作为基准，不管它从几号开始：
      // 答案册常跨节连续编号（本节答案从 22 起）、或按题面题号回填（从 07 起），
      // 硬要求「从 1 开始」会把整节切成 0 题——然后 87 道题全标答案缺失。
      // 基准定下后仍按递增 + maxSkip 判定后续题号，续行（`1.776s…`）照旧挡得住。
      if (isFirst || (no >= expected && no <= expected + maxSkip)) {
        if (!isFirst && no > expected) warnings.push(`题号从 ${expected} 跳到 ${no}`)
        if (!cur) {
          // 没有分组标题的答案册：隐式开一个组
          cur = { title: '', kind: 'short', questions: [] }
        }
        closeItem()
        curItem = { no: qm[1] ?? '', text: (qm[2] ?? '').trim() }
        expected = no + 1
        continue
      }
    }

    if (curItem) {
      curItem.text += `\n${raw.trim()}`
    } else if (!cur) {
      pre.push(raw)
    }
  }
  closeGroup()

  // 空组（只有标题没有题）不留下——否则配对时组序会错位
  const kept = groups.filter((g) => g.questions.length > 0)
  for (const g of groups) {
    if (g.questions.length === 0) warnings.push(`分组「${g.title}」没有切到题`)
  }
  return { groups: kept, header_lines: headerLines, preamble: pre.join('\n').trim(), warnings }
}

/** 配对键：题型 + 题号。两侧分组标题常不一致（`一、单项选择题` vs `单项选择题`），用题型更稳。 */
function pairKey(kind: SheetQuestionKind, no: string): string {
  return `${kind === 'blank' ? 'short' : kind}#${Number(no)}`
}

/** 顺序键：题型 + 该题型内的出现序（1 起）。题目与答案两侧按同一规则各自编号。 */
function seqKey(kind: SheetQuestionKind, ordinal: number): string {
  return `${kind === 'blank' ? 'short' : kind}#${ordinal}`
}

export interface AnswerBinding {
  /** `题型#题号` → 答案原文 */
  byKey: Map<string, string>
  /** `题型#出现序` → 答案原文。题号丢了/跳号了，只要顺序还在就能配上 */
  bySeq: Map<string, string>
  /** 习题有、答案没有的题号 */
  missing: string[]
  /** 答案有、习题没有的题号（多半是切分漏了题） */
  extra: string[]
  matched: number
  /** 其中靠「顺序」而不是「题号」配上的题数 */
  matchedBySeq: number
}

/**
 * 把答案册对到习题上。
 *
 * **题号是首选，顺序是兜底**：教材答案册的编号经常和题面不一致——OCR 丢一行、
 * 一题多空被拆成两行、答案册自己从 1 重新编号，都会让「题型 + 题号」整批对不上，
 * 而内容其实一份没少。以前只认题号，对不上就整节静默标 `answer_missing`
 * （实测第 4 章 4.2 节 87 道题只配上 2 道，85 道误报缺失）。
 *
 * 现在先按题号配；配不上的题，若同题型下答案数量与题目数量一致，就按出现顺序配。
 * 靠顺序配上的题在 `buildQuestions` 里标 `answer_by_order` 进复核队列——
 * 顺序对齐时它是可靠的，但哪天切分错了会把答案配错题，所以不静默当成确定答案。
 */
export function bindAnswers(sheet: ParsedSheet, answers: ParsedSheet): AnswerBinding {
  const byKey = new Map<string, string>()
  const bySeq = new Map<string, string>()
  // 顺序位 → 该位答案的题号键。题号配不上、退回顺序配时用它精确扣 extra
  const bySeqKey = new Map<string, string>()
  const counters = new Map<string, number>()
  const bump = (kind: SheetQuestionKind): number => {
    const k = kind === 'blank' ? 'short' : kind
    const n = (counters.get(k) ?? 0) + 1
    counters.set(k, n)
    return n
  }
  for (const g of answers.groups) {
    for (const q of g.questions) {
      const k = pairKey(g.kind, q.no)
      // 同键重复（答案册被切了两遍）：保留第一份，别让后一份覆盖
      if (!byKey.has(k)) byKey.set(k, q.text)
      const s = seqKey(g.kind, bump(g.kind))
      if (!bySeq.has(s)) {
        bySeq.set(s, q.text)
        // 记住这个顺序位对应的是哪个题号键，兜底消费时才能精确扣掉
        bySeqKey.set(s, k)
      }
    }
  }
  const missing: string[] = []
  const extra = new Set(byKey.keys())
  const consumed = new Set<string>()
  const seenSeq = new Map<string, number>()
  let matched = 0
  let matchedBySeq = 0
  for (const g of sheet.groups) {
    for (const q of g.questions) {
      const k = pairKey(g.kind, q.no)
      const seqN = (seenSeq.get(g.kind === 'blank' ? 'short' : g.kind) ?? 0) + 1
      seenSeq.set(g.kind === 'blank' ? 'short' : g.kind, seqN)
      if (byKey.has(k)) {
        matched++
        consumed.add(k)
        extra.delete(k)
      } else if (bySeq.has(seqKey(g.kind, seqN))) {
        matched++
        matchedBySeq++
        // 顺序兜底用掉的那个答案同样是「已消费」，不能还留在 extra 里。
        // 少了这句，凡是走兜底的题都会在报告里冒出一个假的多余答案
        //（实测第4章：86/87 走题号、1 道走顺序，却报 choice#8/#10/#18 三条多余）。
        const ak = bySeqKey.get(seqKey(g.kind, seqN))
        if (ak !== undefined && !consumed.has(ak)) {
          consumed.add(ak)
          extra.delete(ak)
        }
      } else {
        missing.push(k)
      }
    }
  }
  return { byKey, bySeq, missing, extra: [...extra], matched, matchedBySeq }
}

// ---------------------------------------------------------------------------
// 原文 → 题目实体
// ---------------------------------------------------------------------------

export type SheetQuestionType = 'judge' | 'single' | 'multiple' | 'short'

export interface BuiltQuestion {
  /** 原题号，落库后仍可回到原书定位 */
  no: string
  /** 所属分组标题（题型分组） */
  group: string
  content: string
  options: string[]
  type: SheetQuestionType
  answer: string
  answer_origin: 'original' | 'missing'
  analysis: string
  difficulty: number
  source_detail: string
  needs_review: boolean
  issues: string[]
}

interface Marker {
  letter: string
  start: number
  end: number
}

/**
 * 找选项标记（`A.` / `B、` / `C。` / `D．`）。
 *
 * 只认「字母 + 分隔符」，**不看前一个字符**：教材把四个选项挤成一行时是
 * `A. 1Mb/sB. 10Mb/sC. 100Mb/s`，`B` 前面是拉丁字母 `s`——早期版本要求「前一个字符
 * 是空白或汉字」，于是 8 道题的选择项全被吞进题干（实测 1.1.7 的 09/10/11/13…）。
 * 反过来「主机A和B」这种裸字母没有分隔符，本来就不会命中。
 */
function collectMarkers(text: string): Marker[] {
  const out: Marker[] = []
  const re = /([A-H])\s*[.．、。]\s*/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    // `、`/`。` 这两个分隔符**只在行首或宽间距之后才算选项标记**。
    // 中文教材里 `A、B、C 三站`「4 个字符 A、B、ESC、FLAG」「节点 A、B 之间」遍地都是，
    // 一律当标记会让 `collectRuns` 多出一组假选项：单选题被判成 `multi_blank`（选项清空、
    // 题型降级 short，实测 4 道 CDMA/以太网题），或把后半截选项粘进前一个选项
    // （实测 3.4 的第 17 题、3.7 的第 09 题只剩 2/3 个选项）。
    // 真选项的 `A、` 一定挨着行首或 `A、xxx　　B、yyy` 这种宽间距，裸字母枚举不会。
    const sep = text.slice(m.index, re.lastIndex)
    if (/[、。]/.test(sep) && !atLineOrWideGap(text, m.index)) continue
    out.push({ letter: m[1] ?? '', start: m.index, end: re.lastIndex })
  }
  return out
}

/** 这个位置是不是「行首 / 宽间距之后」（判 `、` `。` 分隔符用）。 */
function atLineOrWideGap(text: string, index: number): boolean {
  if (index === 0) return true
  const before = text.slice(Math.max(0, index - 4), index)
  return /(?:^|[\n\u3000])[ \t]*$/.test(before) || /[ \t]{2,}$/.test(before)
}

/**
 * 把标记切成若干段「A/B/C/D 递增序列」。
 *
 * 正常单选题只有一段；**一题多空**（①②③④ 各配一组选项）会出现多段，
 * 那时不能按「四个选项」处理——硬拆会把 ②③④ 的选项粘进 A。
 */
function collectRuns(markers: Marker[]): Marker[][] {
  const runs: Marker[][] = []
  let cur: Marker[] | null = null
  let expected = 'B'
  const flush = (): void => {
    if (cur && cur.length >= 2) runs.push(cur)
    cur = null
  }
  for (const m of markers) {
    if (m.letter === 'A') {
      flush()
      cur = [m]
      expected = 'B'
      continue
    }
    if (cur && m.letter === expected) {
      cur.push(m)
      expected = String.fromCharCode(expected.charCodeAt(0) + 1)
    }
  }
  flush()
  return runs
}

/**
 * 拆题干与选项。
 *
 * `runs` = 出现了几段独立的 A/B/C 序列。>1 表示这题是**一题多空**。
 */
export function splitOptions(text: string): { stem: string; options: string[]; runs: number } {
  const runs = collectRuns(collectMarkers(text))
  if (runs.length === 0) {
    // 一个标号都没认出来：很可能是 OCR 把选项区压成了一行（`（）.A 域名空问B. 分布式数据库 C. …`）。
    // 这里用与写库路径同一个 `splitInlineOptions` 兜底，判据在那边（整行 ≥40 字 + 含括弧空位
    // + A/B/C 严格连续），保守到不会把「切点误命中某处 A.」的半道题当整题。
    // 放在 splitOptions 内部而不是各调用点，是为了让正则切题和 LLM 切题两条路自动同步。
    const fixed = splitInlineOptions(text)
    if (fixed.options.length >= 2) {
      return { stem: fixed.content, options: fixed.options.map((o) => normalizeOption(o)), runs: 1 }
    }
    return { stem: text.trim(), options: [], runs: 0 }
  }
  if (runs.length > 1) return { stem: text.trim(), options: [], runs: runs.length }

  const run = runs[0]!
  const stemRaw = text.slice(0, run[0]!.start).trim()
  // 图排在选项**后面**时（教材常见：「题干 → A/B/C/D → 图」），最后一个选项会一路吞到图注和
  // 图片行（实测 3.6 第 41 题的 D 选项 = "512m ⟦图：网络拓扑…⟧ ![网络拓扑…](…)"）。
  // 图属于题干不是选项：把这块切出来接到题干末尾。
  const figAt = figureBlockStart(text, run[run.length - 1]!.end)
  const tailEnd = figAt >= 0 ? figAt : text.length
  const options = run.map((m, i) => {
    const end = i + 1 < run.length ? run[i + 1]!.start : tailEnd
    // 选项内部换行按空格收拢：`A. 80ms\nB. ...` 里换行是排版不是语义
    return text.slice(m.end, end).replace(/\s+/g, ' ').trim()
  })
  const stem = figAt >= 0 ? `${stemRaw}\n\n${text.slice(figAt).trim()}`.trim() : stemRaw
  return { stem, options, runs: 1 }
}

/**
 * 从 `from` 之后第一个「配图行」的位置（`⟦图…⟧` / `![…](…)` / `<!-- fig:… -->`）。
 *
 * 只认**行首**：题干正文里出现「图 3.1 所示」不算，必须是独立一行的图注/图片。
 */
function figureBlockStart(text: string, from: number): number {
  const re = /^(?:⟦\s*图[^\n]*⟧|!\[[^\n]*\]\([^)]*\)|<!--\s*fig:[^>]*-->)[ \t]*$/gm
  re.lastIndex = from
  const m = re.exec(text)
  return m ? m.index : -1
}

/** 答案行的「字母部分」与「解析部分」。`B\n计算机网络是…` → letters=B, rest=解析。 */
export function splitChoiceAnswer(raw: string): { letters: string; rest: string } | null {
  const m = raw.match(/^\s*([A-H]{1,4}(?:\s*[、,，和及]\s*[A-H]{1,4})*)[.。]?\s*([\s\S]*)$/)
  if (!m) return null
  const letters = (m[1] ?? '').replace(/\s*[、,，和及]\s*/g, '')
  return { letters, rest: (m[2] ?? '').trim() }
}

/**
 * 多空题答案行的标号：`①`、`(1)`、`1）`，以及 OCR 认不出的 `?`
 *   （真实语料：答案册里的 `⑤` 被打成 `?`，题干里同一个标号又被认成 `③`）。
 */
const BLANK_LABEL = '(?:[\\u2460-\\u2473]|\\(\\s*\\d{1,2}\\s*\\)|\\d{1,2}\\s*[）)]|[?？])'

/** 整行只有「标号 + 字母 + 分隔符」→ 这就是答案行，不是解题过程。 */
const LABELLED_ANSWER_LINE = new RegExp(`^(?:${BLANK_LABEL}\\s*[A-H]\\s*[、,，和及;；]?\\s*)+$`)

/**
 * 多空题的答案：只取答案行**原样保留**（`A、A、A、C` 比 `AAAC` 更能看出第几空选什么），
 * 后面的讲解归解析。
 *
 * 两种写法都要认：
 *   ① 行首一串字母——`A、A、A、C\n在计算机网络中…`
 *   ② 带标号的答案行——`① B、② D、③ C、④ A\n在计算机网络中…`
 * 只认 ① 不认 ② 的后果（实测）：整段八行讲解全被塞进 `answer` 字段，
 * 用户点「查看答案」看到的是一篇文章。
 */
export function splitBlankAnswers(raw: string): { answer: string; rest: string } {
  const lines = raw.split(/\r?\n/)
  const head = (lines[0] ?? '').trim()
  if (LABELLED_ANSWER_LINE.test(head)) {
    return { answer: head, rest: lines.slice(1).join('\n').trim() }
  }
  const m = raw.match(/^\s*([A-H](?:\s*[、,，和及]\s*[A-H])*)\s*([\s\S]*)$/)
  if (!m) return { answer: raw.trim(), rest: '' }
  return { answer: (m[1] ?? '').trim(), rest: (m[2] ?? '').trim() }
}

export interface BuildMeta {
  /** 溯源前缀，如「2027年计算机网络考研复习指导 · 第1章 / 1.1.7 本节习题精选」 */
  source_detail: string
}

/** 剥掉答案册里的 `【解答】`/`【解析】`/`【答案】` 标签——那是对版面的标注，不是答案内容。 */
function stripAnswerLabel(s: string): string {
  return s.replace(/^\s*【\s*(解答|解析|答案|证明)\s*】\s*/, '').trim()
}

function typeOfKind(kind: SheetQuestionKind): SheetQuestionType {
  if (kind === 'choice') return 'single'
  if (kind === 'multiple') return 'multiple'
  if (kind === 'judge') return 'judge'
  return 'short'
}

/**
 * 习题 + 已配对答案 → 题目实体。
 *
 * 这一层**不改写原文**：题干直接取切分结果，选项只做「去掉 A. 前缀 + 收拢换行」。
 * OCR 错字（`千扰`）原样保留并标 `ocr_suspect`——改写题干会让查重认不出同一道题。
 */
export function buildQuestions(sheet: ParsedSheet, binding: AnswerBinding, meta: BuildMeta): BuiltQuestion[] {
  const out: BuiltQuestion[] = []
  // 每题型一个出现序游标，和 bindAnswers 里 bySeq 的口径必须一致
  const ordinals = new Map<string, number>()
  for (const g of sheet.groups) {
    for (const item of g.questions) {
      const issues: string[] = []
      const kindKey = g.kind === 'blank' ? 'short' : g.kind
      const ordinal = (ordinals.get(kindKey) ?? 0) + 1
      ordinals.set(kindKey, ordinal)
      let raw = binding.byKey.get(pairKey(g.kind, item.no))
      if (raw === undefined) {
        // 题号对不上：退回「同题型第 N 道题」的答案。顺序对齐时它才是对的，
        // 所以标 answer_by_order 让人能筛出来复核。
        raw = binding.bySeq.get(seqKey(g.kind, ordinal))
        if (raw !== undefined) issues.push('answer_by_order')
      }
      const { stem, options, runs } = splitOptions(item.text)
      const multiBlank = runs > 1
      let type = typeOfKind(g.kind)
      // 题干/选项/解析都要过一遍规范化：PDF 每 40 字硬断一次，切分时不能抹（那是切分的输入），
      // 但入库前必须合回去——否则题面是 `…交换方\n式是（①）`，解析是一段 40 字折行的文章。
      // 规则做不到的（上标 `10°`、`仅IⅡI`）交给可选的模型润色，不在这里猜。
      let content = normalizeStem(stem)
      let opts = options.map(normalizeOption)
      let answer = ''
      let analysis = ''
      let answerOrigin: 'original' | 'missing' = 'missing'

      if (raw === undefined) {
        issues.push('answer_missing')
      } else if (multiBlank) {
        // 一题多空：整体保留，答案只取行首字母串，不做选项拆分
        content = normalizeStem(item.text.trim())
        opts = []
        type = 'short'
        const b = splitBlankAnswers(raw)
        answer = b.answer
        analysis = normalizeProse(b.rest)
        answerOrigin = 'original'
        issues.push('multi_blank')
      } else if (type === 'single' || type === 'multiple') {
        const parsed = splitChoiceAnswer(raw)
        if (parsed) {
          answer = parsed.letters
          analysis = normalizeProse(parsed.rest)
          answerOrigin = 'original'
          if (type === 'single' && parsed.letters.length > 1) issues.push('multi_answer')
        } else {
          // 答案不是字母（答案册串行 / OCR 错位）：原文留在解析里，别硬塞进 answer
          analysis = normalizeProse(raw.trim())
          issues.push('answer_not_letter')
        }
      } else {
        answer = normalizeProse(stripAnswerLabel(raw))
        answerOrigin = 'original'
      }

      // 选项区被 OCR 压成一行的情况（`（）.A 域名空问B. …`）已在 `splitOptions` 内部
      // 用 `splitInlineOptions` 兜过——正则切题与 LLM 切题都经过它，不必在这里重复。
      // 选项没拆出来时整段原文就是题干（`splitOptions` 在凑不成 A/B/C 序列时原样返回），
      // 这里只补一个「需要人看」的标记。**不要**改成把切点之前的 stem 当题干——
      // 切点常常落在一处误命中的 `A.` 上，那样等于把半道题当整题落库。
      if ((type === 'single' || type === 'multiple') && !multiBlank && opts.length < 2) {
        opts = []
        issues.push('option_parse')
      }
      if (!content.trim()) issues.push('empty_stem')
      // 题干过短或带替换符：多半是切分吃掉了内容
      if (content.replace(/\s/g, '').length < 6) issues.push('short_stem')
      if (/\uFFFD/.test(content)) issues.push('ocr_broken')

      out.push({
        no: item.no,
        group: g.title,
        content,
        options: opts,
        type,
        answer,
        answer_origin: answerOrigin,
        analysis,
        difficulty: 0.6,
        // 题型必须进去：同一节里「单项选择题」和「综合应用题」都从 01 起编号，
        // 只写 `第 01 题` 会让两道不同的题顶着同一个溯源标签（实测 1.1.7 有三对）。
        source_detail: `${meta.source_detail} · ${g.title} 第 ${item.no} 题`,
        needs_review: issues.length > 0,
        issues,
      })
    }
  }
  return out
}
