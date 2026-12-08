// 按「卷组」抽题 + 落库（题目流水线的执行层，接 corpus-plan 产出的计划）
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/group-ingest.ts \
//     --plan scripts/output/corpus-plan.json --group g15 [--limit 1] [--apply]
//
// 与 `question-ingest.ts` 的区别只有一条，但很关键：**它读的是一组文件，不是一份**。
//
// 组内怎么读：**两阶段、两次调用**
//   阶段 1 抽题：只把试题原文送进模型（答案册一个字都不给）——让模型专心认题；
//   阶段 2 回填：把「抽好的题目清单 + 答案册原文」送进模型，只让它产出「第几题→什么答案」。
//
// 为什么必须拆开：实测把「试题 2004 字 + 答案册 7368 字」一次性送进抽题，要求同时产出
// 11 道题的题干和完整解答 → 180s 超时，整组白跑（重试一次仍超时）。拆开后两次调用的
// 输入输出都小一半以上，且「题认错了」和「答案配错了」是两个可以分别检查的失败。
//
// 写入与单文件入口**共用** `commit.ts`：查重、挂载、落库、账平校验只有一份实现。
// 批次号前缀用「组内各文件 content_hash 排序后再 hash」，所以重跑同一组会被拦下来，
// 而改组（比如补进一份答案册）会被认成新批次——这正是想要的行为。

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { parseFile } from '../../packages/core/src/ingest/parse.js'
import { segmentDocument, type Segment } from '../../packages/core/src/ingest/segment.js'
import {
  assembleQuestions,
  cleanTextByLayout,
  layoutDocument,
  layoutToSegments,
  type PageLayout,
} from '../../packages/core/src/ingest/layout.js'
import { extractQuestions, type ExtractResult } from '../../packages/core/src/ingest/extract.js'
import {
  attachFigures,
  collectFiguresByQuestion,
  extractFigures,
  repairExtractedFigures,
  summarizeFigures,
} from '../../packages/core/src/ingest/figures.js'
import { bindAnswersToQuestions, type BindResult } from '../../packages/core/src/ingest/answer-bind.js'
import { shouldEscalateToVision } from '../../packages/core/src/ingest/text-layer-quality.js'
import { commitQuestions, priorImports } from '../../packages/core/src/ingest/commit.js'
import type { CorpusFile, CorpusGroupPlan, CorpusPlan } from '../../packages/core/src/ingest/corpus.js'

