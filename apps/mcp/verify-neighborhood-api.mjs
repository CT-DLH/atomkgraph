// 邻域端点 HTTP 验证（真实 server + 真实 HTTP，随机端口）。
// 覆盖：正常返回结构 / depth 与 child_limit 参数 / 404 / 路由未被 :id 吃掉。
// 运行：npx tsx apps/mcp/verify-neighborhood-api.mjs

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function assert(cond, msg) {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-nb-'))
const { createApp } = await import('../server/src/app.js')
const { openDatabase, KnowledgeService } = await import('../../packages/core/src/index.js')

// 先写库造数据，再起服务读同一文件
const dbPath = join(tmpDir, 'test.db')
const seed = openDatabase(dbPath)
const ks = new KnowledgeService(seed)
const math = ks.create({ title: '数学', content: '根' })
const calc = ks.create({ title: '微积分', content: '中层', parent_id: math.knowledge_id })
const taylor = ks.create({ title: '泰勒展开', content: '叶', parent_id: calc.knowledge_id })
const orphan = ks.create({ title: '待归位', content: '暂存', is_orphan: true })
seed.close()

const backend = createApp({ dbPath })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })
console.log('[0] 后端已启动:', base)

let pass = 0
const ok = (label) => {
  pass++
  console.log(label)
}
const get = async (path) => {
  const res = await fetch(`${base}${path}`)
  let body = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  return { status: res.status, body }
}

// [1] 中心节点的完整邻域
const r1 = await get(`/api/knowledge/${calc.knowledge_id}/neighborhood`)
assert(r1.status === 200, `[1] 期望 200，实际 ${r1.status}：${JSON.stringify(r1.body)}`)
assert(r1.body.center === calc.knowledge_id, '[1] center 不正确')
assert(
  r1.body.ancestors.length === 1 && r1.body.ancestors[0].title === '数学',
  `[1] 祖先应为 [数学]，实际 ${JSON.stringify(r1.body.ancestors.map((a) => a.title))}`,
)
assert(
  r1.body.children.length === 1 && r1.body.children[0].title === '泰勒展开',
  '[1] 子节点应为 [泰勒展开]',
)
assert(r1.body.path === '数学 / 微积分', `[1] path 应为「数学 / 微积分」，实际「${r1.body.path}」`)
assert(r1.body.node.child_count === 1, '[1] child_count 应为 1')
assert(r1.body.child_total === 1, '[1] child_total 应为 1')
ok('[1] 邻域端点返回结构正确')

// [2] depth=0 不带祖先，但 path 仍是全链
const r2 = await get(`/api/knowledge/${taylor.knowledge_id}/neighborhood?depth=0`)
assert(r2.body.ancestors.length === 0, '[2] depth=0 应无祖先')
assert(r2.body.path === '数学 / 微积分 / 泰勒展开', '[2] path 应始终是全链')
ok('[2] depth 参数生效，path 不受影响')

// [3] child_limit 下限被钳到 1（不是返回空）
const r3 = await get(`/api/knowledge/${calc.knowledge_id}/neighborhood?child_limit=0`)
assert(r3.body.children.length === 1, `[3] child_limit 应钳到 1，实际 ${r3.body.children.length}`)
ok('[3] child_limit 下限钳制正确')

// [4] 孤立点
const r4 = await get(`/api/knowledge/${orphan.knowledge_id}/neighborhood`)
assert(r4.body.ancestors.length === 0 && r4.body.children.length === 0, '[4] 孤立点应无亲无故')
assert(r4.body.node.is_orphan === true, '[4] 孤立点应标记 is_orphan')
assert(r4.body.path === '待归位', '[4] 孤立点 path 应为自身')
ok('[4] 孤立点只返回自身')

// [5] 不存在 → 404
const r5 = await get('/api/knowledge/kn_nope/neighborhood')
assert(r5.status === 404, `[5] 期望 404，实际 ${r5.status}`)
ok('[5] 未知节点返回 404')

// [6] 关键：邻域端点没被 /api/knowledge/:id 当成 id 吃掉，且既有端点未受影响
const r6 = await get(`/api/knowledge/${math.knowledge_id}`)
assert(r6.status === 200 && r6.body.knowledge, '[6] /:id 详情端点应仍正常')
const r7 = await get('/api/knowledge/feed')
assert(r7.status === 200, '[6] feed 端点应仍正常')
const r8 = await get(`/api/knowledge/${taylor.knowledge_id}/path`)
assert(r8.status === 200 && Array.isArray(r8.body), '[6] /path 端点应仍正常')
ok('[6] 路由顺序未破坏（/:id、/feed、/path 均正常）')

await backend.app.close()
// Windows 上 sqlite 连接可能还持有文件句柄，清理失败不算测试失败（临时目录会被系统回收）。
try {
  rmSync(tmpDir, { recursive: true, force: true })
} catch {
  /* ignore */
}

console.log(`\n${pass}/${pass} 通过`)
