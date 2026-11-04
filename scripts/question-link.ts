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

import { closeDatabase, openDatabase } from '../packages/core/src/db/connection.js'
import { applyLinks, linkQuestions, resolveScopeId } from '../packages/core/src/ingest/link.js'

interface Args {
  dbPath: string
  apply: boolean
  /** true = 连已有挂载的题也重算（选择范围 + 写入行为都由它决定） */
  overwrite: boolean
  limit?: number
  scope?: string
  minConfidence?: number
  batchSize?: number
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
    ...(get('limit') ? { limit: Number(get('limit')) } : {}),
    ...(get('scope') ? { scope: get('scope') } : {}),
    ...(get('min-confidence') ? { minConfidence: Number(get('min-confidence')) } : {}),
    ...(get('batch') ? { batchSize: Number(get('batch')) } : {}),
  }
}

const USAGE = [
  '用法：question-link.ts [--limit N] [--scope 知识点标题或id] [--min-confidence 0.4]',
  '                      [--overwrite] [--apply] [--db 路径] [--batch N]',
  '',
  '  默认只处理「一条挂载都没有」的题，默认 dry-run。',
  '  --overwrite  连已挂载的题也重算（只重写 source=ai 的边，manual 边永不动）',
  '  --apply      真的写库',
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
    const where = args.overwrite
      ? 'q.deleted_at IS NULL'
      : `q.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM question_knowledge qk WHERE qk.question_id = q.question_id)`
    const rows = db
      .prepare(
        `SELECT q.question_id AS id, q.content AS content
           FROM question q
          WHERE ${where} AND length(trim(q.content)) > 0
          ORDER BY q.rowid DESC ${args.limit ? 'LIMIT ?' : ''}`,
      )
      .all(...(args.limit ? [args.limit] : [])) as Array<{ id: string; content: string }>
    if (rows.length === 0) {
      console.log('没有需要挂载的题（都挂过了？要重算加 --overwrite）')
      return
    }
    console.log(`待挂载 ${rows.length} 题（${args.overwrite ? '含已挂载，将重写 AI 边' : '仅未挂载'}）`)

    const scopeId = args.scope ? resolveScopeId(db, args.scope) : undefined
    const t0 = Date.now()
    const res = await linkQuestions(
      db,
      rows.map((r) => ({ question_id: r.id, content: r.content })),
      {
        ...(scopeId ? { scopeId } : {}),
        ...(args.minConfidence !== undefined ? { minConfidence: args.minConfidence } : {}),
        ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
        overwrite: args.overwrite,
      },
    )
    console.log(
      `${res.stats.nodes} 个候选节点 / 调用 ${res.stats.llm_calls} 次 / ` +
        `无效编号 ${res.stats.invalid} / 把握不足 ${res.stats.low_confidence} / ` +
        `丢祖先 ${res.stats.dropped_ancestor} / 失败批次 ${res.stats.judge_failed} / ` +
        `${((Date.now() - t0) / 1000).toFixed(0)}s`,
    )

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
    const w = applyLinks(db, res.decisions, (i) => rows[i]?.id, { overwrite: args.overwrite })
    console.log(`写入：${w.links} 条边 / ${w.questions} 题`)
  } finally {
    closeDatabase()
  }
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
