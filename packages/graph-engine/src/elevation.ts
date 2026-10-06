// 语义高程地形（R3 Phase 2 · L3「高程/等高线」+ L4「城市质感」地基）。
//
// 在 R3-b4「独立斑块」之上叠加**真实地貌**：
//   - 高程场是位置的**确定性纯函数**（与 terrain.ts 同一套 Simplex/fbm、同一 seed 家族）；
//   - 语义约束「块内是陆地、块间是海」：块内有符号边界距离（chamfer 变换）调制
//     基础抬升（海岸 0 → 内陆 1），叠加 ridged fbm 山脊——块内出现平原与山脉，
//     块间 gap 形成海峡/深海，海岸线即块多边形本身；
//   - marching squares 从粗网格提取**等高线**（世界坐标折线，闭合环或边缘开链），
//     供矢量层绘制（缩放不糊）；
//   - elevationColor：高程 + 坡度 → RGB 暗色卫星图色带（深海→浅滩→低地→丘陵→
//     岩→雪）+ hillshade 光照。粗网格直接产出 ImageData，drawImage 平滑放大
//     （颜色是低频信息，网格分辨率即够；高频细节由矢量等高线层承担）；
//   - cityTexture（L4）：成员点周围确定性生成小矩形群（城镇肌理/城市灯光的载体）。
//
// 纯函数、无副作用、确定性：结构不变则输出逐位一致。

import type { Point } from './partition.js'
import { Simplex, fbm, mulberry32 } from './terrain.js'

export interface ElevationOptions {
  /** 噪声种子（确定性），默认 20260929（与 terrain 一致）。 */
  seed?: number
  /** 采样步长（世界坐标）。默认 = bbox 短边/96，夹在 [2.5, 20]。 */
  cell?: number
  /** 海岸抬升带宽（世界单位）：块边界内该距离内从 0 升到基准。默认 = 短边×0.15。 */
  shore?: number
  /** 山脉基础波长（世界单位）。默认 = shore×3（块内 2~3 个山头）。 */
  ridgeScale?: number
  /** 山脊 fbm 倍频数，默认 4。 */
  octaves?: number
}

/** 一个块的高程场（局部网格，世界坐标 = x0 + col×cell）。 */
export interface ElevationField {
  /** 网格原点（世界坐标）。 */
  x0: number
  y0: number
  cols: number
  rows: number
  cell: number
  /** 高程 [-1,1]：<0 海、>0 陆。行主序，长度 cols×rows。 */
  h: Float32Array
  /** 块内掩码（多边形栅格化）。 */
  inside: Uint8Array
  /** 到块边界的有符号距离（世界单位，块内正、块外负，chamfer 近似）。 */
  dEdge: Float32Array
}

// ---------------------------------------------------------------- 距离场

/**
 * 多边形栅格化（扫描线，偶奇规则）→ 0/1 掩码。
 * 网格点取格心 (x0+(c+0.5)·cell, y0+(r+0.5)·cell)，避免与边界精确相交的退化。
 */
function rasterize(
  poly: Point[],
  x0: number,
  y0: number,
  cols: number,
  rows: number,
  cell: number,
): Uint8Array {
  const mask = new Uint8Array(cols * rows)
  const n = poly.length
  if (n < 3) return mask
  for (let r = 0; r < rows; r++) {
    const y = y0 + (r + 0.5) * cell
    // 收集本行与多边形各边的交点 x
    const xs: number[] = []
    for (let i = 0; i < n; i++) {
      const a = poly[i]!
      const b = poly[(i + 1) % n]!
      if (a.y === b.y) continue
      const yMin = Math.min(a.y, b.y)
      const yMax = Math.max(a.y, b.y)
      if (y < yMin || y >= yMax) continue
      xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x))
    }
    if (xs.length < 2) continue
    xs.sort((p, q) => p - q)
    // 偶奇填充：[x0,x1] 内的点在内部
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k]! - x0) / cell - 0.5))
      const c1 = Math.min(cols - 1, Math.floor((xs[k + 1]! - x0) / cell - 0.5))
      for (let c = c0; c <= c1; c++) mask[r * cols + c] = 1
    }
  }
  return mask
}

