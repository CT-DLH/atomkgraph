// 统一知识录入 CLI：一份教材/讲义 → 知识点 + 题目（含答案回填）。
//
// 用法：
//   npx tsx scripts/ingest/know-ingest.ts --token <hash> --parent kn_xxx --chapter 第1章 [--apply]
//   npx tsx scripts/ingest/know-ingest.ts --file <pdf>  --parent kn_xxx --chapter 第1章
//
// 默认 dry-run。**编排不在这里**：参数解析与打印在这个文件，真正的
// 解析→视觉→计划→落库→挂题顺序在 core 的 IngestService（HTTP/MCP 共用同一份）。

import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { checkAnswers } from '../../packages/core/src/ingest/solve-check.js'
import type { UnifiedPlan } from '../../packages/core/src/ingest/unified.js'
import type { ParsedDocument } from '../../packages/core/src/ingest/parse.js'
import {
  IngestService,
  summarize,
  type IngestEvent,
  type PreparedIngest,
} from '../../packages/core/src/services/ingest-service.js'
import { resolveModelChain, createRotatingChat } from '../../packages/core/src/llm/rotate.js'

interface Args {
  token?: string
  file?: string
  parent: string
  chapter?: string
  /** 只跑指定节（标签精确匹配或路径包含），用于单节补跑 */
  sections?: string[]
  limit?: number
  maxLevel: number
  dbPath: string
  apply: boolean
  only?: 'knowledge' | 'questions'
  containerGuides: boolean
  /**
   * 认领到的库节点是否跟着新材料改挂（默认**关**）。
   * 关着才叫「合并进现有树」：正文并进去、节点留在原位。
   * `--reparent` 打开，用于「按新书重排库结构」的场景。
   */
  reparent: boolean
  /**
   * 结构整形（默认开）：折叠「本节主题的同义重述」那层包装、把平铺过多的兄弟分组。
   * `--no-shape` 关掉，用来对比「忠于教材顺序」的原样结构。
   */
  shape: boolean
  /** 标题对齐（默认开）：把「换了说法」的节点标题改回库里原标题，`--no-align` 关掉 */
  align: boolean
  /**
   * 语义对回（默认开）：结构匹配落空时，用向量召回 + 模型判决补上
   * 「换名字/换粒度/上位分组」，`--no-semantic` 关掉。
   */
  semantic: boolean
  /** 增量正文比对认领（默认开）：对 probe 判新建的节点再比对正文，放行同名正主预留。--no-reconcile 关 */
  reconcile: boolean
  /** 全覆盖合并（默认开）：低重合的认领节点也追加新材料内容，而非判冲突。--no-full-coverage 关 */
  fullCoverage: boolean
  /**
   * 抽取检查点（默认开）：每节抽完立刻落盘，重跑只花失败那几节的 token。
   *
   * 为什么要它：全章 33 节串行约 20 分钟，一次超时/429/Ctrl-C 就整章白跑。
   * `--no-extract-cache` 关掉（改了 prompt 但忘了 bump `EXTRACT_PROMPT_VERSION` 时强制重抽）。
   */
  extractCache: boolean
  /** 落库后立刻跑挂载阶段（模型判归属）；`--no-link` 关掉 */
  link: boolean
  /**
   * 用视觉模型重转录习题/答案页（默认开）。`--no-vision` 关掉。
   * 关掉就只能拿到 RapidOCR 的结果——排版靠 `text-clean` 能修，**认错的字修不了**。
   */
  vision: boolean
  /** 手动指定要重转录的页（`22-25,48`）；省略 = 从大纲自动找习题节与答案节 */
  visionPages?: number[]
  /** 单页转写的输出预算（`--vision-max-tokens`）。默认 16384；仍被截断会自动加预算重跑一次 */
  visionMaxTokens?: number
  /** 让模型独立解一遍题，与官方答案对照（`--check`）。默认关：58 题约 8 次调用 */
  check: boolean
  /** 忽略视觉页缓存重跑（`--vision-force`）。正常重跑不必加：缓存命中是零成本的 */
  visionForce: boolean
  source?: string
  /** 把计划写成 JSON，供审阅后 `--from-plan` 直接落库（避免为了再看一遍重跑模型） */
  savePlan?: string
  /**
   * 有节抽取失败时仍然落库。默认**不允许**：半成品计划落库后，那几节会悄悄保留
   * 旧结构，而下一次跑又会被判成 conflict，谁也想不起来当初少了什么。
   */
  allowPartial: boolean
  /** 覆盖模型轮换列表（逗号分隔）。不给则用 LLM_CHAT_MODELS 或「现役模型 + 实测备胎」 */
  models?: string
  /** 从已保存的计划落库 */
  fromPlan?: string
  /**
   * R61：不建卷（题全进散题池）。临时试跑、或材料性质不明时用。
   * 默认**建卷**——「卷只在录入时设置」，不在这里建就永远没有卷。
   */
  noPaper: boolean
  /**
   * `--no-sheet-llm`：题目切分不走 LLM，只用正则。
   *
   * 正则要求题号被正确读出来，OCR 错一位就整道题丢失且不报错
   * （第4章 4.2 节把「10.」读成「30.」，丢了 3 道题）。仅在调试/成本敏感时用。
   */
  noSheetLlm: boolean
}

