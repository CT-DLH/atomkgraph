// 题目字段归一化（R23）：让「AI 随便怎么写」都能落到同一套干净的结构上。
//
// 背景（实测数据，2026-10-12）：67 道题里 46 道是选择题，其中 **20 道的 `options` 是空的** ——
// AI 把选项整段写进了 `content`，用**单换行**分隔（`A. xxx\nB. xxx`）。两个后果：
//   ① `options` 字段永远空 → 选项无法参与判分与「对齐」；
//   ② 正文交给 Markdown 渲染时，单换行被按段落规则合并 → A/B/C/D **全挤成一行**。
// 用户的诉求正是这两条（`优化待做.md` 的 1012）。
//
// 归一放在**仓库写入路径**（`QuestionRepository.create` / `update` 一处），
// HTTP PATCH、MCP 工具、CLI、批量 op、导入五条入口共用同一套语义。
//
// 关键取舍：**归一而不是报错**。type 与 options 只决定「怎么展示、能不能自动判分」，
// 格式偏差的最坏后果是显示难看；而直接 400 会让 AI 的一次小偏差**整题写不进去**，比脏更糟。
// （对比 R18 的 `knowledge_type` 选择 400：那个字段决定拆解树的形状，后果不可逆，所以严格。）

import { normalizeSubScore, type QuestionAnalysis, type QuestionType, type SubQuestion } from '@atomkgraph/shared'
import { contentHash } from './db/util.js'

/** 题型只有这 4 个合法值（与 `@atomkgraph/shared` 的 `QuestionType` 一致）。 */
export const QUESTION_TYPES: readonly QuestionType[] = ['judge', 'single', 'multiple', 'short']

/**
 * 别名 → 合法题型。
 *
 * 库里真实出现过的脏值（实测）：`choice` / `single_choice` / `essay` / `fill_blank` /
 * `calculation` / `matching` / `proof`。它们都没有判分意义上的独立地位：
 * - `choice` / `single_choice` = 单选
 * - `essay` / `fill_blank` / `calculation` / `proof` / `matching` = **不可自动判分** → `short`
 *   （`short` 的语义就是「只记录作答、不自动判分」，见 `QuestionPanel` 的 `autoGradable`）
 */
const TYPE_ALIASES: Record<string, QuestionType> = {
  judge: 'judge',
  tf: 'judge',
  true_false: 'judge',
  truefalse: 'judge',
  judgement: 'judge',
  judgment: 'judge',
  boolean: 'judge',

  single: 'single',
  choice: 'single',
  single_choice: 'single',
  singlechoice: 'single',
  radio: 'single',
  select: 'single',

  multiple: 'multiple',
  multi: 'multiple',
  multi_choice: 'multiple',
  multichoice: 'multiple',
  checkbox: 'multiple',
  select_multiple: 'multiple',

  short: 'short',
  essay: 'short',
  subjective: 'short',
  fill_blank: 'short',
  fillblank: 'short',
  fill: 'short',
  blank: 'short',
  calculation: 'short',
  calculate: 'short',
  calc: 'short',
  compute: 'short',
  proof: 'short',
  prove: 'short',
  matching: 'short',
  match: 'short',
  answer: 'short',
  qa: 'short',
  open: 'short',
}

/**
 * 题型归一。无法识别一律落到 `short`：
 * 「不知道是什么题」与「简答/计算题」在系统里的处理**完全一致**（都不自动判分），
 * 所以这是最安全的兜底——不会把一道多选题误判成可自动判分。
 */
export function normalizeQuestionType(raw: unknown, fallback: QuestionType = 'short'): QuestionType {
  if (typeof raw !== 'string') return fallback
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[\s\-/]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return TYPE_ALIASES[key] ?? fallback
}

/**
 * 选项行首的标号前缀：`A.` / `A、` / `A)` / `A）` / `（A）` / `A:` / `A．`（全角点），
 * 以及 markdown 列表符（`- ` / `1. `）叠在前面的情况。
 *
 * 剥离它是为了让**数据库里的选项是纯内容**：前端渲染时会自己补 `A` / `B` 字母块
 * （`QuestionPanel` 的 `LETTERS[i]`），若库里已带 `A.`，界面上就会出现「A A. xxx」。
 */
