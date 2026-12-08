// Phase 2 v3 原型：无限连续地形（等值面海陆 + 等高线 + 地形迁就知识点）
//
// 关键设计（对齐 Minecraft 俯视地图效果）：
//   ① 高程是全局连续势函数 h(x,y)，海/陆由 h>0 判出 → 无缝海岸线，无世界边界
//   ② 知识点是「地形种子」：只决定它周围被压平成平原（就地，不迁走点）
//   ③ 视口内按需生成：视口在哪就采样哪，走出去是荒野/远海，无限延伸
//   ④ 等高线矢量层：山坡纹理（参考图灵魂）
//
// h(x,y) = 自然地形（多倍频噪声，可正可负 → 海陆）
//        − 知识场(x,y)（知识点密集处压低 → 平原）
//        × （1 − 距离衰减）

import { readFileSync, writeFileSync } from 'node:fs'
import { Simplex, fbm } from '../../packages/graph-engine/src/terrain.js'
import { computeTreeLayout } from '../../packages/graph-engine/src/index.js'

// ---------------------------------------------------- 知识点坐标
const raw = JSON.parse(readFileSync('./scripts/_kns.json', 'utf8')) as Array<{
  knowledge_id: string
  title: string
  parent_id: string | null
}>
const base = raw.map((r) => ({
  id: String(r.knowledge_id),
  title: String(r.title),
  parentId: r.parent_id ? String(r.parent_id) : null,
}))
const layout = computeTreeLayout(
  base.map((n) => ({ ...n, x: 0, y: 0, mastery: 0, difficulty: 1, type: 'c' as const })),
)
const nodes = base.map((n) => {
  const p = layout.positions.get(n.id)!
  return { id: n.id, title: n.title, x: p.x, y: p.y }
})
console.log(`知识点 ${nodes.length} 个`)

// ---------------------------------------------------- 空间网格加速（找最近知识点）
const GP = Math.max(40, Math.round(Math.sqrt(nodes.length) * 12))
let gMinX = Infinity
let gMinY = Infinity
let gMaxX = -Infinity
let gMaxY = -Infinity
for (const n of nodes) {
  gMinX = Math.min(gMinX, n.x)
  gMinY = Math.min(gMinY, n.y)
  gMaxX = Math.max(gMaxX, n.x)
  gMaxY = Math.max(gMaxY, n.y)
}
const grid = new Map<string, Array<{ x: number; y: number }>>()
const cellOf = (x: number, y: number): [number, number] => [
  Math.floor((x - gMinX) / GP),
  Math.floor((y - gMinY) / GP),
]
for (const n of nodes) {
  const [gx, gy] = cellOf(n.x, n.y)
  const k = `${gx},${gy}`
  const a = grid.get(k)
  if (a) a.push({ x: n.x, y: n.y })
  else grid.set(k, [{ x: n.x, y: n.y }])
}
/** 到最近**其他**知识点的距离（世界单位）。环形扩散搜索，找到就停。 */
function nearestDist(x: number, y: number, skipSelf = false): number {
  const [gx0, gy0] = cellOf(x, y)
  let best = Infinity
  for (let ring = 0; ring < 30; ring++) {
    for (let dy = -ring; dy <= ring; dy++) {
      for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue
        const a = grid.get(`${gx0 + dx},${gy0 + dy}`)
        if (!a) continue
        for (const p of a) {
          const d = Math.hypot(p.x - x, p.y - y)
          if (skipSelf && d < 1e-6) continue // 跳过自身
          if (d < best) best = d
        }
      }
    }
    // 已搜到的最近距离 < ring*GP - 余量 → 不可能更近
    if (best < ring * GP) break
  }
  return best
}

// ---------------------------------------------------- 地形势函数（连续、无限）
const SEED = 20260929
const contN = new Simplex(SEED)
const mtnN = new Simplex(SEED ^ 0x9e3779b9)
const warpN = new Simplex(SEED ^ 0x5f356495)
const hillN = new Simplex(SEED ^ 0x85ebca6b)

