// L1.5 结构层（docs/15 §五之二）：ParsedDocument → 按题装配好的 Segment[]
//
// 为什么要有这一层：L1 把 PDF 压成一条 markdown 流，题号、题干、选项、解答区、图、页眉
// 全靠下游模型在「一整块 2600 字」里自己分辨。实测代价（第 17 届数学 A 类 11 页）：
//   真卷 6 道大题抽出 12 条，其中 ≥5 条是「（接上题证明）」这类**解答续文**被当成新题。
// 抽题提示词里写「不要把解答当新题」不解决问题——**它看到的是一整块没有边界的文本**。
//
// 这一层只做一件事：**给每一行标一个身份**。切点由代码按行号执行，模型不输出任何正文，
// 所以它不可能改写原文（改一个字都对不上行号），产物可复现、可 diff、可缓存。
//
// 三个必须由代码守的边界（模型实测都会犯）：
//   1. 覆盖：整页的每一行都必须落在某个块里。模型漏标一段 = 那段正文静默消失，
//      比标错更难查。空隙按「未覆盖字符数」记账并报 problem，绝不悄悄并入上一题。
//   2. 题号：`stem` 必须带题号，`cont` 必须不带。这一条区分了「新题」和「跨页续文」，
//      是整层的价值所在；模型给了矛盾的组合就按「有题号=新题」纠正并记账。
//   3. 解答：`solution` 只能挂到已有题目上，绝不新建题目。答案册页（page_role=answers）
//      的题号对不上时不许顺手套到上一题——那是「张冠李戴」的来源，只记账不落。

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { chatDetailed, LLMError, loadConfig, type LLMConfig } from '../llm/client.js'
import { withTransientRetry } from '../llm/retry.js'
import { repairJsonText, salvageJsonObjects } from '../llm/json-repair.js'
import { defaultCacheDir, type ParsedDocument } from './parse.js'
import type { Segment } from './segment.js'

/**
 * 版式规则的版本号。**改提示词或改块类型语义就必须 +1**，否则旧缓存会把新规则挡在门外，
 * 表现是「改完没效果」——与 SKELETON_RULE_VERSION 同一个坑。
 *
 * v2：输出从「单页 `{page_role,blocks}`」改成「多页 `{pages:[…]}`」（按组调用）。
 * 格式变了就是语义变了，旧缓存必须作废，不能靠「解析时兼容一下」糊过去。
 *
 * v3：覆盖不全的页不再写缓存。v2 的缓存里可能躺着「盖不住但判成功」的页，
 * 重跑会直接命中、一次调用都不发——版本号是唯一能保证它们被重算的东西。
 */
export const LAYOUT_VERSION = 3

export type BlockKind =
  | 'title' // 卷头大标题
  | 'instruction' // 考试说明 / 注意事项 / 分值说明
  | 'section' // 大题标题（一、填空题…）
  | 'stem' // 一道新题的开头，必须带题号
  | 'cont' // 上一题在本页继续，必须不带题号
  | 'options' // 选择题选项区
  | 'solution' // 解答 / 证明 / 答案 / 解析
  | 'figure' // 图、图注、图像占位
  | 'table' // 表格
  | 'page_chrome' // 页眉页脚、页码、密封线、姓名学号栏
  | 'other' // 归不了类的（占位符、乱码）

export const BLOCK_KINDS: BlockKind[] = [
  'title',
  'instruction',
  'section',
  'stem',
  'cont',
  'options',
  'solution',
  'figure',
  'table',
  'page_chrome',
  'other',
]

export type PageRole = 'questions' | 'answers' | 'mixed' | 'cover' | 'blank'

export interface LayoutBlock {
  kind: BlockKind
  /** 1-based 行号，含 */
  from: number
  /** 1-based 行号，含 */
  to: number
  /** 原卷题号（原样）。只有 stem（有时 solution）会有 */
  no?: string
  /** 图注 / 图片说明（figure 才有） */
  note?: string
}

export interface PageLayout {
  /** 1-based */
  page: number
  role: PageRole
  blocks: LayoutBlock[]
  /** 这一页上代码发现的问题（行号越界、题号矛盾、覆盖缺口…） */
  problems: string[]
  /** 没被任何块覆盖的非空字符数。模型漏标时靠它暴露 */
  uncovered: number
}

export interface LayoutResult {
  pages: PageLayout[]
  problems: string[]
  /**
   * 所有「有文本的页」都拿到了版式。
   *
   * 调用方必须看这个字段：只要有一页没分析成，装配时那一页的正文就会整段消失
   * （`assembleQuestions` 跳过没有块的页），而且结果看起来完全正常。
   */
  complete: boolean
  stats: {
    pages: number
    blocks: number
    llm_calls: number
    cached: number
    /** 所有页未覆盖字符总数 */
    uncovered: number
  }
}

const LAYOUT_SYSTEM_PROMPT = `你是试卷版式分析器。输入是**若干页**试卷的逐行文本，每页以「=== 第 N 页 ===」开头，
每行开头有 [行号]（**每页的行号各从 1 开始**）。
你的任务只有一个：把每一页切成结构块，输出每块的行号范围。**不要输出任何正文内容。**

块类型（kind）：
- title       卷头大标题（含「第 X 届全国大学生数学竞赛」这类）
- instruction 考试说明、注意事项、分值说明（如「本试卷共 6 题，满分 100 分」「将答案写在答题纸上」）
- section     大题标题（如「一、填空题（本题共 5 小题，每小题 6 分）」「二、解答题」）
- stem        **一道新题的开头**，必须带题号（见铁律 2）
- cont        上一题在本页继续（跨页续文、或同页里没有题号的下半段），**必须不带题号**
- options     选择题的选项区（A. B. C. D. …）
- solution    解答 / 证明 / 答案 / 解析 / 评分标准
- figure      图、图注、图像占位（如「⟦图1：…⟧」「图 2」）
- table       表格
- page_chrome 页眉页脚、页码、密封线、装订线、姓名/学号/准考证号栏
- other       确实归不了类的（占位符、乱码行）

【铁律 1：行号必须连续覆盖整页】
每一页的第一块从第 1 行开始，最后一块到该页最后一行的行号结束；块与块首尾相接，
**不允许留空隙、不允许重叠、不允许跨页**（一页的块只能引用该页的行号）。
宁可把一行归到相邻块里，也不许让它消失。

【铁律 2：有题号才是新题】
- stem 的 no 必须填**原样照抄**的题号：「1」「二」「3」「第 4 题」都行，不要换算、不要补全。
- 没有题号的行只能是 cont / options / solution / figure / table，**不能是 stem**。
- 一道题跨页时，下一页开头的续文是 cont，不是新 stem。判断依据就是「有没有题号」。
- 小问标号（(1)(2)(3)、①②）**不是新题**，不要据此开新的 stem。

【铁律 3：解答永远不是题】
解答区里的每一行都是 solution，哪怕它很长、哪怕它里面又有 (1)(2)、哪怕它读起来像一道完整的题。
典型的解答开头：「解：」「证明：」「【解析】」「（参考解析）」「由题意得」。

【铁律 4：拿不准时的默认值】
- 拿不准 stem / cont → 看有没有题号，有就 stem。
- 拿不准 instruction / page_chrome → 选 instruction。
- 拿不准 solution / other → 选 solution（保持内容，不要丢）。

【page_role】
- questions 本页是试题；answers 本页是答案/解析；mixed 两者都有；
- cover 封面/目录/考试须知；blank 基本空白。

【输出格式】严格输出 JSON，不要解释文字、不要代码围栏。**输入几页就输出几页**，
page 字段填该页的页码（就是每页开头那个 N）：
{"pages":[{"page":1,"page_role":"questions","blocks":[{"kind":"title","from":1,"to":2},{"kind":"stem","from":3,"to":9,"no":"1"}]}]}
figure 块可加 "note":"图注原文"。`

