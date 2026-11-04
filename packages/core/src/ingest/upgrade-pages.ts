// 用视觉模型**重转录**习题/答案页，替换掉 RapidOCR 的坏结果（R43）。
//
// 为什么需要这一层：这份教材的文本层是扫描件 OCR 的产物，`parseFile` 走的是 RapidOCR
// （5–8s/页、离线、便宜），而 RapidOCR 的短板很明确——**上下标必错**。实测第一章：
//   `10^8 m/s` → `10°m/s`、`10^9 B` → `10°B`、`1M=10^6` → `1M=10%)`
//   `仅Ⅰ、Ⅱ和Ⅲ` → `仅IⅡI`（罗马数字全乱）
//   `干扰` → `千扰`、`时间` → `时问`、`帧` → `顿`
// 这些**不是排版问题**，正则一条都修不了（改字就是猜字）。唯一可靠的办法是回到页面图片，
// 让能读图的多模态模型重新转写一遍——`TRANSCRIBE_PROMPT` 要求「逐字转录·不解题·不纠正」，
// 实测同一页的输出与教材原文一致。
//
// 为什么不整本书重跑：318 页 × 40s ≈ 3.5 小时，而知识点抽取只用正文、正文的 OCR 质量
// 够用（没有公式密集的选项）。只有**习题页和答案页**需要逐字准确——那才是要判分的东西。
//
// 为什么「重新切分」而不是「把视觉文本贴回题目」：贴回去要做题目级对齐（题号+相似度），
// 对齐错了就是张冠李戴；而 `parseSheet` 本来就是纯函数，把干净的页文本喂进去重切一遍，
// 题号、选项、答案配对全走同一套已经验过的逻辑。

import type { ParsedDocument, ParsedPage } from './parse.js'
import { buildOutline } from './outline.js'
import { stripMarkdownMarks } from './text-clean.js'
import { visionOcr, type PageTranscript, type VisionRunner } from './vision-ocr.js'

export interface UpgradePagesOptions {
  /** 原 PDF 路径（视觉模型要渲染页面图片） */
  filePath: string
  /** 要升级的页；省略 = 自动从大纲里找习题节与答案节 */
  pages?: number[]
  /** 自动找页时只收这一章（`第1章`）；省略 = 全书 */
  chapter?: string
  /** 渲染 dpi，默认 200（实测够读上下标，300 只是把 token 翻倍） */
  dpi?: number
  /** 忽略页缓存重跑 */
  force?: boolean
  /** 页级缓存目录。**必须给**，否则中断一次就全部重付费 */
  cacheDir?: string
  /** 注入替身（测试用假视觉） */
  vision?: VisionRunner
  timeoutMs?: number
  concurrency?: number
  /** 单次转写的输出预算，默认 16384 */
  maxTokens?: number
  /**
   * 是否把原文本层与页面图片一起发给模型。默认 **开**。
   *
   * 「有文本层」不等于「没有图」——坐标图、拓扑图、表格在文本层里是一片空白，
   * 只喂文字就把图里的信息全丢了。两个一起给，提示词里规定以图片为准。
   * 关掉它只在一种情况下有意义：文本层本身错得离谱，怕模型被带偏。
   */
  withNative?: boolean
  log?: (msg: string) => void
}

/** 一页的边界信息：跨页续接 + 图 + 存疑，全部来自模型的结构化输出 */
export interface PageContinuity {
  page: number
  /** 本页开头是上一页未完的内容 */
  from_prev: boolean
  /** 本页末尾内容未完，续到下一页 */
  to_next: boolean
  figures: number
  unsure: number
  notes: string
}

/** 跨页连续性对不上的边界——**可能真的丢了内容**，必须报出来给人看 */
export interface ContinuityBreak {
  from: number
  to: number
  why: string
}

export interface UpgradePagesResult {
  doc: ParsedDocument
  /** 视觉转录成功、已替换的页 */
  upgraded: number[]
  /** 视觉没拿到文字的页（保留原 OCR 结果） */
  failed: number[]
  /**
   * 视觉文本明显比原文本短的页。**不是失败**，但要看一眼：可能是这页本来就图多字少，
   * 也可能是模型漏抄了半页——后者会直接表现为「题目少了几道」。
   */
  suspicious: Array<{ page: number; before: number; after: number }>
  /** 每页的边界信息（按页升序） */
  continuity: PageContinuity[]
  /** 跨页连续性对不上的地方 */
  breaks: ContinuityBreak[]
  /** 转录出来的图 / 表总数（文字层里没有的东西） */
  figures: number
  /** 因「上一页报告内容未完」而自动补转录的页 */
  extended: number[]
}

