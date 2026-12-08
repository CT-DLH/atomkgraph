// Phase 2 重写 v2 原型：知识点驱动的地形（平原区块 + 块间自然填充）
//
// 与 v1（_proto-terrain.ts）的本质区别：
//   v1：先铺整张世界地形，再把知识点迁到平原（城市迁就地形）。
//   v2：先由知识点聚类**长出平原区块**（地形迁就知识点），块间空地
//       才用噪声地形（山/丘）自然填充，低洼处汇流成河湖。
//
// 流程：
//   1. 知识点 → 分区树（buildPartitionLevels）→ 取「区块层」（如 L3）
//   2. 每个区块 = 一簇知识点 → 生成「平原底座」：簇的平面凸包/距离场，
//      中心高、边缘平滑降落（城市化高地）
//   3. 地形场 = 区块底座（正高程）∪ 块间噪声（山丘，填缝）
//   4. 全局水系：低洼处汇流成河入湖
//   5. 输出 PNG：平地绿（城市区）+ 山丘 + 河湖 + 知识点城市点

import { readFileSync, writeFileSync } from 'node:fs'
import { Simplex, fbm } from '../../packages/graph-engine/src/terrain.js'
import { computeTreeLayout, buildPartitionLevels } from '../../packages/graph-engine/src/index.js'

// ---------------------------------------------------- 数据
const raw = JSON.parse(readFileSync('./scripts/_kns.json', 'utf8')) as Array<{
  knowledge_id: string
  title: string
  parent_id: string | null
}>
interface Kn {
  id: string
  title: string
  parentId: string | null
  x: number
  y: number
}
const base = raw.map((r) => ({
  id: String(r.knowledge_id),
  title: String(r.title),
  parentId: r.parent_id ? String(r.parent_id) : null,
}))
const layout = computeTreeLayout(
  base.map((n) => ({ ...n, x: 0, y: 0, mastery: 0, difficulty: 1, type: 'c' as const })),
)
const nodes: Kn[] = base.map((n) => {
  const p = layout.positions.get(n.id)!
  return { ...n, x: p.x, y: p.y }
})
const posOf = new Map(nodes.map((n) => [n.id, n]))

// ---------------------------------------------------- 区块层
// 取 L3 作为「区块」（数学/计算机=1，其子=2，子的子=3），
// 这样每个区块是一簇同主题知识点。
const CHUNK_LEVEL = 3
const levels = buildPartitionLevels(
  nodes.map((n) => ({ ...n, mastery: 0, difficulty: 1, type: 'c' as const })),
  { minMembers: 1, maxLevels: 8 },
)
const lv = levels[CHUNK_LEVEL - 1]!
console.log(`区块层 L${CHUNK_LEVEL}: ${lv.partitions.length} 个区块`)
for (const p of lv.partitions.slice(0, 12)) {
  console.log(`  ${p.title} (${p.memberIds.length} 成员)`)
}

// ---------------------------------------------------- 世界 bbox（含 pad）
let minX = Infinity
let minY = Infinity
let maxX = -Infinity
let maxY = -Infinity
for (const n of nodes) {
  minX = Math.min(minX, n.x)
  minY = Math.min(minY, n.y)
  maxX = Math.max(maxX, n.x)
  maxY = Math.max(maxY, n.y)
}
const spanX = maxX - minX
const spanY = maxY - minY
const pad = Math.max(spanX, spanY) * 0.55
minX -= pad
minY -= pad
maxX += pad
maxY += pad
const side = Math.max(maxX - minX, maxY - minY)
const cxW = (minX + maxX) / 2
const cyW = (minY + maxY) / 2
const x0W = cxW - side / 2
const y0W = cyW - side / 2

const N = 420 // 场分辨率
const cell = side / (N - 1)

