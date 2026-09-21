// 检查图谱：节点、边、悬空边（指向已删节点）
const B = 'http://127.0.0.1:3939'
const [all, g] = await Promise.all([
  fetch(B + '/api/knowledge').then(r => r.json()),
  fetch(B + '/api/graph').then(r => r.json()),
])
const m = new Map(all.map(k => [k.knowledge_id, k.title]))
console.log('节点', all.length, '| 边', g.edges.length)
console.log('--- 边（source ->[type]-> target）---')
let dangling = 0
for (const e of g.edges) {
  const s = m.get(e.sourceId) ?? ('【悬空:' + e.sourceId + '】')
  const t = m.get(e.targetId) ?? ('【悬空:' + e.targetId + '】')
  if (!m.has(e.sourceId) || !m.has(e.targetId)) dangling++
  console.log(s, '->[' + e.relationType + ']->', t)
}
console.log('悬空边数:', dangling)
