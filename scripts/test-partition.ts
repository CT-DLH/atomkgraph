// R3 分区层（父子感知聚合）测试
// 覆盖：分区归属 / 最高祖先回溯 / 分区内子分组 / 父子感知聚合（跨分区不合并）/ 旧签名兼容

import {
  assignPartitions,
  buildParentMap,
  highestAncestor,
  partitionOf,
  subgroupByParent,
  clusterNodes,
  clusterNodesByPartition,
  gridSizeForZoom,
} from '../packages/graph-engine/src/index.js'
import type { GraphNode, ParentMap } from '../packages/graph-engine/src/index.js'

let pass = 0
let fail = 0
function assert(cond: boolean, label: string): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}`)
  }
}

const N = (id: string, parentId: string | null, x: number, y: number, title = id): GraphNode => ({
  id,
  title,
  x,
  y,
  parentId,
  mastery: 50,
  difficulty: 3,
  type: 'fact',
})

// 两棵子树，节点在空间上刻意靠近（数学区与计算机区相邻）
//   数学(m)  → 代数(a) → 方程(e)
//   计算机(cs) → 数据结构(ds) → 排序(sort)
const nodes: GraphNode[] = [
  N('m', null, 0, 0, '数学'),
  N('a', 'm', 20, 0, '代数'),
  N('e', 'a', 40, 0, '方程'),
  N('cs', null, 30, 5, '计算机'),
  N('ds', 'cs', 50, 5, '数据结构'),
  N('sort', 'ds', 70, 5, '排序'),
]

console.log('\n[R3] 父子索引与最高祖先')
const parents: ParentMap = buildParentMap(nodes)
assert(parents.get('e') === 'a', '[1] 父子索引正确（e → a）')
assert(highestAncestor('e', parents) === 'm', '[2] 深节点回溯到顶级根 m')
assert(highestAncestor('sort', parents) === 'cs', '[2] 深节点回溯到顶级根 cs')
assert(highestAncestor('m', parents) === 'm', '[2] 根节点回溯到自身')
assert(partitionOf('a', parents) === 'm', '[2] partitionOf 返回所属分区根')
assert(partitionOf('nope', parents) === null, '[2] 不存在的节点返回 null')

console.log('\n[R3] 环状脏数据防御')
const cyclic: GraphNode[] = [N('x', 'y', 0, 0), N('y', 'x', 10, 10)]
const cp = buildParentMap(cyclic)
const anc = highestAncestor('x', cp)
assert(typeof anc === 'string' && anc.length > 0, `[3] 环状 parent 不死循环（得到 ${anc}）`)

console.log('\n[R3] 分区归属')
const { partitions, of } = assignPartitions(nodes)
assert(partitions.length === 2, '[4] 归出 2 个分区（数学 / 计算机）')
const math = partitions.find((p) => p.id === 'm')!
const cs = partitions.find((p) => p.id === 'cs')!
assert(math.title === '数学' && cs.title === '计算机', '[4] 分区标题取自根节点')
assert(math.memberIds.length === 3, '[4] 数学分区含 3 个成员')
assert(cs.memberIds.length === 3, '[4] 计算机分区含 3 个成员')
assert(of.get('e') === 'm' && of.get('sort') === 'cs', '[4] 映射表指向正确分区')
assert(partitions[0]!.memberIds.length >= partitions[1]!.memberIds.length, '[4] 分区按成员数降序')
// 质心
assert(Math.abs(math.cx - 20) < 1e-9 && Math.abs(math.cy - 0) < 1e-9, `[4] 数学分区质心 (20,0)，实际 (${math.cx},${math.cy})`)

console.log('\n[R3] 分区内子分组')
const sub = subgroupByParent(nodes, 'm', parents)
assert(sub.size === 2, `[5] 数学分区内分 2 组（根自身 + 代数子树），实际 ${sub.size}`)
assert(sub.get('m')!.length === 1, '[5] 分区根自身单列一组')
assert(sub.get('a')!.length === 2, '[5] 代数子树（a + e）归一组')

console.log('\n[R3] 父子感知聚合：跨分区不合并')
// zoom=0.5 → cell = 120/0.5 = 240，全部节点落进同一网格
const cell = gridSizeForZoom(0.5)
assert(cell === 240, `[6] zoom=0.5 网格 240（实际 ${cell}），6 个节点同格`)

// 旧行为（纯空间）：6 个节点全进 1 个簇
const legacy = clusterNodes(nodes, 0.5, 3)
assert(legacy.length === 1 && legacy[0]!.kind === 'cluster', '[7] 旧行为：全部聚成 1 个簇（跨分区混在一起）')
assert(legacy[0]!.memberIds.length === 6, '[7] 旧簇含全部 6 个节点')

// 新行为（父子感知）：按分区分裂为 2 个簇
const aware = clusterNodes(nodes, 0.5, { clusterThreshold: 3, partitionOf: of, partitions })
assert(aware.length === 2, `[8] 父子感知：分裂为 2 个簇（实际 ${aware.length}）`)
assert(aware.every((u) => u.kind === 'cluster'), '[8] 两个都是簇')
const byLabel = new Map(aware.map((u) => [u.label.split(' · ')[0]!, u]))
assert(byLabel.has('数学') && byLabel.has('计算机'), '[8] 簇标签带分区名（数学 / 计算机）')
assert(byLabel.get('数学')!.memberIds.length === 3, '[8] 数学簇 3 个成员')
assert(byLabel.get('计算机')!.memberIds.length === 3, '[8] 计算机簇 3 个成员')
// 关键断言：没有一个簇跨分区
const allMembers = aware.flatMap((u) => u.memberIds)
assert(new Set(allMembers).size === 6, '[8] 6 个节点全部被覆盖且不重复')
const mathMembers = new Set(math.memberIds)
assert(
  aware.every((u) => {
    const inMath = u.memberIds.filter((id) => mathMembers.has(id)).length
    return inMath === 0 || inMath === u.memberIds.length
  }),
  '[8] 没有任何簇同时含两个分区的节点（分区边界生效）',
)

console.log('\n[R3] 阈值与层级不影响分区边界')
// 阈值高于成员数 → 不聚合，但分区仍不混
const noCluster = clusterNodes(nodes, 0.5, { clusterThreshold: 10, partitionOf: of, partitions })
assert(noCluster.length === 6 && noCluster.every((u) => u.kind === 'node'), '[9] 阈值过大时全部单点显示')
// detail 层不聚合
const detail = clusterNodes(nodes, 2, { clusterThreshold: 3, partitionOf: of, partitions })
assert(detail.length === 6, '[9] zoom>=1.5（detail 层）不聚合')

console.log('\n[R3] 便捷入口与旧签名兼容')
const { units, partitions: ps } = clusterNodesByPartition(nodes, 0.5, 3)
assert(ps.length === 2 && units.length === 2, '[10] clusterNodesByPartition 一步出分区与聚合')
const legacyNum = clusterNodes(nodes, 0.5, 3)
assert(legacyNum.length === 1, '[10] 旧签名（第三参为 number）仍按纯空间聚合')

close_check()
function close_check(): void {
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  process.exit(fail === 0 ? 0 : 1)
}
