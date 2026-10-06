// 图谱视图（模块2）：Canvas 渲染 + 视口/裁剪/LOD，复用 @atomkgraph/graph-engine 纯逻辑。
// 节点位置来自知识点的固定坐标（pos_x/pos_y）；颜色编码掌握度。
//
// 交互统一走 Pointer Events：
// - 单指/鼠标拖动 → 平移
// - 双指捏合 → 缩放（以两指中点为锚点，始终保持该点世界坐标不动）
// - 滚轮 / Ctrl+滚轮 → 缩放；触控板双指滚动 → 平移
// 关键：canvas 必须 touch-action:none，否则浏览器会拦截手势并对整页做缩放（原来的 bug）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  cullNodes,
  clusterNodes,
  assignPartitions,
  buildPartitionLevels,
  deepestContainerLevel,
  buildElevationField,
  contourRings,
  elevationColor,
  fieldSlope,
  cityTexture,
  computeTerrainHierarchy,
  computeTreeLayout,
  colorForMastery,
  worldToScreen,
  screenToWorld,
  zoomAt,
  lodForZoom,
  nodeRadiusForZoom,
  labelAlphaForZoom,
  childRevealProgress,
  LABEL_MIN_BLOCK_PX,
  showAtomicNodes,
  MIN_ZOOM,
  MAX_ZOOM,
  type GraphData,
  type Viewport,
  type ElevationField,
  type Point,
} from '@atomkgraph/graph-engine'

/** 求两指距离 */
const distance = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y)

/**
 * 画「圆角化」凸包路径：每个顶点用二次贝塞尔过渡，形成圆润的城区轮廓。
 * 半径 rad 是顶点处的圆角大小（屏幕像素）。
 */
function traceRoundedPolygon(
  ctx: CanvasRenderingContext2D,
  pts: Array<{ x: number; y: number }>,
  rad: number,
): void {
  const n = pts.length
  ctx.beginPath()
  if (n < 3) {
    if (n > 0) {
      ctx.moveTo(pts[0]!.x, pts[0]!.y)
      for (let i = 1; i < n; i++) ctx.lineTo(pts[i]!.x, pts[i]!.y)
    }
    return
  }
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n]!
    const cur = pts[i]!
    const next = pts[(i + 1) % n]!
    // 从「上一条边靠近本顶点处」到「本顶点」再到「下一条边离开处」用二次曲线圆滑
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y) || 1
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y) || 1
    const r1 = Math.min(rad, d1 / 2)
    const r2 = Math.min(rad, d2 / 2)
    const p1 = { x: cur.x - ((cur.x - prev.x) / d1) * r1, y: cur.y - ((cur.y - prev.y) / d1) * r1 }
    const p2 = { x: cur.x + ((next.x - cur.x) / d2) * r2, y: cur.y + ((next.y - cur.y) / d2) * r2 }
    if (i === 0) ctx.moveTo(p1.x, p1.y)
    else ctx.lineTo(p1.x, p1.y)
    ctx.quadraticCurveTo(cur.x, cur.y, p2.x, p2.y)
  }
  ctx.closePath()
}

/** 多边形有向面积的绝对值（用于排序：大领土先画）。 */
function polyArea(pts: Array<{ x: number; y: number }>): number {
  let s = 0
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!
    const b = pts[(i + 1) % pts.length]!
    s += a.x * b.y - b.x * a.y
  }
  return s / 2
}

/** 世界坐标包围盒（territoryLevels memo 时算一次，渲染帧内只做相交判定）。 */
function worldBBox(pts: Array<{ x: number; y: number }>): {
  minX: number
  minY: number
  maxX: number
  maxY: number
} {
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
  return { minX, minY, maxX, maxY }
}

/**
 * Sutherland–Hodgman：把屏幕多边形裁剪到矩形 [minX,maxX]×[minY,maxY] 内。
 * 有机领土动辄数万顶点且大部分延伸到屏幕外——深缩放时 1.2px 稀疏化不触发
 * （顶点屏幕间距远大于阈值），逐帧全量投影+建路径是拖动卡顿的真正元凶。
 * 裁剪后路径点数只由「视口附近的弧长 / 顶点间距」决定，与总顶点数和缩放无关；
 * 裁剪边界在视口外 80px，屏内观感不变。
 */
function clipPolyToRect(
  pts: Array<{ x: number; y: number }>,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): Array<{ x: number; y: number }> {
  const clipEdge = (
    poly: Array<{ x: number; y: number }>,
    inside: (p: { x: number; y: number }) => boolean,
    hit: (a: { x: number; y: number }, b: { x: number; y: number }) => { x: number; y: number },
  ): Array<{ x: number; y: number }> => {
    const out: Array<{ x: number; y: number }> = []
    const n = poly.length
    for (let i = 0; i < n; i++) {
      const a = poly[i]!
      const b = poly[(i + 1) % n]!
      const ai = inside(a)
      const bi = inside(b)
      if (ai) out.push(a)
      if (ai !== bi) out.push(hit(a, b))
    }
    return out
  }
  let poly = pts
  poly = clipEdge(poly, (p) => p.x >= minX, (a, b) => ({
    x: minX,
    y: a.y + ((b.y - a.y) * (minX - a.x)) / (b.x - a.x || 1),
  }))
  poly = clipEdge(poly, (p) => p.x <= maxX, (a, b) => ({
    x: maxX,
    y: a.y + ((b.y - a.y) * (maxX - a.x)) / (b.x - a.x || 1),
  }))
  poly = clipEdge(poly, (p) => p.y >= minY, (a, b) => ({
    x: a.x + ((b.x - a.x) * (minY - a.y)) / (b.y - a.y || 1),
    y: minY,
  }))
  poly = clipEdge(poly, (p) => p.y <= maxY, (a, b) => ({
    x: a.x + ((b.x - a.x) * (maxY - a.y)) / (b.y - a.y || 1),
    y: maxY,
  }))
  return poly
}