const OPTION_PREFIX_RE =
  /^\s*(?:[-*+]\s+|\d+[.、)]\s+)?(?:[（(]\s*[A-Ha-h]\s*[)）]|[A-Ha-h]\s*[)）.、,，:：.．])\s*/

/**
 * 该行是否是选项行；是则返回其字母序号（A→0、B→1…），否则 -1。
 *
 * 只看**行首**标号，不认正文中间出现的「见 A. 节」这类引用——宁可漏剥，不可误剥。
 */
function optionLetterIndex(line: string): number {
  const m =
    /^\s*(?:[-*+]\s+|\d+[.、)]\s+)?(?:[（(]\s*([A-Ha-h])\s*[)）]|([A-Ha-h])\s*[)）.、,，:：.．])/.exec(
      line,
    )
  if (!m) return -1
  const letter = (m[1] ?? m[2] ?? '').toUpperCase()
  return letter ? letter.charCodeAt(0) - 65 : -1
}

/** 剥掉行首标号，返回纯选项内容（无标号则原样返回，只是 trim）。 */
export function stripOptionPrefix(line: string): string {
  return line.replace(OPTION_PREFIX_RE, '').trim()
}

/**
 * 选项数组归一：
 * - 非数组 / 元素非字符串 → 丢弃（不让脏数据把整题渲染搞崩）
 * - 每项 trim、剥掉遗留的 `A.` 标号
 * - 元素内含换行的按行展开（AI 常把多个选项塞进数组的一个元素里）
 * - 去空项
 *
 * 幂等：对已归一的数据再跑一次结果不变（没有标号可剥、没有空项可去）。
 */
export function normalizeOptions(raw: unknown): string[] {
  let arr: unknown = raw
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(arr)) return []
  const out: string[] = []
  for (const item of arr) {
    if (item === null || item === undefined) continue
    for (const line of String(item).split('\n')) {
      const t = stripOptionPrefix(line)
      if (t) out.push(t)
    }
  }
  return out
}

/**
 * 把「一行里塞了多个选项」的题干**先拆成多行**。
 *
 * 实测形态：AI 有时不用换行而用**双空格**分隔选项 ——
 * `A. 进程的基本状态  B. 进程控制块  C. 多道程序设计  D. 进程的优先权`
 * 这种在 Markdown 里就是一行，按行剥离必然识别不出（残留过 10 道）。
 *
 * 触发条件刻意收紧：**标号前面必须是行首或 ≥2 个空白**。
 * 单空格的 `题干提到 A. 甲和 B. 乙两种` 不动 —— 那是正文里的引用，不是选项列表。
 */
function explodeOptionLines(content: string): string {
  const MARK_RE = /(^|[ \t]{2,})(?:[（(]\s*([A-Ha-h])\s*[)）]|([A-Ha-h])\s*[)）.、,，:：.．])\s*/g
  return content
    .split('\n')
    .map((line) => {
      const marks: Array<{ at: number; idx: number }> = []
      MARK_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = MARK_RE.exec(line)) !== null) {
        const letter = (m[2] ?? m[3] ?? '').toUpperCase()
        marks.push({ at: m.index + (m[1] ?? '').length, idx: letter.charCodeAt(0) - 65 })
      }
      if (marks.length < 2) return explodeTightOptions(line)
      // 必须从 A 起严格连续，否则不拆（正文里的零散编号）
      for (let i = 0; i < marks.length; i++) if (marks[i]!.idx !== i) return line
      const parts: string[] = []
      for (let i = 0; i < marks.length; i++) {
        const end = i + 1 < marks.length ? marks[i + 1]!.at : line.length
        parts.push(line.slice(marks[i]!.at, end).trim())
      }
      const head = line.slice(0, marks[0]!.at).trim()
      return (head ? `${head}\n` : '') + parts.join('\n')
    })
    .join('\n')
}

