// L0 文档解析（docs/15 §四）：file → ParsedDocument
//
// 三条贯穿约定（与 docs/15 §三 一致）：
//   1. 产物与诊断并存：warnings 不允许被吞，扫描页不假装解析成功。
//   2. 不做不可逆改写：解析层不试图还原 LaTeX（pypdf 输出 `ˆ`/`√` 混排，
//      本地规则无法判断那是 \int 还是 \hat），原样交给 L2 的 LLM 去判。
//   3. 空产出是失败：0 页 / 全空文本直接抛错，不返回「成功的空文档」。

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

import { OcrError, ocrPdf, type OcrOptions, type OcrResult, type OcrRunner } from './ocr.js'
import { diagnosePageText, diagnoseTextLayer, type LayerDiag } from './text-layer-quality.js'
import { visionOcr, VisionError, type VisionOcrOptions, type VisionRunner } from './vision-ocr.js'

/**
 * 解析缓存的默认目录（**按仓库根算，不按 cwd**）。
 *
 * 踩过：后端从 `apps/server` 启动时 cwd 是 `apps/server`，CLI 在仓库根跑，
 * 于是 `parse` 写进根的 `.cache/parse`、`extract` 却去 `apps/server/.cache/parse` 找，
 * 同一个 token 一边命中一边报「缓存已失效（PARSE_CACHE_MISS）」——看着像 token 编造的。
 * 所以往上找到 `pnpm-workspace.yaml` 当根；找不到（单独跑 tests）才退回 cwd。
 */
export function defaultCacheDir(): string {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return join(dir, '.cache', 'parse')
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return join(process.cwd(), '.cache', 'parse')
}

/**
 * 单页字符数低于此值且含图片 → 判为扫描页。
 * 实测（2022春微积分期末.pdf）：文本页 p1=464 / p2=523 字符，扫描页 p3–p7 = 0~22 字符。
 * 80 能干净切开这两类，且不误伤「题目很短但确实是文本层」的页。
 */
export const SCAN_PAGE_CHAR_THRESHOLD = 80

export type PageSource = 'text_layer' | 'ocr' | 'vision' | 'empty'

export interface ParsedPage {
  /** 1-based */
  page: number
  text: string
  char_count: number
  /** 页内图片数（按 PDF operator 统计）；统计失败时记 0，不因此判失败 */
  images: number
  source: PageSource
  warning?: string
  /** OCR 页的平均置信度（0–1），非 OCR 页没有该字段 */
  ocr_conf?: number
}

export interface ParsedDocument {
  title: string
  file_path: string
  /** 按页顺序拼装，页码以 HTML 注释保留，便于 L1 切分时回填 page_from/page_to */
  markdown: string
  pages: ParsedPage[]
  /** 仍**没有文字**、需要视觉解析的页码（1-based）。已 OCR 成功的页不再计入 */
  scan_pages: number[]
  warnings: string[]
  /** 文件字节的 sha256，用于缓存与「同一份文件导过没有」的判断 */
  content_hash: string
  /**
   * 文本层体检结果（R41）：` usable / mojibake / too_sparse`，附逐页字符分布。
   * 写在产物里而不只是打印，是为了让调用方（CLI 的自动选路、前端的解析提示）都能看到依据。
   */
  text_layer?: LayerDiag
  /** 本次 OCR 的元信息；没跑 OCR 时没有该字段 */
  ocr?: {
    engine: string
    /** 真正跑了（或缓存命中）的页 */
    pages: number[]
    /** 这些页仍没拿到文字 */
    failed_pages: number[]
    ms: number
    /** 页级缓存命中的页数 */
    cached: number
    /** 因为页数上限没跑的页 */
    skipped_pages: number[]
  }
}

export type OcrMode = 'auto' | 'off' | 'force'

/**
 * OCR 引擎。
 *
 * `rapidocr`：本地、离线、5–8s/页，公式必错（上下标靠字形猜）。
 * `vision`  ：调视觉模型逐字转写，30–50s/页，公式能还原——**「文本层是乱码」时唯一可用的路**
 *             （R38 实测：同一份数学卷，文本层把 `√(1-x-y)`、`∫₀²`、指数 `e/x` 全丢了，
 *              视觉转写 11 道题逐字对上，数字/符号/上下限零改写）。
 */
export type OcrEngine = 'rapidocr' | 'vision'

