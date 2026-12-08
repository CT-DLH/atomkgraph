// Phase 2 重写 prototype：全局连续地形 + 知识点=平原城市群
// 输出 PNG 小样供视觉确认，不动 GraphView。
//
// 地貌规则：
//   - 整个世界一张高程场（多倍频 fbm + ridged 山脉 + 流域雕刻）
//   - 海平面 = 0；世界边缘是海，内部凹陷成湖、梯度汇流成河
//   - 知识点位置作为「城市选址」：只落在平原/河谷（h 0.10~0.35）
//     山地/湖泊/海洋不布点
//   - 输出 1024² PNG：地形色带 + hillshade + 河流 + 湖 + 城市点

import { readFileSync, writeFileSync } from 'node:fs'
import { Simplex, fbm } from '../../packages/graph-engine/src/terrain.js'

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
}
const nodes: Kn[] = raw.map((r) => ({
  id: String(r.knowledge_id),
  title: String(r.title),
  parentId: r.parent_id ? String(r.parent_id) : null,
}))

// 用 tree layout（与 GraphView 同源）拿展示坐标
import { computeTreeLayout } from '../../packages/graph-engine/src/index.js'
const layout = computeTreeLayout(
  nodes.map((n) => ({ ...n, x: 0, y: 0, mastery: 0, difficulty: 1, type: 'c' as const })),
)
const pts = nodes.map((n) => {
  const p = layout.positions.get(n.id)!
  return { id: n.id, title: n.title, x: p.x, y: p.y }
})

// ---------------------------------------------------- 世界 bbox
let minX = Infinity
let minY = Infinity
let maxX = -Infinity
let maxY = -Infinity
for (const p of pts) {
  if (p.x < minX) minX = p.x
  if (p.y < minY) minY = p.y
  if (p.x > maxX) maxX = p.x
  if (p.y > maxY) maxY = p.y
}
const pad = 180
minX -= pad
minY -= pad
maxX += pad
maxY += pad
const W = maxX - minX
const H = maxY - minY
// 取方形（避免拉伸），边长 = max(W,H)
const side = Math.max(W, H)
// 居中
const cx = (minX + maxX) / 2
const cy = (minY + maxY) / 2
minX = cx - side / 2
minY = cy - side / 2

// ---------------------------------------------------- 高程场（全局一张）
const SEED = 20260929
const N = 384 // 场分辨率
const cell = side / (N - 1)
const h = new Float32Array(N * N)

const mountainN = new Simplex(SEED)
const hillN = new Simplex(SEED ^ 0x9e3779b9)
const warpN = new Simplex(SEED ^ 0x5f356495)

// domain warp（让山脉弯曲、河谷蜿蜒）
function warp(x: number, y: number): [number, number] {
  const s = 1.6 / side // warp 空间频率（整个世界 1~2 次弯曲）
  const wx = fbm(warpN, x * s, y * s, 3) * 0.22 * side
  const wy = fbm(warpN, x * s + 137, y * s + 71, 3) * 0.22 * side
  return [x + wx, y + wy]
}

for (let r = 0; r < N; r++) {
  for (let c = 0; c < N; c++) {
    const wx0 = minX + c * cell
    const wy0 = minY + r * cell
    const [wx, wy] = warp(wx0, wy0)
    // —— ① 大陆基底：低频噪声，值域 [-1,1] → 归一到 [0,1]
    const cont = fbm(mountainN, (wx * 1.5) / side, (wy * 1.5) / side, 4) * 0.5 + 0.5
    // —— ② 边缘海：世界边缘 14% 宽是海（给画布四周留出水域）
    const dx = (wx0 - cx) / (side / 2)
    const dy = (wy0 - cy) / (side / 2)
    const edge = Math.max(Math.abs(dx), Math.abs(dy))
    const edgeK = Math.max(0, Math.min(1, (1.0 - edge) / 0.2))
    // —— ③ 陆地掩码：两个条件都要满足（cont 高 且 不在边缘）
    // cont 阈值 0.34 → 约 55% 面积是陆
    const land = Math.max(0, Math.min(1, (cont - 0.34) * 3.0)) * edgeK
    // —— ④ 山脉：ridged 噪声在陆地上叠加，山带由 land 支撑
    const m = fbm(mountainN, (wx * 3.4) / side + 31, (wy * 3.4) / side + 17, 5)
    const ridge = Math.pow(Math.max(0, 1 - Math.abs(m)), 1.8)
    // 山带：只在陆地中段以上长（用 sqrt(land) 保持山的连续）
    // 幅度从 0.72 收到 0.46：山不再长成雪白墙，而是柔和的丘陵山脉
    const mtn = ridge * Math.sqrt(land) * 0.46
    // —— ⑤ 丘陵：低幅起伏铺满陆地
    const hill = fbm(hillN, (wx * 6.5) / side, (wy * 6.5) / side, 4) * 0.5 + 0.5
    const hillAmp = 0.10 * hill * land
    // —— ⑥ 合成：海平面 0 → 平原 0.05 ~ 山 0.62
    h[r * N + c] = (land - 0.06) * 0.30 + hillAmp + mtn
  }
}

