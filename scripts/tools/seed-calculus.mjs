// 一次性 seed：把微积分前置知识链补入图谱（经 HTTP API，server 是唯一写库进程）。
const BASE = 'http://127.0.0.1:3939'

async function post(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const t = await r.text()
  if (!r.ok) throw new Error(`${path} ${r.status} ${t}`)
  return t ? JSON.parse(t) : null
}

async function patch(path, body) {
  const r = await fetch(BASE + path, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const t = await r.text()
  if (!r.ok) throw new Error(`${path} ${r.status} ${t}`)
  return t ? JSON.parse(t) : null
}

// 幂等：按标题查已有节点（顶级或指定父下）
async function listAll() {
  const r = await fetch(BASE + '/api/knowledge')
  return r.json()
}

async function ensure(title, parentId, extra = {}) {
  const all = await listAll()
  const found = all.find((k) => k.title === title && (k.parent_id ?? null) === (parentId ?? null))
  if (found) {
    console.log('  =', title, '(已存在)')
    return found
  }
  const k = await post('/api/knowledge', { title, parent_id: parentId ?? null, ...extra })
  console.log('  +', title, k.knowledge_id)
  return k
}

async function relate(fromId, toId, type = 'prerequisite') {
  const r = await post('/api/relations', { source_id: fromId, target_id: toId, relation_type: type })
  console.log('  ->', type, fromId, '=>', toId)
  return r
}

// 找顶级或某父下的节点 id（用于迁移）
async function findId(title) {
  const all = await listAll()
  const k = all.find((x) => x.title === title)
  return k ? k.knowledge_id : null
}

console.log('[1] 建微积分根')
const math = await ensure('微积分', null)

console.log('[2] 建一级分支')
const limit = await ensure('极限', math.knowledge_id)
const deriv = await ensure('导数与微分', math.knowledge_id)
const apply = await ensure('微分学应用', math.knowledge_id)
const integral = await ensure('积分', math.knowledge_id)

console.log('[3] 极限子节点')
const seqLimit = await ensure('数列极限', limit.knowledge_id)
const fnLimit = await ensure('函数极限', limit.knowledge_id)
await ensure('无穷小与无穷大', limit.knowledge_id)
await ensure('极限的运算法则', limit.knowledge_id)
await ensure('两个重要极限', limit.knowledge_id)
const cont = await ensure('连续性', limit.knowledge_id)

console.log('[4] 导数子节点')
const derivDef = await ensure('导数定义', deriv.knowledge_id)
await ensure('求导法则', deriv.knowledge_id)
await ensure('基本初等函数导数表', deriv.knowledge_id)
await ensure('高阶导数', deriv.knowledge_id)
await ensure('微分与线性近似', deriv.knowledge_id)

console.log('[5] 微分学应用子节点')
const mvt = await ensure('中值定理', apply.knowledge_id)
await ensure('洛必达法则', apply.knowledge_id)
await ensure('单调性与极值', apply.knowledge_id)
await ensure('凹凸性与拐点', apply.knowledge_id)

console.log('[6] 积分子节点')
const indef = await ensure('不定积分', integral.knowledge_id)
await ensure('换元积分法', integral.knowledge_id)
await ensure('分部积分法', integral.knowledge_id)
const defInt = await ensure('定积分', integral.knowledge_id)
await ensure('微积分基本定理', integral.knowledge_id)

console.log('[7] 迁移现有 3 个顶级节点到微积分下')
for (const t of ['泰勒展开', '二重积分换元法', '三重积分']) {
  const id = await findId(t)
  if (id) {
    await patch(`/api/knowledge/${encodeURIComponent(id)}`, { parent_id: math.knowledge_id })
    console.log('  move', t, '-> 微积分')
  }
}
const taylor = await findId('泰勒展开')
const dblIntegral = await findId('二重积分换元法')
const tripleIntegral = await findId('三重积分')

console.log('[8] 连前置关系链（prerequisite）')
// 极限链
await relate(fnLimit.knowledge_id, derivDef.knowledge_id)
await relate(derivDef.knowledge_id, mvt.knowledge_id)
// 级数/泰勒：依赖导数与中值定理
await relate(derivDef.knowledge_id, taylor)
await relate(mvt.knowledge_id, taylor)
// 积分链
await relate(derivDef.knowledge_id, indef.knowledge_id)
await relate(indef.knowledge_id, defInt.knowledge_id)
await relate(defInt.knowledge_id, dblIntegral)
await relate(defInt.knowledge_id, tripleIntegral)

console.log('[9] 完成，统计当前图谱')
const finalAll = await listAll()
console.log('  知识点总数:', finalAll.length)
const rels = await (await fetch(BASE + '/api/graph')).json()
console.log('  图谱节点:', rels.nodes.length, '边:', rels.edges.length)

