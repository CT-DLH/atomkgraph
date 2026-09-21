// 学习路径引擎（框架无关纯逻辑）：主线推导 + 两点路径查找
// 依据计划书 5.6「主线 = 连通子图内最长前置链」与模块 2 补充。
// 平局（多条等长链）→ 平行主线，用关键路径子图表示（O(V+E)，不枚举所有链）。

import type { GraphEdge } from './types.js'

function isPrereq(e: GraphEdge): boolean {
  return e.relationType === 'prerequisite'
}

interface PrereqGraph {
  adj: Map<string, string[]>
  radj: Map<string, string[]>
  indeg: Map<string, number>
  validEdges: Array<[string, string]>
}

/** 构建 prerequisite 邻接表/反邻接表/入度（仅两端都在 ids 内、排除自环）。 */
function buildPrereqGraph(nodeIds: string[], edges: GraphEdge[]): PrereqGraph {
  const ids = new Set(nodeIds)
  const adj = new Map<string, string[]>()
  const radj = new Map<string, string[]>()
  const indeg = new Map<string, number>()
  for (const id of nodeIds) {
    adj.set(id, [])
    radj.set(id, [])
    indeg.set(id, 0)
  }
  const validEdges: Array<[string, string]> = []
  for (const e of edges) {
    if (!isPrereq(e)) continue
    if (!ids.has(e.sourceId) || !ids.has(e.targetId)) continue
    if (e.sourceId === e.targetId) continue
    adj.get(e.sourceId)!.push(e.targetId)
    radj.get(e.targetId)!.push(e.sourceId)
    indeg.set(e.targetId, (indeg.get(e.targetId) ?? 0) + 1)
    validEdges.push([e.sourceId, e.targetId])
  }
  return { adj, radj, indeg, validEdges }
}

/**
 * Kahn 拓扑排序（仅 prerequisite 边）。
 * - 入度 0 的节点先入队，逐个出队推进。
 * - 用头指针代替 queue.shift()（后者 O(n) 会退化成 O(n²)）。
 * - 环/孤立节点兜底追加到末尾，保证不丢节点。
 */
export function topoSortPrerequisite(nodeIds: string[], edges: GraphEdge[]): string[] {
  const { adj, indeg } = buildPrereqGraph(nodeIds, edges)
  const queue: string[] = []
  for (const [id, deg] of indeg) if (deg === 0) queue.push(id)
  const order: string[] = []
  const deg = new Map(indeg)
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++] as string
    order.push(cur)
    for (const next of adj.get(cur) ?? []) {
      const nd = (deg.get(next) ?? 1) - 1
      deg.set(next, nd)
      if (nd === 0) queue.push(next)
    }
  }
  const seen = new Set(order)
  for (const id of nodeIds) {
    if (!seen.has(id)) {
      order.push(id)
      seen.add(id)
    }
  }
  return order
}

export interface MainlineEdge {
  from: string
  to: string
}

/** 主线：最长前置链的关键路径子图（可含多条平行主线）。 */
export interface Mainline {
  /** 位于某条最长前置链上的全部节点 */
  nodeIds: string[]
  /** 位于某条最长前置链上的边 */
  edges: MainlineEdge[]
  /** 最长链的节点数（无前置关系时为 0） */
  length: number
}

/**
 * 求连通子图内的主线（最长前置链，平局时合并为平行主线）。
 *
 * 算法：
 *   1. dist[v]  = 到 v 的最长路径边数（正向拓扑 DP）
 *   2. rdist[v] = 从 v 出发的最长路径边数（反向拓扑 DP）
 *   3. L = max(dist)；关键节点满足 dist+rdist==L，关键边满足 dist[u]+1+rdist[v]==L
 * 关键路径子图即「所有最长链」的并集，天然支持平行主线，且 O(V+E) 不枚举路径。
 * 若存在环，环上节点不在拓扑序内，其 dist/rdist 保持 0，被排除在主线外（优雅降级）。
 */