// ---------------------------------------------------- ① 平地区块底座
// 每个区块：对区块内成员求「到成员的最近距离」→ 平滑抬升为平台。
// 平台核心（距成员 < r0）为满高 1；r0~r1 平滑降到 0。
// 多区块叠加取「并集」（max），让相邻区块的平原连成一片（同一大陆）。
const memberPts: Array<{ x: number; y: number }>[] = lv.partitions.map((p) =>
  p.memberIds.map((id) => posOf.get(id)!).filter(Boolean).map((n) => ({ x: n.x, y: n.y })),
)
// 每区块的平原半径：按成员散布尺度自适应
// 关键：半径不要太大，让相邻区块的平原**留出缝隙**（缝里长出地形），
// 这样才能看到「大区块下分成小区块」。上限收紧，避免融合成一坨。
const padR = memberPts.map((pts) => {
  if (pts.length === 0) return 40
  let cxm = 0
  let cym = 0
  for (const p of pts) {
    cxm += p.x
    cym += p.y
  }
  cxm /= pts.length
  cym /= pts.length
  let rms = 0
  for (const p of pts) rms += (p.x - cxm) ** 2 + (p.y - cym) ** 2
  rms = Math.sqrt(rms / pts.length)
  // 半径 = 成员散布 × 1.05（略微包住成员即可），下限 38、上限 130
  return Math.max(38, Math.min(130, rms * 1.05 + 14))
})

// 平台场（0~1）：**取并按成员的最近距离**而非 max 融合，
// 但为避免相邻区块粘连成一片，用「软最大值」的相反思路：
// 每个区块贡献一个独立的丘，最后取 max（区块之间仍有缝隙由 R 控制）。
const plateau = new Float32Array(N * N)
for (let r = 0; r < N; r++) {
  for (let c = 0; c < N; c++) {
    const wx = x0W + c * cell
    const wy = y0W + r * cell
    let best = 0
    for (let pi = 0; pi < memberPts.length; pi++) {
      const pts = memberPts[pi]!
      if (pts.length === 0) continue
      // 到该区块成员的最近距离
      let dmin = Infinity
      for (let k = 0; k < pts.length; k++) {
        const dx = wx - pts[k]!.x
        const dy = wy - pts[k]!.y
        const d2 = dx * dx + dy * dy
        if (d2 < dmin) dmin = d2
      }
      dmin = Math.sqrt(dmin)
      const R = padR[pi]!
      // 核心 r0 = 0.5R 满高，r0~R 平滑降 0
      const r0 = R * 0.5
      let v: number
      if (dmin <= r0) v = 1
      else if (dmin >= R) v = 0
      else {
        const t = 1 - (dmin - r0) / (R - r0)
        v = t * t * (3 - 2 * t)
      }
      if (v > best) best = v
    }
    plateau[r * N + c] = best
  }
}

// ---------------------------------------------------- ② 块间地形（山丘）
const SEED = 20260929
const mtnN = new Simplex(SEED)
const hillN = new Simplex(SEED ^ 0x9e3779b9)
const warpN = new Simplex(SEED ^ 0x5f356495)
function warp(x: number, y: number): [number, number] {
  const s = 1.9 / side
  const wx = fbm(warpN, x * s, y * s, 3) * 0.18 * side
  const wy = fbm(warpN, x * s + 137, y * s + 71, 3) * 0.18 * side
  return [x + wx, y + wy]
}

// ---------------------------------------------------- ③ 合成高程
const h = new Float32Array(N * N)
for (let r = 0; r < N; r++) {
  for (let c = 0; c < N; c++) {
    const wx0 = x0W + c * cell
    const wy0 = y0W + r * cell
    const [wx, wy] = warp(wx0, wy0)
    const plat = plateau[r * N + c]!
    // 世界边缘衰减（外圈是海）
    const dx = (wx0 - cxW) / (side / 2)
    const dy = (wy0 - cyW) / (side / 2)
    const edge = Math.max(Math.abs(dx), Math.abs(dy))
    const edgeK = Math.max(0, Math.min(1, (1.0 - edge) / 0.22))
    // 块间地形：ridged 山 + 丘陵（只在 plateau 低处显现）
    const m = fbm(mtnN, (wx * 2.6) / side + 31, (wy * 2.6) / side + 17, 5)
    // 山「稀疏化」：用阈值让山只出现在少数区域（大部分是缓丘/低地）
    const ridgeRaw = Math.pow(Math.max(0, 1 - Math.abs(m)), 1.7)
    const ridge = Math.max(0, ridgeRaw - 0.42) / 0.58 // <0.42 归零，>0.42 才长山
    const hill = fbm(hillN, (wx * 6.0) / side, (wy * 6.0) / side, 4) * 0.5 + 0.5
    // 荒野高度：低地基准 0.12（高于海平面 → 大部分是陆地）~ 山顶 0.62
    const wild = 0.12 + ridge * 0.42 + hill * 0.12
    // 平原高度（区块内）：0.20 ~ 0.26（城市台地）
    const plain = 0.20 + hill * 0.05
    // 混合：plateau 越高越像平原（城市高地），越低越荒野
    let e = plain * plat + wild * (1 - plat)
    // 平原边缘做一条「缓坡」过渡（不突变）
    e *= edgeK
    // 海平面 -0.02：只有低于它的才是水（edgeK 衰减后世界边缘成海）
    h[r * N + c] = e - 0.02
  }
}