// ---------------------------------------------------- 流域雕刻（河网）
// 简化：对每个格点，沿最陡下降方向走到海/湖，累积流量
const flow = new Float32Array(N * N).fill(1) // 每格初始 1 单位雨
const visited = new Uint8Array(N * N)
// 终点标记：0=未到，1=海，2=湖，3=边界
const sink = new Uint8Array(N * N)

function traceDown(r0: number, c0: number): { sinkR: number; sinkC: number; kind: number } {
  let r = r0
  let c = c0
  const path: number[] = []
  for (let step = 0; step < 4 * N; step++) {
    const i = r * N + c
    if (visited[i]) {
      // 已有结果
      const k = sink[i]!
      for (const p of path) sink[p] = k
      return { sinkR: r, sinkC: c, kind: k }
    }
    path.push(i)
    // 找最陡邻居（8 邻域）
    let bestH = h[i]!
    let br = r
    let bc = c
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
    if (br === r && bc === c) {
      // 局部最小
      let kind = h[i]! < 0.02 ? 1 : 2 // 海 or 湖
      // 边界也算海
      if (r === 0 || r === N - 1 || c === 0 || c === N - 1) kind = 1
      for (const p of path) sink[p] = kind
      return { sinkR: r, sinkC: c, kind }
    }
    r = br
    c = bc
  }
  for (const p of path) sink[p] = 3
  return { sinkR: r, sinkC: c, kind: 3 }
}

for (let r = 0; r < N; r++) {
  for (let c = 0; c < N; c++) {
    const i = r * N + c
    if (visited[i]) continue
    // trace
    const { kind } = traceDown(r, c)
    // 累积流量：沿路径 +1
    // 简化：从终点往回走（但 traceDown 没存路径）——我们换种方式：
    // 直接做一次正向 pass：每个格点的流量 = 1 + 下游邻居流量
    void kind
  }
}

