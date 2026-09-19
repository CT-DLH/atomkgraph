// MCP 层端到端测试
// 流程：起真实 HTTP server（随机端口）→ 设置 AKG_API_BASE → 起 MCP Server →
//      用 MCP Client 经 InMemoryTransport 直连 → 调工具验证全链路。
// 运行：cd apps/mcp && npx tsx test-mcp.ts

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

// ---- 1) 起真实 HTTP 后端（独立临时库，避免污染开发库） ----
const tmpDir = mkdtempSync(join(tmpdir(), 'akg-mcp-'))
const { createApp } = await import('../server/src/app.js')
const backend = createApp({ dbPath: join(tmpDir, 'test.db') })
const address = await backend.app.listen({ port: 0, host: '127.0.0.1' })
// address 形如 http://127.0.0.1:54321
process.env.AKG_API_BASE = address
console.log('[0] 后端已启动:', address)

// ---- 2) 动态导入 MCP（必须在设置 env 之后，client.ts 顶层读 env） ----
const { createMcpServer } = await import('./src/server.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')

const server = createMcpServer()
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
const client = new Client({ name: 'test-client', version: '0.0.1' })
await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
console.log('[1] MCP Client ↔ Server 已连接')

/** 调工具并把 JSON 文本结果解析回对象。 */
async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = await client.callTool({ name, arguments: args })
  const first = (res.content as Array<{ type: string; text?: string }>)[0]
  const text = first?.text ?? ''
  if (res.isError) throw new Error(`工具 ${name} 报错: ${text}`)
  return JSON.parse(text)
}

// ---- 3) 工具清单 ----
const tools = await client.listTools()
const names = tools.tools.map((t) => t.name)
assert(names.includes('akg_create_knowledge'), '应暴露 akg_create_knowledge')
assert(names.includes('akg_answer'), '应暴露 akg_answer')
assert(names.length >= 15, `工具数应 ≥15，实际 ${names.length}`)
console.log(`[2] listTools OK -> ${names.length} 个工具`)

// ---- 4) 健康检查 ----
const health = await call('akg_health')
assert(health.ok === true, 'health.ok 应为 true')
console.log('[3] akg_health OK')

// ---- 5) 创建知识点（走 HTTP → 服务层 → 自动布局） ----
const root = await call('akg_create_knowledge', { title: '操作系统', knowledge_type: 'mechanism' })
assert(typeof root.knowledge_id === 'string', '应返回 knowledge_id')
assert(!(root.pos_x === 0 && root.pos_y === 0), '应经 HTTP 自动分配位置')
console.log(`[4] akg_create_knowledge OK -> ${root.title} @(${root.pos_x},${root.pos_y})`)

const c1 = await call('akg_create_knowledge', { title: '进程管理', parent_id: root.knowledge_id })
await call('akg_create_knowledge', { title: '内存管理', parent_id: root.knowledge_id })

// ---- 6) 树视图 ----
const tree = await call('akg_knowledge_tree')
assert(Array.isArray(tree) && tree.length === 1, '树应有 1 个根')
assert(tree[0].children.length === 2, '根应有 2 个子节点')
console.log('[5] akg_knowledge_tree OK ->', tree[0].knowledge.title, '→', tree[0].children.map((n: any) => n.knowledge.title).join('/'))

// ---- 7) 详情与面包屑 ----
const detail = await call('akg_knowledge_detail', { knowledge_id: root.knowledge_id })
assert(detail.knowledge.title === '操作系统', '详情标题应正确')
const path = await call('akg_knowledge_path', { knowledge_id: c1.knowledge_id })
assert(path.length === 2, '路径应 2 层')
console.log('[6] detail / path OK ->', path.map((k: any) => k.title).join(' > '))

// ---- 8) 答题闭环 ----
const fb = await call('akg_answer', { knowledge_id: c1.knowledge_id, grade: 5 })
assert(fb.sm2.interval_days === 1, '首次答对间隔应 1 天')
assert(typeof fb.mastery.score === 'number', '应返回掌握度')
console.log(`[7] akg_answer OK -> interval=${fb.sm2.interval_days} mastery=${fb.mastery.score}`)

// ---- 9) 进度 ----
const progress = await call('akg_progress')
assert(progress[root.knowledge_id] !== undefined, '根节点应有聚合进度')
console.log('[8] akg_progress OK -> root =', progress[root.knowledge_id])

// ---- 10) 标签树 ----
const tagRoot = await call('akg_create_tag', { name: '计算机科学' })
await call('akg_create_tag', { name: '操作系统', parent_tag_id: tagRoot.tag_id })
const tagTree = await call('akg_tag_tree')
assert(tagTree.length === 1 && tagTree[0].children.length === 1, '标签树应为 1 根 1 子')
console.log('[9] 标签 OK ->', tagTree[0].name, '→', tagTree[0].children[0].name)

// ---- 11) 题目与关系 ----
const q = await call('akg_create_question', {
  content: '进程和线程的区别？',
  relate_knowledge_ids: [c1.knowledge_id],
})
assert(typeof q.question_id === 'string', '应返回 question_id')
const rel = await call('akg_create_relation', {
  source_id: root.knowledge_id,
  target_id: c1.knowledge_id,
  relation_type: 'prerequisite',
})
assert(typeof rel.relation_id === 'string', '应返回 relation_id')
console.log('[10] 题目 / 关系 OK')

// ---- 12) 错误路径：后端 404 应转为工具错误 ----
let errored = false
try {
  await call('akg_knowledge_detail', { knowledge_id: 'kn_not_exist' })
} catch (e) {
  errored = true
  assert((e as Error).message.includes('404'), '错误信息应含后端 404')
}
assert(errored, '不存在的知识点应报错')
console.log('[11] 错误透传 OK -> 后端 404 被转为工具错误')

// ---- 清理 ----
await client.close()
await backend.close()
// Windows 下 SQLite 文件句柄释放有延迟，清理失败不影响测试结论
try {
  rmSync(tmpDir, { recursive: true, force: true })
} catch {
  /* 忽略临时目录清理失败 */
}
console.log('\n✅ MCP 层端到端测试全部通过（11/11）')
process.exit(0)