/**
 * 两遍 chamfer 距离变换（3-4 权重 ≈ 欧氏 ×cell）。
 * 返回 dEdge（世界单位）：inside 格点到掩码边界的距离为正，outside 为负。
 */
function chamferSignedDistance(
  mask: Uint8Array,
  cols: number,
  rows: number,
  cell: number,
): Float32Array {
  // 内部格点的初始距离：inside=大、outside=大（待传播）；边界 = 0
  const INF = 1e9
  const d = new Float32Array(cols * rows)
  for (let i = 0; i < d.length; i++) d[i] = INF
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const m = mask[r * cols + c]!
      const left = c > 0 ? mask[r * cols + c - 1] : m
      const right = c < cols - 1 ? mask[r * cols + c + 1] : m
      const up = r > 0 ? mask[(r - 1) * cols + c] : m
      const down = r < rows - 1 ? mask[(r + 1) * cols + c] : m
      // 与异类相邻（或画布边缘的 outside）→ 边界
      if (
        left !== m || right !== m || up !== m || down !== m ||
        c === 0 || c === cols - 1 || r === 0 || r === rows - 1
      ) {
        // 画布边缘若在块内深部（理论上 pad 保证不会），仍按边界处理——保守
        d[r * cols + c] = 0
      }
    }
  }
  const D1 = cell
  const D2 = cell * 1.4
  // 前向（左上 → 右下）
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c
      let v = d[i]!
      if (r > 0) {
        v = Math.min(v, d[(r - 1) * cols + c]! + D1)
        if (c > 0) v = Math.min(v, d[(r - 1) * cols + c - 1]! + D2)
        if (c < cols - 1) v = Math.min(v, d[(r - 1) * cols + c + 1]! + D2)
      }
      if (c > 0) v = Math.min(v, d[i - 1]! + D1)
      d[i] = v
    }
  }
  // 后向（右下 → 左上）
  for (let r = rows - 1; r >= 0; r--) {
    for (let c = cols - 1; c >= 0; c--) {
      const i = r * cols + c
      let v = d[i]!
      if (r < rows - 1) {
        v = Math.min(v, d[(r + 1) * cols + c]! + D1)
        if (c < cols - 1) v = Math.min(v, d[(r + 1) * cols + c + 1]! + D2)
        if (c > 0) v = Math.min(v, d[(r + 1) * cols + c - 1]! + D2)
      }
      if (c < cols - 1) v = Math.min(v, d[i + 1]! + D1)
      d[i] = v
    }
  }
  // 有符号化：inside 正、outside 负
  const out = new Float32Array(cols * rows)
  for (let i = 0; i < d.length; i++) {
    const dd = d[i]! >= INF ? cell * 4 : d[i]!
    out[i] = mask[i] ? dd : -dd
  }
  return out
}

// ---------------------------------------------------------------- 高程场

/**
 * 为一个块构建高程场。
 *
 * 高程语义：
 *   - 块内：h = base(dEdge) × (0.4 + 0.6·ridge)——base 从海岸 0 平滑升到内陆 1
 *     （带宽 shore），ridge = ridged fbm 山脊（平原 ~0.4、山脊 ~1.0）；
 *   - 块外（海）：h = −0.62·smoothstep(−dEdge / (2·shore))，岸边 0 → 深海 −0.62，
 *     叠加微小波纹噪声（保持 < 0）。
 */