/**
 * 「紧贴型」选项拆分：`（）.A 域名空问B. 分布式数据库 C. 域名服务器D.从内部 IP…`
 *
 * 上面的 `MARK_RE` 要求标记前是**行首或两个以上空格**（用来排除正文里的零散编号）。
 * 但 OCR 常把 A/B/C/D 紧贴在前一项末尾（`空问B.`），或写成 `.A `（点在前、字母后是空格）。
 * 第 6 章 6.2.4 因此有 6 道单选题的选项整段留在题干里（实测 2026-12-07），题面不可读。
 *
 * 判据刻意收窄到「几乎只有选项区才满足」：
 *   1. 整行 ≥40 字且含**括弧空位**（`（）` / `（ ）` / `( )`）——选择题的标志，
 *      两者缺一就不动（`设 A. 1 B. 2 C. 3，则结果是（ ）` 这类短句会因此被排除）；
 *   2. 从 A 起、字母严格连续，且**至少 3 个**；
 *   3. 标记前不能是 ASCII 字母数字（排除 `IB.` 这类缩写）；
 *   4. 相邻标记之间至少 4 个字符（排除 `A.B.C.` 这种空洞编号）。
 * 标号允许「字母 + 标点」或「字母 + 空白」两种形态（真实数据两种都有）。
 */
function explodeTightOptions(line: string): string {
  if (line.length < 40) return line
  if (!/[（(]\s*[）)]/.test(line)) return line
  const TIGHT_RE = /(?<![A-Za-z0-9])([A-Ha-h])\s*(?:[.．。、，,)）]|\s)/g
  const marks: Array<{ at: number; idx: number }> = []
  let m: RegExpExecArray | null
  while ((m = TIGHT_RE.exec(line)) !== null) {
    marks.push({ at: m.index, idx: (m[1] ?? '').toUpperCase().charCodeAt(0) - 65 })
  }
  if (marks.length < 3) return line
  for (let i = 0; i < marks.length; i++) if (marks[i]!.idx !== i) return line
  for (let i = 1; i < marks.length; i++) if (marks[i]!.at - marks[i - 1]!.at < 4) return line
  const parts: string[] = []
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1]!.at : line.length
    const raw = line.slice(marks[i]!.at, end).trim()
    // 统一重写成 `A. 内容`：下游 `optionLetterIndex` 只认「字母 + 标点」，
    // 而这一行的 A 常常是「字母 + 空格」（`.A 域名空问`），原样交给它会被当成正文，
    // 结果拆分等于没发生（实测：改完 explode 仍然 options=[]）。
    const body = raw.replace(/^[A-Ha-h]\s*(?:[.．。、，,)）]|\s)\s*/, '').trim()
    parts.push(`${String.fromCharCode(65 + i)}. ${body}`)
  }
  const head = line.slice(0, marks[0]!.at).trim()
  return (head ? `${head}\n` : '') + parts.join('\n')
}

/**
 * 从题干中剥离**内嵌选项**（AI 最常犯的格式错误）。
 *
 * 严格到刻意保守，因为剥离会**改写正文**（不可逆）：
 * 1. 必须**从 A 开始**，且字母**严格连续**（A→B→C…）—— 断一个就停止收集；
 * 2. 至少 2 个才算选项（单行 `A.` 更可能是正文里的编号）；
 * 3. 收集期间允许**空行**（Markdown 里选项之间加空行很常见）；
 * 4. 断开之后若**又出现**行首字母标号（跳字母、大小写混排、正文中段的编号行），
 *    直接**整体放弃**——不剥离比剥错更安全；
 * 5. 支持「一行多选项」（双空格分隔）——先按标号拆行再走上面几条。
 *
 * 与前端 `QuestionPanel.splitInlineOptions` 同一套语义：读取时兜底、写入时落库，
 * 两边都归一才不会出现「界面看着对、库里仍脏」的错位。
 */
export function splitInlineOptions(content: string): { content: string; options: string[] } {
  const src = String(content ?? '')
  const first = splitInlineOptionsOnce(src)
  if (first.options.length >= 2) return first
  // OCR 常在选项中间断行：`…分布式数据库\nC. 域名服务器D.…`。逐行判断会因为
  // 「第一行只有 A/B、第二行以 C 开头」而整段放弃（第 6 章实测 6 道题）。
  // 换行在这里只是排版，压平成空格后重试一次；仍然拆不出就用原结果。
  if (!src.includes('\n')) return first
  const flat = src.replace(/\s*\n\s*/g, ' ')
  const second = splitInlineOptionsOnce(flat)
  return second.options.length >= 2 ? second : first
}