// 尺度：以知识点平均间距为「世界尺度」单位
let avgSpacing = 0
{
  let s = 0
  for (const n of nodes) s += nearestDist(n.x, n.y, true)
  avgSpacing = s / nodes.length
}
console.log(`平均最近邻距 = ${avgSpacing.toFixed(0)} 世界单位`)

const U = avgSpacing * 2.2 // 地貌基本波长（一个「山头」跨约 2 个知识点间距）

function warp(x: number, y: number): [number, number] {
  const s = 1 / U
  const wx = fbm(warpN, x * s * 0.5, y * s * 0.5, 3) * 0.35 * U
  const wy = fbm(warpN, x * s * 0.5 + 137, y * s * 0.5 + 71, 3) * 0.35 * U
  return [x + wx, y + wy]
}

/** 自然地形高程（不含知识点影响）：值域约 [-1,1]，>0 陆、<0 海。 */
function naturalTerrain(x: number, y: number): number {
  const [wx, wy] = warp(x, y)
  const s = 1 / U
  // 大陆基底：低频，决定海陆大势。
  // 幅度放到 1.7 → 约 35~40% 区域成海（参考图的海占比）
  const cont = fbm(contN, wx * s * 0.42, wy * s * 0.42, 4)
  // 山脉：ridged（陆地上凸起）
  const m = fbm(mtnN, wx * s * 1.05 + 31, wy * s * 1.05 + 17, 5)
  const ridge = Math.pow(Math.max(0, 1 - Math.abs(m)), 1.8)
  // 丘陵细节
  const hill = fbm(hillN, wx * s * 2.6, wy * s * 2.6, 4)
  // 合成：cont 主导海陆（0 阈值切海陆），山脉抬升
  return cont * 1.7 + ridge * 0.5 + hill * 0.1
}

/**
 * 知识场（0~1）：知识点密集处接近 1，远处衰减到 0。
 * 关键：不是「硬边圆盘」，而是连续衰减（多点核叠加），这样平原边界
 * 由知识点的天然分布决定 → 有机形状，无硬边。
 */
function knowledgeField(x: number, y: number): number {
  const [gx0, gy0] = cellOf(x, y)
  // 收集邻域内所有知识点，用核叠加（越大越接近 1，避免硬边）
  let best = 0
  const R = avgSpacing * 3.2
  for (let ring = 0; ring < 8; ring++) {
    for (let dy = -ring; dy <= ring; dy++) {
      for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue
        const a = grid.get(`${gx0 + dx},${gy0 + dy}`)
        if (!a) continue
        for (const p of a) {
          const d = Math.hypot(p.x - x, p.y - y)
          if (d >= R) continue
          // 平滑核：中心 1、边缘 0
          const t = 1 - d / R
          const v = t * t * (3 - 2 * t)
          if (v > best) best = v
        }
      }
    }
    if (best > 0.999) break
  }
  return best
}

// ---------------------------------------------------- 视口（模拟 GraphView 看中央）
const viewW = 900
const viewH = 900

// 视口中心 = 知识点质心（可拖动 → 无限延伸）
let cxV = 0
let cyV = 0
for (const n of nodes) {
  cxV += n.x
  cyV += n.y
}
cxV /= nodes.length
cyV /= nodes.length

// 视口世界宽度：包住所有知识点 + 30%
let sx = gMaxX - gMinX
let sy = gMaxY - gMinY
const viewSpan = Math.max(sx, sy) * 1.28
const px2world = viewSpan / viewW
const wx0 = cxV - viewSpan / 2
const wy0 = cyV - viewSpan / 2

