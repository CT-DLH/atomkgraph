// 落库预览：把计划 apply 到**临时库副本**上，打印最终树形并做结构体检。
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/preview-merge.ts <plan.json> [--db 主库路径]
//
// 为什么要它：dry-run 的 counts 和「真重复/错位」都只看计划本身，
// 看不出「子树挂进去之后长什么样」。第 3 章 v4 第一次落库就是 counts 好看、
// 树形烂掉。这里在主库的副本上真跑一遍 apply，肉眼确认后再动真库。

import { readFileSync, unlinkSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { openDatabase, closeDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { applyUnifiedPlan, type UnifiedPlan } from '../../packages/core/src/ingest/unified.js'
import { mergeKey, type MergePlan } from '../../packages/core/src/ingest/knowledge-merge.js'

const args = process.argv.slice(2)
const planPath = args.find((a) => !a.startsWith('--'))
if (!planPath) {
  console.error('用法：preview-merge.ts <plan.json> [--db <主库路径>]')
  process.exit(2)
}
const dbIdx = args.indexOf('--db')
const mainDb = dbIdx >= 0 ? args[dbIdx + 1]! : (process.env.AKG_DB ?? 'apps/server/data/atomkgraph.db')
const tmpDb = `${mainDb}.preview-${process.pid}.db`

const raw = JSON.parse(readFileSync(planPath, 'utf8')) as UnifiedPlan & { parent_id: string }
// applyUnifiedPlan 要的是**整份 UnifiedPlan**（它自己再取 .knowledge），别只传子对象
const plan = raw.knowledge as MergePlan
const rootId = raw.parent_id

// 一致快照：WAL 里未落盘的内容也能带过去
{
  const src = openDatabase(mainDb)
  src.exec(`VACUUM INTO '${tmpDb.replace(/\\/g, '/')}'`)
  closeDatabase()
}

const db: DB = openDatabase(tmpDb)
const before = countSubtree(db, rootId)
const r = applyUnifiedPlan(db, raw, {
  sourceHash: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
})
const after = countSubtree(db, rootId)

console.log(`\n预览库：${tmpDb}`)
console.log(`落库：知识点 created=${r.knowledge.created} updated=${r.knowledge.updated}`)
if (r.knowledge.failed.length > 0) {
  console.log(`⚠ 未写进去 ${r.knowledge.failed.length} 条：`)
  for (const f of r.knowledge.failed.slice(0, 10)) console.log(`   · ${f.path} → ${f.error.slice(0, 90)}`)
  if (r.knowledge.failed.length > 10) console.log(`   …还有 ${r.knowledge.failed.length - 10} 条`)
}
if (r.knowledge.mismatch.length > 0) {
  console.log(`⚠ 预检与实际不符 ${r.knowledge.mismatch.length} 条：`)
  for (const m of r.knowledge.mismatch.slice(0, 6)) console.log(`   · ${m.slice(0, 120)}`)
}
console.log(`本章子树：${before} → ${after} 个节点\n`)

const rows = db
  .prepare(`select knowledge_id, title, parent_id, length(coalesce(content,'')) len, create_time from knowledge where deleted_at is null`)
  .all() as Array<{ knowledge_id: string; title: string; parent_id: string | null; len: number; create_time: string }>
const kids = new Map<string, typeof rows>()
for (const k of rows) if (k.parent_id) kids.set(k.parent_id, [...(kids.get(k.parent_id) ?? []), k])
const stamp = new Date().toISOString().slice(0, 10)

const show = (id: string, depth: number): void => {
  for (const c of kids.get(id) ?? []) {
    const isNew = c.create_time.startsWith(stamp)
    console.log(`${'  '.repeat(depth)}${isNew ? '+ ' : '· '}${c.title} [${c.len}]`)
    if (depth < 6) show(c.knowledge_id, depth + 1)
  }
}
console.log('树形（· 原有 / + 本次）：')
show(rootId, 1)

// —— 体检 ——
let sameParentDup = 0
const seen = new Map<string, number>()
const walk = (id: string): void => {
  const ks = kids.get(id) ?? []
  const local = new Map<string, number>()
  for (const c of ks) local.set(mergeKey(c.title), (local.get(mergeKey(c.title)) ?? 0) + 1)
  for (const [k, n] of local) {
    if (n > 1) {
      sameParentDup++
      console.log(`  ✗ 同父同名 ×${n}：${kids.get(id)![0]!.title} / ${k}`)
    }
  }
  for (const c of ks) {
    seen.set(mergeKey(c.title), (seen.get(mergeKey(c.title)) ?? 0) + 1)
    walk(c.knowledge_id)
  }
}
walk(rootId)
let crossDup = 0
for (const [k, n] of seen) if (n > 1) {
  crossDup++
  console.log(`  ⚠ 跨父同名 ×${n}：${k}`)
}

console.log(`\n同父同名 ${sameParentDup} 组；跨父同名 ${crossDup} 组`)
closeDatabase()
if (existsSync(tmpDb)) unlinkSync(tmpDb)
for (const ext of ['-wal', '-shm']) if (existsSync(tmpDb + ext)) unlinkSync(tmpDb + ext)

function countSubtree(database: DB, root: string): number {
  const all = database.prepare(`select knowledge_id, parent_id from knowledge where deleted_at is null`).all() as Array<{
    knowledge_id: string
    parent_id: string | null
  }>
  const m = new Map<string, string[]>()
  for (const r of all) if (r.parent_id) m.set(r.parent_id, [...(m.get(r.parent_id) ?? []), r.knowledge_id])
  const walk = (id: string): number => {
    let n = 0
    for (const c of m.get(id) ?? []) n += 1 + walk(c)
    return n
  }
  return walk(root)
}