// 上面的简化思路不便实现。改用两遍法：
// 1) 先确定每个格点的下游邻居（最陡下降）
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
        // 对角加权（√2）
        const w = dr !== 0 && dc !== 0 ? 0.707 : 1
        if (hh * w < bestH * w && hh < bestH) {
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

// 2) 按高程降序拓扑排序，累积流量
const order = Array.from({ length: N * N }, (_, i) => i).sort((a, b) => h[b]! - h[a]!)
for (const i of order) {
  const dr = downR[i]!
  const dc = downC[i]!
  if (dr >= 0) {
    const j = dr * N + dc
    flow[j] = (flow[j] ?? 0) + flow[i]!
  }
}

// 3) 河道：提取「主干河」折线（从高流量格点沿最陡下游一直走到海/湖）
// 上游阈值：流量 >= riverThresh 的格点作为河道网；从中挑「源头」开始追踪
const riverThresh = (() => {
  const sorted = Array.from(flow).sort((a, b) => b - a)
  const idx = Math.floor(N * N * 0.02)
  return sorted[Math.min(sorted.length - 1, idx)] ?? Infinity
})()
console.log(`river threshold=${riverThresh.toFixed(0)}`)

const isRiver = (i: number): boolean => flow[i]! >= riverThresh
const inRiverPath = new Uint8Array(N * N)
// 每条河 = 从「河道格点中下游流量更大」的点开始。简化：
// 遍历所有河道格点，若其上游没有别的河道格点指向它，则为源头 → 追踪到海/湖
const hasRiverUpstream = new Uint8Array(N * N)
for (let i = 0; i < N * N; i++) {
  if (!isRiver(i)) continue
  const dr = downR[i]!
  const dc = downC[i]!
  if (dr >= 0) {
    const j = dr * N + dc
    if (isRiver(j)) hasRiverUpstream[j] = 1
  }
}
const riverPolys: Array<Array<{ x: number; y: number }>> = []
for (let s = 0; s < N * N; s++) {
  if (!isRiver(s) || hasRiverUpstream[s]) continue
  // 从源头顺流而下，**一路走到海/湖或世界边界**（河不断裂），
  // 只在途经河道格点时记录——低流量段也走，保证折线连续到水。
  const path: Array<{ x: number; y: number }> = []
  let i = s
  const seen = new Set<number>()
  for (let step = 0; step < 6 * N; step++) {
    if (seen.has(i)) break
    seen.add(i)
    const r = (i / N) | 0
    const c = i - r * N
    inRiverPath[i] = 1
    // 记录点（含低流量段，河不断线）
    const px = minX + c * cell
    const py = minY + r * cell
    const last = path[path.length - 1]
    if (!last || last.x !== px || last.y !== py) path.push({ x: px, y: py })
    // 到水了（河汇入湖/海）
    if (h[i]! < 0.05) break
    const dr = downR[i]!
    const dc = downC[i]!
    if (dr < 0) break
    i = dr * N + dc
    // 世界边界
    const nr = (i / N) | 0
    const nc = i - nr * N
    if (nr <= 0 || nr >= N - 1 || nc <= 0 || nc >= N - 1) break
  }
  if (path.length >= 6) riverPolys.push(path)
}
console.log(`river polylines: ${riverPolys.length}, cells: ${inRiverPath.reduce((s, v) => s + v, 0)}`)

// ---------------------------------------------------- 城市选址（知识点）
// 知识点 → 城市：只在「平原」（0.06 ~ 0.30）、且不贴水（离水 >= 3 格），
// 且落在河/湖的**近岸**（人类逐水而居）——但不在水里。
const isWater = (r: number, c: number): boolean => {
  const i = r * N + c
  return h[i]! < 0.05
}
function findCitySpot(x: number, y: number): { r: number; c: number; h: number } | null {
  const c0 = Math.round((x - minX) / cell)
  const r0 = Math.round((y - minY) / cell)
  let bestR = -1
  let bestC = -1
  let bestScore = Infinity
  // 搜索半径更大（知识点可能落在山里/湖里，需要迁到最近的可居平原）
  const R = 26
  for (let dr = -R; dr <= R; dr++) {
    for (let dc = -R; dc <= R; dc++) {
      const rr = r0 + dr
      const cc = c0 + dc
      if (rr < 2 || rr >= N - 2 || cc < 2 || cc >= N - 2) continue
      const i = rr * N + cc
      const hh = h[i]!
      // 陆地即可是城市（放宽：平原 + 缓丘陵，只要不是水也不是陡山）
      if (hh < 0.05 || hh > 0.42) continue
      // 不能在水里（贴水 1 格内排除）
      let nearWater = false
      for (let kr = -1; kr <= 1 && !nearWater; kr++) {
        for (let kc = -1; kc <= 1; kc++) {
          if (isWater(rr + kr, cc + kc)) {
            nearWater = true
            break
          }
        }
      }
      if (nearWater) continue
      // 评分：偏好低平（0.08~0.22 最佳）+ 离原位置近
      const flatScore = hh < 0.22 ? Math.abs(hh - 0.14) * 6 : (hh - 0.22) * 14 + 0.5
      const distScore = Math.sqrt(dr * dr + dc * dc) * 0.035
      const score = flatScore + distScore
      if (score < bestScore) {
        bestScore = score
        bestR = rr
        bestC = cc
      }
    }
  }
  if (bestR < 0) return null
  return { r: bestR, c: bestC, h: h[bestR * N + bestC]! }
}

const cities = pts.map((p) => ({ ...p, spot: findCitySpot(p.x, p.y) }))
const placed = cities.filter((c) => c.spot !== null)
console.log(`placed ${placed.length}/${cities.length} cities on land`)

// ---------------------------------------------------- PNG 编码
const Wpx = 1024
const Hpx = 1024
const img = new Uint8Array(Wpx * Hpx * 4)
const scale = N / Wpx // 场格 / 像素 = 384/1024 ≈ 0.375

function elevationColor(hh: number, sx: number, sy: number, out: Uint8Array, o: number): void {
  let r: number, g: number, b: number
  if (hh < -0.02) {
    // 深海（< -0.02）
    const t = Math.max(0, Math.min(1, (hh + 0.2) / 0.18))
    r = 12 + 18 * t
    g = 26 + 30 * t
    b = 44 + 36 * t
  } else if (hh < 0.02) {
    // 浅海（-0.02 ~ 0.02）
    const t = (hh + 0.02) / 0.04
    r = 30 + 24 * t
    g = 56 + 32 * t
    b = 80 + 24 * t
  } else if (hh < 0.055) {
    // 沙滩
    const t = (hh - 0.02) / 0.035
    r = 54 + 114 * t
    g = 88 + 68 * t
    b = 104 + 14 * t
  } else if (hh < 0.28) {
    // 平原绿（城市所在）：0.055~0.28
    const t = (hh - 0.055) / 0.225
    r = 56 + 24 * t
    g = 96 + 22 * t
    b = 56 + 14 * t
  } else if (hh < 0.48) {
    // 丘陵：0.28~0.48
    const t = (hh - 0.28) / 0.2
    r = 80 + 36 * t
    g = 118 + 4 * t
    b = 70 + 18 * t
  } else if (hh < 0.72) {
    // 山地：0.48~0.72
    const t = (hh - 0.48) / 0.24
    r = 116 + 40 * t
    g = 122 + 32 * t
    b = 88 + 40 * t
  } else {
    // 雪顶（>0.72）
    const t = Math.min(1, (hh - 0.72) / 0.14)
    r = 156 + 64 * t
    g = 154 + 62 * t
    b = 128 + 92 * t
  }
  // hillshade
  const nl = Math.sqrt(sx * sx + sy * sy + 1)
  const lx = -0.55
  const ly = -0.55
  const lz = 0.63
  const light = ((-sx / nl) * lx + (-sy / nl) * ly + (1 / nl) * lz) / Math.sqrt(lx * lx + ly * ly + lz * lz)
  const k = 0.72 + 0.42 * light
  out[o] = r * k
  out[o + 1] = g * k
  out[o + 2] = b * k
  out[o + 3] = 255
}

// 计算坡度
function slopeAt(r: number, c: number): { sx: number; sy: number } {
  const at = (rr: number, cc: number): number =>
    h[Math.max(0, Math.min(N - 1, rr)) * N + Math.max(0, Math.min(N - 1, cc))]!
  return {
    sx: (at(r, c + 1) - at(r, c - 1)) / (2 * cell),
    sy: (at(r + 1, c) - at(r - 1, c)) / (2 * cell),
  }
}

// 主渲染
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
    // 双线性
    const h00 = h[r0 * N + c0]!
    const h01 = h[r0 * N + c1]!
    const h10 = h[r1 * N + c0]!
    const h11 = h[r1 * N + c1]!
    const hh = h00 * (1 - tx) * (1 - ty) + h01 * tx * (1 - ty) + h10 * (1 - tx) * ty + h11 * tx * ty
    const { sx, sy } = slopeAt(r0, c0)
    elevationColor(hh, sx, sy, img, (py * Wpx + px) * 4)
  }
}

