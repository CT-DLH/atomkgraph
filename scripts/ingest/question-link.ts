// 存量题目补挂知识点（R40）
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/question-link.ts \
//     [--limit N] [--scope 知识点标题或id] [--min-confidence 0.4] [--overwrite] [--apply]
//
// 默认只处理**一条挂载都没有**的题（引入这个能力之前的存量），默认 dry-run。
// `--overwrite` = 连已挂的题也重算（只重写 AI 边，手工边不动）。
// 文档里不设 `--all`：一个开关同时管「选谁」和「怎么写」很容易出现
// 「加了 --all 却没加 --overwrite，结果一条都没更新」这种哑巴行为。

import { join } from 'node:path'

import { closeDatabase, openDatabase } from '../../packages/core/src/db/connection.js'
import { applyLinks, linkQuestions, resolveScopeId } from '../../packages/core/src/ingest/link.js'

interface Args {
  dbPath: string
  apply: boolean
  /** true = 连已有挂载的题也重算（选择范围 + 写入行为都由它决定） */
  overwrite: boolean
  /**
   * 只挑「唯一归属是节级兜底边」的题：`unified` 模型批次失败后会给题挂一条
   * `source='import'` 的章节级边保底。这类题看起来「已挂载」，其实落点在章根，
   * 检索和质量都差。此开关同时把写入判据切成 overwrite（只清 ai 边，
   * 而按定义这些题没有 ai 边），所以不会动到别人的边。
   */
  onlyFallback: boolean
  /** 只看某个导入批次（配合 --only-fallback 做补挂收尾） */
  importBatch?: string
  limit?: number
  scope?: string
  minConfidence?: number
  batchSize?: number
  /** 单次模型调用超时（秒）。默认 300s 太宽容：实测成功的调用只要几秒，
      挂住的那些白等 300s×重试，一轮补挂能耗掉 20 分钟 */
  timeoutSec?: number
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  return {
    dbPath: get('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db'),
    apply: argv.includes('--apply'),
    overwrite: argv.includes('--overwrite'),
    onlyFallback: argv.includes('--only-fallback'),
    ...(get('import-batch') ? { importBatch: get('import-batch') } : {}),
    ...(get('limit') ? { limit: Number(get('limit')) } : {}),
    ...(get('scope') ? { scope: get('scope') } : {}),
    ...(get('min-confidence') ? { minConfidence: Number(get('min-confidence')) } : {}),
    ...(get('batch') ? { batchSize: Number(get('batch')) } : {}),
    ...(get('timeout') ? { timeoutSec: Number(get('timeout')) } : {}),
  }
}

const USAGE = [
  '用法：question-link.ts [--limit N] [--scope 知识点标题或id] [--min-confidence 0.4]',
  '                      [--overwrite] [--only-fallback] [--import-batch ID]',
  '                      [--apply] [--db 路径] [--batch N] [--timeout 秒]',
  '',
  '  默认只处理「一条挂载都没有」的题，默认 dry-run。',
  '  --overwrite      连已挂载的题也重算（只重写 source=ai 的边，manual 边永不动）',
  '  --only-fallback  只补挂「只有节级兜底边（source=import）」的题，',
  '                   补挂成功的那道题会顺带清掉兜底边（没挂上的保留，避免失联）',
  '  --import-batch   只看某个导入批次的题（与 --only-fallback 连用做收尾）',
  '  --timeout        单次模型调用超时秒数（默认 300；挂住的调用白等很久，建议 150）',
  '  --apply          真的写库',
].join('\n')

