// MCP 上下文优化测试：outline() / listBrief() 的字段裁剪与截断行为
//
// 关注点：
// - 骨架视图绝不含讲解正文与冗余字段（content / content_hash / SM-2 / 时间戳）
// - depth / children 双维度截断，且 truncated 标注准确
// - filter 保留「命中节点 + 祖先链」，不带入无关分支
// - includeContent 为显式 opt-in，且按 contentChars 截断
// - 列表瘦身版字段齐备且无正文
//
// 运行：npx tsx scripts/test-outline.ts

import { openDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'

let passed = 0
function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
  passed++
  console.log(`  ✓ ${msg}`)
}

const db = openDatabase(':memory:')
const svc = new KnowledgeService(db)

const LONG = '正文内容'.repeat(200) // 800 字，远超默认 contentChars

// ---------------------------------------------------------------- [F1] 骨架字段裁剪
const math = svc.create({ title: '数学', content: LONG })
const series = svc.create({ title: '级数', parent_id: math.knowledge_id, content: LONG })
const cs = svc.create({ title: '计算机', content: LONG })
const os = svc.create({ title: '操作系统', parent_id: cs.knowledge_id, content: LONG })

const o = svc.outline()
const mathNode = o.roots.find((n) => n.title === '数学')!
assert(o.roots.length === 2, `[F1] 应有 2 个顶层根（实际 ${o.roots.length}）`)
assert(
  !('content' in mathNode) && !('content_hash' in mathNode),
  '[F1] 骨架节点不含 content / content_hash',
)
assert(
  !('ease_factor' in mathNode) && !('read_count' in mathNode) && !('update_time' in mathNode),
  '[F1] 骨架节点不含 SM-2 / 阅读计数 / 时间戳等运行期字段',
)
assert(mathNode.id === math.knowledge_id && mathNode.child_count === 1, '[F1] 保留 id 与 child_count')
assert(o.total_nodes === 4 && o.returned_nodes === 4, '[F1] 统计字段正确')

// 体积对比：这是优化的核心指标
const fullTree = JSON.stringify(svc.tree())
const slimTree = JSON.stringify(o)
assert(
  slimTree.length < fullTree.length / 3,
  `[F1] 骨架体积应远小于完整树（${slimTree.length}B vs ${fullTree.length}B）`,
)
console.log(`     体积：骨架 ${slimTree.length}B / 完整 ${fullTree.length}B（省 ${Math.round((1 - slimTree.length / fullTree.length) * 100)}%）`)

// ---------------------------------------------------------------- [F2] 深度截断
const d1 = svc.outline(null, { maxDepth: 1 })
assert(d1.roots.every((n) => n.children === undefined), '[F2] maxDepth=1 时不展开子节点')
assert(d1.roots.every((n) => n.truncated === true), '[F2] 深度到底且有子节点 → 标 truncated')
assert(d1.depth_limit === 1, '[F2] 回显生效的深度上限')

const d0 = svc.outline(null, { maxDepth: 0 })
assert(d0.depth_limit === null, '[F2] maxDepth=0 视为不限（depth_limit=null）')
assert(d0.roots.find((n) => n.title === '数学')!.children !== undefined, '[F2] 不限深度时会展开')

// 默认深度为 2
assert(svc.outline().depth_limit === 2, '[F2] 默认深度上限为 2')

// ---------------------------------------------------------------- [F3] 广度截断
for (let i = 0; i < 30; i++) svc.create({ title: `分支${i}`, parent_id: math.knowledge_id })
// 注意 rootId 节点自身算第 1 层，故要看它的子节点需 depth≥2
const wide = svc.outline(math.knowledge_id, { maxDepth: 2, maxChildren: 5 })
const mathWide = wide.roots[0]!
assert(mathWide.child_count === 31, `[F3] child_count 报真实总数（31），不受截断影响`)
assert(mathWide.children?.length === 5, '[F3] 实际只返回 5 个子节点')
assert(mathWide.truncated === true, '[F3] 因广度截断 → 标 truncated')
assert(svc.outline().children_limit === 20, '[F3] 默认每节点上限为 20')

// 未被截断的节点不应标 truncated
const osNode = svc.outline().roots.find((n) => n.title === '计算机')!
assert(osNode.truncated === undefined, '[F3] 子节点全部列出时不应标 truncated')

// ---------------------------------------------------------------- [F4] filter 剪枝
const f = svc.outline(null, { filter: '操作系统' })
const titles: string[] = []
const collect = (ns: typeof f.roots): void => {
  for (const n of ns) {
    titles.push(n.title)
    if (n.children) collect(n.children)
  }
}
collect(f.roots)
assert(titles.includes('操作系统'), '[F4] filter 保留命中节点')
assert(titles.includes('计算机'), '[F4] filter 保留命中节点的祖先链')
assert(
  !titles.includes('数学') && !titles.some((t) => t.startsWith('分支')),
  '[F4] filter 不带入无关分支',
)
assert(f.filter === '操作系统', '[F4] 回显生效的 filter')

// 大小写不敏感（中文无大小写，用英文节点验证）
const eng = svc.create({ title: 'Gradient Descent' })
svc.outline(null, { filter: 'gradient' })
const fLower = svc.outline(null, { filter: 'gradient' })
const lowerTitles: string[] = []
const collect2 = (ns: typeof fLower.roots): void => {
  for (const n of ns) {
    lowerTitles.push(n.title)
    if (n.children) collect2(n.children)
  }
}
collect2(fLower.roots)
assert(lowerTitles.includes('Gradient Descent'), '[F4] filter 大小写不敏感')
assert(eng.knowledge_id !== '', '[F4] 英文节点已创建')

