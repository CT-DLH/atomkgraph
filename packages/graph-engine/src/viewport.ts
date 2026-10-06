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

/** 把 x 从 [a,b] 线性映射到 [0,1]，并夹到边界。 */
export function ramp(x: number, a: number, b: number): number {
  if (b === a) return x < a ? 0 : 1
  const t = (x - a) / (b - a)
  return t < 0 ? 0 : t > 1 ? 1 : t
}

/** 平滑插值（smoothstep），让过渡在两端更柔和。 */
export function smoothstep(t: number): number {
  return t * t * (3 - 2 * t)
}

/**
 * 节点半径随缩放的**连续**插值（取代原来「cluster ? 10+… : 6」的硬编码）。
 * 缩得越近节点越大，但设下限避免缩小到看不见；上限避免放大后过大。
 */
export function nodeRadiusForZoom(zoom: number, isCluster = false, memberCount = 0): number {
  const base = isCluster ? 10 + Math.min(14, memberCount) : 6
  // zoom 0.2 → 约 0.55×，zoom 2 → 约 1.25×；两端夹住
  const scale = Math.max(0.55, Math.min(1.35, 0.45 + 0.4 * zoom))
  return base * scale
}

/**
 * 标签透明度随缩放的**连续**渐变（取代「只有 detail 层才显示标签」的硬切）。
 * - overview（<0.3）：完全不显示
 * - domain（0.3~1.5）：由 0 渐显到 1
 * - detail（≥1.5）：恒定 1
 */
export function labelAlphaForZoom(zoom: number): number {
  if (zoom < 0.3) return 0
  if (zoom >= 1.5) return 1
  return smoothstep(ramp(zoom, 0.3, 1.5))
}

/**
 * 分档揭示（R3-b4b）：**尺寸驱动、按块判定**。
 *
 * 演进史（两次踩坑）：
 *  1. 初版用**绝对 zoom** 分档（每层一个固定起点）——同一层里各块的世界尺寸
 *     能差 20 倍（计算机 769 宽、极限 131 宽），固定门槛必然顾此失彼：
 *     实测 zoom 0.74 时计算机在屏上已有 569×589px（超过半屏）却不分裂。
 *  2. 二版改成「该层最大块 × zoom ≥ 阈值」的按层判定——但各层的最大块
 *     全在 计算机 这条重链上（769→523→477→450，尺寸几乎不随深度衰减），
 *     平坦阈值会让全部层级在 zoom 0.4 左右连锁揭穿，原子节点在总览就冒出来，
 *     违背「节点最后出现」。
 *
 * 定版：**按块判定 + 随深度加深的门槛**。
 *  - 某块的子块是否浮现，只看**这块自己**在屏上够不够大（短边 × zoom），
 *    与同层其它块无关——密集处逐级细分、稀疏处保持整块，自适应；
 *  - 门槛随深度递增（每深一层 +STEP px）：越细的划分需要越宽裕的空间才可读，
 *    同时天然保证「原子节点最后出现」；
 *  - 父块在子块浮现时**同步淡出**（同一处只看一层细节），标题随之让位。
 */

/** 子块浮现门槛基准：层 1 的块屏幕短边达到该值（px）即分裂。 */
export const REVEAL_BASE_PX = 220
/** 每深一层，分裂门槛增加的屏幕短边（px）——越细的划分需要越宽裕的空间。 */
export const REVEAL_STEP_PX = 60
/** 浮现/淡出的渐变宽度（按父块屏幕短边计，px）。 */
export const REVEAL_FADE_PX = 60
/**
 * 原子知识点浮现门槛基准：块屏幕短边达到该值（px）才显示节点。
 * 实际门槛取 max(该值, 最深容器层的分裂门槛)，见 showAtomicNodes。
 */
export const NODE_REVEAL_PX = 500
/** 块标题最低可读屏幕短边（px）：低于此值不画标题（画了也读不清）。
 * 28 ≈ 单成员小块（如 文件系统，世界 ~48）在 zoom 0.74 的屏幕短边——
 * R3-b4b 后这类块是「操作系统的子内容」的主要载体，标题允许略溢出块边界。 */
export const LABEL_MIN_BLOCK_PX = 28

/**
 * 「层 parentLevel 的块」其子块浮现所需的最小屏幕短边（px）。
 * 随深度递增：T(1)=280、T(2)=340、T(3)=400……
 */
export function revealThresholdFor(parentLevel: number): number {
  return REVEAL_BASE_PX + REVEAL_STEP_PX * Math.max(1, parentLevel)
}

/**
 * 某块的**子块浮现进度**（0~1）：由这块当前的屏幕短边与它所在层级的门槛决定。
 * ——「不要等铺满屏幕才分裂」：块一够大就分裂，父块同步让位。
 */
export function childRevealProgress(screenShortPx: number, parentLevel: number): number {
  const t = revealThresholdFor(parentLevel)
  return smoothstep(ramp(screenShortPx, t - REVEAL_FADE_PX, t))
}

/** 揭示判据所需的度量：各层**最大块**的世界 bbox 短边（索引 = level-1）。 */
export interface RevealMetrics {
  levelExtent: Array<{ w: number; h: number }>
}

/**
 * 是否显示「原子知识点」：**最深容器层**（仍能按树拆出子块的最深层，
 * 见 partition.ts 的 deepestContainerLevel——R3-b4c）**最大**的块在屏上
 * 足够宽裕时才显示。门槛 = max(NODE_REVEAL_PX, 该层分裂门槛)：
 *  - NODE_REVEAL_PX（500px）：块内要摆得下知识点及其标签；
 *  - 分裂门槛（220+60×depth）：深层门槛更高（如 depth 6 → 580px），
 *    保证最细一层子块**先**全部展开，点不抢先——「先看尽块、再看点」。
 * 语义：块还在分裂阶段时只看到块；最深处内部宽敞到摆得下知识点及其标签，
 * 才把原子知识点画出来——「直到最终的原子知识点才展示节点」。
 */
export function showAtomicNodes(zoom: number, depth: number, metrics?: RevealMetrics): boolean {
  const deepest = Math.max(1, depth)
  if (metrics != null && metrics.levelExtent.length > 0) {
    const e = metrics.levelExtent[deepest - 1]
    if (!e) return false
    const gate = Math.max(NODE_REVEAL_PX, revealThresholdFor(deepest))
    return Math.min(e.w, e.h) * zoom >= gate
  }
  // 无度量兜底：退化为绝对 zoom（极少用到；GraphView 恒传 metrics）
  return zoom >= 1.1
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
