// 语义噪声地形（R3-b3「像 Minecraft 一样生成知识地图」Phase 1 · L2）。
//
// R3-b4 改造：从「严格接壤的拼图」到「彼此独立的有机斑块」。
//   旧模型：整片平面按最近节点瓜分，相邻分区共享格边 → 严丝合缝、无空隙。
//   新模型：**每个分区只在自己成员的范围内成块**——
//     1. 只对本分区成员的膨胀包围盒栅格化（不瓜分整平面）；
//     2. 域扭曲（domain warp）：格点被噪声推挤后再找最近成员，边界形状不规则；
//     3. 成员以外的区域**向内收缩 gap**（形态学腐蚀）：
//        - gap = 0 → 边界正好落在「到最近成员 = 到最近外块成员」处（Voronoi 边界）；
//        - gap > 0 → 边界整体内缩，块与块之间留出宽 ≈2·gap 的「海面」。
//     于是块与块互不相交、彼此留白，像海上的岛 / 地图上的国家。
//
//   确定性：所有噪声由 seed 派生（mulberry32 → Simplex 置换表）；
//   结构不变则输出逐位一致（无物理迭代、无时间因子）。
//
// 纯函数、无副作用，便于单元测试。

import type { GraphNode } from './types.js'
import type { Point } from './partition.js'
import type { Territory } from './territory.js'

export interface TerrainOptions {
  /** 噪声种子（确定性），默认 20260929 */
  seed?: number
  /** 网格步长（世界坐标）。默认随数据规模自适应。 */
  cell?: number
  /** 计算范围在节点包围盒外扩的边距（世界坐标），默认 2 个 cell。 */
  padding?: number
  /** 采样位移幅度（×cell）。越大区域形状越不规则。默认 0.55。 */
  warp?: number
  /** 边界抖动幅度（×cell）。越大边界越蜿蜒。默认 0.3。 */
  jitter?: number
  /** 边界采样密度：每 cell/subdivide 世界单位一个采样点，默认 4。 */
  subdivide?: number
  /** Chaikin 圆角轮数，默认 2。 */
  smooth?: number
  /**
   * 块间空隙（世界单位）：成员以外、距外块成员不足约 gap 的格子被挖掉，
   * 于是相邻块之间形成宽 ≈ 2·gap 的留白。gap=0 时退化为「恰好相接不重叠」。
   * 默认 = 0.45·spacing（≈ 0.45×节点间距）：太小时「海面」被抖动糊住看不出，
   * 太大则块被啃得太瘦；0.45 时块间留白约 0.9×spacing，肉眼可辨。
   */
  gap?: number
}

/** 一层地形领土计算的输入：该层分区列表 + 节点归属映射（与 territory 层输入同构）。 */
export interface TerrainLevelInput {
  partitions: Array<{ id: string; title?: string }>
  /** 节点 id → 该层分区 id */
  of: Map<string, string>
}

// ---------------------------------------------------------------- 噪声基建