/** 从 engine 字符串判断是哪一类引擎（缓存命中时要靠它拒绝「换了引擎却读旧缓存」）。 */
export function ocrEngineKind(engine: string): OcrEngine {
  return engine.startsWith('vision:') ? 'vision' : 'rapidocr'
}

export interface ParseOptions {
  /** 缓存目录，默认 `defaultCacheDir()`（仓库根下的 .cache/parse，不随 cwd 漂移） */
  cacheDir?: string
  /** 默认 true。视觉解析一页是慢且计费的操作，重复上传同一份卷子不该重复付费。 */
  useCache?: boolean
  /**
   * OCR 策略（默认 auto）：
   * - `auto`  只 OCR「判定为扫描页」的页（无文本层但有图）
   * - `off`   完全不 OCR，扫描页留给视觉解析（P4）
   * - `force` 忽略文本层。rapidocr 只重跑有图的页；**vision 重跑全部页**
   *           （文本层是乱码的卷子恰恰每页都有「文本」，按图数过滤会一页都不跑）
   */
  ocr?: OcrMode
  /** OCR 引擎，默认 rapidocr。文本层是乱码时用 vision。 */
  ocrEngine?: OcrEngine
  /** 单次最多 OCR 多少页。超出的页留在 scan_pages 里，下次续跑（页缓存已按页保存）。 */
  ocrMaxPages?: number
  /** 页级缓存目录，默认 `<cwd>/.cache/ocr/<hash前16位>` */
  ocrCacheDir?: string
  /** 视觉页缓存目录，默认 `<parse 缓存根>/vision/<hash前16位>` */
  visionCacheDir?: string
  /** 视觉渲染 dpi，默认 200 */
  visionDpi?: number
  /** 视觉并发页数，默认 2 */
  visionConcurrency?: number
  /** 引擎不可用时是否抛错（默认 false → 降级并留 warning） */
  requireOcr?: boolean
  ocrScale?: number
  ocrTimeoutMs?: number
  /** 注入替代 OCR 执行器（测试用）。默认走真实侧车。 */
  ocrRunner?: OcrRunner
  /** 注入替代视觉执行器（测试用）。默认走 visionOcr。 */
  visionRunner?: VisionRunner
}

export class ParseError extends Error {
  constructor(
    message: string,
    readonly code: 'UNSUPPORTED_TYPE' | 'EMPTY_DOCUMENT' | 'PARSE_FAILED' | 'OCR_UNAVAILABLE' = 'PARSE_FAILED',
    /** 已知的页数。纯扫描件抛 EMPTY_DOCUMENT 时也要带上页数，否则调用方连「这份多长」都不知道。 */
    readonly pageCount?: number,
  ) {
    super(message)
    this.name = 'ParseError'
  }
}

function cachePathOf(cacheDir: string, hash: string): string {
  return join(cacheDir, `${hash}.json`)
}

/** 解析缓存命中后仍可用的判据（OCR 相关，见下方注释）。 */
function cacheUsable(doc: ParsedDocument, opts: ParseOptions): boolean {
  const mode: OcrMode = opts.ocr ?? 'auto'
  // 引擎变了就不能沿用旧缓存：视觉结果和 RapidOCR 结果都叫「已 OCR」，
  // 但前者有公式、后者没有。读错缓存的表现是「换了引擎，公式还是烂的」，极难查。
  if (doc.ocr && ocrEngineKind(doc.ocr.engine) !== (opts.ocrEngine ?? 'rapidocr')) return false
  if (mode === 'off') return true
  if (mode === 'force') return !!doc.ocr
  const pending = doc.pages.filter((p) => p.source === 'vision').map((p) => p.page)
  if (pending.length === 0) return true
  // 还有「没文字」的页：只有它们**全都已尝试过且失败**时才算缓存可用。
  // 否则说明上次 OCR 没跑（引擎缺失）或因页数上限被截断 → 这次应当继续跑，
  // 不然整本书第一次只 OCR 了 5 页，之后就永远卡在那 5 页。
  const attemptedFailed = new Set(doc.ocr?.failed_pages ?? [])
  return pending.every((p) => attemptedFailed.has(p))
}

async function readCache(path: string): Promise<ParsedDocument | null> {
  try {
    const raw = await readFile(path, 'utf8')
    const doc = JSON.parse(raw) as ParsedDocument
    return doc && Array.isArray(doc.pages) ? doc : null
  } catch {
    return null
  }
}

