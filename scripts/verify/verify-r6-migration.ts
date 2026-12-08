// 验证真实库 R6 迁移：schema 版本、question_knowledge 回填行数、JOIN 查询。
import { openDatabase } from '../../packages/core/src/db/connection.js'

const db = openDatabase('apps/server/data/atomkgraph.db')
const v = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
const qk = db.prepare('SELECT COUNT(*) n FROM question_knowledge').get() as { n: number }
const q = db.prepare('SELECT COUNT(*) n FROM question WHERE deleted_at IS NULL').get() as { n: number }
const multi = db
  .prepare('SELECT question_id, COUNT(*) c FROM question_knowledge GROUP BY question_id ORDER BY c DESC LIMIT 3')
  .all() as Array<{ question_id: string; c: number }>
console.log('schema_version =', v.value)
console.log('questions(未删) =', q.n)
console.log('question_knowledge 行数 =', qk.n)
console.log('多关联题 TOP3 =', JSON.stringify(multi))
// JOIN 抽样
const sample = db
  .prepare('SELECT qk.question_id, qk.knowledge_id, k.title FROM question_knowledge qk JOIN knowledge k ON k.knowledge_id = qk.knowledge_id LIMIT 3')
  .all() as Array<{ question_id: string; knowledge_id: string; title: string }>
console.log('JOIN 抽样 =', JSON.stringify(sample, null, 2))
db.close()