export interface LayoutOptions {
  cfg?: LLMConfig
  maxTokens?: number
  /**
   * **一次调用**的超时。默认 300s。
   *
   * 一开始给 120s（「一页才几百字」）→ p1/p3 双双超时；抬到 240s 仍然被 3 页
   * 各自一调撞穿（实测 481s 里只有 1 页成功）。真正的病根不是超时值，是**按页调用**：
   * 这个端点的延迟跟输入长度几乎无关（一页 110–180s，三页一起 169s）。
   * 改成按组调用后，一次调用覆盖 3–4 页，超时的意义变成「这一组彻底没救」。
   */
  timeoutMs?: number
  chat?: typeof chatDetailed
  cacheDir?: string
  useCache?: boolean
  /** 并发**调用组数**，默认 2。每组 3–4 页，2 组并行足够，再多容易撞限流 */
  concurrency?: number
  /** 一次调用最多几页，默认 4。见 timeoutMs 注释：这是延迟与覆盖率的折中 */
  pagesPerCall?: number
  /** 一次调用的字符预算，默认 8000（超了就拆组，单页超预算仍独占一组） */
  charsPerCall?: number
  /**
   * 只分析这几页（1-based）。探针/试点用：给定后 `complete` 也只针对这些页，
   * 其余页在结果里根本不出现——调用方别拿它当「整份都分析过了」。
   */
  onlyPages?: number[]
  onRetry?: (info: { page: number; attempt: number; kind: string; delayMs: number }) => void
}

/** 分页缓存的目录：与 parse 的缓存放同一棵树，便于一起清理。 */
export function layoutCacheDir(base = defaultCacheDir()): string {
  return join(base, '..', 'layout')
}

function shownLines(text: string): Array<{ no: number; text: string }> {
  const out: Array<{ no: number; text: string }> = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const t = (lines[i] ?? '').trim()
    if (!t) continue
    out.push({ no: i + 1, text: t })
  }
  return out
}

function buildUserPrompt(pages: Array<{ page: number; text: string }>): string {
  const parts: string[] = []
  for (const p of pages) {
    const lines = shownLines(p.text)
    parts.push(`=== 第 ${p.page} 页（${lines.length} 行有内容）===\n${lines.map((l) => `[${l.no}] ${l.text}`).join('\n')}`)
  }
  return `共 ${pages.length} 页。行号即每行开头的方括号数字，**每页各从 1 开始**。\n\n${parts.join('\n\n')}`
}

const KIND_SET = new Set<string>(BLOCK_KINDS)

/**
 * 把模型的输出归一成块列表，并做**代码侧纠错**。
 *
 * 所有纠错都记账（push 进 problems），不静默：这一层的价值就在于「错在哪一行」说得清。
 */
export function normalizePageLayout(
  raw: unknown,
  page: number,
  lineCount: number,
  text: string,
): PageLayout {
  const problems: string[] = []
  const obj = (raw ?? {}) as Record<string, unknown>
  const roleRaw = typeof obj.page_role === 'string' ? obj.page_role : ''
  const role: PageRole = (['questions', 'answers', 'mixed', 'cover', 'blank'] as const).includes(
    roleRaw as PageRole,
  )
    ? (roleRaw as PageRole)
    : 'questions'

  const arr = Array.isArray(obj.blocks) ? obj.blocks : []
  const blocks: LayoutBlock[] = []
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const b = item as Record<string, unknown>
    const kind = typeof b.kind === 'string' ? b.kind : ''
    if (!KIND_SET.has(kind)) {
      problems.push(`未知块类型「${kind}」，已按 other 处理`)
    }
    let from = Number(b.from)
    let to = Number(b.to)
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      problems.push(`块 ${kind} 缺行号，已丢弃`)
      continue
    }
    from = Math.max(1, Math.round(from))
    to = Math.min(lineCount, Math.round(to))
    if (to < from) {
      problems.push(`块 ${kind} 行号倒置（${from}→${to}），已丢弃`)
      continue
    }
    const block: LayoutBlock = {
      kind: (KIND_SET.has(kind) ? kind : 'other') as BlockKind,
      from,
      to,
    }
    const no = typeof b.no === 'string' ? b.no.trim() : typeof b.no === 'number' ? String(b.no) : ''
    if (no) block.no = no
    const note = typeof b.note === 'string' ? b.note.trim() : ''
    if (note) block.note = note
    blocks.push(block)
  }

  blocks.sort((a, b) => a.from - b.from || a.to - b.to)

  // 铁律 2 的代码侧兜底：stem 没题号 → 只有当上一块是 stem/cont 时才降级成 cont，
  // 否则保留 stem 但记账（宁可多一道无号题让人看见，也不要把它并进上一题里消失）。
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!
    if (b.kind === 'stem' && !b.no) {
      const prev = blocks[i - 1]
      if (prev && (prev.kind === 'stem' || prev.kind === 'cont')) {
        b.kind = 'cont'
        problems.push(`第 ${b.from} 行标成 stem 却没有题号，已按 cont 并入上一题`)
      } else {
        problems.push(`第 ${b.from} 行标成 stem 却没有题号（前面没有可接的题）`)
      }
    }
    if (b.kind === 'cont' && b.no) {
      // 有题号就是新题：cont 带号几乎一定是模型想表达「这是下一页的第 3 题」
      b.kind = 'stem'
      problems.push(`第 ${b.from} 行标成 cont 却带题号「${b.no}」，已按新题处理`)
    }
  }

  // 覆盖检查：按非空行逐行判定归属，空隙记账（不自动并进任何块）
  const rawLines = text.split('\n')
  const covered = new Set<number>()
  for (const b of blocks) for (let i = b.from; i <= b.to; i++) covered.add(i)
  let uncovered = 0
  let gapFrom = -1
  let gapTo = -1
  for (let i = 1; i <= rawLines.length; i++) {
    const line = rawLines[i - 1] ?? ''
    if (!line.trim()) continue
    if (covered.has(i)) {
      if (gapFrom > 0) {
        problems.push(`第 ${gapFrom}–${gapTo} 行没有任何块覆盖`)
        gapFrom = -1
      }
      continue
    }
    uncovered += line.trim().length
    if (gapFrom < 0) gapFrom = i
    gapTo = i
  }
  if (gapFrom > 0) problems.push(`第 ${gapFrom}–${gapTo} 行没有任何块覆盖`)

  return { page, role, blocks, problems, uncovered }
}