// ---------------------------------------------------- ④ 水系（低洼汇流）
const downR = new Int16Array(N * N).fill(-1)
const downC = new Int16Array(N * N).fill(-1)
for (let r = 0; r < N; r++) {
  for (let c = 0; c < N; c++) {
    const i = r * N + c
    let bestH = h[i]!
    let br = -1
    let bc = -1
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue
        const rr = r + dr
        const cc = c + dc
        if (rr < 0 || rr >= N || cc < 0 || cc >= N) continue
        const hh = h[rr * N + cc]!
        if (hh < bestH) {
          bestH = hh
          br = rr
          bc = cc
        }
      }
    }
    if (br >= 0) {
      downR[i] = br
      downC[i] = bc
    }
  }
}
const flow = new Float32Array(N * N).fill(1)
const order = Array.from({ length: N * N }, (_, i) => i).sort((a, b) => h[b]! - h[a]!)
for (const i of order) {
  const dr = downR[i]!
  const dc = downC[i]!
  if (dr >= 0) flow[dr * N + dc] = (flow[dr * N + dc] ?? 0) + flow[i]!
}
// 河：流量分位取前 2%
const sorted = Array.from(flow).sort((a, b) => b - a)
const riverThresh = sorted[Math.floor(N * N * 0.02)] ?? Infinity
const isRiver = (i: number): boolean => flow[i]! >= riverThresh
console.log(`river threshold=${riverThresh.toFixed(0)}`)

// 湖：局部汇水洼地（h 低 且 流量高）
const lakeMask = new Uint8Array(N * N)
for (let i = 0; i < N * N; i++) {
  if (flow[i]! >= riverThresh * 2.2 && h[i]! < 0.10) lakeMask[i] = 1
}

// ---------------------------------------------------- ⑤ 城市选址（就近吸附到平台）
function findCitySpot(x: number, y: number): { r: number; c: number } {
  const c0 = Math.round((x - x0W) / cell)
  const r0 = Math.round((y - y0W) / cell)
  let bestR = r0
  let bestC = c0
  let bestScore = Infinity
  const R = 8
  for (let dr = -R; dr <= R; dr++) {
    for (let dc = -R; dc <= R; dc++) {
      const rr = r0 + dr
      const cc = c0 + dc
      if (rr < 1 || rr >= N - 1 || cc < 1 || cc >= N - 1) continue
      // 只要在平台上即可（plateau 高）
      const plat = plateau[rr * N + cc]!
      const score = -plat * 3 + Math.sqrt(dr * dr + dc * dc) * 0.06
      if (score < bestScore) {
        bestScore = score
        bestR = rr
        bestC = cc
      }
    }
  }
  return { r: bestR, c: bestC }
}
const cities = nodes.map((n) => ({ ...n, spot: findCitySpot(n.x, n.y) }))

// ---------------------------------------------------- 渲染 PNG
const Wpx = 1024
const Hpx = 1024
const img = new Uint8Array(Wpx * Hpx * 4)
const scale = N / Wpx