/** `22-25,48` → [22,23,24,25,48] */
function parsePageRanges(s: string): number[] {
  const out = new Set<number>()
  for (const part of s.split(/[,;，]/)) {
    const t = part.trim()
    if (!t) continue
    const m = t.match(/^(\d+)\s*-\s*(\d+)$/)
    if (m) {
      const from = Number(m[1])
      const to = Number(m[2])
      for (let p = from; p <= to; p++) out.add(p)
      continue
    }
    const n = Number(t)
    if (Number.isInteger(n) && n > 0) out.add(n)
  }
  return [...out].sort((a, b) => a - b)
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const parent = get('parent')
  const token = get('token')
  const file = get('file')
  const fromPlan = get('from-plan')
  if (!fromPlan && (!parent || (!token && !file))) {
    console.error(
      '用法：--token <hash> | --file <pdf> | --from-plan <json>；--parent <knowledge_id> [--chapter 第1章] [--section 1.2.3] [--limit N] [--only knowledge|questions] [--no-link] [--no-paper] [--no-vision] [--vision-pages 22-25,48] [--vision-max-tokens 16384] [--no-vision-native] [--no-container-guides] [--no-shape] [--no-align] [--no-semantic] [--no-reconcile] [--no-full-coverage] [--no-extract-cache] [--models a,b,c] [--save-plan out.json] [--allow-partial] [--apply]',
    )
    process.exit(2)
  }
  return {
    ...(token ? { token } : {}),
    ...(file ? { file } : {}),
    parent: parent ?? '',
    ...(get('chapter') ? { chapter: get('chapter')! } : {}),
    ...(get('section')
      ? {
          sections: get('section')!
            .split(/[,;，]/)
            .map((s) => s.trim())
            .filter(Boolean),
        }
      : {}),
    ...(get('limit') ? { limit: Number(get('limit')) } : {}),
    ...(get('source') ? { source: get('source')! } : {}),
    ...(get('save-plan') ? { savePlan: get('save-plan')! } : {}),
    ...(get('models') ? { models: get('models')! } : {}),
    ...(get('from-plan') ? { fromPlan: get('from-plan')! } : {}),
    ...(get('vision-pages') ? { visionPages: parsePageRanges(get('vision-pages')!) } : {}),
    ...(get('vision-max-tokens') ? { visionMaxTokens: Number(get('vision-max-tokens')!) } : {}),
    ...(get('only') === 'knowledge' || get('only') === 'questions' ? { only: get('only') as 'knowledge' | 'questions' } : {}),
    maxLevel: get('max-level') ? Number(get('max-level')) : 2,
    dbPath: get('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db'),
    apply: argv.includes('--apply'),
    /**
     * 抽取检查点（默认开）：每节抽完立刻落盘，重跑时直接复用。
     * `--no-extract-cache` 关掉——改完 prompt 又忘了 bump 版本时用它强制重抽。
     */
    extractCache: !argv.includes('--no-extract-cache'),
    containerGuides: !argv.includes('--no-container-guides'),
    reparent: argv.includes('--reparent'),
    shape: !argv.includes('--no-shape'),
    align: !argv.includes('--no-align'),
    semantic: !argv.includes('--no-semantic'),
    reconcile: !argv.includes('--no-reconcile'),
    fullCoverage: !argv.includes('--no-full-coverage'),
    link: !argv.includes('--no-link'),
    vision: !argv.includes('--no-vision'),
    check: argv.includes('--check'),
    visionForce: argv.includes('--vision-force'),
    allowPartial: argv.includes('--allow-partial'),
    noPaper: argv.includes('--no-paper'),
    noSheetLlm: argv.includes('--no-sheet-llm'),
  }
}

