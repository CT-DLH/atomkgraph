// 服务层冒烟测试：KnowledgeService（布局落位 + 树视图）与 ReviewService（答题闭环 + 进度聚合）。
// 运行：npx tsx scripts/test-services.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { ReviewService } from '../../packages/core/src/services/review-service.js'
import { TagRepository } from '../../packages/core/src/repositories/tag-repo.js'
import { ReviewQueueRepository } from '../../packages/core/src/repositories/learning-repo.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const db = openDatabase(':memory:')
const knowledge = new KnowledgeService(db)
const review = new ReviewService(db)
const tags = new TagRepository(db)
const queue = new ReviewQueueRepository(db)

// ---- 1) 创建时自动分配固定位置 ----
const tag = tags.create({ name: '计算机科学' })
const root = knowledge.create({ title: '操作系统', tag_ids: [tag.tag_id], knowledge_type: 'mechanism' })
const c1 = knowledge.create({ title: '进程管理', parent_id: root.knowledge_id })
const c2 = knowledge.create({ title: '内存管理', parent_id: root.knowledge_id })
const g1 = knowledge.create({ title: '进程调度', parent_id: c1.knowledge_id })

assert(!(root.pos_x === 0 && root.pos_y === 0), '根节点应被分配非原点位置')
assert(!(c1.pos_x === 0 && c1.pos_y === 0), '子节点应被分配位置')
const d = Math.hypot(c1.pos_x - c2.pos_x, c1.pos_y - c2.pos_y)
assert(d >= 55, `同父节点间距应 ≥55，实际 ${d.toFixed(1)}`)
console.log(`[1] 自动布局 OK -> root(${root.pos_x},${root.pos_y}) c1(${c1.pos_x},${c1.pos_y}) c2(${c2.pos_x},${c2.pos_y}) 间距=${d.toFixed(1)}`)

// ---- 2) 树视图 ----
const tree = knowledge.tree()
assert(tree.length === 1, '应有 1 个根')
assert(tree[0]!.children.length === 2, '根应有 2 个子节点')
const procNode = tree[0]!.children.find((n) => n.knowledge.title === '进程管理')!
assert(procNode.children.length === 1, '进程管理应有 1 个子节点')
assert(procNode.children[0]!.knowledge.title === '进程调度', '孙节点应为进程调度')
console.log('[2] 树视图 OK ->', tree[0]!.knowledge.title, '→', tree[0]!.children.map((c) => c.knowledge.title).join('/'))

// ---- 3) 面包屑路径 ----
const path = knowledge.pathToRoot(g1.knowledge_id)
assert(path.length === 3, `路径应有 3 层，实际 ${path.length}`)
assert(path.map((k) => k.title).join(' > ') === '操作系统 > 进程管理 > 进程调度', '路径顺序应由根到叶')
console.log('[3] 面包屑 OK ->', path.map((k) => k.title).join(' > '))

// ---- 4) 讲解详情（含标签） ----
const detail = knowledge.detail(root.knowledge_id)
assert(detail !== null, 'detail 应返回')
assert(detail!.tags.length === 1 && detail!.tags[0]!.name === '计算机科学', '标签应解析')
console.log('[4] 讲解详情 OK -> 标签:', detail!.tags.map((t) => t!.name).join(','))

// ---- 5) 答题闭环：连续答对，间隔增长 ----
const f1 = review.recordAnswer(g1.knowledge_id, 5)!
const f2 = review.recordAnswer(g1.knowledge_id, 5)!
const f3 = review.recordAnswer(g1.knowledge_id, 5)!
assert(f1.sm2.interval_days === 1, `首次答对应间隔 1 天，实际 ${f1.sm2.interval_days}`)
assert(f2.sm2.interval_days === 6, `第二次应 6 天，实际 ${f2.sm2.interval_days}`)
assert(f3.sm2.interval_days > f2.sm2.interval_days, '第三次间隔应继续增长')
assert(f3.mastery.score > f1.mastery.score, '掌握度应随复习提升')
console.log(`[5] 答题闭环 OK -> 间隔 ${f1.sm2.interval_days}→${f2.sm2.interval_days}→${f3.sm2.interval_days} 天，掌握度 ${f1.mastery.score}→${f3.mastery.score}`)

// ---- 6) 答错重置 ----
const f4 = review.recordAnswer(g1.knowledge_id, 1)!
assert(f4.sm2.repetitions === 0 && f4.sm2.interval_days === 1, '答错应重置为 0 次 / 1 天')
assert(f4.mastery.status === 'weak' || f4.mastery.status === 'learning', '答错后状态应回落到 weak/learning')
console.log(`[6] 答错重置 OK -> reps=${f4.sm2.repetitions} interval=${f4.sm2.interval_days} status=${f4.mastery.status}`)

// ---- 7) 复习队列 ----
// 刚答完的题到期时间在未来，findDue 应为空（验证调度正确性）
assert(review.dueReviews().length === 0, '刚答题后不应立即到期')
// 显式入队一个已过期项，验证到期查询与完成标记
const past = new Date(Date.now() - 86400000).toISOString()
queue.enqueue(c2.knowledge_id, past, 50)
const due = review.dueReviews()
assert(due.length === 1 && due[0]!.knowledge_id === c2.knowledge_id, '应有 1 项到期且指向 c2')
assert(review.completeReview(due[0]!.queue_id) === true, '标记完成应成功')
assert(review.dueReviews().length === 0, '完成后不应再到期')
console.log('[7] 复习队列 OK -> 未来不误报；过期项正确到期并可完成')

// ---- 8) 自底向上进度聚合 ----
const progress = review.aggregateProgress()
assert(progress.has(root.knowledge_id), '根节点应有聚合进度')
assert(progress.has(c1.knowledge_id), '中间节点应有聚合进度')
const g1Score = progress.get(g1.knowledge_id)!
const c1Score = progress.get(c1.knowledge_id)!
const rootScore = progress.get(root.knowledge_id)!
assert(c1Score > 0 || g1Score > 0, '父级聚合应反映子节点')
console.log(`[8] 进度聚合 OK -> g1=${g1Score} c1=${c1Score} root=${rootScore}`)

// ---- 9) 薄弱点识别 ----
const weak = review.weakPoints()
assert(Array.isArray(weak), 'weakPoints 应返回数组')
console.log(`[9] 薄弱点 OK -> ${weak.length} 个（含未学习的 c2/root 等）`)

closeDatabase()
console.log('\n✅ 服务层冒烟测试全部通过（9/9）')