function splitInlineOptionsOnce(content: string): { content: string; options: string[] } {
  const src = String(content ?? '')
  const lines = explodeOptionLines(src).split('\n')
  const opts: string[] = []
  const stem: string[] = []
  let expected = 0
  let collecting = false
  let closed = false
  for (const line of lines) {
    if (closed) {
      // 断开后又有行首标号 → 这不是一段规整的选项区，放弃剥离
      if (optionLetterIndex(line) >= 0) return { content: src, options: [] }
      stem.push(line)
      continue
    }
    if (collecting) {
      if (line.trim().length === 0) continue // 选项间空行：忽略，不算断开
      const idx = optionLetterIndex(line)
      if (idx === expected) {
        opts.push(stripOptionPrefix(line))
        expected++
        continue
      }
      // 断开。断开行**本身**就是标号行（跳字母 A、B、D / 大小写混排）→ 整段不规整，放弃；
      // 否则只是「选项区结束、后面是正文」，正常收尾。
      if (idx >= 0) return { content: src, options: [] }
      collecting = false
      closed = true
      stem.push(line)
      continue
    }
    // 未开始收集：只有恰好是 A 才认为选项区从这里开始
    if (expected === 0 && optionLetterIndex(line) === 0) {
      collecting = true
      opts.push(stripOptionPrefix(line))
      expected = 1
      continue
    }
    stem.push(line)
  }
  if (opts.length >= 2) return { content: stem.join('\n').trim(), options: opts }
  return { content: src, options: [] }
}

/**
 * 题目三个「互相影响」的字段整体归一：题型 / 题干 / 选项。
 *
 * 为什么要一起做：内嵌选项剥离**同时**改动 content 与 options，
 * 分批处理必然出现「有一半新一半旧」的中间态（例如 type 已收敛成 single，
 * 但 options 仍是空、选项还赖在 content 里）。
 */
export function normalizeQuestionFields(
  input: {
    type?: unknown
    content?: string
    options?: unknown
  },
  opts: {
    /**
     * 是否允许从题干里**搬**选项（默认允许）。
     *
     * `update` 只在本次**显式传了 content / options** 时打开它：
     * 正文改动不可逆，不该因为「只想改个题型」就顺手重写题干。
     */
    extractInline?: boolean
  } = {},
): { type: QuestionType; content: string; options: string[] } {
  const type = normalizeQuestionType(input.type)
  const content = input.content ?? ''
  const options = normalizeOptions(input.options)
  const extractInline = opts.extractInline ?? true
  // 只有选择题才可能有选项；判断题的「对/错」一般写在 answer 里，但若 AI 写成
  // 「A. 对 / B. 错」也一并接住（剥离本身无副作用：识别不出就不动）。
  const choiceLike = type === 'single' || type === 'multiple' || type === 'judge'
  if (extractInline && choiceLike) {
    const split = splitInlineOptions(content)
    if (split.options.length > 0) {
      // 情形一：`options` 空、选项全赖在题干里（实测 20 道）→ 直接搬。
      if (options.length === 0) return { type, content: split.content, options: split.options }
      // 情形二：`options` 已存在、题干里**又**抄了一份（实测 22 道）→
      // 只有「剥离结果与已有选项逐项一致」才敢删题干里那几行，
      // 不一致说明两边内容不同，删哪边都是猜——保守不动，留给人工/AI 决定。
      if (sameList(split.options, options)) {
        return { type, content: split.content, options }
      }
    }
  }
  return { type, content, options }
}

/** 逐项比较两个字符串数组（选项顺序即 A/B/C，顺序不能乱）。 */
function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/**
 * 归一化多解析数组（一题多解）。
 *
 * 宽容处理：非数组 / 元素结构不对 / JSON 坏掉 → 一律当空数组，
 * 不让一条脏数据把整道题渲染搞崩（与 `parseJsonArray` 同思路）；
 * 元素间只保留 title/content 两个字符串字段，丢弃未知键。
 *
 * 从 `question-repo.ts` 迁到这里的理由：R29 的小问内部也要复用同一套规则
 * （`sub_questions[i].analyses`），两处各写一份必然会漂。
 */
