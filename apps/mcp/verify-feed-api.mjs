// R13 发现页 feed HTTP 端点验证（真实 server，随机端口）。
// 重点验证：`/api/knowledge/feed` **必须注册在 `/api/knowledge/:id` 之前**，
// 否则 `:id` 会把 `feed` 当成知识点 id 吃掉、返回 404。这个坑 `/orphans` 踩过。
// 运行：npx tsx apps/mcp/verify-feed-api.mjs
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function assert(cond, msg) {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-feed-'))
const { createApp } = await import('../server/src/app.js')
const backend = createApp({ dbPath: join(tmpDir, 'test.db') })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })
console.log('[0] 后端已启动:', base)

const mk = async (payload) => {
  const r = await fetch(`${base}/api/knowledge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  assert(r.ok, `建节点失败 HTTP ${r.status}`)
  return r.json()
}

const root = await mk({ title: '数学', content: '根节点正文' })
await mk({
  title: '微积分',
  content: '# 标题\n**加粗** 研究变化率。详见 [链接](http://a.b)',
  parent_id: root.knowledge_id,
})
await mk({ title: '待归位', content: '还没想好挂哪', is_orphan: true })
console.log('[1] 建 Hierarchy OK')

// [2] feed 路由未被 :id 吃掉
const res = await fetch(`${base}/api/knowledge/feed?limit=10`)
assert(res.status === 200, `feed 应返回 200，实际 ${res.status}（可能被 :id 路由吃掉）`)
const body = await res.json()
assert(body.total === 3, `total 应为 3，实际 ${body.total}`)
assert(body.items.length === 3, 'items 应 3 条')
assert(body.sort === 'recent', '默认 sort 应为 recent')
console.log('[2] GET /api/knowledge/feed OK -> total=3')

// [3] 面包屑 + Markdown 摘要清洗经 HTTP 后依然正确
const calc = body.items.find((i) => i.title === '微积分')
assert(calc.path === '数学', `面包屑应为「数学」，实际 "${calc.path}"`)
assert(calc.excerpt.includes('标题'), '标题文字应保留')
assert(!calc.excerpt.includes('**'), '强调标记应被清洗')
assert(!calc.excerpt.includes('#'), '井号应被清洗')
assert(!calc.excerpt.includes('http'), '链接 URL 应被清洗')
console.log('[3] 面包屑 / 摘要清洗 OK ->', JSON.stringify(calc.excerpt))

// [4] 孤立点卡片标记
const orphan = body.items.find((i) => i.title === '待归位')
assert(orphan.is_orphan === true, '暂存区条目应标记 is_orphan')
assert(orphan.path === '', '孤立点 path 应为空字符串')
console.log('[4] 暂存区卡片标记 OK')

// [5] recent 排序：最后创建的在前
assert(body.items[0].title === '待归位', `recent 首项应为最后创建的，实际 "${body.items[0].title}"`)
console.log('[5] recent 排序 OK')

// [6] 分页 + sort + exclude_orphans 组合
const paged = await (await fetch(`${base}/api/knowledge/feed?limit=1&offset=1`)).json()
assert(paged.items.length === 1 && paged.offset === 1, '分页参数应生效')
assert(paged.total === 3, 'total 不受 limit 限制')

const filtered = await (await fetch(`${base}/api/knowledge/feed?exclude_orphans=1`)).json()
assert(filtered.total === 2, `排除暂存区后 total 应为 2，实际 ${filtered.total}`)
assert(filtered.items.every((i) => !i.is_orphan), '不应含 is_orphan 条目')

const updated = await (await fetch(`${base}/api/knowledge/feed?sort=updated`)).json()
assert(updated.sort === 'updated', 'sort 应回显 updated')
console.log('[6] 分页 / 过滤 / 排序组合 OK')

await backend.close()
try {
  rmSync(tmpDir, { recursive: true, force: true })
} catch {
  /* Windows 句柄延迟，忽略 */
}
console.log('\n✅ R13 发现页 feed HTTP 端点验证通过（6/6，路由未被 :id 吃掉）')
process.exit(0)
