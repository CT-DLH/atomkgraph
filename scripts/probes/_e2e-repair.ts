// R52 端到端：在**主库副本**上跑一次「制造重复 → 合并 → 回滚」，比对全库签名。
// 覆盖的是单测覆盖不到的地方：真实数据量、真实挂载边、真实关系边、真 · 回滚是否彻底。
//
//   node_modules/.bin/tsx scripts/_e2e-repair.ts

import { rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, RepairService, contentHash } from '../../packages/core/src/index.js'
import { RelationRepository } from '../../packages/core/src/repositories/relation-repo.js'

const SRC = join(process.cwd(), 'apps/server/data/atomkgraph.db')
const TMP = join(process.cwd(), 'scripts/output/_e2e-repair.db')

if (existsSync(TMP)) rmSync(TMP)
const src = openDatabase(SRC)
src.exec(`VACUUM INTO '${TMP.replace(/\\/g, '/')}'`)
src.close()

const db = openDatabase(TMP)
const svc = new RepairService(db)
const rels = new RelationRepository(db)

type SigRow = Record<string, unknown>

/** 全库签名：节点身份/位置/内容/删除状态 + 两种边。回滚后必须原样回退到这里。 */
function rows(): { nodes: SigRow[]; qk: SigRow[]; rel: SigRow[] } {
  const nodes = db
    .prepare(
      `SELECT knowledge_id, title, parent_id, content_hash, deleted_at, content, sort_order, edit_count
       FROM knowledge ORDER BY knowledge_id`,
    )
    .all() as SigRow[]
  const qk = db
    .prepare('SELECT question_id, knowledge_id, source, confidence FROM question_knowledge ORDER BY question_id, knowledge_id')
    .all() as SigRow[]
  const rel = db
    .prepare('SELECT relation_id, source_id, target_id, relation_type, weight FROM relation ORDER BY relation_id')
    .all() as SigRow[]
  return { nodes, qk, rel }
}

function signature(): string {
  return contentHash(JSON.stringify(rows()))
}

// 找一个正文够长、有挂载边的叶子当「原节点」
const victim = db
  .prepare(
    `SELECT k.knowledge_id, k.title, k.parent_id, k.content
     FROM knowledge k
     WHERE k.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM knowledge c WHERE c.parent_id = k.knowledge_id AND c.deleted_at IS NULL)
       AND LENGTH(k.content) > 200
       AND EXISTS (SELECT 1 FROM question_knowledge q WHERE q.knowledge_id = k.knowledge_id)
     ORDER BY LENGTH(k.content) DESC LIMIT 1`,
  )
  .get() as { knowledge_id: string; title: string; parent_id: string | null; content: string } | undefined

if (!victim) {
  console.log('没找到合适的样本节点（需要：叶子 + 正文 >200 字 + 至少一条挂载边）')
  process.exit(0)
}
console.log(`样本：「${victim.title}」 ${victim.knowledge_id}（正文 ${victim.content.length} 字）`)


// ---- 制造一次「重复录入」：同父同名、正文是原节点的一半、抢走一半挂载边、再连一条关系边 ----
const dupId = `kn_e2edup${Date.now().toString(36)}`
// 故意取后半段 + 一句独占表述：既不是前半段的子串（能触发 union 拼接），也不是同一份内容
const duplicateText =
  victim.content.slice(Math.floor(victim.content.length / 2)) +
  '。\n\n这是第二份录入里才有的补充表述，用来检验 union 政策会不会把它并进来。'
db.prepare(
  `INSERT INTO knowledge (knowledge_id, title, content, parent_id, tag_ids, refs, deleted_at, create_time, update_time,
    edit_count, sort_order, knowledge_type, review_status, is_orphan, pos_pinned, content_hash, difficulty, weight)
   VALUES (?, ?, ?, ?, '[]', '[]', NULL, ?, ?, 0, 0, 'knowledge', 'default', 0, 0, '', 0.6, 1)`,
)
  .run(dupId, victim.title, duplicateText, victim.parent_id,
    new Date().toISOString(), new Date().toISOString())

