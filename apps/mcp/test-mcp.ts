// MCP 层端到端测试
// 流程：起真实 HTTP server（随机端口）→ 设置 AKG_API_BASE → 起 MCP Server →
//      用 MCP Client 经 InMemoryTransport 直连 → 调工具验证全链路。
// 运行：cd apps/mcp && npx tsx test-mcp.ts
//
// R50：工具已按资源域合并为 action 派发工具（akg_knowledge / akg_knowledge_query …），
// 本测试同步改用新工具名 + action，避免停留在失效的旧工具名上。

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

// ---- 3) 工具清单：合并后的 12 个工具 ----
const tools = await client.listTools()
const names = tools.tools.map((t) => t.name)
for (const n of ['akg_knowledge', 'akg_knowledge_query', 'akg_question', 'akg_relation']) {
  assert(names.includes(n), `应暴露 ${n}`)
}
assert(names.length >= 10, `合并后工具数应 ≥10，实际 ${names.length}`)
console.log(`[2] listTools OK -> ${names.length} 个工具`)

// ---- 4) 健康检查 ----
const health = await call('akg_health')
assert(health.ok === true, 'health.ok 应为 true')
console.log('[3] akg_health OK')

// ---- 5) 创建知识点（走 HTTP → 服务层 → 自动布局） ----
const root = await call('akg_knowledge', {
  action: 'create',
  title: '操作系统',
  knowledge_type: 'mechanism',
})
assert(typeof root.knowledge_id === 'string', '应返回 knowledge_id')
assert(!(root.pos_x === 0 && root.pos_y === 0), '应经 HTTP 自动分配位置')
console.log(`[4] akg_knowledge(create) OK -> ${root.title} @(${root.pos_x},${root.pos_y})`)

// 正文用于第 13 步的体积对比——真实场景下正文才是骨架视图省掉的大头
const LOREM =
  '## 讲解\n\n进程是程序的一次执行过程，是操作系统进行资源分配和调度的基本单位。' +
  '与线程相比，进程拥有独立的地址空间，因此通信需要显式的管道、消息队列或共享内存。\n\n' +
  '### 要点\n\n- 进程 = 程序 + 数据 + PCB\n- 切换开销远大于线程\n- 隔离性优先，并发吞吐次之'

const c1 = await call('akg_knowledge', {
  action: 'create',
  title: '进程管理',
  parent_id: root.knowledge_id,
  content: LOREM,
})
await call('akg_knowledge', {
  action: 'create',
  title: '内存管理',
  parent_id: root.knowledge_id,
  content: LOREM,
})

// ---- 6) 骨架树（不含正文） ----
const outline = await call('akg_knowledge_query', { action: 'tree' })
assert(typeof outline === 'string', 'tree 默认应返回文本渲染')
assert(outline.includes('操作系统'), '应包含根节点名称')
assert(outline.includes('进程管理') && outline.includes('内存管理'), '应包含两个子节点名称')
// 上下文友好性：正文与冗余字段不得出现
assert(!outline.includes('knowledge_id'), '文本骨架不应泄漏 knowledge_id 字段名')
assert(!outline.includes('"children"'), '文本骨架不应输出 JSON 结构')
assert(!outline.includes('PCB'), '文本骨架不应带出讲解正文')
console.log('[5] akg_knowledge_query(tree) OK ->\n' + outline.split('\n').map((l) => '     ' + l).join('\n'))

// ---- 6b) JSON 模式 + 结构字段 ----
const outlineJson = await call('akg_knowledge_query', { action: 'tree', format: 'json' })
const rootNode = outlineJson.roots[0]
assert(rootNode.title === '操作系统', 'JSON 骨架根节点标题应正确')
assert(rootNode.children.length === 2, '根应有 2 个子节点')
assert(rootNode.children[0].child_count === 0, '叶子节点 child_count 应为 0')
assert(!('content' in rootNode), '骨架节点默认不含 content')
assert(!('content_hash' in rootNode), '骨架节点不含 content_hash 等冗余字段')
assert(outlineJson.total_nodes === 3, 'total_nodes 应为 3')
assert(outlineJson.depth_limit === 2, '默认深度上限为 2')
console.log('[6] akg_knowledge_query(tree,json) OK -> 字段精简，无正文')

// ---- 6c) depth / filter / root_id 参数 ----
const mathRoot = await call('akg_knowledge', { action: 'create', title: '数学' })
await call('akg_knowledge', { action: 'create', title: '级数', parent_id: mathRoot.knowledge_id })
await call('akg_knowledge', { action: 'create', title: '矩阵', parent_id: mathRoot.knowledge_id })