/**
 * 大纲里「习题 / 答案」两类节的页范围（去重、升序）。
 *
 * `chapter` 传 `第1章` 时只收这一章——整本书算下来是 201 页（3.5 小时），
 * 而录入是按章走的，转录整本纯属浪费。
 */
export function exercisePages(doc: ParsedDocument, opts: { chapter?: string } = {}): number[] {
  const set = new Set<number>()
  const walk = (secs: ReturnType<typeof buildOutline>): void => {
    for (const s of secs) {
      if (s.kind === 'exercise' || s.kind === 'answer') {
        for (let p = s.page_from; p <= s.page_to; p++) set.add(p)
      }
      if (s.children.length) walk(s.children)
    }
  }
  const roots = buildOutline(doc, { maxLevel: 2 })
  const scope = opts.chapter ? roots.filter((s) => s.label.includes(opts.chapter!) || s.title.includes(opts.chapter!)) : roots
  walk(scope)
  return [...set].sort((a, b) => a - b)
}

/**
 * **章 / 节 / 习题节各自的起始页**。
 *
 * 跨页连续性校验要跳过这些边界：一节的首页本来就是新段落的开头，
 * 上一页（上一节的末页）说"内容未完"而这一页说"新开头"是正常的，
 * 报出来全是假警报。
 *
 * 不只是习题/答案节——**章首页更要跳**。第一章实测补页补到第 43 页（第 2 章章首页），
 * 于是 42→43 对撞报「第 42 页未完、第 43 页是新开头」，而那本来就是章与章的分界。
 */
export function exerciseSectionStarts(doc: ParsedDocument, opts: { chapter?: string } = {}): Set<number> {
  const set = new Set<number>()
  const walk = (secs: ReturnType<typeof buildOutline>): void => {
    for (const s of secs) {
      set.add(s.page_from)
      if (s.children.length) walk(s.children)
    }
  }
  const roots = buildOutline(doc, { maxLevel: 2 })
  const scope = opts.chapter ? roots.filter((s) => s.label.includes(opts.chapter!) || s.title.includes(opts.chapter!)) : roots
  walk(scope)
  return set
}

/**
 * 本章（或全书）内容的最后一页。
 *
 * 用来给自动补页与末页告警**划界**：第一章的补页一路补到第 43 页（那已经是第 2 章章首页），
 * 只因为第 42 页报了「内容未完」。章的范围里没有那一页，就不该补、也不该为它报警。
 */
export function chapterLastPage(doc: ParsedDocument, opts: { chapter?: string } = {}): number {
  const roots = buildOutline(doc, { maxLevel: 2 })
  const scope = opts.chapter ? roots.filter((s) => s.label.includes(opts.chapter!) || s.title.includes(opts.chapter!)) : roots
  if (opts.chapter && scope.length === 0) return Number.MAX_SAFE_INTEGER
  let end = 0
  const walk = (secs: ReturnType<typeof buildOutline>): void => {
    for (const s of secs) {
      end = Math.max(end, s.page_to)
      if (s.children.length) walk(s.children)
    }
  }
  walk(scope)
  return end || Number.MAX_SAFE_INTEGER
}

/**
 * 这一页的正文是不是**写到句子收尾才断的**。
 *
 * 存在的理由（第一章实测三条假警报全是这个形态）：
 * 模型按「拿不准就写 true」把 `continues_to_next` 标成 true，但正文最后一行
 * 是「…优缺点。」「…局域网。」「…传播速率。」——**话已经说完了**。
 * 而真未完的那页（第 28 页）末行是「数据链路层的 PDU 称为帧，」，逗号收尾。
 * 所以这条文本判据能在模型保守误判时把假警报摘掉，且不削弱真信号的检出
 * （真未完的页必然没以句号收尾）。
 */
const SENTENCE_END = /[。！？；…）)】」”]$/
export function pageEndsClosed(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  const last = lines[lines.length - 1]
  if (!last) return false
  return SENTENCE_END.test(last)
}

/**
 * 跨页连续性校验（R44：模型告知，代码裁决）。
 *
 * 为什么不让"跨页"直接改文本：题目切分（parseSheet）吃的是**整节 body**，本来就跨页连续，
 * 页边界不会切断题目。真正会丢内容的是**转录层**——漏页、渲染缺页、某页被截断只转了上半页。
 * 这种丢法在文本上看不出来（半句话和整句话长得一样），只有拿相邻两页的边界标记对撞才能发现：
 *   · 上一页说"未完"、下一页说"新开头" → 中间多半缺了一页；
 *   · 上一页说"完了"、下一页说"接着上文" → 同样可疑，可能是重复转录或页码错位。
 * 两个标记都由模型给，但对撞是**确定性**的，不受模型心情影响。
 */