/**
 * 一次调用分析**一组页**，返回 page → 结果。
 *
 * 为什么不按页调用：这个端点的延迟跟输入长度几乎无关（一页 1998 字里的一页要
 * 110–180s，三页一起 1998 字也只要 169s）。按页调用实测 3 页共 481s 且有 2 页
 * 撞 240s 超时 → 整份退回按字数切块，结构层等于白跑。分组调用是唯一跑得动的形态。
 */
async function layoutPages(
  pages: Array<{ page: number; text: string }>,
  opts: LayoutOptions,
): Promise<Map<number, PageLayout>> {
  const conf = opts.cfg ?? loadConfig('SPLIT')
  const chat = opts.chat ?? chatDetailed
  const first = pages[0]!
  const span = pages.length === 1 ? `第 ${first.page} 页` : `第 ${first.page}–${pages[pages.length - 1]!.page} 页`

  const r = await withTransientRetry(
    () =>
      chat(
        conf,
        [
          { role: 'system', content: LAYOUT_SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(pages) },
        ],
        {
          json: true,
          // 一页 10–20 个块，一页 JSON 不到 1KB；四页也就 4KB。给太多只会让模型「多想」——
          // 实测同一份输入：4096 时 180s+ 仍超时，1536 时 169s 出结果。
          maxTokens: opts.maxTokens ?? 3072,
          temperature: 0,
          timeoutMs: opts.timeoutMs ?? 300_000,
        },
      ),
    opts.onRetry ? { onRetry: (i) => opts.onRetry!({ page: first.page, ...i }) } : {},
  )

  if (!r.content.trim()) {
    const reasoningChars = r.reasoning?.length ?? 0
    throw new LLMError(
      'LLM_EMPTY',
      reasoningChars > 0
        ? `${span}版式分析没有正文（reasoning 用了 ${reasoningChars} 字，预算被思维链吃光）`
        : `${span}版式分析没有正文（finish_reason=${r.finish_reason ?? 'null'}）`,
      { finish_reason: r.finish_reason },
    )
  }

  const payload = parseLayoutPayload(r.content, r.truncated)
  const out = new Map<number, PageLayout>()
  const byPage = new Map<number, Record<string, unknown>>()
  for (const item of payload) {
    const n = Number(item.page)
    if (Number.isFinite(n)) byPage.set(n, item)
  }
  // 模型偶尔漏掉「page」字段：条数与请求页数一致时按顺序对位，否则算这一页没回来。
  const positional = payload.every((p) => !Number.isFinite(Number(p.page))) && payload.length === pages.length

  for (const [i, p] of pages.entries()) {
    const raw = byPage.get(p.page) ?? (positional ? payload[i] : undefined)
    if (!raw) continue
    const parsed = normalizePageLayout(raw, p.page, p.text.split('\n').length, p.text)
    if (r.truncated) parsed.problems.push('输出被截断，本页可能缺块')
    out.set(p.page, parsed)
  }
  return out
}

/** 版式结果可能是「多页」也可能是「单页」，两种都认（后者当模型漏了 pages 壳）。 */
function parseLayoutPayload(content: string, truncated: boolean): Array<Record<string, unknown>> {
  const cleaned = repairJsonText(content)
  let obj: unknown
  try {
    obj = JSON.parse(cleaned)
  } catch (e) {
    if (truncated) {
      // 输出被截断时，能救多少救多少：丢掉整份等于白花一次三分钟的调用
      const salvaged = salvageJsonObjects<Record<string, unknown>>(cleaned)
      const pages = salvaged.filter((o) => typeof o.page === 'number' && Array.isArray(o.blocks))
      if (pages.length) return pages
      const blocks = salvaged.filter((o) => typeof o.kind === 'string' && typeof o.from === 'number')
      if (blocks.length) return [{ page_role: 'questions', blocks }]
    }
    throw new LLMError('LLM_BAD_JSON', `版式分析结果不是合法 JSON：${(e as Error).message}`, {
      raw: (content ?? '').slice(0, 2000),
    })
  }
  const o = (obj ?? {}) as Record<string, unknown>
  if (Array.isArray(o.pages)) {
    return o.pages.filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
  }
  if (Array.isArray(o.blocks)) return [o]
  throw new LLMError('LLM_BAD_JSON', '版式分析结果里既没有 pages 也没有 blocks', {
    raw: (content ?? '').slice(0, 2000),
  })
}

/** 按「页数 / 字符数」把待分析的页分组：一组发一次调用。 */
function chunkPages(
  pages: Array<{ page: number; text: string }>,
  opts: LayoutOptions,
): Array<Array<{ page: number; text: string }>> {
  const maxPages = Math.max(1, opts.pagesPerCall ?? 4)
  const maxChars = Math.max(1000, opts.charsPerCall ?? 8000)
  const out: Array<Array<{ page: number; text: string }>> = []
  let cur: Array<{ page: number; text: string }> = []
  let chars = 0
  for (const p of pages) {
    if (cur.length && (cur.length >= maxPages || chars + p.text.length > maxChars)) {
      out.push(cur)
      cur = []
      chars = 0
    }
    cur.push(p)
    chars += p.text.length
  }
  if (cur.length) out.push(cur)
  return out
}

