// R10 孤立知识点 + 渐进式建树 测试
// 覆盖：is_orphan 落库、orphans() 查询、未归档岛落位、挂接即升级、位置固定原则。
// 运行：npx tsx scripts/test-orphan.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { TagRepository } from '../../packages/core/src/repositories/tag-repo.js'
import { assignOrphanPosition, type PositionedNode } from '../../packages/core/src/layout.js'

let passed = 0
function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
  passed++
  console.log(`  ✓ ${msg}`)
}

const db = openDatabase(':memory:')
const svc = new KnowledgeService(db)
const tags = new TagRepository(db)

// ---------------------------------------------------------------- [O1] 标签层级地基
const mathTag = tags.create({ name: '数学' })
const seriesTag = tags.create({ name: '级数', parent_tag_id: mathTag.tag_id })
assert(seriesTag.parent_tag_id === mathTag.tag_id, '[O1] 标签层级可建（数学 > 级数）')
assert(tags.findAncestors(seriesTag.tag_id).length >= 1, '[O1] 标签路径可回溯到根')

// 同名同父复用（R10「路径自动补全」的基础能力）
const seriesAgain = tags.findByName('级数', mathTag.tag_id)
assert(seriesAgain?.tag_id === seriesTag.tag_id, '[O1] 同名同父标签可复用（不重复创建）')

// ---------------------------------------------------------------- [O2] 树节点 vs 孤立点
const root = svc.create({ title: '数学', tag_ids: [mathTag.tag_id] })
const child = svc.create({ title: '级数', parent_id: root.knowledge_id })
assert(root.parent_id === null && root.is_orphan !== true, '[O2] parent_id 为空但未标记 = 顶层根（不是孤立点）')
assert(child.parent_id === root.knowledge_id, '[O2] 有父节点的正常建树')

// 孤立点：parent_id 为空 + is_orphan 标记
const orph1 = svc.create({ title: '级数求和技巧', is_orphan: true, tag_ids: [mathTag.tag_id, seriesTag.tag_id] })
assert(orph1.parent_id === null, '[O2] 孤立点 parent_id 为空')
assert(orph1.is_orphan === true, '[O2] 孤立点带 is_orphan 标记')

// 显式作为顶层根创建（不标记）→ 不算孤立点
const root2 = svc.create({ title: '计算机' })
assert(root2.is_orphan !== true, '[O2] 显式顶层根不带孤立标记')

// ---------------------------------------------------------------- [O3] orphans() 查询
const orphans = svc.orphans()
assert(orphans.length === 1, `[O3] orphans() 只返回真孤立点（实际 ${orphans.length}，根节点不应混入）`)
assert(orphans[0]!.knowledge.knowledge_id === orph1.knowledge_id, '[O3] orphans() 返回的正是那个孤立点')
const tagNames = orphans[0]!.tags.map((t) => t.name).sort()
assert(tagNames.join(',') === '数学,级数', `[O3] 孤立点附带标签名（实际 ${tagNames.join(',')}）`)

// ---------------------------------------------------------------- [O4] 未归档岛落位
// 岛内成员自聚：连续建 5 个孤立点，应形成紧凑簇而非散落一圈
for (let i = 0; i < 5; i++) {
  svc.create({ title: `孤立${i}`, is_orphan: true })
}
const all = svc.list()
const iso = all.filter((k) => k.is_orphan === true)
assert(iso.length === 6, `[O4] 孤立点累计 6 个（实际 ${iso.length}）`)

const centroid = (pts: Array<{ pos_x: number; pos_y: number }>) => {
  const sx = pts.reduce((s, p) => s + p.pos_x, 0)
  const sy = pts.reduce((s, p) => s + p.pos_y, 0)
  return { x: sx / pts.length, y: sy / pts.length }
}
const isoC = centroid(iso)
// 最大簇内间距：孤立点应彼此靠近（自聚成岛）
let maxPair = 0
for (const a of iso) {
  for (const b of iso) {
    const d = Math.hypot(a.pos_x - b.pos_x, a.pos_y - b.pos_y)
    if (d > maxPair) maxPair = d
  }
}
assert(maxPair < 400, `[O4] 孤立点自聚成紧凑簇（簇内最大间距 ${maxPair.toFixed(0)} < 400）`)

// 关键回归：孤立点不能全挤在原点（那是旧行为——assignPosition(null,...) 的坑）
const distFromOrigin = iso.map((k) => Math.hypot(k.pos_x, k.pos_y))
const minFromOrigin = Math.min(...distFromOrigin)
assert(minFromOrigin > 10, `[O4] 孤立点不落在原点（最近 ${minFromOrigin.toFixed(0)}，避免压住树的首根）`)