export function checkContinuity(
  transcripts: Map<number, PageTranscript>,
  opts: { boundaries?: Set<number>; checkTail?: boolean; maxPage?: number } = {},
): ContinuityBreak[] {
  const boundaries = opts.boundaries ?? new Set<number>()
  // 末页未完、而下一页压根没转录：自动挑页时这是真信号（可能漏了节），
  // 手动 `--vision-pages 22-25` 时是噪音——用户自己划的范围，26 页不转是他决定的。
  const checkTail = opts.checkTail ?? true
  // 章范围的最后一页：超出它的下一页不属于这次录入，不补也不报
  const maxPage = opts.maxPage ?? Number.MAX_SAFE_INTEGER
  const pages = [...transcripts.keys()].sort((a, b) => a - b)
  const has = new Set(pages)
  const out: ContinuityBreak[] = []
  for (const a of pages) {
    const ta = transcripts.get(a)!
    const b = a + 1
    if (!has.has(b)) {
      if (ta.continues_to_next && checkTail && b <= maxPage && !pageEndsClosed(ta.text)) {
        out.push({ from: a, to: b, why: `第 ${a} 页内容未完，但第 ${b} 页没有转录` })
      }
      continue
    }
    if (boundaries.has(b)) continue
    // 上一页正文已经写到句号收尾 → 它报的「未完」是模型的保守误判，不是真截断。
    // 不加这一条，第一章 17 页里有 3 条假警报（24→25、25→26、42→43），全是这个形态。
    if (pageEndsClosed(ta.text)) continue
    const tb = transcripts.get(b)!
    if (ta.continues_to_next && !tb.starts_mid_content) {
      out.push({ from: a, to: b, why: `第 ${a} 页内容未完，但第 ${b} 页开头没接上（中间可能缺页或漏抄）` })
    } else if (!ta.continues_to_next && tb.starts_mid_content) {
      out.push({ from: a, to: b, why: `第 ${b} 页报告承接上文，但第 ${a} 页报告内容已结束（页码可能错位）` })
    }
  }
  return out
}

/** 按 `<!-- page N -->` 的既有格式把页文本重新拼成 markdown（与 parse.ts 的 buildMarkdown 同构） */
function rebuildMarkdown(pages: ParsedPage[]): string {
  return pages.map((p) => `<!-- page ${p.page} -->\n${p.text}`).join('\n')
}

/**
 * 对指定页做视觉重转录并把文本换进文档。返回**新的** doc（不改入参）。
 *
 * 失败语义：单页失败不抛错（保留原 OCR 文本 + 记进 `failed`）。
 * 全部页都失败时抛错——那多半是模型/网络配置问题，静默降级会让人以为升级成功了。
 */