export function buildElevationField(polygon: Point[], opts: ElevationOptions = {}): ElevationField {
  if (polygon.length < 3) {
    return { x0: 0, y0: 0, cols: 2, rows: 2, cell: 1, h: new Float32Array(4), inside: new Uint8Array(4), dEdge: new Float32Array(4) }
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of polygon) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  const short = Math.max(1, Math.min(maxX - minX, maxY - minY))
  const cell = opts.cell != null && opts.cell > 0 ? opts.cell : Math.max(2.5, Math.min(20, short / 96))
  const shore = opts.shore != null && opts.shore > 0 ? opts.shore : short * 0.1
  const ridgeScale = opts.ridgeScale != null && opts.ridgeScale > 0 ? opts.ridgeScale : shore * 3
  const octaves = Math.max(1, Math.round(opts.octaves != null ? opts.octaves : 4))

  // pad：海面波及范围（深海过渡 2·shore + 余量）
  const pad = shore * 2.6 + cell * 2
  const x0 = minX - pad
  const y0 = minY - pad
  const cols = Math.max(2, Math.min(180, Math.ceil((maxX - minX + pad * 2) / cell) + 1))
  const rows = Math.max(2, Math.min(180, Math.ceil((maxY - minY + pad * 2) / cell) + 1))

  const inside = rasterize(polygon, x0, y0, cols, rows, cell)
  const dEdge = chamferSignedDistance(inside, cols, rows, cell)

  const seed = opts.seed != null ? opts.seed >>> 0 : 20260929
  const ridgeN = new Simplex(seed)
  // 山脊波长 = 块短边的 ~1/2（舒展丘峦，非细密面条）
  const ridgeFreq = 1 / (short * 0.42)

  // 连通域：rasterize 只给掩码，取最大连通域作为「本块主体」——散落的
  // 噪点小片（形态学边角）不再单独长山，避免块外散点像素与海面冲突。
  const comp = largestComponent(inside, cols, rows)
  const h = new Float32Array(cols * rows)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c
      if (!inside[i]) {
        // 块外：统一填「远海」高（-0.62）——见下方着色说明，块外贴图最终整体透明，
        // 这里只需保证透明像素外缘不出现亮/暗杂色（纯色即最干净）。
        h[i] = -0.62
        continue
      }
      const d = dEdge[i]!
      // —— 低阻尼红噪声（2 octave）作为基底，再叠一层ridged。
      // 关键：把波长拉到「块短边的 ~1/2」量级并限制倍频数，山体是舒展的丘峦
      // 而不是细密面条；海拔上限压到 0.78，避免大面积雪白顶（原 1.0 → 白花花）。
      const wx = x0 + c * cell
      const wy = y0 + r * cell
      const base = fbm(ridgeN, wx / (short * 0.55), wy / (short * 0.55), 3) * 0.5 + 0.5
      // 山脊（ridged）：1−|m|，只在较窄波长上叠，且权重低
      const m = fbm(ridgeN, wx * ridgeFreq, wy * ridgeFreq, Math.min(3, octaves))
      const ridge = Math.pow(Math.max(0, 1 - Math.abs(m)), 2)
      // 海岸抬升：0 → 1 的 smoothstep（shore 带宽内）；带宽收到短边 10%，
      // 内陆更快达到基准高度，块内部才有足够的垂直空间长山。
      const t = Math.min(1, Math.max(0, d) / shore)
      const shoreRamp = t * t * (3 - 2 * t)
      // 主体高度：低地 0.12 → 丘陵 0.45 → 山峰 ~0.78（不再到雪线）
      const land = 0.12 + 0.72 * (0.5 * base + 0.5 * ridge)
      h[i] = shoreRamp * Math.min(0.78, land)
      // 孤立噪点小片（非最大连通域）：压成近海平面，视觉上并入海岸
      if (comp[i] === 0) h[i] *= 0.35
    }
  }
  return { x0, y0, cols, rows, cell, h, inside, dEdge }
}

/**
 * 掩码最大 4-连通域（8 邻域用 4 邻域近似即可——贴图细节容差）。
 * 返回 0/1 标记：1 = 属于最大连通域，0 = 其余（孤立小片）。
 */