/**
 * 书名：文件名去掉扩展名。source_detail 靠它溯源，不能空。
 *
 * `doc` 允许为 `null`：`--from-plan` 路径下**根本没有文档**（计划是从 JSON 读回来的），
 * 早先这里签名写死 `ParsedDocument`、调用处传 `doc!`，于是
 * `know-ingest --from-plan x.json --apply` 必崩在 `Cannot read properties of null (reading 'title')`。
 * 那条路径正是脚本自己推荐的「审阅后落库」用法（`--save-plan` 的配套），
 * 也就是说**推荐用法一跑就崩**，而 dry-run 不经过这里，所以从没被发现。
 *
 * `--from-plan` 下依次回退：`--source` → 计划文件名 → '未命名材料'。
 */
function sourceNameOf(args: Args, doc: ParsedDocument | null): string {
  if (args.source) return args.source
  if (doc?.title?.trim()) return doc.title.trim()
  const fromFile = (args.file ?? '').split(/[\\/]/).pop()?.replace(/\.pdf$/i, '')
  if (doc) return fromFile || '未命名材料'
  // from-plan：没有文档，用计划文件名当书名（比 '未命名材料' 可追溯得多）
  const fromPlan = (args.fromPlan ?? '').split(/[\\/]/).pop()?.replace(/\.json$/i, '')
  return fromPlan || fromFile || '未命名材料'
}