interface LayoutCacheFile {
  version: number
  model: string
  /** page → 结果。按页存：单页失败只需重跑那一页 */
  pages: Record<string, PageLayout>
}

/**
 * 版式缓存的键：**解析后的文本**，不是文件字节的 hash。
 *
 * 踩过：同一份 PDF 先按文本层跑过一次版式（乱码），后来 `--force-vision` 重解析，
 * 结果版式缓存命中、把**按乱码行号切出来的块**套到视觉文本上——行号对不上，
 * 11 题变 8 题，而且全程没有任何报错（「缓存命中 3」看起来还很健康）。
 * 文件 hash 只能说明「同一份文件」，说明不了「同一份文本」。
 */
export function layoutCacheKey(doc: ParsedDocument): string {
  const h = createHash('sha256')
  for (const p of doc.pages) h.update(`\u0000${p.page}\u0000${p.source}\u0000${p.text}`)
  return h.digest('hex')
}

function cachePath(dir: string, hash: string, model: string): string {
  const modelTag = createHash('sha1').update(model).digest('hex').slice(0, 8)
  return join(dir, `${hash.slice(0, 24)}-v${LAYOUT_VERSION}-${modelTag}.json`)
}

async function readCache(path: string): Promise<LayoutCacheFile | null> {
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as LayoutCacheFile
    if (raw.version !== LAYOUT_VERSION) return null
    return raw
  } catch {
    return null
  }
}

/** 只对「这一页没有任何块」的页返回 true——单页失败可以重跑，不必整份重来。 */
function isEmptyLayout(p: PageLayout | undefined): boolean {
  return !p || p.blocks.length === 0
}

/**
 * 一页「没盖住」的判据。
 *
 * 铁律 1 要求整页覆盖，模型实测会漏：三页一起分析时 p1 漏了第 11–17 行——
 * 正好是 4 道填空题的题干，装配出 11 题却只有 7 题有正文，另外 4 题空着被丢掉，
 * 而统计行只显示「题少了」，看不出是**正文没被认领**。
 *
 * 阈值：漏 >40 字且 >10%。太紧会把「页脚漏一行」也当失败（重试一次三分钟），
 * 太松则整页题干消失还判成功。
 */
function coverageBad(lay: PageLayout, text: string): boolean {
  if (lay.role === 'blank') return false
  const total = text.trim().length
  if (!total || lay.blocks.length === 0) return false
  return lay.uncovered > 40 && lay.uncovered / total > 0.1
}

/**
 * 逐页做版式分析。
 *
 * 缓存按 `(文档 hash, 页, 版本, 模型)`：版式只依赖这一页的文本，页内文本变了 hash 就变了。
 * 一次调用只处理一页，是为了让「第 5 页标错了」只重跑第 5 页，而不是整份。
 */
