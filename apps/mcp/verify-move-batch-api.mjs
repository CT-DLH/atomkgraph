// 树形重组 / 批量 / 关系迁移 的 HTTP 端点验证（真实 server + 真实 HTTP，随机端口）。
//
// 覆盖：
//   [1] POST /api/knowledge/:id/move        移动（含子树跟随、sort_order）
//   [2] 移动的三条红线（挂自己 / 成环 / 父节点不存在）→ 400 且带 code
//   [3] POST /api/knowledge/:id/reparent-subtree   children_only 拍平
//   [4] PATCH /api/knowledge/:id 的 PATCH 语义（未传字段保持）与环路 400
//   [5] POST /api/relations/batch         批量建关系（逐项结果、207）
//   [6] POST /api/relations/migrate       关系迁移
//   [7] DELETE /api/knowledge/:id         返回影响面 + ?migrate_relations_to 一次做完
//   [8] POST /api/knowledge/batch         批量 ops + $ref 串联 + 逐项结果
//   [9] 并发建关系不撞 SQLITE_BUSY（busy_timeout 生效）
//
// 运行：npx tsx apps/mcp/verify-move-batch-api.mjs

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0
let failed = 0
function check(cond, msg, detail = '') {
  if (cond) {
    pass++
    console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`)
  } else {
    failed++
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-move-'))
const { createApp } = await import('../server/src/app.js')
const { openDatabase, KnowledgeService } = await import('../../packages/core/src/index.js')

const dbPath = join(tmpDir, 'test.db')
const seed = openDatabase(dbPath)
const ks = new KnowledgeService(seed)
const math = ks.create({ title: '数学' })
const calc = ks.create({ title: '微积分', parent_id: math.knowledge_id })
const limit = ks.create({ title: '极限', parent_id: calc.knowledge_id })
const taylor = ks.create({ title: '泰勒展开', parent_id: limit.knowledge_id })
const linalg = ks.create({ title: '线性代数', parent_id: math.knowledge_id })
// 注意：seed 连接**保持打开**——后面的用例还要继续用 ks 造数据。
// server 走另一条连接读同一个文件，WAL + busy_timeout 保证两者不打架。

const backend = createApp({ dbPath })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })

const req = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  let json = null
  try {
    json = await res.json()
  } catch {
    json = null
  }
  return { status: res.status, body: json }
}

try {
  // --- [1] 移动 -------------------------------------------------------------
  const m1 = await req('POST', `/api/knowledge/${calc.knowledge_id}/move`, {
    parent_id: linalg.knowledge_id,
    sort_order: 3,
  })
  check(m1.status === 200, '[1] 移动返回 200', `实际 ${m1.status}`)
  check(m1.body?.knowledge?.parent_id === linalg.knowledge_id, '[1b] parent_id 已改')
  check(m1.body?.knowledge?.sort_order === 3, '[1c] sort_order 同时生效', `${m1.body?.knowledge?.sort_order}`)
  check(m1.body?.moved_descendants === 2, '[1d] 子树跟随：带走 2 个后代', `${m1.body?.moved_descendants}`)

  const m2 = await req('POST', `/api/knowledge/${calc.knowledge_id}/move`, { parent_id: null })
  check(m2.status === 200 && m2.body?.knowledge?.parent_id === null, '[1e] parent_id=null 移到顶层')

  // 复位
  await req('POST', `/api/knowledge/${calc.knowledge_id}/move`, { parent_id: math.knowledge_id })

  // --- [2] 三条红线 ---------------------------------------------------------
  const bad1 = await req('POST', `/api/knowledge/${calc.knowledge_id}/move`, {
    parent_id: calc.knowledge_id,
  })
  check(bad1.status === 400 && bad1.body?.code === 'SELF_PARENT', '[2] 挂到自己 → 400 SELF_PARENT', JSON.stringify(bad1.body))

  const bad2 = await req('POST', `/api/knowledge/${math.knowledge_id}/move`, {
    parent_id: taylor.knowledge_id,
  })
  check(bad2.status === 400 && bad2.body?.code === 'CYCLE', '[2b] 挂到子孙（成环）→ 400 CYCLE', JSON.stringify(bad2.body))

  const bad3 = await req('POST', `/api/knowledge/${math.knowledge_id}/move`, { parent_id: 'kn_nope' })
  check(bad3.status === 400 && bad3.body?.code === 'PARENT_NOT_FOUND', '[2c] 父节点不存在 → 400', JSON.stringify(bad3.body))

  const bad4 = await req('POST', `/api/knowledge/${math.knowledge_id}/move`, {})
  check(bad4.status === 400, '[2d] 缺 parent_id 字段 → 400（与「显式传 null」区分）', JSON.stringify(bad4.body))

  // --- [3] reparent_subtree -------------------------------------------------
  const mid = ks.create({ title: '中间层', parent_id: math.knowledge_id })
  const leafA = ks.create({ title: 'A', parent_id: mid.knowledge_id })
  const leafB = ks.create({ title: 'B', parent_id: mid.knowledge_id })
  const flat = await req('POST', `/api/knowledge/${mid.knowledge_id}/reparent-subtree`, {
    parent_id: calc.knowledge_id,
    mode: 'children_only',
  })
  check(flat.status === 200 && flat.body?.moved?.length === 2, '[3] children_only 拍平 2 个子节点', JSON.stringify(flat.body?.moved))
  const afterA = await req('GET', `/api/knowledge/${leafA.knowledge_id}`)
  check(afterA.body?.knowledge?.parent_id === calc.knowledge_id, '[3b] A 已挂到新父节点')
  const afterMid = await req('GET', `/api/knowledge/${mid.knowledge_id}`)
  check(afterMid.body?.knowledge?.parent_id === math.knowledge_id, '[3c] 中间层自己原地不动')

  // --- [4] PATCH 语义 -------------------------------------------------------
  const tagged = ks.create({ title: '带标签', tag_ids: ['tg_a', 'tg_b'], difficulty: 0.3 })
  const p1 = await req('PATCH', `/api/knowledge/${tagged.knowledge_id}`, { title: '改标题' })
  check(
    p1.status === 200 && p1.body?.tag_ids?.length === 2 && p1.body?.difficulty === 0.3,
    '[4] PATCH：只传 title 时 tag_ids / difficulty 保持原值',
    `tags=${p1.body?.tag_ids?.length} diff=${p1.body?.difficulty}`,
  )
  const p2 = await req('PATCH', `/api/knowledge/${tagged.knowledge_id}`, { tag_ids: [] })
  check(p2.status === 200 && p2.body?.tag_ids?.length === 0, '[4b] tag_ids 整体替换：[] 即清空')
  const p3 = await req('PATCH', `/api/knowledge/${math.knowledge_id}`, { parent_id: taylor.knowledge_id })
  check(p3.status === 400 && p3.body?.code === 'CYCLE', '[4c] PATCH 改 parent_id 成环 → 400（不是 500）', JSON.stringify(p3.body))
  const p4 = await req('PATCH', `/api/knowledge/${linalg.knowledge_id}`, { sort_order: 9, pos_x: 33 })
  check(p4.body?.sort_order === 9 && p4.body?.pos_x === 33, '[4d] sort_order / pos_x 可写')

  // --- [5] 关系批量 ---------------------------------------------------------
  const rb = await req('POST', '/api/relations/batch', {
    relations: [
      { source_id: math.knowledge_id, target_id: calc.knowledge_id, relation_type: 'prerequisite' },
      { source_id: calc.knowledge_id, target_id: limit.knowledge_id, relation_type: 'related' },
      { source_id: math.knowledge_id, target_id: 'kn_missing', relation_type: 'related' },
    ],
  })
  check(rb.status === 207, '[5] 有失败项时返回 207', `实际 ${rb.status}`)
  check(rb.body?.results?.length === 3, '[5b] 逐项结果（3 项，与输入同序）')
  check(rb.body?.succeeded === 2 && rb.body?.failed === 1, '[5c] 统计正确', `成 ${rb.body?.succeeded} 败 ${rb.body?.failed}`)
  check(rb.body?.results?.[2]?.ok === false, '[5d] 失败项带原因', rb.body?.results?.[2]?.error)

  const rb2 = await req('POST', '/api/relations/batch', {
    relations: [
      { source_id: limit.knowledge_id, target_id: taylor.knowledge_id, relation_type: 'related' },
      { source_id: leafA.knowledge_id, target_id: leafB.knowledge_id, relation_type: 'confusable' },
    ],
  })
  check(rb2.status === 200 && rb2.body?.ok === true, '[5e] 全部成功返回 200')

  // --- [6] 关系迁移 ---------------------------------------------------------
  const heir = ks.create({ title: '数学(重建)' })
  const mg = await req('POST', '/api/relations/migrate', {
    from_id: math.knowledge_id,
    to_id: heir.knowledge_id,
  })
  check(mg.status === 200, '[6] 关系迁移 200', JSON.stringify(mg.body))
  check((mg.body?.moved ?? 0) > 0, '[6b] 有边被改指', `moved=${mg.body?.moved}`)
  const heirRels = await req('GET', `/api/knowledge/${heir.knowledge_id}/relations`)
  check(Array.isArray(heirRels.body) && heirRels.body.length > 0, '[6c] 新节点已接管旧关系', `${heirRels.body?.length} 条`)
  const mgBad = await req('POST', '/api/relations/migrate', { from_id: 'kn_nope', to_id: heir.knowledge_id })
  check(mgBad.status === 404, '[6d] 源不存在 → 404', `实际 ${mgBad.status}`)

  // --- [7] 删除返回影响面 ---------------------------------------------------
  await req('POST', '/api/relations', {
    source_id: taylor.knowledge_id,
    target_id: heir.knowledge_id,
    relation_type: 'confusable',
  })
  const childOfHeir = ks.create({ title: 'heir 子节点', parent_id: heir.knowledge_id })
  const del = await req('DELETE', `/api/knowledge/${heir.knowledge_id}`)
  check(del.status === 200, '[7] 删除 200')
  check(del.body?.reparented_children?.includes(childOfHeir.knowledge_id), '[7b] 返回被上提的子节点')
  check((del.body?.affected_relations?.length ?? 0) > 0, '[7c] 返回失效关系清单', `${del.body?.affected_relations?.length} 条`)
  check(typeof del.body?.hint === 'string', '[7d] 带死边提示（告诉调用方下一步）')

  // 一次做完「迁关系 + 删旧」
  const old2 = ks.create({ title: '旧节点2' })
  const new2 = ks.create({ title: '新节点2' })
  await req('POST', '/api/relations', { source_id: taylor.knowledge_id, target_id: old2.knowledge_id })
  const del2 = await req('DELETE', `/api/knowledge/${old2.knowledge_id}?migrate_relations_to=${new2.knowledge_id}`)
  check(del2.status === 200 && del2.body?.migrated_relations?.moved === 1, '[7e] ?migrate_relations_to 一次迁完再删', JSON.stringify(del2.body?.migrated_relations))
  const newRels = await req('GET', `/api/knowledge/${new2.knowledge_id}/relations`)
  check(Array.isArray(newRels.body) && newRels.body.length === 1, '[7f] 关系确实落到新节点', `${newRels.body?.length} 条`)

  // --- [8] 批量 ops + $ref --------------------------------------------------
  const bt = await req('POST', '/api/knowledge/batch', {
    ops: [
      { op: 'create', ref: 'root', title: '批量根' },
      { op: 'create', ref: 'a', title: '批量A', parent_id: { $ref: 'root' } },
      { op: 'create', ref: 'b', title: '批量B', parent_id: '$root' },
      { op: 'relation', source_id: '$a', target_id: '$b', relation_type: 'related' },
      { op: 'move', knowledge_id: '$b', parent_id: '$a' },
      { op: 'delete', knowledge_id: 'kn_nope' },
    ],
  })
  check(bt.status === 207 || bt.status === 200, '[8] 批量返回', `实际 ${bt.status}`)
  check(bt.body?.results?.length === 6, '[8b] 6 项逐项结果（不再是只回 1 个）')
  check(bt.body?.succeeded === 5 && bt.body?.failed === 1, '[8c] 统计正确', `成 ${bt.body?.succeeded} 败 ${bt.body?.failed}`)
  const bId = bt.body?.results?.[2]?.knowledge_id
  const bNode = bId ? await req('GET', `/api/knowledge/${bId}`) : null
  check(
    bNode?.body?.knowledge?.parent_id === bt.body?.results?.[1]?.knowledge_id,
    '[8d] $ref 串联生效：B 最终挂在 A 下（create → move）',
  )
  const btStop = await req('POST', '/api/knowledge/batch', {
    stop_on_error: true,
    ops: [
      { op: 'create', title: '会成功' },
      { op: 'delete', knowledge_id: 'kn_nope' },
      { op: 'create', title: '会被跳过' },
    ],
  })
  check(btStop.body?.results?.[2]?.skipped === true, '[8e] stop_on_error：后续项标记 skipped')
  const btEmpty = await req('POST', '/api/knowledge/batch', { ops: [] })
  check(btEmpty.status === 400, '[8f] ops 为空 → 400')

  // --- [9] 并发建关系不撞锁（busy_timeout） ----------------------------------
  const pairs = []
  for (let i = 0; i < 20; i++) {
    pairs.push({ source_id: math.knowledge_id, target_id: leafA.knowledge_id, relation_type: 'related' })
  }
  // 拆成 20 个并发请求，模拟「并行建关系」
  const concurrent = await Promise.all(pairs.map((p) => req('POST', '/api/relations', p)))
  const allOk = concurrent.every((r) => r.status === 200)
  check(allOk, '[9] 20 个并发建关系全部成功（busy_timeout 生效，不再随机 SQLITE_BUSY）',
    concurrent.filter((r) => r.status !== 200).map((r) => `${r.status}:${JSON.stringify(r.body)}`).slice(0, 2).join(' | '))

  console.log(`\n${pass}/${pass + failed} 通过`)
} finally {
  await backend.app.close()
  try {
    seed.close()
  } catch {
    // 已关闭则忽略
  }
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄偶发未释放，忽略清理失败
  }
}

process.exit(failed > 0 ? 1 : 0)