const qids = (
  db.prepare('SELECT question_id FROM question_knowledge WHERE knowledge_id = ? LIMIT 2').all(victim.knowledge_id) as Array<{ question_id: string }>
).map((r) => r.question_id)
for (const q of qids) {
  db.prepare(
    'UPDATE question_knowledge SET knowledge_id = ? WHERE question_id = ? AND knowledge_id = ?',
  ).run(dupId, q, victim.knowledge_id)
}
// 再加一条重复题（两边都有），用来验证「重复挂载边会被正确丢弃而不是留下悬空边」
const extraQ = qids[0]
if (extraQ) {
  db.prepare(
    'INSERT OR IGNORE INTO question_knowledge (question_id, knowledge_id, source, confidence, create_time) VALUES (?, ?, ?, 1, ?)',
  ).run(extraQ, victim.knowledge_id, 'ai', new Date().toISOString())
}

const relBefore = db
  .prepare('SELECT knowledge_id FROM knowledge WHERE knowledge_id != ? AND knowledge_id != ? AND deleted_at IS NULL LIMIT 1')
  .get(dupId, victim.knowledge_id) as { knowledge_id: string } | undefined
if (relBefore) {
  rels.create({ source_id: dupId, target_id: relBefore.knowledge_id, relation_type: 'related' })
  rels.create({ source_id: dupId, target_id: relBefore.knowledge_id, relation_type: 'confusable' })
}

console.log(`已制造重复节点 ${dupId}（抢走 ${qids.length} 条挂载边、建了 2 条关系边）`)

// 基线取在「重复已存在、合并尚未执行」这一刻：
// 再往前拍会把「人为制造重复」也算进去，而那部分本来就不该由回滚负责。
const baseline = rows()
const before = signature()
console.log(`合并前签名 ${before.slice(0, 12)}…`)

// ---- 合并 ----
const dry = svc.run([{ kind: 'merge', keepId: victim.knowledge_id, absorbIds: [dupId], contentPolicy: 'union' }], { dryRun: true })
console.log('dry-run 明细', JSON.stringify(dry.items[0]?.detail))
const live = svc.run([{ kind: 'merge', keepId: victim.knowledge_id, absorbIds: [dupId], contentPolicy: 'union' }])
console.log('真跑明细  ', JSON.stringify(live.items[0]?.detail))
console.log(`dry-run 与真跑一致：${JSON.stringify(dry.items[0]?.detail) === JSON.stringify(live.items[0]?.detail)}`)

const dupGone = db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id = ?').get(dupId) as { deleted_at: string | null }
console.log(`源节点已软删：${dupGone.deleted_at !== null}`)
console.log(`源节点上剩余的挂载边：${(db.prepare('SELECT COUNT(*) c FROM question_knowledge WHERE knowledge_id = ?').get(dupId) as { c: number }).c}`)
console.log(`源节点上剩余的关系边：${rels.findByKnowledge(dupId).length}`)
console.log(`keeper 挂载边数：${(db.prepare('SELECT COUNT(*) c FROM question_knowledge WHERE knowledge_id = ?').get(victim.knowledge_id) as { c: number }).c}`)
console.log(`需要重建索引的节点：${live.reindex.join(',') || '（无）'}`)

// ---- 回滚 ----
const back = svc.rollback(live.batch.batch_id)
const after = signature()
console.log(`\n回滚：恢复 ${back.restored.length} 个节点 · 回改 ${back.reverted} 处 · 边搬回 ${back.linksBack} 条`)
console.log(`回滚跳过：${JSON.stringify(back.skipped)}`)
console.log(`回滚后签名 ${after.slice(0, 12)}…`)

if (before !== after) {
  const now = rows()
  const diffRows = (label: string, a: SigRow[], b: SigRow[], key: string) => {
    const mapA = new Map(a.map((r) => [String(r[key]), r]))
    const mapB = new Map(b.map((r) => [String(r[key]), r]))
    for (const [k, va] of mapA) {
      const vb = mapB.get(k)
      if (!vb) {
        console.log(`  ${label} 少了：${k}`)
        continue
      }
      for (const f of Object.keys(va)) {
        if (JSON.stringify(va[f]) !== JSON.stringify(vb[f])) {
          console.log(`  ${label} ${k}.${f}：${JSON.stringify(va[f])} → ${JSON.stringify(vb[f])}`)
        }
      }
    }
    for (const k of mapB.keys()) if (!mapA.has(k)) console.log(`  ${label} 多了：${k}`)
  }
  diffRows('knowledge', baseline.nodes, now.nodes, 'knowledge_id')
  diffRows('question_knowledge', baseline.qk, now.qk, 'question_id')
  diffRows('relation', baseline.rel, now.rel, 'relation_id')
}

console.log(`\n**回滚是否完全还原：${before === after}**`)

db.close()
process.exit(before === after ? 0 : 1)