interface Args {
  plan: string
  groups: string[]
  limit?: number
  /** 只抽前 N 块（试点用，慢端点上快速走通整条链路）；不传 = 全量 */
  maxSegments?: number
  apply: boolean
  force: boolean
  /** 跳过「先拿不可靠文本层抽一轮」，直接视觉。乱码卷能省一两分钟一轮的浪费 */
  forceVision: boolean
  dbPath: string
  dedup: boolean
  link: boolean
  linkScope?: string
  linkOverwrite: boolean
  linkMinConfidence?: number
  /** 判重跳过时，若库里那条答案为空则补上。--no-backfill 关闭 */
  backfill: boolean
  /** 先做 L1.5 结构层（按题装配）再抽题。--layout 打开，默认关 */
  layout: boolean
  /** 结构层并发**组**数（一组 3–4 页），默认 2 */
  layoutConcurrency: number
  /** 抽配图并挂回题干。依赖结构层（图要靠题号/页码归位），默认关 */
  figures: boolean
  /** 整页位图页启用位图子图检测（教材类 PDF）；矢量卷不需要 */
  rasterFigures: boolean
  /** 配图落盘目录（server 静态托管的就是它） */
  assetsDir: string
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const plan = get('plan')
  if (!plan) {
    console.error(
      '用法：--plan plan.json --group g15[,g16] [--limit N] [--apply] [--force] [--force-vision] ' +
        '[--max-segments N] [--no-dedup] [--no-link] [--link-scope 标题] [--link-overwrite] [--link-min-confidence 0.4] ' +
        '[--no-backfill] [--layout] [--layout-concurrency 2] [--figures] [--raster-figures] [--assets 目录] [--db 路径]',
    )
    process.exit(2)
  }
  const groups = (get('group') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (groups.length === 0) {
    console.error('必须用 --group 指定要跑的卷组（g15 或组名片段）')
    process.exit(2)
  }
  return {
    plan,
    groups,
    ...(get('limit') ? { limit: Number(get('limit')) } : {}),
    ...(get('max-segments') ? { maxSegments: Number(get('max-segments')) } : {}),
    apply: argv.includes('--apply'),
    force: argv.includes('--force'),
    forceVision: argv.includes('--force-vision'),
    dbPath: get('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db'),
    dedup: !argv.includes('--no-dedup'),
    link: !argv.includes('--no-link'),
    ...(get('link-scope') ? { linkScope: get('link-scope') } : {}),
    linkOverwrite: argv.includes('--link-overwrite'),
    ...(get('link-min-confidence') ? { linkMinConfidence: Number(get('link-min-confidence')) } : {}),
    backfill: !argv.includes('--no-backfill'),
    layout: argv.includes('--layout'),
    layoutConcurrency: Number(get('layout-concurrency') ?? 2),
    figures: argv.includes('--figures'),
    rasterFigures: argv.includes('--raster-figures'),
    assetsDir: get('assets') ?? join(process.cwd(), 'apps', 'server', 'data', 'assets'),
  }
}

/** 读一份卷/答案册时的开关。参数一多，位置参数就开始互相顶了，收成对象。 */
interface BuildOptions {
  forceVision: boolean
  layout: boolean
  layoutConcurrency: number
  figures: boolean
  rasterFigures: boolean
  assetsDir: string
}

interface Built {
  /** 只装试题块（含 combined 卷）；答案册不进这里 */
  questionSegs: Segment[]
  /** 答案册全文；空串表示这一组没有独立答案册 */
  answerText: string
  /** 参与本组的文件内容 hash（用来算组身份，重跑时要能认出来） */
  hashes: string[]
  /** 归一题号 → 该题挂上的图 URL。抽题后用来核对「图有没有被模型丢掉」 */
  figuresByQuestion: Map<string, string[]>
  /** 图没归位/没挂上的说明 */
  figureProblems: string[]
}

/** 组身份 = 组内各文件 content_hash 排序后拼接再 hash。顺序无关，内容一变就变。 */
export function groupSourceHash(hashes: string[]): string {
  return createHash('sha256').update([...hashes].sort().join(':')).digest('hex')
}

/**
 * 把一组文件读成「试题块 + 答案册文本」。
 *
 * 块前缀是**唯一**能让模型知道「这块材料是什么」的东西：只给 `第 3 块（共 4 块）`，
 * 它分不清第 3 块是试题的后半段还是答案册的开头。
 */
async function buildSegments(
  plan: CorpusPlan,
  group: CorpusGroupPlan,
  opts: BuildOptions,
): Promise<Built> {
  const questionSegs: Segment[] = []
  const hashes: string[] = []
  const figuresByQuestion = new Map<string, string[]>()
  const figureProblems: string[] = []
  let answerText = ''
  let pageOffset = 0

  for (const pf of group.files) {
    const file: CorpusFile | undefined = plan.files.find((f) => f.id === pf.file_id)
    if (!file) {
      console.error(`  ✗ ${pf.file_id} 不在编目里`)
      continue
    }
    const isAnswer = pf.role === 'answers'

    // 文本层可读就直接读；乱码/扫描件只能走视觉。
    // forceVision 有两个来源：命令行开关（已知这批是乱码卷），
    // 以及下游升级（抽完发现大面积待复核）。
    const useVision = opts.forceVision || file.layer !== 'usable'
    const t = Date.now()
    const doc = await parseFile(
      file.path,
      useVision
        ? { ocr: 'force', ocrEngine: 'vision', visionDpi: 200, requireOcr: true }
        : { ocr: 'auto' },
    )
    hashes.push(doc.content_hash)

    if (pf.role === 'duplicate') {
      console.log(`  - ${file.rel}（重复件，不参与抽题，仅计入组身份）`)
      continue
    }

    // 结构层：先把这一份切成「一题一段」。失败就退回按字数切块——
    // 结构层是增值步骤，不能让一份卷子的版式异常拖垮整组。
    let layPages: PageLayout[] | null = null
    if (opts.layout) {
      const t0 = Date.now()
      try {
        const lay = await layoutDocument(doc, {
          concurrency: opts.layoutConcurrency,
          onRetry: (i) => console.log(`      ↻ p${i.page} 第 ${i.attempt} 次（${i.kind}）`),
        })
        layPages = lay.pages
        console.log(
          `      版式：${lay.stats.blocks} 块 / 调用 ${lay.stats.llm_calls} / 未覆盖 ${lay.stats.uncovered} 字` +
            `（${((Date.now() - t0) / 1000).toFixed(1)}s）`,
        )
        for (const pr of lay.problems.slice(0, 3)) console.log(`        ⚠ ${pr}`)
        // 少一页就是少一整页的题，而且装配出来「看起来正常」——必须整份退回，
        // 让缺页在统计上表现为「块数变少」，而不是在题库里表现为「这几题没进来」。
        if (!lay.complete) {
          console.log('      ⚠ 有页没分析成，本份整份退回按字数切块（半份版式会让整页正文消失）')
          layPages = null
        }
      } catch (e) {
        console.log(`      ⚠ 结构层失败，退回按字数切块：${(e as Error).message}`)
      }
    }

    let sub: Segment[]
    // 「用的是按题切好的段」还是「退回按字数切块」——统计行必须说清，否则
    // 同一份卷子这次报「9 题」下次报「9 块」，看不出中间退回了一次
    let usedLayout = false
    if (layPages && !isAnswer) {
      const asm = assembleQuestions(doc, layPages)
      const usable = asm.stats.questions - asm.stats.empty_text
      if (asm.questions.length === 0) {
        console.log('      ⚠ 结构层一题都没装出来，退回按字数切块')
        sub = segmentDocument(doc, 'paper')
      } else if (asm.stats.empty_text > 0) {
        // 有题号没正文 = 那一题的正文行被标成了页眉页脚/大题标题。切段会把它跳过，
        // 于是「装配 11 题」变成「抽出 10 题」——而统计上看不出丢的是哪一题。
        // 宁可整份退回按字数切块（模型能自己找全），也不收一份缺题的版式。
        console.log(
          `      ⚠ 有 ${asm.stats.empty_text} 道题只有题号没有正文（${usable}/${asm.stats.questions} 可用），` +
            '本份整份退回按字数切块',
        )
        for (const pr of asm.problems.slice(0, 3)) console.log(`        ⚠ ${pr}`)
        sub = segmentDocument(doc, 'paper')
      } else {
        // 配图：区域提取走本地 python 侧车（不花模型钱），归位靠题号/锚点/页码三级判据。
        // **必须在 layoutToSegments 之前**：图是插进题干 stem 的，切完段再插就进不了原文了。
        if (opts.figures) {
          const t0 = Date.now()
          try {
            const fig = await extractFigures(file.path, { rasterRegions: opts.rasterFigures })
            const att = await attachFigures(asm.questions, fig.regions, { assetsDir: opts.assetsDir })
            figureProblems.push(...fig.problems, ...att.problems)
            for (const [k, v] of collectFiguresByQuestion(asm.questions)) {
              figuresByQuestion.set(k, [...(figuresByQuestion.get(k) ?? []), ...v])
            }
            console.log(
              `      配图：${summarizeFigures(doc, fig.regions)} / 归位 ${att.placed} / 未归位 ${att.unplaced}` +
                `（${((Date.now() - t0) / 1000).toFixed(1)}s）`,
            )
            for (const pr of att.problems.slice(0, 3)) console.log(`        ⚠ ${pr}`)
          } catch (e) {
            // 配图是增值步骤：裁不出来就退化成「没有图」，绝不拖垮抽题。
            figureProblems.push(`${file.rel} 配图提取失败：${(e as Error).message}`)
            console.log(`      ⚠ 配图提取失败：${(e as Error).message}`)
          }
        }
        sub = layoutToSegments(asm.questions)
        usedLayout = true
        console.log(
          `      装配：${asm.stats.questions} 题 / 带解答 ${asm.stats.with_solution} / ` +
            `缺号 ${asm.stats.missing_nos.join(',') || '无'} / 孤立解答 ${asm.stats.orphan_solutions}`,
        )
        for (const pr of asm.problems.slice(0, 3)) console.log(`        ⚠ ${pr}`)
      }
    } else {
      sub = segmentDocument(doc, 'paper')
    }

    console.log(
      `  ${isAnswer ? '答案册' : '试题  '} ${file.rel} → ${doc.pages.length} 页 ${doc.markdown.length} 字 ` +
        `${sub.length} ${usedLayout ? '题' : '块'}${useVision ? '（视觉）' : ''}（${((Date.now() - t) / 1000).toFixed(1)}s）`,
    )
    for (const w of doc.warnings.slice(0, 3)) console.log(`      ⚠ ${w}`)

    if (isAnswer) {
      // 答案册整份留着做回填，不切块：切了反而丢掉「一、[参考解析]」这种跨块结构。
      // 有版式结果时先洗掉页眉页脚——同一行页眉在 5 页里重复 5 次会稀释回填模型的注意力。
      const body = layPages ? cleanTextByLayout(doc, layPages) : doc.markdown
      answerText += `\n\n===== ${file.rel} =====\n${body}`
      pageOffset += doc.pages.length
      continue
    }

    for (const s of sub) {
      questionSegs.push({
        ...s,
        index: questionSegs.length,
        label: s.questionNo ? s.label ?? `第${s.questionNo}题` : `题目${s.label ?? ''}`,
        page_from: s.page_from + pageOffset,
        page_to: s.page_to + pageOffset,
        text: `【试题原文】\n${s.text}`,
      })
    }
    pageOffset += doc.pages.length
  }
  return { questionSegs, answerText, hashes, figuresByQuestion, figureProblems }
}

function report(res: ExtractResult): void {
  const withAnswer = res.questions.filter((q) => q.answer.trim()).length
  const pending = res.questions.filter((q) => q.needs_review).length
  console.log(
    `  抽题：${res.questions.length} 题 / 带答案 ${withAnswer} / 待复核 ${pending} / 丢弃 ${res.stats.dropped} / ` +
      `跨块重复 ${res.stats.duplicates_removed}${res.stats.failed_blocks ? ` / ✗ 失败块 ${res.stats.failed_blocks}` : ''}`,
  )
  for (const q of res.questions) {
    const ans = q.answer.trim() ? `答案 ${q.answer.trim().length} 字` : '无答案'
    const flags = [q.needs_review ? '待复核' : '', ...(q.issues ?? [])].filter(Boolean)
    console.log(
      `  · ${String(q.content.length)}字 [${q.type}] ${q.content.slice(0, 42).replace(/\n/g, ' ')}…  (${ans})` +
        `${flags.length ? ` ⚠ ${flags.join('；').slice(0, 60)}` : ''}`,
    )
  }
  if (res.issues.length) {
    const byKind: Record<string, number> = {}
    for (const i of res.issues) byKind[i.kind] = (byKind[i.kind] ?? 0) + 1
    console.log(`  issues：${Object.entries(byKind).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  }
}

function reportBind(b: BindResult, res: ExtractResult): void {
  console.log(
    `  回填：${b.items.length} 题拿到答案 / 未匹配 ${b.unmatched.length} 题` +
      `${b.problems.length ? ` / 问题 ${b.problems.length} 条` : ''}`,
  )
  for (const p of b.problems.slice(0, 6)) console.log(`    · ${p}`)
  const hit = res.questions.filter((q) => q.answer.trim()).length
  console.log(`  合并后：${res.questions.length} 题，其中 ${hit} 题带答案`)
  for (const q of res.questions) {
    if (!q.answer.trim()) continue
    console.log(
      `    #${res.questions.indexOf(q) + 1} 答案 ${q.answer.trim().length} 字` +
        `${q.analysis ? ` / 解析 ${q.analysis.length} 字` : ''}：${q.answer.trim().slice(0, 40).replace(/\n/g, ' ')}…`,
    )
  }
}

/**
 * 阶段 1：只喂试题块。答案册一个字都不给，模型专心认题。
 *
 * 结构层给的是「一题一段」，所以这里可以一次喂几段——但**不能贪多**：
 * 每段都含完整解答，4 段就可能把输出预算撑爆（R30：Unterminated string at 6962）。
 * 按总字数估：约 2500 字一次，最多 3 题。
 */
async function extractStage(built: Built, maxSegments?: number): Promise<ExtractResult> {
  // 试点开关：只抽前 N 块，用来在慢端点上快速走通「抽题 → 回填 → 落库」整条链路。
  // 正式导入不传（全量）。组身份仍按文件 hash 算，所以试点与全量重跑要用 --force。
  const segs = maxSegments && maxSegments > 0 ? built.questionSegs.slice(0, maxSegments) : built.questionSegs
  const perQuestion = segs.length > 0 && segs.every((s) => s.questionNo)
  const total = segs.reduce((n, s) => n + s.text.length, 0)
  const batchSize = perQuestion ? Math.min(3, Math.max(1, Math.round(total / 2500))) : 1
  return extractQuestions(segs, { batchSize })
}

/** 阶段 2：题目清单 + 答案册 → 按题号回填。 */
async function bindStage(built: Built, res: ExtractResult): Promise<BindResult> {
  return bindAnswersToQuestions(
    res.questions.map((q, i) => ({ index: i, content: q.content, type: q.type })),
    built.answerText,
  )
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const args = parseArgs(process.argv.slice(2))
  const plan = JSON.parse(readFileSync(args.plan, 'utf8')) as CorpusPlan
  if (args.figures && !args.layout) {
    // 没有结构层就没有「题 → 页码/题号」这层信息，图只能瞎挂——宁可不挂。
    console.error('--figures 需要同时开 --layout（图靠题号/页码归位），已忽略 --figures')
    args.figures = false
  }
  const buildOpts: BuildOptions = {
    forceVision: args.forceVision,
    layout: args.layout,
    layoutConcurrency: args.layoutConcurrency,
    figures: args.figures,
    rasterFigures: args.rasterFigures,
    assetsDir: args.assetsDir,
  }

  // 支持 `--group g15` 和 `--group 第一届` 两种写法：计划里的 id 会随重跑变化，
  // 组名反而稳定，调试时用名字更省事。
  const picked = plan.groups.filter((g) => args.groups.some((k) => g.id === k || g.title.includes(k)))
  if (picked.length === 0) {
    console.error(`计划里没有匹配的卷组：${args.groups.join('、')}`)
    process.exit(2)
  }

  const db = openDatabase(args.dbPath)
  const totals = { groups: 0, questions: 0, answered: 0, created: 0, skipped: 0, merged: 0, failed: 0, backfilled: 0 }
  try {
    for (const group of picked.slice(0, args.limit ?? picked.length)) {
      console.log(`\n===== ${group.id} ${group.title}（${group.action}${group.needs_vision ? ' · 视觉' : ''}）=====`)
      if (group.files.length === 0) {
        console.log('  （空组，跳过）')
        continue
      }

      let built = await buildSegments(plan, group, buildOpts)
      if (built.questionSegs.length === 0) {
        console.log('  ✗ 一块都没切出来')
        continue
      }

      const sourceHash = groupSourceHash(built.hashes)
      // 文件级查重要在抽题之前：重导一份卷子，模型要花十几分钟才产出一批
      // 「题干看起来不一样」的题（OCR 不稳定时每次猜的公式都不同），然后全部当新题落库。
      const prior = priorImports(db, sourceHash)
      if (prior.length && !args.force) {
        console.error(`\n  这一组已经导入过：${prior.map((p) => `${p.batch}（${p.n} 题）`).join('、')}`)
        console.error('  重导会产生重复题目（题干指纹拦不住 OCR 抖动）。确认要重导就加 --force。')
        process.exitCode = 1
        continue
      }

      const stageSegs = args.maxSegments
        ? Math.min(args.maxSegments, built.questionSegs.length)
        : built.questionSegs.length
      console.log(
        `\n  阶段 1 抽题（${stageSegs}/${built.questionSegs.length} 块，只送试题）` +
          (args.maxSegments ? '（--max-segments 试点）' : ''),
      )
      let t = Date.now()
      let res = await extractStage(built, args.maxSegments)
      console.log(`  ${((Date.now() - t) / 1000).toFixed(1)}s`)
      report(res)

      // ---- 下游升级闸门 ----
      // 有一类 PDF 文本层体检判 usable（汉字可读、控制字符很少），但公式被 OCR 替成形近字
      // （`∫`→`11`、`f(x)`→`巾)`）。字符级体检看不出来，只有抽完题才暴露：满屏待复核。
      // 竞赛卷 11 题全标待复核 → 直接换视觉重跑，别把乱码题干落库。
      const alreadyVision = args.forceVision || group.files.every((p) => {
        const f = plan.files.find((x) => x.id === p.file_id)
        return f && f.layer !== 'usable'
      })
      if (!alreadyVision) {
        const esc = shouldEscalateToVision(res.questions)
        if (esc.escalate) {
          console.log(`\n  ⚠ ${esc.reason}`)
          console.log('  → 换视觉重解析本组（ocr=force ocr-engine=vision）…')
          built = await buildSegments(plan, group, { ...buildOpts, forceVision: true })
          t = Date.now()
          res = await extractStage(built, args.maxSegments)
          console.log(`  ${((Date.now() - t) / 1000).toFixed(1)}s`)
          report(res)
        }
      }

      if (built.answerText.trim()) {
        console.log(`\n  阶段 2 回填（答案册 ${built.answerText.length} 字）`)
        t = Date.now()
        const bind = await bindStage(built, res)
        console.log(`  ${((Date.now() - t) / 1000).toFixed(1)}s`)
        for (const it of bind.items) {
          const q = res.questions[it.index]
          if (!q) continue
          q.answer = it.answer
          q.answer_origin = 'original'
          if (it.analysis) q.analysis = it.analysis
        }
        reportBind(bind, res)
      } else {
        console.log('\n  （本组没有独立答案册，跳过回填）')
      }

      // 配图核对放在回填**之后**：补回去的是 `![](...)`，插在正文里会稀释回填模型
      // 「这段题干长什么样」的判断，让它跟答案册对不上。
      if (built.figuresByQuestion.size) {
        const rep = repairExtractedFigures(res.questions, built.figuresByQuestion)
        console.log(
          `  配图核对：${built.figuresByQuestion.size} 题带图 / 补回 ${rep.repaired} 张` +
            `${rep.unmapped ? ` / 对不上号 ${rep.unmapped} 张` : ''}`,
        )
        for (const p of rep.problems.slice(0, 5)) console.log(`    ⚠ ${p}`)
      }
      for (const p of built.figureProblems.slice(0, 5)) console.log(`    ⚠ 配图：${p}`)

      // 有块抽题失败 = 这批题不完整。仍写入已抽出的部分（总比一题没有强），
      // 但统计行会显得「一切正常」，只有这一行 + 退出码能提醒补跑。
      if (res.stats.failed_blocks > 0) {
        console.error(
          `  ✗ 有 ${res.stats.failed_blocks} 块抽题失败，本组题目不完整；已抽出的题照常写入，` +
            '请补跑本组（--force）后再核对',
        )
        process.exitCode = 1
      }

      totals.groups++
      totals.questions += res.questions.length
      totals.answered += res.questions.filter((q) => q.answer.trim()).length

      const rep = await commitQuestions({
        db,
        questions: res.questions,
        sourceHash,
        apply: args.apply,
        force: args.force,
        dedup: args.dedup,
        link: args.link,
        linkOverwrite: args.linkOverwrite,
        backfillAnswers: args.backfill,
        ...(args.linkScope ? { linkScope: args.linkScope } : {}),
        ...(args.linkMinConfidence !== undefined ? { linkMinConfidence: args.linkMinConfidence } : {}),
        log: (s) => console.log(s),
      })
      if (rep.problems.length) {
        for (const p of rep.problems) console.error(`  ✗ ${p}`)
        process.exitCode = 1
      }
      if (rep.applied) {
        totals.created += rep.applied.created
        totals.skipped += rep.applied.skipped
        totals.merged += rep.applied.merged
        totals.failed += rep.applied.items.filter((i) => i.status === 'failed').length
      }
      totals.backfilled += rep.backfilled
    }
  } finally {
    closeDatabase()
  }

  console.log(
    `\n合计：${totals.groups} 组 / ${totals.questions} 题（带答案 ${totals.answered}）` +
      (args.apply
        ? ` → created ${totals.created} + skipped ${totals.skipped} + merged ${totals.merged} + failed ${totals.failed}` +
          (totals.backfilled ? ` / 补答案 ${totals.backfilled}` : '')
        : '（dry-run，未写库）'),
  )
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
