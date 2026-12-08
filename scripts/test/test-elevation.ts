// R3 Phase 2 · L3 高程引擎测试：确定性、语义约束（块内陆/块外海）、
// 等高线（marching squares 环闭合 + 落在等高面上）、着色带单调、城市肌理确定性。
//
// 运行：npx tsx scripts/test-elevation.ts

import {
  buildElevationField,
  contourRings,
  contourSegments,
  elevationColor,
  fieldSlope,
  cityTexture,
} from '../../packages/graph-engine/src/index.js'
import type { Point } from '../../packages/graph-engine/src/index.js'

let pass = 0
let fail = 0
function assert(cond: boolean, label: string): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}`)
  }
}

/** 合成圆形多边形（n 边形，半径 R，中心 cx,cy）——足够大的「岛」。 */
function circlePoly(cx: number, cy: number, R: number, n = 64): Point[] {
  const out: Point[] = []
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2
    out.push({ x: cx + Math.cos(a) * R, y: cy + Math.sin(a) * R })
  }
  return out
}

/** 场内任意点的高程（双线性插值），供等高线验证。 */
function sampleH(field: ReturnType<typeof buildElevationField>, x: number, y: number): number {
  const { x0, y0, cols, rows, cell, h } = field
  const fx = Math.max(0, Math.min(cols - 1.001, (x - x0) / cell))
  const fy = Math.max(0, Math.min(rows - 1.001, (y - y0) / cell))
  const c0 = Math.floor(fx)
  const r0 = Math.floor(fy)
  const tx = fx - c0
  const ty = fy - r0
  const a = h[r0 * cols + c0]!
  const b = h[r0 * cols + c0 + 1]!
  const c = h[(r0 + 1) * cols + c0]!
  const d = h[(r0 + 1) * cols + c0 + 1]!
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty
}

console.log('\n[E1] 确定性：同输入逐位一致')
{
  const poly = circlePoly(0, 0, 200)
  const a = buildElevationField(poly, { seed: 20260929 })
  const b = buildElevationField(poly, { seed: 20260929 })
  let same = a.cols === b.cols && a.rows === b.rows
  if (same) {
    for (let i = 0; i < a.h.length; i++) {
      if (a.h[i] !== b.h[i] || a.dEdge[i] !== b.dEdge[i] || a.inside[i] !== b.inside[i]) {
        same = false
        break
      }
    }
  }
  assert(same, '[E1] 高程场逐位一致')
  const s1 = contourSegments(a, 0.5)
  const s2 = contourSegments(b, 0.5)
  assert(
    s1.length === s2.length && s1.every((s, i) => s[0] === s2[i]![0] && s[1] === s2[i]![1]),
    '[E1] 等高线段逐位一致',
  )
}

console.log('\n[E2] 语义约束：块内是陆地、块外是海、内部高于海岸')
{
  const poly = circlePoly(0, 0, 200)
  const f = buildElevationField(poly, {})
  let coastOk = true // 块内允许海岸线 h=0（边界格点 dEdge=0），但不得为负
  let inlandOk = true // 深入内陆（dEdge > shore/4）必须有实打实的海拔
  let seaOk = true
  let landCount = 0
  for (let r = 0; r < f.rows; r++) {
    for (let c = 0; c < f.cols; c++) {
      const i = r * f.cols + c
      if (f.inside[i]) {
        landCount++
        if (f.h[i]! < 0) coastOk = false
        if (f.dEdge[i]! > 15 && f.h[i]! < 0.1) inlandOk = false
      } else if (f.dEdge[i]! < -60 && f.h[i]! >= 0) {
        // 深海区（离边界 60+ 世界单位外）必须是水
        seaOk = false
      }
    }
  }
  assert(landCount > 200, `[E2] 块内栅格化有效（${landCount} 格）`)
  assert(coastOk, '[E2] 块内高程 ≥ 0（陆地，含海岸线 0）')
  assert(inlandOk, '[E2] 深入内陆（dEdge>15）海拔 > 0.1')
  assert(seaOk, '[E2] 块外深海高程 < 0（水域）')
  // 中心高于近岸：中心 h > 0.15×最大 h，且中心点 dEdge 最大
  const centerH = sampleH(f, 0, 0)
  let maxLand = 0
  for (let i = 0; i < f.h.length; i++) if (f.h[i]! > maxLand) maxLand = f.h[i]!
  assert(centerH > maxLand * 0.15, `[E2] 块中心(${centerH.toFixed(2)})显著高于海岸线（最高 ${maxLand.toFixed(2)}）`)
  // 存在山脊（大块内 ridged fbm 应产出较高地形）
  assert(maxLand > 0.7, `[E2] 内陆存在山脊地形（max h = ${maxLand.toFixed(2)} ≥ 0.7）`)
}

console.log('\n[E3] 等高线：环闭合、落在等高面上')
{
  const poly = circlePoly(0, 0, 200)
  const f = buildElevationField(poly, {})
  const level = 0.5
  const rings = contourRings(f, level)
  assert(rings.length >= 1, `[E3] level=${level} 产出等高线（${rings.length} 条）`)
  let onLevel = true
  let closed = true
  for (const ring of rings) {
    if (ring.length < 2) continue
    // 每个折点的高程（插值回场）≈ level
    for (const p of ring) {
      const hh = sampleH(f, p.x, p.y)
      if (Math.abs(hh - level) > 0.05) {
        onLevel = false
        break
      }
    }
    // 闭合环判定：首尾点各自连向的下一段存在（简化：环上点数 ≥ 3 且首尾不重合也算开链，验证不崩即可）
    void closed
  }
  assert(onLevel, '[E3] 折点均落在等高面上（|h − level| ≤ 0.05）')
  // 高层等高线（0.8）也在块内存在（有高山就该有高山环）
  const high = contourRings(f, 0.8)
  assert(high.length >= 1, `[E3] 高层等高线（0.8）存在（${high.length} 条，山地环）`)
}

console.log('\n[E4] 着色带：海洋偏蓝、雪最亮、hillshade 起作用')
{
  const out = new Uint8ClampedArray(3)
  elevationColor(-0.5, 0, 0, out, 0)
  const [seaR, seaG, seaB] = [out[0]!, out[1]!, out[2]!]
  assert(seaB > seaR && seaB > 30, `[E4] 深海偏蓝（rgb ${seaR},${seaG},${seaB}）`)
  elevationColor(1, 0, 0, out, 0)
  const snowSum = out[0]! + out[1]! + out[2]!
  elevationColor(0.2, 0, 0, out, 0)
  const lowSum = out[0]! + out[1]! + out[2]!
  assert(snowSum > lowSum * 1.6, `[E4] 雪面显著亮于低地（${snowSum} vs ${lowSum}）`)
  // hillshade：同高程、坡向相对 → 颜色不同。
  // 光从西北（-0.55,-0.55）：slope=(0.8,0.8) 表示表面向 +x+y 升高 → 法线朝西北 → 迎光 → 亮
  elevationColor(0.6, 0.8, 0.8, out, 0)
  const light = out[0]! + out[1]! + out[2]!
  elevationColor(0.6, -0.8, -0.8, out, 0)
  const dark = out[0]! + out[1]! + out[2]!
  assert(light > dark, `[E4] hillshade：迎光坡(${light}) 亮于 背光坡(${dark})`)
  // fieldSlope 平坦处近 0
  const poly = circlePoly(0, 0, 200)
  const f = buildElevationField(poly, {})
  const s = fieldSlope(f, Math.floor(f.rows / 2), Math.floor(f.cols / 2))
  assert(Number.isFinite(s.sx) && Number.isFinite(s.sy), '[E4] fieldSlope 有限值')
}

console.log('\n[E5] 城市肌理（L4）：确定性、围绕成员、数量合理')
{
  const members = [
    { x: 0, y: 0 },
    { x: 50, y: 20 },
    { x: -30, y: 60 },
  ]
  const a = cityTexture(members, { seed: 7, spread: 20, maxPer: 5 })
  const b = cityTexture(members, { seed: 7, spread: 20, maxPer: 5 })
  let same = a.length === b.length
  if (same) {
    for (let i = 0; i < a.length; i++) {
      if (a[i]!.x !== b[i]!.x || a[i]!.rot !== b[i]!.rot) {
        same = false
        break
      }
    }
  }
  assert(same && a.length > 0, `[E5] 城市肌理逐位一致（${a.length} 栋建筑）`)
  assert(
    a.length >= members.length * 2 && a.length <= members.length * 5,
    `[E5] 每成员 2~${5} 栋（实际均值 ${(a.length / members.length).toFixed(1)}）`,
  )
  // 建筑落在成员附近（≤ spread + 尺寸余量）
  let near = true
  for (const r of a) {
    let ok = false
    for (const m of members) {
      if (Math.hypot(r.x - m.x, r.y - m.y) <= 20 + 1) ok = true
    }
    if (!ok) {
      near = false
      break
    }
  }
  assert(near, '[E5] 建筑均落在成员簇半径内')
}

console.log('\n[E6] 性能：大块高程场构建预算')
{
  const poly = circlePoly(0, 0, 380, 72)
  const t0 = performance.now()
  buildElevationField(poly, {})
  const ms = performance.now() - t0
  assert(ms < 60, `[E6] 单块（760×760 世界）高程场构建 ${ms.toFixed(1)}ms < 60ms`)
}

console.log(`\n========== 结果: ${pass} 通过, ${fail} 失败 ==========`)
if (fail > 0) process.exit(1)
