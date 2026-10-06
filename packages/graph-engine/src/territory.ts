// 分区「领土」计算：把世界空间切成互不重叠的格子，每个格子归属「最近节点」所在的分区。
//
// 为什么需要它（R3 视觉增强·第二批）：
//   第一批直接画每个分区的**凸包**，但凸包是凸的——相邻分区的凸包会在两者之间的
//   空隙里互相交叉，视觉上「区域重叠」。用户要求：**区域之间不应重叠，允许接壤**。
//
// 做法（栅格归属 + 边界提取）：
//   1. 以固定步长 cell 把节点包围盒外扩一圈，得到世界坐标网格；
//   2. 每个网格**顶点**（grid point）找最近的节点（整片栅格只算一次）；
//   3. 每个**单位方格**归属其「左上角格点」的分区（保证每格归属唯一）；
//   4. 对每个分区，逐方格检查四条边，外侧邻格不属于本区者为**边界格边**，
//      按逆时针（区域在左）收集成有向边，再沿有向边链接成**闭合环**，
//      取面积最大的环作为该分区领土。
//
// 层级化（「领土像城市一样逐级细分」）：computeTerritoryHierarchy 接收多层
// 分区映射（层 1 = 顶层根，层 2 = 子分支……），各层共用同一张格网，
// 子层领土必然是父层领土的格点子集——嵌套包含由构造保证。
//
// 关键性质：相邻分区共享**同一条格边**——A 的边界格边恰是 B 的边界格边（方向相反），
// 因此两块区域沿边贴合，既不重叠也不留缝（「接壤」）。因为边界由格边拼成，
// 天然支持凹形，且不会像凸包那样侵入邻区。
//
// 纯函数、无副作用，便于单元测试。

import type { GraphNode } from './types.js'
import type { Point, Partition } from './partition.js'

/** 分区领土：一个闭合多边形（世界坐标，可能为凹形）。 */
export interface Territory {
  /** 分区 id */
  id: string
  /** 领土多边形顶点（世界坐标，逆时针，首点不重复） */
  polygon: Point[]
  /** 领土「顶部」锚点（画标题用）：y 最小处取 x 居中 */
  labelX: number
  labelY: number
}

export interface TerritoryOptions {
  /** 网格步长（世界坐标）。越小边界越贴合，顶点数越多。默认随数据规模自适应。 */
  cell?: number
  /** 计算范围在节点包围盒外扩的边距（世界坐标），默认 2 个 cell。 */
  padding?: number
}

/** 一层领土计算的输入：该层分区列表（提取只需 id）+ 节点归属映射。 */
export interface TerritoryLevelInput {
  partitions: Array<{ id: string }>
  /** 节点 id → 该层分区 id */
  of: Map<string, string>
}

/**
 * 计算各分区的领土多边形（互不重叠、允许接壤）——单层便捷入口。
 * 内部走 computeTerritoryHierarchy，语义与旧版完全一致。
 *
 * @param nodes       全量节点（含坐标）
 * @param partitions  分区列表（来自 assignPartitions）
 * @param of          节点 id → 分区 id
 */
export function computeTerritories(
  nodes: GraphNode[],
  partitions: Partition[],
  of: Map<string, string>,
  opts: TerritoryOptions = {},
): Territory[] {
  return computeTerritoryHierarchy(nodes, [{ partitions, of }], opts)[0] ?? []
}

/**
 * 计算多层嵌套领土（「像城市一样逐级细分」）。
 *
 * 关键：**整片栅格只算一次**——每个格点先找「最近节点」，再按各层各自的
 * of 映射把最近节点翻成该层分区。由于同一节点的第 L 层祖先必然是
 * 第 L-1 层祖先的后代（父子包含），任一子层领土都是父层领土的**格点子集**，
 * 嵌套包含关系由构造保证：子区域永远落在父区域内，不会越界。
 *
 * @param nodes  全量节点（含坐标）
 * @param levels 各层输入（来自 buildPartitionLevels，层 1..N）
 * @returns 与 levels 平行的领土数组（result[i] 是第 i 层的领土列表）
 */
