// R3-b2 领土层测试：分区区域「互不重叠、允许接壤」。
//
// 核心断言：任意两个分区的领土多边形交集面积 ≈ 0（不重叠），
// 且相邻分区确有共享边界（接壤）。用栅格采样法独立判定重叠，
// 不依赖被测代码自身的算法。

import {
  assignPartitions,
  buildPartitionLevels,
  computeTerritories,
  computeTerritoryHierarchy,
  deepestContainerLevel,
} from '../../packages/graph-engine/src/index.js'
import type { GraphNode, Point, Territory } from '../../packages/graph-engine/src/index.js'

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

/** 点是否在多边形内（射线法）。 */
function pointInPolygon(p: Point, poly: Point[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!
    const b = poly[j]!
    const intersect =
      a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x
    if (intersect) inside = !inside
  }
  return inside
}

/** 用稠密栅格采样，统计两多边形「同时被覆盖」的采样点比例（≈ 重叠面积占比）。 */
function overlapRatio(a: Point[], b: Point[], bounds: Bounds, step = 4): number {
  let bothCount = 0
  let total = 0
  for (let y = bounds.minY; y <= bounds.maxY; y += step) {
    for (let x = bounds.minX; x <= bounds.maxX; x += step) {
      total++
      if (pointInPolygon({ x, y }, a) && pointInPolygon({ x, y }, b)) bothCount++
    }
  }
  return total === 0 ? 0 : bothCount / total
}

interface Bounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

function boundsOf(tss: Territory[]): Bounds {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const t of tss) {
    for (const p of t.polygon) {
      if (p.x < minX) minX = p.x
      if (p.y < minY) minY = p.y
      if (p.x > maxX) maxX = p.x
      if (p.y > maxY) maxY = p.y
    }
  }
  return { minX, minY, maxX, maxY }
}

// ---- 场景 1：两个分区在空间上刻意交错（最容易重叠的情形）----
// 数学(m) 的节点与计算机(cs) 的节点在 x 方向交错摆放
const interleaved: GraphNode[] = [
  N('m', null, 0, 0, '数学'),
  N('a', 'm', 40, 0, '代数'),
  N('e', 'a', 80, 0, '方程'),
  N('cs', null, 20, 30, '计算机'),
  N('ds', 'cs', 60, 30, '数据结构'),
  N('sort', 'ds', 100, 30, '排序'),
]

console.log('\n[R3-b2] 领土基本形态')
const p1 = assignPartitions(interleaved)
const t1 = computeTerritories(interleaved, p1.partitions, p1.of, { cell: 10 })
assert(t1.length === 2, `[1] 每个分区都得到领土（实际 ${t1.length}）`)
assert(t1.every((t) => t.polygon.length >= 3), '[1] 领土都是有效多边形（>=3 顶点）')
assert(t1.every((t) => t.id === 'm' || t.id === 'cs'), '[1] 领土 id 与分区一致')

console.log('\n[R3-b2] 核心：区域互不重叠')
const b1 = boundsOf(t1)
const mT = t1.find((t) => t.id === 'm')!
const csT = t1.find((t) => t.id === 'cs')!
const ov = overlapRatio(mT.polygon, csT.polygon, b1, 2)
assert(ov < 0.005, `[2] 数学与计算机领土重叠采样占比 ${(ov * 100).toFixed(3)}% （要求 <0.5%）`)

// 穷举所有分区对
let worst = 0
for (let i = 0; i < t1.length; i++) {
  for (let j = i + 1; j < t1.length; j++) {
    const r = overlapRatio(t1[i]!.polygon, t1[j]!.polygon, b1, 2)
    if (r > worst) worst = r
  }
}
assert(worst < 0.005, `[3] 所有分区两两重叠占比最大 ${(worst * 100).toFixed(3)}%`)

