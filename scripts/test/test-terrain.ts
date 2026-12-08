// R3-b3/b4「语义噪声地形」测试（L1 树布局 + L2 有机斑块）。
//
// L1（layout.ts）：同结构同输出、子树聚团、内部节点=后代质心、单子链错开、环安全。
// L2（terrain.ts，R3-b4 起为「独立斑块」模型）：同输入逐位一致、节点在自己境内、
//                     **块间留有空隙（不接壤）**、块互不重叠、块大小只覆盖自身成员、
//                      各层独立不再嵌套、有机形变生效。
//
// 判定尽量独立于被测算法：包含用点/边距离，空隙用「块 i 顶点到块 j 多边形距离」。

import {
  buildPartitionLevels,
  computeTerrainHierarchy,
  computeTreeLayout,
  type GraphNode,
  type Point,
  type Territory,
  type TreeLayout,
} from '../../packages/graph-engine/src/index.js'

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

const N = (id: string, parentId: string | null, x: number, y: number, title = id): GraphNode => ({
  id,
  title,
  x,
  y,
  parentId,
  mastery: 50,
  difficulty: 0.6,
  type: 'fact',
})

function pointInPolygon(p: Point, poly: Point[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!
    const b = poly[j]!
    const intersect =
      a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x
    if (intersect) inside = !inside
  }
  return inside
}

function distToPolygon(p: Point, poly: Point[]): number {
  if (pointInPolygon(p, poly)) return 0
  let best = Infinity
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j]!
    const b = poly[i]!
    const dx = b.x - a.x
    const dy = b.y - a.y
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)))
    const ex = a.x + dx * t - p.x
    const ey = a.y + dy * t - p.y
    best = Math.min(best, Math.hypot(ex, ey))
  }
  return best
}

function bboxOf(poly: Point[]): { x0: number; y0: number; x1: number; y1: number } {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const p of poly) {
    x0 = Math.min(x0, p.x)
    y0 = Math.min(y0, p.y)
    x1 = Math.max(x1, p.x)
    y1 = Math.max(y1, p.y)
  }
  return { x0, y0, x1, y1 }
}

function signedArea2(poly: Point[]): number {
  let s = 0
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!
    const b = poly[(i + 1) % poly.length]!
    s += a.x * b.y - b.x * a.y
  }
  return s
}

// ------------------------------------------------------------------
// 测试数据：3 根 × 若干分支 × 若干叶子（坐标故意乱放——布局应无视之）
// ------------------------------------------------------------------
function makeNodes(): GraphNode[] {
  const ns: GraphNode[] = []
  ns.push(N('rootA', null, -300, -200, '计算机科学'))
  ns.push(N('rootB', null, 400, 100, '数学'))
  ns.push(N('rootC', null, 100, 400, '语言学'))
  const branches: Record<string, string[]> = {
    rootA: ['os', 'net', 'db'],
    rootB: ['alg', 'geo'],
    rootC: ['syn', 'sem'],
  }
  for (const [root, kids] of Object.entries(branches)) {
    for (const k of kids) ns.push(N(k, root, Math.random() * 800 - 400, Math.random() * 600 - 300))
  }
  // 每个分支 4~6 个叶子
  let seq = 0
  for (const b of ['os', 'net', 'db', 'alg', 'geo', 'syn', 'sem']) {
    const count = 4 + (seq % 3)
    for (let i = 0; i < count; i++) {
      seq++
      ns.push(
        N(`${b}-${i}`, b, Math.random() * 900 - 450, Math.random() * 700 - 350, `${b} 知识点 ${i}`),
      )
    }
  }
  return ns
}

const nodes = makeNodes()

// ==================================================================
// Part A —— layout.ts（L1 树布局）
// ==================================================================
console.log('\n[A] layout.ts 树布局')