export function computeMainline(nodeIds: string[], edges: GraphEdge[]): Mainline {
  const { adj, radj, indeg } = buildPrereqGraph(nodeIds, edges)

  // 拓扑序
  const queue: string[] = []
  for (const [id, d] of indeg) if (d === 0) queue.push(id)
  const topo: string[] = []
  const deg = new Map(indeg)
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++] as string
    topo.push(cur)
    for (const nx of adj.get(cur) ?? []) {
      const nd = (deg.get(nx) ?? 1) - 1
      deg.set(nx, nd)
      if (nd === 0) queue.push(nx)
    }
  }

  // 正向最长距离
  const dist = new Map<string, number>()
  for (const id of nodeIds) dist.set(id, 0)
  for (const u of topo) {
    const du = dist.get(u) ?? 0
    for (const v of adj.get(u) ?? []) {
      if (du + 1 > (dist.get(v) ?? 0)) dist.set(v, du + 1)
    }
  }

  // 反向最长距离
  const rdist = new Map<string, number>()
  for (const id of nodeIds) rdist.set(id, 0)
  for (let i = topo.length - 1; i >= 0; i--) {
    const u = topo[i] as string
    const ru = rdist.get(u) ?? 0
    for (const p of radj.get(u) ?? []) {
      if (ru + 1 > (rdist.get(p) ?? 0)) rdist.set(p, ru + 1)
    }
  }

  // 最长链边数 L
  let L = 0
  for (const d of dist.values()) if (d > L) L = d
  if (L === 0) return { nodeIds: [], edges: [], length: 0 }

  // 关键节点 / 关键边
  const mNodes: string[] = []
  for (const id of nodeIds) {
    if ((dist.get(id) ?? 0) + (rdist.get(id) ?? 0) === L) mNodes.push(id)
  }
  const mEdges: MainlineEdge[] = []
  for (const [u, v] of buildPrereqGraph(nodeIds, edges).validEdges) {
    if ((dist.get(u) ?? 0) + 1 + (rdist.get(v) ?? 0) === L) mEdges.push({ from: u, to: v })
  }

  return { nodeIds: mNodes, edges: mEdges, length: L + 1 }
}

/**
 * 从主线 DAG 中提取一条代表性线性链（用于简单场景 / 单链 Tour）。
 * 若存在平行主线，只返回其中一条（沿关键边贪心取第一条）。
 */
export function mainlineToChain(mainline: Mainline): string[] {
  if (mainline.nodeIds.length === 0) return []
  const outAdj = new Map<string, string[]>()
  const indeg = new Map<string, number>()
  for (const id of mainline.nodeIds) {
    outAdj.set(id, [])
    indeg.set(id, 0)
  }
  for (const e of mainline.edges) {
    outAdj.get(e.from)!.push(e.to)
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1)
  }
  let start: string | null = null
  for (const [id, d] of indeg) if (d === 0) { start = id; break }
  if (start === null) return []
  const chain: string[] = []
  let cur: string | null = start
  const guard = new Set<string>()
  while (cur !== null && !guard.has(cur)) {
    guard.add(cur)
    chain.push(cur)
    const nexts: string[] = outAdj.get(cur) ?? []
    const next: string | null = nexts.length > 0 ? nexts[0]! : null
    cur = next
  }
  return chain
}

/**
 * BFS 求两点间最短依赖路径（可穿反向边）。
 * @returns 节点序列（含起点终点）；不可达返回空数组；起点=终点返回单元素。
 */
export function shortestPath(fromId: string, toId: string, edges: GraphEdge[]): string[] {
  if (fromId === toId) return [fromId]
  const adj = new Map<string, string[]>()
  const add = (a: string, b: string) => {
    const arr = adj.get(a)
    if (arr) arr.push(b)
    else adj.set(a, [b])
  }
  for (const e of edges) {
    add(e.sourceId, e.targetId)
    add(e.targetId, e.sourceId)
  }
  const visited = new Set<string>([fromId])
  const prev = new Map<string, string>()
  const queue: string[] = [fromId]
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++] as string
    if (cur === toId) break
    for (const nx of adj.get(cur) ?? []) {
      if (visited.has(nx)) continue
      visited.add(nx)
      prev.set(nx, cur)
      queue.push(nx)
    }
  }
  if (!visited.has(toId)) return []
  const path: string[] = []
  let cur: string | undefined = toId
  while (cur) {
    path.unshift(cur)
    cur = prev.get(cur)
  }
  return path
}