function colorAt(hh: number, plat: number, sx: number, sy: number, out: Uint8Array, o: number): void {
  let r: number, g: number, b: number
  if (hh < -0.005) {
    // 海/深水
    const t = Math.max(0, Math.min(1, (hh + 0.08) / 0.075))
    r = 12 + 22 * t
    g = 28 + 34 * t
    b = 46 + 40 * t
  } else if (hh < 0.055) {
    // 湖/浅水
    const t = (hh + 0.005) / 0.06
    r = 34 + 22 * t
    g = 62 + 30 * t
    b = 86 + 26 * t
  } else if (hh < 0.085) {
    // 沙滩
    const t = (hh - 0.055) / 0.03
    r = 56 + 116 * t
    g = 92 + 62 * t
    b = 112 + 8 * t
  } else if (plat > 0.45) {
    // 平原（城市台地）：明亮草绿，很平（hillshade 弱化）
    const t = Math.max(0, Math.min(1, (plat - 0.45) / 0.55))
    r = 78 + 16 * t
    g = 118 + 20 * t
    b = 66 + 12 * t
  } else if (hh < 0.20) {
    // 荒野低地（河谷/草原）：深绿
    const t = (hh - 0.085) / 0.115
    r = 48 + 22 * t
    g = 78 + 22 * t
    b = 48 + 14 * t
  } else if (hh < 0.34) {
    // 林地/灌丛：黄绿
    const t = (hh - 0.20) / 0.14
    r = 70 + 40 * t
    g = 100 + 22 * t
    b = 62 + 16 * t
  } else if (hh < 0.46) {
    // 高山草甸：土黄
    const t = (hh - 0.34) / 0.12
    r = 110 + 40 * t
    g = 122 + 16 * t
    b = 78 + 20 * t
  } else if (hh < 0.58) {
    // 岩石：灰岩
    const t = (hh - 0.46) / 0.12
    r = 150 + 24 * t
    g = 138 + 22 * t
    b = 98 + 36 * t
  } else {
    // 山顶岩/雪
    const t = Math.min(1, (hh - 0.58) / 0.12)
    r = 174 + 42 * t
    g = 160 + 54 * t
    b = 134 + 66 * t
  }
  // hillshade：平原弱化（台地平坦），荒野/山强化（立体）
  const nl = Math.sqrt(sx * sx + sy * sy + 1)
  const light = ((-sx / nl) * -0.55 + (-sy / nl) * -0.55 + (1 / nl) * 0.63) / 1.0
  // 荒野 k 范围 0.66~1.24（强对比）；平原收到 0.90~1.06（平坦）
  const amp = 0.29 - 0.23 * Math.min(1, plat)
  const k = 0.95 + amp * light - 0.02
  out[o] = r * k
  out[o + 1] = g * k
  out[o + 2] = b * k
  out[o + 3] = 255
}

function slAt(r: number, c: number): { sx: number; sy: number } {
  const at = (rr: number, cc: number): number =>
    h[Math.max(0, Math.min(N - 1, rr)) * N + Math.max(0, Math.min(N - 1, cc))]!
  return { sx: (at(r, c + 1) - at(r, c - 1)) / (2 * cell), sy: (at(r + 1, c) - at(r - 1, c)) / (2 * cell) }
}

for (let py = 0; py < Hpx; py++) {
  for (let px = 0; px < Wpx; px++) {
    const fc = px * scale
    const fr = py * scale
    const c0 = Math.floor(fc)
    const r0 = Math.floor(fr)
    const c1 = Math.min(N - 1, c0 + 1)
    const r1 = Math.min(N - 1, r0 + 1)
    const tx = fc - c0
    const ty = fr - r0
    const h00 = h[r0 * N + c0]!
    const h01 = h[r0 * N + c1]!
    const h10 = h[r1 * N + c0]!
    const h11 = h[r1 * N + c1]!
    const hh = h00 * (1 - tx) * (1 - ty) + h01 * tx * (1 - ty) + h10 * (1 - tx) * ty + h11 * tx * ty
    const p00 = plateau[r0 * N + c0]!
    const p01 = plateau[r0 * N + c1]!
    const p10 = plateau[r1 * N + c0]!
    const p11 = plateau[r1 * N + c1]!
    const plat = p00 * (1 - tx) * (1 - ty) + p01 * tx * (1 - ty) + p10 * (1 - tx) * ty + p11 * tx * ty
    const { sx, sy } = slAt(r0, c0)
    colorAt(hh, plat, sx, sy, img, (py * Wpx + px) * 4)
  }
}

