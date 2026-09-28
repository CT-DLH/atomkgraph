// 图谱视图（模块2）：Canvas 渲染 + 视口/裁剪/LOD，复用 @atomkgraph/graph-engine 纯逻辑。
// 节点位置来自知识点的固定坐标（pos_x/pos_y）；颜色编码掌握度。
//
// 交互统一走 Pointer Events：
// - 单指/鼠标拖动 → 平移
// - 双指捏合 → 缩放（以两指中点为锚点，始终保持该点世界坐标不动）
// - 滚轮 / Ctrl+滚轮 → 缩放；触控板双指滚动 → 平移
// 关键：canvas 必须 touch-action:none，否则浏览器会拦截手势并对整页做缩放（原来的 bug）。

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  cullNodes,
  clusterNodes,
  assignPartitions,
  colorForMastery,
  worldToScreen,
  screenToWorld,
  zoomAt,
  lodForZoom,
  MIN_ZOOM,
  MAX_ZOOM,
  type GraphData,
  type Viewport,
} from '@atomkgraph/graph-engine'

/** 求两指距离 */
const distance = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y)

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

  // 首次加载时把视口对准节点质心
  useEffect(() => {
    if (data.nodes.length === 0) return
    let sx = 0
    let sy = 0
    for (const n of data.nodes) {
      sx += n.x
      sy += n.y
    }
    setVp((v) => ({ ...v, cx: sx / data.nodes.length, cy: sy / data.nodes.length }))
  }, [data])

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
    const graphBg =
      getComputedStyle(document.documentElement).getPropertyValue('--graph-bg').trim() || '#0b0f14'
    ctx.fillStyle = graphBg
    ctx.fillRect(0, 0, w, h)

    const lod = lodForZoom(vp.zoom)
    const visible = cullNodes(data.nodes, vp, size, 100)
    // R3 地基：父子感知聚合——按 parent_id 分区，只有同分区节点才允许合并。
    // 分区由可见节点现算（分区边界依赖父链，裁剪后仍自洽）。
    const { partitions, of: partOf } = assignPartitions(visible)
    const units = clusterNodes(visible, vp.zoom, { partitionOf: partOf, partitions })
    const posOf = new Map(data.nodes.map((n) => [n.id, n]))
    const kindOf = new Map(data.nodes.map((n) => [n.id, n.kind ?? 'knowledge']))
    const isTag = (id: string) => kindOf.get(id) === 'tag'

    // 边（仅 detail/domain 层画，overview 太密）
    if (lod !== 'overview') {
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

    // 节点 / 簇
    for (const u of units) {
      const p = worldToScreen(u.x, u.y, vp, size)
      if (p.x < -30 || p.x > w + 30 || p.y < -30 || p.y > h + 30) continue
      const r = u.kind === 'cluster' ? 10 + Math.min(14, u.memberIds.length) : 6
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
        if (lod !== 'overview') {
          ctx.fillStyle = '#e8c9a0'
          ctx.font = '11px sans-serif'
          ctx.fillText('#' + u.label, p.x + s + 3, p.y + 3)
        }
        continue
      }
      ctx.beginPath()
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2)
      ctx.fillStyle = colorForMastery(u.mastery)
      ctx.fill()
      if (lod === 'detail' && u.kind === 'node') {
        ctx.fillStyle = '#c9d1d9'
        ctx.font = '11px sans-serif'
        ctx.fillText(u.label, p.x + r + 3, p.y + 3)
      }
    }
  }, [data, vp])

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
      dragRef.current = { x: pts[0].x, y: pts[0].y, cx: vp.cx, cy: vp.cy }
    }
  }

  const onClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onSelect || movedRef.current) return
    const canvas = canvasRef.current
    if (!canvas) return
    const size = canvasSize()
    const sx = e.clientX - canvas.getBoundingClientRect().left
    const sy = e.clientY - canvas.getBoundingClientRect().top
    // 命中检测：找最近且在半径内的节点
    let hit: string | null = null
    let best = 14 * 14
    for (const n of data.nodes) {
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