/** mulberry32：确定性 PRNG，用于打乱 Simplex 置换表。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const F2 = 0.5 * (Math.sqrt(3) - 1)
const G2 = (3 - Math.sqrt(3)) / 6
const GRAD: number[][] = [
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
]

/** 2D Simplex 噪声（Gustavson 式），输出约 [-1,1]。 */
export class Simplex {
  private perm: Uint8Array
  constructor(seed: number) {
    const rnd = mulberry32(seed)
    const p = new Uint8Array(256)
    for (let i = 0; i < 256; i++) p[i] = i
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      const t = p[i]!
      p[i] = p[j]!
      p[j] = t
    }
    this.perm = new Uint8Array(512)
    for (let i = 0; i < 512; i++) this.perm[i] = p[i & 255]!
  }
  noise(xin: number, yin: number): number {
    const perm = this.perm
    const s = (xin + yin) * F2
    const i = Math.floor(xin + s)
    const j = Math.floor(yin + s)
    const t = (i + j) * G2
    const x0 = xin - (i - t)
    const y0 = yin - (j - t)
    const i1 = x0 > y0 ? 1 : 0
    const j1 = x0 > y0 ? 0 : 1
    const x1 = x0 - i1 + G2
    const y1 = y0 - j1 + G2
    const x2 = x0 - 1 + 2 * G2
    const y2 = y0 - 1 + 2 * G2
    const ii = i & 255
    const jj = j & 255
    let n = 0
    let t0 = 0.5 - x0 * x0 - y0 * y0
    if (t0 > 0) {
      const g = GRAD[perm[ii + perm[jj]!]! & 7]!
      t0 *= t0
      n += t0 * t0 * (g[0]! * x0 + g[1]! * y0)
    }
    let t1 = 0.5 - x1 * x1 - y1 * y1
    if (t1 > 0) {
      const g = GRAD[perm[ii + i1 + perm[jj + j1]!]! & 7]!
      t1 *= t1
      n += t1 * t1 * (g[0]! * x1 + g[1]! * y1)
    }
    let t2 = 0.5 - x2 * x2 - y2 * y2
    if (t2 > 0) {
      const g = GRAD[perm[ii + 1 + perm[jj + 1]!]! & 7]!
      t2 *= t2
      n += t2 * t2 * (g[0]! * x2 + g[1]! * y2)
    }
    return 70 * n
  }
}

/** fBm：多倍频叠加，归一回约 [-1,1]。 */
export function fbm(nz: Simplex, x: number, y: number, octaves: number): number {
  let amp = 1
  let freq = 1
  let sum = 0
  let norm = 0
  for (let o = 0; o < octaves; o++) {
    sum += amp * nz.noise(x * freq, y * freq)
    norm += amp
    amp *= 0.5
    freq *= 2
  }
  return sum / norm
}

// ---------------------------------------------------------------- 主入口

/**
 * 计算多层有机斑块领土（语义噪声地形版）。
 *
 * 输入输出形态与 territory.ts 一致（Territory[]：世界坐标多边形 + 标题锚点），
 * GraphView 可无缝替换。差别在于**块与块不再接壤**：
 *   - 每个分区只在自己成员的膨胀范围内成块（不瓜分整平面）；
 *   - 栅格化时采样点先经 domain warp（区域形状不规则）；
 *   - 成员以外区域按 gap 向内收缩 → 块间留白（海面）；
 *   - 边界经「细分 → 抖动 → Chaikin」长成有机曲线。
 * 各层**独立**计算（不再跨层联合锚点）：因为块间已留白，父子块自然不相交，
 * 无需再追求逐位重合的共享海岸线。
 */
