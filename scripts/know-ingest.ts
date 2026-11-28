// 统一知识录入 CLI：一份教材/讲义 → 知识点 + 题目（含答案回填）。
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/know-ingest.ts \
//     --token <parse缓存hash> --parent kn_xxx --chapter 第1章 [--apply]
//
//   或直接从文件解析（大文件会重跑 OCR，除了第一次都建议用 --token）：
//   node node_modules/tsx/dist/cli.mjs scripts/know-ingest.ts \
//     --file "D:/work/learning/计网/xxx.pdf" --parent kn_xxx --chapter 第1章
//
// 默认 **dry-run**：跑抽取、切题、比对，把计划打印全，一个字节不写库。
// 确认后再加 `--apply`。`--only questions` 可只跑题目侧（不花知识点抽取的 token）。

import { join, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { openDatabase, closeDatabase } from '../packages/core/src/db/connection.js'
import { loadParsed, parseFile, defaultCacheDir } from '../packages/core/src/ingest/parse.js'
import { ExtractCheckpoint, sourceCheckpointKey } from '../packages/core/src/ingest/extract-checkpoint.js'
import { upgradeExercisePages } from '../packages/core/src/ingest/upgrade-pages.js'
import { checkAnswers } from '../packages/core/src/ingest/solve-check.js'
import { planUnifiedIngest, applyUnifiedPlan, linkIngestedQuestions, incompletePlanReason, type UnifiedPlan } from '../packages/core/src/ingest/unified.js'
import { resolveModelChain, createRotatingChat } from '../packages/core/src/llm/rotate.js'
import type { ParsedDocument } from '../packages/core/src/ingest/parse.js'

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

async function loadDoc(args: Args): Promise<ParsedDocument> {
  if (args.token) {
    const doc = await loadParsed(args.token)
    if (!doc) {
      console.error(`解析缓存不存在：${args.token}（先用 /api/ingest/parse 或 scripts/ocr-book.ts 生成）`)
      process.exit(2)
    }
    return doc
  }
  const file = args.file!
  const bytes = readFileSync(file)
  console.log(`解析 ${file}（${(bytes.length / 1024 / 1024).toFixed(1)} MB）…`)
  const doc = await parseFile(file, { ocr: 'auto' })
  console.log(`解析完成：${doc.pages.length} 页 / ${doc.markdown.length} 字 / token=${doc.content_hash}`)
  return doc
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
  // 脚本不走 server 的 env 加载：不手动 load，LLM key 会是空的（表现为「未配置 LLM」）
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const argv = process.argv.slice(2)
  const args = parseArgs(argv)
  const fromPlan = args.fromPlan
  // 现役模型挂住时自动切下一个，而不是整节作废：列表 = --models > LLM_CHAT_MODELS > 现役 + 备胎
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
  if (rotation) console.log(`模型轮换链：${modelChain.join(' → ')}（单次超时 ${Number(process.env.LLM_ROTATE_TIMEOUT_MS ?? 120_000) / 1000}s）`)
  let doc = fromPlan ? null : await loadDoc({ ...args, parent: args.parent })

  // 习题页先重转录一遍：这份教材的文本层是 RapidOCR，`10^8`→`10°`、`仅ⅠⅡⅢ`→`仅IⅡI`
  // 这类错**正则修不了**（改字就是猜），只有回到页面图片让视觉模型重抄。
  // 失败不阻断：提示后继续用原 OCR 结果（排版还能靠 text-clean 救回来）。
  if (doc && args.vision) {
    try {
      const up = await upgradeExercisePages(doc, {
        filePath: args.file ?? doc.file_path,
        force: args.visionForce,
        cacheDir: join(process.cwd(), '.cache', 'vision'),
        withNative: !argv.includes('--no-vision-native'),
        ...(args.chapter ? { chapter: args.chapter } : {}),
        ...(args.visionPages ? { pages: args.visionPages } : {}),
        ...(args.visionMaxTokens ? { maxTokens: args.visionMaxTokens } : {}),
        log: (m) => console.log(`  ${m}`),
      })
      doc = up.doc
      if (up.suspicious.length) {
        console.log(
          '  ⚠ 这些页视觉转录后字数明显变少，可能漏抄：' +
            up.suspicious.map((s) => `p${s.page}(${s.before}→${s.after})`).join(', '),
        )
      }
      if (up.figures) {
        const withFig = up.continuity.filter((c) => c.figures > 0)
        console.log(`  图/表 ${up.figures} 处（${withFig.map((c) => `p${c.page}×${c.figures}`).join(', ')}）`)
      }
      const unsure = up.continuity.filter((c) => c.unsure > 0)
      if (unsure.length) {
        console.log(`  · 有存疑符号的页：${unsure.map((c) => `p${c.page}(${c.unsure})`).join(', ')}`)
      }
      for (const c of up.continuity.filter((c) => c.notes)) console.log(`  · p${c.page} 备注：${c.notes}`)
    } catch (e) {
      console.warn(`  ⚠ 视觉重转录不可用，继续用原 OCR 文本：${(e as Error).message}`)
    }
  }
  const db = openDatabase(args.dbPath)
  try {
    const t0 = Date.now()
    let plan: UnifiedPlan
    if (fromPlan) {
      console.log(`读取计划 ${fromPlan}…`)
      plan = JSON.parse(readFileSync(fromPlan, 'utf8')) as UnifiedPlan
    } else {
      console.log(`\n计划中…（${args.only ?? '知识点 + 题目'}）`)
      // 这个分支里 doc 一定非空（第 179 行 fromPlan 时才是 null），
      // 但用显式收窄而不是 `doc!`——`!` 会把这个不变量藏起来，改坏时是运行时崩而不是类型报错。
      if (!doc) throw new Error('内部错误：非 --from-plan 路径缺少解析结果')
      const checkpoint = args.extractCache
        ? new ExtractCheckpoint(
            // 与解析缓存同一个根（仓库根的 .cache，不随 cwd 漂），放同级的 extract/
            join(dirname(defaultCacheDir()), 'extract'),
            // 源身份按**源文件位置**算（不按正文内容）：清洗改一处正文也不换文件，
            // 没动过的节按节内容复用、改动的节才重抽。fallback 到标题/内容哈希，
            // 保证任何来源都能拿到一个稳定且唯一的文件名。
            sourceCheckpointKey(doc.file_path || doc.title || doc.content_hash),
          )
        : undefined
      if (checkpoint) console.log(`抽取检查点：${checkpoint.file}`)
      plan = await planUnifiedIngest(doc, {
        db,
        parentId: args.parent,
        sourceName: sourceNameOf(args, doc),
        ...(args.chapter ? { chapter: args.chapter } : {}),
        ...(args.sections ? { sections: args.sections } : {}),
        ...(args.limit ? { limitSections: args.limit } : {}),
        maxLevel: args.maxLevel,
        containerGuides: args.containerGuides,
        ...(args.reparent ? { reparent: true } : {}),
        ...(args.shape ? {} : { shape: false }),
        ...(args.align ? {} : { align: false }),
        ...(args.semantic ? {} : { semantic: false }),
        ...(args.reconcile ? {} : { reconcile: false }),
        ...(args.fullCoverage ? {} : { fullCoverage: false }),
        skipKnowledge: args.only === 'questions',
        // 题号只作展示，不参与答案配对；默认走 LLM 切分，--no-sheet-llm 才降级回正则
        noSheetLlm: args.noSheetLlm,
        skipQuestions: args.only === 'knowledge',
        ...(rotation ? { chat: rotation.chat } : {}),
        ...(checkpoint ? { checkpoint } : {}),
        onProgress: (m) => console.log(`  ${m}`),
      })
      if (checkpoint) console.log(`  ${checkpoint.summary()}`)
    }
    const secs = Date.now() - t0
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
      writeFileSync(args.savePlan, JSON.stringify(plan, null, 1), 'utf8')
      console.log(`\n计划已保存：${args.savePlan}（审阅后加 --from-plan 落库）`)
    }

    console.log(`\n范围：内容 ${plan.counts.content} 节 / 习题 ${plan.counts.exercise} / 答案 ${plan.counts.answer} / 小结 ${plan.counts.summary}`)
    console.log(`知识点：${plan.stats.knowledge_sections} 节抽出 ${plan.stats.knowledge_nodes} 个节点；题目：${plan.stats.questions} 道`)
    // 复用节数单独说一句：它是「重跑只花失败那几节」的直接证据，
    // 混在总节数里看不出省了多少。
    const reuse = (plan.stats.cached_sections ?? 0) + (plan.stats.cached_guides ?? 0)
    if (reuse > 0) {
      console.log(
        `  ↳ 检查点复用 ${plan.stats.cached_sections ?? 0} 节抽取 + ${plan.stats.cached_guides ?? 0} 条导读` +
          `（省下 ${reuse} 次模型调用）`,
      )
    }
    const alignBit = plan.stats.aligned ? `；标题对齐 ${plan.stats.aligned} 个` : ''
    const semBit = plan.stats.semantic_matched ? `；语义对回 ${plan.stats.semantic_matched} 个` : ''
    console.log(`答案缺失 ${plan.stats.answers_missing}；待复核 ${plan.stats.needs_review}${alignBit}${semBit}；` +
      `知识点计划 ${plan.knowledge.counts.create} 新建 / ${plan.knowledge.counts.update} 更新 / ` +
      `${plan.knowledge.counts.unchanged} 不变 / ${plan.knowledge.counts.conflict} 冲突` +
      `${plan.knowledge.cross_level ? `（含跨层认领 ${plan.knowledge.cross_level}）` : ''}；用时 ${(secs / 1000).toFixed(1)}s`)
    // 老计划（本字段加入之前存的 JSON）没有 failed_sections，不能直接取 .length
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
        // 正文覆盖会连带改名，单独列一行：标题变更比正文变更更需要人工过目
        if (it.old_title) console.log(`      ↳ 标题：「${it.old_title}」→「${it.rename_to}」`)
      }
      if (list.length > 15) console.log(`  …还有 ${list.length - 15} 条`)
    }

    if (plan.sheets.length) {
      console.log('\n-- 习题节 --')
      for (const s of plan.sheets) {
        const via = s.via === 'llm' ? 'LLM切分' : s.via === 'regex' ? '正则切分(降级)' : ''
        console.log(`  ${s.path}：${s.questions} 题，配对答案 ${s.matched}` +
          `${via ? `，${via}` : ''}` +
          `${s.missing.length ? `，缺答案 [${s.missing.join(',')}]` : ''}` +
          `${s.extra.length ? `，多余答案 [${s.extra.join(',')}]` : ''}` +
          `${s.warnings.length ? ` ⚠ ${s.warnings.join(' | ')}` : ''}`)
      }
    }

    if (plan.questions.length) {
      console.log('\n-- 题目样例（前 5 道）--')
      for (const qa of plan.questions.slice(0, 5)) {
        const q = qa.question
        console.log(`  [${q.no} ${q.type}${q.issues.length ? ` ⚠${q.issues.join(',')}` : ''}] ${q.content.replace(/\n/g, ' ').slice(0, 60)}`)
        console.log(`      兜底节点 ${qa.attach_path}；选项 ${q.options.length}；答案「${q.answer.slice(0, 24)}」`)
      }
      const byType: Record<string, number> = {}
      for (const qa of plan.questions) byType[qa.question.type] = (byType[qa.question.type] ?? 0) + 1
      console.log(`  题型分布：${Object.entries(byType).map(([k, v]) => `${k}=${v}`).join(' ')}`)
    }

    // 模型独立解一遍：**不给它官方答案**（给了就会附和），解完再在本地比对。
    // 不一致不代表题目错——可能是教材错、模型错、或者我们转录错，一律交人工看。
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
      // 降级/失败类警告必须排在前面：全章 33 条警告里「语义查重已跳过」原本排在第 30 条，
      // 截前 20 条会让「增强层静默失效」完全看不见，还以为计划是完整的。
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

    const incomplete = incompletePlanReason(plan)
    if (incomplete && !args.allowPartial) {
      console.error(`\n${incomplete}`)
      process.exitCode = 1
      return
    }
    if (incomplete) console.warn(`\n⚠ ${incomplete.split('\n')[0]}（已用 --allow-partial 放行）`)

    if (plan.stats.questions === 0 && plan.stats.knowledge_nodes === 0) {
      console.error('\n计划是空的，不落库。（抽取全部失败？看上面的警告）')
      process.exitCode = 1
      return
    }

    /**
     * 材料级身份（用于题目查重 + 卷的 identity_key）。
     *
     * 三条输入路径必须都能给出一个**稳定**的值，否则「同一份材料导两次」会建两张卷、
     * 题也会翻倍。历史坑：这里原先只认 `--token` 和文档，**`--from-plan` 两条都没有**，
     * 于是 sourceHash=undefined → `applyUnifiedPlan` 里 `identityKey` 传不下去
     * （见 unified.ts 的 `...(opts.sourceHash ? {identityKey} : {})`）→ 卷根本建不起来。
     * 而 `--from-plan` 正是 `--save-plan` 推荐的「审阅后落库」用法。
     *
     * `--from-plan` 下改用**计划本体**的 hash：同一份 JSON 再导一次 hash 相同，
     * 卷复用、题被指纹查重跳过——与直接解析文件的效果一致。
     */
    const sourceHash =
      args.token ??
      (doc ? createHash('sha256').update(doc.markdown).digest('hex') : undefined) ??
      (fromPlan ? createHash('sha256').update(JSON.stringify(plan)).digest('hex') : undefined)
    const r = applyUnifiedPlan(db, plan, {
      ...(sourceHash ? { sourceHash } : {}),
      // R61：建卷。题按 `paper_part`（原文题头）分组，`paper_order` 由落库层顺序生成。
      // 没给 --no-paper 时才建：临时试跑不该在库里留一张卷。
      ...(args.noPaper
        ? {}
        : {
            paper: {
              title: sourceNameOf(args, doc),
              // 试卷 → exam；只跑知识点（`--only knowledge`）时不该冒出卷
              kind: (args.only === 'knowledge' ? 'collection' : 'exam') as 'exam' | 'collection',
              sourceFile: args.file ?? doc?.file_path ?? '',
              confirmed: true,
            },
          }),
    })
    console.log(`\n已落库：知识点 created=${r.knowledge.created} updated=${r.knowledge.updated}；` +
      `题目 created=${r.questions.created} skipped=${r.questions.skipped}`)
    console.log(`  批次号 ${r.questions.batch_id}`)
    if (r.paper.paper_id) {
      console.log(`  卷 ${r.paper.paper_id}「${sourceNameOf(args, doc)}」：${r.paper.attached} 题归入卷内`)
    } else {
      console.log('  （未建卷：题进散题池）')
    }
    for (const w of r.paper.warnings) console.log(`  ⚠ ${w}`)
    if (r.knowledge.mismatch.length) {
      console.log('⚠️ 知识点预检与实际不符：')
      for (const m of r.knowledge.mismatch) console.log('  ', m)
    }
    // 逐条容错的代价：失败的节点不会出现在库里，必须点名。
    // 退出码置 1——「报告说落库成功、其实少了一棵子树」比整批失败更难发现。
    if (r.knowledge.failed.length) {
      console.log(
        `\n⚠️ 有 ${r.knowledge.failed.length} 个节点没写进去（其余已落库；失败的节点连同子树被跳过）：`,
      )
      for (const f of r.knowledge.failed.slice(0, 10)) console.log(`  · ${f.path}：${f.error}`)
      if (r.knowledge.failed.length > 10) console.log(`  …还有 ${r.knowledge.failed.length - 10} 条`)
      process.exitCode = 1
    }

    // 挂载阶段：题目入库时**不建边**，归属在这里由模型判（R40）。
    // 落库和挂载拆成两步是因为挂载要花模型调用，`--no-link` 可以只入库、稍后统一挂。
    if (args.link && r.questions.pending_link.length > 0) {
      console.log(`\n挂载中…（${r.questions.pending_link.length} 道题，候选树 = 本次章节子树）`)
      const t1 = Date.now()
      const lk = await linkIngestedQuestions(db, plan, r)
      const secs1 = ((Date.now() - t1) / 1000).toFixed(1)
      console.log(
        `挂载完成：挂上 ${lk.linked} 题 / ${lk.links} 条边；` +
          `退回节级兜底 ${lk.fallback} 题；树 ${lk.nodes} 节点；模型 ${lk.llm_calls} 次；用时 ${secs1}s`,
      )
      if (lk.judge_failed > 0) {
        console.log(
          `⚠️ ${lk.judge_failed} 批模型调用失败——这些题只挂了节级兜底边；` +
            `稍后用 scripts/question-link.ts --scope <章节> --overwrite --apply 重挂，只重写 AI 边`,
        )
      }
    } else if (!args.link && r.questions.pending_link.length > 0) {
      console.log(`\n（--no-link：${r.questions.pending_link.length} 道题未挂载，稍后可跑 scripts/question-link.ts）`)
    }
  } finally {
    closeDatabase()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