function largestComponent(mask: Uint8Array, cols: number, rows: number): Uint8Array {
  const label = new Int32Array(cols * rows).fill(-1)
  let best = -1
  let bestSize = 0
  let cur = 0
  const stack: number[] = []
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || label[s] !== -1) continue
    label[s] = cur
    stack.length = 0
    stack.push(s)
    let size = 0
    while (stack.length > 0) {
      const i = stack.pop()!
      size++
      const r = (i / cols) | 0
      const c = i - r * cols
      // 4 邻域
      const push = (rr: number, cc: number): void => {
        if (rr < 0 || rr >= rows || cc < 0 || cc >= cols) return
        const j = rr * cols + cc
        if (mask[j] && label[j] === -1) {
          label[j] = cur
          stack.push(j)
        }
      }
      push(r - 1, c)
      push(r + 1, c)
      push(r, c - 1)
      push(r, c + 1)
    }
    if (size > bestSize) {
      bestSize = size
      best = cur
    }
    cur++
  }
  const out = new Uint8Array(cols * rows)
  for (let i = 0; i < out.length; i++) if (label[i] === best) out[i] = 1
  return out
}

// ---------------------------------------------------------------- 等高线

/** 单条等高线的全部线段（世界坐标）。marching squares，线性插值交点。 */
export function contourSegments(field: ElevationField, level: number): Array<[number, number, number, number]> {
  const { x0, y0, cols, rows, cell, h } = field
  if (cols < 2 || rows < 2) return []
  const val = (r: number, c: number): number => h[r * cols + c]!
  const lerp = (a: number, b: number): number => {
    const t = (level - a) / (b - a)
    return Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : 0.5
  }
  // 格边交点的世界坐标。边键：H(r,c)=格点(r,c)-(r,c+1)，V(r,c)=(r,c)-(r+1,c)
  const segs: Array<[number, number, number, number]> = []
  const ptH = (r: number, c: number, a: number, b: number): [number, number] => {
    const t = lerp(a, b)
    return [x0 + (c + t) * cell, y0 + r * cell]
  }
  const ptV = (r: number, c: number, a: number, b: number): [number, number] => {
    const t = lerp(a, b)
    return [x0 + c * cell, y0 + (r + t) * cell]
  }
  for (let r = 0; r + 1 < rows; r++) {
    for (let c = 0; c + 1 < cols; c++) {
      const tl = val(r, c)
      const tr = val(r, c + 1)
      const br = val(r + 1, c + 1)
      const bl = val(r + 1, c)
      let m = 0
      if (tl >= level) m |= 1
      if (tr >= level) m |= 2
      if (br >= level) m |= 4
      if (bl >= level) m |= 8
      if (m === 0 || m === 15) continue
      // 四边的交点（需要时才算）
      const top = (): [number, number] => ptH(r, c, tl, tr)
      const right = (): [number, number] => ptV(r, c + 1, tr, br)
      const bottom = (): [number, number] => ptH(r + 1, c, bl, br)
      const left = (): [number, number] => ptV(r, c, tl, bl)
      const push = (p: [number, number], q: [number, number]): void => {
        segs.push([p[0], p[1], q[0], q[1]])
      }
      switch (m) {
        case 1: case 14: push(left(), top()); break
        case 2: case 13: push(top(), right()); break
        case 3: case 12: push(left(), right()); break
        case 4: case 11: push(right(), bottom()); break
        case 6: case 9: push(top(), bottom()); break
        case 7: case 8: push(left(), bottom()); break
        case 5: push(left(), top()); push(right(), bottom()); break // 鞍点（默认配对）
        case 10: push(top(), right()); push(left(), bottom()); break
      }
    }
  }
  return segs
}

/**
 * 把线段拼接成折线（闭合环或边缘开链）。
 * 端点按网格边键配对：等值线在网格内部连续，边缘截断处自然成为开链端点。
 */