const N = viewW // 每像素一个采样（900²）
const h = new Float32Array(N * N)
const kf = new Float32Array(N * N)
for (let py = 0; py < N; py++) {
  for (let px = 0; px < N; px++) {
    const wx = wx0 + px * px2world
    const wy = wy0 + py * px2world
    const nat = naturalTerrain(wx, wy)
    const k = knowledgeField(wx, wy)
    kf[py * N + px] = k
    // 知识场越高 → 越压平（但留一点微起伏，不死平）
    // k=1 → h≈0.40 + 微起伏；k=0 → 纯自然地形
    const target = 0.40 + nat * 0.06 // 平原高度 + 保留一丝自然起伏
    h[py * N + px] = nat * (1 - k) + target * k
  }
}

// ---------------------------------------------------- 色带 + hillshade（参考图配色）
const img = new Uint8Array(N * N * 4)

function colorOf(hh: number, sx: number, sy: number, out: Uint8Array, o: number): void {
  let r: number, g: number, b: number
  // 参考图配色：深蓝海 → 浅滩 → 沙滩 → 亮绿平原/林 → 浅绿丘陵 → 米白高地 → 灰岩
  if (hh < 0) {
    // 海：浅滩青 → 深海蓝
    const t = Math.max(0, Math.min(1, hh / -0.55)) // 0 浅 → 1 深
    r = 60 - 42 * t
    g = 130 - 78 * t
    b = 175 - 63 * t
  } else if (hh < 0.05) {
    // 沙滩（窄带）
    const t = hh / 0.05
    r = 216 - 30 * t
    g = 204 - 24 * t
    b = 156 - 30 * t
  } else if (hh < 0.34) {
    // 亮绿平原/森林（主色）
    const t = (hh - 0.05) / 0.29
    r = 92 + 26 * t
    g = 158 + 22 * t
    b = 70 + 16 * t
  } else if (hh < 0.52) {
    // 浅绿丘陵
    const t = (hh - 0.34) / 0.18
    r = 118 + 30 * t
    g = 180 - 4 * t
    b = 86 + 30 * t
  } else if (hh < 0.70) {
    // 米白高地（岩/雪）
    const t = (hh - 0.52) / 0.18
    r = 148 + 66 * t
    g = 176 + 4 * t
    b = 116 + 36 * t
  } else {
    // 岩顶
    const t = Math.min(1, (hh - 0.70) / 0.2)
    r = 214 - 26 * t
    g = 180 + 20 * t
    b = 152 + 50 * t
  }
  // hillshade：光来自西北
  const nl = Math.sqrt(sx * sx + sy * sy + 1)
  const light = ((-sx / nl) * -0.5 + (-sy / nl) * -0.5 + (1 / nl) * 0.7) / 1.0
  const k = 0.86 + 0.26 * light
  out[o] = r * k
  out[o + 1] = g * k
  out[o + 2] = b * k
  out[o + 3] = 255
}

function slAt(px: number, py: number): { sx: number; sy: number } {
  const at = (x: number, y: number): number =>
    h[Math.max(0, Math.min(N - 1, y)) * N + Math.max(0, Math.min(N - 1, x))]!
  return {
    sx: (at(px + 1, py) - at(px - 1, py)) / (2 * px2world),
    sy: (at(px, py + 1) - at(px, py - 1)) / (2 * px2world),
  }
}

for (let py = 0; py < N; py++) {
  for (let px = 0; px < N; px++) {
    const i = py * N + px
    const { sx, sy } = slAt(px, py)
    colorOf(h[i]!, sx, sy, img, i * 4)
  }
}

// ---------------------------------------------------- 等高线（矢量层，参考图灵魂）
// 对每个像素，若相邻像素跨越某等高线层级 → 加深。
const levels = [0.10, 0.18, 0.26, 0.34, 0.42, 0.50, 0.58, 0.66]
function contourHit(h0: number, h1: number): boolean {
  for (const L of levels) {
    if ((h0 < L && h1 >= L) || (h0 >= L && h1 < L)) return true
  }
  return false
}
for (let py = 1; py < N - 1; py++) {
  for (let px = 1; px < N - 1; px++) {
    const i = py * N + px
    const hc = h[i]!
    if (hc < 0.06) continue // 只在陆上画
    const hx = h[i + 1]!
    const hy = h[i + N]!
    if (contourHit(hc, hx) || contourHit(hc, hy)) {
      const o = i * 4
      // 等高线：暗绿细线
      img[o] = img[o]! * 0.62
      img[o + 1] = img[o + 1]! * 0.68
      img[o + 2] = img[o + 2]! * 0.6
    }
  }
}