export async function upgradeExercisePages(
  doc: ParsedDocument,
  opts: UpgradePagesOptions,
): Promise<UpgradePagesResult> {
  const pages = opts.pages ?? exercisePages(doc, opts.chapter ? { chapter: opts.chapter } : {})
  const log = opts.log ?? (() => {})
  const withNative = opts.withNative ?? true
  if (pages.length === 0) {
    return { doc, upgraded: [], failed: [], suspicious: [], continuity: [], breaks: [], figures: 0, extended: [] }
  }

  // 原文本层：与图片一起发给模型（R44）。只在 `withNative` 开着时发。
  const nativeOf = new Map<number, string>()
  if (withNative) {
    for (const p of doc.pages) if (p.text?.trim()) nativeOf.set(p.page, p.text)
  }

  const run = opts.vision ?? visionOcr
  const runOpts = {
    ...(opts.dpi !== undefined ? { dpi: opts.dpi } : {}),
    ...(opts.force !== undefined ? { force: opts.force } : {}),
    ...(opts.cacheDir ? { cacheDir: opts.cacheDir } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
    ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
    ...(withNative ? { nativeText: (page: number) => nativeOf.get(page) } : {}),
  }

  const byPage = new Map<number, string>()
  const transcripts = new Map<number, PageTranscript>()
  // 自动挑页时的「自愈」：模型报告某页内容未完、而下一页没转录（第一章实测第 28 页，
  // 那句「数据链路层的 PDU 称为帧，」的下半句确实在第 29 页），就把下一页补进来再跑一轮。
  // 上限 2 轮：一轮补一页，若一直「未完」就会无限扩张，而多数情况补一两页就到节末尾了。
  const MAX_TAIL_ROUNDS = 2
  // 补页的上界取「文档页数」与「本章最后一页」里更小的那个：
  // 第一章曾一路补到第 43 页，而那是第 2 章的章首页，早跑出录入范围了
  const docLast = doc.pages.length ? Math.max(...doc.pages.map((p) => p.page)) : 0
  const maxPage = Math.min(docLast, chapterLastPage(doc, opts.chapter ? { chapter: opts.chapter } : {}))
  const manual = Boolean(opts.pages?.length)
  let pageList = [...pages]
  let extended: number[] = []
  for (let round = 0; ; round++) {
    const res = await run(opts.filePath, { ...runOpts, pages: pageList })
    for (const p of res.pages) {
      if (p.text.trim()) byPage.set(p.page, p.text)
      if (p.transcript) transcripts.set(p.page, p.transcript)
    }
    // 手动挑页时不自愈：范围是用户划的，替他扩张等于违背显式输入
    if (manual || round >= MAX_TAIL_ROUNDS) break
    const tail = checkContinuity(transcripts, { checkTail: true, maxPage }).filter(
      (b) => !pageList.includes(b.to) && b.to <= maxPage,
    )
    if (tail.length === 0) break
    const add = [...new Set(tail.map((b) => b.to))].sort((a, b) => a - b).slice(0, 4)
    extended = [...extended, ...add]
    pageList = [...new Set([...pageList, ...add])].sort((a, b) => a - b)
    // 补的页可能是正文页；它的转录结果一样要换进文档，否则补了白补
    log(`第 ${add.join(', ')} 页被上一页的「内容未完」带进来，补转录`)
  }

  const failed = pageList.filter((p) => !byPage.has(p))
  if (byPage.size === 0) {
    // 拿不到 warnings（res 在循环里），但把「失败了几页」说清楚比含糊其辞有用
    throw new Error(
      `视觉重转录全部失败（${pageList.length} 页：${pageList.slice(0, 8).join(',')}${pageList.length > 8 ? '…' : ''}）`,
    )
  }

  const suspicious: UpgradePagesResult['suspicious'] = []
  const nextPages: ParsedPage[] = doc.pages.map((p) => {
    const raw = byPage.get(p.page)
    if (raw === undefined) return p
    // **必须在这里剥 Markdown**：视觉模型把标题写成 `## 1.1.7 本节习题精选`、题号写成 `**04.**`，
    // 而 `buildOutline` / `parseSheet` 都是按纯文本行首匹配的。实测不剥的后果：
    // 12 内容节 / 2 习题 / 2 答案 退化成 10 / 1 / 0，题目从 58 变 76 且答案全丢。
    const text = stripMarkdownMarks(raw)
    const after = text.replace(/\s/g, '').length
    const before = p.text.replace(/\s/g, '').length
    // 少于原文本 60% 就可疑：视觉转录只会更准，不该大幅变短
    if (before > 200 && after < before * 0.6) suspicious.push({ page: p.page, before, after })
    return { ...p, text, char_count: after, source: 'vision' as const, warning: undefined }
  })

  // 相邻两页的对撞**总是**做（两页都转了，标记对不上就是真信号）；
  // 只有「末页未完但下一页没转」这条在手动挑页时关掉——那是用户自己划的范围。
  const breaks = checkContinuity(transcripts, {
    checkTail: !manual,
    maxPage,
    boundaries: exerciseSectionStarts(doc, opts.chapter ? { chapter: opts.chapter } : {}),
  })

  const continuity: PageContinuity[] = [...transcripts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([page, t]) => ({
      page,
      from_prev: t.starts_mid_content,
      to_next: t.continues_to_next,
      figures: t.figures.length,
      unsure: t.unsure,
      notes: t.notes,
    }))
  const figures = continuity.reduce((n, c) => n + c.figures, 0)

  log(
    `视觉重转录 ${byPage.size}/${pageList.length} 页` +
      (extended.length ? `（含自动补的 ${extended.length} 页）` : '') +
      (failed.length ? `，失败 ${failed.length} 页（保留原 OCR）` : '') +
      (suspicious.length ? `，${suspicious.length} 页字数明显变少` : '') +
      (figures ? `，图/表 ${figures} 处` : '') +
      (breaks.length ? `，跨页连续性存疑 ${breaks.length} 处` : ''),
  )
  for (const b of breaks) log(`  ⚠ ${b.why}`)

  return {
    doc: { ...doc, pages: nextPages, markdown: rebuildMarkdown(nextPages) },
    upgraded: pageList.filter((p) => byPage.has(p)),
    failed,
    suspicious,
    continuity,
    breaks,
    figures,
    /** 因「上一页内容未完」自动补进来的页 */
    extended,
  }
}
