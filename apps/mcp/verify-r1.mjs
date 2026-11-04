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

// R50：草稿工具已合并进单个 akg_draft（action 派发）。这里把旧名映射到新写法，
// 断言与流程都照旧，避免整份脚本因改名而失效。
const DRAFT_ACTION = {
  akg_draft_create: 'create',
  akg_draft_list: 'list',
  akg_draft_get: 'get',
  akg_draft_update: 'update',
  akg_draft_process: 'process',
  akg_draft_publish: 'publish',
  akg_draft_archive: 'archive',
  akg_draft_unarchive: 'unarchive',
  akg_draft_delete: 'delete',
}

async function call(name, args = {}) {
  const action = DRAFT_ACTION[name]
  const toolName = action ? 'akg_draft' : name
  const argv = action ? { action, ...args } : args
  const res = await client.callTool({ name: toolName, arguments: argv })
  const text = res.content?.[0]?.text ?? ''
  if (res.isError) throw new Error(`工具 ${name} 报错: ${text}`)
  return JSON.parse(text)
}

// [1] R50：草稿 9 个动作合并进单个 akg_draft 工具
const names = (await client.listTools()).tools.map((t) => t.name)
assert(names.includes('akg_draft'), '应暴露合并后的 akg_draft')
const draftTool = (await client.listTools()).tools.find((t) => t.name === 'akg_draft')
const draftActions = draftTool.inputSchema.properties.action.enum
for (const a of ['create', 'process', 'publish', 'archive', 'unarchive', 'delete']) {
  assert(draftActions.includes(a), `akg_draft 应含 action ${a}`)
}
console.log(`[1] listTools OK -> 共 ${names.length} 个工具，草稿 action ${draftActions.length} 个`)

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
  assert(still.status === 'active', '处理失败不应归档草稿')
  console.log('[7] 处理失败但草稿完好 OK')
} else {
  assert(still.processed_at !== null, '处理成功应标记 processed_at')
  assert(still.result.ids.length > 0, '处理成功应记录生成的 id')
  // R13：处理产出知识点后草稿自动归档
  assert(still.status === 'archived', 'R13：处理成功后草稿应自动归档')
  assert((await call('akg_draft_list', { status: 'active' })).length === 0, '处理成功后活动草稿区应为空')
  console.log('[7] 处理成功、草稿保留并归档 OK')
}

// [7b] R13 发布草稿：转回活动 → 发布为单个知识点 → 草稿归档（成功路径下）
if (!processFailed) {
  await call('akg_draft_unarchive', { draft_id: d.draft_id })
  const pub = await call('akg_draft_publish', { draft_id: d.draft_id })
  assert(typeof pub.knowledge?.knowledge_id === 'string', 'publish 应返回新知识点')
  assert(pub.knowledge.is_orphan === true, '未指定 parent_id 时发布应落入暂存区')
  assert(pub.draft.status === 'archived', '发布成功后草稿应归档')
  console.log('[7b] akg_draft_publish OK ->', pub.knowledge.knowledge_id)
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
console.log('\n✅ R1 HTTP + MCP 端到端验证通过（10/10）')
process.exit(0)
