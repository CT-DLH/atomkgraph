// LOD 聚合（纯函数）：按网格把邻近节点聚合成「城市点」，控制绘制数量。
// 计划书模块2：「全貌层将成片节点聚合成城市点，仅显示标签与进度色块」。
//
// R3 地基（父子感知）：聚合**以分区为边界**。
// - 分区 = 按 parent_id 树结构得到的顶层子树（见 partition.ts）。
// - 只有**同一分区**的节点才允许合并进同一个簇；跨分区即使空间上挨着也不合并。
//   原因：R3 要求「父节点必在子节点所在区域内」，把「数学」和「计算机」的节点
//   聚成一团会让分区语义消失——地图上两个不同城区不会因为挨着就变成一个点。
// - 分区归属由上层一次性算好传入（of），避免每帧重复回溯父链。

import type { GraphNode, RenderUnit } from './types.js'
import { assignPartitions, type ParentMap } from './partition.js'

/** 聚合网格大小（世界单位）。越大聚合越狠。 */
export function gridSizeForZoom(zoom: number): number {
  // 缩放越小（看得越远），格子越大、聚合越强
  if (zoom >= 1.5) return 0 // detail 层不聚合
  if (zoom >= 0.3) return 120 / zoom
  return 400 / zoom
}

/** clusterNodes 的可选配置。 */
export interface ClusterOptions {
  /** 单元格内节点数达到该值才聚合成簇，否则保留单点 */
  clusterThreshold?: number
  /**
   * 节点 → 分区 id 的映射（由 assignPartitions 产出）。
   * 提供时启用父子感知：只合并同分区节点。
   * 省略时退化为纯空间聚合（保持旧行为，便于渐进接入）。
   */
  partitionOf?: Map<string, string>
  /**
   * 分区列表（用于给簇打上分区标题）。
   * 提供后簇的 label 会带上分区名，便于「城市」层辨认。
   */
  partitions?: Array<{ id: string; title: string }>
}

/**
 * 把节点聚合为渲染单元。
 * @param nodes 已裁剪的节点
 * @param zoom 当前缩放
 * @param arg 阈值（number，兼容旧签名）或配置对象
 */
export function clusterNodes(
  nodes: GraphNode[],
  zoom: number,
  arg: number | ClusterOptions = 3,
): RenderUnit[] {
  const opts: ClusterOptions = typeof arg === 'number' ? { clusterThreshold: arg } : arg
  const clusterThreshold = opts.clusterThreshold ?? 3
  const partOf = opts.partitionOf
  const titleOf = opts.partitions ? new Map(opts.partitions.map((p) => [p.id, p.title])) : null

  const cell = gridSizeForZoom(zoom)
  if (cell <= 0) {
    return nodes.map(nodeToUnit)
  }

  // 桶键 = 网格坐标 [+ 分区 id]：加入分区维度后，跨分区节点自然落进不同桶
  const buckets = new Map<string, GraphNode[]>()
  for (const n of nodes) {
    const gx = Math.floor(n.x / cell)
    const gy = Math.floor(n.y / cell)
    const pid = partOf?.get(n.id)
    const key = pid ? `${gx},${gy}@${pid}` : `${gx},${gy}`
    const arr = buckets.get(key)
    if (arr) arr.push(n)
    else buckets.set(key, [n])
  }

  const units: RenderUnit[] = []
  for (const members of buckets.values()) {
    // 父子感知下，单点即代表一个分区里的一小撮：仍按阈值决定是否成簇
    if (members.length < clusterThreshold) {
      for (const m of members) units.push(nodeToUnit(m))
      continue
    }
    let sx = 0
    let sy = 0
    let mastery = 0
    for (const m of members) {
      sx += m.x
      sy += m.y
      mastery += m.mastery
    }
    const c = members.length
    const pid = partOf?.get(members[0]!.id)
    const partTitle = pid && titleOf ? titleOf.get(pid) : undefined
    units.push({
      kind: 'cluster',
      id: 'cluster:' + members.map((m) => m.id).sort().join('|'),
      x: sx / c,
      y: sy / c,
      memberIds: members.map((m) => m.id),
      mastery: Math.round(mastery / c),
      label: partTitle ? `${partTitle} · ${c} 项` : `${c} 项`,
    })
  }
  return units
}

/**
 * 便捷入口：一次性算出分区并做父子感知聚合。
 * 上层（GraphView）若不缓存分区，可直接用这个函数。
 */
export function clusterNodesByPartition(
  nodes: GraphNode[],
  zoom: number,
  clusterThreshold = 3,
): { units: RenderUnit[]; partitions: ReturnType<typeof assignPartitions>['partitions'] } {
  const { partitions, of } = assignPartitions(nodes)
  const units = clusterNodes(nodes, zoom, { clusterThreshold, partitionOf: of, partitions })
  return { units, partitions }
}

/** 供上层复用：从节点列表直接得到分区映射。 */
export function partitionMap(nodes: GraphNode[]): ParentMap {
  const m: ParentMap = new Map()
  for (const n of nodes) m.set(n.id, n.parentId ?? null)
  return m
}

function nodeToUnit(n: GraphNode): RenderUnit {
  return {
    kind: 'node',
    id: n.id,
    x: n.x,
    y: n.y,
    memberIds: [],
    mastery: n.mastery,
    label: n.title,
  }
}