export function computeTerritoryHierarchy(
  nodes: GraphNode[],
  levels: TerritoryLevelInput[],
  opts: TerritoryOptions = {},
): Territory[][] {
  const empty = levels.map(() => [] as Territory[])
  if (nodes.length === 0 || levels.length === 0) return empty

  // ---- 包围盒 ----
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const n of nodes) {
    if (n.x < minX) minX = n.x
    if (n.y < minY) minY = n.y
    if (n.x > maxX) maxX = n.x
    if (n.y > maxY) maxY = n.y
  }

  const cell = opts.cell && opts.cell > 0 ? opts.cell : defaultCell(nodes)
  const pad = opts.padding != null ? opts.padding : cell * 2

  const gx0 = minX - pad
  const gy0 = minY - pad
  const gx1 = maxX + pad
  const gy1 = maxY + pad
  // 顶点网格：cols × rows 个格点
  const cols = Math.max(2, Math.ceil((gx1 - gx0) / cell) + 1)
  const rows = Math.max(2, Math.ceil((gy1 - gy0) / cell) + 1)

  // ---- 参与归属计算的节点：至少出现在某一层的 of 里 ----
  const pts: Array<{ x: number; y: number; id: string }> = []
  for (const n of nodes) {
    for (const lv of levels) {
      if (lv.of.has(n.id)) {
        pts.push({ x: n.x, y: n.y, id: n.id })
        break
      }
    }
  }
  if (pts.length === 0) return empty

  // ---- 栅格化一次：每个格点 → 最近节点下标 ----
  const nearest = new Int32Array(cols * rows)
  for (let r = 0; r < rows; r++) {
    const wy = gy0 + r * cell
    for (let c = 0; c < cols; c++) {
      const wx = gx0 + c * cell
      let best = Infinity
      let bestIdx = 0
      for (let k = 0; k < pts.length; k++) {
        const dx = pts[k]!.x - wx
        const dy = pts[k]!.y - wy
        const d2 = dx * dx + dy * dy
        if (d2 < best) {
          best = d2
          bestIdx = k
        }
      }
      nearest[r * cols + c] = bestIdx
    }
  }

  // ---- 逐层提取：同一张格网，只换「节点 → 分区」的翻译 ----
  const result: Territory[][] = []
  for (const lv of levels) {
    if (lv.partitions.length === 0) {
      result.push([])
      continue
    }
    const owner: (string | null)[] = new Array(cols * rows).fill(null)
    if (lv.partitions.length === 1) {
      // 单分区：整片区域归它（无需逐点翻译）
      owner.fill(lv.partitions[0]!.id)
    } else {
      for (let i = 0; i < owner.length; i++) {
        owner[i] = lv.of.get(pts[nearest[i]!]!.id) ?? null
      }
    }
    const territories: Territory[] = []
    for (const part of lv.partitions) {
      const poly = extractOneRegion(owner, cols, rows, gx0, gy0, cell, part.id)
      if (poly.length < 3) continue
      let topY = Infinity
      for (const p of poly) if (p.y < topY) topY = p.y
      const tops = poly.filter((p) => Math.abs(p.y - topY) < 1e-9)
      const labelX = tops.reduce((s, p) => s + p.x, 0) / tops.length
      territories.push({ id: part.id, polygon: poly, labelX, labelY: topY })
    }
    result.push(territories)
  }
  return result
}

/** 默认格步长：长边约切 100 格，兼顾贴合精度与顶点数。 */
function defaultCell(nodes: GraphNode[]): number {
  if (nodes.length <= 1) return 40
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const n of nodes) {
    if (n.x < minX) minX = n.x
    if (n.y < minY) minY = n.y
    if (n.x > maxX) maxX = n.x
    if (n.y > maxY) maxY = n.y
  }
  const span = Math.max(maxX - minX, maxY - minY, 1)
  return Math.max(4, Math.min(60, span / 100))
}

/**
 * 提取某个分区的领土多边形。
 *
 * 算法（**格边链接成环**，保证闭合、支持凹形，且相邻分区严格接壤）：
 *   1. 把「格点归属」转成**单位方格归属**：方格 (ci,cj) 归属其左上角格点的分区。
 *      这样做的好处是每个方格归属唯一，相邻方格共享的格边只在「归属不同」时
 *      才成为边界——于是 A 的边界格边恰好是 B 的边界格边（方向相反），
 *      两块区域沿**同一条格边**贴合：既不重叠，也不留缝（接壤）。
 *   2. 对每个本区方格，检查其四条边：若外侧邻格不属于本区，则该边是边界边。
 *      按**逆时针（区域在左）**方向记为一条有向边 `a -> b`，写入 `next` 映射。
 *   3. 沿 `next` 把有向边首尾相接成**闭合环**。由于每个边界格点最多有一条出边，
 *      链接结果必是若干个简单闭合环（对角相接处自然分裂成多个环）。
 *   4. 取**面积最大**的环作为该分区的领土主体（多数情况下只有一个环）。
 *
 * 关键性质：相邻分区共享同一条格边，因此边界严格贴合，且因边界由格边拼成，
 * 凹形区域同样被正确表达，不会像凸包那样侵入邻区。
 */