console.log('\n[R3-b2] 允许接壤：存在共享边界')
// 检查是否存在一条边，被两个多边形的边「重合」（相邻分区沿同一格边贴合）
function shareEdge(a: Point[], b: Point[]): boolean {
  const keyOf = (p: Point, q: Point): string => {
    const [s, t] = p.x < q.x || (p.x === q.x && p.y <= q.y) ? [p, q] : [q, p]
    return `${s.x.toFixed(3)},${s.y.toFixed(3)}>${t.x.toFixed(3)},${t.y.toFixed(3)}`
  }
  const setB = new Set<string>()
  for (let i = 0; i < b.length; i++) {
    setB.add(keyOf(b[i]!, b[(i + 1) % b.length]!))
  }
  for (let i = 0; i < a.length; i++) {
    if (setB.has(keyOf(a[i]!, a[(i + 1) % a.length]!))) return true
  }
  return false
}
assert(shareEdge(mT.polygon, csT.polygon), '[4] 相邻分区存在重合的格边（接壤）')

// 每个节点都应落在自己分区的领土内（领土确实覆盖自己的成员）
const inOwn = interleaved.filter((n) => {
  const t = t1.find((x) => x.id === p1.of.get(n.id))
  return t ? pointInPolygon({ x: n.x, y: n.y }, t.polygon) : false
})
assert(inOwn.length === interleaved.length, `[5] 全部 ${interleaved.length} 个节点落在各自领土内（实际 ${inOwn.length}）`)

console.log('\n[R3-b2] 退化与边界情形')
// 单分区
const single: GraphNode[] = [N('s', null, 0, 0, '唯一'), N('s2', 's', 30, 20, '子')]
const p2 = assignPartitions(single)
const t2 = computeTerritories(single, p2.partitions, p2.of, { cell: 10 })
assert(t2.length === 1, '[6] 单分区也能产出领土')
assert(t2[0]!.polygon.length >= 3, '[6] 单分区领土有效')

// 空输入
assert(computeTerritories([], [], new Map(), {}).length === 0, '[7] 空节点 → 空领土')

// 三点共线分区（凸包退化为 2 点，但领土仍应是有效多边形）
const collinear: GraphNode[] = [
  N('m', null, 0, 0, '数学'),
  N('a', 'm', 30, 0, '代数'),
  N('e', 'a', 60, 0, '方程'),
  N('cs', null, 0, 60, '计算机'),
  N('ds', 'cs', 30, 60, '数据结构'),
  N('sr', 'ds', 60, 60, '排序'),
]
const p3 = assignPartitions(collinear)
const t3 = computeTerritories(collinear, p3.partitions, p3.of, { cell: 10 })
assert(t3.length === 2, `[8] 共线分区也能各自产出领土（实际 ${t3.length}）`)
assert(t3.every((t) => t.polygon.length >= 3), '[8] 共线情形下领土仍是有效多边形')

console.log('\n[R3-b2] 标题锚点')
assert(
  t1.every((t) => t.labelY <= Math.max(...t.polygon.map((p) => p.y)) + 1e-9),
  '[9] 标题锚点 y 不超出领土底部',
)
assert(
  t1.every((t) => t.labelX >= Math.min(...t.polygon.map((p) => p.x)) - 1e-9),
  '[9] 标题锚点 x 在领土横向范围内',
)

