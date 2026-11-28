// 插图占位台账（第 3 章流水线的「图片提取占位」交付物）。
//
// `vision-clean --assets` 会把 bbox 注释行替换成 `![图注](/api/assets/fig-xxx.png)`，
// 但 md 本身看不出：一共几张图、哪页的图还没裁出来、哪些文件丢了、哪张要人工复核。
// 这个脚本只读 md 与 assets 目录，产出一份可核对的清单（JSON + Markdown 表），
// **不改 md、不裁图、不写库**。
//
// 用法：
//   npx tsx scripts/figure-inventory.ts --md <clean.md> [--assets <dir>] [--out <前缀>]
//
// 约定：任何自动裁图都标 `needs_review=true`（教材流水线的一贯约束：
// 图挂错题比缺图更难发现，必须留「位置需复核」的痕）。

import { existsSync, readFileSync } from 'node:fs'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export interface FigureEntry {
  page: number
  /** 图号，如 3.14；从图注或 bbox 注释里取 */
  no: string
  caption: string
  /** 已替换成图片引用时的 URL；未替换则为空 */
  imageUrl: string
  /** assets 目录里对应的本地文件（能定位到才算） */
  assetPath: string
  /** 本地文件是否存在 */
  assetExists: boolean
  /** 仍是 `<!-- fig:N|bbox=… -->` 的占位（没开 --assets 或裁图失败） */
  placeholder: boolean
  /** 自动裁图一律要人工复核位置 */
  needsReview: boolean
  problems: string[]
}

export interface Inventory {
  source: string
  pages: number[]
  figures: FigureEntry[]
  summary: {
    pages: number
    figures: number
    withImage: number
    placeholders: number
    missingAssets: number
    needsReview: number
  }
  problems: string[]
}

const CAPTION_RE = /^⟦\s*图\s*([^：:]+?)\s*[：:]\s*(.+?)\s*⟧\s*$/
const IMAGE_RE = /^!\[([^\]]*)\]\(([^)]+)\)\s*$/
const BOX_RE = /^<!--\s*fig:([^|\s]+)\s*\|\s*bbox\s*=\s*([^>]*?)\s*-->\s*$/