export async function layoutDocument(
  doc: ParsedDocument,
  opts: LayoutOptions = {},
): Promise<LayoutResult> {
  const conf = opts.cfg ?? loadConfig('SPLIT')
  const dir = opts.cacheDir ?? layoutCacheDir()
  const useCache = opts.useCache !== false
  const path = cachePath(dir, layoutCacheKey(doc), conf.model)
  const cached = useCache ? await readCache(path) : null
  const store: LayoutCacheFile = cached ?? { version: LAYOUT_VERSION, model: conf.model, pages: {} }

  // 空页不发调用：视觉解析失败的页到这里是空串，发过去只会换回一页乱标的块
  const scope = opts.onlyPages?.length
    ? doc.pages.filter((p) => opts.onlyPages!.includes(p.page))
    : doc.pages
  const todo = scope.filter((p) => p.text.trim() && isEmptyLayout(store.pages[String(p.page)]))
  const skipEmpty = scope.filter((p) => !p.text.trim())
  // 「缓存命中」要数**这次没发调用**的页：早先写成「store 里有就算命中」，
  // 一次真跑了 3 页的调用会打印成「调用 3 / 缓存命中 3」，自相矛盾且会让人以为没花钱。
  const fromCache = cached ? scope.filter((p) => cached.pages[String(p.page)]).length : 0

  let llmCalls = 0
  let cacheHits = 0
  const failed = new Map<number, string>()
  const concurrency = Math.max(1, opts.concurrency ?? 2)
  const chunks = chunkPages(todo, opts)

  // 缓存边跑边落：一组要两三分钟，中途被打断（改参数、Ctrl-C）时不该把前面的白跑掉。
  // 串行化写入，避免两组同时写完互相截断。
  let saveChain: Promise<void> = Promise.resolve()
  const srcText = new Map(scope.map((p) => [p.page, p.text]))
  const saveCache = (): Promise<void> => {
    if (!useCache) return Promise.resolve()
    // **盖不住的页不落缓存**：写进去就等于把「这页没分析成」固定下来，
    // 下次重跑直接命中、一次调用都不发，永远修不好。
    const out: LayoutCacheFile = { version: LAYOUT_VERSION, model: conf.model, pages: {} }
    for (const [k, v] of Object.entries(store.pages)) {
      const text = srcText.get(Number(k))
      if (text !== undefined && coverageBad(v, text)) continue
      out.pages[k] = v
    }
    const body = JSON.stringify(out)
    saveChain = saveChain.then(async () => {
      await mkdir(dir, { recursive: true })
      await writeFile(path, body, 'utf8')
    })
    return saveChain
  }

  /**
   * 跑一组。整组失败就**二分重试**——一组里坏一页不该让另外三页陪着作废，
   * 但也不该反过来「整组当失败」（那是按页调用时代留下的最差行为）。
   *
   * `depth`：0 = 正常轮，1 = 「覆盖不全」的补跑。补跑只做一次，避免无限递归。
   */
  async function runChunk(pages: Array<{ page: number; text: string }>, depth = 0): Promise<void> {
    if (!pages.length) return
    let got: Map<number, PageLayout>
    try {
      got = await layoutPages(pages, opts)
      llmCalls++
    } catch (e) {
      const msg = (e as Error).message
      if (pages.length === 1) {
        failed.set(pages[0]!.page, msg)
        return
      }
      const mid = Math.ceil(pages.length / 2)
      await runChunk(pages.slice(0, mid), depth)
      await runChunk(pages.slice(mid), depth)
      return
    }
    for (const [no, lay] of got) {
      // 补跑结果只有「更盖得住」时才覆盖原结果：否则一次抖动会把已经好好的页换坏
      const prev = store.pages[String(no)]
      if (prev && prev.uncovered <= lay.uncovered) continue
      store.pages[String(no)] = lay
    }
    const miss = pages.filter((p) => !got.has(p.page))
    if (miss.length === pages.length) {
      // 调用成功但一页都没认出来（页码全错、或只回了半截）：按整组失败处理
      if (pages.length === 1) {
        failed.set(pages[0]!.page, '模型没有返回这一页')
        return
      }
      const mid = Math.ceil(pages.length / 2)
      await runChunk(pages.slice(0, mid), depth)
      await runChunk(pages.slice(mid), depth)
      return
    }
    // 只漏了几页：其余页的结果已经拿到，漏的那几页单独再要一次
    for (const p of miss) {
      if (pages.length === 1) failed.set(p.page, '模型没有返回这一页')
      else await runChunk([p], depth)
    }

    // 覆盖不全：把这一页**单独**再分析一次。多页一起时模型的注意力被摊薄，
    // 单页重发往往就能盖全（实测 p1 漏 7 行 → 单页补跑后 0 字未覆盖）。
    if (depth === 0) {
      const bad = pages.filter((p) => {
        const lay = got.get(p.page)
        return !!lay && coverageBad(lay, p.text)
      })
      for (const p of bad) await runChunk([p], 1)
    }
  }

  const queue = [...chunks]
  async function worker(): Promise<void> {
    for (;;) {
      const chunk = queue.shift()
      if (!chunk) return
      await runChunk(chunk)
      await saveCache()
    }
  }

  if (queue.length) {
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
    await saveCache()
  }

  const pages: PageLayout[] = []
  const problems: string[] = []
  let uncovered = 0
  let blocks = 0
  for (const p of scope) {
    const hit = store.pages[String(p.page)]
    if (!p.text.trim()) {
      pages.push({
        page: p.page,
        role: 'blank',
        blocks: [],
        problems: [`第 ${p.page} 页没有文本（解析阶段就没拿到内容）`],
        uncovered: 0,
      })
      problems.push(`第 ${p.page} 页没有文本，未参与版式分析`)
      continue
    }
    if (!hit) {
      // 该页既没缓存也没跑成：明确报错，不返回「看起来正常但少一页」的结果
      const why = failed.get(p.page)
      problems.push(`第 ${p.page} 页版式分析失败${why ? `：${why}` : '（无缓存）'}`)
      pages.push({ page: p.page, role: 'questions', blocks: [], problems: ['未分析'], uncovered: p.text.length })
      continue
    }
    cacheHits++
    pages.push(hit)
    blocks += hit.blocks.length
    uncovered += hit.uncovered
    for (const pr of hit.problems) problems.push(`p${p.page}：${pr}`)
  }

  cacheHits = fromCache
  // 覆盖不全的页（补跑过还不行）也要判 incomplete：漏掉的那几行就是几道题的题干，
  // 「有块」不等于「盖住了」。这一条实测救回 4 道填空题（p1 漏 7 行 → 整份退回）。
  const gaps: number[] = []
  for (const p of pages) {
    const src = scope.find((s) => s.page === p.page)
    if (!src) continue
    if (coverageBad(p, src.text)) {
      gaps.push(p.page)
      const ratio = Math.round((p.uncovered / Math.max(1, src.text.trim().length)) * 100)
      problems.push(`第 ${p.page} 页有 ${p.uncovered} 字正文没被任何块覆盖（占 ${ratio}%），不敢当分析成功`)
    }
  }
  const complete = pages.every((p) => p.blocks.length > 0 || p.role === 'blank') && gaps.length === 0
  return {
    pages,
    problems,
    complete,
    stats: { pages: scope.length, blocks, llm_calls: llmCalls, cached: cacheHits, uncovered },
  }
}

// ---------------------------------------------------------------------------
// 装配：块 → 题
// ---------------------------------------------------------------------------

export interface LayoutFigure {
  page: number
  /** 图注 / 占位原文 */
  note: string
  /** 图在装配后的题干里的字符位置（用于后续插图） */
  at: number
}

export interface LayoutQuestion {
  /** 题号（已去装饰：「第 4 题」→「4」；中文数字保留原样「二」） */
  no: string
  /** 归一后的序号，认不出为 null */
  seq: number | null
  page_from: number
  page_to: number
  /** 按原顺序拼好的正文（题干 + 选项 + 参考解答） */
  text: string
  /** 所在大题的标题原文（如「一、填空题（本题 20 分，每小题 5 分）」）。用于决定要不要拆小问 */
  section?: string
  /** 题干区（含 cont / table / figure） */
  stem: string
  options: string
  solution: string
  figures: LayoutFigure[]
  /** 这一题装配时发现的问题 */
  problems: string[]
}

export interface AssembleResult {
  questions: LayoutQuestion[]
  problems: string[]
  stats: {
    questions: number
    /** 有解答的题数（含同文件内联答案册） */
    with_solution: number
    /** 被丢弃的行数（page_chrome / title / instruction / section / other） */
    dropped_blocks: number
    /** 题号序列里缺的号（1..max 内未出现） */
    missing_nos: number[]
    /** 无法归属到任何题的解答块 */
    orphan_solutions: number
    /** 从「填空题/选择题」大题里拆出来的独立小题数 */
    fill_in_split: number
    /** 只有题号、没有任何正文的题数（这些题会被切段环节跳过） */
    empty_text: number
  }
}

const DROP_KINDS = new Set<BlockKind>(['title', 'instruction', 'section', 'page_chrome', 'other'])

const CN_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  壹: 1, 贰: 2, 叁: 3, 肆: 4, 伍: 5, 陆: 6, 柒: 7, 捌: 8, 玖: 9,
}

/**
 * 题号归一。
 *
 * 只做「能确定性判定的部分」：去装饰（`第 … 题`、`,`、`（ ）`）、全角转半角、中文数字换算。
 * 返回的 `clean` 是去装饰后的原样数字/汉字，直接当展示用的题号（`第${clean}题` 才不别扭）；
 * `seq` 是可用于对齐的阿拉伯数字，认不出就是 null。
 *
 * **不做**顺序推断（比如「前面是 2，这条没号就当 3」）——补号会把「模型看漏一题」
 * 伪装成「题号连续」，那正是最该被发现的错误。
 */