async function main(): Promise<void> {
  // --help 必须在开库之前拦：这个脚本每跑一次要几十秒模型调用，
  // 「想看看用法」不该有任何副作用
  if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
    console.log(USAGE)
    return
  }
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const args = parseArgs(process.argv.slice(2))
  const db = openDatabase(args.dbPath)
  try {
    // 只挑有题干的活题；顺序按 rowid 倒序（新题优先，先补最近导入的）
    // 「有挂载」一律按活边算（关联到已删节点不算挂上），与 linkQuestions 内部判据一致。
    const liveEdge = `SELECT 1 FROM question_knowledge qk JOIN knowledge k
      ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL WHERE qk.question_id = q.question_id`
    const where = args.onlyFallback
      ? `q.deleted_at IS NULL
         AND EXISTS (${liveEdge} AND qk.source = 'import')
         AND NOT EXISTS (${liveEdge} AND qk.source <> 'import')`
      : args.overwrite
        ? 'q.deleted_at IS NULL'
        : `q.deleted_at IS NULL AND NOT EXISTS (${liveEdge})`
    const params: string[] = []
    let batchFilter = ''
    if (args.importBatch) {
      batchFilter = ' AND q.import_batch = ?'
      params.push(args.importBatch)
    }
    const rows = db
      .prepare(
        `SELECT q.question_id AS id, q.content AS content
           FROM question q
          WHERE ${where}${batchFilter} AND length(trim(q.content)) > 0
          ORDER BY q.rowid DESC ${args.limit ? 'LIMIT ?' : ''}`,
      )
      .all(...params, ...(args.limit ? [args.limit] : [])) as Array<{ id: string; content: string }>
    if (rows.length === 0) {
      console.log('没有需要挂载的题（都挂过了？要重算加 --overwrite / 补兜底加 --only-fallback）')
      return
    }
    const mode = args.onlyFallback
      ? `只补挂节级兜底题，成功后清 import 边`
      : args.overwrite
        ? '含已挂载，将重写 AI 边'
        : '仅未挂载'
    console.log(`待挂载 ${rows.length} 题（${mode}）`)

    // --only-fallback 按定义排除了带 ai/manual 边的题，所以这里打开 overwrite
    // 只会「清 ai 边」，对这些题是空操作；不打开则会被 linkQuestions 的
    // 「已有挂载（含兜底边）就跳过」判据整批跳过，一道都补不上。
    const effectiveOverwrite = args.overwrite || args.onlyFallback

    const scopeId = args.scope ? resolveScopeId(db, args.scope) : undefined
    const t0 = Date.now()
    const res = await linkQuestions(
      db,
      rows.map((r) => ({ question_id: r.id, content: r.content })),
      {
        ...(scopeId ? { scopeId } : {}),
        ...(args.minConfidence !== undefined ? { minConfidence: args.minConfidence } : {}),
        ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
        ...(args.timeoutSec !== undefined ? { timeoutMs: args.timeoutSec * 1000 } : {}),
        overwrite: effectiveOverwrite,
      },
    )
    console.log(
      `${res.stats.nodes} 个候选节点 / 调用 ${res.stats.llm_calls} 次 / ` +
        `无效编号 ${res.stats.invalid} / 把握不足 ${res.stats.low_confidence} / ` +
        `丢祖先 ${res.stats.dropped_ancestor} / 失败批次 ${res.stats.judge_failed} / ` +
        `模型跳读 ${res.stats.skipped_question} 题 / 0 基批次 ${res.stats.zero_based_batches} / ` +
        `${((Date.now() - t0) / 1000).toFixed(0)}s`,
    )
    if (res.stats.skipped_question > 0) {
      console.log(
        `⚠️ ${res.stats.skipped_question} 题模型没返回编号（跳读，不是「没有合适节点」）——` +
          `这些题重跑会再被 --only-fallback 挑出来，不是最终结论`,
      )
    }
    if (res.stats.zero_based_batches > 0) {
      console.log(`（注意：${res.stats.zero_based_batches} 个批次用了 0 基编号，已按 0 基解析，未错位）`)
    }

    for (const d of res.decisions) {
      const q = rows[d.index]!
      const body = d.picks.length
        ? d.picks.map((p) => `${p.path}（${p.confidence.toFixed(2)}）`).join('；')
        : d.note || '没有合适的知识点节点'
      console.log(`  · ${q.content.slice(0, 32).replace(/\n/g, ' ')}… → ${body}`)
    }
    console.log(`\n挂上 ${res.stats.linked}/${rows.length} 题 / ${res.stats.links} 条边`)

    if (!args.apply) {
      console.log('(dry-run) 未写库。确认无误后加 --apply')
      return
    }
    const w = applyLinks(db, res.decisions, (i) => rows[i]?.id, {
      overwrite: effectiveOverwrite,
      ...(args.onlyFallback ? { dropSourcesOnSuccess: ['import'] } : {}),
    })
    console.log(`写入：${w.links} 条边 / ${w.questions} 题`)
  } finally {
    closeDatabase()
  }
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