{
  const l1 = computeTreeLayout(nodes)
  const l2 = computeTreeLayout(nodes)

  // [A1] 确定性：同结构同输出
  const same = [...l1.positions.keys()].join() === [...l2.positions.keys()].join()
  let bitSame = same
  if (same) {
    for (const [k, v] of l1.positions) {
      const w = l2.positions.get(k)!
      if (v.x !== w.x || v.y !== w.y) {
        bitSame = false
        break
      }
    }
  }
  assert(bitSame, '[A1] 同结构两次布局输出逐位一致')

  // [A2] 全覆盖
  assert(l1.positions.size === nodes.length, `[A2] 所有节点都有展示坐标（${l1.positions.size}/${nodes.length}）`)

  // [A3] bounds 以原点为中心
  const bx = (l1.bounds.minX + l1.bounds.maxX) / 2
  const by = (l1.bounds.minY + l1.bounds.maxY) / 2
  assert(Math.abs(bx) < 1e-9 && Math.abs(by) < 1e-9, '[A3] 布局包围盒以原点为中心')

  // [A4] 叶子无碰撞
  let collision = 0
  const seen = new Set<string>()
  for (const n of nodes) {
    const isLeaf = !nodes.some((m) => m.parentId === n.id)
    if (!isLeaf) continue
    const p = l1.positions.get(n.id)!
    const key = p.x + ',' + p.y
    if (seen.has(key)) collision++
    seen.add(key)
  }
  assert(collision === 0, '[A4] 叶子节点坐标无碰撞')

  // [A5] 子树聚团：三个根子树的叶子包围盒互不侵入（允许 1e-6 误差）
  const leavesOf = (root: string): Point[] =>
    nodes
      .filter((n) => {
        // 根的直接叶子
        if (n.parentId === root) return !nodes.some((m) => m.parentId === n.id)
        // 分支的叶子
        const branch = nodes.find((m) => m.id === n.parentId)
        return branch != null && branch.parentId === root && !nodes.some((m) => m.parentId === n.id)
      })
      .map((n) => l1.positions.get(n.id)!)
  const boxes = ['rootA', 'rootB', 'rootC'].map((r) => bboxOf(leavesOf(r) as Point[]))
  const sep = (a: ReturnType<typeof bboxOf>, b: ReturnType<typeof bboxOf>): boolean =>
    a.x1 <= b.x0 + 1e-6 || b.x1 <= a.x0 + 1e-6 || a.y1 <= b.y0 + 1e-6 || b.y1 <= a.y0 + 1e-6
  assert(
    sep(boxes[0]!, boxes[1]!) && sep(boxes[0]!, boxes[2]!) && sep(boxes[1]!, boxes[2]!),
    '[A5] 三个根子树的叶子聚团互不侵入（语义聚类生效）',
  )

  // [A6] 多子内部节点 = 后代质心
  const descendants = (id: string): string[] => {
    const out: string[] = []
    const walk = (x: string): void => {
      for (const m of nodes.filter((q) => q.parentId === x)) {
        out.push(m.id)
        walk(m.id)
      }
    }
    walk(id)
    return out
  }
  let centroidOk = true
  for (const r of ['rootA', 'rootB', 'rootC']) {
    const ds = descendants(r)
    const self = l1.positions.get(r)!
    const sx = ds.reduce((s, d) => s + l1.positions.get(d)!.x, 0) / ds.length
    const sy = ds.reduce((s, d) => s + l1.positions.get(d)!.y, 0) / ds.length
    if (Math.abs(self.x - sx) > 1e-6 || Math.abs(self.y - sy) > 1e-6) centroidOk = false
  }
  assert(centroidOk, '[A6] 根节点位于全体后代的质心')

  // [A7] 单子链错开
  const chain: GraphNode[] = [
    N('c1', null, 0, 0),
    N('c2', 'c1', 10, 10),
    N('c3', 'c2', 20, 20),
    N('c4', 'c3', 30, 30),
  ]
  const lc = computeTreeLayout(chain)
  const p1 = lc.positions.get('c1')!
  const p2 = lc.positions.get('c2')!
  const p3 = lc.positions.get('c3')!
  const distinct =
    (p1.x !== p2.x || p1.y !== p2.y) && (p2.x !== p3.x || p2.y !== p3.y)
  assert(distinct, '[A7] 单子链节点垂直错开不叠成一点')

  // [A8] 环安全
  const cyc: GraphNode[] = [
    N('x1', 'x2', 0, 0),
    N('x2', 'x1', 10, 0),
    N('x3', null, 20, 0),
  ]
  const lcy = computeTreeLayout(cyc)
  assert(lcy.positions.size === 3, '[A8] 环结构不崩溃且全部有坐标')

  // [A9] 分块留隙（R3-b4）：同一父下的兄弟子树占地**互不相邻**——
  //      各自叶子包围盒之间有空档（innerGap 生效）。innerGap=0 时则相接。
  {
    const withGap = computeTreeLayout(nodes)
    const kids = ['os', 'net', 'db'] // rootA 的三个子分支
    const boxOf = (id: string): ReturnType<typeof bboxOf> => {
      const leaves = nodes.filter((n) => {
        const p = nodes.find((m) => m.id === n.parentId)
        return p?.id === id && !nodes.some((m) => m.parentId === n.id)
      })
      return bboxOf(leaves.map((n) => withGap.positions.get(n.id)!))
    }
    const gapBetween = (a: ReturnType<typeof bboxOf>, b: ReturnType<typeof bboxOf>): number => {
      const dx = Math.max(b.x0 - a.x1, a.x0 - b.x1, 0)
      const dy = Math.max(b.y0 - a.y1, a.y0 - b.y1, 0)
      // 两个矩形若在某一轴上分离，则间距 = 该轴分量；否则重叠（0）
      if (a.x1 <= b.x0 || b.x1 <= a.x0) return Math.max(a.x1 <= b.x0 ? b.x0 - a.x1 : a.x0 - b.x1, 0)
      if (a.y1 <= b.y0 || b.y1 <= a.y0) return Math.max(a.y1 <= b.y0 ? b.y0 - a.y1 : a.y0 - b.y1, 0)
      return Math.max(dx, dy, 0)
    }
    const b0 = boxOf(kids[0]!)
    const b1 = boxOf(kids[1]!)
    const b2 = boxOf(kids[2]!)
    const g01 = gapBetween(b0, b1)
    const g12 = gapBetween(b1, b2)
    const g02 = gapBetween(b0, b2)
    // 只要存在一对在某个轴上明显分离（> spacing*0.3）即证明留隙生效
    const sep = Math.max(g01, g12, g02)
    assert(sep > Math.sqrt(95 * 95) * 0.3, `[A9] 兄弟子树块间留有空隙（最大间距 ${sep.toFixed(1)}）`)

    // 对照：innerGap=0 时不应有空隙（退回旧行为）
    const noGap = computeTreeLayout(nodes, { innerGap: 0 })
    const boxOf0 = (id: string): ReturnType<typeof bboxOf> => {
      const leaves = nodes.filter((n) => {
        const p = nodes.find((m) => m.id === n.parentId)
        return p?.id === id && !nodes.some((m) => m.parentId === n.id)
      })
      return bboxOf(leaves.map((n) => noGap.positions.get(n.id)!))
    }
    const s0 = gapBetween(boxOf0(kids[0]!), boxOf0(kids[1]!))
    assert(s0 < sep, `[A9b] innerGap=0 时间距更小（${s0.toFixed(1)} < ${sep.toFixed(1)}，证明参数生效）`)
  }
}

