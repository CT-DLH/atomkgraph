// 端到端真机验证：起后端 → 发帖 → 让 AI 回复 → 确认两层结构。
// 用真实 HTTP，不 mock（但 replier 仍走真 LLM 时太慢，所以这里只验「无 LLM 的路径」+
// 通过注入环境变量关闭 LLM 时的 503 表现）。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/e2e-comment-reply.ts
const BASE = process.env.E2E_BASE ?? 'http://127.0.0.1:3939'

let pass = 0
let fail = 0
function ok(cond: boolean, label: string): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}`)
  }
}

function idOf(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

async function main() {
  console.log(`\n后端：${BASE}`)

  // 1. 健康检查（注意端点是 /health，不是 /api/health）
  const health = await fetch(`${BASE}/health`).catch(() => null)
  if (!health || !health.ok) {
    console.error('  ✗ 后端未启动（先跑 npm run dev:server 或对应脚本）')
    process.exitCode = 1
    return
  }
  ok(true, '[0] 后端可达')

  // 2. 建一道题
  const qRes = await fetch(`${BASE}/api/questions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'single',
      content: `E2E 临时题 ${idOf('q')}：快排平均时间复杂度是？`,
      options: ['O(n)', 'O(n log n)', 'O(n^2)', 'O(log n)'],
      answer: 'B',
      analysis: '平均每次划分比较均匀。',
      pitfall: '最坏情况是 O(n^2)。',
    }),
  })
  const q = (await qRes.json()) as { question_id?: string; error?: string }
  ok(!!q.question_id, `[1] 建题成功（${q.question_id ?? q.error}）`)
  if (!q.question_id) return
  const qid = q.question_id

  // 3. 用户发帖
  const postRes = await fetch(`${BASE}/api/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      target_type: 'question',
      target_id: qid,
      content: '为什么平均是 nlogn，最坏却是 n^2？',
      role: '我',
    }),
  })
  const post = (await postRes.json()) as {
    comment_id?: string
    parent_id?: string | null
    author?: string
    error?: string
  }
  ok(!!post.comment_id, `[2] 用户发帖成功（${post.comment_id ?? post.error}）`)
  ok(post.parent_id === null, `[2] 顶层帖 parent_id 为 null（实际 ${String(post.parent_id)}）`)
  ok(post.author === 'user', `[2] author 为 user（实际 ${String(post.author)}）`)
  if (!post.comment_id) return
  const postId = post.comment_id

  // 4. GET /api/comments 只返回顶层
  const listRes = await fetch(`${BASE}/api/comments?target_type=question&target_id=${encodeURIComponent(qid)}`)
  const list = (await listRes.json()) as { comment_id: string; parent_id: string | null }[]
  ok(Array.isArray(list) && list.length >= 1, `[3] 列表返回 ${list.length} 条`)
  ok(list.every((c) => c.parent_id === null), '[3] 列表只含顶层帖')

  // 5. 回复端点存在（未配置 LLM 时允许 503，但不能 404 路由缺失）
  const replyRes = await fetch(`${BASE}/api/comments/${encodeURIComponent(postId)}/reply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  console.log(`  · 回复端点状态码 ${replyRes.status}`)
  ok(replyRes.status !== 404 && replyRes.status !== 405, `[4] 回复端点已注册（${replyRes.status}）`)
  if (replyRes.ok) {
    const reply = (await replyRes.json()) as { parent_id?: string; author?: string; content?: string }
    ok(reply.parent_id === postId, `[4] 回复挂在父帖下（${String(reply.parent_id)}）`)
    ok(reply.author === 'ai', `[4] 回复 author 为 ai`)
    ok((reply.content?.length ?? 0) > 0, `[4] 回复非空（${reply.content?.length ?? 0} 字）`)

    // 6. GET replies
    const repRes = await fetch(`${BASE}/api/comments/${encodeURIComponent(postId)}/replies`)
    const reps = (await repRes.json()) as unknown[]
    ok(Array.isArray(reps) && reps.length === 1, `[5] 取回复返回 1 条（${reps.length}）`)
  } else {
    const body = (await replyRes.json().catch(() => ({}))) as { error?: string; code?: string }
    console.log(`  · 跳过 [4]/[5] 的 LLM 断言：${body.code ?? ''} ${body.error ?? ''}`.trim())
  }

  // 7. 知识点不产生回复
  const kRes = await fetch(`${BASE}/api/knowledge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: `E2E 知识点 ${idOf('k')}`, content: '内容' }),
  })
  const k = (await kRes.json()) as { knowledge_id?: string }
  if (k.knowledge_id) {
    const kPostRes = await fetch(`${BASE}/api/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target_type: 'knowledge',
        target_id: k.knowledge_id,
        content: '这里没看懂',
        role: '我',
      }),
    })
    const kPost = (await kPostRes.json()) as { comment_id?: string }
    if (kPost.comment_id) {
      const kReply = await fetch(`${BASE}/api/comments/${encodeURIComponent(kPost.comment_id)}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      ok(kReply.status === 404, `[6] 知识点评论回复返回 404（实际 ${kReply.status}）`)
    }
  }

  // 清理
  await fetch(`${BASE}/api/questions/${encodeURIComponent(qid)}`, { method: 'DELETE' }).catch(() => null)
  if (k.knowledge_id) {
    await fetch(`${BASE}/api/knowledge/${encodeURIComponent(k.knowledge_id)}`, { method: 'DELETE' }).catch(() => null)
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  if (fail > 0) process.exitCode = 1
}

void main()
