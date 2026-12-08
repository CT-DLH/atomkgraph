// Repository 层冒烟测试：覆盖 tag / question / relation / learning / reviewQueue。
// 运行：npx tsx scripts/test-repos.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { TagRepository } from '../../packages/core/src/repositories/tag-repo.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { RelationRepository } from '../../packages/core/src/repositories/relation-repo.js'
import {
  LearningRecordRepository,
  ReviewQueueRepository,
} from '../../packages/core/src/repositories/learning-repo.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const db = openDatabase(':memory:')
const knowledge = new KnowledgeRepository(db)
const tags = new TagRepository(db)
const questions = new QuestionRepository(db)
const relations = new RelationRepository(db)
const records = new LearningRecordRepository(db)
const queue = new ReviewQueueRepository(db)

// ---- Tag：分层标签树 ----
const cs = tags.create({ name: '计算机科学' })
const os = tags.create({ name: '操作系统', parent_tag_id: cs.tag_id })
const pm = tags.create({ name: '进程管理', parent_tag_id: os.tag_id })
assert(tags.findChildren(null).length === 1, '顶级标签应只有 1 个')
assert(tags.findChildren(cs.tag_id)[0]!.name === '操作系统', 'cs 子标签应为操作系统')
const path = tags.findAncestors(pm.tag_id)
assert(path.length === 3, '进程管理到根应 3 层')
assert(path[0]!.name === '计算机科学' && path[2]!.name === '进程管理', '路径顺序应由根到叶')
assert(tags.findByName('操作系统', cs.tag_id)?.tag_id === os.tag_id, '同父下按名查找应命中')
console.log('[1] Tag 分层树 OK ->', path.map((t) => t.name).join(' > '))

// ---- Tag：删除时子标签上提 ----
const tmpParent = tags.create({ name: '临时父' })
const tmpChild = tags.create({ name: '临时子', parent_tag_id: tmpParent.tag_id })
tags.delete(tmpParent.tag_id)
assert(tags.findById(tmpChild.tag_id)?.parent_tag_id === null, '父删除后子应上提为顶级')
tags.delete(tmpChild.tag_id)
console.log('[2] Tag 删除上提 OK')

// ---- 准备知识点 ----
const kRoot = knowledge.create({ title: '操作系统', tag_ids: [cs.tag_id, os.tag_id] })
const kA = knowledge.create({ title: '进程', parent_id: kRoot.knowledge_id })
const kB = knowledge.create({ title: '线程', parent_id: kRoot.knowledge_id })

// ---- Question：多对多关联 ----
const q1 = questions.create({ content: '进程和线程的区别？', relate_knowledge_ids: [kA.knowledge_id, kB.knowledge_id], source: 'ai' })
const q2 = questions.create({ content: '什么是上下文切换？', relate_knowledge_ids: [kA.knowledge_id] })
assert(questions.findAll().length === 2, '应有 2 道题')
assert(questions.findByKnowledge(kA.knowledge_id).length === 2, 'kA 应关联 2 道题')
assert(questions.findByKnowledge(kB.knowledge_id).length === 1, 'kB 应关联 1 道题')
questions.softDelete(q2.question_id)
assert(questions.findAll().length === 1, '软删除后应剩 1 道题')
console.log('[3] Question 多对多 OK -> q1 关联 2 个知识点')

// ---- Relation：幂等创建 ----
const r1 = relations.create({ source_id: kA.knowledge_id, target_id: kB.knowledge_id, relation_type: 'confusable' })
const r1b = relations.create({ source_id: kA.knowledge_id, target_id: kB.knowledge_id, relation_type: 'confusable' })
assert(r1.relation_id === r1b.relation_id, '重复创建同向同类型关系应幂等返回同一条')
assert(relations.findByKnowledge(kA.knowledge_id).length === 1, 'kA 应有 1 条关系')
console.log('[4] Relation 幂等 OK ->', r1.relation_id)

// ---- LearningRecord ----
records.create({ type: 'answer', target_id: q1.question_id, result: 'correct', duration: 30 })
records.create({ type: 'study', target_id: kA.knowledge_id, duration: 120 })
records.create({ type: 'ask', target_id: kA.knowledge_id, duration: 15 })
assert(records.count() === 3, '应有 3 条学习记录')
assert(records.findByTarget(kA.knowledge_id).length === 2, 'kA 应有 2 条记录')
assert(records.totalDuration() === 165, '总时长应为 165 秒')
assert(records.findByType('answer').length === 1, 'answer 类型应 1 条')
console.log('[5] LearningRecord OK -> 总时长', records.totalDuration(), '秒')

// ---- ReviewQueue：入队幂等 + 到期查询 ----
const past = new Date(Date.now() - 86400000).toISOString()
const future = new Date(Date.now() + 86400000).toISOString()
queue.enqueue(kA.knowledge_id, past, 5)
queue.enqueue(kB.knowledge_id, future, 1)
const dup = queue.enqueue(kA.knowledge_id, past, 9)
assert(queue.findAll().length === 2, '同知识点重复入队不应新增行')
assert(dup.priority === 9, '重复入队应更新优先级')
const due = queue.findDue()
assert(due.length === 1 && due[0]!.knowledge_id === kA.knowledge_id, '只有 kA 到期')
queue.markStatus(due[0]!.queue_id, 'done')
assert(queue.findDue().length === 0, '标记完成后不应再到期')
console.log('[6] ReviewQueue OK -> 到期 1 项，已标记完成')

closeDatabase()
console.log('\n✅ Repository 层冒烟测试全部通过（6/6 模块）')
