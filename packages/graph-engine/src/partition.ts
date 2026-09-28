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
    for (const m of members) {
      sx += m.x
      sy += m.y
      of.set(m.id, rootId)
    }
    partitions.push({
      id: rootId,
      title: byId.get(rootId)?.title ?? rootId,
      memberIds: members.map((m) => m.id),
      cx: sx / members.length,
      cy: sy / members.length,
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
