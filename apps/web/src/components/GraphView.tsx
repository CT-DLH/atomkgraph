// 图谱视图（模块2）：Canvas 渲染 + 视口/裁剪/LOD，复用 @atomkgraph/graph-engine 纯逻辑。
// 节点位置来自知识点的固定坐标（pos_x/pos_y）；颜色编码掌握度。

import { useEffect, useRef, useState } from 'react'
import {
  cullNodes,
  clusterNodes,
  colorForMastery,
  worldToScreen,
  zoomAt,
  lodForZoom,
  type GraphData,
  type Viewport,
} from '@atomkgraph/graph-engine'

export function GraphView({
  data,
  onSelect,
}: {
  data: GraphData & { stats?: { nodes: number; edges: number; mastered: number; weak: number } }
  onSelect?: (id: string) => void
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [vp, setVp] = useState<Viewport>({ cx: 0, cy: 0, zoom: 0.6 })
  const dragRef = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null)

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
    const units = clusterNodes(visible, vp.zoom)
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

  // 交互：拖拽平移 + 滚轮缩放 + 点击选节点
  const onWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const size = { width: canvas.clientWidth, height: canvas.clientHeight }
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1
    setVp((v) => zoomAt(v, size, e.clientX - rect.left, e.clientY - rect.top, factor))
  }

  const onMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    dragRef.current = { x: e.clientX, y: e.clientY, cx: vp.cx, cy: vp.cy }
  }

  const onMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const d = dragRef.current
    if (!d) return
    setVp((v) => ({ ...v, cx: d.cx - (e.clientX - d.x) / v.zoom, cy: d.cy - (e.clientY - d.y) / v.zoom }))
  }

  const onMouseUp = () => {
    dragRef.current = null
  }

  const onClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onSelect) return
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const size = { width: canvas.clientWidth, height: canvas.clientHeight }
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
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

  return (
    <div className="graph-view">
      <div className="graph-toolbar">
        <span>节点 {data.nodes.length} · 边 {data.edges.length}</span>
        <span>掌握 {data.stats?.mastered ?? 0} · 薄弱 {data.stats?.weak ?? 0}</span>
        <span>缩放 {vp.zoom.toFixed(2)}（{lodForZoom(vp.zoom)}）</span>
        <button onClick={() => setVp((v) => ({ ...v, zoom: Math.min(8, v.zoom * 1.3) }))}>放大</button>
        <button onClick={() => setVp((v) => ({ ...v, zoom: Math.max(0.05, v.zoom / 1.3) }))}>缩小</button>
      </div>
      <canvas
        ref={canvasRef}
        className="graph-canvas"
        onWheel={onWheel}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onMouseLeave={onMouseUp}
        onClick={onClick}
      />
    </div>
  )
}