const shallow = await call('akg_knowledge_query', { action: 'tree', depth: 1, format: 'json' })
assert(shallow.roots.every((n: any) => n.children === undefined), 'depth=1 时不应展开子节点')
assert(
  shallow.roots.find((n: any) => n.title === '数学').truncated === true,
  'depth=1 且有子节点时应标 truncated',
)
console.log('[7] depth 参数 OK -> depth=1 只出根节点')

const filtered = await call('akg_knowledge_query', { action: 'tree', filter: '级数', format: 'json' })
const titles: string[] = []
const collect = (ns: any[]): void => {
  for (const n of ns) {
    titles.push(n.title)
    if (n.children) collect(n.children)
  }
}
collect(filtered.roots)
assert(titles.includes('级数'), 'filter 应保留命中节点')
assert(titles.includes('数学'), 'filter 应保留命中节点的祖先链')
assert(!titles.includes('操作系统'), 'filter 不应带入无关分支')
assert(titles.length === 2, `filter 应只返回 2 个节点（祖先「数学」+ 命中「级数」），实际 ${titles.length}`)
console.log('[8] filter 参数 OK -> 只返回', titles.join(' > '))

const subtree = await call('akg_knowledge_query', {
  action: 'tree',
  root_id: mathRoot.knowledge_id,
  format: 'json',
})
assert(subtree.roots.length === 1 && subtree.roots[0].title === '数学', 'root_id 应从指定节点起')
assert(subtree.roots[0].children.length === 2, '指定 root_id 应能看到其子节点')
console.log('[9] root_id 参数 OK -> 从「数学」起')

// ---- 6d) 扁平骨架 ----
const skeleton = await call('akg_knowledge_query', { action: 'skeleton' })
assert(typeof skeleton === 'string' && skeleton.includes('进程管理'), 'skeleton 应含节点名')
assert(!skeleton.includes('"content"'), 'skeleton 不应输出 content 字段')
console.log('[10] akg_knowledge_query(skeleton) OK')

// ---- 7) 详情与面包屑 ----
const detail = await call('akg_knowledge_query', {
  action: 'detail',
  knowledge_id: root.knowledge_id,
})
assert(detail.knowledge.title === '操作系统', '详情标题应正确')
const path = await call('akg_knowledge_query', { action: 'path', knowledge_id: c1.knowledge_id })
assert(path.path.length === 2, '路径应 2 层')
assert(!('content' in path.path[0]), '面包屑不应含正文')
assert(path.text.includes('操作系统'), '面包屑文本应含根标题')
console.log('[11] detail / path OK ->', path.text)

// ---- 8) 答题闭环 ----
const fb = await call('akg_review', {
  action: 'answer',
  knowledge_id: c1.knowledge_id,
  grade: 5,
})
assert(fb.sm2.interval_days === 1, '首次答对间隔应 1 天')
assert(typeof fb.mastery.score === 'number', '应返回掌握度')
console.log(`[12] akg_review(answer) OK -> interval=${fb.sm2.interval_days} mastery=${fb.mastery.score}`)

// ---- 9) 进度 ----
const progress = await call('akg_review', { action: 'progress' })
assert(progress[root.knowledge_id] !== undefined, '根节点应有聚合进度')
console.log('[13] akg_review(progress) OK -> root =', progress[root.knowledge_id])

// ---- 10) 标签树 ----
const tagRoot = await call('akg_tag', { action: 'create', name: '计算机科学' })
await call('akg_tag', { action: 'create', name: '操作系统', parent_tag_id: tagRoot.tag_id })
const tagTree = await call('akg_tag', { action: 'tree' })
assert(tagTree.length === 1 && tagTree[0].children.length === 1, '标签树应为 1 根 1 子')
console.log('[14] akg_tag OK ->', tagTree[0].name, '→', tagTree[0].children[0].name)

// ---- 11) 题目与关系 ----
const q = await call('akg_question', {
  action: 'create',
  content: '进程和线程的区别？',
  relate_knowledge_ids: [c1.knowledge_id],
})
assert(typeof q.question_id === 'string', '应返回 question_id')
const rel = await call('akg_relation', {
  action: 'create',
  source_id: root.knowledge_id,
  target_id: c1.knowledge_id,
  relation_type: 'prerequisite',
})
assert(typeof rel.relation_id === 'string', '应返回 relation_id')
console.log('[15] 题目 / 关系 OK')

