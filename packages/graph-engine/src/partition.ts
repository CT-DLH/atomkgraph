// 图谱分区（R3 地基）：按 parent_id 树结构把节点归到「分区」。
//
// 规划依据（docs/13-功能需求.md R3）：
// - 分区依据：**按 parent_id 树结构**（父节点必在子节点所在区域内）
// - 重叠解决：**聚合式 LOD**（拉近=建筑 / 中距=街区 / 拉远=城市），坐标永不动
//
// 本模块只做「分区归属」这一层，不改变视觉：
// 1. highestAncestor：任一节点向上找它所属的最高层祖先（= 顶层知识树的一个根）
// 2. assignPartitions：把节点映射到分区（root id → 成员）
// 3. partitionOf：单点查询
//
// 为什么需要它：现有 clusterNodes 用「空间网格」聚合，会把**不同子树**的节点
// 混进同一个「城市点」（比如「数学」和「计算机」的相邻节点聚成一团），语义是错的。
// R3 要求「父节点必在子节点所在区域内」——即聚合必须**以分区为边界**，
// 同分区才允许合并。本模块提供这个边界，后续「拆迁 / 撑开 / 块级重排」都以分区为操作单位。

import type { GraphNode } from './types.js'

/** 一个分区（= 顶层知识树的一棵子树）。 */
export interface Partition {
  /** 分区 id = 该子树最高层节点的 id */
  id: string
  /** 分区标题（最高层节点标题） */
  title: string
  /** 成员节点 id（含分区根自身） */
  memberIds: string[]
  /** 成员质心（聚合/视角定位用） */
  cx: number
  cy: number
  /** 成员包围盒（世界坐标） */
  minX: number
  minY: number
  maxX: number
  maxY: number
  /**
   * 成员凸包（世界坐标，逆时针，已闭合处理：首点不重复）。
   * 用于画「城区轮廓」——比质心+半径精准，不会误盖邻近分区。
   * 退化情形：0 个成员 → []；1 个 → 该点；共线 → 两端点。
   */
  hull: Point[]
  /** 凸包「顶部」锚点（画分区标题用）：y 最小的点里取 x 居中者 */
  labelX: number
  labelY: number
}

export interface Point {
  x: number
  y: number
}

/** 节点的父子关系索引（id → parentId），用于向上回溯。 */
export type ParentMap = Map<string, string | null>

/** 由节点列表构建父子索引。 */
export function buildParentMap(nodes: GraphNode[]): ParentMap {
  const m: ParentMap = new Map()
  for (const n of nodes) m.set(n.id, n.parentId ?? null)
  return m
}

/**
 * 向上回溯到该节点所属的最高层祖先（分区根）。
 * - 自环/断裂（父节点不在集合内）视为根，避免死循环。
 * - 用 visited 兜底防御环状 parent（脏数据）。
 */
export function highestAncestor(id: string, parents: ParentMap): string {
  let cur = id
  const seen = new Set<string>([cur])
  for (;;) {
    const p = parents.get(cur)
    if (!p || !parents.has(p) || seen.has(p)) return cur
    seen.add(p)
    cur = p
  }
}

/**
 * 凸包（Andrew's monotone chain，O(n log n)）。
 * 返回逆时针点列，首点**不**重复（便于直接 beginPath 连线）。
 * - 0 点 → []
 * - 1 点 → [该点]
 * - 2 点 → [两点]
 * - 全共线 → [两个端点]（下包/上包各自退化为端点，去重后即两端）
 */
export function convexHull(points: Point[]): Point[] {
  const n = points.length
  if (n <= 1) return points.slice()
  const pts = points.slice().sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x))
  // 去重（同坐标点会让叉积退化，产出重复顶点）
  const uniq: Point[] = []
  for (const p of pts) {
    const last = uniq[uniq.length - 1]
    if (!last || last.x !== p.x || last.y !== p.y) uniq.push(p)
  }
  if (uniq.length <= 2) return uniq

  const cross = (o: Point, a: Point, b: Point): number =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)

  const lower: Point[] = []
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) {
      lower.pop()
    }
    lower.push(p)
  }
  const upper: Point[] = []
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i]!
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) {
      upper.pop()
    }
    upper.push(p)
  }
  // 去掉各自末尾（与另一半的首点重复）
  lower.pop()
  upper.pop()
  const hull = lower.concat(upper)
  if (hull.length >= 3) return hull
  // 全共线：下包/上包都退化成整条链，此时 hull 仍可能含中间点。
  // 直接判「是否所有点共线」，共线则只保留两个端点（保证返回长度恒为 2）。
  const [a, b] = [uniq[0]!, uniq[uniq.length - 1]!]
  const collinear = uniq.every((p) => cross(a, b, p) === 0)
  return collinear ? [a, b] : uniq
}

