// 固定位置增量布局（计划书模块2）
// 节点创建时分配固定位置并永久保持；新增节点在父节点周边空地落位。
//
// 性能：使用空间网格索引，避免 O(n²) 全量距离比较。
// 网格单元大小 = MIN_DIST，探测候选点时只检查邻近 3x3 个格子。

import type { Knowledge } from '@atomkgraph/shared'

export interface Point {
  x: number
  y: number
}

export interface PositionedNode {
  knowledge_id: string
  parent_id: string | null
  pos_x: number
  pos_y: number
  /** R10：未归档的孤立点。与「顶层根」（parent_id 为空但 is_orphan=false）区分。 */
  is_orphan?: boolean
}

const RING_STEP = 90
const MIN_DIST = 55
const CELL = MIN_DIST

export function dist(a: Point, b: Point): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return Math.sqrt(dx * dx + dy * dy)
}

/** 空间网格索引：key = "gx,gy"，value = 该格内所有点 */
export class SpatialGrid {
  private cells = new Map<string, Point[]>()

  private key(gx: number, gy: number): string {
    return `${gx},${gy}`
  }

  add(p: Point): void {
    const gx = Math.floor(p.x / CELL)
    const gy = Math.floor(p.y / CELL)
    const k = this.key(gx, gy)
    const arr = this.cells.get(k)
    if (arr) arr.push(p)
    else this.cells.set(k, [p])
  }

  /** 检查点 p 是否与已有节点冲突（仅检查邻近 3x3 格） */
  collides(p: Point, minDist = MIN_DIST): boolean {
    const gx = Math.floor(p.x / CELL)
    const gy = Math.floor(p.y / CELL)
    const md2 = minDist * minDist
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const arr = this.cells.get(this.key(gx + dx, gy + dy))
        if (!arr) continue
        for (const q of arr) {
          const ddx = p.x - q.x
          const ddy = p.y - q.y
          if (ddx * ddx + ddy * ddy < md2) return true
        }
      }
    }
    return false
  }
}

// 黄金角（约 137.5°），用于螺旋均匀采样
const GOLDEN_ANGLE = 2.399963229728653
// 每个节点最多尝试的候选点数量（固定上限 → O(1) 摊销）
const MAX_ATTEMPTS = 48

/** 为新节点分配位置：以父节点为中心做黄金角螺旋采样，取首个无冲突点。
 *  无父节点（顶级）则以原点为中心。
 *  复杂度：每节点 ≤ MAX_ATTEMPTS 次网格检测，整体 O(n)。
 *  注：螺旋半径按 sqrt 增长以获得近似均匀的面积分布。
 */
export function assignPosition(
  parentId: string | null,
  existing: PositionedNode[],
  grid?: SpatialGrid,
  parentCenter?: Point,
): Point {
  // 优先使用调用方传入的 center（避免 O(n) 查找）；仅在未提供时才查 existing
  let center: Point
  if (parentCenter) {
    center = parentCenter
  } else if (parentId) {
    const parent = existing.find((n) => n.knowledge_id === parentId)
    center = parent ? { x: parent.pos_x, y: parent.pos_y } : { x: 0, y: 0 }
  } else {
    center = { x: 0, y: 0 }
  }
  const g = grid ?? buildGrid(existing)

  // 螺旋采样：r 随 sqrt(k) 增长（面积均匀），角度按黄金角递增（避免规整网格感）
  for (let k = 1; k <= MAX_ATTEMPTS; k++) {
    const radius = RING_STEP * Math.sqrt(k)
    const angle = k * GOLDEN_ANGLE
    const candidate: Point = {
      x: Math.round(center.x + radius * Math.cos(angle)),
      y: Math.round(center.y + radius * Math.sin(angle)),
    }
    if (!g.collides(candidate)) return candidate
  }

  // 兜底：在螺旋终点外侧随机偏移（极少数拥挤场景）
  const fallbackR = RING_STEP * Math.sqrt(MAX_ATTEMPTS + 1)
  const fallbackAngle = (MAX_ATTEMPTS + 1) * GOLDEN_ANGLE + Math.random() * 0.5
  return {
    x: Math.round(center.x + fallbackR * Math.cos(fallbackAngle)),
    y: Math.round(center.y + fallbackR * Math.sin(fallbackAngle)),
  }
}

/** 由已定位节点构建网格 */
export function buildGrid(nodes: PositionedNode[]): SpatialGrid {
  const g = new SpatialGrid()
  for (const n of nodes) g.add({ x: n.pos_x, y: n.pos_y })
  return g
}

/** 孤立点簇的环绕间距（世界单位）——新孤立点落在簇外围，避免与已有孤立点重叠。 */
const ORPHAN_ORBIT = 78

