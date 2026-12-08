// 语料编目 / 卷组规划 CLI（题目流水线的第 0 步）
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/corpus-plan.ts \
//     --dir "D:/path/真题" [--text-dir "scripts/output/xxx-text"] [--out plan.json] \
//     [--max-files 400] [--skip-pdf] [--no-plan]
//
// `--text-dir` 挂 Office 转写产物目录（由 scripts/ocr/extract_office.py 生成），
// 让 docx/pptx 也能进全局视图；不传就只看 PDF，其它格式会被静默漏掉。
//
// `--skip-pdf` 只编目 md/txt，跳过原 PDF。视觉清洗链路（R59）产出 `.clean.md` 后
// 必须加它，否则编目会回头读那份脏文本层，甚至整本被判成扫描件。
//
// `--no-plan` 只编目（读文本层，不调模型），用来先看清「这批文件长什么样」。
// 默认会再花一次模型调用，把文件分成「卷组」：哪份是题、哪份是答案、哪几份是同一场考试。
//
// 这一层**不写库、不抽题**。产出的 plan.json 是后面按组抽题的输入。

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { catalogCorpus, executableGroups, parseTextDirs, planCorpus, type CorpusPlan } from '../../packages/core/src/ingest/corpus.js'

interface Args {
  dir: string
  out: string
  maxFiles?: number
  noPlan: boolean
  /** Office 转写产物目录，逗号分隔可传多个 */
  textDirs: string[]
  /** 只编目 md/txt，跳过原 PDF（视觉清洗产物的下游入口） */
  skipPdf: boolean
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const dir = get('dir')
  if (!dir) {
    console.error('用法：--dir <语料目录> [--text-dir <转写产物目录>] [--out plan.json] [--max-files N] [--skip-pdf] [--no-plan]')
    process.exit(2)
  }
  return {
    dir: resolve(dir),
    out: resolve(get('out') ?? join(process.cwd(), 'scripts/output/corpus-plan.json')),
    ...(get('max-files') ? { maxFiles: Number(get('max-files')) } : {}),
    noPlan: argv.includes('--no-plan'),
    // 用 parseTextDirs：空参数不能变成「把项目根目录当转写目录」（resolve('') = cwd）
    textDirs: parseTextDirs(get('text-dir')),
    skipPdf: argv.includes('--skip-pdf'),
  }
}

const LAYER_LABEL: Record<string, string> = {
  usable: '可读  ',
  mojibake: '乱码  ',
  too_sparse: '近扫描',
  empty: '无文本',
}

function printCatalog(files: CorpusPlan['files']): void {
  console.log(`\n编目（${files.length} 份）：`)
  for (const f of files) {
    const h = f.hints
    const tag = [h.edition, h.track, h.round, h.role].filter(Boolean).join('/') || '-'
    const marks = [
      f.duplicate_of ? `重复=${f.duplicate_of}` : '',
      f.source_kind && f.source_kind !== 'pdf' ? f.source_kind : '',
    ].filter(Boolean).join(' ')
    console.log(
      `  ${f.id.padStart(3)} ${LAYER_LABEL[f.layer] ?? f.layer} ${String(f.pages).padStart(3)}页 ` +
        `${String(f.chars).padStart(6)}字  ${tag.padEnd(28)} ${marks.padEnd(12)} ${f.rel.replace(/\\/g, '/')}`,
    )
    if (f.error) console.log(`      └ ${f.error}`)
  }
}

function printPlan(plan: CorpusPlan): void {
  console.log(`\n卷组（${plan.groups.length} 组）：`)
  for (const g of plan.groups) {
    const badge = g.action === 'pair' ? '配对' : g.action === 'single' ? '单份' : '跳过'
    const vision = g.needs_vision ? ' · 需视觉' : ''
    console.log(`  ${g.id} [${badge}${vision}] ${g.title}${g.reason ? ` —— ${g.reason}` : ''}`)
    for (const f of g.files) {
      const file = plan.files.find((x) => x.id === f.file_id)
      console.log(`      ${f.role.padEnd(10)} ${f.file_id}  ${file?.rel.replace(/\\/g, '/') ?? '(未知)'}`)
    }
  }
  console.log(
    `\n统计：${plan.stats.files} 份 → ${plan.stats.pairs} 组配对 + ${plan.stats.singles} 组单份 + ` +
      `${plan.stats.skipped} 组跳过；其中 ${plan.stats.needs_vision} 组需要视觉 OCR` +
      `${plan.stats.rescued ? `；救回 ${plan.stats.rescued} 份被误判为残缺的文件` : ''}`,
  )
  if (plan.warnings.length) {
    console.log(`\n⚠ 代码纠正了 ${plan.warnings.length} 处模型判断：`)
    for (const w of plan.warnings) console.log(`  · ${w}`)
  }
  if (plan.problems.length) {
    console.log(`\n✗ 计划有 ${plan.problems.length} 处问题（不能直接拿去跑）：`)
    for (const p of plan.problems) console.log(`  · ${p}`)
  } else {
    console.log('\n✓ 计划校验通过：所有文件都被覆盖，配对结构合法')
  }
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const args = parseArgs(process.argv.slice(2))

  console.log(`[1/2] 编目 ${args.dir}`)
  const t0 = Date.now()
  const files = await catalogCorpus(args.dir, {
    ...(args.maxFiles ? { maxFiles: args.maxFiles } : {}),
    ...(args.textDirs.length ? { extraDirs: args.textDirs } : {}),
    ...(args.skipPdf ? { skipPdf: true } : {}),
    onFile: (f, i, total) => {
      if (i % 10 === 0 || i === total) process.stdout.write(`  ${i}/${total}\r`)
    },
  })
  console.log(`  ${files.length} 份 / ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  printCatalog(files)

  const base = { root: args.dir, files }
  let plan: CorpusPlan = {
    ...base,
    groups: [],
    ungrouped: [],
    problems: [],
    warnings: [],
    stats: { files: files.length, groups: 0, pairs: 0, singles: 0, skipped: 0, needs_vision: 0, rescued: 0, llm_calls: 0 },
  }

  if (!args.noPlan) {
    console.log('\n[2/2] 规划（一次模型调用：分卷组、定角色）')
    const t1 = Date.now()
    plan = await planCorpus(args.dir, files, {
      onRetry: (info) => console.log(`    ↻ 第 ${info.attempt} 次调用失败（${info.kind}），${info.delayMs}ms 后重试`),
    })
    console.log(`  ${((Date.now() - t1) / 1000).toFixed(1)}s`)
    printPlan(plan)
  }

  mkdirSync(dirname(args.out), { recursive: true })
  writeFileSync(args.out, JSON.stringify(plan, null, 2), 'utf8')
  console.log(`\n已写入 ${args.out}`)

  // 组数 > 0 但没有可执行组 = 模型把所有东西都 skip 了，是失败不是「没东西可做」
  if (!args.noPlan && executableGroups(plan).length === 0) {
    console.error('✗ 没有任何可执行的卷组')
    process.exitCode = 1
  }
  if (plan.problems.length) process.exitCode = 1
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