export function computeTerrainHierarchy(
  nodes: GraphNode[],
  levels: TerrainLevelInput[],
  opts: TerrainOptions = {},
): Territory[][] {
  const empty = levels.map(() => [] as Territory[])
  if (nodes.length === 0 || levels.length === 0) return empty

  const spacing = defaultSpacing(nodes)
  const cell = opts.cell && opts.cell > 0 ? opts.cell : Math.max(4, Math.min(60, spacing * 0.18))
  const pad = opts.padding != null ? opts.padding : cell * 2
  const warpAmp = (opts.warp != null && opts.warp >= 0 ? opts.warp : 0.55) * cell
  const sub = Math.max(1, Math.round(opts.subdivide != null ? opts.subdivide : 4))
  const passes = Math.max(0, Math.round(opts.smooth != null ? opts.smooth : 2))
  const gap = opts.gap != null && opts.gap >= 0 ? opts.gap : spacing * 0.45
  // 抖动后的边界不得越过中线：jitterAmp 上限 = gap*0.9，避免相邻两块「长回去」糊在一起。
  const jitterAmp0 = (opts.jitter != null && opts.jitter >= 0 ? opts.jitter : 0.3) * cell
  const jitterAmp = Math.min(jitterAmp0, gap * 0.9)

  const seed = opts.seed != null ? opts.seed >>> 0 : 20260929
  const warpN1 = new Simplex(seed)
  const warpN2 = new Simplex((seed ^ 0x68bc21eb) >>> 0)
  const jitN1 = new Simplex((seed + 0x51ab3f7) >>> 0)
  const jitN2 = new Simplex((seed ^ 0x1e3779b9) >>> 0)
  const warpFreq = 1 / (3 * cell)
  const jitFreq = 1 / (2.2 * cell)

  /** 边界抖动场：位置的纯函数。 */
  const jitterAt = (x: number, y: number): Point => ({
    x: x + jitterAmp * fbm(jitN1, x * jitFreq, y * jitFreq, 4),
    y: y + jitterAmp * fbm(jitN2, x * jitFreq, y * jitFreq, 4),
  })

  const byId = new Map(nodes.map((n) => [n.id, n] as const))
  const result: Territory[][] = []

  for (const lv of levels) {
    const territories: Territory[] = []
    if (lv.partitions.length === 0) {
      result.push(territories)
      continue
    }

    // 本层分区 → 成员节点
    const membersOf = new Map<string, GraphNode[]>()
    for (const p of lv.partitions) membersOf.set(p.id, [])
    for (const n of nodes) {
      const pid = lv.of.get(n.id)
      if (pid != null) membersOf.get(pid)?.push(n)
    }
    // 只有拥有成员的「块」参与；无成员分区（理论上不会）跳过
    const blocks = lv.partitions
      .map((p) => ({ id: p.id, title: p.title ?? p.id, members: membersOf.get(p.id) ?? [] }))
      .filter((b) => b.members.length > 0)
    if (blocks.length === 0) {
      result.push(territories)
      continue
    }

    // 本层全部成员点（用于块间空隙判定：某点是否属于**别的**块）
    const allBlocks: Array<{ id: string; pts: GraphNode[] }> = blocks.map((b) => ({
      id: b.id,
      pts: b.members,
    }))

    for (const block of blocks) {
      const poly = buildPatch(block.id, block.members, allBlocks, {
        cell,
        pad,
        warpAmp,
        gap,
        sub,
        passes,
        jitterAt,
        warpN1,
        warpN2,
        warpFreq,
      })
      if (poly.length < 3) continue
      // 标题锚点：块**质心**（用户要求「文字写到中间」）。
      // 用面积加权质心而非顶点均值——有机边界顶点疏密不均，顶点均值会偏向
      // 细碎的那一侧；面积质心始终落在块的视觉中心。
      // 退化（面积为 0）时回落到顶点均值。
      const { cx: labelX, cy: labelY } = polygonCentroid(poly)
      territories.push({ id: block.id, polygon: poly, labelX, labelY })
    }
    result.push(territories)
  }
  return result
}

/** 造块所需的地形参数（内部传递）。 */
interface PatchParams {
  cell: number
  pad: number
  warpAmp: number
  gap: number
  sub: number
  passes: number
  jitterAt: (x: number, y: number) => Point
  warpN1: Simplex
  warpN2: Simplex
  warpFreq: number
}

/**
 * 为**一个分区**造一块有机领土。
 *
 * 步骤：
 *   1. 取本块成员的膨胀包围盒（pad = 2·cell），建立局部格网；
 *   2. 每格点经 domain warp 后求「到本块成员的最近距离」与「到其它块成员的最近距离」；
 *   3. 方格归属本块 ⟺ 距本块成员 < 距外块成员 − gap：
 *      - gap=0 时即 Voronoi 归属（与外块恰好相接）；
 *      - gap>0 时向内收缩，块与外块之间留出 gap 宽的空档；
 *   4. 提取边界格点环 → 细分抖动 → Chaikin 圆角 → 有机多边形。
 *
 * 注意：只用本块自己的成员判定「内部」，因此块不会侵入别的块，
 * 也不需要跨分区协作——块之间天然独立。
 */