console.log('\n[R3-b2] 层级化：领土像城市一样逐级细分')
// 三层场景：计算机 → (操作系统 | 计算机网络) → (进程管理 | 数据链路层)
// 坐标刻意避开格点整数倍（cell=10），保证采样点不落在多边形边界上
const hier: GraphNode[] = [
  N('cs', null, 5, 85, '计算机'),
  N('os', 'cs', -95, 5, '操作系统'),
  N('pm', 'os', -125, -35, '进程管理'),
  N('p1', 'pm', -145, -55, 'p1'),
  N('p2', 'pm', -115, -65, 'p2'),
  N('p3', 'pm', -135, -25, 'p3'),
  N('p4', 'pm', -105, -45, 'p4'),
  N('fs', 'os', -35, -45, '文件系统'), // 单节点子树：应被 minMembers 过滤
  N('net', 'cs', 95, 5, '计算机网络'),
  N('dl', 'net', 125, -35, '数据链路层'),
  N('n1', 'dl', 105, -55, 'n1'),
  N('n2', 'dl', 145, -65, 'n2'),
  N('n3', 'dl', 125, -25, 'n3'),
  N('n4', 'dl', 155, -45, 'n4'),
]
const lv = buildPartitionLevels(hier)
assert(lv.length === 3, `[H1] 层级数 = 3（实际 ${lv.length}）`)
assert(
  lv[0]!.partitions.length === 1 && lv[0]!.partitions[0]!.title === '计算机',
  '[H1] 层 1 = 顶层分区「计算机」',
)
assert(
  lv[1]!.partitions.map((p) => p.title).sort().join(',') === '操作系统,计算机网络',
  `[H1] 层 2 = 操作系统/计算机网络（实际 ${lv[1]!.partitions.map((p) => p.title).join('/')}）`,
)
assert(
  lv[2]!.partitions.map((p) => p.title).sort().join(',') === '数据链路层,进程管理',
  `[H1] 层 3 = 进程管理/数据链路层（实际 ${lv[2]!.partitions.map((p) => p.title).join('/')}）`,
)

const hierPolys = computeTerritoryHierarchy(hier, lv, { cell: 10 })
assert(hierPolys.length === lv.length, '[H2] 层级领土与输入层一一对应')
assert(
  hierPolys.map((ts) => ts.length).join(',') === '1,2,2',
  `[H2] 各层领土数 = 1,2,2（实际 ${hierPolys.map((ts) => ts.length).join(',')}）`,
)

// 子层领土必须落在父层领土内部（采样：在子层包围盒内取半格偏移点）
function outsideParentRatio(child: Point[], parent: Point[], step = 5): number {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of child) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  let bad = 0
  let total = 0
  for (let y = minY + step / 2; y < maxY; y += step) {
    for (let x = minX + step / 2; x < maxX; x += step) {
      total++
      if (pointInPolygon({ x, y }, child) && !pointInPolygon({ x, y }, parent)) bad++
    }
  }
  return total === 0 ? 0 : bad / total
}
{
  const t1 = hierPolys[0]![0]!
  let worstNested = 0
  for (const t2 of hierPolys[1]!) worstNested = Math.max(worstNested, outsideParentRatio(t2.polygon, t1.polygon))
  assert(worstNested < 0.005, `[H3] 层 2 领土全部嵌套于层 1 内（越界采样 ${(worstNested * 100).toFixed(3)}%）`)
  // 层 3 ⊂ 层 2：进程管理 ⊂ 操作系统，数据链路层 ⊂ 计算机网络
  const parentOf = (title: string): Point[] => {
    const info = lv[2]!.partitions.find((p) => p.title === title)!
    const pid2 = lv[1]!.of.get(info.memberIds[0]!)!
    return hierPolys[1]!.find((t) => t.id === pid2)!.polygon
  }
  const pm = hierPolys[2]!.find((t) => t.id === 'pm')!
  const dl = hierPolys[2]!.find((t) => t.id === 'dl')!
  const rPm = outsideParentRatio(pm.polygon, parentOf('进程管理'))
  const rDl = outsideParentRatio(dl.polygon, parentOf('数据链路层'))
  assert(rPm < 0.005 && rDl < 0.005, `[H3] 层 3 领土嵌套于所属层 2 内（${(rPm * 100).toFixed(2)}% / ${(rDl * 100).toFixed(2)}%）`)
}

// 同层仍互不重叠
{
  const [a, b] = hierPolys[1]!
  assert(overlapRatio(a!.polygon, b!.polygon, { minX: -200, minY: -120, maxX: 200, maxY: 120 }, 4) < 0.005, '[H4] 层 2 两块领土互不重叠')
}

