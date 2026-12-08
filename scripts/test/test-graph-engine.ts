// 图谱引擎核心测试（Phase 2C）：视口/裁剪/LOD/装配（纯函数）
// 运行：npx tsx scripts/test-graph-engine.ts

import {
  worldToScreen,
  screenToWorld,
  visibleWorldRect,
  cullNodes,
  lodForZoom,
  zoomAt,
  clusterNodes,
  colorForMastery,
  buildGraphData,
  graphStats,
  type GraphNode,
} from '../../packages/graph-engine/src/index.js'
import type { Knowledge, Relation } from '../../packages/shared/src/types.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const vp = { cx: 100, cy: 100, zoom: 2 }
const size = { width: 800, height: 600 }

// ---- 1) 坐标变换往返一致 ----
const s = worldToScreen(150, 100, vp, size)
const back = screenToWorld(s.x, s.y, vp, size)
assert(Math.abs(back.x - 150) < 1e-9 && Math.abs(back.y - 100) < 1e-9, '往返应一致')
console.log('[1] 坐标变换 OK')

// ---- 2) 可见矩形 ----
const r = visibleWorldRect(vp, size)
assert(r.maxX - r.minX === size.width / vp.zoom, '可见宽度=width/zoom')
console.log('[2] 可见矩形 OK ->', (r.maxX - r.minX).toFixed(1))

// ---- 3) 裁剪 ----
const nodes: GraphNode[] = [
  { id: 'a', title: 'A', x: 100, y: 100, parentId: null, mastery: 50, difficulty: 0.6, type: 'fact' },
  { id: 'b', title: 'B', x: 9999, y: 9999, parentId: null, mastery: 50, difficulty: 0.6, type: 'fact' },
]
const visible = cullNodes(nodes, vp, size)
assert(visible.length === 1 && visible[0]!.id === 'a', '应只保留视口内节点')
console.log('[3] 裁剪 OK ->', visible.length)

// ---- 4) LOD 层级 ----
assert(lodForZoom(0.1) === 'overview', '拉远→overview')
assert(lodForZoom(1) === 'domain', '中距→domain')
assert(lodForZoom(3) === 'detail', '拉近→detail')
console.log('[4] LOD 层级 OK')

// ---- 5) 锚点缩放 ----
const z2 = zoomAt(vp, size, 400, 300, 2)
assert(z2.zoom === 4, 'zoom 应翻倍')
// 锚点(屏幕中心)的世界坐标在缩放前后不变 = 相机中心
assert(Math.abs(z2.cx - 100) < 1e-6 && Math.abs(z2.cy - 100) < 1e-6, '中心锚点应保持相机中心')
console.log('[5] 锚点缩放 OK')

// ---- 6) LOD 聚合 ----
const many: GraphNode[] = Array.from({ length: 20 }, (_, i) => ({
  id: 'n' + i,
  title: 'n' + i,
  x: 10 + i * 2, // 都在很小区域内
  y: 10 + i * 2,
  parentId: null,
  mastery: 50,
  difficulty: 0.6,
  type: 'fact',
}))
const overviewUnits = clusterNodes(many, 0.1) // 远：强聚合
assert(overviewUnits.length < 20, `聚合后应少于 20，实际 ${overviewUnits.length}`)
assert(overviewUnits.some((u) => u.kind === 'cluster'), '应产生簇')
const detailUnits = clusterNodes(many, 3) // 近：不聚合
assert(detailUnits.length === 20 && detailUnits.every((u) => u.kind === 'node'), 'detail 不聚合')
console.log(`[6] LOD 聚合 OK -> overview ${overviewUnits.length} 单元 / detail 20 单元`)

// ---- 7) 状态色 ----
assert(colorForMastery(90) === '#22c55e', '已掌握→绿')
assert(colorForMastery(10) === '#ef4444', '薄弱→红')
assert(colorForMastery(0) === '#9ca3af', '未学→灰')
console.log('[7] 状态色 OK')

// ---- 8) 数据装配 ----
const now = new Date().toISOString()
const k1: Knowledge = { knowledge_id: 'k1', title: 'A', content: '', parent_id: null, tag_ids: [], knowledge_type: 'fact', weight: 1, difficulty: 0.6, sort_order: 0, review_status: 'default', edit_count: 0, content_hash: '', deleted_at: null, pos_x: 10, pos_y: 20, pos_pinned: false, ease_factor: 2.5, interval_days: 0, last_review_at: null, repetitions: 0, source: 'manual', read_count: 0, last_read_at: null, read_duration_sec: 0, create_time: now, update_time: now }
const k2: Knowledge = { ...k1, knowledge_id: 'k2', title: 'B', pos_x: 30, pos_y: 40 }
const rel: Relation = { relation_id: 'r1', source_id: 'k1', target_id: 'k2', relation_type: 'prerequisite', weight: 1, source: 'ai', review_status: 'default', create_time: now }
const data = buildGraphData([k1, k2], [rel], (id) => (id === 'k1' ? 90 : 30))
assert(data.nodes.length === 2, '应装配 2 节点')
assert(data.edges.length === 1, '应装配 1 边')
const stats = graphStats(data)
assert(stats.mastered === 1 && stats.weak === 1, '统计应 1 掌握 1 薄弱')
console.log(`[8] 数据装配 OK -> ${stats.nodes} 节点 / ${stats.edges} 边 / 掌握 ${stats.mastered} / 薄弱 ${stats.weak}`)

console.log('\n✅ 图谱引擎核心测试全部通过（8/8）')
