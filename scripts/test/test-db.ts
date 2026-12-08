// 数据层冒烟测试：验证 schema 建表、Repository 增删改查、软删除与 edit_count。
// 运行：npx tsx scripts/test-db.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { SCHEMA_VERSION } from '../../packages/core/src/db/schema.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const db = openDatabase(':memory:')
const repo = new KnowledgeRepository(db)

// 1) 建表检查：七张实体表 + meta 均存在
const tables = (
  db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]
).map((r) => r.name)
for (const t of ['knowledge', 'question', 'tag', 'relation', 'learning_record', 'review_queue', 'knowledge_revision', 'meta']) {
  assert(tables.includes(t), `表 ${t} 应存在`)
}
console.log('[1] 建表 OK ->', tables.join(', '))

// 2) 创建父节点 + 两个子节点
const root = repo.create({ title: '操作系统', knowledge_type: 'mechanism', tag_ids: ['cs', 'os'] })
const childA = repo.create({ title: '进程与线程', parent_id: root.knowledge_id, difficulty: 0.3 })
const childB = repo.create({ title: '虚拟内存', parent_id: root.knowledge_id })
assert(root.knowledge_id.startsWith('kn_'), 'ID 应带 kn_ 前缀')
assert(childA.parent_id === root.knowledge_id, 'childA 父节点应指向 root')
assert(root.edit_count === 0, '新建 edit_count 应为 0')
assert(childA.knowledge_type === 'fact', '未指定 knowledge_type 应默认 fact')
console.log('[2] 创建 OK ->', root.title, '/', childA.title, '/', childB.title)

// 3) 查询
assert(repo.findById(root.knowledge_id)?.title === '操作系统', 'findById 应命中')
assert(repo.findChildren(root.knowledge_id).length === 2, 'root 应有 2 个子节点')
assert(repo.findAll().length === 3, 'findAll 应返回 3 条')
assert(Array.isArray(repo.findById(root.knowledge_id)!.tag_ids), 'tag_ids 应解析为数组')
console.log('[3] 查询 OK')

// 4) 更新：edit_count 应自增，content_hash 应变化
const before = repo.findById(root.knowledge_id)!
const after = repo.update(root.knowledge_id, { content: '操作系统是管理硬件的软件。' })!
assert(after.edit_count === before.edit_count + 1, 'edit_count 应 +1')
assert(after.content_hash !== before.content_hash, '内容变更后 hash 应变化')
const after2 = repo.update(root.knowledge_id, { weight: 2.0 })!
assert(after2.content_hash === after.content_hash, '仅改 weight 不应改 hash')
console.log('[4] 更新 OK -> edit_count =', after2.edit_count)

// 5) 软删除
assert(repo.softDelete(childB.knowledge_id) === true, '软删除应成功')
assert(repo.findById(childB.knowledge_id) === null, '软删除后 findById 应为 null')
assert(repo.findChildren(root.knowledge_id).length === 1, '软删除后子节点应剩 1')
assert(repo.softDelete(childB.knowledge_id) === false, '重复软删除应返回 false')
console.log('[5] 软删除 OK')

// 6) 外键约束生效（插入不存在的父节点应报错）
let fkOk = false
try {
  db.prepare(
    'INSERT INTO knowledge_revision(revision_id, knowledge_id, snapshot, create_time) VALUES(?,?,?,?)',
  ).run('rev_x', 'kn_not_exist', '{}', new Date().toISOString())
} catch {
  fkOk = true
}
assert(fkOk, '外键约束应阻止悬挂引用')
console.log('[6] 外键约束 OK')

// 7) 元信息版本（与 schema.ts 的 SCHEMA_VERSION 对齐，随迁移递增）
const ver = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
assert(ver.value === String(SCHEMA_VERSION), `schema_version 应为 ${SCHEMA_VERSION}，实际 ${ver.value}`)
console.log('[7] meta OK -> schema_version =', ver.value)

closeDatabase()
console.log('\n✅ 数据层冒烟测试全部通过')
