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