/** 解析 PDF：逐页取文本层，并按 operator 统计图片数以识别扫描页。 */
async function parsePdf(buf: Uint8Array): Promise<ParsedPage[]> {
  const unpdf = await import('unpdf')
  const pdf = await unpdf.getDocumentProxy(buf)
  const extracted = await unpdf.extractText(pdf, { mergePages: false })
  const texts: string[] = Array.isArray(extracted.text) ? extracted.text : []

  // 图片数只用于「这是不是扫描页」的辅助判据，统计失败不应让解析失败。
  const imgOps = new Set<number>()
  try {
    const pdfjs = (await unpdf.getResolvedPDFJS()) as { OPS?: Record<string, number | undefined> }
    const ops = pdfjs.OPS ?? {}
    for (const key of ['paintImageXObject', 'paintJpegXObject', 'paintImageMaskXObject']) {
      const v = ops[key]
      if (typeof v === 'number') imgOps.add(v)
    }
  } catch {
    // 拿不到 OPS 就不统计，char_count 判据仍然有效
  }

  const pages: ParsedPage[] = []
  for (let i = 0; i < pdf.numPages; i++) {
    const text = (texts[i] ?? '').trim()
    let images = 0
    if (imgOps.size > 0) {
      try {
        const page = await pdf.getPage(i + 1)
        const list = await page.getOperatorList()
        for (const fn of list.fnArray as number[]) if (imgOps.has(fn)) images++
      } catch {
        images = 0
      }
    }

    let source: PageSource
    let warning: string | undefined
    if (text.length >= SCAN_PAGE_CHAR_THRESHOLD) {
      // 「有字」不等于「字能读」：字体缺 ToUnicode 的 PDF 每页几百字符，全是 `¶` `Ò` 这种
      // glyph 编号，直接当文本层用会把整页乱码喂进模型。体检判乱码就把这页退回看图路线。
      const diag = diagnosePageText(i + 1, text)
      if (diag.verdict === 'mojibake' && images > 0) {
        source = 'vision'
        warning = `第 ${i + 1} 页文本层不可读（${diag.reason}），需视觉解析`
      } else {
        source = 'text_layer'
        if (diag.verdict === 'mojibake') warning = `第 ${i + 1} 页文本层疑似乱码（${diag.reason}），但页内无图可替代`
      }
    } else if (images > 0) {
      source = 'vision'
      warning = `第 ${i + 1} 页无文本层（${text.length} 字符，${images} 张图），需 OCR 或视觉解析`
    } else {
      source = 'empty'
      warning = `第 ${i + 1} 页无文本也无图片（${text.length} 字符）`
    }
    pages.push({ page: i + 1, text, char_count: text.length, images, source, ...(warning ? { warning } : {}) })
  }
  return pages
}

async function parsePlain(buf: Uint8Array): Promise<ParsedPage[]> {
  const text = new TextDecoder('utf8').decode(buf).trim()
  return [{ page: 1, text, char_count: text.length, images: 0, source: text ? 'text_layer' : 'empty' }]
}

function buildMarkdown(pages: ParsedPage[]): string {
  return pages
    .map((p) => `<!-- page ${p.page} -->\n${p.text}`)
    .join('\n\n')
    .trim()
}

function collectWarnings(pages: ParsedPage[], ocr?: ParsedDocument['ocr'], opts: ParseOptions = {}): string[] {
  const warnings = pages.filter((p) => p.warning).map((p) => p.warning as string)
  if (ocr) {
    const ocrPages = pages.filter((p) => p.source === 'ocr').map((p) => p.page)
    const isVision = ocrEngineKind(ocr.engine) === 'vision'
    if (ocrPages.length) {
      warnings.unshift(
        isVision
          ? `共 ${ocrPages.length} 页经视觉转写（${ocr.engine}，${Math.round(ocr.ms / 1000)}s）` +
              `；文字来自看图，可能漏行或重排公式，请重点核对题号与公式`
          : `共 ${ocrPages.length} 页经 OCR 转文本（${ocr.engine}，${Math.round(ocr.ms / 1000)}s）` +
              `；OCR 会认错字形，公式/上下标尤其不可靠，重要内容请复核`,
      )
    }
    // force + vision = 主动丢掉文本层。这件事必须写进 warnings：
    // 文本层哪怕乱码也保留了字符的原位置，出了问题还能回查；覆盖后只剩转写结果。
    if (isVision && (opts.ocr ?? 'auto') === 'force') {
      warnings.unshift('本次以视觉转写覆盖了全部页的文本层（ocr=force）；原文本层未保留，需要对照请看 PDF 原件')
    }
    if (ocr.failed_pages.length) {
      warnings.push(`OCR 未能取到文字的页：${ocr.failed_pages.join(', ')}（留待视觉解析或人工录入）`)
    }
    if (ocr.skipped_pages.length) {
      warnings.push(
        `因本次页数上限，还有 ${ocr.skipped_pages.length} 页未 OCR（${ocr.skipped_pages.slice(0, 20).join(', ')}` +
          `${ocr.skipped_pages.length > 20 ? ' …' : ''}）；页级缓存已保留，下次续跑会自动跳过已完成的页`,
      )
    }
  }
  const scanPages = pages.filter((p) => p.source === 'vision').map((p) => p.page)
  if (scanPages.length) {
    warnings.unshift(
      `共 ${scanPages.length} 页仍无文字（${scanPages.slice(0, 30).join(', ')}${scanPages.length > 30 ? ' …' : ''}），` +
        `答案/解析可能缺失`,
    )
  }
  return warnings
}

