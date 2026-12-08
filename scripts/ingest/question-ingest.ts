// 题目链路 dry-run / 落库 CLI（paper 分支端到端，R37 之后）
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/question-ingest.ts \
//     --file "D:/path/试卷.pdf" [--limit 1] [--mode paper] [--ocr auto] [--db 路径] [--apply] [--force]
//
// 步骤：解析（有文本层就用文本层，扫描页才 OCR）→ **按字数分块**（不认题号）
//       → 逐块抽题（题号由模型从正文里认）→ 查重判定 → 挂知识点 → 打印预览 → 可选落库。
//
// 默认 **dry-run**（一个字节不写）。`--apply` 才落库：按题干指纹查重，命中跳过；
// `--force` 才强制新建。整批一个事务，任一题失败全撤（不留半批）。

import { join } from 'node:path'

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { parseFile, ParseError } from '../../packages/core/src/ingest/parse.js'
import {
  recommendRoute,
  shouldEscalateOnEmpty,
  shouldEscalateToVision,
  type LayerDiag,
  type RouteDecision,
} from '../../packages/core/src/ingest/text-layer-quality.js'
import { segmentDocument, type SegmentMode } from '../../packages/core/src/ingest/segment.js'
import { extractQuestions, type ExtractResult } from '../../packages/core/src/ingest/extract.js'
import { LLMError } from '../../packages/core/src/llm/client.js'
import { commitQuestions, priorImports } from '../../packages/core/src/ingest/commit.js'

interface Args {
  file: string
  mode: SegmentMode
  limit?: number
  dbPath: string
  apply: boolean
  force: boolean
  ocr: 'auto' | 'off' | 'force'
  ocrEngine: 'rapidocr' | 'vision'

  /** 命令行是否显式写了 --ocr */
  pinnedOcr: boolean
  /** 命令行是否显式写了 --ocr-engine */
  pinnedEngine: boolean
  dpi?: number
  /** 是否做查重判定（默认 true）。--no-dedup 关闭 */
  dedup: boolean
  /** 逐题打印候选与判词。--debug-dedup 打开 */
  debugDedup: boolean
  /** 是否把新题挂到知识点上（默认 true）。--no-link 关闭 */
  link: boolean
  /** 只在这棵子树里选（节点 id 或标题）。--link-scope 指定 */
  linkScope?: string
  /** 覆盖已有的 AI 挂载（manual 不动）。--link-overwrite 打开 */
  linkOverwrite: boolean
  /** 挂载把握下限，默认 0.4。--link-min-confidence 指定 */
  linkMinConfidence?: number
  /** 判重跳过时，若库里那条答案为空则补上。--no-backfill 关闭 */
  backfill: boolean
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const file = get('file')
  if (!file) {
    console.error(
      '用法：--file <pdf> [--mode paper|material] [--limit N] [--ocr auto|off|force] ' +
        '[--ocr-engine rapidocr|vision] [--dpi 200] [--db 路径] [--apply] [--force] ' +
        '[--no-dedup] [--no-link] [--link-scope 知识点标题] [--link-overwrite] [--link-min-confidence 0.4] ' +
        '[--no-backfill]',
    )
    process.exit(2)
  }
  const engine = get('ocr-engine')
  if (engine && engine !== 'rapidocr' && engine !== 'vision') {
    console.error(`--ocr-engine 只能是 rapidocr 或 vision，收到 ${engine}`)
    process.exit(2)
  }
  return {
    file,
    mode: get('mode') === 'material' ? 'material' : 'paper',
    ...(get('limit') ? { limit: Number(get('limit')) } : {}),
    dbPath: get('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db'),
    apply: argv.includes('--apply'),
    force: argv.includes('--force'),
    ocr: (get('ocr') ?? 'auto') as Args['ocr'],
    ocrEngine: (engine ?? 'rapidocr') as Args['ocrEngine'],
    // 命令行到底写没写这两个开关：自动选路只能补缺省，不能反过来推翻人写的
    pinnedOcr: get('ocr') !== undefined,
    pinnedEngine: engine !== undefined,
    ...(get('dpi') ? { dpi: Number(get('dpi')) } : {}),
    dedup: !argv.includes('--no-dedup'),
    // 逐题打印判定依据：调召回参数时必须看得见「为什么这题判新」
    debugDedup: argv.includes('--debug-dedup'),
    link: !argv.includes('--no-link'),
    ...(get('link-scope') ? { linkScope: get('link-scope') } : {}),
    linkOverwrite: argv.includes('--link-overwrite'),
    ...(get('link-min-confidence') ? { linkMinConfidence: Number(get('link-min-confidence')) } : {}),
    backfill: !argv.includes('--no-backfill'),
  }
}

