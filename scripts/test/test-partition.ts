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
  convexHull,
  gridSizeForZoom,
} from '../../packages/graph-engine/src/index.js'
import type { GraphNode, ParentMap } from '../../packages/graph-engine/src/index.js'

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
  difficulty: 0.6,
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
// zoom=0.5 → cell ≈ 120/0.5 = 240（分档量化后略有偏移），全部节点落进同一网格
const cell = gridSizeForZoom(0.5)
assert(cell > 200 && cell < 270, `[6] zoom=0.5 网格约 240（分档后 ${cell.toFixed(1)}），6 个节点同格`)
// 分档稳定性：档内任意缩放网格尺寸不变（防连续缩放逐帧重排闪烁）
assert(
  gridSizeForZoom(0.5) === gridSizeForZoom(0.53) && gridSizeForZoom(0.5) === gridSizeForZoom(0.48),
  `[6b] 档内缩放网格不变（0.48/0.5/0.53 → ${gridSizeForZoom(0.48).toFixed(1)}/${gridSizeForZoom(0.5).toFixed(1)}/${gridSizeForZoom(0.53).toFixed(1)}）`,
)
assert(gridSizeForZoom(1.5) === 0 && gridSizeForZoom(1.6) === 0, '[6c] zoom≥1.5 不聚合')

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

console.log('\n[R3-b1] 分区包围盒')
assert(
  math.minX === 0 && math.minY === 0 && math.maxX === 40 && math.maxY === 0,
  `[11] 数学 bbox (0,0)-(40,0)，实际 (${math.minX},${math.minY})-(${math.maxX},${math.maxY})`,
)
assert(
  cs.minX === 30 && cs.minY === 5 && cs.maxX === 70 && cs.maxY === 5,
  `[12] 计算机 bbox (30,5)-(70,5)，实际 (${cs.minX},${cs.minY})-(${cs.maxX},${cs.maxY})`,
)
assert(
  math.cx >= math.minX && math.cx <= math.maxX && math.cy >= math.minY && math.cy <= math.maxY,
  '[13] 质心落在包围盒内',
)

console.log('\n[R3-b1] 凸包')
// 数学区 3 点共线 → 凸包退化为两端点
assert(math.hull.length === 2, `[14] 共线 3 点凸包退化为 2 个端点，实际 ${math.hull.length}`)
assert(
  math.hull.some((p) => p.x === 0) && math.hull.some((p) => p.x === 40),
  '[14] 退化凸包保留两端点 x=0 与 x=40',
)
// 通用凸包：正方形 + 内部点 → 4 个顶点
const square = [
  { x: 0, y: 0 },
  { x: 10, y: 0 },
  { x: 10, y: 10 },
  { x: 0, y: 10 },
  { x: 5, y: 5 },
]
const sqHull = convexHull(square)
assert(sqHull.length === 4, `[15] 正方形+内部点 → 凸包 4 个顶点（实际 ${sqHull.length}）`)
assert(
  !sqHull.some((p) => p.x === 5 && p.y === 5),
  '[15] 内部点被剔除出凸包',
)
assert(
  sqHull[0]!.x !== sqHull[sqHull.length - 1]!.x || sqHull[0]!.y !== sqHull[sqHull.length - 1]!.y,
  '[15] 凸包首尾点不重复',
)
// 逆时针（有向面积为正）
let area2 = 0
for (let i = 0; i < sqHull.length; i++) {
  const p = sqHull[i]!
  const q = sqHull[(i + 1) % sqHull.length]!
  area2 += p.x * q.y - q.x * p.y
}
assert(area2 > 0, `[15] 凸包为逆时针（有向面积 ${area2} > 0）`)

console.log('\n[R3-b1] 凸包退化输入')
assert(convexHull([]).length === 0, '[16] 空输入 → 空凸包')
assert(convexHull([{ x: 1, y: 2 }]).length === 1, '[16] 单点 → 单点凸包')
assert(convexHull([{ x: 1, y: 2 }, { x: 3, y: 4 }]).length === 2, '[16] 两点 → 两点凸包')
assert(
  convexHull([
    { x: 1, y: 2 },
    { x: 1, y: 2 },
    { x: 3, y: 4 },
  ]).length === 2,
  '[16] 含重复点 → 去重后 2 点',
)

console.log('\n[R3-b1] 标签锚点')
assert(
  math.labelY === math.minY,
  `[17] 标签锚在包围盒顶部（labelY=${math.labelY}, minY=${math.minY}）`,
)
assert(
  math.labelX >= math.minX && math.labelX <= math.maxX,
  '[17] 标签 x 落在包围盒横向范围内',
)
// 顶部两个同高点 → 取 x 平均
const tieNodes = [N('t', null, 0, 0, 'T'), N('u', 't', 10, 10, 'U'), N('v', 't', 20, 0, 'V')]
const tie = assignPartitions(tieNodes).partitions.find((p) => p.id === 't')!
assert(Math.abs(tie.labelX - 10) < 1e-9, `[17] 顶部并列两点取 x 均值 10（实际 ${tie.labelX}）`)

console.log('\n[R3-b1] 聚合簇稳定 id')
// 同一分区、同一网格 → 簇内成员集变化时，簇 id 必须保持稳定（补间动画前提）
// 做法：加一个仍落在同一网格、且仍属于同一分区的节点（不改变分区的「可聚合性」）
const grown = nodes.concat([N('cs2', 'cs', 32, 7, '网络')]) // 属于 cs 分区，仍在 (0,0) 号网格
const d1 = clusterNodes(nodes, 0.5, { clusterThreshold: 3, partitionOf: of, partitions })
const d2part = assignPartitions(grown)
const d2 = clusterNodes(grown, 0.5, {
  clusterThreshold: 3,
  partitionOf: d2part.of,
  partitions: d2part.partitions,
})
const id1 = d1.map((u) => u.id).sort()
const id2 = d2.map((u) => u.id).sort()
assert(id1.length === 2 && id2.length === 2, `[18] 两次聚合均得到 2 个簇（${id1.length}/${id2.length}）`)
assert(
  id1[0] === id2[0] && id1[1] === id2[1],
  `[18] 成员集变化后簇 id 保持稳定：\n      before=${id1.join(' | ')}\n      after =${id2.join(' | ')}`,
)
assert(
  d1.every((u) => /^cluster:-?\d+,-?\d+@/.test(u.id)),
  `[18] 簇 id 形如 cluster:gx,gy@分区（实际 ${d1[0]!.id}）`,
)
// 跨分区同格 → 因 @分区 后缀而区分
assert(new Set(d1.map((u) => u.id)).size === d1.length, '[18] 同格跨分区不会 id 撞车')
// 成员数变化应真实反映在 tag 上（簇是「活」的）
const csCluster1 = d1.find((u) => u.id.endsWith('@cs'))!
const csCluster2 = d2.find((u) => u.id.endsWith('@cs'))!
assert(
  csCluster2.memberIds.length === csCluster1.memberIds.length + 1,
  `[18] 簇成员数随节点增减而更新（${csCluster1.memberIds.length} → ${csCluster2.memberIds.length}）`,
)

close_check()
function close_check(): void {
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  process.exit(fail === 0 ? 0 : 1)
}