function buildPatch(
  pid: string,
  members: GraphNode[],
  allBlocks: Array<{ id: string; pts: GraphNode[] }>,
  prm: PatchParams,
): Point[] {
  const { cell, pad, warpAmp, gap, sub, passes, jitterAt, warpN1, warpN2, warpFreq } = prm
  if (members.length === 0) return []

  // 本块成员的包围盒（外扩 pad）
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const m of members) {
    if (m.x < minX) minX = m.x
    if (m.y < minY) minY = m.y
    if (m.x > maxX) maxX = m.x
    if (m.y > maxY) maxY = m.y
  }
  const gx0 = minX - pad
  const gy0 = minY - pad
  const gx1 = maxX + pad
  const gy1 = maxY + pad
  const cols = Math.max(2, Math.ceil((gx1 - gx0) / cell) + 1)
  const rows = Math.max(2, Math.ceil((gy1 - gy0) / cell) + 1)

  // 其它块的成员点（用于空隙判定）
  const others: GraphNode[] = []
  for (const b of allBlocks) {
    if (b.id === pid) continue
    for (const p of b.pts) others.push(p)
  }

  const distTo = (pts: GraphNode[], x: number, y: number): number => {
    let best = Infinity
    for (const p of pts) {
      const dx = p.x - x
      const dy = p.y - y
      const d2 = dx * dx + dy * dy
      if (d2 < best) best = d2
    }
    return Math.sqrt(best)
  }

  // ---- 格点归属（warp 后判定，含空隙收缩）----
  // owner[r*cols+c] = true 表示该格点属于本块
  const owner = new Uint8Array(cols * rows)
  for (let r = 0; r < rows; r++) {
    const wy = gy0 + r * cell
    for (let c = 0; c < cols; c++) {
      const wx = gx0 + c * cell
      const sx = wx + warpAmp * fbm(warpN1, wx * warpFreq, wy * warpFreq, 4)
      const sy = wy + warpAmp * fbm(warpN2, wx * warpFreq, wy * warpFreq, 4)
      const dSelf = distTo(members, sx, sy)
      const dOther = others.length > 0 ? distTo(others, sx, sy) : Infinity
      owner[r * cols + c] = dSelf <= dOther - gap ? 1 : 0
    }
  }

  // 每个格点的世界坐标（抖动前的基准位置）
  const vertX = new Float64Array(cols * rows)
  const vertY = new Float64Array(cols * rows)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      vertX[r * cols + c] = gx0 + c * cell
      vertY[r * cols + c] = gy0 + r * cell
    }
  }

  // ---- 方格归属：四角格点里「属于本块」的占多数者（含平局取左上）----
  const cw = cols - 1
  const ch = rows - 1
  if (cw < 1 || ch < 1) return []
  const cellOwner = new Uint8Array(cw * ch)
  let anyCell = false
  for (let cj = 0; cj < ch; cj++) {
    for (let ci = 0; ci < cw; ci++) {
      const tl = owner[cj * cols + ci]!
      const bl = owner[(cj + 1) * cols + ci]!
      const br = owner[(cj + 1) * cols + ci + 1]!
      const tr = owner[cj * cols + ci + 1]!
      const sum = tl + bl + br + tr
      // ≥2 归本块（多数）；平局（2-2）倾向本块，保证块不至于被啃穿
      cellOwner[cj * cw + ci] = sum >= 2 ? 1 : 0
      if (sum >= 2) anyCell = true
    }
  }
  if (!anyCell) return []

  // ---- 提取边界格点环 ----
  const ring = extractPatchRing(cellOwner, cw, ch, cols)
  if (ring.length < 3) return []

  // ---- 有机化：细分 → 抖动 → Chaikin（环闭合，无跨区锚点）----
  return decorateRing(ring, vertX, vertY, jitterAt, cell / sub, passes)
}

/** 单层便捷入口（语义与 computeTerritories 对齐）。 */
export function computeTerrain(
  nodes: GraphNode[],
  partitions: Array<{ id: string; title?: string }>,
  of: Map<string, string>,
  opts: TerrainOptions = {},
): Territory[] {
  return computeTerrainHierarchy(nodes, [{ partitions, of }], opts)[0] ?? []
}

