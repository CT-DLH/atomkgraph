// R4 评论区（AI 模拟学生）测试
// 覆盖：生成（mock 挑刺器）/ 挂载知识点与题目 / 状态流转 / 删除 / 目标删除清理 / prompt 解析

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { CommentService, type CriticFn } from '../../packages/core/src/services/comment-service.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { parseCommentResponse, STUDENT_PERSONAS } from '../../packages/core/src/llm/comment-prompt.js'
import type { DB } from '../../packages/core/src/db/connection.js'

let pass = 0
let fail = 0
function assert(cond: boolean, label: string): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}`)
  }
}

const db: DB = openDatabase(':memory:')
const knowledge = new KnowledgeService(db)
const questions = new QuestionRepository(db)

// mock 挑刺器：记录调用参数，返回可预测内容（每角色一次独立调用）
const calls: Array<{ role: string; title: string; materialKind: string }> = []
const mockCritic: CriticFn = async (input) => {
  calls.push({ role: input.persona.role, title: input.title, materialKind: input.materialKind })
  return {
    content: `[${input.persona.role}] 这里为什么是这样？我没看懂「${input.title}」的第一步。`,
    suggestion: `补充「${input.title}」的前置说明。`,
  }
}
const svc = new CommentService(db, mockCritic)

console.log('\n[R4] 知识点挑刺')
const k = knowledge.create({ title: '快速排序', content: '选择一个基准元素，把数组分为两部分…' })
const gen = await svc.generate('knowledge', k.knowledge_id, { count: 3 })!
assert(gen !== null, '[1] 知识点生成评论成功')
assert(gen!.comments.length === 3, '[1] 默认生成 3 条（3 个学生角色）')
assert(calls.length === 3, '[2] 每个角色独立调用一次挑刺器（无共享上下文）')
assert(calls.every((c) => c.materialKind === '知识点讲解'), '[2] 材料类型正确标注为知识点讲解')
assert(new Set(gen!.comments.map((c) => c.role)).size === 3, '[2] 三条评论来自三个不同角色')
assert(gen!.comments.every((c) => c.status === 'open'), '[3] 新评论状态为 open')
assert(gen!.comments.every((c) => c.source === 'ai'), '[3] 来源标记为 ai')
assert(gen!.comments.every((c) => c.suggestion.length > 0), '[3] 每条都带优化建议')
assert(gen!.model.includes('/'), `[3] 记录模型标识（${gen!.model}）`)

console.log('\n[R4] 评论挂载与计数')
const list = svc.list('knowledge', k.knowledge_id)
assert(list.length === 3, '[4] 按目标列出 3 条评论')
assert(list[0]!.create_time >= list[2]!.create_time, '[4] 最近优先排序')
const cnt = svc.count('knowledge', k.knowledge_id)
assert(cnt.open === 3 && cnt.total === 3, `[4] 计数 open=3 total=3（实际 ${cnt.open}/${cnt.total}）`)

console.log('\n[R4] 题目挑刺（挂载目标 = 题目）')
const q = questions.create({
  type: 'single',
  content: '快排平均时间复杂度是？',
  options: ['A. O(n)', 'B. O(n log n)', 'C. O(n^2)', 'D. O(log n)'],
  answer: 'B',
  analysis: '平均每次划分比较均匀。',
  pitfall: '最坏情况是 O(n^2)。',
})
const qGen = await svc.generate('question', q.question_id, { count: 2 })!
assert(qGen !== null, '[5] 题目生成评论成功')
assert(calls[calls.length - 1]!.materialKind === '习题（含解析）', '[5] 题目材料类型正确')
assert(qGen!.comments.length === 2, '[5] 生成 2 条')

console.log('\n[R4] 状态流转（采纳 / 忽略）')
const first = list[0]!
const adopted = svc.update(first.comment_id, { status: 'adopted' })!
assert(adopted.status === 'adopted', '[6] 采纳后状态为 adopted')
const cnt2 = svc.count('knowledge', k.knowledge_id)
assert(cnt2.open === 2 && cnt2.total === 3, `[6] 计数 open 降为 2（实际 ${cnt2.open}）`)
const dismissed = svc.update(list[1]!.comment_id, { status: 'dismissed' })!
assert(dismissed.status === 'dismissed', '[6] 忽略后状态为 dismissed')
assert(svc.list('knowledge', k.knowledge_id, 'open').length === 1, '[6] 按 open 过滤只剩 1 条')
assert(svc.update('cmt_not_exist', { status: 'adopted' }) === null, '[6] 不存在的评论返回 null')

console.log('\n[R4] 人工评论与删除')
const manual = svc.add({
  targetType: 'knowledge',
  targetId: k.knowledge_id,
  content: '我觉得这里应该配一张图。',
})!
assert(manual.source === 'manual', '[7] 人工评论 source=manual')
assert(manual.role === '我', '[7] 默认角色为「我」')
assert(svc.add({ targetType: 'knowledge', targetId: 'kn_x', content: 'x' }) === null, '[7] 目标不存在拒绝新增')

const before = svc.count('knowledge', k.knowledge_id).total
assert(svc.remove(manual.comment_id) === true, '[8] 删除评论成功')
assert(svc.count('knowledge', k.knowledge_id).total === before - 1, '[8] 总数减 1')
assert(svc.remove(manual.comment_id) === false, '[8] 重复删除返回 false')

console.log('\n[R4] 目标删除时清理评论')
const k2 = knowledge.create({ title: '临时知识点' })
await svc.generate('knowledge', k2.knowledge_id, { count: 1 })
assert(svc.count('knowledge', k2.knowledge_id).total === 1, '[9] 生成 1 条评论')
const removed = svc.removeByTarget('knowledge', k2.knowledge_id)
assert(removed === 1, '[9] 清理返回删除条数 1')
assert(svc.count('knowledge', k2.knowledge_id).total === 0, '[9] 清理后计数归零')

console.log('\n[R4] 不存在的目标与响应解析')
assert((await svc.generate('knowledge', 'kn_not_exist')) === null, '[10] 目标不存在返回 null')
assert((await svc.generate('question', 'q_not_exist')) === null, '[10] 题目不存在返回 null')

const parsed = parseCommentResponse('```json\n{"content":"为什么？","suggestion":"补前提"}\n```')
assert(parsed.content === '为什么？' && parsed.suggestion === '补前提', '[11] 解析带代码块包裹的 JSON')
const plain = parseCommentResponse('我没看懂第二步。')
assert(plain.content === '我没看懂第二步。' && plain.suggestion === '', '[11] 非 JSON 输出兜底为纯文本评论')
const partial = parseCommentResponse('{"suggestion":"只给了建议"}')
assert(partial.content === '{"suggestion":"只给了建议"}' , '[11] 缺 content 字段时整体兜底不丢内容')

console.log('\n[R4] 预设角色')
assert(STUDENT_PERSONAS.length >= 3, `[12] 预设角色数 ${STUDENT_PERSONAS.length} >= 3`)
assert(STUDENT_PERSONAS.every((p) => p.role && p.persona), '[12] 每个角色都有名称与特征描述')
const many = await svc.generate('knowledge', k.knowledge_id, { count: 99 })
assert(many!.comments.length === STUDENT_PERSONAS.length, `[12] count 上限夹到预设角色数 ${STUDENT_PERSONAS.length}`)

closeDatabase()
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