/**
 * 自动选路（R41）：先廉价地看一眼原始文本层，再决定用什么引擎解析。
 *
 * 为什么要分两步：路由决策依赖「文本层能不能读」，而这个观察只能在解析之后拿到；
 * 直接按推荐的路线解析又会先花几十秒 OCR 一轮错的。所以先用 `ocr=off` 探一次
 * （只读文本层，秒级、不写缓存），拿体检结果问 `recommendRoute`，再真跑。
 */
async function pickRoute(args: Args): Promise<RouteDecision> {
  if (args.pinnedOcr && args.pinnedEngine) {
    return {
      ocr: args.ocr,
      engine: args.ocrEngine,
      reason: '命令行显式指定了 ocr / ocr-engine，照用',
      inferred: false,
    }
  }

  let diag: LayerDiag
  try {
    const probe = await parseFile(args.file, { ocr: 'off', useCache: false })
    diag = probe.text_layer ?? { verdict: 'usable', pages: [], restorePages: [], reason: '（解析层没给出体检结果）' }
  } catch (e) {
    // 纯扫描件在 `ocr=off` 下会因为没有文字被判 EMPTY_DOCUMENT——这本身就是要 OCR 的信号，
    // 不是错误。别的失败（不支持的类型、解析炸了）照原样往上抛。
    if (!(e instanceof ParseError) || e.code !== 'EMPTY_DOCUMENT') throw e
    diag = {
      verdict: 'too_sparse',
      pages: [],
      restorePages: [],
      reason: '整份文档无文本层（ocr=off 时 0 字符）',
    }
  }

  const d = recommendRoute(diag, {
    ...(args.pinnedOcr ? { pinnedOcr: args.ocr } : {}),
    ...(args.pinnedEngine ? { pinnedEngine: args.ocrEngine } : {}),
    kind: args.mode,
  })
  console.log(`  文本层体检：${diag.verdict} —— ${diag.reason}`)
  console.log(`  自动选路：ocr=${d.ocr} ocr-engine=${d.engine}（${d.reason}）`)
  return d
}

function fmtCounts(c: Record<string, number>): string {
  return Object.entries(c)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ')
}