// 城市肌理：平原区块内叠加深浅相间的「街区」网格（微弱，像城市地砖）
for (let py = 0; py < Hpx; py++) {
  for (let px = 0; px < Wpx; px++) {
    const fc = px * scale
    const fr = py * scale
    const ci = Math.round(fr) * N + Math.round(fc)
    if (ci < 0 || ci >= N * N) continue
    const plat = plateau[ci]!
    if (plat < 0.35) continue
    // 街区网格：世界坐标 16 单位一格，交替明暗
    const wx = x0W + fc * cell
    const wy = y0W + fr * cell
    const gx = Math.floor(wx / 18)
    const gy = Math.floor(wy / 18)
    const check = ((gx + gy) & 1) === 0 ? 1 : -1
    const strength = (plat - 0.35) / 0.65
    const o = (py * Wpx + px) * 4
    const d = check * 4 * strength
    img[o] = Math.max(0, Math.min(255, img[o]! + d))
    img[o + 1] = Math.max(0, Math.min(255, img[o + 1]! + d))
    img[o + 2] = Math.max(0, Math.min(255, img[o + 2]! + d))
  }
}

// 湖面（深蓝覆盖洼地）
for (let i = 0; i < N * N; i++) {
  if (!lakeMask[i]) continue
  const r = (i / N) | 0
  const c = i - r * N
  const px = Math.round(c / scale)
  const py = Math.round(r / scale)
  if (px < 0 || px >= Wpx || py < 0 || py >= Hpx) continue
  const o = (py * Wpx + px) * 4
  img[o] = 30
  img[o + 1] = 62
  img[o + 2] = 96
}

// 河流折线
const hasUp = new Uint8Array(N * N)
for (let i = 0; i < N * N; i++) {
  if (!isRiver(i)) continue
  const dr = downR[i]!
  const dc = downC[i]!
  if (dr >= 0 && isRiver(dr * N + dc)) hasUp[dr * N + dc] = 1
}
function drawLine(a: { x: number; y: number }, b: { x: number; y: number }, w: number): void {
  const ax = ((a.x - x0W) / side) * Wpx
  const ay = ((a.y - y0W) / side) * Hpx
  const bx = ((b.x - x0W) / side) * Wpx
  const by = ((b.y - y0W) / side) * Hpx
  const len = Math.hypot(bx - ax, by - ay)
  if (len < 0.4) return
  const steps = Math.ceil(len)
  const rad = w / 2
  for (let s = 0; s <= steps; s++) {
    const t = s / steps
    const X = ax + (bx - ax) * t
    const Y = ay + (by - ay) * t
    for (let dy = -rad; dy <= rad; dy++) {
      for (let dx = -rad; dx <= rad; dx++) {
        const dd = Math.hypot(dx, dy)
        if (dd > rad) continue
        const ppx = Math.round(X + dx)
        const ppy = Math.round(Y + dy)
        if (ppx < 0 || ppx >= Wpx || ppy < 0 || ppy >= Hpx) continue
        const o = (ppy * Wpx + ppx) * 4
        const mix = Math.max(0, 1 - dd / (rad + 0.5)) * 0.85
        img[o] = img[o]! * (1 - mix) + 46 * mix
        img[o + 1] = img[o + 1]! * (1 - mix) + 96 * mix
        img[o + 2] = img[o + 2]! * (1 - mix) + 142 * mix
      }
    }
  }
}
let nRivers = 0
for (let s = 0; s < N * N; s++) {
  if (!isRiver(s) || hasUp[s]) continue
  const path: Array<{ x: number; y: number }> = []
  let i = s
  const seen = new Set<number>()
  for (let step = 0; step < 6 * N; step++) {
    if (seen.has(i)) break
    seen.add(i)
    const r = (i / N) | 0
    const c = i - r * N
    path.push({ x: x0W + c * cell, y: y0W + r * cell })
    if (h[i]! < 0.0) break
    const dr = downR[i]!
    const dc = downC[i]!
    if (dr < 0) break
    const nr = dr
    const nc = dc
    if (nr <= 0 || nr >= N - 1 || nc <= 0 || nc >= N - 1) break
    i = dr * N + dc
  }
  if (path.length < 5) continue
  nRivers++
  for (let k = 0; k + 1 < path.length; k++) drawLine(path[k]!, path[k + 1]!, 1.8)
}
console.log(`rivers: ${nRivers}`)

