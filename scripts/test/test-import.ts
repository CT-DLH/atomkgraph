// ImportService 冒烟测试：用注入的 mock 拆解器，验证拆解树 → 落库全链路（不依赖 API key）。
// 运行：npx tsx scripts/test-import.ts

import { openDatabase, ImportService, KnowledgeService, type SplitNode } from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

// 固定的 mock 拆解树（模拟 LLM 输出）
const mockTree: SplitNode[] = [
  {
    title: '操作系统',
    content: '操作系统是管理计算机硬件与软件资源的系统软件。',
    parent_hint: null,
    knowledge_type: 'mechanism',
    children: [
      { title: '进程管理', content: '进程管理负责进程的创建、调度与销毁。', parent_hint: '操作系统', knowledge_type: 'mechanism', children: [] },
      { title: '内存管理', content: '内存管理负责内存的分配、回收与虚拟化。', parent_hint: '操作系统', knowledge_type: 'mechanism', children: [] },
    ],
  },
]

const db = openDatabase(':memory:')
const importer = new ImportService(db, async () => mockTree)

// [1] 导入并落库
const result = await importer.importText('操作系统教材正文…')
assert(result.created === 3, `应创建 3 个节点，实际 ${result.created}`)
assert(result.totalNodes === 3, `拆解节点数应为 3，实际 ${result.totalNodes}`)
assert(result.roots.length === 1, '应有 1 个根')
console.log(`[1] importText OK -> created=${result.created} roots=${result.roots.length}`)

// [2] 树结构正确
const ks = new KnowledgeService(db)
const tree = ks.tree()
assert(tree.length === 1, '树应有 1 根')
assert(tree[0]!.children.length === 2, '根应有 2 子')
console.log(`[2] 树结构 OK -> ${tree[0]!.knowledge.title} → ${tree[0]!.children.map((c) => c.knowledge.title).join('/')}`)

// [3] 来源标记为 import
assert(tree[0]!.knowledge.source === 'import', 'source 应为 import')
console.log('[3] source 标记 OK -> import')

// [4] 自动布局（坐标非 0）
assert(!(tree[0]!.knowledge.pos_x === 0 && tree[0]!.knowledge.pos_y === 0), '根节点应有坐标')
console.log('[4] 自动布局 OK')

// [5] 挂到已有父节点下
const parent = ks.create({ title: '已有知识点' })
const r2 = await importer.importText('x', { parentId: parent.knowledge_id })
assert(r2.roots.length === 0, '挂到父节点下时不应产生新根')
const children = ks.tree(parent.knowledge_id)
assert(children[0]!.children.length === 1, '父节点下应新增 1 个子树根')
console.log('[5] parentId 挂载 OK')

// [6] 导入上限提示（>200 时由路由层拦截，这里验证计数正确）
const many: SplitNode[] = Array.from({ length: 210 }, (_, i) => ({
  title: `点${i}`, content: `内容 ${i}`, parent_hint: null, knowledge_type: 'fact', children: [],
}))
const big = await new ImportService(db, async () => many).importText('big')
assert(big.created === 210, `应统计 210，实际 ${big.created}`)
console.log(`[6] 大导入计数 OK -> ${big.created}（>200，应由路由层 413 拦截）`)

db.close()
console.log('\n✅ ImportService 冒烟测试全部通过（6/6）')