export function normalizeQuestionNo(raw: string): { seq: number | null; clean: string } {
  const base = raw
    .trim()
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/^第\s*/, '')
    .replace(/\s*题$/, '')

  // 装饰括号的剥法要分两种形态：
  //   `（1）`  —— 前后括号都是装饰，剥完是 `1`；
  //   `一(1)`  —— 括号是题号本身的一部分（填空题拆出来的就是这种），剥掉尾巴会变成 `一(1`，
  //              跨阶段（切分 → 抽题 → 挂图）再比对就永远对不上。
  // 判据：剥掉前导括号之后串里还留着开括号 → 说明后括号是配对的，不能剥。
  const afterLeading = base.replace(/^[（(【\[]+/, '')
  const hasOpenLeft = /[（(【\[]/.test(afterLeading)
  const s = afterLeading
    .replace(hasOpenLeft ? /[、.．:：】\]]+$/g : /[、.．:：)）】\]]+$/g, '')
    .trim()
  if (!s) return { seq: null, clean: s }

  if (/^\d+$/.test(s)) return { seq: Number(s), clean: s }

  // 中文数字：一 ~ 二十（竞赛卷不会更多）
  if (/^[一二三四五六七八九十壹贰叁肆伍陆柒捌玖]+$/.test(s)) {
    if (s === '十') return { seq: 10, clean: s }
    const parts = s.split('十')
    if (parts.length === 2) {
      const tens = parts[0] ? (CN_DIGITS[parts[0]] ?? 0) : 1
      const ones = parts[1] ? (CN_DIGITS[parts[1]] ?? 0) : 0
      const n = tens * 10 + ones
      if (n > 0) return { seq: n, clean: s }
      return { seq: null, clean: s }
    }
    if (s.length === 1) {
      const n = CN_DIGITS[s]
      return n ? { seq: n, clean: s } : { seq: null, clean: s }
    }
  }
  return { seq: null, clean: s }
}

/**
 * 题号的**对齐键**（不是展示用的）。
 *
 * 同一个题号在源文里有多种写法：`一(1)` / `一（1）` / `一( 1 )` / `第 1 题`。
 * 展示时保留原样最好看，但做比对（解答归位、配图归位）必须归到同一个串上——
 * 否则「图明明挂在这道题上、就是查不到」这种静默失配会一路走到落库。
 */
export function questionNoKey(raw: string): string {
  const { seq, clean } = normalizeQuestionNo(raw)
  if (seq !== null) return `#${seq}`
  return `s:${clean.replace(/[（(]/g, '(').replace(/[）)]/g, ')').replace(/[\s\u3000]/g, '')}`
}

interface Part {
  kind: BlockKind
  page: number
  text: string
}

/**
 * 把一页页的块装配成题。
 *
 * 装配规则（每条都对应一种实测过的错误形态）：
 *   - `stem` 开新题；`cont` / `options` / `figure` / `table` 接到当前题上；
 *   - `solution` **永远不新开题**：先按题号找已有题（合订卷的答案册在卷尾），
 *     找不到才接到当前题；答案册页里对不上号的解答只记账，不许顺手套上一题；
 *   - `page_chrome` / `title` / `instruction` / `section` / `other` 丢弃并计数。
 */
