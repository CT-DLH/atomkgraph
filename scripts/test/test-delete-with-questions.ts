/**
 * 回归验证（沿用历史文件名）：删除知识点时对挂载题目的处置。
 *
 * 语义已更新：挂题不再是删除阻碍——删除时自动处置题目关联：
 * - 只挂本节点 → 改挂父节点（顶层/父已删则变未关联）
 * - 还挂别的节点 → 只删掉指向本节点的那条边
 *
 * 本脚本用真实库的**只读查询**挑样本，写入在事务内回滚，绝不污染数据。
 * 新的完整覆盖见 scripts/verify-delete-relink.ts（内存库，36 项断言）。
 */
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'

const dbPath = process.argv[2] ?? 'apps/server/data/atomkgraph.db'
const db = openDatabase(dbPath)
const svc = new KnowledgeService(db)

let pass = 0
let fail = 0
function check(name: string, cond: boolean, extra = '') {
  if (cond) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name} ${extra}`) }
}

// 找一个「挂了存活题目」的节点
const withQ = db.prepare(`
  SELECT qk.knowledge_id AS kid, COUNT(*) AS c
  FROM question_knowledge qk JOIN question q ON q.question_id = qk.question_id
  WHERE q.deleted_at IS NULL
    AND qk.knowledge_id IN (SELECT knowledge_id FROM knowledge WHERE deleted_at IS NULL)
  GROUP BY qk.knowledge_id ORDER BY c DESC LIMIT 1
`).get() as { kid: string; c: number } | undefined

console.log('=== 夹具 ===')
console.log(`  挂题节点: ${withQ?.kid} (${withQ?.c} 道题)`)

if (withQ) {
  console.log('\n=== 1. 挂题节点：dry_run 预检不写库，方案完整 ===')
  const d = svc.remove(withQ.kid, { dryRun: true })
  check('dry_run ok=true', d.ok === true)
  check('回填 blocked_by_questions', d.blocked_by_questions === withQ.c, `got=${d.blocked_by_questions} want=${withQ.c}`)
  check('回填 question_reassign', !!d.question_reassign && d.question_reassign.total === withQ.c)
  const afterPre = db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id=?').get(withQ.kid) as { deleted_at: string | null }
  check('预检后节点仍存活', afterPre.deleted_at === null)

  console.log('\n=== 2. 挂题节点：真实删除成功（事务内回滚）===')
  db.exec('BEGIN')
  try {
    const r = svc.remove(withQ.kid)
    check('ok=true（挂题不再阻止删除）', r.ok === true)
    check('返回 question_reassign', !!r.question_reassign)
    const row = db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id=?').get(withQ.kid) as { deleted_at: string | null }
    check('节点已被软删', row.deleted_at !== null)
  } finally {
    db.exec('ROLLBACK')
  }
  const after = db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id=?').get(withQ.kid) as { deleted_at: string | null }
  check('回滚后节点恢复存活', after.deleted_at === null)
}

console.log('\n=== 3. 不存在的节点 ===')
const ghost = svc.remove('kn_does_not_exist_xyz')
check('ok=false', ghost.ok === false)
check('无 question_reassign', ghost.question_reassign === undefined)

db.close()
closeDatabase()
console.log(`\n结果: pass=${pass} fail=${fail}`)
process.exit(fail === 0 ? 0 : 1)
