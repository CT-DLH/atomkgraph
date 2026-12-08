// 知识点可视化流水线 CLI（R60）：判定 → 生成 → 审核 → 落库。
//
// 用法：
//   npx tsx scripts/viz-ingest.ts --ids kn_a,kn_b            # 默认 dry-run：只判+生成，不写库
//   npx tsx scripts/viz-ingest.ts --filter 存储器 --limit 20  # 按标题筛
//   npx tsx scripts/viz-ingest.ts --ids kn_a --apply          # 真落库（走 visualization_upsert）
//   npx tsx scripts/viz-ingest.ts --filter 流水线 --judge-only  # 只判不做：先看模型挑出哪些
//
// 为什么默认 dry-run：判定这一步是**筛掉**，不是「全都做」。先看报告再决定要不要花生成的钱，
// 与 know-ingest 的默认行为一致（那条也是 dry-run 优先）。
//
// 为什么落库走 `visualization_upsert` 而不是 `visualizations`（整组替换）：
// 整组替换会把别人做的、或上一轮做的可视化一起抹平。单条 upsert 只增不改他人。

import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { VisualizeService, statusLabel, type VisualizeResult } from '../../packages/core/src/services/visualize-service.js'

interface Args {
  dbPath: string
  ids: string[]
  filter?: string
  limit: number
  apply: boolean
  judgeOnly: boolean
  force: boolean
  retries?: number
  /** 报告落盘（JSON），便于把「哪些被跳过、为什么」留档 */
  out?: string
  /** 报告里是否打印生成出来的 HTML 前几行 */
  showHtml: number
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const ids = (get('ids') ?? '')
    .split(/[,;，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return {
    dbPath: get('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db'),
    ids,
    filter: get('filter'),
    limit: Number(get('limit') ?? 20),
    apply: argv.includes('--apply'),
    judgeOnly: argv.includes('--judge-only'),
    force: argv.includes('--force'),
    ...(get('retries') ? { retries: Number(get('retries')) } : {}),
    ...(get('out') ? { out: get('out') } : {}),
    showHtml: Number(get('show-html') ?? 0),
  }
}

/** 一行里塞不下就截断——报告的价值在「一眼扫过哪些被跳过」，不在完整正文。 */
function clip(s: string, n: number): string {
  const one = (s ?? '').replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n)}…` : one
}

function pickTargets(args: Args): Array<{ id: string; title: string }> {
  const db = openDatabase(args.dbPath)
  try {
    const repo = new KnowledgeRepository(db)
    if (args.ids.length > 0) {
      return args.ids.map((id) => ({ id, title: repo.findById(id)?.title ?? '(不存在)' }))
    }
    const all = repo.findAll().filter((k) => !k.deleted_at)
    const hit = args.filter ? all.filter((k) => k.title.includes(args.filter!)) : all
    return hit.slice(0, args.limit).map((k) => ({ id: k.knowledge_id, title: k.title }))
  } finally {
    closeDatabase()
  }
}

async function main(): Promise<void> {
  process.loadEnvFile(join(process.cwd(), '.env'))
  const args = parseArgs(process.argv.slice(2))
  if (args.ids.length === 0 && !args.filter) {
    console.error('必须给 --ids kn_a,kn_b 或 --filter <标题片段>（--limit 可限制条数）')
    process.exit(2)
  }

  const targets = pickTargets(args)
  if (targets.length === 0) {
    console.log('没有匹配的知识点')
    return
  }

  const dryRun = !args.apply
  console.log(
    `可视化流水线：${targets.length} 个知识点，` +
      `${args.judgeOnly ? '只判定' : dryRun ? '判定+生成（dry-run，不写库）' : '判定+生成+落库'}`,
  )

  const db = openDatabase(args.dbPath)
  const results: VisualizeResult[] = []
  try {
    const svc = new VisualizeService(db, {
      force: args.force,
      ...(args.retries !== undefined ? { retries: args.retries } : {}),
      onProgress: (m) => console.log(`  · ${m}`),
    })
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i]!
      process.stdout.write(`[${i + 1}/${targets.length}] ${t.title} … `)
      const r = args.judgeOnly ? await svc.judge(t.id) : await svc.run(t.id, dryRun)
      results.push(r)
      console.log(`${statusLabel(r.status)}`)
    }
  } finally {
    closeDatabase()
  }

  // ── 报告 ────────────────────────────────────────────────────────────────
  console.log('\n=== 明细 ===')
  for (const r of results) {
    const kind = r.verdict ? r.verdict.kind : '-'
    const mark = r.status === 'created' ? '🎨' : r.status === 'skipped' ? '⏭' : r.status === 'failed' ? '❌' : '·'
    console.log(`${mark} ${r.title}`)
    console.log(`    ${r.knowledge_id}  ${statusLabel(r.status)}  kind=${kind}  ${r.bytes ? `${(r.bytes / 1024).toFixed(1)}KB  ` : ''}`)
    console.log(`    → ${clip(r.detail, 200)}`)
    if (r.verdict?.plan) console.log(`    做法：${clip(r.verdict.plan, 200)}`)
    if (args.showHtml > 0 && r.html) {
      console.log(`    HTML 前 ${args.showHtml} 行：`)
      for (const line of r.html.split('\n').slice(0, args.showHtml)) console.log(`      ${line}`)
    }
  }

  const count = (s: VisualizeResult['status']): number => results.filter((r) => r.status === s).length
  console.log('\n=== 汇总 ===')
  console.log(
    `判定值得 ${results.filter((r) => r.verdict?.worth).length} / 不值得 ${results.filter((r) => r.verdict && !r.verdict.worth).length}` +
      `；已生成 ${count('created')}，跳过 ${count('skipped')}，已有 ${count('existing')}，失败 ${count('failed')}`,
  )
  if (dryRun && count('created') > 0) console.log('（dry-run：以上已生成的都没落库，加 --apply 才写）')

  if (args.out) {
    writeFileSync(args.out, JSON.stringify({ targets, results }, null, 2), 'utf8')
    console.log(`报告已写入 ${args.out}`)
  }
  // 有失败就以非 0 退出：CI / 批量跑时不能把「模型连拒两次」当天成功混过去。
  if (count('failed') > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})