/**
 * 把节点按 parent_id 归入分区。
 * 返回按成员数降序排序的分区列表（大的先画，小的叠在上面）。
 */
export function assignPartitions(nodes: GraphNode[]): {
  partitions: Partition[]
  /** 节点 id → 分区 id */
  of: Map<string, string>
} {
  const parents = buildParentMap(nodes)
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const groups = new Map<string, GraphNode[]>()

  for (const n of nodes) {
    const rootId = highestAncestor(n.id, parents)
    const arr = groups.get(rootId)
    if (arr) arr.push(n)
    else groups.set(rootId, [n])
  }

  const of = new Map<string, string>()
  const partitions: Partition[] = []
  for (const [rootId, members] of groups) {
    let sx = 0
    let sy = 0
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const m of members) {
      sx += m.x
      sy += m.y
      if (m.x < minX) minX = m.x
      if (m.y < minY) minY = m.y
      if (m.x > maxX) maxX = m.x
      if (m.y > maxY) maxY = m.y
      of.set(m.id, rootId)
    }
    const hull = convexHull(members.map((m) => ({ x: m.x, y: m.y })))
    // 标题锚点：凸包顶点里 y 最小者；多个同高时取 x 居中者
    let labelX = (minX + maxX) / 2
    let labelY = minY
    if (hull.length > 0) {
      const topY = Math.min(...hull.map((p) => p.y))
      const tops = hull.filter((p) => p.y === topY)
      labelX = tops.reduce((s, p) => s + p.x, 0) / tops.length
      labelY = topY
    }
    partitions.push({
      id: rootId,
      title: byId.get(rootId)?.title ?? rootId,
      memberIds: members.map((m) => m.id),
      cx: sx / members.length,
      cy: sy / members.length,
      minX,
      minY,
      maxX,
      maxY,
      hull,
      labelX,
      labelY,
    })
  }
  partitions.sort((a, b) => b.memberIds.length - a.memberIds.length)
  return { partitions, of }
}

/** 单点查询：某节点属于哪个分区（返回分区根 id；节点不存在时返回 null）。 */
export function partitionOf(id: string, parents: ParentMap): string | null {
  return parents.has(id) ? highestAncestor(id, parents) : null
}

/**
 * 分区内的子分组：按「分区内的直接父节点」把成员分堆。
 * 这是「街区」层的素材——一个分区内部再按子树聚一次，
 * 用于 `clusterNodes` 的父子感知聚合（同一分区内才允许合并）。
 */
export function subgroupByParent(nodes: GraphNode[], partitionId: string, parents: ParentMap): Map<string, GraphNode[]> {
  const out = new Map<string, GraphNode[]>()
  for (const n of nodes) {
    if (highestAncestor(n.id, parents) !== partitionId) continue
    // 分组键 = 该节点在分区内的所属子树（顶层子节点）；分区根自身单列
    const key = n.id === partitionId ? partitionId : topChildWithin(n.id, partitionId, parents)
    const arr = out.get(key)
    if (arr) arr.push(n)
    else out.set(key, [n])
  }
  return out
}

/** 找到节点在指定分区内的「顶层子节点」（分区根的直接子节点）。 */
function topChildWithin(id: string, partitionId: string, parents: ParentMap): string {
  let cur = id
  const seen = new Set<string>([cur])
  for (;;) {
    const p = parents.get(cur)
    if (!p || seen.has(p)) return cur
    if (p === partitionId) return cur
    if (!parents.has(p)) return cur
    seen.add(p)
    cur = p
  }
}

// ---------------------------------------------------------------------------
// 层级分区（R3-b2「领土像城市一样逐级细分」）：
//   分区不再只有顶层一层——第 L 层分区 = 节点在知识树上的**第 (L-1) 层祖先**
//   （层 1 = 顶层根「数学 / 计算机」，层 2 = 「操作系统 / 计算机网络」，
//    层 3 = 「进程管理 / 同步互斥」……），像国家→省→市→区一样逐级嵌套。
// ---------------------------------------------------------------------------