async function main(): Promise<void> {
  // 脚本不走 server 的 env 加载：不手动 load，LLM key 会是空的（表现为「未配置 LLM」）
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const args = parseArgs(process.argv.slice(2))

  console.log(`[1/3] 解析 ${args.file}`)
  const route = await pickRoute(args)
  const t0 = Date.now()
  let doc = await parseFile(args.file, {
    ocr: route.ocr,
    ocrEngine: route.engine,
    ...(args.dpi !== undefined ? { visionDpi: args.dpi } : {}),
    // 视觉失败不能降级成「没有文字但继续跑」——那会把一份卷子静默导成 0 题
    ...(route.engine === 'vision' && route.ocr !== 'off' ? { requireOcr: true } : {}),
  })
  const scanned = doc.pages.filter((p) => p.source === 'ocr').length
  const engineTag = doc.ocr ? ` / ${doc.ocr.engine}` : ''
  console.log(
    `  ${doc.pages.length} 页 / ${doc.markdown.length} 字 / 转写 ${scanned} 页${engineTag} / ${doc.warnings.length} 条警告` +
      `（${((Date.now() - t0) / 1000).toFixed(1)}s）`,
  )
  for (const w of doc.warnings.slice(0, 5)) console.log(`  ⚠ ${w}`)
  if (doc.warnings.length > 5) console.log(`  ⚠ …另有 ${doc.warnings.length - 5} 条`)
  // 空产出即失败：0 字多半是「PDF 加密 / 纯图片但没配 OCR」，不能当成「这份卷子没题」
  if (doc.markdown.trim().length === 0) {
    console.error('解析结果为空——不继续（0 字视为失败，不是「没有内容」）')
    process.exit(3)
  }

  let all = segmentDocument(doc, args.mode)
  let segs = args.limit ? all.slice(0, args.limit) : all
  console.log(`[2/3] 分块（按字数，不认题号）：共 ${all.length} 块${args.limit ? `，本次取前 ${segs.length} 块` : ''}`)
  for (const s of segs) console.log(`  · ${s.label} ${s.text.length} 字 p${s.page_from}-${s.page_to}`)
  if (segs.length === 0) {
    console.error('一块都没切出来——不继续（空产出即失败）')
    process.exit(3)
  }

  // 文件级查重必须在抽题之前：同一份卷子重复导入时，模型要花 ~100s 才产出一批
  // 「题干不一样」的题（OCR 文本层不稳定时，它每次猜出来的公式都不同），然后全部当新题落库。
  // 题干指纹挡不住这种情况——实测同一份卷子两次导入，11 题只有 1 题命中。
  const db = openDatabase(args.dbPath)
  try {
    const prior = priorImports(db, doc.content_hash)
    if (prior.length && !args.force) {
      console.error(`\n这份文件已经导入过：${prior.map((p) => `${p.batch}（${p.n} 题）`).join('、')}`)
      console.error('重复导入会产生重复题目：OCR 文本层不稳定时模型每次猜的公式都不一样，题干指纹拦不住。')
      console.error('确认要重导就加 --force；只想看抽题效果也加 --force（dry-run 不写库）。')
      process.exit(4)
    }

    console.log(`\n[3/3] 抽题（${segs.length} 次调用，串行）`)
    const t1 = Date.now()
    let res: ExtractResult
    try {
      res = await extractQuestions(segs)
    } catch (e) {
      // 交白卷不算终局：0 题会绕过后面的待复核率闸门（那条要「有题」才算比例），
      // 所以这里单独判一次——文本层烂到模型连题干都认不出时，换视觉还能救回来。
      const blank = e instanceof LLMError && e.code === 'LLM_NO_QUESTION'
      if (!blank) throw e
      const esc = shouldEscalateOnEmpty({ engine: route.engine })
      if (!esc.escalate) throw e
      console.log(`\n  ⚠ ${esc.reason}`)
      console.log('  → 用视觉重解析这一份文件（ocr=force ocr-engine=vision）…')
      doc = await parseFile(args.file, {
        ocr: 'force',
        ocrEngine: 'vision',
        ...(args.dpi !== undefined ? { visionDpi: args.dpi } : {}),
        requireOcr: true,
      })
      all = segmentDocument(doc, args.mode)
      segs = args.limit ? all.slice(0, args.limit) : all
      // 换了路线还是交白卷，就真让它抛：不然会变成「视觉也 0 题」的静默循环
      res = await extractQuestions(segs)
      console.log(`  重解析后 ${res.questions.length} 题`)
    }

    const byType: Record<string, number> = {}
    let withAnswer = 0
    for (const q of res.questions) {
      byType[q.type] = (byType[q.type] ?? 0) + 1
      if (q.answer) withAnswer++
    }
    console.log(
      `  ${res.questions.length} 题 / ${((Date.now() - t1) / 1000).toFixed(1)}s / ` +
        `${res.stats.llm_calls} 次调用 / 丢弃 ${res.stats.dropped} / ` +
        `跨块重复 ${res.stats.duplicates_removed} / 疑似改写 ${res.stats.drifted}`,
    )
    console.log(`  题型：${fmtCounts(byType)}`)
    console.log(`  答案：原文带答案 ${withAnswer}，无答案 ${res.questions.length - withAnswer}（留空，未编造）`)

    for (const q of res.questions) {
      const flags = [q.needs_review ? '待复核' : '', ...(q.issues ?? [])].filter(Boolean)
      const opts = q.options.length ? ` [${q.options.length} 选项]` : ''
      const subs = q.sub_questions?.length ? ` [${q.sub_questions.length} 小问]` : ''
      console.log(
        `  · [${q.type}${opts}${subs}] ${q.content.slice(0, 40).replace(/\n/g, ' ')}…` +
          `${flags.length ? `  ⚠ ${flags.join('；')}` : ''}`,
      )
    }

    if (res.issues.length) {
      const byKind: Record<string, number> = {}
      for (const i of res.issues) byKind[i.kind] = (byKind[i.kind] ?? 0) + 1
      console.log(`\n  issues（${res.issues.length}）：${fmtCounts(byKind)}`)
      for (const i of res.issues.slice(0, 8)) console.log(`    · ${i.kind}｜${i.detail}`)
      if (res.issues.length > 8) console.log(`    · …另有 ${res.issues.length - 8} 条`)
    }

    // ---- 下游升级闸门（R41）----
    // 有一类 PDF 的文本层**是 OCR 产物但字符分布正常**：中文看得懂，数学符号却被替成形近字
    // （`√(1-x-y)` → `盯`）。字符级体检和健康文本层长得一模一样，只有模型抽完题才暴露：
    // 题干全是猜的公式，于是大量题被打成待复核。这时候换视觉重跑，别把脏题干落库。
    if (route.engine !== 'vision' && res.questions.length > 0) {
      const esc = shouldEscalateToVision(res.questions)
      if (esc.escalate) {
        console.log(`\n  ⚠ ${esc.reason}`)
        console.log('  → 用视觉重解析这一份文件（ocr=force ocr-engine=vision）…')
        doc = await parseFile(args.file, {
          ocr: 'force',
          ocrEngine: 'vision',
          ...(args.dpi !== undefined ? { visionDpi: args.dpi } : {}),
          requireOcr: true,
        })
        all = segmentDocument(doc, args.mode)
        segs = args.limit ? all.slice(0, args.limit) : all
        res = await extractQuestions(segs)
        const again = res.questions.filter((q) => q.needs_review).length
        console.log(
          `  重解析后 ${res.questions.length} 题，其中待复核 ${again} 题` +
            `（升级前 ${res.questions.length === 0 ? '—' : '见上'}）`,
        )
      }
    }

    // ---- 查重 / 挂载 / 落库（与 group-ingest 共用同一份写入实现）----
    // 这三步抽进 packages/core/src/ingest/commit.ts：两个入口各写一份的话，迟早会在
    // 「哪些题不挂载」「批次号怎么编」「账不平怎么办」上分叉，而这类分叉事后极难查。
    // 预览与真跑走同一段代码（apply:false 只跳过最后两个写动作），避免「预览说会挂 6 条、
    // 真跑挂上 2 条」这种对不上的情况。
    const report = await commitQuestions({
      db,
      questions: res.questions,
      sourceHash: doc.content_hash,
      apply: args.apply,
      force: args.force,
      dedup: args.dedup,
      debugDedup: args.debugDedup,
      link: args.link,
      linkOverwrite: args.linkOverwrite,
      backfillAnswers: args.backfill,
      ...(args.linkScope ? { linkScope: args.linkScope } : {}),
      ...(args.linkMinConfidence !== undefined ? { linkMinConfidence: args.linkMinConfidence } : {}),
      log: (s) => console.log(s),
    })
    if (report.problems.length) {
      for (const p of report.problems) console.error(`  ✗ ${p}`)
      process.exitCode = 1
    }
  } finally {
    closeDatabase()
  }
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