export function assembleQuestions(doc: ParsedDocument, layouts: PageLayout[]): AssembleResult {
  const byPage = new Map<number, PageLayout>()
  for (const l of layouts) byPage.set(l.page, l)
  const linesByPage = new Map<number, string[]>()
  for (const p of doc.pages) linesByPage.set(p.page, p.text.split('\n'))

  const questions: LayoutQuestion[] = []
  const problems: string[] = []
  const byNo = new Map<string, LayoutQuestion>()
  let cur: LayoutQuestion | null = null
  let curSection: string | undefined
  let droppedBlocks = 0
  let orphanSolutions = 0

  const textOf = (page: number, from: number, to: number): string => {
    const lines = linesByPage.get(page) ?? []
    return lines.slice(from - 1, to).join('\n').trim()
  }

  const newQuestion = (b: LayoutBlock, page: number): LayoutQuestion => {
    const { seq, clean } = normalizeQuestionNo(qualifySubNo(b.no ?? '', curSection))
    const q: LayoutQuestion = {
      no: clean,
      seq,
      page_from: page,
      page_to: page,
      text: '',
      stem: '',
      options: '',
      solution: '',
      ...(curSection ? { section: curSection } : {}),
      figures: [],
      problems: [],
    }
    questions.push(q)
    if (clean) byNo.set(normalizeKey(clean), q)
    return q
  }

  for (const p of doc.pages) {
    const layout = byPage.get(p.page)
    if (!layout || layout.blocks.length === 0) continue
    const isAnswerPage = layout.role === 'answers'

    for (const b of layout.blocks) {
      const text = stripTrailingPageNo(textOf(p.page, b.from, b.to))
      // 大题标题不参与装配，但决定后面几道题要不要拆小问（填空题每题独立计分），
      // 所以必须记下来，不能和其它装饰块一起丢掉。
      if (b.kind === 'section') {
        curSection = text
        droppedBlocks++
        continue
      }
      if (DROP_KINDS.has(b.kind)) {
        droppedBlocks++
        continue
      }

      if (b.kind === 'stem') {
        cur = newQuestion(b, p.page)
        cur.stem += (cur.stem ? '\n' : '') + text
        continue
      }

      if (b.kind === 'solution') {
        // 合订卷：答案册在卷尾，题号能对上就挂回原来那道题
        const target = b.no ? byNo.get(normalizeKey(b.no)) : undefined
        if (target) {
          target.solution += (target.solution ? '\n' : '') + text
          target.page_to = Math.max(target.page_to, p.page)
          cur = target
          continue
        }
        if (!cur) {
          orphanSolutions++
          problems.push(`p${p.page} 第 ${b.from}–${b.to} 行是解答，但前面没有题可挂（题号「${b.no ?? '无'}」）`)
          continue
        }
        // 答案页里对不上号的解答不许顺手套上一题：那是「张冠李戴」的来源，
        // 而且套错之后从数据上完全看不出来（答案非空、长度合理）。
        if (isAnswerPage && b.no) {
          orphanSolutions++
          problems.push(`p${p.page} 第 ${b.from}–${b.to} 行：答案册题号「${b.no}」在本卷里找不到对应题目`)
          continue
        }
        cur.solution += (cur.solution ? '\n' : '') + text
        cur.page_to = Math.max(cur.page_to, p.page)
        continue
      }

      // cont / options / figure / table：都属于当前题
      if (!cur) {
        problems.push(`p${p.page} 第 ${b.from}–${b.to} 行（${b.kind}）前面没有题，已丢弃`)
        droppedBlocks++
        continue
      }
      cur.page_to = Math.max(cur.page_to, p.page)
      if (b.kind === 'options') {
        cur.options += (cur.options ? '\n' : '') + text
      } else if (b.kind === 'figure') {
        cur.stem += (cur.stem ? '\n' : '') + text
        cur.figures.push({ page: p.page, note: b.note ?? text.slice(0, 40), at: cur.stem.length })
      } else {
        cur.stem += (cur.stem ? '\n' : '') + text
      }
    }
  }

  // ---- 卷面顺序 ----
  // PDF 文本层的阅读顺序不保证跟题号一致（实测第一届非数学 p2：四、五、三）。
  // 只有「题号唯一且正好是 1..N」时才按题号重排：一个题号出现两次说明卷子分了大题
  // （填空 1–5 + 解答 1–5），那时期号本身就不是全局序号，重排会把卷子搅乱。
  const seqs = questions.map((q) => q.seq).filter((n): n is number => n !== null)
  const max = seqs.length ? Math.max(...seqs) : 0
  // 只要求「每题都有号且互不重复」——不要求正好是 1..N：实测有一份卷子从「三、」开始
  // （前两题在上一份文件里），要求 1..N 的话它就不会重排。
  const sortable =
    questions.length >= 3 && seqs.length === questions.length && new Set(seqs).size === seqs.length
  if (sortable) {
    const sorted = [...questions].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
    const moved = sorted.some((q, i) => q !== questions[i])
    if (moved) {
      problems.push('卷面顺序与题号不一致（PDF 文本层阅读顺序），已按题号重排')
      questions.splice(0, questions.length, ...sorted)
    }
  }

  // 题号连续性：只报告，不补号。缺号本身就是「有一题没被识别出来」的证据。
  const have = new Set(seqs)
  const missingNos: number[] = []
  for (let i = 1; i <= max; i++) if (!have.has(i)) missingNos.push(i)
  if (missingNos.length) {
    problems.push(`题号不连续：缺 ${missingNos.join('、')}（可能有题没被识别出来，或题号本身跳号）`)
  }
  const noNumber = questions.filter((q) => !q.no).length
  if (noNumber) problems.push(`有 ${noNumber} 道题没有题号`)

  // 题号重复：填空题的 (4) 与解答题的「四」归一后同为 4，会静默共用同一个对齐键
  // （解答归位、配图归位全错到另一题上），而且「缺号」检查会被重复号填平，看不出来。
  const dup = seqs.filter((s, i) => seqs.indexOf(s) !== i)
  if (dup.length) {
    problems.push(`题号重复：${[...new Set(dup)].join('、')}（同一号出现多次，解答/配图会挂错题）`)
  }

  // ---- 填空题 / 选择题的小问要拆成独立题 ----
  // 「一、填空题（共 4 小题）」下的 (1)(2)(3)(4) 是**四道题**，各有独立答案；
  // 而解答题里的 (1)(2) 是同一题的两问。区别不在标号，在**大题标题**——所以必须
  // 在装配时把 section 记下来，只按这个判据拆，不按「有没有 (N)」猜。
  const split = splitFillInBlankQuestions(questions)

  // 拼正文：题干 → 选项 → 解答。解答加一个显式分隔，让抽题模型知道答案从哪开始
  // （不加的话它常把解答第一句也算进题干）。
  for (const q of split.questions) q.text = composeQuestionText(q)

  problems.push(...split.problems)

  // 装了题号却没装到正文：多半是这一题的正文行被标成了 page_chrome / section
  // （实测漏过一整道「二、」——它的正文行被判成页脚）。这类题会被 layoutToSegments 跳过，
  // 于是「装配 10 题」变成「抽出 9 题」，而统计上看不出是哪一题没了。
  const emptyText = split.questions.filter((q) => !composeQuestionText(q).trim())
  if (emptyText.length) {
    problems.push(
      `有 ${emptyText.length} 道题只有题号没有正文（${emptyText.map((q) => q.no || '无号').join('、')}），` +
        '正文可能整段被标成了页眉页脚或大题标题',
    )
  }

  return {
    questions: split.questions,
    problems,
    stats: {
      questions: split.questions.length,
      with_solution: split.questions.filter((q) => q.solution.trim()).length,
      dropped_blocks: droppedBlocks,
      missing_nos: missingNos,
      orphan_solutions: orphanSolutions,
      fill_in_split: split.splits,
      empty_text: emptyText.length,
    },
  }
}

/**
 * 题干 + 选项 + 参考解答 → 一段正文。
 *
 * 独立成函数是因为它有**两个调用时机**：装配完一次、挂完配图又一次（图是插进 stem 的，
 * 不重算的话 `text` 里没有图，而 `layoutToSegments` 读的正是 `text`——
 * 「图裁出来了、也落盘了，就是没进题目」）。
 */
export function composeQuestionText(q: LayoutQuestion): string {
  const parts: string[] = []
  if (q.stem) parts.push(q.stem)
  if (q.options) parts.push(q.options)
  if (q.solution) parts.push(`【参考解答】\n${q.solution}`)
  return parts.join('\n\n').trim()
}

/** 行尾粘连的页码。PDF 文本层常把「第 1 页」接在最后一行正文后面（实测 3 处/份）。 */
const TRAILING_PAGE_NO =
  /(?:共\s*\d{1,3}\s*页\s*)?第\s*\d{1,3}\s*页|[-—–]\s*\d{1,3}\s*[-—–]\s*$/

/**
 * 剥掉块尾粘着的页码。
 *
 * 只剥**行尾**、且剥完至少留 6 个字——页码判断错了顶多留个尾巴，
 * 但把正文裁掉是不可逆的。
 */
export function stripTrailingPageNo(text: string): string {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    if (!TRAILING_PAGE_NO.test(line.trimEnd())) continue
    const kept = line.replace(/\s*(?:共\s*\d{1,3}\s*页\s*)?第\s*\d{1,3}\s*页\s*$/, '').replace(/\s*[-—–]\s*\d{1,3}\s*[-—–]\s*$/, '')
    if (kept.trim().length < 6) return lines.slice(0, i).join('\n').trim() || text
    lines[i] = kept
  }
  return lines.join('\n').trim()
}