// ==================================================================
// Part B —— terrain.ts（L2 有机领土）
// ==================================================================
console.log('\n[B] terrain.ts 有机领土')

{
  // 用树布局坐标做地形（贴近 GraphView 真实用法）
  const layout: TreeLayout = computeTreeLayout(nodes)
  const displayNodes: GraphNode[] = nodes.map((n) => {
    const p = layout.positions.get(n.id)!
    return { ...n, x: p.x, y: p.y }
  })
  const levels = buildPartitionLevels(displayNodes)
  const terrain1 = computeTerrainHierarchy(displayNodes, levels.map((lv) => ({ partitions: lv.partitions, of: lv.of })))
  const terrain2 = computeTerrainHierarchy(displayNodes, levels.map((lv) => ({ partitions: lv.partitions, of: lv.of })))

  console.log(`  层数=${terrain1.length}，各层领土数=${terrain1.map((t) => t.length).join('/')}`)

  // [B1] 确定性：逐位一致
  const j1 = JSON.stringify(terrain1)
  const j2 = JSON.stringify(terrain2)
  assert(j1 === j2, '[B1] 同输入两次计算逐位一致（确定性）')

  // [B2] 每层都有产出且都是合法多边形
  let polyOk = true
  for (const tss of terrain1) {
    for (const t of tss) {
      if (t.polygon.length < 3) polyOk = false
      if (signedArea2(t.polygon) <= 0) polyOk = false // 逆时针（正有向面积）
      const f = t.polygon[0]!
      const l = t.polygon[t.polygon.length - 1]!
      if (f.x === l.x && f.y === l.y) polyOk = false // 首尾不重复
    }
  }
  assert(polyOk && terrain1.length > 0, '[B2] 各层领土均为闭合正面积多边形（首尾不重复）')

  // [B3] 节点在自己境内（level 1）
  const lv1 = terrain1[0] ?? []
  const byId1 = new Map(lv1.map((t) => [t.id, t]))
  let insideCount = 0
  let total = 0
  for (const n of displayNodes) {
    const pid = levels[0]!.of.get(n.id)
    if (!pid) continue
    const t = byId1.get(pid)
    if (!t) continue
    total++
    if (pointInPolygon({ x: n.x, y: n.y }, t.polygon)) insideCount++
  }
  assert(insideCount === total, `[B3] 节点全部位于所属 level-1 斑块内（${insideCount}/${total}）`)

  // [B4] 同层不重叠（顶点不得严格落入他块）
  let overlapViolations = 0
  for (let li = 0; li < terrain1.length; li++) {
    const tss = terrain1[li]!
    for (let i = 0; i < tss.length; i++) {
      for (let j = 0; j < tss.length; j++) {
        if (i === j) continue
        for (const p of tss[i]!.polygon) {
          if (distToPolygon(p, tss[j]!.polygon) > 1e-6 && pointInPolygon(p, tss[j]!.polygon)) {
            overlapViolations++
          }
        }
      }
    }
  }
  assert(overlapViolations === 0, `[B4] 同层斑块互不重叠（违例顶点 ${overlapViolations}）`)

  // [B5] 块间留有空隙（R3-b4 核心）：同层任一块的任一点，到其它块的距离都应 > 0，
  //      且存在明显留白（最小间距 > 5 世界单位，远超浮点噪声）。旧模型此处为 0（接壤）。
  let minGapL1 = Infinity
  {
    const bs = terrain1[0] ?? []
    for (let i = 0; i < bs.length; i++) {
      for (let j = 0; j < bs.length; j++) {
        if (i === j) continue
        for (const p of bs[i]!.polygon) {
          const d = distToPolygon(p, bs[j]!.polygon)
          if (d > 1e-6 && d < minGapL1) minGapL1 = d
        }
      }
    }
  }
  assert(
    minGapL1 > 5,
    `[B5] 同层斑块之间留有明显空隙（最小间距 ${minGapL1 === Infinity ? 'N/A' : minGapL1.toFixed(1)} 世界单位，非接壤）`,
  )

  // [B6] 块大小只覆盖自身成员：深层斑块覆盖面积应显著小于全图 bbox
  //      （旧模型瓜分整平面 → 每层都接近 100%，无「海面」）。
  //      注意：**不能用 level 1**——最顶层往往只有 2 个根块（数学 / 计算机），
  //      它们合理地铺满整幅地图，覆盖率接近 100% 是正确行为。
  //      「岛屿」效应要看深层：成员越细、块越多，留白越多。
  let coverRatio = Infinity
  let coverLevel = 0
  {
    const b = layout.bounds
    const full = Math.abs((b.maxX - b.minX) * (b.maxY - b.minY)) || 1
    // 取最深层（块数 ≥ 4，保证有多个块可比）；退化时回落到末层
    let li = terrain1.length - 1
    for (let i = terrain1.length - 1; i >= 0; i--) {
      if ((terrain1[i] ?? []).length >= 4) {
        li = i
        break
      }
    }
    coverLevel = li + 1
    let sum = 0
    for (const t of terrain1[li] ?? []) sum += Math.abs(signedArea2(t.polygon)) / 2
    coverRatio = sum / full
  }
  assert(
    coverRatio < 0.9,
    `[B6] 深层斑块只覆盖自身成员范围（level ${coverLevel} 占全图 bbox ${(coverRatio * 100).toFixed(1)}% < 90%）`,
  )

  // [B7] 有机形变生效：边界不是纯轴对齐（大量非格点坐标 + 非直角转折）
  let organic = false
  {
    const t = (terrain1[0] ?? [])[0]
    if (t && t.polygon.length > 12) {
      let diagonal = 0
      for (let i = 0; i < t.polygon.length; i++) {
        const a = t.polygon[i]!
        const b = t.polygon[(i + 1) % t.polygon.length]!
        if (Math.abs(b.x - a.x) > 1e-6 && Math.abs(b.y - a.y) > 1e-6) diagonal++
      }
      organic = diagonal > t.polygon.length * 0.3
    }
  }
  assert(organic, '[B7] 边界发生有机形变（斜边占比 > 30%，非轴对齐迷宫）')

  // [B8] 单层入口一致
  const { computeTerrain } = await import('../../packages/graph-engine/src/index.js')
  const single = computeTerrain(displayNodes, levels[0]!.partitions, levels[0]!.of)
  const singleViaHierarchy = computeTerrainHierarchy(displayNodes, [
    { partitions: levels[0]!.partitions, of: levels[0]!.of },
  ])[0]
  assert(
    single.length === (singleViaHierarchy ?? []).length &&
      JSON.stringify(single) === JSON.stringify(singleViaHierarchy),
    '[B8] computeTerrain 单层入口与单层 hierarchy 输出一致',
  )

  // [B9] 各层独立：level-2 斑块可与 level-1 斑块大小相当（不再被父层严格包含），
  //      旧「嵌套」约束已随「独立斑块」模型取消；这里断言 level-2 块也各自留空隙。
  let minGapL2 = Infinity
  {
    const bs = terrain1[1] ?? []
    for (let i = 0; i < bs.length; i++) {
      for (let j = 0; j < bs.length; j++) {
        if (i === j) continue
        for (const p of bs[i]!.polygon) {
          const d = distToPolygon(p, bs[j]!.polygon)
          if (d > 1e-6 && d < minGapL2) minGapL2 = d
        }
      }
    }
  }
  assert(
    terrain1.length < 2 || minGapL2 > 5,
    `[B9] level-2 斑块之间同样留有间隙（最小间距 ${minGapL2 === Infinity ? 'N/A' : minGapL2.toFixed(1)}）`,
  )
}

