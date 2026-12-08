import { buildElevationField, contourRings } from '../../packages/graph-engine/src/elevation.js'

const circlePoly = (cx: number, cy: number, r: number) =>
  Array.from({ length: 64 }, (_, i) => {
    const a = (i / 64) * Math.PI * 2
    return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r }
  })

for (const r of [120, 200, 380]) {
  const f = buildElevationField(circlePoly(0, 0, r), {})
  let mn = 9
  let mx = -9
  let land = 0
  let sum = 0
  for (let i = 0; i < f.h.length; i++) {
    if (!f.inside[i]) continue
    land++
    const v = f.h[i]!
    if (v < mn) mn = v
    if (v > mx) mx = v
    sum += v
  }
  const buckets = new Array(8).fill(0)
  for (let i = 0; i < f.h.length; i++) {
    if (!f.inside[i]) continue
    const b = Math.min(7, Math.max(0, Math.floor(f.h[i]! * 8)))
    buckets[b]++
  }
  const c22 = contourRings(f, 0.22)
  const c40 = contourRings(f, 0.4)
  const c58 = contourRings(f, 0.58)
  const stat = (rs: typeof c22) =>
    rs.length === 0
      ? 'none'
      : `${rs.length}(max${Math.max(...rs.map((r) => r.length))}/${rs.reduce((s, r) => s + r.length, 0)})`
  console.log(
    `r=${r} land=${land} min=${mn.toFixed(3)} max=${mx.toFixed(3)} mean=${(sum / land).toFixed(3)} | hist ${buckets
      .map((b) => ((b / land) * 100).toFixed(0))
      .join('/')}% | rings 0.22=${stat(c22)} 0.4=${stat(c40)} 0.58=${stat(c58)}`,
  )
}
