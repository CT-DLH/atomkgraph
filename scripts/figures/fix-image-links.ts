// 存量清理：模型把图床示例写反而产生的裂图链接 `![/api/assets/](说明文字)`。
//
//   默认 dry-run：**只打印不清库**；加 --apply 才写。
//   写库前自动备份主库；清理走 RepairService 的 rewrite 动作，一笔批次可整批回滚。
//
// 用法：
//   npx tsx scripts/fix-image-links.ts
//   npx tsx scripts/fix-image-links.ts --apply
//   npx tsx scripts/kg-optimize.ts rollback --batch <打印出的批次号>

import { copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { normalizeImageLinks } from '../../packages/core/src/ingest/knowledge-figures.js'
import { RepairService, type RewriteProposal } from '../../packages/core/src/services/repair-service.js'

const argv = process.argv.slice(2)
const apply = argv.includes('--apply')
const dbPath = join(process.cwd(), 'apps/server/data/atomkgraph.db')
const db = openDatabase(dbPath)

interface Hit {
  id: string
  title: string
  before: string
  after: string
  links: string[]
}

// 两种坏形态都扫：写反的 `![/api/assets/](说明)` 和缺括号的 `![/api/assets/fig-x.png]`
const BAD_LINK = /!\[\/api\/assets\/[^\]]*\](\([^)]*\))?/g
const rows = db
  .prepare(
    `SELECT knowledge_id, title, content, content_hash
     FROM knowledge WHERE deleted_at IS NULL AND content LIKE '%![/api/assets/%'`,
  )
  .all() as Array<{ knowledge_id: string; title: string; content: string; content_hash: string }>

const hits: Hit[] = []
for (const r of rows) {
  const links = r.content.match(BAD_LINK) ?? []
  if (links.length === 0) continue
  const after = normalizeImageLinks(r.content)
  if (after === r.content) continue
  hits.push({ id: r.knowledge_id, title: r.title, before: r.content, after, links })
}

console.log(`找到 ${hits.length} 个节点含写反的假图片链接${apply ? '' : '（dry-run，不写库）'}：`)
for (const h of hits) {
  console.log(`\n  ${h.id}  ${h.title || '<无标题>'}`)
  console.log(`    假链接：${h.links.join('  ')}`)
  console.log(`    正文：${h.before.trim().length} → ${h.after.trim().length} 字`)
}

if (hits.length === 0) {
  closeDatabase()
  process.exit(0)
}

if (!apply) {
  console.log('\n确认无误后加 --apply 写库（会自动备份，并生成可回滚批次）。')
  closeDatabase()
  process.exit(0)
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backup = join(process.cwd(), 'apps/server/data', `backup-before-image-links-${stamp}.db`)
copyFileSync(dbPath, backup)
console.log(`\n已备份：${backup}`)

const proposals: RewriteProposal[] = hits.map((h) => ({
  kind: 'rewrite',
  id: h.id,
  content: h.after,
  // 乐观锁：扫描到写库之间如果有人改过正文，这条会被拒，不会覆盖别人的改动
  expectContentHash: (db
    .prepare('SELECT content_hash FROM knowledge WHERE knowledge_id = ?')
    .get(h.id) as { content_hash: string }).content_hash,
}))

const svc = new RepairService(db)
const res = svc.run(proposals, { note: '清理写反的假图片链接' })
for (const item of res.items) {
  const tag = item.ok ? '✓' : '✗'
  console.log(`  ${tag} ${item.proposal.kind === 'rewrite' ? item.proposal.id : ''}${item.error ? `：${item.error}` : ''}`)
}
console.log(
  `\n批次 ${res.batch.batch_id}　改写 ${res.stats.rewrite ?? 0} / 失败 ${res.stats.failed ?? 0}`,
)
console.log(`回滚：npx tsx scripts/kg-optimize.ts rollback --batch ${res.batch.batch_id}`)
if (res.reindex.length > 0) {
  console.log(`正文已变，需重建索引：npx tsx scripts/reindex-stale.ts（${res.reindex.length} 个节点）`)
}
if (existsSync(backup)) console.log(`备份仍在：${backup}`)
closeDatabase()
