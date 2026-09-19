// 视口变换 + 视口裁剪（纯函数，无副作用，便于测试）
// 计划书模块2：「视口裁剪」保证大数据量下只绘制可见元素。

import type { GraphNode, Viewport, Size, LodLevel } from './types.js'

export const MIN_ZOOM = 0.05
export const MAX_ZOOM = 8

/** 世界坐标 → 屏幕坐标 */
export function worldToScreen(
  wx: number,
  wy: number,
  vp: Viewport,
  size: Size,
): { x: number; y: number } {
  return {
    x: (wx - vp.cx) * vp.zoom + size.width / 2,
    y: (wy - vp.cy) * vp.zoom + size.height / 2,
  }
}

/** 屏幕坐标 → 世界坐标 */
export function screenToWorld(
  sx: number,
  sy: number,
  vp: Viewport,
  size: Size,
): { x: number; y: number } {
  return {
    x: (sx - size.width / 2) / vp.zoom + vp.cx,
    y: (sy - size.height / 2) / vp.zoom + vp.cy,
  }
}

/** 当前视口对应的世界坐标矩形（用于裁剪） */
export function visibleWorldRect(
  vp: Viewport,
  size: Size,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const halfW = size.width / 2 / vp.zoom
  const halfH = size.height / 2 / vp.zoom
  return {
    minX: vp.cx - halfW,
    minY: vp.cy - halfH,
    maxX: vp.cx + halfW,
    maxY: vp.cy + halfH,
  }
}

/** 裁剪：只返回视口矩形内（含边距）的节点。 */
export function cullNodes(
  nodes: GraphNode[],
  vp: Viewport,
  size: Size,
  margin = 0,
): GraphNode[] {
  const r = visibleWorldRect(vp, size)
  return nodes.filter(
    (n) =>
      n.x >= r.minX - margin &&
      n.x <= r.maxX + margin &&
      n.y >= r.minY - margin &&
      n.y <= r.maxY + margin,
  )
}

/** 按缩放决定 LOD 层级：拉远看全貌，拉近看细节。 */
export function lodForZoom(zoom: number): LodLevel {
  if (zoom < 0.3) return 'overview'
  if (zoom < 1.5) return 'domain'
  return 'detail'
}

/** 缩放（以屏幕某点为锚点，保持该点世界坐标不变）。 */
export function zoomAt(
  vp: Viewport,
  size: Size,
  screenX: number,
  screenY: number,
  factor: number,
): Viewport {
  const newZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, vp.zoom * factor))
  const before = screenToWorld(screenX, screenY, vp, size)
  // 调整中心使锚点世界坐标在缩放后仍映射到同一屏幕点
  const cx = before.x - (screenX - size.width / 2) / newZoom
  const cy = before.y - (screenY - size.height / 2) / newZoom
  return { cx, cy, zoom: newZoom }
}
