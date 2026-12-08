// 知识点邻域（详情页小图谱）测试：KnowledgeService.neighborhood()。
// 覆盖：根节点 / 中间层 / 叶子 / 孤立点 / 子节点超限截断 / 深层链 depth 钳制 / 不存在节点。
// 纯内存 DB，不依赖 LLM 与向量索引。
// 运行：npx tsx scripts/test-neighborhood.ts

import { openDatabase, KnowledgeService } from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const db = openDatabase(':memory:')
const knowledge = new KnowledgeService(db)

let pass = 0
const ok = (label: string): void => {
  pass++
  console.log(label)
}

// [0] 不存在的节点 → null（路由据此返 404）
assert(knowledge.neighborhood('kn_nope') === null, '不存在节点应返回 null')
ok('[0] 不存在节点返回 null')

// [1] 建链：数学 → 微积分 → 极限 → 泰勒展开（4 层）
const math = knowledge.create({ title: '数学', content: '根' })
const calc = knowledge.create({ title: '微积分', content: '中层', parent_id: math.knowledge_id })
const limit = knowledge.create({ title: '极限', content: '深层', parent_id: calc.knowledge_id })
const taylor = knowledge.create({ title: '泰勒展开', content: '叶', parent_id: limit.knowledge_id })
ok('[1] 已建立 4 层链')

// [2] 根节点：无祖先、有 1 个子节点、path 为自身标题
const nbRoot = knowledge.neighborhood(math.knowledge_id)!
assert(nbRoot.ancestors.length === 0, `根节点祖先应为 0，实际 ${nbRoot.ancestors.length}`)
assert(nbRoot.children.length === 1 && nbRoot.children[0]!.title === '微积分', '根节点子节点应为微积分')
assert(nbRoot.child_total === 1, `根节点 child_total 应为 1，实际 ${nbRoot.child_total}`)
assert(nbRoot.path === '数学', `根节点 path 应为「数学」，实际「${nbRoot.path}」`)
assert(nbRoot.node.id === math.knowledge_id, 'node 应为自身')
ok('[2] 根节点邻域正确')

// [3] 叶子节点：无子节点，祖先取「离自己最近的 2 层」（默认 depth=2）
// ancestors 按「根 → 父」排列：index 0 是这 2 层里最远的，末位是直接父节点。
const nbLeaf = knowledge.neighborhood(taylor.knowledge_id)!
assert(nbLeaf.children.length === 0 && nbLeaf.child_total === 0, '叶子节点应无子节点')
assert(nbLeaf.ancestors.length === 2, `默认 depth=2 应取 2 层祖先，实际 ${nbLeaf.ancestors.length}`)
assert(nbLeaf.ancestors[0]!.title === '微积分', `应取最近 2 层，首位应是微积分，实际「${nbLeaf.ancestors[0]!.title}」`)
assert(nbLeaf.ancestors[1]!.title === '极限', `末位应是直接父节点极限，实际「${nbLeaf.ancestors[1]!.title}」`)
assert(nbLeaf.path === '数学 / 微积分 / 极限 / 泰勒展开', `path 应含全链，实际「${nbLeaf.path}」`)
ok('[3] 叶子节点祖先链正确（depth=2，取最近两层，根→父）')

// [4] depth 参数：0 = 不带祖先；10 = 超限被钳到 8 层（本链只有 3 层可给）
const nbZero = knowledge.neighborhood(taylor.knowledge_id, { depth: 0 })!
assert(nbZero.ancestors.length === 0, `depth=0 应无祖先，实际 ${nbZero.ancestors.length}`)
const nbDeep = knowledge.neighborhood(taylor.knowledge_id, { depth: 10 })!
assert(nbDeep.ancestors.length === 3, `链上只有 3 个祖先，应全部返回，实际 ${nbDeep.ancestors.length}`)
assert(nbDeep.ancestors[0]!.title === '数学', 'depth 拉满时数组首位应是最远的根（数学）')
assert(nbDeep.ancestors[2]!.title === '极限', 'depth 拉满时数组末位应是直接父节点（极限）')
ok('[4] depth 参数生效（0 / 超限）')

// [5] 子节点超限截断：制造 5 个子节点，childLimit=2
const parent = knowledge.create({ title: '父' })
const kids = ['a', 'b', 'c', 'd', 'e'].map((t) => knowledge.create({ title: t, parent_id: parent.knowledge_id }))
const nbClip = knowledge.neighborhood(parent.knowledge_id, { childLimit: 2 })!
assert(nbClip.children.length === 2, `childLimit=2 应只返回 2 个，实际 ${nbClip.children.length}`)
assert(nbClip.child_total === 5, `child_total 应报真实总数 5，实际 ${nbClip.child_total}`)
assert(
  nbClip.children.every((c) => kids.some((k) => k.knowledge_id === c.id)),
  '截断后的子节点应都来自真实子节点',
)
ok('[5] 子节点截断正确（返回 2 / 总数 5）')

// [6] 孤立点：只返回自己，祖先与子节点都空
const orphan = knowledge.create({ title: '待归位', content: '还没想好挂哪', is_orphan: true })
const nbOrphan = knowledge.neighborhood(orphan.knowledge_id)!
assert(nbOrphan.ancestors.length === 0, '孤立点不应有祖先')
assert(nbOrphan.children.length === 0, '孤立点不应有子节点')
assert(nbOrphan.child_total === 0, '孤立点 child_total 应为 0')
assert(nbOrphan.node.is_orphan === true, '孤立点应标记 is_orphan')
assert(nbOrphan.path === '待归位', `孤立点 path 应为自身，实际「${nbOrphan.path}」`)
ok('[6] 孤立点只返回自身')

// [7] node 的 child_count：中间节点应如实报告自己的子节点数
const nbCalc = knowledge.neighborhood(calc.knowledge_id)!
assert(nbCalc.node.child_count === 1, `微积分应有 1 个子节点，实际 ${nbCalc.node.child_count}`)
assert(nbLeaf.node.child_count === 0, '泰勒展开应是叶子（child_count=0）')
ok('[7] child_count 上报正确')

// [8] 挂接即升级：孤立点挂到父节点下后，邻域应反映出父子关系
knowledge.update(orphan.knowledge_id, { parent_id: calc.knowledge_id })
const nbUpgraded = knowledge.neighborhood(orphan.knowledge_id)!
assert(nbUpgraded.ancestors.length === 2, `升级后应有 2 层祖先，实际 ${nbUpgraded.ancestors.length}`)
assert(nbUpgraded.path === '数学 / 微积分 / 待归位', `升级后 path 应更新，实际「${nbUpgraded.path}」`)
const nbCalc2 = knowledge.neighborhood(calc.knowledge_id)!
assert(nbCalc2.child_total === 2, `微积分现在应有 2 个子节点，实际 ${nbCalc2.child_total}`)
ok('[8] 挂接后邻域即时更新')

console.log(`\n${pass}/${pass} 通过`)
