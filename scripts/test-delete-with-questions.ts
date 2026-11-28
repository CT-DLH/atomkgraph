/**
 * 验证：节点挂载题目时禁止删除；题目移走后可删除。
 * 用真实 DB 只读挑选样本，写入用事务回滚（绝不污染数据）。
 */
import { openDatabase, closeDatabase } from '../packages/core/src/db/connection.js'
import { KnowledgeService } from '../packages/core/src/services/knowledge-service.js'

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

// 找一个「没挂题、但活着」的节点
const noQ = db.prepare(`
  SELECT k.knowledge_id AS kid FROM knowledge k
  WHERE k.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM question_knowledge qk JOIN question q ON q.question_id = qk.question_id
      WHERE qk.knowledge_id = k.knowledge_id AND q.deleted_at IS NULL
    )
    AND NOT EXISTS (SELECT 1 FROM knowledge c WHERE c.parent_id = k.knowledge_id AND c.deleted_at IS NULL)
  LIMIT 1
`).get() as { kid: string } | undefined

console.log('=== 夹具 ===')
console.log(`  挂题节点: ${withQ?.kid} (${withQ?.c} 道题)`)
console.log(`  空节点:   ${noQ?.kid}`)

if (withQ) {
  console.log('\n=== 1. 挂题节点：真实删除应被拒绝 ===')
  const r = svc.remove(withQ.kid)
  check('ok=false', r.ok === false)
  check('blocked_by_questions 正确', r.blocked_by_questions === withQ.c, `got=${r.blocked_by_questions} want=${withQ.c}`)
  check('error 有提示', typeof r.error === 'string' && r.error.includes('题目'))
  check('子节点未被上提（无副作用）', r.reparented_children.length === 0)
  const stillAlive = db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id=?').get(withQ.kid) as { deleted_at: string | null }
  check('节点仍在库中未被软删', stillAlive.deleted_at === null)

  console.log('\n=== 2. 挂题节点：dry_run 可预检且不拦截 ===')
  const d = svc.remove(withQ.kid, { dryRun: true })
  check('dry_run ok=true', d.ok === true)
  check('dry_run 回填 blocked_by_questions', d.blocked_by_questions === withQ.c)
  check('dry_run 带 error 说明', typeof d.error === 'string')
}

if (noQ) {
  console.log('\n=== 3. 空节点：删除应成功（事务内回滚，不污染库）===')
  db.exec('BEGIN')
  try {
    const r = svc.remove(noQ.kid)
    check('ok=true', r.ok === true)
    check('blocked_by_questions=0', r.blocked_by_questions === 0)
    const row = db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id=?').get(noQ.kid) as { deleted_at: string | null }
    check('节点已被软删', row.deleted_at !== null)
  } finally {
    db.exec('ROLLBACK')
  }
  const after = db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id=?').get(noQ.kid) as { deleted_at: string | null }
  check('回滚后节点恢复存活', after.deleted_at === null)
}

console.log('\n=== 4. 不存在的节点 ===')
const ghost = svc.remove('kn_does_not_exist_xyz')
check('ok=false', ghost.ok === false)
check('无 blocked_by_questions', ghost.blocked_by_questions === undefined)

db.close()
closeDatabase()
console.log(`\n结果: pass=${pass} fail=${fail}`)
process.exit(fail === 0 ? 0 : 1)