export function normalizeAnalyses(raw: unknown): QuestionAnalysis[] {
  let arr: unknown = raw
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(arr)) return []
  return arr
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    .map((x) => ({
      title: typeof x.title === 'string' ? x.title : '',
      content: typeof x.content === 'string' ? x.content : '',
    }))
    .filter((a) => a.title.trim().length > 0 || a.content.trim().length > 0)
}

/**
 * 归一化一题多问的各小问（R29）。
 *
 * 与 R23 的「内嵌选项剥离」刻意不同：**这里不做任何自动拆分**。
 * 题干里的 `(1)` 完全可能是普通编号或正文引用，自动拆会误伤且不可逆
 * （R23 的教训：自动搬运必须极其保守）。**只接受显式结构化输入**，
 * 归一的范围限于「剔脏、去空、补默认」这三件不会改写语义的事：
 *
 * - 非数组 / JSON 坏掉 → `[]`（脏数据不该让整题渲染崩）
 * - 元素是字符串 → 当成「只有提问内容的小问」（AI 常这么写）
 * - `content` 去空白后为空 → **丢弃**（一个没有提问的小问，留下的唯一效果是空壳）
 * - `type` 写了才归一（不写就不声明，前端只看有没有 `options`）
 * - 未知键丢弃，四个文本字段非空才保留（存出来的 JSON 更小、往返稳定）
 * - `label` 冲突 → **整组按顺序重编** `(1)`、`(2)`…
 *
 * 幂等：对已归一的数据再跑一次结果不变（见上面每条）。
 */
export function normalizeSubQuestions(raw: unknown): SubQuestion[] {
  let arr: unknown = raw
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(arr)) return []

  const items: SubQuestion[] = []
  for (const item of arr) {
    if (typeof item === 'string') {
      const content = item.trim()
      if (content) items.push({ label: '', content })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const x = item as Record<string, unknown>
    const content = typeof x.content === 'string' ? x.content : ''
    if (!content.trim()) continue

    const sq: SubQuestion = {
      label: typeof x.label === 'string' ? x.label.trim() : '',
      content,
    }
    // type 只在**显式写了**的情况下归一：默认成 'short' 会替调用方断言「这问不可判分」，
    // 而实际可能是一道给了选项的单选题——那属于凭空改写语义。
    if (typeof x.type === 'string' && x.type.trim()) sq.type = normalizeQuestionType(x.type)
    const options = normalizeOptions(x.options)
    if (options.length > 0) sq.options = options
    if (typeof x.answer === 'string' && x.answer.trim()) sq.answer = x.answer
    // R41：小问分值。只接受正数（含正数字符串，AI 常把数字写成 "5"）。
    // 0 / 负数 / NaN 一律**丢弃而非保留**——一个 0 分小问会让满分虚低，
    // 折算时把手写的分值口径整个带偏（见 shared/subquestions.ts 的说明）。
    const score = normalizeSubScore(x.score)
    if (score !== undefined) sq.score = score
    if (typeof x.analysis === 'string' && x.analysis.trim()) sq.analysis = x.analysis
    const analyses = normalizeAnalyses(x.analyses)
    if (analyses.length > 0) sq.analyses = analyses
    items.push(sq)
  }

  // label 去重。判据是**显示后的标签**（空 label 按位置补 `(1)` `(2)`…），
  // 否则 `['', '(1)']` 这种「一个没写、一个写了 (1)」在界面上就是两个 (1)。
  // 冲突时**整组重编**：只改冲突的那几个会在「(1) 与已存在的 (1)」之间来回打架、不幂等；
  // 整组重编一定无冲突，且对已经规整编号的列表是恒等变换。
  const shown = items.map((sq, i) => sq.label || `(${i + 1})`)
  if (new Set(shown).size !== shown.length) {
    items.forEach((sq, i) => {
      sq.label = `(${i + 1})`
    })
  }
  return items
}

