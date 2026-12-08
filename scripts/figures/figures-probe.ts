// 配图探针：一份 PDF → 裁插图 → 挂回题干（打印挂载位置，可 --apply 落盘图床）
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/figures-probe.ts --file "xxx.pdf" [--vision] [--apply]
//     [--pages 1-3] [--out 目录] [--json out.json]
//
// 只落图片文件到 assets 目录（不写库）；题目正文只在内存里改，打印出来给你看位置对不对。

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseFile } from '../../packages/core/src/ingest/parse.js'
import { assembleQuestions, layoutDocument, layoutToSegments } from '../../packages/core/src/ingest/layout.js'
import { attachFigures, extractFigures, summarizeFigures } from '../../packages/core/src/ingest/figures.js'

interface Args {
  file: string
  vision: boolean
  apply: boolean
  pages?: number[]
  out?: string
  json?: string
}

function parseArgs(argv: string[]): Args {
  const get = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const file = get('file')
  if (!file) {
    console.error('用法：--file <pdf> [--vision] [--apply] [--pages 1-3] [--out 目录] [--json out.json]')
    process.exit(2)
  }
  const pagesRaw = get('pages')
  const pages = pagesRaw
    ? pagesRaw
        .split(',')
        .flatMap((p) => {
          const [a, b] = p.split('-')
          if (b) return Array.from({ length: Number(b) - Number(a) + 1 }, (_, i) => Number(a) + i)
          return [Number(a)]
        })
        .filter((n) => Number.isFinite(n))
    : undefined
  return {
    file,
    vision: argv.includes('--vision'),
    apply: argv.includes('--apply'),
    ...(pages ? { pages } : {}),
    ...(get('out') ? { out: get('out')! } : {}),
    ...(get('json') ? { json: get('json')! } : {}),
  }
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const args = parseArgs(process.argv.slice(2))

  const doc = await parseFile(
    args.file,
    args.vision ? { ocr: 'force', ocrEngine: 'vision', visionDpi: 200, requireOcr: true } : { ocr: 'auto' },
  )
  console.log(`解析：${doc.pages.length} 页 / ${doc.markdown.length} 字 / 体检 ${doc.text_layer?.verdict ?? '?'}`)

  const t0 = Date.now()
  const fig = await extractFigures(args.file, {
    ...(args.pages ? { pages: args.pages } : {}),
    ...(args.out ? { outDir: args.out } : {}),
  })
  console.log(`配图：${summarizeFigures(doc, fig.regions)}（${((Date.now() - t0) / 1000).toFixed(1)}s）`)
  for (const p of fig.problems) console.log(`  ⚠ ${p}`)
  for (const r of fig.regions) {
    console.log(
      `  · p${r.page} ${r.kind} ${r.width}×${r.height} ${(r.bytes / 1024).toFixed(0)}KB area=${r.area_ratio}` +
        ` | 上：${r.text_above.slice(0, 34) || '（无）'} | 下：${r.text_below.slice(0, 24) || '（无）'}`,
    )
  }
  if (fig.regions.length === 0) {
    console.log('  （这一份没有检测到插图）')
  }

  const lay = await layoutDocument(doc, { concurrency: 2, ...(args.pages ? { onlyPages: args.pages } : {}) })
  console.log(`版式：${lay.stats.blocks} 块 / complete=${lay.complete}`)
  const asm = assembleQuestions(doc, lay.pages)
  console.log(`装配：${asm.questions.length} 题`)

  const before = new Map(asm.questions.map((q) => [q, q.stem.length]))
  const att = await attachFigures(asm.questions, fig.regions, {
    ...(args.apply ? {} : { assetsDir: join(process.cwd(), 'scripts', 'output', '_figs_assets') }),
  })
  console.log(
    `挂载：${att.placed} 张已归位 / ${att.unplaced} 张没挂上 / 落盘 ${att.assets.length} 个文件` +
      (args.apply ? '（写入 apps/server/data/assets）' : '（试跑，写到 scripts/output/_figs_assets）'),
  )
  for (const p of att.problems) console.log(`  ⚠ ${p}`)

  for (const q of asm.questions) {
    if (!q.stem.includes('![](')) continue
    const idx = q.stem.indexOf('![](')
    const ctx = q.stem.slice(Math.max(0, idx - 40), idx + 60).replace(/\n/g, ' ⏎ ')
    console.log(`  · 第 ${q.no} 题（p${q.page_from}-${q.page_to}）：…${ctx}…`)
  }

  const segs = layoutToSegments(asm.questions)
  const withImg = segs.filter((s) => s.text.includes('![](')).length
  console.log(`\n段：${segs.length} 段，其中 ${withImg} 段的正文里带图`)
  for (const s of segs) {
    if (!s.text.includes('![](')) continue
    console.log(`  · ${s.label}（${s.text.length} 字）`)
  }

  if (args.json) {
    writeFileSync(
      args.json,
      JSON.stringify({ figures: fig.regions, questions: asm.questions.map((q) => ({ no: q.no, stem: q.stem })), attach: att }, null, 2),
      'utf8',
    )
    console.log(`\n已写出 ${args.json}`)
  }
  void before
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