export function contourRings(field: ElevationField, level: number): Point[][] {
  const segs = contourSegments(field, level)
  if (segs.length === 0) return []
  // 端点键：把坐标量化到 1e-4（同一边的交点由同一次插值算出，逐位相同）
  const key = (x: number, y: number): string => `${Math.round(x * 1e4)}:${Math.round(y * 1e4)}`
  const at = new Map<string, number[]>() // 端点 → 段索引
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!
    for (const [x, y] of [[s[0], s[1]], [s[2], s[3]]] as const) {
      const k = key(x, y)
      const arr = at.get(k)
      if (arr) arr.push(i)
      else at.set(k, [i])
    }
  }
  const used = new Uint8Array(segs.length)
  const lines: Point[][] = []
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue
    used[i] = 1
    const s = segs[i]!
    const line: Point[] = [
      { x: s[0], y: s[1] },
      { x: s[2], y: s[3] },
    ]
    // 向尾端延伸
    for (;;) {
      const tail = line[line.length - 1]!
      const cands = at.get(key(tail.x, tail.y))
      let next = -1
      if (cands) {
        for (const j of cands) {
          if (!used[j]) {
            next = j
            break
          }
        }
      }
      if (next < 0) break
      used[next] = 1
      const n = segs[next]!
      const nx = n[0]
      const ny = n[1]
      if (Math.abs(nx - tail.x) < 1e-6 && Math.abs(ny - tail.y) < 1e-6) line.push({ x: n[2], y: n[3] })
      else line.push({ x: nx, y: ny })
    }
    // 若闭合（尾端 == 首端）且长度足够 → 闭环
    const head = line[0]!
    const tail = line[line.length - 1]!
    if (Math.abs(head.x - tail.x) < 1e-6 && Math.abs(head.y - tail.y) < 1e-6 && line.length >= 4) {
      line.pop()
    }
    if (line.length >= 2) lines.push(line)
  }
  return lines
}

// ---------------------------------------------------------------- 着色

/**
 * 高程 + 坡度 → RGB（暗色卫星图色带 + hillshade）。
 * 写入 out[i], out[i+1], out[i+2]（RGBA 的 A 由调用方定）。
 *
 * 设计要点（避免「白花花的云团」）：
 *   - 色带整体**低饱和、暗调**，与 #0d1b2a 海面同族；不出现纯白（最高 ~浅岩灰）。
 *   - 陆地色带（h 0.10~0.72）：低地(56,82,54) → 丘陵(74,92,58)
 *     → 山地(104,102,86) → 岩顶(150,146,132)；岸滩仅极窄一条沙色。
 *   - hillshade 幅度收敛到 0.86~1.10（原 0.72~1.22 过曝），光仍来自西北。
 */