// 叠加河流：把河道折线画到像素缓冲（Bresenham 风格的粗线段 + 抗锯齿近似）
function drawRiverLine(a: { x: number; y: number }, b: { x: number; y: number }, width: number): void {
  const ax = ((a.x - minX) / side) * Wpx
  const ay = ((a.y - minY) / side) * Hpx
  const bx = ((b.x - minX) / side) * Wpx
  const by = ((b.y - minY) / side) * Hpx
  const len = Math.hypot(bx - ax, by - ay)
  if (len < 0.5) return
  const steps = Math.ceil(len)
  for (let s = 0; s <= steps; s++) {
    const t = s / steps
    const x = ax + (bx - ax) * t
    const y = ay + (by - ay) * t
    const rad = width / 2
    for (let dy = -rad; dy <= rad; dy++) {
      for (let dx = -rad; dx <= rad; dx++) {
        const dd = Math.sqrt(dx * dx + dy * dy)
        if (dd > rad) continue
        const px = Math.round(x + dx)
        const py = Math.round(y + dy)
        if (px < 0 || px >= Wpx || py < 0 || py >= Hpx) continue
        const o = (py * Wpx + px) * 4
        const t2 = Math.max(0, 1 - dd / (rad + 0.5))
        const mix = Math.min(0.9, t2)
        const blue = [48, 104, 152] as const
        img[o] = img[o]! * (1 - mix) + blue[0] * mix
        img[o + 1] = img[o + 1]! * (1 - mix) + blue[1] * mix
        img[o + 2] = img[o + 2]! * (1 - mix) + blue[2] * mix
      }
    }
  }
}
for (const poly of riverPolys) {
  for (let k = 0; k + 1 < poly.length; k++) {
    drawRiverLine(poly[k]!, poly[k + 1]!, 2.2)
  }
}
// 主干更粗：流量最大的那条额外加粗
const main = riverPolys.slice().sort((a, b) => b.length - a.length)[0]
if (main) {
  for (let k = 0; k + 1 < main.length; k++) {
    drawRiverLine(main[k]!, main[k + 1]!, 3.4)
  }
}