/**
 * 孤立节点（parent_id = null）的落位（R10）。
 *
 * 为什么不能直接用 `assignPosition(null, ...)`：它的中心是**原点**，于是所有
 * 新孤立点都会在 (0,0) 附近反复碰撞、螺旋外推，最终在树旁边散成一圈噪声——
 * 既不成「岛」，又压住了真实根节点的位置。
 *
 * 这里的做法：把**已有孤立节点**当作一个簇，取其质心作为「岛心」，
 * 新孤立点从**簇外围**开始螺旋落位。于是孤立点自然自聚成一个紧凑小簇，
 * 视觉上就是「未归档岛」——与有树区域明确分离。
 *
 * 首个孤立节点（簇还不存在）落在**原点之外的固定方位**，避让 (0,0)：
 * 树的首个根节点默认也从原点起步，两者需要分开。
 */
export function assignOrphanPosition(
  existing: PositionedNode[],
  grid?: SpatialGrid,
  opts?: { angleOffset?: number },
): Point {
  const g = grid ?? buildGrid(existing)
  // 岛内成员 = 已被标记为未归档的孤立点。
  // 注意不能按 `parent_id == null` 筛——那会把「数学 / 计算机」这类顶层根也算进来，
  // 导致岛心漂到树的重心，孤立点反被吸到树中央。
  const members = existing.filter((n) => n.is_orphan === true)

  if (members.length > 0) {
    // 岛心 = 已有孤立点的质心
    let sx = 0
    let sy = 0
    for (const m of members) {
      sx += m.pos_x
      sy += m.pos_y
    }
    const center: Point = { x: sx / members.length, y: sy / members.length }
    // 自簇心向外螺旋（从已有成员数之后继续，避免落回原处）
    for (let k = members.length + 1; k <= members.length + MAX_ATTEMPTS; k++) {
      const radius = ORPHAN_ORBIT * Math.sqrt(k)
      const angle = k * GOLDEN_ANGLE
      const cand: Point = {
        x: Math.round(center.x + radius * Math.cos(angle)),
        y: Math.round(center.y + radius * Math.sin(angle)),
      }
      if (!g.collides(cand)) return cand
    }
    const fb = ORPHAN_ORBIT * Math.sqrt(members.length + MAX_ATTEMPTS + 1)
    const fa = (members.length + MAX_ATTEMPTS) * GOLDEN_ANGLE
    return {
      x: Math.round(center.x + fb * Math.cos(fa)),
      y: Math.round(center.y + fb * Math.sin(fa)),
    }
  }

  // 首个孤立点：摆在原点外围一个固定方位，与树的首根错开
  const a = opts?.angleOffset ?? GOLDEN_ANGLE
  const first: Point = {
    x: Math.round(ORPHAN_ORBIT * Math.cos(a)),
    y: Math.round(ORPHAN_ORBIT * Math.sin(a)),
  }
  if (!g.collides(first)) return first
  for (let k = 1; k <= MAX_ATTEMPTS; k++) {
    const radius = ORPHAN_ORBIT * Math.sqrt(k)
    const angle = k * GOLDEN_ANGLE + a
    const cand: Point = {
      x: Math.round(radius * Math.cos(angle)),
      y: Math.round(radius * Math.sin(angle)),
    }
    if (!g.collides(cand)) return cand
  }
  const fb = ORPHAN_ORBIT * Math.sqrt(MAX_ATTEMPTS + 1)
  return {
    x: Math.round(fb * Math.cos(a)),
    y: Math.round(fb * Math.sin(a)),
  }
}

/** 批量增量布局：按创建顺序为无坐标节点分配，不重排已有节点。
 *  单次遍历 + 增量维护网格，整体 O(n)。
 */
export function incrementalLayout(nodes: Knowledge[]): PositionedNode[] {
  const positioned: PositionedNode[] = []
  const grid = new SpatialGrid()

  for (const n of nodes) {
    const hasPos = n.pos_x !== 0 || n.pos_y !== 0
    if (hasPos) {
      positioned.push({
        knowledge_id: n.knowledge_id,
        parent_id: n.parent_id,
        pos_x: n.pos_x,
        pos_y: n.pos_y,
      })
      grid.add({ x: n.pos_x, y: n.pos_y })
    }
  }

  const byId = new Map(positioned.map((p) => [p.knowledge_id, p]))

  for (const n of nodes) {
    if (byId.has(n.knowledge_id)) continue
    // 父节点若尚未定位（理论上不会，因按创建序），退化为原点
    const parent = n.parent_id ? byId.get(n.parent_id) : undefined
    const center: Point = parent ? { x: parent.pos_x, y: parent.pos_y } : { x: 0, y: 0 }
    const pos = assignPosition(n.parent_id, positioned, grid, center)
    const p: PositionedNode = {
      knowledge_id: n.knowledge_id,
      parent_id: n.parent_id,
      pos_x: pos.x,
      pos_y: pos.y,
    }
    positioned.push(p)
    byId.set(n.knowledge_id, p)
    grid.add(pos)
  }

  return positioned
}
