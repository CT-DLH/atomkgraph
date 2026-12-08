// HTTP 接口层冒烟测试：用 app.inject 免端口验证全链路（路由 → 服务 → 数据）
// 运行：npx tsx scripts/test-server.ts

import { createApp } from '../../apps/server/src/app.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const handle = createApp({ dbPath: ':memory:' })
const { app } = handle
await app.ready()

// ---- 1) 健康检查 ----
const health = await app.inject({ method: 'GET', url: '/health' })
assert(health.statusCode === 200, `health 应 200，实际 ${health.statusCode}`)
assert(JSON.parse(health.body).ok === true, 'health.ok 应为 true')
console.log('[1] /health OK')

// ---- 2) 创建知识点（自动布局） ----
const createRes = await app.inject({
  method: 'POST',
  url: '/api/knowledge',
  payload: { title: '操作系统', knowledge_type: 'mechanism' },
})
assert(createRes.statusCode === 200, `创建应 200，实际 ${createRes.statusCode}`)
const root = JSON.parse(createRes.body)
assert(typeof root.knowledge_id === 'string', '应返回 knowledge_id')
assert(!(root.pos_x === 0 && root.pos_y === 0), '应自动分配位置')
console.log(`[2] POST /api/knowledge OK -> ${root.title} @(${root.pos_x},${root.pos_y})`)

// 缺 title 应 400
const badRes = await app.inject({ method: 'POST', url: '/api/knowledge', payload: {} })
assert(badRes.statusCode === 400, `缺 title 应 400，实际 ${badRes.statusCode}`)
console.log('[3] 参数校验 OK -> 缺 title 返回 400')

// ---- 4) 建子节点 ----
const c1 = JSON.parse(
  (await app.inject({
    method: 'POST',
    url: '/api/knowledge',
    payload: { title: '进程管理', parent_id: root.knowledge_id },
  })).body,
)
const c2 = JSON.parse(
  (await app.inject({
    method: 'POST',
    url: '/api/knowledge',
    payload: { title: '内存管理', parent_id: root.knowledge_id },
  })).body,
)
assert(c1.parent_id === root.knowledge_id, 'c1 父节点应为 root')
console.log('[4] 子节点创建 OK')

// ---- 5) 树视图 ----
const treeRes = await app.inject({ method: 'GET', url: '/api/knowledge/tree' })
const tree = JSON.parse(treeRes.body)
assert(Array.isArray(tree) && tree.length === 1, '树应有 1 个根')
assert(tree[0].children.length === 2, '根应有 2 个子节点')
console.log('[5] GET /api/knowledge/tree OK ->', tree[0].knowledge.title, '→', tree[0].children.map((n: { knowledge: { title: string } }) => n.knowledge.title).join('/'))

// ---- 6) 详情（含标签/关系） ----
const detailRes = await app.inject({ method: 'GET', url: `/api/knowledge/${root.knowledge_id}` })
assert(detailRes.statusCode === 200, 'detail 应 200')
assert(JSON.parse(detailRes.body).knowledge.title === '操作系统', '详情标题应正确')
const notFound = await app.inject({ method: 'GET', url: '/api/knowledge/kn_not_exist' })
assert(notFound.statusCode === 404, `不存在应 404，实际 ${notFound.statusCode}`)
console.log('[6] GET /api/knowledge/:id OK（含 404 分支）')

// ---- 7) 面包屑 ----
const pathRes = await app.inject({ method: 'GET', url: `/api/knowledge/${c1.knowledge_id}/path` })
const path = JSON.parse(pathRes.body)
assert(path.length === 2, `路径应 2 层，实际 ${path.length}`)
console.log('[7] GET path OK ->', path.map((k: { title: string }) => k.title).join(' > '))

// ---- 8) 答题闭环 ----
const ansRes = await app.inject({
  method: 'POST',
  url: `/api/knowledge/${c1.knowledge_id}/answer`,
  payload: { grade: 5 },
})
assert(ansRes.statusCode === 200, `答题应 200，实际 ${ansRes.statusCode}`)
const fb = JSON.parse(ansRes.body)
assert(fb.sm2.interval_days === 1, '首次答对间隔应 1 天')
assert(typeof fb.mastery.score === 'number', '应返回掌握度')
console.log(`[8] POST answer OK -> interval=${fb.sm2.interval_days} mastery=${fb.mastery.score}`)

const badAns = await app.inject({
  method: 'POST',
  url: `/api/knowledge/${c1.knowledge_id}/answer`,
  payload: {},
})
assert(badAns.statusCode === 400, `缺 grade 应 400，实际 ${badAns.statusCode}`)
console.log('[9] 答题参数校验 OK')

// ---- 10) 标签树 ----
const tagRoot = JSON.parse(
  (await app.inject({ method: 'POST', url: '/api/tags', payload: { name: '计算机科学' } })).body,
)
await app.inject({ method: 'POST', url: '/api/tags', payload: { name: '操作系统', parent_tag_id: tagRoot.tag_id } })
const tagTree = JSON.parse((await app.inject({ method: 'GET', url: '/api/tags/tree' })).body)
assert(tagTree.length === 1 && tagTree[0].children.length === 1, '标签树应为 1 根 1 子')
console.log('[10] 标签树 OK ->', tagTree[0].name, '→', tagTree[0].children[0].name)

// ---- 11) 题目多对多 ----
await app.inject({
  method: 'POST',
  url: '/api/questions',
  payload: { content: '进程和线程区别？', relate_knowledge_ids: [c1.knowledge_id, c2.knowledge_id] },
})
const qByK = JSON.parse(
  (await app.inject({ method: 'GET', url: `/api/knowledge/${c2.knowledge_id}/questions` })).body,
)
assert(qByK.length === 1, 'c2 应关联 1 道题')
console.log('[11] 题目多对多 OK')

// ---- 12) 关系 ----
const rel = JSON.parse(
  (await app.inject({
    method: 'POST',
    url: '/api/relations',
    payload: { source_id: c1.knowledge_id, target_id: c2.knowledge_id, relation_type: 'confusable' },
  })).body,
)
const relDup = JSON.parse(
  (await app.inject({
    method: 'POST',
    url: '/api/relations',
    payload: { source_id: c1.knowledge_id, target_id: c2.knowledge_id, relation_type: 'confusable' },
  })).body,
)
assert(rel.relation_id === relDup.relation_id, '重复关系应幂等')
console.log('[12] 关系幂等 OK')

// ---- 13) 进度聚合 ----
const progRes = await app.inject({ method: 'GET', url: '/api/progress' })
const prog = JSON.parse(progRes.body)
assert(prog[root.knowledge_id] !== undefined, '根节点应有聚合进度')
console.log('[13] GET /api/progress OK -> root =', prog[root.knowledge_id])

// ---- 14) 更新与软删除 ----
const upd = await app.inject({
  method: 'PATCH',
  url: `/api/knowledge/${root.knowledge_id}`,
  payload: { content: '操作系统是管理硬件的软件。' },
})
assert(JSON.parse(upd.body).edit_count === 1, '编辑后 edit_count 应为 1')
const del = await app.inject({ method: 'DELETE', url: `/api/knowledge/${c2.knowledge_id}` })
assert(del.statusCode === 200, '删除应 200')
const gone = await app.inject({ method: 'GET', url: `/api/knowledge/${c2.knowledge_id}` })
assert(gone.statusCode === 404, '软删除后应 404')
console.log('[14] PATCH / DELETE OK')

await handle.close()
console.log('\n✅ HTTP 接口层冒烟测试全部通过（14/14）')