/**
 * 节点平均最近邻间距（世界单位）——块大小与格粒度的统一尺度基准。
 *
 * 关键（R3-b4 踩坑）：早先用「整幅长边 / 100」做格步长，稀疏大图上得到
 * cell ≈ 5，远小于节点间距 95，导致 warp / gap 都小到不可见，块边界糊在
 * 成员附近、块间空隙几乎为零。改为以「最近邻间距」为基准后，warp / gap /
 * cell 都与节点尺度同量级，形态自然。
 *
 * 采样上限 400 个节点，避免大图 O(n²)。
 */
function defaultSpacing(nodes: GraphNode[]): number {
  if (nodes.length <= 1) return 95
  let sum = 0
  let cnt = 0
  const sample = nodes.length > 400 ? nodes.slice(0, 400) : nodes
  for (const n of sample) {
    let best = Infinity
    for (const m of nodes) {
      if (m === n) continue
      const d = (m.x - n.x) ** 2 + (m.y - n.y) ** 2
      if (d < best) best = d
    }
    if (best < Infinity && best > 0) {
      sum += Math.sqrt(best)
      cnt++
    }
  }
  return cnt > 0 ? Math.max(1, sum / cnt) : 95
}

/**
 * 多边形（简单、闭合、首尾不重复）的**面积加权质心**。
 * 用于块标题锚点——比顶点均值更能代表「块的视觉中心」：有机边界的顶点
 * 疏密不均，顶点均值会偏向抖动密集的那一侧。
 * 退化（面积≈0，点共线）时回落到顶点均值。
 */
function polygonCentroid(poly: Point[]): { cx: number; cy: number } {
  let a = 0
  let cx = 0
  let cy = 0
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!
    const q = poly[(i + 1) % poly.length]!
    const cross = p.x * q.y - q.x * p.y
    a += cross
    cx += (p.x + q.x) * cross
    cy += (p.y + q.y) * cross
  }
  if (Math.abs(a) < 1e-9) {
    let sx = 0
    let sy = 0
    for (const p of poly) {
      sx += p.x
      sy += p.y
    }
    return { cx: sx / poly.length, cy: sy / poly.length }
  }
  a *= 0.5
  return { cx: cx / (6 * a), cy: cy / (6 * a) }
}

// ---------------------------------------------------------------- 边界提取

/**
 * 提取**单一块**的边界格点环（格点下标序列，未抖动、未平滑）。
 *
 * cellOwner 是 1/0 布尔面（本块 / 外）。单块边界是简单闭环：
 *   1. 枚举所有「本块方格 → 外邻」的边界格边，按逆时针（区域在左）定向；
 *   2. 用 from→to 映射链成环（每个格点恰好一条出边，必然闭合）；
 *   3. 取面积最大的环。
 * 这里必须**按边**跟随（不是按格点 next 跳），否则会走成折线而不是周界。
 */
function extractPatchRing(
  cellOwner: Uint8Array,
  cw: number,
  ch: number,
  cols: number,
): number[] {
  const isCell = (ci: number, cj: number): boolean =>
    ci >= 0 && cj >= 0 && ci < cw && cj < ch && cellOwner[cj * cw + ci] === 1
  let any = false
  for (let i = 0; i < cellOwner.length; i++) if (cellOwner[i] === 1) { any = true; break }
  if (!any) return []

  // 有向边界边 from → to（区域在左，逆时针）。
  const next = new Map<number, number>()
  const NEIGH: Array<[number, number]> = [
    [-1, 0], // 左
    [0, 1], // 下
    [1, 0], // 右
    [0, -1], // 上
  ]
  for (let cj = 0; cj < ch; cj++) {
    for (let ci = 0; ci < cw; ci++) {
      if (!isCell(ci, cj)) continue
      const cs: Array<[number, number]> = [
        [ci, cj], // TL
        [ci, cj + 1], // BL
        [ci + 1, cj + 1], // BR
        [ci + 1, cj], // TR
      ]
      for (let e = 0; e < 4; e++) {
        const [nx, ny] = NEIGH[e]!
        if (isCell(ci + nx, cj + ny)) continue
        const from = cs[e]![1] * cols + cs[e]![0]
        const to = cs[(e + 1) % 4]![1] * cols + cs[(e + 1) % 4]![0]
        next.set(from, to)
      }
    }
  }
  if (next.size < 3) return []

  let best: number[] = []
  let bestArea = -Infinity
  const used = new Set<number>()
  const vx = (v: number): number => v % cols
  const vy = (v: number): number => Math.floor(v / cols)

  for (const start of next.keys()) {
    if (used.has(start)) continue
    const ring: number[] = []
    let cur = start
    let ok = true
    for (let step = 0; step <= next.size + 1; step++) {
      used.add(cur)
      ring.push(cur)
      const nx = next.get(cur)
      if (nx === undefined) {
        ok = false
        break
      }
      if (nx === start) break
      cur = nx
    }
    if (!ok || ring.length < 4) continue
    // 面积（格坐标即可，等比）
    let a2 = 0
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i]!
      const q = ring[(i + 1) % ring.length]!
      a2 += vx(p) * vy(q) - vx(q) * vy(p)
    }
    if (Math.abs(a2) > bestArea) {
      bestArea = Math.abs(a2)
      best = ring
    }
  }
  return best.length >= 3 ? simplifyRing(best) : []
}

