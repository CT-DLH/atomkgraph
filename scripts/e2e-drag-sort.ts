// 真机验证：拖拽排序的后端链路（等价于前端 handleDrop 发出的请求）。
// 前端发的是 POST /api/knowledge/:id/move { before_id } 或 { after_id }，
// 这里直接打同样的接口，确认顺序真的变了。
const BASE = 'http://127.0.0.1:3939'

let PASS = 0, FAIL = 0
const ok = (cond: boolean, label: string) => {
  if (cond) { PASS++; console.log(`  ✓ ${label}`) }
  else { FAIL++; console.log(`  ✗ ${label}`) }
}

async function j<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(BASE + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const t = await r.text()
  try { return JSON.parse(t) as T } catch { throw new Error(`${path} → ${r.status} ${t.slice(0, 200)}`) }
}

/** 取某父节点下的子节点，按后端返回的 sort_order 顺序。 */
async function childTitles(parentId: string | null): Promise<Array<{ id: string; title: string }>> {
  // 正确接口是 /api/knowledge/tree（返回 {knowledge, children}）；
  // 不是 /api/knowledge?tree=1（那个是扁平的全量列表，不分组）。
  const tree = await j<any[]>('/api/knowledge/tree')
  const find = (nodes: any[]): any[] | null => {
    for (const n of nodes) {
      if (n.knowledge.knowledge_id === parentId) return n.children
      const got = find(n.children)
      if (got) return got
    }
    return null
  }
  const list = parentId === null ? tree.map((n: any) => n) : (find(tree) ?? [])
  return list.map((c: any) => ({ id: c.knowledge.knowledge_id, title: c.knowledge.title }))
}

async function main() {
  console.log('后端：' + BASE)

  // 1. 建一个父节点和三个子节点
  const parent = await j<{ knowledge_id: string }>('/api/knowledge', {
    method: 'POST',
    body: JSON.stringify({ title: '拖拽测试父节点-' + Date.now(), content: 'x' }),
  })
  const pid = parent.knowledge_id
  console.log(`  父节点 ${pid}`)

  const kids: string[] = []
  for (const n of ['AAA', 'BBB', 'CCC']) {
    const k = await j<{ knowledge_id: string }>('/api/knowledge', {
      method: 'POST',
      body: JSON.stringify({ title: `拖拽-${n}-${Date.now()}`, content: 'x', parent_id: pid }),
    })
    kids.push(k.knowledge_id)
  }
  console.log(`  子节点：A=${kids[0]} B=${kids[1]} C=${kids[2]}`)

  let order = await childTitles(pid)
  console.log('  初始顺序：' + order.map(o => o.title.split('-')[1]).join(' → '))
  ok(order.length === 3, `三个子节点都在（${order.length}）`)

  // 2. 模拟「把 AAA 拖到 CCC 之后」→ 期望 BBB → CCC → AAA
  const r1 = await j<any>(`/api/knowledge/${kids[0]}/move`, {
    method: 'POST',
    body: JSON.stringify({ after_id: kids[2] }),
  })
  ok(r1.ok !== false, `move(after_id) 成功：${JSON.stringify(r1).slice(0, 80)}`)

  order = await childTitles(pid)
  const o1 = order.map(o => o.title.split('-')[1])
  console.log('  拖到 CCC 之后：' + o1.join(' → '))
  ok(o1.join(',') === 'BBB,CCC,AAA', `顺序变成 BBB → CCC → AAA（实际 ${o1.join(',')}）`)

  // 3. 模拟「把 AAA 拖到 BBB 之前」→ 期望 AAA → BBB → CCC
  const r2 = await j<any>(`/api/knowledge/${kids[0]}/move`, {
    method: 'POST',
    body: JSON.stringify({ before_id: kids[1] }),
  })
  ok(r2.ok !== false, `move(before_id) 成功`)

  order = await childTitles(pid)
  const o2 = order.map(o => o.title.split('-')[1])
  console.log('  拖到 BBB 之前：' + o2.join(' → '))
  ok(o2.join(',') === 'AAA,BBB,CCC', `顺序恢复 AAA → BBB → CCC（实际 ${o2.join(',')}）`)

  // 4. sort_order 必须是递增的稀疏值（后端约定 10/20/30）
  const raw = await j<any[]>('/api/knowledge/tree')
  const findRaw = (nodes: any[]): any[] | null => {
    for (const n of nodes) {
      if (n.knowledge.knowledge_id === pid) return n.children
      const got = findRaw(n.children)
      if (got) return got
    }
    return null
  }
  const kidsRaw = findRaw(raw) ?? []
  const sos = kidsRaw.map((c: any) => c.knowledge.sort_order)
  console.log('  sort_order：' + sos.join(', '))
  ok(sos.every((s: number, i: number) => i === 0 || s > sos[i - 1]), `sort_order 递增（${sos.join(',')}）`)
  ok(sos.length === 3 && sos[1] - sos[0] >= 1, `保持稀疏间隔`)

  // 5. 清理
  for (const k of kids) {
    await fetch(`${BASE}/api/knowledge/${k}`, { method: 'DELETE' }).catch(() => null)
  }
  await fetch(`${BASE}/api/knowledge/${pid}`, { method: 'DELETE' }).catch(() => null)
  console.log('  已清理测试数据')

  console.log(`\n结果：${PASS} 通过 / ${FAIL} 失败`)
  process.exit(FAIL ? 1 : 0)
}

main().catch((e) => { console.error('失败：', e.message); process.exit(1) })