function get(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

/** URL 里只认文件名，防路径穿越（与 server 的 assets 路由同一口径）。 */
function safeAssetPath(assetsDir: string, url: string): string {
  const name = basename(url.split('?')[0] ?? '')
  if (!/^[\w-]+\.(png|jpg|jpeg|webp|svg)$/i.test(name)) return ''
  return join(assetsDir, name)
}

export function buildInventory(md: string, opts: { source?: string; assetsDir?: string } = {}): Inventory {
  const pages: number[] = []
  const figures: FigureEntry[] = []
  const problems: string[] = []
  // 没给 assets 目录时只统计「有没有图片引用」，不把「没校验」误报成「文件丢了」
  const checkAssets = Boolean(opts.assetsDir)
  if (!checkAssets) problems.push('未指定 --assets，未校验本地图片文件')
  let page = 0
  let pendingCaption: { no: string; caption: string } | null = null

  for (const rawLine of md.split(/\r?\n/)) {
    const line = rawLine.trim()
    const pm = /^<!--\s*page\s+(\d+)\s*-->\s*$/.exec(line)
    if (pm) {
      page = Number(pm[1])
      if (!pages.includes(page)) pages.push(page)
      pendingCaption = null
      continue
    }
    const cm = CAPTION_RE.exec(line)
    if (cm) {
      // 图注行先记着；下一行的图片引用 / bbox 注释决定它最终落到哪一条
      pendingCaption = { no: (cm[1] ?? '').trim(), caption: (cm[2] ?? '').trim() }
      continue
    }
    const im = IMAGE_RE.exec(line)
    if (im) {
      const caption = (im[1] ?? '').trim()
      const url = (im[2] ?? '').trim()
      const no = pendingCaption?.no ?? /图\s*([\d.]+)/.exec(caption)?.[1] ?? ''
      const assetPath = opts.assetsDir ? safeAssetPath(opts.assetsDir, url) : ''
      const exists = Boolean(assetPath) && existsSync(assetPath)
      const item: FigureEntry = {
        page,
        no,
        caption: pendingCaption?.caption ?? caption,
        imageUrl: url,
        assetPath,
        assetExists: exists,
        placeholder: false,
        needsReview: true,
        problems: [],
      }
      if (!no) item.problems.push('认不出图号')
      if (checkAssets && !exists) {
        item.problems.push('本地图文件不存在（或 URL 不是图床文件名）')
        problems.push(`第 ${page} 页图 ${no || '(无号)'}：找不到本地文件 ${url}`)
      }
      figures.push(item)
      pendingCaption = null
      continue
    }
    const bm = BOX_RE.exec(line)
    if (bm) {
      const no = (bm[1] ?? '').trim()
      const bbox = (bm[2] ?? '').trim()
      figures.push({
        page,
        no,
        caption: pendingCaption?.caption ?? '',
        imageUrl: '',
        assetPath: '',
        assetExists: false,
        placeholder: true,
        needsReview: true,
        problems: [`仍是 bbox 占位（未裁图）：${bbox}`],
      })
      pendingCaption = null
      continue
    }
    // 图注后面没有紧跟图片/占位：多半是模型漏写了 bbox，必须点名
    if (pendingCaption && line && !line.startsWith('<!--')) {
      problems.push(`第 ${page} 页图 ${pendingCaption.no}：图注后没有图片引用或 bbox 占位`)
      figures.push({
        page,
        no: pendingCaption.no,
        caption: pendingCaption.caption,
        imageUrl: '',
        assetPath: '',
        assetExists: false,
        placeholder: true,
        needsReview: true,
        problems: ['图注后缺少图片引用 / bbox 占位'],
      })
      pendingCaption = null
    }
  }
  if (pendingCaption) {
    figures.push({
      page,
      no: pendingCaption.no,
      caption: pendingCaption.caption,
      imageUrl: '',
      assetPath: '',
      assetExists: false,
      placeholder: true,
      needsReview: true,
      problems: ['文件末尾的图注没有对应图片引用'],
    })
  }

  return {
    source: opts.source ?? '',
    pages,
    figures,
    summary: {
      pages: pages.length,
      figures: figures.length,
      withImage: figures.filter((f) => Boolean(f.imageUrl)).length,
      placeholders: figures.filter((f) => f.placeholder).length,
      missingAssets: checkAssets ? figures.filter((f) => Boolean(f.imageUrl) && !f.assetExists).length : 0,
      needsReview: figures.filter((f) => f.needsReview).length,
    },
    problems,
  }
}

/** Markdown 表：一页一张地让人工核对「图号 / 图注 / 文件 / 需复核」。 */
export function inventoryMarkdown(inv: Inventory): string {
  const lines = [
    `# 插图占位台账 · ${inv.source || '(未命名)'}`,
    '',
    `共 ${inv.summary.pages} 页 / ${inv.summary.figures} 张图：` +
      `已裁图 ${inv.summary.withImage}、纯占位 ${inv.summary.placeholders}、` +
      `缺文件 ${inv.summary.missingAssets}；**全部 ${inv.summary.needsReview} 张需人工复核位置**。`,
    '',
    '| 页 | 图号 | 图注 | 图片文件 | 状态 |',
    '| --- | --- | --- | --- | --- |',
  ]
  for (const f of inv.figures) {
    const cap = f.caption.replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 60)
    const file = f.assetPath ? basename(f.assetPath) : (f.imageUrl || '(无)')
    const state = f.placeholder ? '占位（未裁图）' : f.assetExists ? '已裁图 · 位置需复核' : '⚠ 缺文件'
    lines.push(`| ${f.page} | ${f.no || '-'} | ${cap} | \`${file}\` | ${state} |`)
  }
  if (inv.problems.length) {
    lines.push('', '## 需要看的问题', '', ...inv.problems.map((p) => `- ${p}`))
  }
  return lines.join('\n') + '\n'
}

const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/scripts/figure-inventory.ts')
if (isMain) {
  const mdPath = get(process.argv.slice(2), 'md')
  if (!mdPath) {
    console.error('用法：npx tsx scripts/figure-inventory.ts --md <clean.md> [--assets <dir>] [--out <前缀>]')
    process.exit(2)
  }
  const assetsDir = get(process.argv.slice(2), 'assets')
  const md = readFileSync(resolve(mdPath), 'utf8')
  const inv = buildInventory(md, {
    source: basename(mdPath),
    ...(assetsDir ? { assetsDir: resolve(assetsDir) } : {}),
  })
  const out = resolve(get(process.argv.slice(2), 'out') ?? join(dirname(resolve(mdPath)), 'figures'))
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(`${out}.json`, JSON.stringify(inv, null, 2), 'utf8')
  writeFileSync(`${out}.md`, inventoryMarkdown(inv), 'utf8')
  console.log(
    `${inv.summary.pages} 页 / ${inv.summary.figures} 张图｜已裁 ${inv.summary.withImage}｜` +
      `占位 ${inv.summary.placeholders}｜缺文件 ${inv.summary.missingAssets}`,
  )
  if (inv.problems.length) console.log(`问题 ${inv.problems.length} 条，见 ${out}.md`)
  console.log(`已写出 ${out}.json / ${out}.md`)
}
