// 历史版本（knowledge_revision）端到端测试
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'

let pass = 0, fail = 0
function assert(c: boolean, m: string) { if (c) { pass++; console.log('  ok', m) } else { fail++; console.log('  FAIL', m) } }

const db = openDatabase(':memory:')
const ks = new KnowledgeService(db)

const k = ks.create({ title: '极限', content: '初版内容' })
assert(ks.listRevisions(k.knowledge_id).length === 0, '新建时无历史版本')

ks.update(k.knowledge_id, { content: '第二版内容' })
const revs1 = ks.listRevisions(k.knowledge_id)
assert(revs1.length === 1, '第一次编辑后应有 1 个版本')
assert(JSON.parse(revs1[0]!.snapshot).content === '初版内容', '快照保存的是编辑前内容')

ks.update(k.knowledge_id, { content: '第三版内容' })
const revs2 = ks.listRevisions(k.knowledge_id)
assert(revs2.length === 2, '第二次编辑后应有 2 个版本')

const restored = ks.rollback(k.knowledge_id, revs2[1]!.revision_id)
assert(restored?.content === '初版内容', '回滚到第一版快照内容')
assert(ks.listRevisions(k.knowledge_id).length === 3, '回滚自身也生成一个版本')
assert(ks.get(k.knowledge_id)?.content === '初版内容', '回滚后当前状态正确')

const bad = ks.rollback(k.knowledge_id, 'rev_nonexistent')
assert(bad === null, '不存在的版本回滚返回 null')

console.log(`\n[test-revision] ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