/**
 * 世界多边形 → 屏幕多边形（裁剪 + 稀疏化两级）：
 *   1. 全量投影到屏幕（纯算术，便宜）；
 *   2. Sutherland–Hodgman 裁到视口扩展矩形（±80px）——屏幕外的弧段不再进路径；
 *   3. 跳过屏幕上曼哈顿距离 < minPx 的相邻点（低缩放时按屏幕周长封顶）。
 * 首/末点恒保留（闭合处由 traceRoundedPolygon 收口）。
 */
function toScreenSparse(
  poly: Array<{ x: number; y: number }>,
  vp: Viewport,
  size: { width: number; height: number },
  minPx: number,
): Array<{ x: number; y: number }> {
  const n = poly.length
  const scr: Array<{ x: number; y: number }> = new Array(n)
  for (let i = 0; i < n; i++) {
    scr[i] = worldToScreen(poly[i]!.x, poly[i]!.y, vp, size)
  }
  const m = 80
  const clipped = clipPolyToRect(scr, -m, -m, size.width + m, size.height + m)
  const out: Array<{ x: number; y: number }> = []
  let lx = 0
  let ly = 0
  const cn = clipped.length
  for (let i = 0; i < cn; i++) {
    const p = clipped[i]!
    if (i === 0 || i === cn - 1 || Math.abs(p.x - lx) + Math.abs(p.y - ly) >= minPx) {
      out.push(p)
      lx = p.x
      ly = p.y
    }
  }
  // 末点若与首点过近则去掉，避免收口处挤出小圈
  if (out.length > 2) {
    const f = out[0]!
    const l = out[out.length - 1]!
    if (Math.abs(f.x - l.x) + Math.abs(f.y - l.y) < minPx) out.pop()
  }
  return out
}

// ---------------------------------------------------------------- Phase 2 地形烘焙

/** 块 id → 稳定噪声种子（FNV-1a：同 id 恒同 seed，重排不换地形）。 */
function hashSeed(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** 一块烘焙产物的形状（ref 缓存条目）。 */
interface BakedTile {
  canvas: HTMLCanvasElement
  contours: Point[][]
  bbox: { minX: number; minY: number; maxX: number; maxY: number }
}

/**
 * 烘焙一块地形贴图：高程场 → 逐像素色带+hillshade（ImageData）→ 离屏 canvas。
 * 贴图像素 = 网格点（drawImage 平滑放大——颜色是低频信息，网格分辨率即够；
 * 高频细节由矢量等高线层承担）。
 *
 * alpha 规则（关键，避免「矩形接缝」）：
 *   - 块内（inside）不透明，块边界处 1px 内轻微软化（约 60% alpha）——
 *     与描边海岸线自然融合；
 *   - 块外**一律全透明**。贴图光晕只在块内部起作用，绝不越过块边界，
 *     因此相邻块/海峡里不会出现矩形色块叠色。
 */
function bakeTerrainTile(polygon: Point[], seed: number): BakedTile | null {
  const field = buildElevationField(polygon, { seed })
  const { cols, rows, cell, x0, y0 } = field
  if (cols < 4 || rows < 4) return null
  const canvas = document.createElement('canvas')
  canvas.width = cols
  canvas.height = rows
  const c2 = canvas.getContext('2d')
  if (!c2) return null
  const img = c2.createImageData(cols, rows)
  const d = img.data
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c
      const o = i * 4
      const { sx, sy } = fieldSlope(field, r, c)
      elevationColor(field.h[i]!, sx, sy, d, o)
      if (!field.inside[i]) {
        // 块外：完全透明（贴图的有效区域严格等于块多边形）
        d[o + 3] = 0
        continue
      }
      // 块内：边界 1 格内轻微软化，和矢量海岸线衔接
      const d4 = field.dEdge[i]!
      const a = d4 < cell ? 0.6 + 0.4 * (d4 / cell) : 1
      d[o + 3] = Math.round(255 * a)
    }
  }
  c2.putImageData(img, 0, 0)
  const contours = [
    ...contourRings(field, 0.22),
    ...contourRings(field, 0.4),
    ...contourRings(field, 0.58),
  ]
  return {
    canvas,
    contours,
    bbox: { minX: x0, minY: y0, maxX: x0 + (cols - 1) * cell, maxY: y0 + (rows - 1) * cell },
  }
}

