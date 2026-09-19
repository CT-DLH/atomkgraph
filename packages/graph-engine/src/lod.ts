// LOD 聚合（纯函数）：按网格把邻近节点聚合成「城市点」，控制绘制数量。
// 计划书模块2：「全貌层将成片节点聚合成城市点，仅显示标签与进度色块」。

import type { GraphNode, RenderUnit } from './types.js'

/** 聚合网格大小（世界单位）。越大聚合越狠。 */
export function gridSizeForZoom(zoom: number): number {
  // 缩放越小（看得越远），格子越大、聚合越强
  if (zoom >= 1.5) return 0 // detail 层不聚合
  if (zoom >= 0.3) return 120 / zoom
  return 400 / zoom
}

/**
 * 把节点聚合为渲染单元。
 * @param nodes 已裁剪的节点
 * @param zoom 当前缩放
 * @param clusterThreshold 单元格内节点数达到该值才聚合成簇，否则保留单点
 */
export function clusterNodes(
  nodes: GraphNode[],
  zoom: number,
  clusterThreshold = 3,
): RenderUnit[] {
  const cell = gridSizeForZoom(zoom)
  if (cell <= 0) {
    return nodes.map(nodeToUnit)
  }

  const buckets = new Map<string, GraphNode[]>()
  for (const n of nodes) {
    const gx = Math.floor(n.x / cell)
    const gy = Math.floor(n.y / cell)
    const key = `${gx},${gy}`
    const arr = buckets.get(key)
    if (arr) arr.push(n)
    else buckets.set(key, [n])
  }

  const units: RenderUnit[] = []
  for (const members of buckets.values()) {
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
    units.push({
      kind: 'cluster',
      id: 'cluster:' + members.map((m) => m.id).sort().join('|'),
      x: sx / c,
      y: sy / c,
      memberIds: members.map((m) => m.id),
      mastery: Math.round(mastery / c),
      label: `${c} 项`,
    })
  }
  return units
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
