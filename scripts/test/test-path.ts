// graph-engine 学习路径单测：拓扑排序 / 主线(平行) / BFS 路径
import {
  topoSortPrerequisite,
  computeMainline,
  mainlineToChain,
  shortestPath,
} from '../../packages/graph-engine/src/path.js'
import type { GraphEdge } from '../../packages/graph-engine/src/types.js'

let pass = 0, fail = 0
function assert(c: boolean, m: string) {
  if (c) { pass++; console.log('  ok', m) }
  else { fail++; console.log('  FAIL', m) }
}

const E = (s: string, t: string, type: GraphEdge['relationType'] = 'prerequisite'): GraphEdge => ({
  sourceId: s, targetId: t, relationType: type,
})

// ---- 拓扑排序：加→乘→{除,幂} ----
const nodes = ['加', '减', '乘', '除', '幂']
const edges = [E('加', '乘'), E('加', '减'), E('乘', '除'), E('乘', '幂')]
const topo = topoSortPrerequisite(nodes, edges)
assert(topo[0] === '加', '拓扑序首节点为「加」（入度 0）')
assert(topo.indexOf('乘') < topo.indexOf('除'), '乘 在 除 之前')
assert(topo.indexOf('加') < topo.indexOf('乘'), '加 在 乘 之前')
assert(topo.length === 5, '拓扑序包含全部 5 个节点')

// ---- 平行主线：加→乘→除 与 加→乘→幂 等长，合并为平行主线 ----
const ml = computeMainline(nodes, edges)
assert(ml.length === 3, '最长链长度 3，实际: ' + ml.length)
assert(ml.nodeIds.length === 4, '主线含 4 节点（加/乘/除/幂），实际: ' + ml.nodeIds.length)
assert(ml.nodeIds.includes('加') && ml.nodeIds.includes('乘'), '主线含 加/乘')
assert(ml.nodeIds.includes('除') && ml.nodeIds.includes('幂'), '平行主线含 除/幂 两个分支')
assert(!ml.nodeIds.includes('减'), '减 是支线，不在主线内')
assert(ml.edges.length === 3, '主线含 3 条边，实际: ' + ml.edges.length)

// ---- 提取一条线性链（用于单链 Tour） ----
const chain = mainlineToChain(ml)
assert(chain[0] === '加' && chain[1] === '乘', '线性链以 加>乘 开头')
assert(chain.length === 3, '线性链长度 3，实际: ' + chain.length)

// ---- 明确单链：幂后再挂幂函数，主线变长 ----
const nodes2 = ['加', '乘', '除', '幂', '幂函数']
const edges2 = [E('加', '乘'), E('乘', '除'), E('乘', '幂'), E('幂', '幂函数')]
const ml2 = computeMainline(nodes2, edges2)
assert(ml2.length === 4, '明确主线长度 4，实际: ' + ml2.length)
assert(mainlineToChain(ml2).join('>') === '加>乘>幂>幂函数', '线性链 加>乘>幂>幂函数')
assert(!ml2.nodeIds.includes('除'), '除 成为支线（链更短）')

// ---- 环兜底 ----
const cyc = ['a', 'b', 'c']
const cycEdges = [E('a', 'b'), E('b', 'c'), E('c', 'a')]
assert(topoSortPrerequisite(cyc, cycEdges).length === 3, '有环时拓扑仍返回全部 3 节点')
assert(computeMainline(cyc, cycEdges).length === 0, '纯环无主线（长度为 0）')

// ---- BFS 最短路径 ----
const p = shortestPath('加', '幂', edges)
assert(p.join('>') === '加>乘>幂', '最短路径 加>乘>幂，实际: ' + p.join('>'))
assert(shortestPath('幂', '幂', edges).length === 1, '起点=终点返回单元素')
assert(shortestPath('减', '幂', edges).join('>') === '减>加>乘>幂', '可穿反向边')
assert(shortestPath('加', '减', edges).join('>') === '加>减', '相邻路径')

// ---- 空边 / 非 prerequisite ----
assert(computeMainline(nodes, []).length === 0, '无边时长链为空')
assert(shortestPath('加', '减', []).length === 0, '无边时路径不可达')
const mixed = [E('加', '乘'), E('加', '幂', 'related')]
assert(computeMainline(['加', '乘', '幂'], mixed).nodeIds.length === 2, 'related 边不参与主线')

console.log(`\n[test-path] ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