// 叠加城市（金色点 + 光圈）
function drawCity(c: { r: number; c: number }, mastery: number): void {
  const px = Math.round(c.c / scale)
  const py = Math.round(c.r / scale)
  const radius = mastery > 0.7 ? 5 : mastery > 0.4 ? 4 : 3
  // 光晕
  for (let dy = -radius * 2; dy <= radius * 2; dy++) {
    for (let dx = -radius * 2; dx <= radius * 2; dx++) {
      const d2 = dx * dx + dy * dy
      const r2 = radius * 2
      if (d2 > r2 * r2) continue
      const x = px + dx
      const y = py + dy
      if (x < 0 || x >= Wpx || y < 0 || y >= Hpx) continue
      const o = (y * Wpx + x) * 4
      const t = Math.max(0, 1 - Math.sqrt(d2) / (radius * 1.4)) * 0.5
      img[o] = img[o]! * (1 - t) + 255 * t
      img[o + 1] = img[o + 1]! * (1 - t) + 200 * t
      img[o + 2] = img[o + 2]! * (1 - t) + 80 * t
    }
  }
  // 核心
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy > radius * radius) continue
      const x = px + dx
      const y = py + dy
      if (x < 0 || x >= Wpx || y < 0 || y >= Hpx) continue
      const o = (y * Wpx + x) * 4
      img[o] = 255
      img[o + 1] = 220
      img[o + 2] = 130
    }
  }
}

for (const c of placed) {
  drawCity(c.spot!, 0.5)
}

// ---------------------------------------------------- PNG 编码（无外部依赖）
function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const len = data.length
  const out = new Uint8Array(12 + len)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, len)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + len, crc32(out.subarray(4, 8 + len)))
  return out
}

// filter = 0 per scanline
const raw2 = new Uint8Array(Hpx * (1 + Wpx * 4))
for (let y = 0; y < Hpx; y++) {
  raw2[y * (1 + Wpx * 4)] = 0
  raw2.set(img.subarray(y * Wpx * 4, (y + 1) * Wpx * 4), y * (1 + Wpx * 4) + 1)
}

// zlib 存储（不压缩，简化；PNG 允许）
const blocks: Uint8Array[] = []
const MAX_BLOCK = 65535
for (let off = 0; off < raw2.length; off += MAX_BLOCK) {
  const len = Math.min(MAX_BLOCK, raw2.length - off)
  const last = off + len >= raw2.length
  const blk = new Uint8Array(5 + len)
  blk[0] = last ? 1 : 0
  blk[1] = len & 0xff
  blk[2] = (len >> 8) & 0xff
  blk[3] = (~len) & 0xff
  blk[4] = ((~len) >> 8) & 0xff
  blk.set(raw2.subarray(off, off + len), 5)
  blocks.push(blk)
}
const zlibBody = new Uint8Array(blocks.reduce((s, b) => s + b.length, 0))
let off = 0
for (const b of blocks) {
  zlibBody.set(b, off)
  off += b.length
}
// adler32
let a = 1
let b = 0
for (let i = 0; i < raw2.length; i++) {
  a = (a + raw2[i]!) % 65521
  b = (b + a) % 65521
}
const adler = ((b << 16) | a) >>> 0
const zlib = new Uint8Array(2 + zlibBody.length + 4)
zlib[0] = 0x78
zlib[1] = 0x01
zlib.set(zlibBody, 2)
new DataView(zlib.buffer).setUint32(2 + zlibBody.length, adler)

const ihdr = new Uint8Array(13)
const dv = new DataView(ihdr.buffer)
dv.setUint32(0, Wpx)
dv.setUint32(4, Hpx)
dv.setUint8(8, 8) // bit depth
dv.setUint8(9, 6) // RGBA
dv.setUint8(10, 0)
dv.setUint8(11, 0)
dv.setUint8(12, 0)

const png = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10,
  ...chunk('IHDR', ihdr),
  ...chunk('IDAT', zlib),
  ...chunk('IEND', new Uint8Array(0)),
])
writeFileSync('./scripts/_proto-terrain.png', png)
console.log('written scripts/_proto-terrain.png', (png.length / 1024).toFixed(0), 'KB')