/** 侧车的页级缓存文件名（与 scripts/ocr/ocr_pdf.py 的 pNNNN.json 必须一致）。 */
function pageCacheFile(cacheDir: string, page: number): string {
  return join(cacheDir, `p${String(page).padStart(4, '0')}.json`)
}

/**
 * 对需要 OCR 的页跑侧车，并把结果合并回 pages。
 *
 * 失败语义分层（都不静默）：
 *   · 引擎不可用 → requireOcr ? 抛错 : warning（页面保持 vision）
 *   · 单页识别为空 → 该页保持 vision + warning
 *   · 整次超时/无输出 → 抛错（页缓存已落盘，下次续跑）
 */
async function applyOcr(
  pages: ParsedPage[],
  opts: ParseOptions,
  contentHash: string,
  filePath: string,
): Promise<{ ocr?: ParsedDocument['ocr']; ocrSkipped: boolean }> {
  const mode: OcrMode = opts.ocr ?? 'auto'
  if (mode === 'off') return { ocrSkipped: false }

  const targets =
    mode === 'force'
      ? pages.filter((p) => p.images > 0).map((p) => p.page)
      : pages.filter((p) => p.source === 'vision').map((p) => p.page)
  if (targets.length === 0) return { ocrSkipped: false }

  const ocrCacheDir = opts.ocrCacheDir ?? join(process.cwd(), '.cache', 'ocr', contentHash.slice(0, 16))
  // 页数上限只卡「还没缓存过的页」。已缓存的页要一起传给侧车（合并结果时要用），
  // 它们读缓存只要几毫秒。否则每次都从第 1 页数起，永远跑不到第 21 页。
  const uncached = targets.filter((p) => !existsSync(pageCacheFile(ocrCacheDir, p)))
  const fresh = uncached.slice(0, Math.max(1, opts.ocrMaxPages ?? uncached.length))
  const freshSet = new Set(fresh)
  const batch = targets.filter((p) => !uncached.includes(p) || freshSet.has(p))
  const skipped = uncached.slice(fresh.length)

  let res: OcrResult
  const runner = opts.ocrRunner ?? ocrPdf
  try {
    const runOpts: OcrOptions = {
      pages: batch,
      cacheDir: ocrCacheDir,
      ...(opts.ocrScale !== undefined ? { scale: opts.ocrScale } : {}),
      ...(opts.ocrTimeoutMs !== undefined ? { timeoutMs: opts.ocrTimeoutMs } : {}),
    }
    res = await runner(filePath, runOpts)
  } catch (e) {
    const msg = e instanceof OcrError ? `${e.message}（${e.code}）` : (e as Error).message
    if (opts.requireOcr) throw new ParseError(`OCR 不可用：${msg}`, 'OCR_UNAVAILABLE')
    for (const p of pages) {
      if (batch.includes(p.page)) {
        p.warning = `${p.warning ?? ''}${p.warning ? '；' : ''}OCR 未执行：${msg}`.trim()
      }
    }
    return { ocrSkipped: true }
  }

  const byPage = new Map(res.pages.map((p) => [p.page, p]))
  const failed: number[] = []
  for (const page of pages) {
    if (!batch.includes(page.page)) continue
    const r = byPage.get(page.page)
    if (!r || !r.text.trim()) {
      failed.push(page.page)
      const why = r?.warnings.length ? r.warnings.join('；') : '未返回该页结果'
      page.warning = `第 ${page.page} 页 OCR 无文字（${why}）`
      continue
    }
    page.text = r.text.trim()
    page.char_count = page.text.length
    page.source = 'ocr'
    page.ocr_conf = r.conf
    page.warning = undefined
    if (r.conf > 0 && r.conf < 0.7) {
      page.warning = `第 ${page.page} 页 OCR 置信度偏低（${r.conf}），建议复核`
    }
  }

  return {
    ocr: {
      engine: res.engine,
      pages: batch.filter((p) => !failed.includes(p)),
      failed_pages: failed,
      ms: res.ms,
      cached: res.pages_cached ?? 0,
      skipped_pages: skipped,
    },
    ocrSkipped: false,
  }
}

