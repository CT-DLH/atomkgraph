// 一次性侦查：「计算机体系结构」范围内的题现状（只读，跑在真库副本上）。
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/_probe-scope-paper.ts
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { QuestionQueryService } from '../../packages/core/src/services/question-query-service.js'

const src = join(process.cwd(), 'apps/server/data/atomkgraph.db')
const dst = join(tmpdir(), `akg-scopepaper-${Date.now()}.db`)
copyFileSync(src, dst)
for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext)
const db = openDatabase(dst)

// 1) 找节点：标题含「计算机体系结构」
const nodes = db
  .prepare(
    `SELECT knowledge_id AS id, title, parent_id, is_orphan FROM knowledge
      WHERE deleted_at IS NULL AND title LIKE '%计算机体系结构%' ORDER BY title`,
  )
  .all() as Array<{ id: string; title: string; parent_id: string | null; is_orphan: number }>
console.log('匹配节点：')
for (const n of nodes) console.log(`  ${n.title}  id=${n.id} parent=${n.parent_id ?? '(根)'} orphan=${n.is_orphan}`)

const svc = new QuestionQueryService(db)
for (const n of nodes) {
  const r = svc.query({ scope: { kind: 'knowledge', id: n.id }, limit: 200 })
  if (r.scope.total === 0) {
    console.log(`  「${n.title}」子树内 0 题`)
    continue
  }
  // 2) 这些题当前的卷归属分布
  const byPaper = new Map<string, number>()
  for (const it of r.items) {
    const key = it.paper_id || '(散题池)'
    byPaper.set(key, (byPaper.get(key) ?? 0) + 1)
  }
  const titles = new Map(
    (db.prepare('SELECT paper_id AS id, title FROM paper').all() as Array<{ id: string; title: string }>).map(
      (p) => [p.id, p.title],
    ),
  )
  console.log(`  「${n.title}」子树 ${r.scope.total} 题，当前归属：`)
  for (const [pid, c] of [...byPaper].sort((a, b) => b[1] - a[1])) {
    console.log(`      ${c} 题 → ${pid === '(散题池)' ? '散题池' : `${titles.get(pid) ?? '(卷已删)'} [${pid}]`}`)
  }
  // 3) 层级/题型分布（写进卷里后卷面会长什么样）
  const tiers = new Map<string, number>()
  const types = new Map<string, number>()
  for (const it of r.items) {
    tiers.set(it.tier, (tiers.get(it.tier) ?? 0) + 1)
    types.set(it.type, (types.get(it.type) ?? 0) + 1)
  }
  console.log(
    `      层级 ${[...tiers].map(([k, v]) => `${k}=${v}`).join(' ')} | 题型 ${[...types].map(([k, v]) => `${k}=${v}`).join(' ')}`,
  )
  console.log(`      已带 paper_no 的：${r.items.filter((it) => it.paper_no).length} 题`)
}

// 4) 现存的卷（会不会和新建的卷撞名/撞身份）
console.log('\n库里现有的卷：')
for (const p of db.prepare('SELECT paper_id id, title, kind, year, confirmed FROM paper ORDER BY create_time DESC LIMIT 20').all() as Array<{
  id: string
  title: string
  kind: string
  year: number | null
  confirmed: number
}>) {
  const n = (db.prepare('SELECT COUNT(*) AS c FROM question WHERE paper_id = ? AND deleted_at IS NULL').get(p.id) as { c: number }).c
  console.log(`  ${p.title}  [${p.kind}${p.year ?? ''}${p.confirmed ? '' : '·未确认'}] 题数=${n}`)
}

db.close()
rmSync(dst, { force: true })
for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