function extractOneRegion(
  owner: (string | null)[],
  cols: number,
  rows: number,
  minX: number,
  minY: number,
  cell: number,
  pid: string,
): Point[] {
  // 单位方格：共 (cols-1) × (rows-1)
  const cw = cols - 1
  const ch = rows - 1
  if (cw < 1 || ch < 1) return []

  const own = (c: number, r: number): string | null =>
    c >= 0 && r >= 0 && c < cols && r < rows ? owner[r * cols + c] ?? null : null

  /** 方格 (ci,cj) 归属：取其**左上角格点**的分区。 */
  const cellOwner = (ci: number, cj: number): string | null =>
    ci >= 0 && cj >= 0 && ci < cw && cj < ch ? own(ci, cj) : null
  const isCell = (ci: number, cj: number): boolean => cellOwner(ci, cj) === pid

  // 至少要有 1 个本区方格
  let any = false
  for (let cj = 0; cj < ch && !any; cj++) for (let ci = 0; ci < cw && !any; ci++) if (isCell(ci, cj)) any = true
  if (!any) return []

  const worldOf = (c: number, r: number): Point => ({
    x: minX + c * cell,
    y: minY + r * cell,
  })
  const keyOf = (c: number, r: number): string => c + ',' + r

  // 方格 (ci,cj) 的 4 个角格点，按逆时针：TL -> BL -> BR -> TR（区域在左）
  //   边 0: TL->BL  左边，外邻格 (ci-1, cj)
  //   边 1: BL->BR  下边，外邻格 (ci,   cj+1)
  //   边 2: BR->TR  右边，外邻格 (ci+1, cj)
  //   边 3: TR->TL  上边，外邻格 (ci,   cj-1)
  const NEIGH: Array<[number, number]> = [
    [-1, 0],
    [0, 1],
    [1, 0],
    [0, -1],
  ]
  const cornersOf = (ci: number, cj: number): Array<[number, number]> => [
    [ci, cj], // TL
    [ci, cj + 1], // BL
    [ci + 1, cj + 1], // BR
    [ci + 1, cj], // TR
  ]

  // ---- 收集有向边界边：a -> b ----
  const next = new Map<string, string>()
  for (let cj = 0; cj < ch; cj++) {
    for (let ci = 0; ci < cw; ci++) {
      if (!isCell(ci, cj)) continue
      const cs = cornersOf(ci, cj)
      for (let e = 0; e < 4; e++) {
        const [nx, ny] = NEIGH[e]!
        if (isCell(ci + nx, cj + ny)) continue // 外邻仍属本区 → 内部边，跳过
        next.set(keyOf(cs[e]![0], cs[e]![1]), keyOf(cs[(e + 1) % 4]![0], cs[(e + 1) % 4]![1]))
      }
    }
  }
  if (next.size < 3) return []

  // ---- 沿 next 链接成环，取面积最大者 ----
  const seen = new Set<string>()
  let best: Point[] = []
  let bestArea = -Infinity
  for (const start of next.keys()) {
    if (seen.has(start)) continue
    const ring: Point[] = []
    let cur = start
    for (let i = 0; i <= next.size + 1; i++) {
      ring.push(fromKey(cur, minX, minY, cell))
      seen.add(cur)
      const nx = next.get(cur)
      if (nx == null || nx === start) break
      cur = nx
    }
    const cleaned = simplifyCollinear(ring)
    if (cleaned.length < 3) continue
    const area = Math.abs(signedArea2(cleaned))
    if (area > bestArea) {
      bestArea = area
      best = cleaned
    }
  }
  if (best.length < 3) return []
  // 统一输出为逆时针（世界坐标下 signedArea2 > 0）
  if (signedArea2(best) < 0) best.reverse()
  return best
}

/** 把 "c,r" 键还原为世界坐标点。 */
function fromKey(key: string, minX: number, minY: number, cell: number): Point {
  const i = key.indexOf(',')
  const c = Number(key.slice(0, i))
  const r = Number(key.slice(i + 1))
  return { x: minX + c * cell, y: minY + r * cell }
}

/** 有向面积的两倍（>0 为逆时针）。 */
function signedArea2(poly: Point[]): number {
  let s = 0
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!
    const b = poly[(i + 1) % poly.length]!
    s += a.x * b.y - b.x * a.y
  }
  return s
}

/** 去掉共线中间点（含重复点），减少绘制顶点数。 */
function simplifyCollinear(poly: Point[]): Point[] {
  const dedup: Point[] = []
  for (const p of poly) {
    const last = dedup[dedup.length - 1]
    if (!last || last.x !== p.x || last.y !== p.y) dedup.push(p)
  }
  while (
    dedup.length > 1 &&
    dedup[0]!.x === dedup[dedup.length - 1]!.x &&
    dedup[0]!.y === dedup[dedup.length - 1]!.y
  ) {
    dedup.pop()
  }
  if (dedup.length <= 3) return dedup
  const out: Point[] = []
  for (let i = 0; i < dedup.length; i++) {
    const prev = dedup[(i - 1 + dedup.length) % dedup.length]!
    const cur = dedup[i]!
    const next = dedup[(i + 1) % dedup.length]!
    const cross = (cur.x - prev.x) * (next.y - cur.y) - (cur.y - prev.y) * (next.x - cur.x)
    if (Math.abs(cross) > 1e-9) out.push(cur)
  }
  return out.length >= 3 ? out : dedup
}