export function GraphView({
  data,
  onSelect,
}: {
  data: GraphData & { stats?: { nodes: number; edges: number; mastered: number; weak: number } }
  onSelect?: (id: string) => void
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [vp, setVp] = useState<Viewport>({ cx: 0, cy: 0, zoom: 0.6 })
  /** 激活的指针（id → 屏幕坐标，相对 canvas 左上角） */
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map())
  /** 单指拖动起点（同时保存视口快照，避免拖动中依赖陈旧 vp） */
  const dragRef = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null)
  /** 双指捏合起点（距离 + 中点 + 视口快照） */
  const pinchRef = useRef<{ dist: number; cx: number; cy: number; zoom: number } | null>(null)
  /** 点击命中判定：拖动超过阈值则不触发选节点 */
  const movedRef = useRef(false)
  /**
   * Phase 2 地形贴图烘焙缓存：块 id → 烘焙产物（离屏 canvas + 高程场 + 等高线）。
   * ref（非 state）：烘焙在 rAF 帧内增量进行，不触发 React 重渲染。
   * data 变化（territoryLevels 重建）时整表作废重烘。
   */
  const bakeRef = useRef<Map<string, {
    canvas: HTMLCanvasElement
    field: ElevationField
    contours: Point[][]
    /** 烘焙时的世界 bbox（贴图覆盖范围） */
    bbox: { minX: number; minY: number; maxX: number; maxY: number }
  }>>(new Map())
  /** 烘焙预算：每帧最多烘 N 块（增量烘焙，避免首帧卡顿）。 */
  const bakeBudgetRef = useRef(2)
  /** 上一次渲染所用的 territoryLevels（身份变化 = data 变化 = 缓存作废）。 */
  const lastTerrainRef = useRef<unknown>(null)

  /**
   * R3-b3「语义噪声地形」L1：树布局展示坐标。
   * 数据库里的 pos_x/pos_y 是随手坐标，同子树的知识散落各处；
   * 这里按 parent_id 树**确定性**重排（squarified treemap）：
   * 相近知识聚在一起，领土跟着形成「城区」语义。纯函数、无随机，
   * 结构不变则坐标不变（确定性由 test-terrain [A1] 保证）。
   */
  const displayNodes = useMemo(() => {
    if (data.nodes.length === 0) return data.nodes
    const layout = computeTreeLayout(data.nodes)
    return data.nodes.map((n) => {
      const p = layout.positions.get(n.id)
      return p ? { ...n, x: p.x, y: p.y } : n
    })
  }, [data.nodes])

  // 首次加载时把视口对准**全部展示节点的包围盒中心**，并选一个能装下全图的 zoom
  // （分档揭示要求「一开始就能看到数学/计算机两块」，故不能只看质心而缩放过大）。
  useEffect(() => {
    if (displayNodes.length === 0) return
    const canvas = canvasRef.current
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const n of displayNodes) {
      if (n.x < minX) minX = n.x
      if (n.y < minY) minY = n.y
      if (n.x > maxX) maxX = n.x
      if (n.y > maxY) maxY = n.y
    }
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    let zoom = 0.95
    if (canvas && canvas.clientWidth > 0 && maxX > minX && maxY > minY) {
      // 让全图 bbox 占画布的 ~92%，留一点边距（保证一开始两根大块都完整可见）。
      // 夹到 [0.85, 1.0] 防止小窗口下过度放大；块是否分裂由尺寸驱动揭示决定
      //（R3-b4b：块够大就分裂，与绝对 zoom 无关，密集处会自动多展开几层）。
      const fit = Math.min(canvas.clientWidth / (maxX - minX), canvas.clientHeight / (maxY - minY)) * 0.92
      zoom = Math.max(0.85, Math.min(1.0, fit))
    }
    setVp({ cx, cy, zoom })
  }, [displayNodes])

  /**
   * R3：分区基于**全量节点**计算，不随视口变化。
   * 分区是拓扑属性（由 parent_id 决定），若只用裁剪后的可见节点算，
   * 平移时成员不断进出视口会导致质心/凸包每帧变化 → 外框抖动漂移。
   * 代价是每次 data 变化重算一次，与视口无关，用 useMemo 缓存。
   */
  const partitionData = useMemo(() => assignPartitions(displayNodes), [displayNodes])

  /**
   * R3-b3「语义噪声地形」L2：有机领土（基于**全量展示节点**，与视口无关）。
   *
   * 与旧版 computeTerritoryHierarchy 的差别：
   *   - 栅格化时采样点先经 domain warp（区域形状不规则，像 MC 生物群系）；
   *   - 边界经「细分 → 噪声抖动 → 锚点 Chaikin」长成有机曲线；
   *   - 相邻分区共享逐位相同的边界点列（严格接壤，不重叠不留缝）；
   *   - 各层共用同一张栅格 + 跨层联合锚点，子层严格嵌套于父层。
   * 与 partitions 一样必须用全量节点算，否则平移时边界会抖动。
   */
  const territoryLevels = useMemo(() => {
    // minMembers: 1（R3-b4b）：分区的**全部直接子内容**都成块——哪怕单成员
    // 叶子（如 操作系统 下的 文件系统 / I-O与设备管理）。此前默认 3 会把
    // 它们滤出块层级，导致「操作系统只分裂出 进程管理 一个子块」。
    // 容器节点在深层的单成员鬼影已由 buildPartitionLevels 结构性排除。
    // maxLevels: 8（R3-b4c）：**按树一路拆到叶子块**——此前默认 4 在
    // 同步与互斥/进程与线程 这层截断，10 个章节子块（信号/信号量/条件变量…）
    // 全部挤在一个巨型块里不得浮现。8 ≥ 全局树最大深度(6)+2，够到底。
    const levels = buildPartitionLevels(displayNodes, { minMembers: 1, maxLevels: 8 })
    const polys = computeTerrainHierarchy(displayNodes, levels)
    const built = levels.map((lv, i) => {
      const territories = (polys[i] ?? [])
        .slice()
        .sort((a, b) => Math.abs(polyArea(b.polygon)) - Math.abs(polyArea(a.polygon)))
        .map((t) => ({ ...t, bbox: worldBBox(t.polygon) }))
      // 父块 id：本层分区的 id 在上一层 of 里对应的分区（层 1 无父）。
      // 尺寸驱动揭示按**块**判定：子块是否浮现取决于父块在屏上的大小。
      const parentOf = new Map<string, string | null>(
        lv.partitions.map((p) => [p.id, i > 0 ? (levels[i - 1]!.of.get(p.id) ?? null) : null]),
      )
      // 成员世界坐标（Phase 2 城市肌理：按块取成员生成城镇建筑群）
      const membersOf = new Map<string, Array<{ x: number; y: number }>>()
      for (const n of displayNodes) {
        const pid = lv.of.get(n.id)
        if (pid == null) continue
        const arr = membersOf.get(pid)
        if (arr) arr.push({ x: n.x, y: n.y })
        else membersOf.set(pid, [{ x: n.x, y: n.y }])
      }
      return {
        level: lv.level,
        titleOf: new Map(lv.partitions.map((p) => [p.id, p.title])),
        parentOf,
        territories,
        byId: new Map(territories.map((t) => [t.id, t])),
        // 成员归属（P2 城市肌理用：按块查成员点，生成城镇建筑群）
        of: lv.of,
        membersOf,
      }
    })
    // 有子块的层集合：某块「让位淡出」只发生在它确实有子块领土时
    //（否则大块淡出后没有子块接管，画面开天窗）。
    for (let i = 0; i < built.length; i++) {
      const withChildren = new Set<string>()
      if (i + 1 < built.length) {
        for (const [id, pid] of built[i + 1]!.parentOf) {
          if (pid) withChildren.add(pid)
        }
      }
      ;(built[i] as { withChildren: Set<string> }).withChildren = withChildren
    }
    // 最深容器层（R3-b4c）：仍有多成员分区（能继续拆出子块）的最深层级。
    // 更深全是单成员叶子块——树已到底，不能再拆；原子节点揭示的门控挂这层
    // （挂最深叶子层的话，~48 世界单位的叶子块永远够不到揭示门槛）。
    ;(built as { deepestContainer: number }).deepestContainer = deepestContainerLevel(levels)
    return built
  }, [displayNodes])

  // 节点查找表：只在 displayNodes 变化时重建（此前每帧重建两张 Map，白费）
  const posOf = useMemo(() => new Map(displayNodes.map((n) => [n.id, n])), [displayNodes])
  const kindOf = useMemo(
    () => new Map(displayNodes.map((n) => [n.id, n.kind ?? 'knowledge'])),
    [displayNodes],
  )
  /**
   * 叶子（原子知识点）id 集合：分档揭示的最深层只画这些点。
   * 容器节点（操作系统 / 进程管理等有子节点者）此刻以「块」呈现，
   * 若仍作为圆点上屏，会和真正的知识点挤在一起、互相压字。
   */
  const leafIds = useMemo(() => {
    const hasChild = new Set<string>()
    for (const n of displayNodes) if (n.parentId) hasChild.add(n.parentId)
    const set = new Set<string>()
    for (const n of displayNodes) if (!hasChild.has(n.id)) set.add(n.id)
    return set
  }, [displayNodes])
  /**
   * 原子节点揭示的门控层 = **最深容器层**（R3-b4c，见 territoryLevels memo）。
   * 此前用 territoryLevels.length（最深叶子层）——maxLevels=8 后那层全是
   * 单成员叶子块，尺寸门控永远不满足，节点永不出现。
   */
  const deepestContainer = (territoryLevels as { deepestContainer?: number }).deepestContainer ?? 1

  /**
   * 分档揭示的**尺寸度量**：各层「最大块」的世界 bbox 尺寸（仅 data 变化时算一次）。
   * 揭示判据是「块在屏幕上够不够大」（短边 × zoom ≥ 阈值），不是绝对 zoom——
   * 同一层各块尺寸可差 20 倍，固定 zoom 门槛必然顾此失彼（实测 zoom 0.74
   * 时计算机在屏上已 569×589px 却不分裂）。见 viewport.ts。
   */
  const revealMetrics = useMemo(() => {
    const levelExtent = territoryLevels.map((lv) => {
      let bw = 0
      let bh = 0
      for (const t of lv.territories) {
        const w = t.bbox.maxX - t.bbox.minX
        const h = t.bbox.maxY - t.bbox.minY
        // 取「短边最大」的那一块：只要有一块大到值得展开，这一层就该揭示
        if (Math.min(w, h) > Math.min(bw, bh)) {
          bw = w
          bh = h
        }
      }
      return { w: bw, h: bh }
    })
    return { levelExtent }
  }, [territoryLevels])

  // 渲染
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = window.devicePixelRatio || 1
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    canvas.width = w * dpr
    canvas.height = h * dpr
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const size = { width: w, height: h }
    ctx.clearRect(0, 0, w, h)
    // Phase 2「有山有水」：整幅先铺深海底色（块贴图的光晕外缘与它同色无缝衔接，
    // 块间的空白即「海」；贴图未覆盖的远海也是同一片水）。
    const ocean = '#0d1b2a'
    ctx.fillStyle = ocean
    ctx.fillRect(0, 0, w, h)

    // data 变化（territoryLevels 重建）→ 贴图缓存整表作废
    if (lastTerrainRef.current !== territoryLevels) {
      lastTerrainRef.current = territoryLevels
      bakeRef.current.clear()
    }
    let bakeBudget = bakeBudgetRef.current

    // 渲染管线全部使用树布局的展示坐标（语义聚团），原始 pos_x/pos_y 不再直接上屏
    const visible = cullNodes(displayNodes, vp, size, 100)
    // 聚合仍只对可见节点做（省算力）；但分区映射来自全量，保证边界稳定。
    const { partitions, of: partOf } = partitionData
    const isTag = (id: string) => kindOf.get(id) === 'tag'

    // 分档揭示（R3-b4b）：**尺寸驱动、按块判定**。
    //   某块的子块是否浮现，只看这块自己在屏上够不够大（短边×zoom ≥ 门槛，
    //   门槛随深度 +60px/层）——密集处逐级细分、稀疏处保持整块；
    //   父块在子块浮现时同步淡出；原子节点等最深**容器**层块足够宽裕才出现。
    const showNodes = showAtomicNodes(vp.zoom, deepestContainer, revealMetrics)

    // ---- 分区块（有机斑块，块间留空隙），画在边与节点之下 ----
    // 每块 alpha = 浮现进度（父块够大）× 让位剩余（自己未被子块取代）。
    let terrPts = 0 // 本帧实际投影到屏幕的领土路径点数（稀疏化后）
    let terrRaw = 0 // 本帧涉及的领土多边形原始顶点数（对比稀疏化效果用）
    // 视口世界矩形（含极小余量）：世界 bbox 不相交的领土整块跳过，连投影都不做。
    // detail 缩放下屏幕只覆盖很小一片世界，绝大部分领土在这里被零成本剔除。
    const halfW = w / (2 * vp.zoom)
    const halfH = h / (2 * vp.zoom)
    const wMinX = vp.cx - halfW
    const wMaxX = vp.cx + halfW
    const wMinY = vp.cy - halfH
    const wMaxY = vp.cy + halfH
    // 各层可见块计数（alpha ≥ 0.5）：用于报告「正在看哪一层」
    const visibleCount = new Array<number>(territoryLevels.length).fill(0)
    if (territoryLevels.length > 0) {
      // 本帧已占用的标题矩形（用于轻量避让：各块标题互不遮挡）
      const labelRects: Array<{ x0: number; y0: number; x1: number; y1: number }> = []
      const shortOf = (bb: { minX: number; minY: number; maxX: number; maxY: number }): number =>
        Math.min(bb.maxX - bb.minX, bb.maxY - bb.minY) * vp.zoom
      for (const lv of territoryLevels) {
        if (lv.territories.length === 0) continue
        const withChildren = (lv as { withChildren?: Set<string> }).withChildren
        for (const t of lv.territories) {
          // 世界 bbox 预判（保守：bbox 不相交 ⇏ 形状不相交，但 bbox 相交才可能画）
          const bb = t.bbox
          if (bb.maxX < wMinX || bb.minX > wMaxX || bb.maxY < wMinY || bb.minY > wMaxY) continue
          // —— 浮现：父块屏幕短边达到门槛（层 1 恒已浮现）。
          // 父块领土缺失（被 minMembers 过滤）时沿父链向上找最近的存在块；
          // 链上找不到任何祖先块则保持 alpha = 1（兜底，避免画面开天窗）。
          let alpha = 1
          if (lv.level > 1) {
            let pid = lv.parentOf.get(t.id) ?? null
            let plvIdx = lv.level - 2
            for (let hop = 0; hop < 3 && pid; hop++) {
              const pt = territoryLevels[plvIdx]?.byId.get(pid)
              if (pt) {
                alpha = childRevealProgress(shortOf(pt.bbox), plvIdx + 1)
                break
              }
              pid = territoryLevels[plvIdx]?.parentOf.get(pid) ?? null
              plvIdx--
            }
          }
          // —— 让位：自己的子块浮现时自己淡出（没有子块领土的块永不淡出）
          if (withChildren?.has(t.id)) {
            const ownFade = childRevealProgress(shortOf(bb), lv.level)
            alpha *= 1 - ownFade
          }
          if (alpha <= 0.02) continue
          // 裁剪 + 稀疏化：路径点数由屏幕几何决定（拖动卡顿修复的关键）
          const screenPts = toScreenSparse(t.polygon, vp, size, 1.2)
          terrRaw += t.polygon.length
          if (screenPts.length < 3) continue
          terrPts += screenPts.length
          const isTop = lv.level === 1
          // 有机边界已由噪声+Chaikin 平滑；轻微圆角抹平锚点处的像素级尖角
          traceRoundedPolygon(ctx, screenPts, 3)
          // —— Phase 2 地形贴图：优先画烘焙产物（高程色带 + hillshade，含块外
          // 海面光晕），未烘焙（首帧/预算耗尽）回退纯色填充，下一帧补上。
          let tile = bakeRef.current.get(t.id)
          if (!tile && bakeBudget > 0) {
            bakeBudget--
            const baked = bakeTerrainTile(t.polygon, hashSeed(t.id))
            if (baked) {
              tile = baked
              bakeRef.current.set(t.id, baked)
            }
          }
          if (tile) {
            const p0 = worldToScreen(tile.bbox.minX, tile.bbox.minY, vp, size)
            const pw = (tile.bbox.maxX - tile.bbox.minX) * vp.zoom
            const ph = (tile.bbox.maxY - tile.bbox.minY) * vp.zoom
            ctx.globalAlpha = alpha
            ctx.drawImage(tile.canvas, p0.x, p0.y, pw, ph)
            ctx.globalAlpha = 1
            // 海岸线：有机边界本体描边（贴图外缘即海岸）
            ctx.strokeStyle = `rgba(126,164,196,${(isTop ? 0.5 : 0.36) * alpha})`
            ctx.lineWidth = isTop ? 1.6 : 1.1
            ctx.setLineDash([7, 6])
            ctx.stroke()
            ctx.setLineDash([])
            // 等高线（矢量层，缩放不糊）：块在屏上足够大才画，隔点采样省投影
            if (shortOf(bb) > 150) {
              ctx.strokeStyle = `rgba(170,184,202,${0.24 * alpha})`
              ctx.lineWidth = 1
              for (const ring of tile.contours) {
                ctx.beginPath()
                for (let k = 0; k < ring.length; k += 2) {
                  const q = worldToScreen(ring[k]!.x, ring[k]!.y, vp, size)
                  if (k === 0) ctx.moveTo(q.x, q.y)
                  else ctx.lineTo(q.x, q.y)
                }
                ctx.stroke()
              }
            }
            // 城市肌理（L4）：最深容器层的块（叶子知识点所在的「城镇」），块在屏上
            // 够大且原子点未铺开时画；块淡出（alpha）时城镇同步淡出。
            if (lv.level === deepestContainer && shortOf(bb) > 240 && !showNodes) {
              const members = lv.membersOf?.get(t.id)
              if (members && members.length > 0) {
                const rects = cityTexture(members, { seed: hashSeed(t.id + ':city') })
                const z = vp.zoom
                for (const rc of rects) {
                  const q = worldToScreen(rc.x, rc.y, vp, size)
                  ctx.save()
                  ctx.translate(q.x, q.y)
                  ctx.rotate(rc.rot)
                  ctx.globalAlpha = alpha * (0.25 + 0.5 * rc.shade)
                  ctx.fillStyle = 'rgb(214,202,168)'
                  ctx.fillRect((-rc.w * z) / 2, (-rc.h * z) / 2, rc.w * z, rc.h * z)
                  ctx.restore()
                }
                ctx.globalAlpha = 1
              }
            }
          } else {
            // 回退：未烘焙时的纯色块（下一帧起被地形贴图取代）
            ctx.fillStyle = `rgba(88,166,255,${(isTop ? 0.07 : 0.05) * alpha})`
            ctx.fill()
            ctx.strokeStyle = `rgba(88,166,255,${(isTop ? 0.42 : 0.3) * alpha})`
            ctx.lineWidth = isTop ? 1.6 : 1.1
            ctx.setLineDash([7, 6])
            ctx.stroke()
            ctx.setLineDash([])
          }

          // 块标题居中于块内（像地图上的地名）。块足够实（alpha ≥ 0.5）且
          // 屏幕上读得下才画；各块标题做一次轻量避让（下移直到不撞已画标题）。
          // 最深层（showNodes）不画块标题——此时块内已铺满原子知识点及各自标签，
          // 再压一个块名会与知识点标签互相遮挡（实测）。
          if (alpha < 0.5 || showNodes || shortOf(bb) < LABEL_MIN_BLOCK_PX) continue
          visibleCount[lv.level - 1] = (visibleCount[lv.level - 1] ?? 0) + 1
          const anchor = worldToScreen(t.labelX, t.labelY, vp, size)
          const text = lv.titleOf.get(t.id) ?? t.id
          ctx.globalAlpha = alpha
          const fontSize = isTop ? 15 : 12
          ctx.font = `600 ${fontSize}px sans-serif`
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
          const tw = ctx.measureText(text).width
          let ly = anchor.y
          let rect = { x0: anchor.x - tw / 2 - 7, y0: ly - fontSize / 2 - 5, x1: anchor.x + tw / 2 + 7, y1: ly + fontSize / 2 + 5 }
          const overlaps = (r: typeof rect): boolean =>
            labelRects.some((q) => !(r.x1 < q.x0 || r.x0 > q.x1 || r.y1 < q.y0 || r.y0 > q.y1))
          for (let tries = 0; tries < 6 && overlaps(rect); tries++) {
            ly += fontSize + 8
            rect = { ...rect, y0: rect.y0 + fontSize + 8, y1: rect.y1 + fontSize + 8 }
          }
          labelRects.push(rect)
          // 底衬：让标题在节点/边上仍可读
          ctx.fillStyle = 'rgba(11,15,20,0.74)'
          ctx.fillRect(rect.x0, rect.y0, tw + 14, fontSize + 10)
          ctx.fillStyle = isTop ? '#9cc4ff' : '#8ab4f8'
          ctx.fillText(text, anchor.x, ly)
          ctx.globalAlpha = 1
          ctx.textAlign = 'start'
          ctx.textBaseline = 'alphabetic'
        }
      }
    }
    // 「正在看哪一层」= 有可见标题块的最深层（仅用于调试钩子报告）
    let activeLevel = 1
    for (let i = 0; i < visibleCount.length; i++) if ((visibleCount[i] ?? 0) > 0) activeLevel = i + 1

    const labelAlpha = labelAlphaForZoom(vp.zoom)

    // 边（只在显示原子节点时画——块层只看到块，看不到内部连线）
    if (showNodes) {
      ctx.lineWidth = 1
      for (const e of data.edges) {
        const a = posOf.get(e.sourceId)
        const b = posOf.get(e.targetId)
        if (!a || !b) continue
        const pa = worldToScreen(a.x, a.y, vp, size)
        const pb = worldToScreen(b.x, b.y, vp, size)
        if (pa.x < -50 || pa.x > w + 50 || pb.x < -50 || pb.x > w + 50) continue
        // tagged/parent 边（标签连接）用金色虚线区分
        const isTagEdge = e.relationType === 'tagged' || e.relationType === 'parent'
        ctx.strokeStyle = isTagEdge ? 'rgba(212,165,116,0.5)' : 'rgba(120,130,150,0.25)'
        if (isTagEdge) ctx.setLineDash([4, 4])
        else ctx.setLineDash([])
        ctx.beginPath()
        ctx.moveTo(pa.x, pa.y)
        ctx.lineTo(pb.x, pb.y)
        ctx.stroke()
      }
      ctx.setLineDash([])
    }

    // 节点 / 簇（只在最深一层才显示原子知识点）
    // leafIds：只画叶子（原子知识点）。容器节点（操作系统 / 进程管理…）
    // 已由「块 + 块标题」表达，再冒出一个点会压住真正的知识点（实测踩坑）。
    const units = showNodes
      ? clusterNodes(visible, vp.zoom, {
          partitionOf: partOf,
          partitions,
          leafIds,
          // R3-b4c：原子视图**彻底停用聚合**——深层出现「计算机 · N 项」
          // 这类粗粒度簇只会误导（showNodes × 聚合的重叠区间产物）。
          aggregate: false,
        })
      : []
    for (const u of units) {
      const p = worldToScreen(u.x, u.y, vp, size)
      if (p.x < -30 || p.x > w + 30 || p.y < -30 || p.y > h + 30) continue
      const r = nodeRadiusForZoom(vp.zoom, u.kind === 'cluster', u.memberIds.length)
      // 标签虚拟节点：金色菱形（跨分支概念）
      if (u.kind === 'node' && isTag(u.id)) {
        const s = r + 2
        ctx.beginPath()
        ctx.moveTo(p.x, p.y - s)
        ctx.lineTo(p.x + s, p.y)
        ctx.lineTo(p.x, p.y + s)
        ctx.lineTo(p.x - s, p.y)
        ctx.closePath()
        ctx.fillStyle = '#d4a574'
        ctx.fill()
        ctx.strokeStyle = 'rgba(212,165,116,0.9)'
        ctx.lineWidth = 1.5
        ctx.stroke()
        if (labelAlpha > 0.02) {
          ctx.globalAlpha = labelAlpha
          ctx.fillStyle = '#e8c9a0'
          ctx.font = '11px sans-serif'
          ctx.fillText('#' + u.label, p.x + s + 3, p.y + 3)
          ctx.globalAlpha = 1
        }
        continue
      }
      ctx.beginPath()
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2)
      ctx.fillStyle = colorForMastery(u.mastery)
      ctx.fill()
      // 簇加一圈浅描边，与单点区分
      if (u.kind === 'cluster') {
        ctx.strokeStyle = 'rgba(255,255,255,0.28)'
        ctx.lineWidth = 1.5
        ctx.stroke()
      }
      if (labelAlpha > 0.02) {
        ctx.globalAlpha = labelAlpha
        ctx.fillStyle = '#c9d1d9'
        ctx.font = '11px sans-serif'
        // 簇标签放节点下方居中，单点标签放右侧
        if (u.kind === 'cluster') {
          ctx.textAlign = 'center'
          ctx.fillText(u.label, p.x, p.y + r + 13)
          ctx.textAlign = 'start'
        } else {
          ctx.fillText(u.label, p.x + r + 3, p.y + 3)
        }
        ctx.globalAlpha = 1
      }
    }

    // 轻量调试钩子：scripts/verify-perf.mjs 逐帧采样用（每帧一次对象赋值，开销可忽略）。
    // csig 只取屏幕中央核心区（±1/4 屏）的簇——边缘簇会因缩放时可见集进出而变化，
    // 核心区簇在档内缩放时成员恒定，其世界坐标签名应严格不变（不随缩放逐帧重排）。
    const coreHalfW = w / 4
    const coreHalfH = h / 4
    const csig = units
      .filter((u) => u.kind === 'cluster')
      .filter((u) => {
        const p = worldToScreen(u.x, u.y, vp, size)
        return (
          Math.abs(p.x - w / 2) <= coreHalfW &&
          Math.abs(p.y - h / 2) <= coreHalfH
        )
      })
      .map((u) => `${u.x.toFixed(1)},${u.y.toFixed(1)}`)
      .sort()
      .join(';')
    ;(window as unknown as { __akgFrame?: Record<string, number | string> }).__akgFrame = {
      t: performance.now(),
      zoom: vp.zoom,
      cx: vp.cx,
      cy: vp.cy,
      units: units.length,
      clusters: units.reduce((s, u) => (u.kind === 'cluster' ? s + 1 : s), 0),
      baked: bakeRef.current.size,
      csig,
      terrPts,
      terrRaw,
      activeLevel,
      showNodes: showNodes ? 1 : 0,
      blocks: territoryLevels.reduce((s, lv) => s + (lv.level === activeLevel ? lv.territories.length : 0), 0),
      // 尺寸驱动揭示的可观测指标：揭示层最大块的屏幕短边（px）
      revealPx:
        activeLevel >= 1 && revealMetrics.levelExtent[activeLevel - 1]
          ? Math.round(
              Math.min(
                revealMetrics.levelExtent[activeLevel - 1]!.w,
                revealMetrics.levelExtent[activeLevel - 1]!.h,
              ) * vp.zoom,
            )
          : 0,
    }
  }, [displayNodes, posOf, kindOf, leafIds, data.edges, vp, partitionData, territoryLevels, deepestContainer, revealMetrics])

  /** 指针相对 canvas 的坐标 */
  const localPoint = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const canvas = canvasRef.current!
    const rect = canvas.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }

  const canvasSize = (): { width: number; height: number } => ({
    width: canvasRef.current?.clientWidth ?? 0,
    height: canvasRef.current?.clientHeight ?? 0,
  })

  /**
   * 滚轮 / 触控板（non-passive 注册，故可 preventDefault）。
   * - ctrlKey/metaKey：浏览器把触控板「捏合」合成为 Ctrl+wheel → 缩放
   * - 普通 wheel：触控板双指滑动 → 平移
   */
  const onWheel = useCallback((e: WheelEvent) => {
    e.preventDefault()
    const canvas = canvasRef.current
    if (!canvas) return
    const p = localPoint(e)
    const size = canvasSize()
    if (e.ctrlKey || e.metaKey) {
      // 捏合 / Ctrl+滚轮：以光标为锚点缩放
      const factor = Math.exp(-e.deltaY * 0.01)
      setVp((v) => zoomAt(v, size, p.x, p.y, factor))
    } else {
      // 触控板双指滑动：平移（按当前缩放折算世界位移）
      setVp((v) => ({ ...v, cx: v.cx + e.deltaX / v.zoom, cy: v.cy + e.deltaY / v.zoom }))
    }
  }, [])

  // wheel 需 non-passive 才能 preventDefault（阻止浏览器对整页缩放）
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [onWheel])

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = e.currentTarget
    canvas.setPointerCapture(e.pointerId)
    const p = localPoint(e)
    pointersRef.current.set(e.pointerId, p)
    movedRef.current = false

    const pts = [...pointersRef.current.values()]
    if (pts.length === 1) {
      // 单指/鼠标：开始平移
      dragRef.current = { x: p.x, y: p.y, cx: vp.cx, cy: vp.cy }
      pinchRef.current = null
    } else if (pts.length === 2) {
      // 双指：开始捏合
      const [a, b] = pts as [{ x: number; y: number }, { x: number; y: number }]
      dragRef.current = null
      pinchRef.current = {
        dist: Math.max(1, distance(a, b)),
        cx: (a.x + b.x) / 2,
        cy: (a.y + b.y) / 2,
        zoom: vp.zoom,
      }
    }
  }

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return
    const p = localPoint(e)
    pointersRef.current.set(e.pointerId, p)
    const pts = [...pointersRef.current.values()]

    if (pts.length >= 2 && pinchRef.current) {
      const [a, b] = pts as [{ x: number; y: number }, { x: number; y: number }]
      const start = pinchRef.current
      const dist = Math.max(1, distance(a, b))
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      movedRef.current = true
      const scale = dist / start.dist
      const newZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, start.zoom * scale))
      // 以「起始视口 + 起始中点」为基准换算，保证捏合中点世界坐标稳定：
      // 先求起始中点对应的世界坐标，再令新视口使该世界点落在当前中点。
      const size = canvasSize()
      const startVp: Viewport = { cx: start.cx, cy: start.cy, zoom: start.zoom }
      const anchor = screenToWorld(start.cx, start.cy, startVp, size)
      const cx = anchor.x - (mid.x - size.width / 2) / newZoom
      const cy = anchor.y - (mid.y - size.height / 2) / newZoom
      setVp({ cx, cy, zoom: newZoom })
      return
    }

    const d = dragRef.current
    if (!d) return
    const dx = p.x - d.x
    const dy = p.y - d.y
    if (Math.hypot(dx, dy) > 3) movedRef.current = true
    setVp((v) => ({ ...v, cx: d.cx - dx / v.zoom, cy: d.cy - dy / v.zoom }))
  }

  const endPointer = (e: React.PointerEvent<HTMLCanvasElement>) => {
    pointersRef.current.delete(e.pointerId)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const pts = [...pointersRef.current.values()]
    if (pts.length === 0) {
      dragRef.current = null
      pinchRef.current = null
    } else if (pts.length === 1) {
      // 捏合中松开一指 → 平滑转为平移，避免跳变
      pinchRef.current = null
      const p0 = pts[0]!
      dragRef.current = { x: p0.x, y: p0.y, cx: vp.cx, cy: vp.cy }
    }
  }

  const onClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onSelect || movedRef.current) return
    const canvas = canvasRef.current
    if (!canvas) return
    const size = canvasSize()
    const sx = e.clientX - canvas.getBoundingClientRect().left
    const sy = e.clientY - canvas.getBoundingClientRect().top
    // 命中检测：找最近且在半径内的节点（用展示坐标，与渲染一致）
    let hit: string | null = null
    let best = 14 * 14
    for (const n of displayNodes) {
      const p = worldToScreen(n.x, n.y, vp, size)
      const dd = (p.x - sx) ** 2 + (p.y - sy) ** 2
      if (dd < best) {
        best = dd
        hit = n.id
      }
    }
    if (hit) onSelect(hit)
  }

  const zoomBy = (factor: number) => {
    const size = canvasSize()
    setVp((v) => zoomAt(v, size, size.width / 2, size.height / 2, factor))
  }

  return (
    <div className="graph-view">
      <div className="graph-toolbar">
        <span>节点 {data.nodes.length} · 边 {data.edges.length}</span>
        <span>掌握 {data.stats?.mastered ?? 0} · 薄弱 {data.stats?.weak ?? 0}</span>
        <span>缩放 {vp.zoom.toFixed(2)}（{lodForZoom(vp.zoom)}）</span>
        <button onClick={() => zoomBy(1.3)}>放大</button>
        <button onClick={() => zoomBy(1 / 1.3)}>缩小</button>
        <button onClick={() => setVp((v) => ({ ...v, zoom: 1 }))}>重置</button>
        <span className="graph-hint">拖动平移 · 双指捏合/滚轮缩放</span>
      </div>
      <canvas
        ref={canvasRef}
        className="graph-canvas"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onPointerLeave={endPointer}
        onClick={onClick}
      />
    </div>
  )
}

