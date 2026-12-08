// 知识点链路 dry-run / 落库 CLI（material 分支端到端）
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/knowledge-ingest.ts \
//     --token <parse 缓存 hash> --parent kn_xxx --chapter 第1章 --limit 4 [--apply]
//
// 步骤：解析缓存 → 章节树 → 逐节抽知识点（LLM）→ 与库里同父兄弟比对 → 打印计划。
// 默认 **dry-run**（一个字节不写）；`--apply` 才按计划新建/更新。
//
// 三件事刻意不做：
//   · 不删节点（missing 只报告）；
//   · 冲突不覆盖（两边各有独有内容 → 交人工）；
//   · 不静默跳过失败节（每节失败都列出来）。

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { loadParsed } from '../../packages/core/src/ingest/parse.js'
import { buildOutline, flattenOutline, selectChapters, type FlatSection } from '../../packages/core/src/ingest/outline.js'
import { extractOutlineKnowledge } from '../../packages/core/src/ingest/extract-knowledge.js'
import { KnowledgeMerger, buildKnowledgeTree } from '../../packages/core/src/ingest/knowledge-merge.js'
import { join } from 'node:path'

interface Args {
  token: string
  parent: string
  chapter?: string
  limit?: number
  maxLevel: number
  dbPath: string
  apply: boolean
  partial: boolean
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const token = get('token')
  const parent = get('parent')
  if (!token || !parent) {
    console.error('用法：--token <hash> --parent <knowledge_id> [--chapter 第1章] [--limit N] [--max-level 2] [--db 路径] [--apply]')
    process.exit(2)
  }
  return {
    token,
    parent,
    ...(get('chapter') ? { chapter: get('chapter')! } : {}),
    ...(get('limit') ? { limit: Number(get('limit')) } : {}),
    maxLevel: get('max-level') ? Number(get('max-level')) : 2,
    dbPath: get('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db'),
    apply: argv.includes('--apply'),
    partial: argv.includes('--partial'),
  }
}

/**
 * `--chapter` 的判据在 outline.ts（`chapterMatches`）——那里有回归断言，
 * 别再在脚本里就地写一份（写错就是「静默抽错章」）。
 */
/** 没有任何子节的正文段才是抽取目标（容器段只放导读，抽它等于让模型复述目录）。 */
function pickTargets(flat: FlatSection[]): FlatSection[] {
  return flat.filter((s) => s.kind === 'content' && s.body.trim() && s.children.length === 0)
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
  const doc = await loadParsed(args.token)
  if (!doc) {
    console.error(`解析缓存不存在：${args.token}（先跑 /api/ingest/parse 或 scripts/ocr-book.ts）`)
    process.exit(2)
  }

  const tree = buildOutline(doc, { maxLevel: args.maxLevel })
  const chapters = args.chapter ? selectChapters(tree, args.chapter) : tree
  if (args.chapter && chapters.length === 0) {
    console.error(`--chapter「${args.chapter}」没匹配到任何章。可选：${tree.map((ch) => ch.label + ' ' + ch.title).join(' | ')}`)
    process.exit(2)
  }
  const flat = flattenOutline(chapters)
  const all = pickTargets(flat)
  const targets = args.limit ? all.slice(0, args.limit) : all
  if (targets.length === 0) {
    console.error('没有可抽的正文叶子段（本次范围内全是容器/习题/答案）')
    process.exit(2)
  }
  console.log(`章节树：${flat.length} 段；正文叶子 ${all.length} 个；本次抽 ${targets.length} 个`)
  for (const t of targets) console.log(`  · ${t.label} ${t.title}（${t.body.length} 字，p${t.page_from}-${t.page_to}）`)

  const t0 = Date.now()
  const res = await extractOutlineKnowledge(targets, {
    onProgress: (done, total, sec) => console.log(`  [${done}/${total}] ${sec.label} ${sec.title}`),
  })
  console.log(`\n抽取完成：${res.sections.length}/${targets.length} 节，${res.total_nodes} 个知识点，${((Date.now() - t0) / 1000).toFixed(1)}s`)
  for (const f of res.failures) console.log(`  ✗ ${f.path} ${f.code}: ${f.message.slice(0, 120)}`)
  for (const s of res.sections) {
    for (const w of s.warnings) console.log(`  ⚠ ${s.section.label} ${w}`)
    if (s.guide) console.log(`  导 ${s.section.label} ${s.guide.length}字：${s.guide.slice(0, 60)}…`)
  }

  // 章节容器 + 原子点 拼成树：只把抽到的那几节挂上去，其余章节本次不参与比对
  const extracted = new Map(
    res.sections.map((s) => [s.section.path, { nodes: s.nodes, ...(s.guide ? { guide: s.guide } : {}) }]),
  )
  const nodes = buildKnowledgeTree(chapters, extracted)
  const db = openDatabase(args.dbPath)
  try {
    const merger = new KnowledgeMerger(db)
    // 分批试跑（--partial 或给了 --limit）默认不报 missing：库里必然有大量本次没抽到的节点
    const partial = args.partial || args.limit !== undefined
    const plan = merger.plan(args.parent, nodes, { reportMissing: !partial })
    console.log(`\n比对计划（挂到 ${args.parent}）：${fmtCounts(plan.counts)}${plan.missing_total > plan.counts.missing ? `（missing 实际 ${plan.missing_total}，仅列前 ${plan.counts.missing}）` : ''}`)

    const order = ['create', 'update', 'conflict', 'unchanged', 'missing'] as const
    for (const action of order) {
      const list = plan.items.filter((i) => i.action === action)
      if (!list.length) continue
      console.log(`\n-- ${action} (${list.length}) --`)
      for (const it of list.slice(0, 12)) {
        console.log(`  ${it.path}  [新 ${it.new_chars} / 旧 ${it.old_chars}]  ${it.reason}`)
      }
      if (list.length > 12) console.log(`  …还有 ${list.length - 12} 条`)
    }

    if (args.apply) {
      const r = merger.apply(plan, { dryRun: false })
      console.log(`\n已落库：created=${r.created} updated=${r.updated} md_errors=${r.md_errors}`)
      if (r.mismatch.length) {
        console.log('⚠️ 与实际不符（预检骗人，需排查）：')
        for (const m of r.mismatch) console.log('  ', m)
      }
      console.log(`  ids: ${r.ids.slice(0, 8).join(', ')}${r.ids.length > 8 ? ` …(${r.ids.length})` : ''}`)
    } else {
      console.log('\n（dry-run，未写库；确认后加 --apply）')
    }
  } finally {
    closeDatabase()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