async function main(): Promise<void> {
  // 脚本入口负责环境：core 不读 .env、不碰 process.argv
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const argv = process.argv.slice(2)
  const args = parseArgs(argv)
  const sourceName = (doc: ParsedDocument | null): string => sourceNameOf(args, doc)

  // 模型轮换也由入口构造，注入 service —— core 保持零轮换耦合
  const fromPlan = args.fromPlan
    ? (JSON.parse(await import('node:fs').then((m) => m.readFileSync(args.fromPlan!, 'utf8'))) as UnifiedPlan)
    : null
  const modelChain = resolveModelChain(args.models)
  const rotation = fromPlan
    ? null
    : createRotatingChat({
        models: modelChain,
        timeoutMs: Number(process.env.LLM_ROTATE_TIMEOUT_MS ?? 120_000),
        onEvent: (e) =>
          console.log(
            `  [模型轮换] ${e.kind === 'switch' ? `${e.from} → ${e.to}` : `整条链都失败（${e.from}）`}：${e.reason}`,
          ),
      })
  if (rotation) {
    console.log(
      `模型轮换链：${modelChain.join(' → ')}（单次超时 ${Number(process.env.LLM_ROTATE_TIMEOUT_MS ?? 120_000) / 1000}s）`,
    )
  }

  const db = openDatabase(args.dbPath)
  try {
    const events: IngestEvent[] = []
    const svc = new IngestService({
      db,
      onEvent: (e) => {
        events.push(e)
        // 视觉/计划的细粒度进度沿用旧版前缀；编排事件也从这里出来
        if (e.phase === 'vision' || e.phase === 'plan' || e.phase === 'load') {
          console.log(`  ${e.message}`)
        }
      },
    })

    const source = fromPlan
      ? ({ kind: 'plan', plan: fromPlan } as const)
      : args.token
        ? ({ kind: 'token', token: args.token, file: args.file } as const)
        : ({ kind: 'file', file: args.file! } as const)

    const prepared = await svc.prepare({
      source,
      parentId: args.parent,
      sourceName: sourceName(null),
      ...(args.chapter ? { chapter: args.chapter } : {}),
      ...(args.sections ? { sections: args.sections } : {}),
      ...(args.limit ? { limitSections: args.limit } : {}),
      maxLevel: args.maxLevel,
      containerGuides: args.containerGuides,
      shape: args.shape,
      align: args.align,
      semantic: args.semantic,
      reconcile: args.reconcile,
      fullCoverage: args.fullCoverage,
      reparent: args.reparent,
      skipKnowledge: args.only === 'questions',
      skipQuestions: args.only === 'knowledge',
      noSheetLlm: args.noSheetLlm,
      vision: args.vision,
      visionForce: args.visionForce,
      ...(args.visionPages ? { visionPages: args.visionPages } : {}),
      ...(args.visionMaxTokens ? { visionMaxTokens: args.visionMaxTokens } : {}),
      checkpointDir: args.extractCache ? undefined : null,
      ...(rotation ? { chat: rotation.chat } : {}),
    })

    if (rotation) {
      const s = rotation.stats()
      const per = Object.entries(s.byModel)
        .map(([m, v]) => `${m.split('/').pop()} ${v.ok}✓/${v.failed}✗`)
        .join('，')
      console.log(
        `模型轮换：尝试 ${s.attempts} 次 / 切换 ${s.switches} 次；当前首选 ${s.preferred}；` +
          (per || '本次没有模型调用'),
      )
    }
    if (args.savePlan) {
      writeFileSync(args.savePlan, JSON.stringify(prepared.plan, null, 1), 'utf8')
      console.log(`\n计划已保存：${args.savePlan}（审阅后加 --from-plan 落库）`)
    }

    for (const line of summarize(prepared)) console.log(line)

    const plan = prepared.plan
    const reuse = (plan.stats.cached_sections ?? 0) + (plan.stats.cached_guides ?? 0)
    if (reuse > 0) {
      console.log(
        `  ↳ 检查点复用 ${plan.stats.cached_sections ?? 0} 节抽取 + ${plan.stats.cached_guides ?? 0} 条导读` +
          `（省下 ${reuse} 次模型调用）`,
      )
    }
    const failedSections = plan.failed_sections ?? []
    if (failedSections.length) {
      console.log(`\n⚠ 有 ${failedSections.length} 节没抽出知识点（这几节的结构会保持库里原样）：`)
      for (const f of failedSections) console.log(`  · ${f.path}  [${f.code}] ${f.message}`)
      console.log(
        reuse > 0
          ? `  补跑：直接再跑一次同一命令（已抽好的 ${reuse} 节走检查点，只重试失败的这 ${failedSections.length} 节）`
          : '  补跑：--section <标签>（可逗号分隔多个）',
      )
    }

    const order = ['create', 'update', 'conflict', 'unchanged'] as const
    for (const action of order) {
      const list = plan.knowledge.items.filter((i) => i.action === action)
      if (!list.length) continue
      console.log(`\n-- 知识点 ${action} (${list.length}) --`)
      for (const it of list.slice(0, 15)) {
        console.log(`  ${it.path}  [新 ${it.new_chars} / 旧 ${it.old_chars}]  ${it.reason}`)
        if (it.old_title) console.log(`      ↳ 标题：「${it.old_title}」→「${it.rename_to}」`)
      }
      if (list.length > 15) console.log(`  …还有 ${list.length - 15} 条`)
    }

    if (plan.sheets.length) {
      console.log('\n-- 习题节 --')
      for (const s of plan.sheets) {
        const via = s.via === 'llm' ? 'LLM切分' : s.via === 'regex' ? '正则切分(降级)' : ''
        console.log(
          `  ${s.path}：${s.questions} 题，配对答案 ${s.matched}` +
            `${via ? `，${via}` : ''}` +
            `${s.missing.length ? `，缺答案 [${s.missing.join(',')}]` : ''}` +
            `${s.extra.length ? `，多余答案 [${s.extra.join(',')}]` : ''}` +
            `${s.warnings.length ? ` ⚠ ${s.warnings.join(' | ')}` : ''}`,
        )
      }
    }

    if (plan.questions.length) {
      console.log('\n-- 题目样例（前 5 道）--')
      for (const qa of plan.questions.slice(0, 5)) {
        const q = qa.question
        console.log(
          `  [${q.no} ${q.type}${q.issues.length ? ` ⚠${q.issues.join(',')}` : ''}] ${q.content.replace(/\n/g, ' ').slice(0, 60)}`,
        )
        console.log(`      兜底节点 ${qa.attach_path}；选项 ${q.options.length}；答案「${q.answer.slice(0, 24)}」`)
      }
      const byType: Record<string, number> = {}
      for (const qa of plan.questions) byType[qa.question.type] = (byType[qa.question.type] ?? 0) + 1
      console.log(`  题型分布：${Object.entries(byType).map(([k, v]) => `${k}=${v}`).join(' ')}`)
    }

    // 模型独立解题是 CLI 专属的审阅辅助，不进 service
    if (args.check && plan.questions.length) {
      console.log('\n-- 模型解题 vs 官方答案 --')
      const inputs = plan.questions.map((qa, i) => ({
        no: String(i + 1),
        type: qa.question.type,
        content: qa.question.content,
        options: qa.question.options,
        official_answer: qa.question.answer,
      }))
      const { verdicts, stats } = await checkAnswers(inputs, { onProgress: (m) => console.log(`  ${m}`) })
      const bad = verdicts.filter((v) => v.agree === false)
      const unsure = verdicts.filter((v) => v.unsure)
      console.log(
        `  一致 ${stats.agree} / 不一致 ${stats.disagree} / 无法判 ${stats.undecided}` +
          `（模型说题面有问题 ${stats.unsure}）；调用 ${stats.llm_calls} 次，失败 ${stats.failed} 批`,
      )
      for (const v of bad) {
        const qa = plan.questions[Number(v.no) - 1]
        console.log(`  ✗ ${qa?.question.source_detail ?? v.no}：官方「${v.official_answer}」/ 模型「${v.model_answer}」`)
        console.log(`      ${v.reasoning.slice(0, 100)}`)
      }
      for (const v of unsure) {
        const qa = plan.questions[Number(v.no) - 1]
        console.log(`  ? ${qa?.question.source_detail ?? v.no}：模型认为题面有问题 —— ${v.reasoning.slice(0, 100)}`)
      }
      if (args.savePlan) {
        const p = args.savePlan.replace(/\.json$/i, '') + '.check.json'
        writeFileSync(p, JSON.stringify(verdicts, null, 1), 'utf8')
        console.log(`  对照结果已保存：${p}`)
      }
    }

    if (plan.warnings.length) {
      console.log('\n-- 警告 --')
      const key = (w: string): number =>
        /跳过|降级|失败|超时|embedding|语义|全部没通过|LLM_BAD_JSON/.test(w) ? 1 : 0
      const sorted = [...plan.warnings].sort((a, b) => key(b) - key(a))
      for (const w of sorted.slice(0, 20)) console.log(`  ⚠ ${w}`)
      if (sorted.length > 20) console.log(`  …还有 ${sorted.length - 20} 条（按重要性排序，关键的都在上面）`)
    }

    if (!args.apply) {
      console.log('\n（dry-run，未写库；确认后加 --apply）')
      return
    }

    const r = await svc.commit(prepared, {
      allowPartial: args.allowPartial,
      link: args.link,
      ...(args.noPaper
        ? { paper: false as const }
        : {
            paper: {
              title: sourceName(prepared.doc),
              kind: (args.only === 'knowledge' ? 'collection' : 'exam') as 'exam' | 'collection',
              sourceFile: args.file ?? prepared.doc?.file_path ?? '',
              confirmed: true,
            },
          }),
    })
    console.log(`\n已落库：知识点 created=${r.apply.knowledge.created} updated=${r.apply.knowledge.updated}；` +
      `题目 created=${r.apply.questions.created} skipped=${r.apply.questions.skipped}`)
    console.log(`  批次号 ${r.apply.questions.batch_id}`)
    if (r.apply.paper.paper_id) {
      console.log(`  卷 ${r.apply.paper.paper_id}「${sourceName(prepared.doc)}」：${r.apply.paper.attached} 题归入卷内`)
    } else {
      console.log('  （未建卷：题进散题池）')
    }
    for (const w of r.apply.paper.warnings) console.log(`  ⚠ ${w}`)
    if (r.apply.knowledge.mismatch.length) {
      console.log('⚠️ 知识点预检与实际不符：')
      for (const m of r.apply.knowledge.mismatch) console.log('  ', m)
    }
    if (r.apply.knowledge.failed.length) {
      console.log(
        `\n⚠️ 有 ${r.apply.knowledge.failed.length} 个节点没写进去（其余已落库；失败的节点连同子树被跳过）：`,
      )
      for (const f of r.apply.knowledge.failed.slice(0, 10)) console.log(`  · ${f.path}：${f.error}`)
      if (r.apply.knowledge.failed.length > 10) console.log(`  …还有 ${r.apply.knowledge.failed.length - 10} 条`)
      process.exitCode = 1
    }
    if (r.link && r.link.judge_failed > 0) {
      console.log(
        `⚠️ ${r.link.judge_failed} 批模型调用失败——这些题只挂了节级兜底边；` +
          '稍后用 scripts/ingest/question-link.ts --scope <章节> --overwrite --apply 重挂，只重写 AI 边',
      )
    }
    void events
  } finally {
    closeDatabase()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