// 城市点（金色）
function drawCity(c: { r: number; c: number }): void {
  const px = Math.round(c.c / scale)
  const py = Math.round(c.r / scale)
  const rad = 3
  for (let dy = -rad * 2; dy <= rad * 2; dy++) {
    for (let dx = -rad * 2; dx <= rad * 2; dx++) {
      const d2 = dx * dx + dy * dy
      if (d2 > (rad * 2) ** 2) continue
      const x = px + dx
      const y = py + dy
      if (x < 0 || x >= Wpx || y < 0 || y >= Hpx) continue
      const o = (y * Wpx + x) * 4
      const t = Math.max(0, 1 - Math.sqrt(d2) / (rad * 1.3)) * 0.55
      img[o] = img[o]! * (1 - t) + 255 * t
      img[o + 1] = img[o + 1]! * (1 - t) + 208 * t
      img[o + 2] = img[o + 2]! * (1 - t) + 96 * t
    }
  }
  for (let dy = -rad; dy <= rad; dy++) {
    for (let dx = -rad; dx <= rad; dx++) {
      if (dx * dx + dy * dy > rad * rad) continue
      const x = px + dx
      const y = py + dy
      if (x < 0 || x >= Wpx || y < 0 || y >= Hpx) continue
      const o = (y * Wpx + x) * 4
      img[o] = 255
      img[o + 1] = 224
      img[o + 2] = 140
    }
  }
}
for (const c of cities) drawCity(c.spot)

// ---------------------------------------------------- PNG 编码
function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}
const raw2 = new Uint8Array(Hpx * (1 + Wpx * 4))
for (let y = 0; y < Hpx; y++) {
  raw2[y * (1 + Wpx * 4)] = 0
  raw2.set(img.subarray(y * Wpx * 4, (y + 1) * Wpx * 4), y * (1 + Wpx * 4) + 1)
}
const blocks: Uint8Array[] = []
const MAXB = 65535
for (let off = 0; off < raw2.length; off += MAXB) {
  const len = Math.min(MAXB, raw2.length - off)
  const last = off + len >= raw2.length
  const blk = new Uint8Array(5 + len)
  blk[0] = last ? 1 : 0
  blk[1] = len & 0xff
  blk[2] = (len >> 8) & 0xff
  blk[3] = ~len & 0xff
  blk[4] = (~len >> 8) & 0xff
  blk.set(raw2.subarray(off, off + len), 5)
  blocks.push(blk)
}
const zlibBody = new Uint8Array(blocks.reduce((s, b) => s + b.length, 0))
let off = 0
for (const b of blocks) {
  zlibBody.set(b, off)
  off += b.length
}
let a = 1
let b = 0
for (let i = 0; i < raw2.length; i++) {
  a = (a + raw2[i]!) % 65521
  b = (b + a) % 65521
}
const zlib = new Uint8Array(2 + zlibBody.length + 4)
zlib[0] = 0x78
zlib[1] = 0x01
zlib.set(zlibBody, 2)
new DataView(zlib.buffer).setUint32(2 + zlibBody.length, ((b << 16) | a) >>> 0)
const ihdr = new Uint8Array(13)
const dv = new DataView(ihdr.buffer)
dv.setUint32(0, Wpx)
dv.setUint32(4, Hpx)
dv.setUint8(8, 8)
dv.setUint8(9, 6)
const png = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10,
  ...chunk('IHDR', ihdr),
  ...chunk('IDAT', zlib),
  ...chunk('IEND', new Uint8Array(0)),
])
writeFileSync('./scripts/_proto-region.png', png)
console.log('written scripts/_proto-region.png', (png.length / 1024).toFixed(0), 'KB')