// minMembers 过滤：单节点子树（文件系统）与根枢纽不出现在深层领土里
{
  const ids2 = hierPolys[1]!.map((t) => t.id)
  const ids3 = hierPolys[2]!.map((t) => t.id)
  assert(!ids2.includes('cs') && !ids2.includes('计算机'), '[H5] 根枢纽不产出层 2 领土')
  assert(!ids3.includes('fs') && !ids3.includes('os') && !ids3.includes('net'), '[H5] 小分区/浅祖先不产出层 3 领土')
}

// 成员落在自己分区的领土内（逐层检查已列出的分区）
{
  let allIn = true
  lv.forEach((level, li) => {
    for (const part of level.partitions) {
      const t = hierPolys[li]!.find((x) => x.id === part.id)
      if (!t) continue
      for (const mid of part.memberIds) {
        const n = hier.find((x) => x.id === mid)!
        if (!pointInPolygon({ x: n.x, y: n.y }, t.polygon)) allIn = false
      }
    }
  })
  assert(allIn, '[H6] 各层分区的全部成员都落在该层自己的领土内')
}

console.log('\n[R3-b4b] 尺寸驱动按块揭示（取代旧 territoryAlphaForLevel 绝对 zoom 分档）')
// 旧分档 API（territoryAlphaForLevel/activeTerritoryLevel）已删除：
// 同层各块世界尺寸可差 20 倍，绝对 zoom 门槛必然顾此失彼。
// R3-b4b 定版：某块的子块是否浮现只看**这块自己**的屏幕短边，门槛随深度 +60px。
{
  const { childRevealProgress, revealThresholdFor, REVEAL_FADE_PX } = await import(
    '../../packages/graph-engine/src/index.js'
  )

  // [H7] 门槛随父块层级递增：同样 300px 屏幕短边，层 1 块的子块已全浮现、
  //      层 2 块的子块正在浮现、层 3 块的子块尚未开始（T1=280/T2=340/T3=400）。
  {
    const a1 = childRevealProgress(300, 1)
    const a2 = childRevealProgress(300, 2)
    const a3 = childRevealProgress(300, 3)
    assert(
      a1 === 1 && a2 > 0 && a2 < 1 && a3 === 0,
      `[H7] 同尺寸块深层门槛更高：L1=${a1.toFixed(2)} L2=${a2.toFixed(2)} L3=${a3.toFixed(2)}`,
    )
  }

  // [H7] 真实层级上的「中间档」存在性：计算机（层 1 块）比操作系统（层 2 块）大。
  //      在「计算机的子块刚好全部浮现」的屏幕状态下，操作系统自己的子块
  //      尚未开始浮现——「看到操作系统/计算机网络，但还没细分」的中间档真实存在。
  //      块尺寸用现行 terrain 独立斑块模型测：旧 territory 网格模型对小块
  //      有最小尺寸兜底（本例 os 与 cs 同为 190），不反映真实揭示行为。
  {
    const { computeTerrainHierarchy } = await import('../../packages/graph-engine/src/index.js')
    const bboxShort = (poly: Point[]): number => {
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      for (const p of poly) {
        x0 = Math.min(x0, p.x)
        y0 = Math.min(y0, p.y)
        x1 = Math.max(x1, p.x)
        y1 = Math.max(y1, p.y)
      }
      return Math.min(x1 - x0, y1 - y0)
    }
    const terrPolys = computeTerrainHierarchy(
      hier,
      lv.map((l) => ({ partitions: l.partitions, of: l.of })),
    )
    const csId = lv[0]!.partitions[0]!.id
    const csShort = bboxShort(terrPolys[0]!.find((t) => t.id === csId)!.polygon)
    const osShort = bboxShort(terrPolys[1]!.find((t) => t.id === 'os')!.polygon)
    assert(
      csShort > osShort * 1.3,
      `[H7] 层级块尺寸随深度收缩（计算机 ${csShort.toFixed(0)} > 操作系统 ${osShort.toFixed(0)}×1.3）`,
    )
    // zoom*：计算机块屏幕短边刚好达到 T(1)，其子块（操作系统/计算机网络）全浮现
    const zStar = revealThresholdFor(1) / csShort
    const osScreen = osShort * zStar
    const osRevealed = childRevealProgress(csShort * zStar, 1)
    const pmStarted = childRevealProgress(osScreen, 2)
    assert(
      osRevealed === 1 && pmStarted === 0,
      `[H7] 中间档存在：计算机子块全浮现时操作系统块屏上 ${osScreen.toFixed(0)}px < T(2)-${REVEAL_FADE_PX}，进程管理/数据链路层尚未浮现`,
    )
  }
}