/** 去掉共线中间点（格点环专用）。 */
function simplifyRing(ring: number[]): number[] {
  const n = ring.length
  if (n < 3) return ring.slice()
  // 用「相邻点是否同行/同列（格点间距均匀）」判共线
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    const prev = ring[(i - 1 + n) % n]!
    const cur = ring[i]!
    const nxt = ring[(i + 1) % n]!
    const d1 = cur - prev
    const d2 = nxt - cur
    if (d1 !== d2) out.push(cur)
  }
  return out.length >= 3 ? out : ring.slice()
}

// ---------------------------------------------------------------- 有机化

/**
 * 把格点环变成有机边界：细分 → 抖动 → 闭式 Chaikin。
 *
 * 单块领土是简单闭曲线（无跨区锚点需求），整环一次闭式平滑即可。
 */
function decorateRing(
  ring: number[],
  vertX: Float64Array,
  vertY: Float64Array,
  jitterAt: (x: number, y: number) => Point,
  step: number,
  passes: number,
): Point[] {
  const n = ring.length

  /** 一条格边 from→to 的细分点：不含 from，含 to（按长度采样）。 */
  const edgeDense = (from: number, to: number): Point[] => {
    const fx = vertX[from]!
    const fy = vertY[from]!
    const tx = vertX[to]!
    const ty = vertY[to]!
    const steps = Math.max(1, Math.round(Math.hypot(tx - fx, ty - fy) / step))
    const out: Point[] = []
    for (let k = 1; k <= steps; k++) {
      const t = k / steps
      out.push(jitterAt(fx + (tx - fx) * t, fy + (ty - fy) * t))
    }
    return out
  }

  const closed: Point[] = []
  for (let i = 0; i < n; i++) {
    for (const p of edgeDense(ring[i]!, ring[(i + 1) % n]!)) closed.push(p)
  }
  if (closed.length < 3) return closed
  // 末边终点 = 首点（同一格点同一抖动值）→ 去掉重复尾点
  const f = closed[0]!
  const l = closed[closed.length - 1]!
  if (f.x === l.x && f.y === l.y) closed.pop()

  const result = chaikinClosed(closed, passes)

  // 统一输出方向：世界坐标下 signedArea2 > 0
  let s2 = 0
  for (let i = 0; i < result.length; i++) {
    const a = result[i]!
    const b = result[(i + 1) % result.length]!
    s2 += a.x * b.y - b.x * a.y
  }
  if (s2 < 0) result.reverse()
  return result
}

/** Chaikin 切角（闭式，循环）。 */
function chaikinClosed(pts: Point[], passes: number): Point[] {
  let cur = pts
  for (let p = 0; p < passes; p++) {
    if (cur.length < 3) break
    const out: Point[] = []
    for (let i = 0; i < cur.length; i++) {
      const a = cur[i]!
      const b = cur[(i + 1) % cur.length]!
      out.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 })
      out.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 })
    }
    cur = out
  }
  return cur
}