/** 节点 id 自身 → 逐层父 → 最高祖先 的链（含自身；防环，链断裂即止）。 */
export function ancestorChain(id: string, parents: ParentMap): string[] {
  const chain = [id]
  const seen = new Set<string>([id])
  let cur = id
  for (;;) {
    const p = parents.get(cur)
    if (!p || !parents.has(p) || seen.has(p)) break
    chain.push(p)
    seen.add(p)
    cur = p
  }
  return chain
}

/** 一个层级分区的静态信息（领土/绘制只需这些）。 */
export interface PartitionLevelInfo {
  /** 分区 id = 该层祖先节点 id */
  id: string
  /** 分区标题 = 该祖先节点标题 */
  title: string
  /** 成员节点 id（含该祖先节点自身） */
  memberIds: string[]
}/** 一层分区：该层所有合格分区的列表 + 节点归属映射。 */
export interface PartitionLevel {
  /** 层级，1 = 顶层根分区 */
  level: number
  partitions: PartitionLevelInfo[]
  /** 节点 id → 该层分区 id（含被 minMembers 过滤掉的小分区） */
  of: Map<string, string>
}

export interface PartitionLevelOptions {
  /** 最多算几层（默认 4：根 → 子分支 → 子子分支 → 再一层）。 */
  maxLevels?: number
  /**
   * 第 2 层起，成员数少于此值的分区不产出（其成员区域由父层领土覆盖）。
   * 层 1（顶层根分区）不受此限制——保持 assignPartitions 的既有语义。
   * 默认 3（与聚合阈值一致）。
   */
  minMembers?: number
}

/**
 * 逐层构建分区（层级化）。
 *
 * - 层 L 的分区 = 深度恰好为 L-1 的节点（其成员 = 该子树全部节点）。
 *   链不够深的节点（祖先数 < L-1，比如根/浅层容器）**不参与本层分组**：
 *   它们已由浅层分区表达，若在此层自成分区会以「单成员鬼影」重现
 *   （R3-b4b 前它们靠 minMembers 过滤兜底，现改为结构上不产出）。
 * - 某层没有任何合格分区时停止（更深层成员单调不减地变少，必然也不合格）。
 */
export function buildPartitionLevels(
  nodes: GraphNode[],
  opts: PartitionLevelOptions = {},
): PartitionLevel[] {
  const maxLevels = Math.max(1, opts.maxLevels ?? 4)
  const minMembers = Math.max(1, opts.minMembers ?? 3)
  const parents = buildParentMap(nodes)
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const chains = new Map<string, string[]>()
  for (const n of nodes) chains.set(n.id, ancestorChain(n.id, parents))

  const levels: PartitionLevel[] = []
  for (let level = 1; level <= maxLevels; level++) {
    const depth = level - 1
    const of = new Map<string, string>()
    const groups = new Map<string, string[]>()
    for (const n of nodes) {
      const chain = chains.get(n.id)!
      const m = chain.length - 1 // 节点自身深度
      if (m < depth) continue // 链不够深：本层不产出（已由浅层分区表达）
      const pid = chain[m - depth]!
      of.set(n.id, pid)
      const arr = groups.get(pid)
      if (arr) arr.push(n.id)
      else groups.set(pid, [n.id])
    }
    const partitions: PartitionLevelInfo[] = []
    for (const [id, ids] of groups) {
      // 层 1 不过滤（与顶层分区语义一致）；深层小分区交给父层覆盖
      if (level > 1 && ids.length < minMembers) continue
      partitions.push({ id, title: byId.get(id)?.title ?? id, memberIds: ids })
    }
    if (partitions.length === 0) break
    levels.push({ level, partitions, of })
  }
  return levels
}

/**
 * 「最深容器层」（R3-b4c）：仍存在多成员分区（memberIds.length > 1，即还能
 * 按树继续拆出子块）的最深层级；无多成员分区时返回 1。
 *
 * 为什么需要它：maxLevels 放开后，最深的层级全部由**单成员叶子块**构成
 * （树的末端，不能再拆）。原子节点揭示的门控若挂在 `levels.length`
 * （最深叶子层）上，就是拿世界尺寸 ~48 的叶子块去够 NODE_REVEAL_PX 的
 * 门槛——永远达不到，节点永不出现。门控必须挂在最深**容器**层：
 * 它的最大块足够宽裕时，其内部才摆得下原子知识点及标签。
 */
export function deepestContainerLevel(levels: PartitionLevel[]): number {
  let deepest = 1
  for (const lv of levels) {
    if (lv.partitions.some((p) => p.memberIds.length > 1)) deepest = lv.level
  }
  return deepest
}
