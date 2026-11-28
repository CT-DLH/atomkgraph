// 配图：PDF → 插图区域 → 裁好的 PNG → 挂回题干的 Markdown
//
// 为什么不能「直接抽内嵌图片」：实测 70 份竞赛卷，`get_image_info()` 几乎全空——
// 数字原生卷的图是纯矢量绘制（几百个 path 拼出来的三棱锥），扫描件则是整页图条带。
// 所以路径是「先定区域、再按区域重渲染」，见 scripts/ocr/extract_figures.py。
//
// 归位（比裁切更容易出错）：
//   · 不能用「第 N 张图对第 N 个标记」——跨页、一页多图、图在解答里，必然错位；
//   · 这里按三级判据归位，且**每一级都留痕**：能用题号就用题号，能用锚点文字就用锚点，
//     都不行才退到「所在页的题」，并标 `figure_unverified` 让人复核。
//     宁可标一个待复核，也不要把图塞进别的题里——图错了比缺图更难发现。

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { runProcess } from './ocr.js'
import type { ParsedDocument } from './parse.js'
import { composeQuestionText, normalizeQuestionNo, questionNoKey, type LayoutQuestion } from './layout.js'

export interface FigureRegion {
  /** 1-based */
  page: number
  bbox: [number, number, number, number]
  png: string
  width: number
  height: number
  bytes: number
  /** 占页面面积比 */
  area_ratio: number
  /** 区内文字 bbox 面积占比。>0.2 基本就是公式块/正文块，侧车已经滤掉了 */
  text_ratio?: number
  /** 参与聚簇的绘图指令数 */
  items: number
  /** 所在页高度（pt）。用来判断图在页面上半还是下半——多题页兜底时唯一的依据 */
  page_height?: number
  /** 图上方最近的一行正文（可能为空：图在页首、或上一页） */
  text_above: string
  text_below: string
  kind: 'vector' | 'raster'
}

export interface FigureOptions {
  /** python 可执行文件，默认 AKG_OCR_PYTHON，再退 python/python3 */
  python?: string
  /** PNG 输出目录，默认 <仓库根>/.cache/figures/<hash> */
  outDir?: string
  dpi?: number
  pad?: number
  gap?: number
  minArea?: number
  pages?: number[]
  force?: boolean
  /**
   * 整页位图页（教材常见「整页 JPX 图 + 可读 OCR 文本层」）启用位图子图检测：
   * 涂白文字 → 非白连通域 → 合并相邻子框。默认关，因为矢量竞赛卷用不到，
   * 而且开启后每页多一次整页栅格化。
   */
  rasterRegions?: boolean
  timeoutMs?: number
}

export interface FigureResult {
  regions: FigureRegion[]
  problems: string[]
  ms: number
}

