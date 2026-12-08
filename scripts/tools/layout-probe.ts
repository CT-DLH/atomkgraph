// 结构层探针：一份 PDF → 逐页版式块 → 按题装配
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/layout-probe.ts --file "xxx.pdf" [--vision] [--no-cache]
//     [--json out.json] [--dump]
//
// 输出三部分：
//   1. 每页的 page_role / 块数 / 未覆盖字符 / 问题
//   2. 装配出来的题（题号、字数、有没有解答、跨几页）
//   3. 与当前 segmentDocument（按字数切块）的对照——这是「结构层值不值」的直接证据

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseFile } from '../../packages/core/src/ingest/parse.js'
import { segmentDocument } from '../../packages/core/src/ingest/segment.js'
import {
  assembleQuestions,
  layoutDocument,
  layoutToSegments,
  type PageLayout,
} from '../../packages/core/src/ingest/layout.js'

interface Args {
  file: string
  vision: boolean
  noCache: boolean
  json?: string
  dump: boolean
  concurrency: number
}

function parseArgs(argv: string[]): Args {
  const get = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const file = get('file')
  if (!file) {
    console.error('用法：--file <pdf> [--vision] [--no-cache] [--json out.json] [--dump] [--concurrency 2]')
    process.exit(2)
  }
  return {
    file,
    vision: argv.includes('--vision'),
    noCache: argv.includes('--no-cache'),
    ...(get('json') ? { json: get('json')! } : {}),
    dump: argv.includes('--dump'),
    concurrency: Number(get('concurrency') ?? 2),
  }
}

function dumpBlocks(pages: PageLayout[]): void {
  for (const p of pages) {
    console.log(`  p${p.page} [${p.role}] ${p.blocks.length} 块`)
    for (const b of p.blocks) {
      const tag = b.kind.padEnd(12)
      const no = b.no ? ` no=${b.no}` : ''
      console.log(`      ${tag} ${String(b.from).padStart(3)}–${String(b.to).padStart(3)}${no}`)
    }
  }
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const args = parseArgs(process.argv.slice(2))

  const t0 = Date.now()
  const doc = await parseFile(
    args.file,
    args.vision ? { ocr: 'force', ocrEngine: 'vision', visionDpi: 200, requireOcr: true } : { ocr: 'auto' },
  )
  console.log(
    `解析：${doc.pages.length} 页 / ${doc.markdown.length} 字 / 体检 ${doc.text_layer?.verdict ?? '?'} ` +
      `（${((Date.now() - t0) / 1000).toFixed(1)}s）`,
  )
  for (const w of doc.warnings.slice(0, 5)) console.log(`  ⚠ ${w}`)

  const t1 = Date.now()
  const lay = await layoutDocument(doc, {
    useCache: !args.noCache,
    concurrency: args.concurrency,
    onRetry: (i) => console.log(`  ↻ p${i.page} 第 ${i.attempt} 次（${i.kind}）`),
  })
  console.log(
    `\n版式：${lay.stats.pages} 页 / ${lay.stats.blocks} 块 / 调用 ${lay.stats.llm_calls} 次 / ` +
      `缓存命中 ${lay.stats.cached} / 未覆盖 ${lay.stats.uncovered} 字 / ${((Date.now() - t1) / 1000).toFixed(1)}s`,
  )
  if (args.dump) dumpBlocks(lay.pages)
  if (lay.problems.length) {
    console.log('  问题：')
    for (const p of lay.problems.slice(0, 20)) console.log(`    ✗ ${p}`)
    if (lay.problems.length > 20) console.log(`    … 另有 ${lay.problems.length - 20} 条`)
  }

  const asm = assembleQuestions(doc, lay.pages)
  console.log(
    `\n装配：${asm.stats.questions} 题 / 带解答 ${asm.stats.with_solution} / 丢弃块 ${asm.stats.dropped_blocks} / ` +
      `孤立解答 ${asm.stats.orphan_solutions}`,
  )
  for (const q of asm.questions) {
    const span = q.page_from === q.page_to ? `p${q.page_from}` : `p${q.page_from}-${q.page_to}`
    const ans = q.solution.trim() ? `解答 ${q.solution.trim().length} 字` : '无解答'
    const fig = q.figures.length ? ` / 图 ${q.figures.length}` : ''
    console.log(
      `  · 第 ${q.no || '?'} 题（${span}）题干 ${q.stem.length} 字 / ${ans}${fig}` +
        `${q.options ? ` / 选项 ${q.options.length} 字` : ''}`,
    )
    console.log(`      ${q.stem.slice(0, 60).replace(/\n/g, ' ')}…`)
  }
  if (asm.problems.length) {
    console.log('  问题：')
    for (const p of asm.problems.slice(0, 15)) console.log(`    ✗ ${p}`)
  }

  // 对照：按字数切块（现状）
  const oldSegs = segmentDocument(doc, 'paper')
  const newSegs = layoutToSegments(asm.questions)
  console.log(
    `\n对照：现状 ${oldSegs.length} 块（${oldSegs.map((s) => s.text.length).join('/')} 字） → ` +
      `结构层 ${newSegs.length} 题（${newSegs.map((s) => s.text.length).join('/')} 字）`,
  )

  if (args.json) {
    writeFileSync(
      args.json,
      JSON.stringify({ file: args.file, pages: lay.pages, questions: asm.questions, problems: [...lay.problems, ...asm.problems] }, null, 2),
      'utf8',
    )
    console.log(`\n已写出 ${args.json}`)
  }
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