// 无命中 → 返回空 roots，而不是全量
const noHit = svc.outline(null, { filter: '不存在的关键词zzz' })
assert(noHit.roots.length === 0, '[F4] 无命中时返回空 roots（不做无谓的全量返回）')

// ---------------------------------------------------------------- [F5] includeContent 显式开启
const withBody = svc.outline(null, { maxDepth: 1, includeContent: true, contentChars: 50 })
const mathBody = withBody.roots.find((n) => n.title === '数学')!
assert(typeof mathBody.content === 'string', '[F5] includeContent=true 时附带正文')
assert(mathBody.content!.length <= 51, `[F5] 正文按 contentChars 截断（${mathBody.content!.length}）`)
assert(mathBody.content_truncated === true, '[F5] 截断时标 content_truncated')

const fullBody = svc.outline(null, { maxDepth: 1, includeContent: true, contentChars: 100000 })
assert(
  fullBody.roots.find((n) => n.title === '数学')!.content_truncated === undefined,
  '[F5] 未截断时不应标 content_truncated',
)

// ---------------------------------------------------------------- [F6] rootId 下钻
const sub = svc.outline(math.knowledge_id, { maxDepth: 2, maxChildren: 3 })
const subRoot = sub.roots[0]!
assert(sub.roots.length === 1 && subRoot.title === '数学', '[F6] rootId 从指定节点起')
assert(subRoot.id === math.knowledge_id, '[F6] rootId 节点本身为根')
assert(subRoot.children?.length === 3, '[F6] rootId 下也遵守广度上限')
assert(subRoot.child_count === 31, '[F6] rootId 下 child_count 仍报真实总数')

const missing = svc.outline('kn_not_exist')
assert(missing.roots.length === 0 && missing.returned_nodes === 0, '[F6] rootId 不存在时返回空结果')

// ---------------------------------------------------------------- [F7] 标签与孤立标记
const tagSvc = svc
const orphan = tagSvc.create({ title: '未归档的知识点', is_orphan: true })
const orphanOutline = svc.outline(null, { maxDepth: 1 })
const orphanNode = orphanOutline.roots.find((n) => n.id === orphan.knowledge_id)!
assert(orphanNode?.is_orphan === true, '[F7] 孤立点在骨架中带 is_orphan 标记')
assert(
  orphanOutline.roots.find((n) => n.id === math.knowledge_id)?.is_orphan === undefined,
  '[F7] 正式节点不带孤立标记',
)

// ---------------------------------------------------------------- [F8] 列表瘦身版
const briefs = svc.listBrief()
assert(briefs.length === svc.list().length, '[F8] 瘦身列表条数与全量一致')
const briefMath = briefs.find((b) => b.id === math.knowledge_id)!
assert(!('content' in briefMath), '[F8] 瘦身列表不含正文')
assert(briefMath.content_length === LONG.length, '[F8] 用 content_length 提示是否值得取详情')
assert(briefMath.parent_id === null && briefMath.knowledge_type === 'fact', '[F8] 保留父节点与形态')
assert(briefMath.title === '数学', '[F8] 保留标题')

// ---------------------------------------------------------------- [F9] 脏数据防环
// 手工把父指针改成指向自己的后代，制造环；outline 不应栈溢出
const db2 = openDatabase(':memory:')
const svc2 = new KnowledgeService(db2)
const a = svc2.create({ title: 'A' })
const b = svc2.create({ title: 'B', parent_id: a.knowledge_id })
const c = svc2.create({ title: 'C', parent_id: b.knowledge_id })
db2
  .prepare('UPDATE knowledge SET parent_id = ? WHERE knowledge_id = ?')
  .run(c.knowledge_id, a.knowledge_id)
const cyclic = svc2.outline(null, { filter: 'C' })
assert(cyclic.total_nodes === 3, '[F9] 环状脏数据下 total_nodes 仍正确')
assert(cyclic.roots.length === 0, '[F9] 环状数据从根不可达时不返回节点（不 panic）')
// 不限深度 + 从环上节点起读：build 的递归展开必须有环保护，否则栈溢出。
// 环为 A→B→C→A（A 的父被改成 C），故从 A 出发向下走是 A→B→C→A。
const cycDeep = svc2.outline(a.knowledge_id, { maxDepth: 0 })
assert(cycDeep.roots.length === 1, '[F9] 不限深度读环上节点不 panic（递归展开有环保护）')
const ringA = cycDeep.roots[0]!
assert(ringA.children?.[0]?.title === 'B', '[F9] 环上起点 A 仍能正常展开一层')
const ringA2 = ringA.children![0]!.children![0]!.children![0]!
assert(ringA2.title === 'A' && ringA2.truncated === true, '[F9] 递归中再次遇到 A 时截断并标 truncated')
assert(ringA2.children === undefined, '[F9] 成环节点不再展开子节点')

// ---------------------------------------------------------------- 收尾
db.close()
db2.close()
console.log(`\n✅ outline 上下文优化测试全部通过（${passed} 项断言）`)
process.exit(0)
