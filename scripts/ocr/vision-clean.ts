// 视觉清洗 CLI：PDF → 干净 Markdown（导入前的第 0 步）
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/vision-clean.ts \
//     --file "D:/x.pdf" [--out scripts/output/x.clean.md] [--pages 1-10,15] \
//     [--dpi 200] [--concurrency 2] [--force] [--with-native] [--cache-dir 目录]
//
// 这一层**只清洗、不导入**：产出的 .md 是下游唯一可信输入。
// 之后用 `corpus-plan --text-dir <md 所在目录>` 或 `question-ingest --file <md>` 导入。
//
// 默认不发脏文本层给模型（--with-native 才发，且只用于确认阅读顺序）。
// 页级缓存 + 断点续跑：中断后重跑同一命令，只补没洗过的页。

import { readFileSync, writeFileSync } from 'node:fs'
import { rm, readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { cleanPdfToMarkdown, countCleanCache, writeCleanMarkdown } from '../../packages/core/src/ingest/vision-clean.js'
import { resolveRenderPython } from '../../packages/core/src/ingest/vision-ocr.js'
import { splitMarkdownPages } from '../../packages/core/src/ingest/parse.js'

interface Args {
  file: string
  out: string
  pages?: number[]
  dpi: number
  concurrency: number
  batchSize: number
  force: boolean
  withNative: boolean
  cacheDir?: string
  /** 可选：已有的分页 OCR/文本层 md（只用来确认阅读顺序，见 `--with-native`） */
  nativeMd?: string
  /** 思维链档位：low 走 `reasoning_effort:"low"`，默认不传 */
  reasoningEffort?: 'low' | 'default'
  /** B 方案：裁出的插图落盘目录 */
  assets?: string
  /** 只重洗几页时，其余页从这份既有产物搬过来（输出仍是整份） */
  mergeInto?: string
}

function get(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

function parsePages(spec?: string): number[] | undefined {
  if (!spec) return undefined
  const out: number[] = []
  for (const part of spec.split(',')) {
    const s = part.trim()
    if (!s) continue
    if (s.includes('-')) {
      const [a, b] = s.split('-').map((x) => Number(x.trim()))
      if (!Number.isFinite(a) || !Number.isFinite(b) || a! > b!) continue
      for (let i = a!; i <= b!; i++) out.push(i)
    } else {
      const n = Number(s)
      if (Number.isFinite(n)) out.push(n)
    }
  }
  return [...new Set(out)].sort((a, b) => a - b)
}

function parseArgs(argv: string[]): Args {
  const file = get(argv, 'file')
  if (!file) {
    console.error(
      '用法：--file <pdf> [--out <md>] [--pages 1-10,15] [--merge-into 既有清洗产物.md] [--dpi 200] ' +
        '[--concurrency 2] [--force] [--with-native] [--native-md 分页文本.md] [--cache-dir 目录] [--assets 目录] ' +
        '[--reasoning-effort low]',
    )
    process.exit(2)
  }
  const abs = resolve(file)
  return {
    file: abs,
    out: resolve(get(argv, 'out') ?? join(process.cwd(), 'scripts/output', `${basename(abs, '.pdf')}.clean.md`)),
    ...(parsePages(get(argv, 'pages')) ? { pages: parsePages(get(argv, 'pages')) } : {}),
    dpi: Number(get(argv, 'dpi') ?? 200),
    concurrency: Number(get(argv, 'concurrency') ?? 2),
    batchSize: Number(get(argv, 'batch-size') ?? 2),
    force: argv.includes('--force'),
    withNative: argv.includes('--with-native'),
    ...(get(argv, 'cache-dir') ? { cacheDir: resolve(get(argv, 'cache-dir')!) } : {}),
    ...(get(argv, 'native-md') ? { nativeMd: resolve(get(argv, 'native-md')!) } : {}),
    reasoningEffort: get(argv, 'reasoning-effort') === 'low' ? 'low' : 'default',
    ...(get(argv, 'assets') ? { assets: resolve(get(argv, 'assets')!) } : {}),
    ...(get(argv, 'merge-into') ? { mergeInto: resolve(get(argv, 'merge-into')!) } : {}),
  }
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const args = parseArgs(process.argv.slice(2))
  console.log(`清洗 ${args.file}`)
  console.log(`  输出 ${args.out}`)
  if (args.pages) console.log(`  页范围 ${args.pages.length} 页（${args.pages[0]}–${args.pages[args.pages.length - 1]}）`)
  if (!args.withNative && !args.nativeMd) console.log('  不发送原文本层（默认：文本层脏，一切以图片为准）')
  if (args.reasoningEffort === 'low') console.log('  思维链 low（reasoning_effort=low，先小批比对质量再全量用）')

  // `--with-native` 以前只是个空开关：core 会去调 `opts.nativeText(page)`，CLI 却从没传过它，
  // 于是「勾选发送文本层」实际一个字都没发。`--native-md` 从带 `<!-- page N -->` 的文件里
  // 按页取文本，补上这条线；不传时行为与旧版一致。
  const nativePages = args.nativeMd
    ? new Map(splitMarkdownPages(readFileSync(args.nativeMd, 'utf8')).map((p) => [p.page, p.text]))
    : undefined

  const t0 = Date.now()
  /**
 * 取每页文本层的**长度**，供覆盖率校验做基准。
 *
 * 只回长度不回正文，用等长占位串表示——校验只看 `native.trim().length`，
 * 传真实文本会把整本书的脏文本层(约 40 万字符)搬进内存，没有任何收益。
 *
 * 走 pymupdf 一次性导出全部页，不要每页起一个进程（371 次进程启动要几十秒）。
 * 结果写临时文件而不是读 stdout：**MuPDF 会把 `MuPDF error: ...` 警告写进 stdout**，
 * 混进 JSON 里解析必炸（这个坑踩过）。
 */
async function extractNativeTextLengths(
  pdf: string,
  python: string,
): Promise<Map<number, string> | null> {
  const tmp = join('.cache', `native-len-${Date.now()}.json`)
  const script = `
import pymupdf, json, sys
doc = pymupdf.open(r"${pdf}")
out = {}
for i in range(doc.page_count):
    out[i + 1] = len(doc[i].get_text().strip())
with open(r"${tmp}", "w", encoding="utf-8") as f:
    json.dump(out, f)
`
  try {
    const { execFileSync } = await import('node:child_process')
    execFileSync(python, ['-c', script], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    const raw = JSON.parse(await readFile(tmp, 'utf8')) as Record<string, number>
    const map = new Map<number, string>()
    for (const [k, len] of Object.entries(raw)) {
      // 用等长占位串表达「这一页原文有多长」，够 assertPageCoverage 用
      map.set(Number(k), len > 0 ? '字'.repeat(len) : '')
    }
    await rm(tmp, { force: true })
    return map
  } catch {
    // 取不到原文不该阻断转录，只是覆盖率校验退化（会在结果里体现为校验缺失）
    return null
  }
}

/**
 * 原生文本层默认就取。
   *
   * 原因不是「要发给模型」（那确实该由 `--with-native` 控制，脏文本层会干扰识别），
   * 而是**覆盖率校验需要它做基准**：`assertPageCoverage` 拿「产物长度 / 原文长度」
   * 判断这一页是不是只洗了一半。原文取不到，这条校验就静默失效——
   * 实测 p227 产出 344 字符（原文 1363，仅 25%）却被判为 OK 写进了缓存，
   * 内容是断在「磁盘I/」的半句话。
   *
   * 从 PDF 提取文本层是纯本地操作，不花钱、不发请求，没理由不取。
   */
  let nativeTextFn: ((page: number) => string | undefined) | undefined
  if (!nativePages) {
    const py = await resolveRenderPython()
    if (py) {
      const lenMap = await extractNativeTextLengths(args.file, py)
      if (lenMap) {
        nativeTextFn = (page: number) => lenMap.get(page)
      }
    }
  }

  const res = await cleanPdfToMarkdown(args.file, {
    dpi: args.dpi,
    concurrency: args.concurrency,
    batchSize: args.batchSize,
    force: args.force,
    withNativeText: true,
    ...(nativePages
      ? { nativeText: (page: number) => nativePages.get(page) }
      : nativeTextFn
        ? { nativeText: nativeTextFn }
        : {}),
    ...(args.pages ? { pages: args.pages } : {}),
    ...(args.cacheDir ? { cacheDir: args.cacheDir } : {}),
    ...(args.mergeInto ? { mergeInto: args.mergeInto } : {}),
    reasoningEffort: args.reasoningEffort,
    ...(args.assets ? { figures: { assetsDir: args.assets } } : {}),
    onProgress: ({ page, done, total, ok, ms, cached, error }) => {
      const state = cached ? '缓存命中' : ok ? `OK ${(ms / 1000).toFixed(0)}s` : `FAIL ${(error ?? '').slice(0, 80)}`
      console.log(`  [${done}/${total}] 第 ${page} 页 ${state}`)
    },
  })

  const written = await writeCleanMarkdown(res.markdown, args.out)
  // 大纲目录单独落一份：分节按它切，取正文按 .clean.md 切。
  // 两份都来自同一次提取，不会出现「目录说有这节、正文里找不到」的错位。
  const outlinePath = written.replace(/\.clean\.md$/i, '.outline.md')
  if (outlinePath !== written) {
    const lines = [
      `# 大纲目录（${res.outline.length} 条）`,
      '',
      '| 层级 | 编号 | 标题 | 页码 |',
      '| --- | --- | --- | --- |',
      ...res.outline.map(
        (e) => `| ${'　'.repeat(Math.max(0, e.level - 1))}${e.level} | ${e.label} | ${e.title} | ${e.page} |`,
      ),
      '',
    ]
    writeFileSync(outlinePath, lines.join('\n'), 'utf8')
    console.log(`  大纲目录 ${res.outline.length} 条 → ${outlinePath}`)
  }
  console.log(
    `\n完成：${res.pages.length} 页 / 清洗 ${res.llm_calls} 次 / 缓存命中 ${res.cached_pages} / ` +
      `失败 ${res.failed_pages} / ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  )
  console.log(`  模型 ${res.model} · dpi ${res.dpi} · 文件 hash ${res.file_hash.slice(0, 12)}`)
  console.log(`  已写入 ${written}`)
  if (args.assets) console.log(`  配图：裁出 ${res.figures_cropped} 张 → ${args.assets}`)
  if (args.mergeInto) console.log(`  合并：沿用旧产物 ${res.reused_pages} 页（${args.mergeInto}）`)
  for (const w of res.merge_warnings) console.log(`  ⚠ 合并：${w}`)
  if (res.merge_warnings.length) process.exitCode = 1
  for (const p of res.figure_problems.slice(0, 5)) console.log(`  ⚠ 配图：${p}`)
  if (res.figure_problems.length > 5) console.log(`  ⚠ 配图还有 ${res.figure_problems.length - 5} 条问题`)

  if (res.failed_pages) {
    console.log('\n✗ 以下页清洗失败（md 里已留占位，别当整份干净）：')
    for (const p of res.pages.filter((x) => x.failed)) console.log(`  · 第 ${p.page} 页：${p.failed}`)
    process.exitCode = 1
  }
  const cachedTotal = args.cacheDir ? countCleanCache(args.cacheDir) : undefined
  if (cachedTotal !== undefined) console.log(`  缓存目录已有 ${cachedTotal} 页，中断后重跑同一命令可续`)

  console.log('\n下一步（不要再拿原 PDF 的文本层去导入）：')
  console.log(`  # 编目 / 规划：--skip-pdf 只认清洗产物，不会回头读脏 PDF`)
  console.log(`  node node_modules/tsx/dist/cli.mjs scripts/corpus-plan.ts --dir "${dirname(written)}" --skip-pdf`)
  console.log(`  # 单份直接导题`)
  console.log(`  node node_modules/tsx/dist/cli.mjs scripts/question-ingest.ts --file "${written}" [--apply]`)
  console.log('  ⚠ 建议把清洗产物放独立目录：同目录里其它 .md 也会被编目收进去')
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