/**
 * 整题指纹（R27）：题干 + 选项 + 答案 一起算 hash。
 *
 * 旧口径 `contentHash(content)` **只含题干**，后果：题干相同、选项/答案不同的两道题
 * 指纹完全一样 —— 用于「查重」时会把变体题误判为重复（R12 点名的坑）。
 *
 * 口径设计：
 * - 三段用 `\u0000`（NUL）分隔。NUL 不可能出现在正常文本里，
 *   所以 `["a","b"]` 与 `"a\nb"` 这类「拼接歧义」不会撞指纹。
 * - 选项在**归一之后**参与（已剥 `A.` 前缀、已 trim），
 *   否则「A. foo」与「foo」会被当成两道题。
 * - 答案同样归一（trim + 转大写）：`b` 与 `B` 是同一个答案。
 * - 仍走 `contentHash`，即**空白归一化**依然生效（换行/多空格不影响指纹）。
 *
 * 注意：这**只**用于题库查重/去重。知识点那边的 hash 口径
 * （`title + '\n' + content`）是另一套，别混用。
 */
export function questionFingerprint(input: {
  content: string
  options?: string[]
  answer?: string
}): string {
  const content = input.content ?? ''
  const options = (input.options ?? []).join('\u0000')
  const answer = (input.answer ?? '').trim().toUpperCase()
  return contentHash(`${content}\u0000${options}\u0000${answer}`)
}

/**
 * 题干骨架（R39）：把**数字**抹成占位符后再归一，用来召回「疑似同一道题」的候选。
 *
 * 为什么需要它——`questionFingerprint` 是逐字判据，对两件事无能为力：
 *   ① 同一道题两次 OCR / 两次抽题，标点与 LaTeX 写法会变（`\dfrac` / `\frac`），指纹分叉；
 *   ② 数学题改一个数字就是**另一道题**，但向量距离几乎不动（实测 0.0124，而不同题最小 0.2583）。
 * 骨架把 ①抹平、把 ②显形：数字一变骨架就变，正好把「变式」和「重复」分开。
 *
 * **骨架相同不等于重复**：`f(x)=3x²−2` 与 `f(x)=5x²−2` 骨架完全一样，但它们是两道题。
 * 所以骨架只负责召回候选，最终由模型看完整题干判定（见 `ingest/dedupe.ts`）。
 * 这一点和 `questionFingerprint`（相同即确定重复）有本质区别，别混用。
 *
 * 返回归一化后的**字符串**而不是 hash：召回要按等值匹配，调试时要能一眼看出差在哪。
 * 题干长度通常在几百字内，SQLite 的索引对长文本没有压力。
 *
 * **规则版本 `SKELETON_RULE_VERSION`**：骨架存在 `question.content_skeleton` 里，
 * 改规则就等于让全库骨架失效（老值还在列里、非空，回填判据看不见它）。
 * 所以每次改这里都要 +1，迁移会按版本重算全库。
 */
export const SKELETON_RULE_VERSION = 4

export function questionSkeleton(content: string): string {
  return (
    (content ?? '')
      .replace(/\\[dt]frac\b/g, '\\frac') // \dfrac \tfrac 与 \frac 是同一条命令的不同写法
      .replace(/\\leqslant\b/g, '\\le')
      .replace(/\\geqslant\b/g, '\\ge')
      // \limits / \nolimits 是纯排版指令：`\iint\limits_{D}` 与 `\iint_D` 是同一个积分
      // （实测两次 OCR 对同一道题给出这两种写法，骨架第 7 个字就分叉，直接漏召回）
      .replace(/\\(?:left|right|displaystyle|limits|nolimits)(?![A-Za-z])/g, '')
      // 花括号只表达「这一组是一个整体」：`x^{2}` 与 `x^2`、`\frac{1}{2}` 与 `\frac12` 等价。
      // **必须先于数字替换**：否则 `\frac{1}{2}` → `\frac§§` 而 `\frac12` → `\frac§`，
      // 同一条公式两种骨架。删花括号会带来误召回（`\frac{1}{2x}` 与 `\frac12x` 撞键），
      // 但召回只决定「喂给模型看什么」，判重由模型负责——漏召回的代价（一道题重复入库）大得多。
      .replace(/[{}]/g, '')
      .replace(/\d+(?:\.\d+)?/g, '§') // 小数整体替换，否则 1.5 会变成 §.§
      .replace(/\$/g, '')
      .replace(/[，,。．.、;；:：!！?？【】[\]"'“”‘’…—]/g, '')
      .replace(/（/g, '(') // 括号有优先级含义，只能统一不能删
      .replace(/）/g, ')')
      .replace(/[\s\u3000]+/g, '')
  )
}
