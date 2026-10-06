// 知识地图布局：按 parent_id 树**确定性**排布（行政区划式）。
//
// 为什么需要它（R3-b2「语义噪声地形」L1）：
//   数据库里的 pos_x/pos_y 是导入/拆解时的随手坐标，同子树的知识散落各处，
//   领土跟着碎片化，地图失去「城区」语义。本模块按树结构重新生成**展示坐标**：
//   - 顶层根按**子树叶子规模**瓜分画布（squarified treemap，面积∝规模）；
//   - 每个子树在自己的地盘内递归放置，兄弟不叠、父子相近；
//   - 叶子节点取自己格子的中心，内部节点取「全体后代的质心」；
//   - 单子链（A→B→C 一路单传）垂直错开，避免叠成一点。
//
// 分块与间隙（R3-b4「区块彼此独立、留空隙」）：
//   兄弟子树的地盘之间留 **innerGap** 世界单位的空档，使相邻块不共边。
//   分区领土（terrain）只覆盖自己成员的膨胀范围，于是块与块之间自然出现
//   「海面」——地图不再是严丝合缝的拼图，而是一片片岛屿 / 国家。
//   innerGap 随叶子规模走（sizeGapK），知识变多时块变大、缝也等比变宽。
//
// 性质：
//   - 确定性：结构不变则结果不变（无随机、无物理迭代）；
//   - 纯函数：不写 DB，上层（GraphView）用 useMemo 生成展示坐标即可；
//   - 坐标以原点为中心（画布质心平移到 0,0），配合视口初始定位。

import type { GraphNode } from './types.js'

export interface TreeLayout {
  /** 节点 id → 展示坐标（全量节点都有） */
  positions: Map<string, { x: number; y: number }>
  /** 布局包围盒（以原点为中心） */
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
}