// ---------------------------------------------------- 河流（低洼汇流）
const downR = new Int16Array(N * N).fill(-1)
const downC = new Int16Array(N * N).fill(-1)
for (let py = 0; py < N; py++) {
  for (let px = 0; px < N; px++) {
    const i = py * N + px
    let bestH = h[i]!
    let br = -1
    let bc = -1
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue
        const nx = px + dx
        const ny = py + dy
        if (nx < 0 || nx >= N || ny < 0 || ny >= N) continue
        const hh = h[ny * N + nx]!
        if (hh < bestH) {
          bestH = hh
          br = ny
          bc = nx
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
const flowSorted = Array.from(flow).sort((a, b) => b - a)
const riverThresh = flowSorted[Math.floor(N * N * 0.012)] ?? Infinity
const isRiver = (i: number): boolean => flow[i]! >= riverThresh
const hasUp = new Uint8Array(N * N)
for (let i = 0; i < N * N; i++) {
  if (!isRiver(i)) continue
  const dr = downR[i]!
  const dc = downC[i]!
  if (dr >= 0 && isRiver(dr * N + dc)) hasUp[dr * N + dc] = 1
}
// 河画成 1px 深蓝线
let riverPx = 0
for (let s = 0; s < N * N; s++) {
  if (!isRiver(s) || hasUp[s]) continue
  let i = s
  const seen = new Set<number>()
  for (let step = 0; step < 8 * N; step++) {
    if (seen.has(i)) break
    seen.add(i)
    const o = i * 4
    if (h[i]! >= 0.04) {
      img[o] = 48
      img[o + 1] = 96
      img[o + 2] = 150
      riverPx++
    }
    if (h[i]! < 0) break
    const dr = downR[i]!
    const dc = downC[i]!
    if (dr < 0) break
    i = dr * N + dc
  }
}
console.log(`rivers px: ${riverPx}`)

// ---------------------------------------------------- 城市点
function drawCity(x: number, y: number): void {
  const px = Math.round((x - wx0) / px2world)
  const py = Math.round((y - wy0) / px2world)
  const rad = 2
  for (let dy = -rad - 1; dy <= rad + 1; dy++) {
    for (let dx = -rad - 1; dx <= rad + 1; dx++) {
      const X = px + dx
      const Y = py + dy
      if (X < 0 || X >= N || Y < 0 || Y >= N) continue
      const o = (Y * N + X) * 4
      const d = Math.hypot(dx, dy)
      if (d <= rad) {
        img[o] = 250
        img[o + 1] = 224
        img[o + 2] = 130
      } else if (d <= rad + 1) {
        img[o] = img[o]! * 0.5 + 90
        img[o + 1] = img[o + 1]! * 0.5 + 70
        img[o + 2] = img[o + 2]! * 0.5 + 20
      }
    }
  }
}
for (const n of nodes) drawCity(n.x, n.y)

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
const raw2 = new Uint8Array(N * (1 + N * 4))
for (let y = 0; y < N; y++) {
  raw2[y * (1 + N * 4)] = 0
  raw2.set(img.subarray(y * N * 4, (y + 1) * N * 4), y * (1 + N * 4) + 1)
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
dv.setUint32(0, N)
dv.setUint32(4, N)
dv.setUint8(8, 8)
dv.setUint8(9, 6)
const png = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10,
  ...chunk('IHDR', ihdr),
  ...chunk('IDAT', zlib),
  ...chunk('IEND', new Uint8Array(0)),
])
writeFileSync('./scripts/_proto-v3.png', png)
console.log('written scripts/_proto-v3.png', (png.length / 1024).toFixed(0), 'KB')