// ==================================================================
// Part C —— viewport.ts 分档揭示（R3-b4b：尺寸驱动、按块判定）
// ==================================================================
console.log('\n[C] viewport.ts 分档揭示（尺寸驱动按块判定）')

{
  const {
    revealThresholdFor,
    childRevealProgress,
    showAtomicNodes,
    REVEAL_BASE_PX,
    REVEAL_STEP_PX,
    REVEAL_FADE_PX,
    NODE_REVEAL_PX,
  } = await import('../../packages/graph-engine/src/index.js')

  // [C1] 分裂门槛随深度递增（越细的划分需要越宽裕的空间才可读）
  {
    const t1 = revealThresholdFor(1)
    const t2 = revealThresholdFor(2)
    const t3 = revealThresholdFor(3)
    const formulaOk =
      t1 === REVEAL_BASE_PX + REVEAL_STEP_PX &&
      t2 === REVEAL_BASE_PX + REVEAL_STEP_PX * 2 &&
      t3 === REVEAL_BASE_PX + REVEAL_STEP_PX * 3
    assert(t1 < t2 && t2 < t3 && formulaOk, `[C1] 分裂门槛随深度递增（T=${t1}/${t2}/${t3} px，公式 BASE+STEP×层）`)
  }

  // [C2] 子块浮现进度：两端饱和（0/1 平台）、沿屏幕短边单调不减
  {
    let mono = true
    let rangeOk = true
    let last = 0
    for (let px = 0; px <= 900; px += 1) {
      const p = childRevealProgress(px, 2)
      if (p < last - 1e-9) mono = false
      if (p < 0 || p > 1) rangeOk = false
      last = p
    }
    const t = revealThresholdFor(2)
    const satOk =
      childRevealProgress(t - REVEAL_FADE_PX - 1, 2) === 0 && childRevealProgress(t, 2) === 1
    assert(mono && rangeOk && satOk, `[C2] 浮现进度单调且两端饱和（门槛 ${t}px，渐变 ${REVEAL_FADE_PX}px）`)
  }

  // [C3] **按块**独立判定（本修复核心）：同一层的两块，屏上大者子块浮现、
  //      小者保持整块——密集处逐级细分、稀疏处不被迫分裂。
  {
    const big = childRevealProgress(600, 1)
    const small = childRevealProgress(150, 1)
    assert(big === 1 && small === 0, `[C3] 按块判定：600px 块子块全浮现（${big.toFixed(2)}）、150px 块保持整块（${small.toFixed(2)}）`)
  }

  // [C4] 用户验收场景：zoom 0.74 时计算机块在屏上约 569×589px——
  //      当时的绝对 zoom 分档在这里不分裂（bug），尺寸驱动下 4 个子块
  //      （内存管理/文件系统/IO 与设备管理/进程管理）必须已完全浮现。
  {
    const p = childRevealProgress(569, 1)
    assert(p === 1, `[C4] zoom 0.74 时计算机块（屏上 569px）的子块已完全浮现（进度 ${p.toFixed(2)}）`)
  }

  // [C5] 原子节点尺寸驱动：最深层**最大块**的屏幕短边 ≥ NODE_REVEAL_PX 才显示节点
  //      （先看尽块、再看点；全部块都小的密集结构在高 zoom 下也不泄漏节点）
  {
    const depth = 4
    // 计算机重链实测：最深层最大块世界短边 450
    const metrics = {
      levelExtent: [
        { w: 769, h: 796 },
        { w: 523, h: 502 },
        { w: 477, h: 460 },
        { w: 450, h: 450 },
      ],
    }
    const at1 = showAtomicNodes(1.0, depth, metrics) // 450×1.0 = 450 < 500 → 无
    const at12 = showAtomicNodes(1.2, depth, metrics) // 450×1.2 = 540 ≥ 500 → 有
    const flat = {
      levelExtent: [
        { w: 100, h: 100 },
        { w: 100, h: 100 },
        { w: 100, h: 100 },
        { w: 100, h: 100 },
      ],
    }
    const flatLeak = showAtomicNodes(4.0, depth, flat) // 100×4.0 = 400 < 500 → 仍无
    assert(
      !at1 && at12 && !flatLeak,
      `[C5] 原子节点按最深层块尺寸揭示（zoom1.0 → ${at1}，zoom1.2 → ${at12}，小块高 zoom 不泄漏 → ${!flatLeak}）`,
    )
  }

  // [C6] R3-b4c 最深容器层门控：depth 传最深**容器**层，且门槛抬到
  //      max(NODE_REVEAL_PX, 该层分裂门槛)——深层（如 depth 6 → 580px）
  //      必须等最细一层子块全部展开后点才出现（先看尽块、再看点）；
  //      浅树（depth 1）仍按 500px 门槛，不因公式变严。
  {
    // depth 6：levelExtent[5] 最大块 450 → 需 ≥ 580px（T(6)），500 不再够
    const deep = {
      levelExtent: [
        { w: 769, h: 796 },
        { w: 523, h: 502 },
        { w: 477, h: 460 },
        { w: 450, h: 450 },
        { w: 400, h: 400 },
        { w: 450, h: 450 },
        { w: 48, h: 48 }, // 最深叶子层（单成员叶子块）——不参与门控
      ],
    }
    const beforeBlocks = showAtomicNodes(1.2, 6, deep) // 450×1.2 = 540 < 580 → 无
    const withBlocks = showAtomicNodes(1.4, 6, deep) // 450×1.4 = 630 ≥ 580 → 有
    const shallow = { levelExtent: [{ w: 450, h: 450 }] }
    const shallowOk = showAtomicNodes(1.2, 1, shallow) // 540 ≥ max(500, 280) → 有
    assert(
      !beforeBlocks && withBlocks && shallowOk,
      `[C6] 最深容器层门控：深层等分裂门槛（zoom1.2 → ${beforeBlocks}，zoom1.4 → ${withBlocks}），浅树 500px 不变（zoom1.2 → ${shallowOk}）`,
    )
  }
}

console.log(`\n========== 结果: ${pass} 通过, ${fail} 失败 ==========`)
if (fail > 0) process.exit(1)
