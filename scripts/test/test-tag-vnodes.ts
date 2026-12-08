// 标签虚拟节点合成单测
import { buildGraphWithTags } from '../../packages/graph-engine/src/build-with-tags.js'
import type { GraphData } from '../../packages/graph-engine/src/types.js'
import type { Knowledge, Tag } from '../../packages/shared/src/types.js'

let pass = 0, fail = 0
function assert(c: boolean, m: string) {
  if (c) { pass++; console.log('  ok', m) }
  else { fail++; console.log('  FAIL', m) }
}

// 构造两个子树各一个「中值定理」知识点，共享 #中值定理 标签
const K = (id: string, title: string, x: number, y: number, mastery: number, tagIds: string[]): Knowledge => ({
  knowledge_id: id, title, content: '', parent_id: null, tag_ids: tagIds,
  knowledge_type: 'derivation', weight: 1, difficulty: 0.6, sort_order: 0,
  review_status: 'default', edit_count: 0, content_hash: '', deleted_at: null,
  pos_x: x, pos_y: y, pos_pinned: false, ease_factor: 2.5, interval_days: 0,
  last_review_at: null, repetitions: 0, source: 'manual',
  read_count: 0, last_read_at: null, read_duration_sec: 0,
  create_time: '', update_time: '',
})

const knowledge = [
  K('k1', '微分中值定理', 10, 20, 80, ['t1']),
  K('k2', '积分中值定理', 30, 40, 60, ['t1']),
  K('k3', '罗尔定理', 5, 5, 100, ['t2']),
  K('k4', '无关知识点', -10, -10, 40, []),
]
const tags: Tag[] = [
  { tag_id: 't1', name: '中值定理', parent_tag_id: null, description: '' },
  { tag_id: 't2', name: '罗尔系', parent_tag_id: 't1', description: '' },
]
const base: GraphData = {
  nodes: knowledge.map(k => ({
    id: k.knowledge_id, title: k.title, x: k.pos_x, y: k.pos_y,
    parentId: null, mastery: k.weight * 0 + (k.knowledge_id === 'k1' ? 80 : k.knowledge_id === 'k2' ? 60 : k.knowledge_id === 'k3' ? 100 : 40),
    difficulty: 0.6, type: 'derivation',
  })),
  edges: [],
}

const g = buildGraphWithTags(base, knowledge, tags)

// 1) 两个标签各合成 1 个虚拟节点
const tagNodes = g.nodes.filter(n => n.kind === 'tag')
assert(tagNodes.length === 2, '合成 2 个标签虚拟节点，实际: ' + tagNodes.length)
assert(tagNodes.every(n => n.id.startsWith('tag:')), '虚拟节点 id 前缀 tag:')

// 2) tagged 边：t1 连 k1,k2；t2 连 k3
const tagged = g.edges.filter(e => e.relationType === 'tagged')
assert(tagged.length === 3, 'tagged 边 3 条（t1→k1,t1→k2,t2→k3），实际: ' + tagged.length)
assert(tagged.some(e => e.sourceId === 'tag:t1' && e.targetId === 'k1'), 't1→k1')
assert(tagged.some(e => e.sourceId === 'tag:t1' && e.targetId === 'k2'), 't1→k2 跨两个子树')

// 3) 质心坐标：t1 成员 k1(10,20) k2(30,40) → (20,30)
const t1 = tagNodes.find(n => n.id === 'tag:t1')!
assert(t1.x === 20 && t1.y === 30, 't1 质心坐标 (20,30)，实际: (' + t1.x + ',' + t1.y + ')')

// 4) 掌握度：t1 成员 80,60 均值 70
assert(t1.mastery === 70, 't1 掌握度均值 70，实际: ' + t1.mastery)

// 5) 默认不含标签层级边
assert(!g.edges.some(e => e.relationType === 'parent'), '默认不含 parent 边')

// 6) 开启标签层级边
const g2 = buildGraphWithTags(base, knowledge, tags, { includeTagHierarchy: true })
const parentEdges = g2.edges.filter(e => e.relationType === 'parent')
assert(parentEdges.length === 1 && parentEdges[0]!.sourceId === 'tag:t1' && parentEdges[0]!.targetId === 'tag:t2', '标签层级边 t1→t2')

// 7) 空标签默认不合成
const emptyTag: Tag = { tag_id: 't9', name: '空标签', parent_tag_id: null, description: '' }
const g3 = buildGraphWithTags(base, knowledge, [...tags, emptyTag])
assert(g3.nodes.filter(n => n.kind === 'tag').length === 2, '空标签默认不合成')
const g4 = buildGraphWithTags(base, knowledge, [...tags, emptyTag], { includeEmptyTags: true })
assert(g4.nodes.filter(n => n.kind === 'tag').length === 3, 'includeEmptyTags=true 时合成空标签')

// 8) 原有节点/边不受影响
assert(g.nodes.filter(n => n.kind !== 'tag').length === 4, '原有 4 个知识点节点保留')

console.log(`\n[test-tag-vnodes] ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