/**
 * 视觉解析：把页面渲染成图，交给视觉模型逐字转写后**替换**该页文本。
 *
 * 与 `applyOcr` 的关键差异：
 *   · 目标页不同。rapidocr 的 `force` 只挑「有图」的页，而文本层乱码的 PDF 每页都有文本、
 *     可能一张图都没有——按图数过滤会一页都不跑，静默给出「OCR 成功 0 页」。
 *     所以 vision 的 `force` = 全部页。
 *   · 失败语义更严。转写空 / 被截断都算该页失败（截断尤其危险：看起来成功，后半页的题没了）。
 */
async function applyVision(
  pages: ParsedPage[],
  opts: ParseOptions,
  contentHash: string,
  filePath: string,
): Promise<{ ocr?: ParsedDocument['ocr']; ocrSkipped: boolean }> {
  const mode: OcrMode = opts.ocr ?? 'auto'
  if (mode === 'off') return { ocrSkipped: false }

  const targets =
    mode === 'force'
      ? pages.map((p) => p.page)
      : pages.filter((p) => p.source === 'vision' || p.source === 'empty').map((p) => p.page)
  if (targets.length === 0) return { ocrSkipped: false }

  const cacheRoot = dirname(opts.cacheDir ?? defaultCacheDir())
  const cacheDir = opts.visionCacheDir ?? join(cacheRoot, 'vision', contentHash.slice(0, 16))
  const runner = opts.visionRunner ?? visionOcr

  const runOpts: VisionOcrOptions = {
    cacheDir,
    ...(mode === 'force' ? {} : { pages: targets }),
    ...(opts.visionDpi !== undefined ? { dpi: opts.visionDpi } : {}),
    ...(opts.visionConcurrency !== undefined ? { concurrency: opts.visionConcurrency } : {}),
  }

  let res: Awaited<ReturnType<VisionRunner>>
  try {
    res = await runner(filePath, runOpts)
  } catch (e) {
    const msg = e instanceof VisionError ? `${e.message}（${e.code}）` : (e as Error).message
    if (opts.requireOcr) throw new ParseError(`视觉解析不可用：${msg}`, 'OCR_UNAVAILABLE')
    for (const p of pages) {
      if (targets.includes(p.page)) {
        p.warning = `${p.warning ?? ''}${p.warning ? '；' : ''}视觉解析未执行：${msg}`.trim()
      }
    }
    return { ocrSkipped: true }
  }

  const byPage = new Map(res.pages.map((p) => [p.page, p]))
  const failed: number[] = []
  for (const page of pages) {
    if (!targets.includes(page.page)) continue
    const r = byPage.get(page.page)
    if (!r || !r.text.trim()) {
      failed.push(page.page)
      const why = r?.warnings.length ? r.warnings.join('；') : '未返回该页结果'
      page.warning = `第 ${page.page} 页视觉转写无文字（${why}）`
      continue
    }
    page.text = r.text.trim()
    page.char_count = page.text.length
    page.source = 'ocr'
    page.warning = r.warnings.length ? r.warnings.join('；') : undefined
  }

  // 注：vision 的页级缓存与页数上限都在 runner 内处理；这里只汇总结果。
  return {
    ocr: {
      engine: res.engine,
      pages: targets.filter((p) => !failed.includes(p)),
      failed_pages: failed,
      ms: res.ms,
      cached: res.pages_cached,
      skipped_pages: [],
    },
    ocrSkipped: false,
  }
}

/**
 * 按 token（= content_hash）读回已解析的文档。
 *
 * 存在理由：让 extract 阶段只传一个短 token，而不是把整篇 markdown 从前端回传——
 * 长字符串过桥会丢（与 R26 的 `content_file` 同一个理由）。读不到返回 null（缓存被清），
 * 由调用方要求重新 parse。
 */