// 岛心不应落在树的重心上（否则孤立点被吸到树中央）
const treeNodes = all.filter((k) => k.is_orphan !== true)
const treeC = centroid(treeNodes)
const isoVsTree = Math.hypot(isoC.x - treeC.x, isoC.y - treeC.y)
assert(isoVsTree > 0, `[O4] 未归档岛与树区域分离（质心距离 ${isoVsTree.toFixed(0)} > 0）`)

// 落位不与任何已有点重叠
let minDist = Infinity
for (const a of all) {
  for (const b of all) {
    if (a.knowledge_id === b.knowledge_id) continue
    const d = Math.hypot(a.pos_x - b.pos_x, a.pos_y - b.pos_y)
    if (d < minDist) minDist = d
  }
}
assert(minDist >= 50, `[O4] 落位互不重叠（最小间距 ${minDist.toFixed(0)} ≥ MIN_DIST 50）`)

// ---------------------------------------------------------------- [O5] 挂接即升级
const beforePos = { x: orph1.pos_x, y: orph1.pos_y }
const upgraded = svc.update(orph1.knowledge_id, { parent_id: child.knowledge_id })
assert(upgraded?.is_orphan === false, '[O5] 挂接后 is_orphan 被自动清除（升级为树中节点）')
assert(upgraded?.parent_id === child.knowledge_id, '[O5] 挂接后 parent_id 正确')

// 固定位置原则：归位不重排
assert(
  upgraded!.pos_x === beforePos.x && upgraded!.pos_y === beforePos.y,
  `[O5] 归位后位置不变（固定位置原则：${beforePos.x},${beforePos.y}）`,
)
assert(svc.orphans().length === 5, '[O5] orphans() 数量从 6 降为 5（已移出未归档岛）')

// 显式传 is_orphan 可反向（重新标记为未归档）
const reOrphan = svc.update(upgraded!.knowledge_id, { is_orphan: true })
assert(reOrphan?.is_orphan === true, '[O5] 可显式重新标记为未归档（覆盖自动清除）')
svc.update(upgraded!.knowledge_id, { parent_id: child.knowledge_id, is_orphan: false })

// ---------------------------------------------------------------- [O6] 树结构完整性
const tree = svc.tree()
const rootNode = tree.find((n) => n.knowledge.knowledge_id === root.knowledge_id)
assert(rootNode !== undefined, '[O6] 树视图仍含顶层根「数学」')
assert(rootNode!.children.length === 1, '[O6] 「数学」下有 1 个子节点')
const seriesNode = rootNode!.children[0]!
assert(seriesNode.children.some((c) => c.knowledge.title === '级数求和技巧'), '[O6] 孤立点已出现在树中的正确位置')

// pathToRoot 能走通（无环）
const path = svc.pathToRoot(orph1.knowledge_id)
assert(path.length === 3, `[O6] 面包屑路径完整（数学 > 级数 > 级数求和技巧，共 ${path.length} 层）`)

// ---------------------------------------------------------------- [O7] 纯函数层
// assignOrphanPosition：空库时落在原点之外
const p1 = assignOrphanPosition([])
assert(Math.hypot(p1.x, p1.y) > 10, `[O7] 空库首个孤立点落在原点外（${p1.x},${p1.y}）`)

// 已有孤立点时，新点向簇外围扩张而非原点
const base: PositionedNode[] = [
  { knowledge_id: 'a', parent_id: 'r', pos_x: 0, pos_y: 0, is_orphan: false },
  { knowledge_id: 'o1', parent_id: null, pos_x: 300, pos_y: 0, is_orphan: true },
]
const p2 = assignOrphanPosition(base)
const dFromMember = Math.hypot(p2.x - 300, p2.y - 0)
const dFromTree = Math.hypot(p2.x - 0, p2.y - 0)
assert(dFromMember < dFromTree, `[O7] 新孤立点靠近孤立簇而非树（到簇 ${dFromMember.toFixed(0)} < 到树 ${dFromTree.toFixed(0)}）`)

// 顶层根不算岛内成员（否则岛心漂到树重心）
const withRoot: PositionedNode[] = [
  { knowledge_id: 'r1', parent_id: null, pos_x: -500, pos_y: 0, is_orphan: false },
  { knowledge_id: 'o1', parent_id: null, pos_x: 300, pos_y: 0, is_orphan: true },
]
const p3 = assignOrphanPosition(withRoot)
assert(
  Math.hypot(p3.x - 300, p3.y) < Math.hypot(p3.x + 500, p3.y),
  '[O7] 顶层根不参与岛心计算（岛心仍在孤立点 300,0）',
)

closeDatabase()
console.log(`\n✅ R10 孤立知识点测试全部通过（${passed} 项断言）`)
