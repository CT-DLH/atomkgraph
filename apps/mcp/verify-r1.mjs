// R1 缓存区 HTTP + MCP 端到端验证：起真实 server（随机端口）→ 经 MCP Client 调草稿工具。
// 运行：npx tsx scripts/verify-r1-api.mjs
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function assert(cond, msg) {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-r1-'))
const { createApp } = await import('../server/src/app.js')
// mock 拆解：不依赖 LLM key（server 端未注入 mock，故这里只验证不经 LLM 的路径 + 错误处理）
const backend = createApp({ dbPath: join(tmpDir, 'test.db') })
const address = await backend.app.listen({ port: 0, host: '127.0.0.1' })
process.env.AKG_API_BASE = address
console.log('[0] 后端已启动:', address)

const { createMcpServer } = await import('./src/server.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')

const server = createMcpServer()
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
const client = new Client({ name: 'r1-verify', version: '0.0.1' })
await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args })
  const text = res.content?.[0]?.text ?? ''
  if (res.isError) throw new Error(`工具 ${name} 报错: ${text}`)
  return JSON.parse(text)
}

// [1] 工具清单含 7 个草稿工具
const names = (await client.listTools()).tools.map((t) => t.name)
const draftTools = names.filter((n) => n.startsWith('akg_draft_'))
assert(draftTools.length === 8, `应有 8 个草稿工具，实际 ${draftTools.length}`)
assert(draftTools.includes('akg_draft_process'), '应含 akg_draft_process')
console.log(`[1] listTools OK -> 共 ${names.length} 个工具，其中草稿 ${draftTools.length} 个`)

// [2] 创建草稿
const d = await call('akg_draft_create', { content: '# 材料\n跨学科原始笔记', title: 'R1 验证草稿' })
assert(typeof d.draft_id === 'string', '应返回 draft_id')
assert(d.status === 'active', '新草稿应 active')
console.log('[2] akg_draft_create OK ->', d.draft_id)

// [3] 列表 + label
const list = await call('akg_draft_list', { status: 'active' })
assert(list.length === 1 && list[0].label === 'R1 验证草稿', '列表应 1 条且 label 正确')
const count = await call('akg_draft_list') // 全量
assert(count.length === 1, '全量列表应 1 条')
console.log('[3] akg_draft_list OK')

// [4] 读取全文（MCP 可读草稿）
const got = await call('akg_draft_get', { draft_id: d.draft_id })
assert(got.content.includes('跨学科原始笔记'), 'get 应返回完整内容')
console.log('[4] akg_draft_get OK')

// [5] 编辑
await call('akg_draft_update', { draft_id: d.draft_id, content: '更新后的材料' })
const after = await call('akg_draft_get', { draft_id: d.draft_id })
assert(after.content === '更新后的材料', 'update 应生效')
console.log('[5] akg_draft_update OK')

// [6] 归档 / 转回
await call('akg_draft_archive', { draft_id: d.draft_id })
assert((await call('akg_draft_list', { status: 'active' })).length === 0, '归档后活动区应为空')
assert((await call('akg_draft_list', { status: 'archived' })).length === 1, '归档区应 1 条')
await call('akg_draft_unarchive', { draft_id: d.draft_id })
assert((await call('akg_draft_list', { status: 'active' })).length === 1, '转回后活动区应 1 条')
console.log('[6] archive/unarchive OK')

// [7] 处理：有 LLM key 时成功入库、无 key 时优雅失败且不破坏草稿
let processFailed = null
try {
  const r = await call('akg_draft_process', { draft_id: d.draft_id })
  console.log('[7] 处理成功 ->', r.result.created, '个知识点，根：', r.result.roots.map((x) => x.title).join('/'))
} catch (e) {
  processFailed = e
  console.log('[7] 无 key 处理返回错误（预期）->', String(e.message).slice(0, 60))
}
const still = await call('akg_draft_get', { draft_id: d.draft_id })
assert(still.content === '更新后的材料', '处理不应破坏草稿内容（材料保留）')
if (processFailed) {
  assert(still.processed_at === null, '处理失败不应标记已处理')
  console.log('[7] 处理失败但草稿完好 OK')
} else {
  assert(still.processed_at !== null, '处理成功应标记 processed_at')
  assert(still.result.ids.length > 0, '处理成功应记录生成的 id')
  console.log('[7] 处理成功且草稿保留 OK')
}

// [7b] 幂等/重复处理：草稿不消耗，可再次处理（成功路径下）
if (!processFailed) {
  const r2 = await call('akg_draft_process', { draft_id: d.draft_id })
  assert(r2.result.created > 0, '重复处理应可再次入库')
  console.log('[7b] 重复处理 OK')
}

// [8] 错误路径：不存在的草稿 → 404
let notFound = false
try {
  await call('akg_draft_get', { draft_id: 'draft_nope' })
} catch (e) {
  notFound = String(e.message).includes('404')
}
assert(notFound, '不存在的草稿应 404')
console.log('[8] 404 透传 OK')

// [9] 删除
await call('akg_draft_delete', { draft_id: d.draft_id })
assert((await call('akg_draft_list')).length === 0, '删除后列表应为空')
console.log('[9] akg_draft_delete OK')

await client.close()
await backend.close()
try {
  rmSync(tmpDir, { recursive: true, force: true })
} catch {
  /* Windows 句柄延迟，忽略 */
}
console.log('\n✅ R1 HTTP + MCP 端到端验证通过（9/9）')
process.exit(0)
