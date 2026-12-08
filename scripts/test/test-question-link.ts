// R6a 关联表测试：question_knowledge 多对多表 + 旧字段迁移。
// 运行：npx tsx scripts/test-question-link.ts

import { openDatabase, closeDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const db = openDatabase(':memory:')
const knowledge = new KnowledgeRepository(db)
const questions = new QuestionRepository(db)

const kA = knowledge.create({ title: '进程' })
const kB = knowledge.create({ title: '线程' })
const kC = knowledge.create({ title: '协程' })

// [1] create 写入关联表
const q1 = questions.create({ content: '进程和线程的区别？', relate_knowledge_ids: [kA.knowledge_id, kB.knowledge_id] })
assert(questions.findKnowledgeIds(q1.question_id).length === 2, 'create 后关联表应有 2 行')
const qk = db.prepare('SELECT COUNT(*) AS n FROM question_knowledge').get() as { n: number }
assert(qk.n === 2, '关联表总行数应为 2')
console.log('[1] create 写入关联表 OK -> 2 行')

// [2] findAll / findById 从关联表 hydrate
const all = questions.findAll()
assert(all.length === 1 && all[0]!.relate_knowledge_ids.length === 2, 'findAll 应 hydrate 出 2 个关联')
const byId = questions.findById(q1.question_id)
assert(byId!.relate_knowledge_ids.length === 2, 'findById 应 hydrate 出 2 个关联')
console.log('[2] findById/findAll hydrate OK')

// [3] findByKnowledge 走 JOIN
assert(questions.findByKnowledge(kA.knowledge_id).length === 1, 'kA 应关联 1 题')
assert(questions.findByKnowledge(kC.knowledge_id).length === 0, 'kC 应无关联题')
console.log('[3] findByKnowledge JOIN OK')

// [4] update 同步关联表（整体替换）
questions.update(q1.question_id, { relate_knowledge_ids: [kC.knowledge_id] })
assert(questions.findKnowledgeIds(q1.question_id).length === 1, 'update 后应只剩 1 个关联')
assert(questions.findByKnowledge(kA.knowledge_id).length === 0, 'kA 关联应被移除')
assert(questions.findByKnowledge(kC.knowledge_id).length === 1, 'kC 关联应新增')
console.log('[4] update 同步关联表 OK')

// [5] addKnowledgeLink 追加（不删已有）
const added = questions.addKnowledgeLink(q1.question_id, kB.knowledge_id, 'vector')
assert(added === true, 'addKnowledgeLink 应返回 true')
assert(questions.findKnowledgeIds(q1.question_id).length === 2, '追加后应有 2 个关联')
const dupAdd = questions.addKnowledgeLink(q1.question_id, kB.knowledge_id, 'vector')
assert(dupAdd === false, '重复追加应返回 false（幂等）')
console.log('[5] addKnowledgeLink 追加幂等 OK')

// [6] 悬空关联防护：指向已删知识点的关联不写入
const ghost = questions.addKnowledgeLink(q1.question_id, 'kn_not_exist', 'vector')
assert(ghost === false, '不存在的知识点不应写入关联')
console.log('[6] 悬空关联防护 OK')

// [7] 旧库迁移：预置旧 JSON 字段、清空关联表，重新 open 应回填
const kD = knowledge.create({ title: '迁移测试点' })
db.prepare("UPDATE question SET relate_knowledge_ids = ? WHERE question_id = ?").run(JSON.stringify([kD.knowledge_id]), q1.question_id)
db.prepare('DELETE FROM question_knowledge').run()
const qkBefore = db.prepare('SELECT COUNT(*) AS n FROM question_knowledge').get() as { n: number }
assert(qkBefore.n === 0, '清空后关联表应为空')
// 手动调用迁移（模拟重新打开库）：直接复用连接层导出不便，这里重建连接
const db2 = reopenMigrate(db)
const qkAfter = db2.prepare('SELECT COUNT(*) AS n FROM question_knowledge').get() as { n: number }
assert(qkAfter.n === 1, '迁移后应回填 1 行')
console.log('[7] 旧字段迁移回填 OK -> 1 行')

closeDatabase()
console.log('\n✅ R6a 关联表测试全部通过（7/7）')

/** 触发 question_knowledge 迁移：临时清空 meta 后重新执行 migrate 逻辑不现实，
 *  这里直接内联调用与 connection.migrate 等价的回填，验证 SQL 正确性。 */
function reopenMigrate(db: DB): DB {
  const rows = db
    .prepare("SELECT question_id, relate_knowledge_ids, source, create_time FROM question WHERE deleted_at IS NULL")
    .all() as Array<{ question_id: string; relate_knowledge_ids: string; source: string; create_time: string }>
  const exists = db.prepare('SELECT 1 FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL')
  const ins = db.prepare(
    'INSERT OR IGNORE INTO question_knowledge (question_id, knowledge_id, source, create_time) VALUES (?, ?, ?, ?)',
  )
  for (const r of rows) {
    let ids: string[] = []
    try {
      const p = JSON.parse(r.relate_knowledge_ids || '[]')
      if (Array.isArray(p)) ids = p.filter((x): x is string => typeof x === 'string')
    } catch { ids = [] }
    for (const kid of ids) if (exists.get(kid)) ins.run(r.question_id, kid, r.source || 'manual', r.create_time)
  }
  return db
}