function resolveFigureScript(): string | null {
  const direct = join(process.cwd(), 'scripts', 'ocr', 'extract_figures.py')
  if (existsSync(direct)) return direct
  let dir = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  for (let i = 0; i < 6; i++) {
    const p = join(dir, 'scripts', 'ocr', 'extract_figures.py')
    if (existsSync(p)) return p
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

function pickPython(explicit?: string): string {
  if (explicit) return explicit
  if (process.env.AKG_OCR_PYTHON) return process.env.AKG_OCR_PYTHON
  return 'python'
}

/**
 * 把侧车的「静默页」诊断变成人能看懂的 problems。
 *
 * 抽成纯函数是为了能钉测试：过去这类页产出 0 张图却什么也不报，
 * 流水线一路绿灯，用户以为「这份教材没有图」。
 */
export function figureDiagnosticsProblems(
  diag: { silent_pages?: number[] } | undefined,
  rasterRegions: boolean,
): string[] {
  const silent = diag?.silent_pages ?? []
  if (!silent.length) return []
  const list = silent.slice(0, 12).join(', ') + (silent.length > 12 ? '…' : '')
  return [
    rasterRegions
      ? `第 ${list} 页是整页位图，位图子图检测也没找到图（这些页可能本来就没有插图）`
      : `第 ${list} 页是整页位图（矢量聚簇不适用），本次产出 0 张图；` +
        '若要从位图里裁插图，请开启 rasterRegions（CLI: --raster-figures）',
  ]
}

/** 区域提取：调 python 侧车（PyMuPDF 画矢量图，比例尺与页面无关）。 */
export async function extractFigures(pdfPath: string, opts: FigureOptions = {}): Promise<FigureResult> {
  const problems: string[] = []
  const script = resolveFigureScript()
  if (!script) {
    return { regions: [], problems: ['找不到 scripts/ocr/extract_figures.py'], ms: 0 }
  }
  const outDir = opts.outDir ?? join(process.cwd(), '.cache', 'figures', createHash('sha1').update(pdfPath).digest('hex').slice(0, 12))
  const args = [script, '--pdf', pdfPath, '--out-dir', outDir, '--dpi', String(opts.dpi ?? 220)]
  if (opts.pad !== undefined) args.push('--pad', String(opts.pad))
  if (opts.gap !== undefined) args.push('--gap', String(opts.gap))
  if (opts.minArea !== undefined) args.push('--min-area', String(opts.minArea))
  if (opts.pages?.length) args.push('--pages', opts.pages.join(','))
  if (opts.force) args.push('--force')
  if (opts.rasterRegions) args.push('--raster-regions')

  const r = await runProcess(pickPython(opts.python), args, { timeoutMs: opts.timeoutMs ?? 180_000 })
  if (!r.stdout.trim()) {
    return { regions: [], problems: [`配图侧车没有输出（code=${r.code}）：${r.stderr.slice(-200)}`], ms: 0 }
  }
  let parsed: {
    error?: string
    pages?: Array<{ page: number; width?: number; height?: number; regions: Array<Record<string, unknown>> }>
    diagnostics?: {
      raster_regions_enabled?: boolean
      fullpage_raster_pages?: number
      silent_pages?: number[]
      regions_total?: number
    }
    ms?: number
  }
  try {
    parsed = JSON.parse(r.stdout) as typeof parsed
  } catch {
    return { regions: [], problems: [`配图侧车输出不是 JSON：${r.stdout.slice(0, 200)}`], ms: 0 }
  }
  if (parsed.error) return { regions: [], problems: [parsed.error], ms: parsed.ms ?? 0 }

  // 整页位图 + 无矢量绘图 + 0 区域：过去是**完全静默**的（王道教材 p14–18 产出 0 张图，
  // 流水线照常报成功）。现在至少要说清「为什么没有图」以及「怎么才能拿到」。
  problems.push(...figureDiagnosticsProblems(parsed.diagnostics, !!opts.rasterRegions))

  const regions: FigureRegion[] = []
  for (const p of parsed.pages ?? []) {
    for (const raw of p.regions) {
      const bbox = raw.bbox as number[] | undefined
      if (!bbox || bbox.length !== 4) continue
      regions.push({
        page: p.page,
        bbox: bbox as [number, number, number, number],
        png: String(raw.png ?? ''),
        width: Number(raw.width ?? 0),
        height: Number(raw.height ?? 0),
        bytes: Number(raw.bytes ?? 0),
        area_ratio: Number(raw.area_ratio ?? 0),
        ...(raw.text_ratio !== undefined ? { text_ratio: Number(raw.text_ratio) } : {}),
        items: Number(raw.items ?? 0),
        text_above: String(raw.text_above ?? ''),
        text_below: String(raw.text_below ?? ''),
        kind: raw.kind === 'raster' ? 'raster' : 'vector',
        ...(Number(p.height) > 0 ? { page_height: Number(p.height) } : {}),
      })
    }
  }
  return { regions, problems, ms: parsed.ms ?? 0 }
}

/** 归一比较用：去掉空白、标点、LaTeX 命令，只留汉字字母数字。 */
function norm(s: string): string {
  return s
    .replace(/\\[a-zA-Z]+/g, '')
    .replace(/[{}$\\^_\s\u3000]/g, '')
    .replace(/[，,。.、;；:：!！?？()（）[\]【】"'“”‘’…—]/g, '')
}

/** 从锚点行里认题号：`四、(本题 15 分)` / `17. 设三棱锥` */
export function questionNoFromAnchor(text: string): string | null {
  const m = text.trim().match(/^(?:第\s*)?([一二三四五六七八九十百]+|\d{1,3})\s*(?:题|[、.．)）])/)
  return m ? (m[1] ?? null) : null
}

export interface AttachOptions {
  /** 图片落盘目录（server 的图床），默认 apps/server/data/assets */
  assetsDir?: string
  /** Markdown 里用的 URL 前缀 */
  urlPrefix?: string
  /** 落盘用的文件名前缀，便于按批次清理 */
  namePrefix?: string
}

export interface AttachResult {
  placed: number
  unplaced: number
  problems: string[]
  /** 落盘后的 asset 名（相对 assetsDir） */
  assets: Array<{ png: string; asset: string; url: string }>
}

/**
 * 把区域图落盘并插进题干。
 *
 * 三级归位（依次尝试，命中即止）：
 *   1. 锚点行开头的题号 → 对应那道题（跨 OCR 管线也稳，因为题号是数字）；
 *   2. 锚点行文字（≥8 字）在题干里出现 → 插在它后面（图常在图注上方）；
 *   3. 该页覆盖的题 → 只有**恰好一道**时才敢放，否则标 unverified 且只挂到该页最后一道题上。
 *
 * 第 3 级是明知的妥协：竞赛卷常见「一页两三题」，图在哪道题里只有版面知道。
 * 所以它一定带 `figure_unverified`，让复核的人先看图。
 */
export async function attachFigures(
  questions: LayoutQuestion[],
  regions: FigureRegion[],
  opts: AttachOptions = {},
): Promise<AttachResult> {
  const assetsDir = opts.assetsDir ?? join(process.cwd(), 'apps', 'server', 'data', 'assets')
  const urlPrefix = opts.urlPrefix ?? '/api/assets'
  const prefix = opts.namePrefix ?? 'fig'
  await mkdir(assetsDir, { recursive: true })

  const problems: string[] = []
  const assets: AttachResult['assets'] = []
  let placed = 0
  let unplaced = 0

  const byNo = new Map<string, LayoutQuestion>()
  for (const q of questions) {
    const key = questionNoKey(q.no)
    if (key) byNo.set(key, q)
  }

  for (const r of regions) {
    if (!r.png || !existsSync(r.png)) {
      unplaced++
      problems.push(`p${r.page} 的配图没有 PNG（${r.png}），未挂载`)
      continue
    }
    // 内容寻址：同一张图重复出现只落一份
    const buf = await readFile(r.png)
    const hash = createHash('sha1').update(buf).digest('hex').slice(0, 12)
    const asset = `${prefix}-${hash}.png`
    const dest = join(assetsDir, asset)
    if (!existsSync(dest)) await copyFile(r.png, dest)
    const url = `${urlPrefix}/${asset}`
    assets.push({ png: r.png, asset, url })
    const markdown = `\n\n![](${url})\n\n`

    // 1) 题号
    const anchorText = r.text_above || r.text_below
    const no = questionNoFromAnchor(anchorText)
    if (no) {
      const q = byNo.get(questionNoKey(no))
      if (q) {
        const ins = insertMarkdown(q.stem, anchorText, markdown)
        q.stem = ins.text
        if (!ins.anchored) {
          // 锚点行来自 PDF 文本层，题干来自 OCR（或反过来）——两套字永远对不上。
          // 这时图只能落在题干末尾，位置多半不对，必须让人看一眼。
          q.problems.push(`p${r.page} 的图按题号挂上了，但锚点行没能在题干里定位，已放在题干末尾`)
          problems.push(`p${r.page} 的图挂在第 ${no} 题末尾（锚点行没匹配上，位置需复核）`)
        }
        placed++
        continue
      }
    }

    // 2) 锚点文字
    if (anchorText.length >= 8) {
      const key = norm(anchorText).slice(0, 8)
      const hit = questions.find((q) => norm(q.stem).includes(key))
      if (hit) {
        const ins = insertMarkdown(hit.stem, anchorText, markdown)
        hit.stem = ins.text
        if (!ins.anchored) {
          hit.problems.push(`p${r.page} 的图按文字锚点挂上了，但锚点没在题干里定位，已放在题干末尾`)
          problems.push(`p${r.page} 的图挂在题干末尾（文字锚点没匹配上，位置需复核）`)
        }
        placed++
        continue
      }
    }

    // 3) 所在页兜底
    const onPage = questions.filter((q) => q.page_from <= r.page && q.page_to >= r.page)
    if (onPage.length === 1) {
      const q = onPage[0]!
      q.stem = `${q.stem}${markdown}`
      q.problems.push(`p${r.page} 有配图，按「该页只有这一题」挂载，位置可能不准`)
      placed++
      continue
    }
    if (onPage.length > 1) {
      // 多题页：按图在页面的上下半来猜。上半 → 该页第一题，下半 → 最后一题。
      // 这只是「不让图丢掉」的兜底，一定标待复核——版面归属本来只有看图才知道。
      const mid = (r.bbox[1] + r.bbox[3]) / 2
      const rel = r.page_height ? mid / r.page_height : 0.5
      const q = rel < 0.55 ? onPage[0]! : onPage[onPage.length - 1]!
      q.stem = `${q.stem}${markdown}`
      q.problems.push(`p${r.page} 有配图但该页有 ${onPage.length} 道题，按纵向位置暂挂，需复核`)
      problems.push(`p${r.page} 的配图无法确定属于哪道题（该页 ${onPage.length} 题），已暂挂并标待复核`)
      placed++
      continue
    }
    unplaced++
    problems.push(`p${r.page} 的配图找不到任何题目可挂`)
  }

  // 图插的是 stem，正文要重算——否则「图裁出来了、也落盘了，就是没进题目」
  for (const q of questions) if (q.problems.length || q.stem.includes(urlPrefix)) q.text = composeQuestionText(q)

  return { placed, unplaced, problems, assets }
}

/**
 * 在 anchor 之后插入图片；anchor 找不到就追加到末尾。
 *
 * 返回 `anchored` 是要紧的：追加到末尾**看起来**和插对位置一模一样（图都在题干里），
 * 只有人翻到那道题才知道图跑到了解答后面。调用方必须据此标待复核。
 */
function insertMarkdown(stem: string, anchor: string, markdown: string): { text: string; anchored: boolean } {
  const a = anchor.trim()
  if (a) {
    const at = stem.indexOf(a)
    if (at >= 0) {
      const end = at + a.length
      return { text: `${stem.slice(0, end)}${markdown}${stem.slice(end)}`, anchored: true }
    }
    // 锚点可能被换行切断：退一步用前 10 个字
    const head = a.slice(0, 10)
    const at2 = head.length >= 6 ? stem.indexOf(head) : -1
    if (at2 >= 0) {
      const end = at2 + head.length
      return { text: `${stem.slice(0, end)}${markdown}${stem.slice(end)}`, anchored: true }
    }
  }
  return { text: `${stem}${markdown}`, anchored: false }
}

/** 一条题（或整份卷）的配图统计，给报告用。 */
export function summarizeFigures(doc: ParsedDocument, regions: FigureRegion[]): string {
  const byPage = new Map<number, number>()
  for (const r of regions) byPage.set(r.page, (byPage.get(r.page) ?? 0) + 1)
  const pages = [...byPage.entries()].sort((a, b) => a[0] - b[0]).map(([p, n]) => `p${p}×${n}`)
  return `${doc.pages.length} 页 / ${regions.length} 张图${pages.length ? `（${pages.join(' ')}）` : ''}`
}

/** 题干里的图 URL。文件名是内容寻址的，所以正则认死这条路由就够。 */
const FIGURE_URL = /\/api\/assets\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp)/g

export function figureUrlsIn(text: string): string[] {
  return [...new Set(text.match(FIGURE_URL) ?? [])]
}

/**
 * 结构层题目 → 「归一题号 → 该题挂上的图」。必须在 `attachFigures` 之后调用。
 *
 * 用归一题号而不是原始 `no` 当键：`一(1)` / `一（1）` / `一（1）` 三种写法在源文里都出现过，
 * 按原样做键会在「切分」和「抽题」两个阶段之间静默失配——图就再也补不回来了。
 */
export function collectFiguresByQuestion(questions: LayoutQuestion[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const q of questions) {
    const urls = figureUrlsIn(q.stem)
    if (urls.length === 0) continue
    const key = questionNoKey(q.no)
    if (!key) continue
    out.set(key, [...(out.get(key) ?? []), ...urls])
  }
  return out
}

export interface RepairResult {
  /** 补回的图张数 */
  repaired: number
  /** 原题有图、但抽题结果里对不上号（题号缺失/计数不一致）→ 图落不进去 */
  unmapped: number
  problems: string[]
}

/**
 * 抽题后校验：原题里的配图有没有在模型输出里活下来。
 *
 * 图是**随原文一起**送进模型的（就在题干原来的位置上），照抄就不会丢。但它确实会丢，
 * 尤其是「图在题末、题干以『如图所示』收尾」那种排法——模型重述题干时顺手把
 * 那一行 `![](...)` 当成噪音删掉，而统计行完全正常。所以这里按题号逐题核对、缺的补回。
 *
 * 补的位置：有 `【参考解答】` 就插在它前面（插到解答后面会把图算进解答里，位置更错），
 * 否则接在正文末尾，并标待复核——位置只能人看。
 */
export function repairExtractedFigures(
  questions: Array<{
    question_no?: string
    content: string
    source_detail: string
    issues?: string[]
    needs_review?: boolean
  }>,
  byQuestion: Map<string, string[]>,
): RepairResult {
  const result: RepairResult = { repaired: 0, unmapped: 0, problems: [] }
  if (byQuestion.size === 0) return result

  const matched = new Set<string>()
  for (const q of questions) {
    const key = q.question_no ? questionNoKey(q.question_no) : ''
    if (!key) continue
    const urls = byQuestion.get(key)
    if (!urls?.length) continue
    matched.add(key)

    const have = new Set(figureUrlsIn(q.content))
    const missing = urls.filter((u) => !have.has(u))
    if (missing.length === 0) continue
    const markdown = missing.map((u) => `\n\n![](${u})\n\n`).join('')
    const at = q.content.indexOf('【参考解答】')
    q.content = at >= 0 ? `${q.content.slice(0, at)}${markdown}${q.content.slice(at)}` : `${q.content}${markdown}`
    q.issues = [...(q.issues ?? []), `原题有 ${missing.length} 张配图，抽题时没带出来，已补回题干`]
    q.needs_review = true
    result.repaired += missing.length
  }

  for (const [key, urls] of byQuestion) {
    if (matched.has(key)) continue
    result.unmapped += urls.length
    result.problems.push(`第 ${key} 题的 ${urls.length} 张配图找不到对应题目（题号缺失或喂/回题数不一致）`)
  }
  return result
}