// ---- 12) 错误路径：后端 404 应转为工具错误 ----
let errored = false
try {
  await call('akg_knowledge_query', { action: 'detail', knowledge_id: 'kn_not_exist' })
} catch (e) {
  errored = true
  assert((e as Error).message.includes('404'), '错误信息应含后端 404')
}
assert(errored, '不存在的知识点应报错')
console.log('[16] 错误透传 OK -> 后端 404 被转为工具错误')

// ---- 12b) 未知 action 应给出清晰报错 ----
let badAction = false
try {
  await call('akg_knowledge_query', { action: 'no_such_action' })
} catch (e) {
  badAction = true
  assert((e as Error).message.includes('action'), '未知 action 的报错应提示 action 取值')
}
assert(badAction, '未知 action 应报错')
console.log('[17] 未知 action 报错 OK')

// ---- 12c) 分裂：长正文节点切成多个子节点，原节点变空壳 ----
const longNode = await call('akg_knowledge', {
  action: 'create',
  title: '传输层长文',
  content:
    '## 一、传输层与IP\n\nIP 只负责把包送到主机，靠端口号交给具体进程。\n\n' +
    '## 二、UDP 与 TCP\n\nUDP 无连接、不确认重传。TCP 三次握手建连，确认重传保序。\n\n' +
    '## 三、MSS 权衡\n\nMSS = MTU − IP头 − TCP头，设太大易分片，设太小首部开销高。\n\n' +
    '## 四、端口号\n\n端口号区分同一主机上的不同进程。',
})
const splitRes = await call('akg_knowledge', {
  action: 'split',
  knowledge_id: longNode.knowledge_id,
  segments: [
    { title: '传输层与IP', marker: '## 一、传输层与IP' },
    { title: 'UDP 与 TCP', marker: '## 二、UDP 与 TCP' },
    { title: 'MSS 权衡', marker: '## 三、MSS 权衡' },
    { title: '端口号', marker: '## 四、端口号' },
  ],
})
assert(splitRes.ok === true, 'split 应 ok')
assert((splitRes.children ?? []).length === 4, `应建出 4 个子节点（实际 ${(splitRes.children ?? []).length}）`)
assert(splitRes.leftover_chars === 0, '原节点正文应清空（无残留）')
// 原节点变空壳，标题保留
const afterDetail = await call('akg_knowledge_query', {
  action: 'detail',
  knowledge_id: longNode.knowledge_id,
})
assert(afterDetail.knowledge.content === '', '原节点正文应已清空')
assert(afterDetail.knowledge.title === '传输层长文', '原节点标题应保留')
// 子节点挂在原节点下、内容从各自标题行起
for (const c of splitRes.children as Array<Record<string, unknown>>) {
  const cdetail = await call('akg_knowledge_query', { action: 'detail', knowledge_id: c.knowledge_id as string })
  assert(cdetail.knowledge.parent_id === longNode.knowledge_id, '子节点应挂在原节点下')
  assert(
    typeof cdetail.knowledge.content === 'string' && cdetail.knowledge.content.startsWith('##'),
    `子节点「${c.title}」应从标题行开头，不截断小节`,
  )
}
// 树里能同时看到空壳原节点与 4 个子节点
const splitTree = await call('akg_knowledge_query', {
  action: 'tree',
  root_id: longNode.knowledge_id,
  format: 'json',
})
assert(splitTree.roots[0].children.length === 4, '原节点下应有 4 个子节点')
console.log(
  `[18] akg_knowledge(split) OK -> ${splitRes.children.length} 个子节点，原节点正文清空，标题保留`,
)

// ---- 13) 上下文成本对比：骨架视图 vs 完整实体树 ----
// 这是本次优化的核心指标——同样的数据，骨架视图应显著小于完整实体树。
// 完整树没有 MCP 工具入口（`/api/knowledge/tree` 仅供 Web 用），故直接打 HTTP。
const fullRes = await fetch(`${address}/api/knowledge/tree`)
const full = JSON.stringify(await fullRes.json())
const compact = JSON.stringify(await call('akg_knowledge_query', { action: 'tree', format: 'json' }))
assert(full.length > compact.length, '骨架视图应显著小于完整实体树')
console.log(
  `[19] 体积对比 -> 骨架 ${compact.length}B / 完整 ${full.length}B ` +
    `（省 ${Math.round((1 - compact.length / full.length) * 100)}%）`,
)

// ---- 清理 ----
await client.close()
await backend.close()
// Windows 下 SQLite 文件句柄释放有延迟，清理失败不影响测试结论
try {
  rmSync(tmpDir, { recursive: true, force: true })
} catch {
  /* 忽略临时目录清理失败 */
}
console.log('\n✅ MCP 层端到端测试全部通过')
process.exit(0)
