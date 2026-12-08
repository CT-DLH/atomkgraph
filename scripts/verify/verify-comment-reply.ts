// 集成验证：用户发帖 → AI 回复 → 两层数据正确。
// 用 mock critic / mock replier，不调真 LLM（快、可重复、不烧配额）。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/verify-comment-reply.ts
import { openDatabase, closeDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { CommentService, type CriticFn } from '../../packages/core/src/services/comment-service.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { CommentRepository } from '../../packages/core/src/repositories/comment-repo.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import type { Comment } from '@atomkgraph/shared'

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
const knowledge = new KnowledgeRepository(db)
const questions = new QuestionRepository(db)
const repo = new CommentRepository(db)

// 假挑刺器：不联网
const fakeCritic: CriticFn = async () => ({ content: '这里没讲清', suggestion: '补充前提' })

// 假回复器：不联网，并记录收到的 targetType，用于验证知识点走的是知识点 prompt。
const replyCalls: Array<{ targetType: 'question' | 'knowledge' }> = []
const fakeReplier = async (input: { targetType: 'question' | 'knowledge' }) => {
  replyCalls.push({ targetType: input.targetType })
  return input.targetType === 'knowledge' ? '针对该知识点：这里指的是……' : '针对该题：这一步是因为……'
}

async function main() {
  const svc = new CommentService(db, fakeCritic, fakeReplier)

  const q = questions.create({
    type: 'single',
    content: '快排平均时间复杂度是？',
    options: ['O(n)', 'O(n log n)', 'O(n^2)', 'O(log n)'],
    answer: 'B',
    analysis: '平均每次划分比较均匀。',
    pitfall: '最坏情况是 O(n^2)。',
  })

  console.log('\n[W1] 数据模型：parent_id / author')
  const post = svc.add({
    targetType: 'question',
    targetId: q.question_id,
    content: '为什么平均是 nlogn，最坏却是 n^2？',
    role: '我',
  })
  assert(post !== null, '[1] 用户可发帖（add 成功）')
  assert(post?.parent_id === null, `[1] 顶层帖 parent_id 为 null（实际 ${String(post?.parent_id)}）`)
  assert(post?.author === 'user', `[1] 用户帖 author 为 user（实际 ${String(post?.author)}）`)
  if (!post) {
    console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
    return
  }

  const aiGen = await svc.generate('question', q.question_id, { count: 1 })
  assert(aiGen !== null && aiGen.comments.length === 1, '[2] AI 挑刺仍可用')
  assert(aiGen?.comments[0]?.author === 'ai', '[2] AI 生成的 author 为 ai')
  assert(aiGen?.comments[0]?.parent_id === null, '[2] AI 挑刺产物是顶层帖，不是回复')

  console.log('\n[W1] findByTarget 只返回顶层')
  const tops = svc.list('question', q.question_id)
  assert(
    tops.every((c: Comment) => c.parent_id === null),
    `[3] list 只返回顶层帖（共 ${tops.length} 条）`,
  )

  console.log('\n[W1] findReplies')
  const hasFindReplies = typeof (repo as unknown as { findReplies?: unknown }).findReplies === 'function'
  assert(hasFindReplies, '[4] CommentRepository.findReplies 存在')
  if (hasFindReplies) {
    const empty = (repo as unknown as { findReplies: (id: string) => Comment[] }).findReplies(post.comment_id)
    assert(empty.length === 0, `[4] 尚无回复时返回空数组（实际 ${empty.length}）`)
  }

  console.log('\n[W2] AI 回复链路')
  const svcAny = svc as unknown as {
    generateReply?: (id: string) => Promise<Comment | null>
  }
  if (typeof svcAny.generateReply !== 'function') {
    console.error('  ✗ [5] CommentService.generateReply 不存在（W2 未合入）')
    fail++
  } else {
    const reply = await svcAny.generateReply(post.comment_id)
    assert(reply !== null, '[5] generateReply 返回非 null')
    assert(reply?.parent_id === post.comment_id, '[5] 回复挂在父帖下（parent_id 匹配）')
    assert(reply?.author === 'ai', `[5] 回复的 author 为 ai（实际 ${String(reply?.author)}）`)
    assert((reply?.content.length ?? 0) > 0, '[5] 回复内容非空')

    if (hasFindReplies) {
      const replies = (repo as unknown as { findReplies: (id: string) => Comment[] }).findReplies(post.comment_id)
      assert(replies.length === 1, `[5] findReplies 返回 1 条（实际 ${replies.length}）`)
    }

    console.log('\n[W2] 目标类型：知识点也支持 AI 回复')
    const k = knowledge.create({ title: '测试知识点', content: '内容' })
    const kPost = svc.add({
      targetType: 'knowledge',
      targetId: k.knowledge_id,
      content: '这里没看懂',
      role: '我',
    })
    assert(kPost !== null, '[6] 知识点评论可以发帖')
    if (kPost) {
      const kReply = await svcAny.generateReply(kPost.comment_id)
      assert(kReply !== null, '[6] 知识点评论产生 AI 回复（题目+知识点都支持）')
      assert(kReply?.parent_id === kPost.comment_id, '[6] 知识点回复挂在父帖下')
      assert(kReply?.target_type === 'knowledge', '[6] 知识点回复 target_type 为 knowledge')
      assert((kReply?.content.length ?? 0) > 0, '[6] 知识点回复内容非空')
      // 验证知识点走的是知识点 prompt，而非题目 prompt：mock 记录收到的 targetType
      assert(
        replyCalls.some((c) => c.targetType === 'knowledge'),
        '[6] 回复请求 targetType 为 knowledge（非题目 prompt）',
      )
      // 目标知识点被删除后，不产生回复
      const k2 = knowledge.create({ title: '待删知识点', content: 'x' })
      const k2Post = svc.add({ targetType: 'knowledge', targetId: k2.knowledge_id, content: '?', role: '我' })
      if (k2Post) {
        knowledge.softDelete(k2.knowledge_id)
        const gone = await svcAny.generateReply(k2Post.comment_id)
        assert(gone === null, '[6] 目标知识点已删时不产生回复')
      }
    }
  }

  console.log('\n[计数] 回复是否算进 count')
  const cnt = svc.count('question', q.question_id)
  console.log(`  · question 计数 open=${cnt.open} total=${cnt.total}`)
  assert(cnt.total >= 2, `[7] 计数包含顶层帖（total=${cnt.total}）`)

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  if (fail > 0) process.exitCode = 1
  closeDatabase()
}

void main()
