// 布局算法复杂度微基准：验证 assignPosition 是否为 O(1) 摊销
import { incrementalLayout } from '../../packages/core/src/layout.js'
import type { Knowledge } from '../../packages/shared/src/types.js'

function gen(count: number): Knowledge[] {
  const now = new Date().toISOString()
  const nodes: Knowledge[] = []
  for (let i = 0; i < count; i++) {
    nodes.push({
      knowledge_id: `k${i}`,
      title: `n${i}`,
      content: '',
      parent_id: i === 0 ? null : `k${Math.max(0, Math.floor((i - 1) / 3))}`,
      tag_ids: [],
      knowledge_type: 'fact',
      weight: 1,
      difficulty: 0.6,
      sort_order: i,
      review_status: 'default',
      edit_count: 0,
      content_hash: `h${i}`,
      deleted_at: null,
      pos_x: 0,
      pos_y: 0,
      pos_pinned: false,
      ease_factor: 2.5,
      interval_days: 0,
      last_review_at: null,
      repetitions: 0,
      source: 'import',
      read_count: 0,
      last_read_at: null,
      read_duration_sec: 0,
      create_time: now,
      update_time: now,
    })
  }
  return nodes
}

const sizes = [1000, 5000, 10000, 20000, 50000]
const results: Array<{ n: number; ms: number; perNode: number }> = []
for (const n of sizes) {
  const nodes = gen(n)
  const t0 = Date.now()
  incrementalLayout(nodes)
  const ms = Date.now() - t0
  results.push({ n, ms, perNode: Number((ms / n * 1000).toFixed(3)) })
  console.log(`${n} 节点: ${ms}ms（${(ms / n * 1000).toFixed(3)} µs/节点）`)
}

// 线性验证：若 O(n)，ms/n 应大致恒定
console.log('\n===== 线性度检查 =====')
const base = results[0]!
for (const r of results) {
  const ratio = (r.ms / r.n) / (base.ms / base.n)
  console.log(`${r.n}: ms/n 相对 1000 节点 = ${ratio.toFixed(2)}x ${ratio < 3 ? '✓ 近线性' : '⚠ 超线性'}`)
}