console.log('\n[R3-b4b] minMembers=1：分区全部直接子内容成块（单成员叶子成块、容器不鬼影重现）')
{
  const lv1 = buildPartitionLevels(hier, { minMembers: 1 })
  // fs（文件系统，单成员叶子）在 L3 成块；os/net/cs 链不够深，结构性不产出
  const ids3 = lv1[2]!.partitions.map((p) => p.id)
  assert(
    ids3.includes('fs') && ids3.includes('pm') && ids3.includes('dl'),
    `[H8] minMembers=1 时 L3 = 进程管理/文件系统/数据链路层（实际 ${lv1[2]!.partitions.map((p) => p.title).join('/')}）`,
  )
  assert(
    !ids3.includes('os') && !ids3.includes('net') && !ids3.includes('cs'),
    `[H8] 浅层容器不以「单成员鬼影」重现于深层（L3 无 os/net/cs）`,
  )
  assert(lv1[2]!.of.get('os') === undefined, '[H8] 链不够深的节点不进入深层归属映射（of 无 os）')
  // L3 成员恰好 = 全体节点 - 3 个链不够深的容器（cs/os/net）
  const total3 = [...lv1[2]!.of.keys()].length
  assert(total3 === hier.length - 3, `[H8] L3 归属映射覆盖 ${total3}/${hier.length} 节点（差额 = cs/os/net 三容器）`)
  // 单成员分区的成员就是它自己
  const fs = lv1[2]!.partitions.find((p) => p.id === 'fs')!
  assert(fs.memberIds.length === 1 && fs.memberIds[0] === 'fs', '[H8] 单成员叶子分区的成员 = 自身')
}

console.log('\n[R3-b4c] 最深容器层：原子节点门控挂「仍能按树拆分」的最深层')
{
  // hier 树：cs→os→pm→p1..p4 / net→dl→n1..n4，fs 单叶子。最深容器 = pm/dl（depth 2 → 层 3）。
  // 层 4 全是 p1..p4/n1..n4 单成员叶子块——不能再拆，不该用其尺寸做揭示门控。
  const lvDeep = buildPartitionLevels(hier, { minMembers: 1, maxLevels: 8 })
  assert(
    lvDeep.length === 4,
    `[H9] maxLevels=8 时层级到叶子层为止（层级数 ${lvDeep.length} = 4：层 5 无 depth-4 节点即停）`,
  )
  assert(
    deepestContainerLevel(lvDeep) === 3,
    `[H9] maxLevels=8 时最深容器层 = 3（实际 ${deepestContainerLevel(lvDeep)}；层 4 全是单成员叶子块）`,
  )
  // 默认 maxLevels=4 的 minMembers=1 层级同样判定为 3（截断不影响容器层判定）
  assert(
    deepestContainerLevel(buildPartitionLevels(hier, { minMembers: 1 })) === 3,
    '[H9] 默认 maxLevels 下最深容器层同为 3（截断不改变判定）',
  )
  // 默认 minMembers=3（fs 被滤）：pm/dl 仍多成员 → 3
  assert(
    deepestContainerLevel(lv) === 3,
    '[H9] 默认 minMembers=3 下最深容器层 = 3（pm/dl 未被滤且多成员）',
  )
  // 浅树：根 + 一批叶子 → 无深层容器，返回 1
  const shallow = [N('r', null, 0, 0, '根'), N('a', 'r', -10, -10), N('b', 'r', 10, -10)]
  assert(
    deepestContainerLevel(buildPartitionLevels(shallow, { minMembers: 1 })) === 1,
    '[H9] 浅树（根+叶子）最深容器层 = 1',
  )
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
