// 整本扫描书离线 OCR：一次跑完 → 落成 ParsedDocument 缓存 → 后续 extract 直接用 token。
//
// 为什么要有这个脚本（而不是只靠 POST /api/ingest/parse）：
//   318 页 × ~4.5s ≈ 25 分钟，任何 HTTP 请求都不该挂这么久。路由里 ocr_max_pages 默认 20，
//   是给「传一份卷子顺手 OCR」用的；整本书应该离线跑一次，之后按 token 走抽取。
//
// 特性：
//   · 页级缓存（.cache/ocr/<hash16>/pNNNN.json）：中断重跑自动跳过已完成页
//   · 产出 <目录>/<文件名>.ocr.md（带 <!-- page N --> 标记，可直接喂 /api/ingest/extract 的 markdown）
//   · 产出 .cache/parse/<content_hash>.json（与在线路径同一份结构 → 可用 token 走 extract）
//   · OCR 只做识别，不做 LaTeX 还原：上下标/公式会错，交给后面的 LLM 抽取去理解，别当原文引用
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/ocr-book.ts "<pdf>" [--pages 1-40] [--scale 2] [-o out.md]

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

import { ocrPdf, ocrStatus } from '../../packages/core/src/ingest/ocr.js'
import type { ParsedDocument, ParsedPage } from '../../packages/core/src/ingest/parse.js'

try {
  process.loadEnvFile(join(process.cwd(), '.env'))
} catch {
  /* 没有 .env 也能跑，靠 PATH 探测 */
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main(): Promise<void> {
  const pdf = process.argv[2]
  if (!pdf || pdf.startsWith('--')) {
    console.error('用法: node .../tsx scripts/ocr-book.ts "<pdf>" [--pages 1-40] [--scale 2] [-o out.md]')
    process.exit(2)
  }
  if (!existsSync(pdf)) {
    console.error(`找不到文件：${pdf}`)
    process.exit(2)
  }

  const status = await ocrStatus()
  if (!status.available) {
    console.error(`OCR 引擎不可用：${status.reason}`)
    process.exit(2)
  }
  console.log(`引擎: ${status.python}`)

  const buf = await readFile(pdf)
  const hash = createHash('sha256').update(buf).digest('hex')
  const scale = Number(arg('--scale') ?? 2.0)
  const pageSpec = arg('--pages')
  const outPath = arg('-o') ?? join(dirname(pdf), `${basename(pdf, extname(pdf))}.ocr.md`)
  const cacheDir = join(process.cwd(), '.cache', 'ocr', hash.slice(0, 16))

  // --pages 支持 "1-40,55"；不传 = 全文
  let pages: number[] | undefined
  if (pageSpec) {
    pages = []
    for (const part of pageSpec.split(',')) {
      const [a, b] = part.split('-')
      const lo = Number(a)
      const hi = b === undefined ? lo : Number(b)
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
        console.error(`--pages 写法不合法：${pageSpec}（示例 1-40,55）`)
        process.exit(2)
      }
      for (let p = lo; p <= hi; p++) pages.push(p)
    }
  }

  const t0 = Date.now()
  const res = await ocrPdf(pdf, { pages, scale, cacheDir, timeoutMs: 3 * 60 * 60 * 1000 })
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)

  const parsed: ParsedPage[] = res.pages
    .slice()
    .sort((a, b) => a.page - b.page)
    .map((p) => ({
      page: p.page,
      text: p.text.trim(),
      char_count: p.text.trim().length,
      images: p.images,
      source: p.text.trim() ? 'ocr' : 'vision',
      ...(p.text.trim() ? { ocr_conf: p.conf } : {}),
      ...(p.text.trim() ? {} : { warning: `第 ${p.page} 页 OCR 无文字（${p.warnings.join('；') || '未知原因'}）` }),
    }))

  const markdown = parsed.map((p) => `<!-- page ${p.page} -->\n${p.text}`).join('\n\n').trim()
  await writeFile(outPath, `${markdown}\n`, 'utf8')

  const failed = parsed.filter((p) => p.source === 'vision').map((p) => p.page)
  const totalChars = parsed.reduce((n, p) => n + p.char_count, 0)
  const doc: ParsedDocument = {
    title: basename(pdf, extname(pdf)),
    file_path: pdf,
    markdown,
    pages: parsed,
    scan_pages: failed,
    warnings: [
      `OCR（${res.engine}, ${scale}x）转换 ${parsed.length - failed.length} 页，用时 ${elapsed}s`,
      ...(failed.length ? [`${failed.length} 页未取到文字：${failed.slice(0, 30).join(', ')}`] : []),
      '⚠️ OCR 逐字识别但不还原公式：上下标/分式/符号会错，抽取时按语义理解，不要当原文引用',
    ],
    content_hash: hash,
    ocr: {
      engine: res.engine,
      pages: parsed.filter((p) => p.source === 'ocr').map((p) => p.page),
      failed_pages: failed,
      ms: res.ms,
      cached: res.pages_cached ?? 0,
      skipped_pages: [],
    },
  }

  const docCache = join(process.cwd(), '.cache', 'parse', `${hash}.json`)
  await mkdir(dirname(docCache), { recursive: true })
  await writeFile(docCache, JSON.stringify(doc), 'utf8')

  const avg = res.pages.filter((p) => p.chars > 0).map((p) => p.conf)
  const avgConf = avg.length ? (avg.reduce((a, b) => a + b, 0) / avg.length).toFixed(3) : '-'
  console.log(
    [
      `完成：${parsed.length} 页 / ${totalChars} 字 / ${elapsed}s（约 ${(Number(elapsed) / parsed.length).toFixed(2)}s/页）`,
      `平均置信度 ${avgConf}；缓存命中 ${doc.ocr?.cached ?? 0} 页`,
      failed.length ? `未识别页：${failed.slice(0, 20).join(', ')}${failed.length > 20 ? ' …' : ''}` : '全部页都有文字',
      `Markdown → ${outPath}`,
      `解析缓存 → ${docCache}`,
      `后续抽取：POST /api/ingest/extract {"token":"${hash}","mode":"material"}`,
    ].join('\n'),
  )
}

await main()
