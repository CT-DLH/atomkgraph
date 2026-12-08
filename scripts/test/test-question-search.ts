// R6b 题库向量检索测试：整题 embed + 语义搜题 + 自动关联。
// 用确定性 mock embedding（字符 bigram hashing + L2 归一化），共享词汇多则距离小。
// 运行：npx tsx scripts/test-question-search.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { QuestionSearchService } from '../../packages/core/src/services/question-search-service.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const DIM = 64
/** 确定性 mock：字符 bigram → 维度 hash 累加 → L2 归一化。共享字词多则向量接近。 */
function mockEmbed(text: string): number[] {
  const v = new Array<number>(DIM).fill(0)
  const s = text.replace(/\s+/g, '')
  for (let i = 0; i < s.length; i++) {
    const bg = s.slice(i, i + 2)
    let h = 0
    for (let j = 0; j < bg.length; j++) h = (h * 31 + bg.charCodeAt(j)) >>> 0
    v[h % DIM] = (v[h % DIM] ?? 0) + 1
  }
  const norm = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1
  return v.map((x) => x / norm)
}

const db = openDatabase(':memory:')
const knowledge = new KnowledgeRepository(db)
const questions = new QuestionRepository(db)
const qs = new QuestionSearchService(db, (t) => Promise.resolve(mockEmbed(t)), (ts) => Promise.resolve(ts.map(mockEmbed)))

if (!qs.available) {
  console.log('⚠ sqlite-vec 不可用，跳过（该环境无向量扩展）')
  closeDatabase()
  process.exit(0)
}
console.log('[0] sqlite-vec 可用:', qs.available)

// 准备知识点 + 题目
const kProc = knowledge.create({ title: '进程管理', content: '操作系统中进程的创建、调度与销毁' })
const kThread = knowledge.create({ title: '线程', content: '线程是进程内的执行单元，共享进程资源' })

const q1 = questions.create({ content: '进程和线程的区别是什么？', answer: '进程是资源分配单位，线程是调度单位' })
const q2 = questions.create({ content: '什么是死锁？产生死锁的四个必要条件', answer: '互斥、占有等待、不可抢占、循环等待' })

// [1] 建立题库向量索引
const n1 = await qs.indexMany([q1.question_id, q2.question_id])
assert(n1 === 2, `应索引 2 题，实际 ${n1}`)
console.log('[1] 题库向量索引 OK -> 2 题')

// [2] 语义搜题命中
const hits = await qs.search('进程 线程 区别', 5)
assert(hits.length >= 1, '语义搜索应有结果')
assert(hits[0]!.question_id === q1.question_id, '进程/线程查询应命中 q1')
console.log('[2] 语义搜题 OK -> 首位命中 q1, distance=', hits[0]!.distance.toFixed(3))

// [3] 自动关联：新知识点 → 语义相近题目
// 注：mock embedding 的 L2 距离尺度与真实模型不同（最大值 √2≈1.414），
// 故传宽松阈值验证「关联逻辑」本身；生产默认阈值 0.6 需按真实 embedding 调参。
const linked = await qs.autoLinkKnowledge(kProc.knowledge_id, '进程与线程对比', '进程与线程的区别', { threshold: 1.5 })
assert(linked >= 1, `应自动关联至少 1 题，实际 ${linked}`)
const linkedIds = questions.findKnowledgeIds(q1.question_id)
assert(linkedIds.includes(kProc.knowledge_id), 'q1 应关联 kProc')
const srcRow = db.prepare('SELECT source FROM question_knowledge WHERE question_id = ? AND knowledge_id = ?').get(q1.question_id, kProc.knowledge_id) as { source: string }
assert(srcRow.source === 'vector', '自动关联 source 应为 vector')
console.log('[3] 自动关联 OK -> linked=', linked, ', source=vector')

// [4] 自动关联幂等：再次触发不重复
const linked2 = await qs.autoLinkKnowledge(kProc.knowledge_id, '进程与线程对比', '进程与线程的区别')
assert(linked2 === 0, '重复自动关联应为 0（幂等）')
console.log('[4] 自动关联幂等 OK')

// [5] 重建全部索引
const n2 = await qs.reindexAll()
assert(n2 === 2, `重建应索引 2 题，实际 ${n2}`)
console.log('[5] reindexAll OK -> 2 题')

// [6] 删除题目移除索引
qs.removeQuestion(q2.question_id)
const afterDel = await qs.search('死锁 条件', 5)
assert(!afterDel.some((h) => h.question_id === q2.question_id), '删除后不应再命中 q2')
console.log('[6] removeQuestion OK')

closeDatabase()
console.log('\n✅ R6b 题库向量检索测试全部通过（6/6）')