export async function loadParsed(token: string, cacheDir?: string): Promise<ParsedDocument | null> {
  if (!token || !/^[0-9a-f]{16,}$/i.test(token)) return null
  return readCache(cachePathOf(cacheDir ?? defaultCacheDir(), token))
}

/** 解析一个文件（按扩展名分派）。未支持的类型明确报错，绝不返回空文档假装成功。 */
export async function parseFile(filePath: string, opts: ParseOptions = {}): Promise<ParsedDocument> {
  const buf = await readFile(filePath)
  const contentHash = createHash('sha256').update(buf as unknown as Buffer).digest('hex')
  const cacheDir = opts.cacheDir ?? defaultCacheDir()

  if (opts.useCache !== false) {
    const hit = await readCache(cachePathOf(cacheDir, contentHash))
    if (hit && cacheUsable(hit, opts)) return hit
  }

  const ext = extname(filePath).toLowerCase()
  let pages: ParsedPage[]
  if (ext === '.pdf') {
    pages = await parsePdf(new Uint8Array(buf as unknown as ArrayBuffer))
  } else if (ext === '.md' || ext === '.markdown' || ext === '.txt') {
    pages = await parsePlain(new Uint8Array(buf as unknown as ArrayBuffer))
  } else if (ext === '.docx') {
    throw new ParseError(`暂不支持 .docx（需引入 mammoth，见 docs/15 §四）：${filePath}`, 'UNSUPPORTED_TYPE')
  } else {
    throw new ParseError(`不支持的文件类型 ${ext || '(无扩展名)'}：${filePath}`, 'UNSUPPORTED_TYPE')
  }

  if (pages.length === 0) throw new ParseError('解析得到 0 页', 'EMPTY_DOCUMENT')

  // 体检必须在 OCR **之前**：要判的是「原始文本层能不能用」，不是「修复后的文字好不好」。
  // 顺序反了会得到一份永远绿色的体检单——视觉转写完当然没有乱码，但这时再选路已经没有意义了。
  const layerDiag = diagnoseTextLayer(pages.map((p) => ({ page: p.page, text: p.text })))

  // 先 OCR 再判「空文档」：整本扫描书的文本层就是 0 字符，先判空会让 OCR 永远没机会跑。
  const ocrEngine = opts.ocrEngine ?? 'rapidocr'
  const { ocr, ocrSkipped } =
    ocrEngine === 'vision'
      ? await applyVision(pages, opts, contentHash, filePath)
      : await applyOcr(pages, opts, contentHash, filePath)

  const totalChars = pages.reduce((n, p) => n + p.char_count, 0)
  if (totalChars === 0) {
    // 三种「为什么还是空」要分开说，否则用户不知道该改哪个开关
    const why =
      (opts.ocr ?? 'auto') === 'off'
        ? '本次 ocr=off，未尝试 OCR'
        : ocrSkipped
          ? `${ocrEngine === 'vision' ? '视觉解析' : 'OCR'} 未能执行（见 warnings）`
          : `${ocrEngine === 'vision' ? '视觉解析' : 'OCR'} 也没有取到文字`
    throw new ParseError(
      `全文 0 字符：这份文档没有任何文本层（${pages.length} 页全是图片），${why}，需要视觉解析或人工录入`,
      'EMPTY_DOCUMENT',
      pages.length,
    )
  }

  const scanPages = pages.filter((p) => p.source === 'vision').map((p) => p.page)
  const doc: ParsedDocument = {
    title: basename(filePath, ext),
    file_path: filePath,
    markdown: buildMarkdown(pages),
    pages,
    scan_pages: scanPages,
    warnings: collectWarnings(pages, ocr, opts),
    content_hash: contentHash,
    text_layer: layerDiag,
    ...(ocr ? { ocr } : {}),
  }

  // OCR 未执行（引擎缺失）时不写缓存：否则修好环境后仍会读到这份「没 OCR 的」缓存。
  if (opts.useCache !== false && !ocrSkipped) {
    try {
      await mkdir(cacheDir, { recursive: true })
      await writeFile(cachePathOf(cacheDir, contentHash), JSON.stringify(doc), 'utf8')
    } catch {
      // 缓存写失败不影响解析结果（只读环境 / 权限问题），静默继续
    }
  }
  return doc
}