export function elevationColor(h: number, slopeX: number, slopeY: number, out: Uint8ClampedArray, i: number): void {
  // 色带断点（t = 色带内的归一位置，rgb 由两锚点插值）
  let t: number
  let a0: number, a1: number, a2: number
  let b0: number, b1: number, b2: number
  if (h < 0) {
    // 海（贴图外缘将整体透明，这里只作内边过渡）：远海 ~ (13,27,42)
    t = Math.max(0, Math.min(1, (h + 0.62) / 0.62))
    a0 = 13; a1 = 27; a2 = 42
    b0 = 20; b1 = 40; b2 = 60
  } else if (h < 0.06) {
    // 岸滩（极窄沙色带）
    t = h / 0.06
    a0 = 92; a1 = 88; a2 = 66
    b0 = 78; b1 = 82; b2 = 60
  } else if (h < 0.30) {
    // 低地绿
    t = (h - 0.06) / 0.24
    a0 = 56; a1 = 82; a2 = 54
    b0 = 66; b1 = 88; b2 = 56
  } else if (h < 0.50) {
    // 丘陵橄榄
    t = (h - 0.30) / 0.2
    a0 = 74; a1 = 92; a2 = 58
    b0 = 96; b1 = 96; b2 = 66
  } else if (h < 0.66) {
    // 山地岩
    t = (h - 0.50) / 0.16
    a0 = 104; a1 = 102; a2 = 86
    b0 = 132; b1 = 128; b2 = 114
  } else {
    // 岩顶（不再给纯白雪色——最高 ~(168,164,152)）
    t = Math.max(0, Math.min(1, (h - 0.66) / 0.06))
    a0 = 132; a1 = 128; a2 = 114
    b0 = 168; b1 = 164; b2 = 152
  }
  const r = a0 + (b0 - a0) * t
  const g = a1 + (b1 - a1) * t
  const b = a2 + (b2 - a2) * t
  // hillshade：法线 = (-slopeX, -slopeY, 1)/‖·‖，光从西北上方
  const nl = Math.sqrt(slopeX * slopeX + slopeY * slopeY + 1)
  const lx = -0.55
  const ly = -0.55
  const lz = 0.63
  const light = ((-slopeX / nl) * lx + (-slopeY / nl) * ly + (1 / nl) * lz) / Math.sqrt(lx * lx + ly * ly + lz * lz)
  // 亮度调制 0.86 ~ 1.10：温和的立体感，不产生高光斑
  const k = 0.86 + 0.24 * light
  out[i] = r * k
  out[i + 1] = g * k
  out[i + 2] = b * k
}

/** 网格差分坡度（1/世界单位）：供 elevationColor 的 hillshade。 */
export function fieldSlope(field: ElevationField, r: number, c: number): { sx: number; sy: number } {
  const { cols, rows, cell, h } = field
  const at = (rr: number, cc: number): number =>
    h[Math.max(0, Math.min(rows - 1, rr)) * cols + Math.max(0, Math.min(cols - 1, cc))]!
  const sx = (at(r, c + 1) - at(r, c - 1)) / (2 * cell)
  const sy = (at(r + 1, c) - at(r - 1, c)) / (2 * cell)
  return { sx, sy }
}

// ---------------------------------------------------------------- 城市肌理（L4）

/** 一个小建筑矩形（世界坐标，绕自身中心旋转）。 */
export interface BuildingRect {
  x: number
  y: number
  w: number
  h: number
  /** 旋转角（弧度，通常 0 或 ±π/8 内的确定性抖动）。 */
  rot: number
  /** 亮度微差 0..1（烘焙/绘制时按主题色调制）。 */
  shade: number
}

/**
 * 城镇肌理（L4）：每个成员点周围生成一小簇矩形「建筑」。
 * 确定性：PRNG 由 seed + 成员索引派生；数量与簇半径随成员间距自适应。
 * 用途：块贴图/矢量层上的「有人烟」质感；掌握度可映射为建筑亮度（城市灯光）。
 */
export function cityTexture(
  members: Array<{ x: number; y: number }>,
  opts: { seed?: number; spread?: number; maxPer?: number } = {},
): BuildingRect[] {
  const spread = opts.spread != null && opts.spread > 0 ? opts.spread : 26 // 簇半径（世界单位）
  const maxPer = Math.max(1, Math.round(opts.maxPer != null ? opts.maxPer : 5))
  const rnd = mulberry32((opts.seed != null ? opts.seed : 20260929) >>> 0)
  const out: BuildingRect[] = []
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!
    const count = 2 + Math.floor(rnd() * (maxPer - 1))
    for (let k = 0; k < count; k++) {
      const ang = rnd() * Math.PI * 2
      const rad = spread * Math.sqrt(rnd())
      const bx = m.x + Math.cos(ang) * rad
      const by = m.y + Math.sin(ang) * rad
      const w = spread * (0.22 + rnd() * 0.3)
      const hh = spread * (0.22 + rnd() * 0.3)
      out.push({
        x: bx,
        y: by,
        w,
        h: hh,
        rot: (rnd() - 0.5) * (Math.PI / 5),
        shade: 0.55 + rnd() * 0.45,
      })
    }
  }
  return out
}