export interface LayoutOptions {
  /** 画布宽高比（宽/高），默认 1.6 */
  aspect?: number
  /** 每个叶子节点分摊的面积（世界单位²），默认 95²（格间距≈95） */
  areaPerLeaf?: number
  /**
   * 兄弟块之间的**间隙比例**（× 块边长，0~1）。
   * 每个子树地盘按此比例向内缩，块与块之间于是留出空档。
   * 默认 0.18（各缩 9% ⇒ 相邻两块间留 18% 边长的空档）。
   * 注意用**比例**而非绝对世界单位：绝对缩进在深层递归会压垮小块、
   * 让整幅布局尺度失控（见 squarify 注释）。
   */
  innerGap?: number
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * Squarified treemap：把 rect 按权重切成近方形的小块。
 * 经典算法：沿剩余矩形的短边摆「一排」，贪心让整排的宽高比尽量接近 1。
 *
 * gapK>0 时每个产出的小块各向内缩 gapK/2（**按比例**，不是绝对像素），
 * 块心不变 —— 相邻块的**地盘**于是相隔 gapK·边长。用比例缩进而不是绝对
 * 缩进的原因（R3-b4 踩坑）：递归到深层时绝对缩进会与块尺寸相当，把小块
 * 压成细长条，层层放大后整幅布局尺度失控（实测跨到 2.9 万世界单位，
 * 而理论只需 1.4 千）。比例缩进保证任何深度都只损失固定百分比。
 */
function squarify(
  items: Array<{ id: string; w: number }>,
  rect: Rect,
  gapK = 0,
): Map<string, Rect> {
  const out = new Map<string, Rect>()
  const total = items.reduce((s, i) => s + i.w, 0)
  if (items.length === 0 || total <= 0 || rect.w <= 0 || rect.h <= 0) return out

  interface Item {
    id: string
    area: number
  }
  const queue: Item[] = items.map((i) => ({ id: i.id, area: (i.w / total) * rect.w * rect.h }))
  let rest: Rect = { ...rect }

  const inset = (r: Rect): Rect => {
    if (gapK <= 0) return r
    // 每边缩 0.5·gapK·该方向尺寸，且不超过 20%（防止小块被缩没）
    const dx = Math.min((gapK / 2) * r.w, r.w * 0.2)
    const dy = Math.min((gapK / 2) * r.h, r.h * 0.2)
    return { x: r.x + dx, y: r.y + dy, w: r.w - 2 * dx, h: r.h - 2 * dy }
  }

  const rowWorst = (row: Item[], shortSide: number, area: number): number => {
    const t = area / shortSide
    let worst = 0
    for (const it of row) {
      const len = it.area / t
      const r = Math.max(t / len, len / t)
      if (r > worst) worst = r
    }
    return worst
  }

  while (queue.length > 0) {
    const shortSide = Math.min(rest.w, rest.h)
    const row: Item[] = []
    let rowArea = 0
    let best = Infinity
    while (queue.length > 0) {
      const cand = queue[0]!
      const w2 = rowWorst([...row, cand], shortSide, rowArea + cand.area)
      if (row.length === 0 || w2 <= best) {
        best = w2
        rowArea += cand.area
        row.push(queue.shift()!)
      } else break
    }
    const thickness = rowArea / shortSide
    let offset = 0
    for (const it of row) {
      const len = it.area / thickness
      const raw: Rect =
        rest.w >= rest.h
          ? { x: rest.x, y: rest.y + offset, w: thickness, h: len }
          : { x: rest.x + offset, y: rest.y, w: len, h: thickness }
      out.set(it.id, inset(raw))
      offset += len
    }
    rest =
      rest.w >= rest.h
        ? { x: rest.x + thickness, y: rest.y, w: rest.w - thickness, h: rest.h }
        : { x: rest.x, y: rest.y + thickness, w: rest.w, h: rest.h - thickness }
  }
  return out
}

/**
 * 计算树布局（确定性）。
 *
 * @param nodes 全量节点（parentId 决定层级；父不在集合内/成环的节点按根处理）
 */
export function computeTreeLayout(nodes: GraphNode[], opts: LayoutOptions = {}): TreeLayout {
  const empty = { minX: 0, minY: 0, maxX: 0, maxY: 0 }
  if (nodes.length === 0) return { positions: new Map(), bounds: empty }

  const aspect = opts.aspect && opts.aspect > 0 ? opts.aspect : 1.6
  const areaPerLeaf = opts.areaPerLeaf && opts.areaPerLeaf > 0 ? opts.areaPerLeaf : 95 * 95
  const spacing = Math.sqrt(areaPerLeaf)
  /**
   * 兄弟块间隙比例（0~1，见 LayoutOptions.innerGap）。
   * 重要限制：只对**根层**生效。深层递归若同样缩进，会与外层缩进叠加，
   * 把小块压成细长条并使整幅布局尺度失控（实测放大到 2.9 万世界单位）。
   * 块间「海面」在视觉上主要由 terrain 的 gap 负责，因此这里只做根层分离，
   * 保证 2 个顶层根（数学 / 计算机）之间有明显空档即可。
   */
  const gapK = opts.innerGap != null && opts.innerGap >= 0 ? opts.innerGap : 0.06

  const inSet = new Set(nodes.map((n) => n.id))
  const children = new Map<string, string[]>()
  const roots: string[] = []
  for (const n of nodes) {
    const p = n.parentId
    if (p && inSet.has(p)) {
      const arr = children.get(p)
      if (arr) arr.push(n.id)
      else children.set(p, [n.id])
    } else {
      roots.push(n.id)
    }
  }

  // 子树叶子数（DFS）。
  // 关键（R3-b4 踩坑）：这里**不能**用全局 visited —— 之前用共享 visited 时，
  // 「数学」子树先访问过的节点会让「计算机」的 sizeDfs 提前短路，把这些节点的
  // 子树规模误算成 1，权重严重失真，squarify 分出的矩形被拉成极细长条，
  // 整幅布局尺度从理论的 1.4 千爆到 2.9 万（20×）。改为按子树局部 seen 防环。
  const leafCount = new Map<string, number>()
  const sizeDfs = (id: string, seen: Set<string>): number => {
    if (seen.has(id)) return 0
    seen.add(id)
    const kidIds = children.get(id) ?? []
    if (kidIds.length === 0) {
      leafCount.set(id, 1)
      return 1
    }
    let sum = 0
    for (const k of kidIds) sum += sizeDfs(k, seen)
    const n = sum > 0 ? sum : 1
    leafCount.set(id, n)
    return n
  }
  for (const r of roots) sizeDfs(r, new Set<string>())
  // 环/断裂兜底：未被任何根覆盖的节点单独当根
  for (const n of nodes) {
    if (!leafCount.has(n.id)) {
      roots.push(n.id)
      sizeDfs(n.id, new Set<string>())
    }
  }

  const totalLeaves = roots.reduce((s, r) => s + (leafCount.get(r) ?? 1), 0)
  const W = Math.sqrt(areaPerLeaf * totalLeaves * aspect)
  const H = W / aspect
  const positions = new Map<string, { x: number; y: number }>()

  /**
   * 在 rect 内放置子树：孩子按叶子权重 squarify 分地并递归；
   * 返回（后代+自身）的坐标和，供父级算质心。
   * placing = 递归栈上的节点（环保护：环内节点不再当作孩子下钻）。
   */
  const placing = new Set<string>()
  const place = (id: string, rect: Rect, rootLevel = false): { sx: number; sy: number; n: number } => {
    placing.add(id)
    const kids = (children.get(id) ?? []).filter((k) => !positions.has(k) && !placing.has(k))
    if (kids.length === 0) {
      const px = rect.x + rect.w / 2
      const py = rect.y + rect.h / 2
      positions.set(id, { x: px, y: py })
      placing.delete(id)
      return { sx: px, sy: py, n: 1 }
    }
    const rects = squarify(
      kids.map((k) => ({ id: k, w: leafCount.get(k) ?? 1 })),
      rect,
      rootLevel ? gapK : 0,
    )
    // 累加**子节点子树内所有节点的真实坐标和**（含子节点自身），
    // 用于父节点取「全体后代的质心」。
    // 关键（R3-b4 踩坑）：这里累加的必须是子节点返回的真实坐标和，
    // 而父节点自己也要按质心归位并同样返回真实坐标和。若图省事写成
    // `return { sx: sx + px, ... }` 而 px 又是质心，就会把「坐标和」和
    // 「单个坐标」混在一起累加，1 子链上每层翻倍（2^深度），
    // 实测深度 7 把布局炸到 2.9 万世界单位。
    let sx = 0
    let sy = 0
    let n = 0
    for (const k of kids) {
      const r = rects.get(k)
      if (!r) continue
      const c = place(k, r, rootLevel)
      sx += c.sx
      sy += c.sy
      n += c.n
    }
    let px: number
    let py: number
    if (n > 0) {
      px = sx / n
      py = sy / n
    } else {
      px = rect.x + rect.w / 2
      py = rect.y + rect.h / 2
    }
    if (kids.length === 1) {
      // 单子链（一路单传）：悬在唯一孩子正上方，避免链条层层叠成一点
      py = py - spacing * 0.85
    }
    positions.set(id, { x: px, y: py })
    placing.delete(id)
    // 返回「子树所有节点真实坐标之和」：孩子们的和 + 自身坐标。
    // 这样父级拿到的是干净的坐标和，可直接除以 n 得质心。
    return { sx: sx + px, sy: sy + py, n: n + 1 }
  }

  const rootRects = squarify(
    roots.map((r) => ({ id: r, w: leafCount.get(r) ?? 1 })),
    { x: 0, y: 0, w: W, h: H },
    gapK,
  )
  for (const r of roots) {
    const rect = rootRects.get(r)
    if (rect) place(r, rect, true)
  }
  // 兜底：没被放置的节点（理论上不会发生）散在原点附近
  let fb = 0
  for (const n of nodes) {
    if (!positions.has(n.id)) {
      positions.set(n.id, { x: (fb % 7) * spacing * 0.5, y: Math.floor(fb / 7) * spacing * 0.5 })
      fb++
    }
  }

  // 平移到以原点为中心
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of positions.values()) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  for (const p of positions.values()) {
    p.x -= cx
    p.y -= cy
  }
  return { positions, bounds: { minX: minX - cx, minY: minY - cy, maxX: maxX - cx, maxY: maxY - cy } }
}