/** 大题标题里出现这些词，说明下面每个 (N) 都是独立计分的题。 */
const FILL_IN_SECTION = /填空题|选择题|单项选择|多项选择|判断题/
const SUB_ITEM_RE = /^\s*[（(]\s*(\d{1,2})\s*[）)]/

/** 只有小问标号、没有大题号的题号：`(4)` / `（4）`。 */
const SUB_ONLY_NO = /^\s*[（(]\s*[\d一二三四五六七八九十]+\s*[)）]\s*$/

/**
 * 给「只有小问标号」的题号补上大题号：`(4)` → `一(4)`。
 *
 * 不补的后果很具体：填空题第 4 小题的号 `(4)` 归一后是 `4`，而解答题的「四、」也是 4，
 * 两题撞成同一个对齐键（`#4`）——解答归位、配图归位会挂到**另一道题**上，
 * 而统计行（题数、答案数、缺号）一切正常。填空题区里 `(N)` 才是独立题，
 * 所以只在填空题/选择题区里补，其它区不动。
 */
export function qualifySubNo(raw: string, section?: string): string {
  if (!SUB_ONLY_NO.test(raw)) return raw
  if (!section || !FILL_IN_SECTION.test(section)) return raw
  const m = section.trim().match(/^([一二三四五六七八九十百]+|\d{1,3})\s*[、.．]/)
  if (!m) return raw
  return `${m[1]}${raw.trim()}`
}

/**
 * 把「填空题 / 选择题」大题下的小问拆成独立题。
 *
 * 判据只有一条：**大题标题**。解答题里的 (1)(2) 是同一题的两问，绝不能拆。
 * 拆出来的题题号是 `一(1)` 这种形式——答案册就是这么编号的，回填能直接对上。
 *
 * 拆不动的情形都记账，不硬拆：小问少于 2 个、编号不连续、解答拆不开。
 */
export function splitFillInBlankQuestions(qs: LayoutQuestion[]): {
  questions: LayoutQuestion[]
  problems: string[]
  splits: number
} {
  const out: LayoutQuestion[] = []
  const problems: string[] = []
  let splits = 0

  for (const q of qs) {
    if (!q.section || !FILL_IN_SECTION.test(q.section)) {
      out.push(q)
      continue
    }
    const lines = q.stem.split('\n')
    const marks: Array<{ at: number; n: number }> = []
    for (let i = 0; i < lines.length; i++) {
      const m = (lines[i] ?? '').match(SUB_ITEM_RE)
      if (m) marks.push({ at: i, n: Number(m[1]) })
    }
    // 编号必须从 1 连续递增，否则多半是「这道题里恰好写了个 (1)」，不是一组小题
    const contiguous = marks.length >= 2 && marks.every((m, i) => m.n === i + 1)
    if (!contiguous) {
      out.push(q)
      continue
    }
    // 第一条标号之前的内容（常是公式碎片）归第一小题，不复制到每一题——
    // 复制会把同一段公式塞进 4 道题里，查重时会全判成重复。
    for (let i = 0; i < marks.length; i++) {
      const from = i === 0 ? 0 : marks[i]!.at
      const to = i + 1 < marks.length ? marks[i + 1]!.at : lines.length
      const body = lines.slice(from, to).join('\n').trim()
      if (!body) continue
      out.push({
        no: `${q.no}(${marks[i]!.n})`,
        seq: null,
        ...(q.section ? { section: q.section } : {}),
        page_from: q.page_from,
        page_to: q.page_to,
        text: '',
        stem: body,
        options: '',
        solution: '',
        figures: [],
        problems: [],
      })
      splits++
    }
    if (q.solution.trim()) {
      // 合订卷里解答已经挂上来了：整段解答挂到第一小题，并明确报出来，
      // 免得「答案明明在原文里却全空」被当成模型没抽出来。
      const first = out[out.length - marks.length]
      if (first) first.solution = q.solution
      problems.push(`第 ${q.no} 题的填空题被拆成 ${marks.length} 小题，整段解答只挂到了第一小题（需人工核对）`)
    }
  }

  return { questions: out, problems, splits }
}

function normalizeKey(no: string): string {
  return questionNoKey(no)
}

/**
 * 按块重建「去掉页面装饰」的正文（答案册用）。
 *
 * 答案册不切题、整份喂给回填模型，但**页眉页脚会稀释它的注意力**：一份 5 页的答案册，
 * 「第 X 届全国大学生数学竞赛初赛试题」这类页眉会重复 5 次，混在「一、[参考解析]」中间。
 * 这里只保留有内容价值的块（stem/cont/options/solution/figure/table），其余丢弃。
 *
 * 与 `assembleQuestions` 的区别：不认题号、不装配，只做清洗，连题目里的解答也照原顺序留着。
 */
export function cleanTextByLayout(doc: ParsedDocument, layouts: PageLayout[]): string {
  const byPage = new Map<number, PageLayout>()
  for (const l of layouts) byPage.set(l.page, l)
  const out: string[] = []
  for (const p of doc.pages) {
    const layout = byPage.get(p.page)
    if (!layout || layout.blocks.length === 0) {
      // 没有版式结果的页原样保留：宁可带页眉，也不能整页消失
      if (p.text.trim()) out.push(`<!-- page ${p.page} -->\n${p.text.trim()}`)
      continue
    }
    const lines = p.text.split('\n')
    const parts: string[] = []
    for (const b of layout.blocks) {
      if (DROP_KINDS.has(b.kind)) continue
      const text = lines.slice(b.from - 1, b.to).join('\n').trim()
      if (text) parts.push(text)
    }
    if (parts.length) out.push(`<!-- page ${p.page} -->\n${parts.join('\n')}`)
  }
  return out.join('\n\n')
}

/**
 * 装配结果 → Segment[]（一题一段）。
 *
 * 一题一段的意义：`extract` 的批处理再也不会把一道题切成两半，
 * 而「解答续文」已经在上一段里，没有机会被单独当成新题。
 */
export function layoutToSegments(questions: LayoutQuestion[]): Segment[] {
  const segs: Segment[] = []
  for (const q of questions) {
    if (!q.text.trim()) continue
    segs.push({
      index: segs.length,
      kind: 'question',
      label: q.no ? `第${q.no}题` : `第${segs.length + 1}题`,
      ...(q.no ? { questionNo: q.no } : {}),
      page_from: q.page_from,
      page_to: q.page_to,
      text: q.text,
      ...(q.text.length > 4000 ? { oversize: true } : {}),
    })
  }
  return segs
}
