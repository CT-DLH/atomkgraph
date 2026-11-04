// R18 字段级操作 —— HTTP + MCP handler 双层验证（真实 server + 真实 HTTP）。
//
// 覆盖：
//   [1] POST /api/knowledge 转发 copy_from / sort_order（此前被静默丢弃）
//   [2] POST /api/knowledge 非法 knowledge_type → 400 + code
//   [3] PATCH tag_ids + tag_mode（add / remove）、400 分支
//   [4] PATCH content_append / content_search_replace（含 400 找不到）
//   [5] PATCH before_id / after_id 重排兄弟
//   [6] POST /api/knowledge/:id/move 带 before_id
//   [7] MCP handler 层：response_mode=minimal 的形状（不回灌正文）
//   [8] MCP handler 层：非法类型时抛出 ApiError(400)
//
// 运行：npx tsx apps/mcp/verify-field-ops-api.mjs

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

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-field-'))
const { createApp } = await import('../server/src/app.js')
const { openDatabase, KnowledgeService } = await import('../../packages/core/src/index.js')

const dbPath = join(tmpDir, 'test.db')
const seed = openDatabase(dbPath)
const ks = new KnowledgeService(seed)

const backend = createApp({ dbPath })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })

// MCP 客户端读进程级 AKG_API_BASE——必须在 import client.ts 之前设置。
process.env.AKG_API_BASE = base
const { LEGACY_TOOLS } = await import('./src/server.js')
const callTool = (name, args) => {
  const t = LEGACY_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`未找到工具: ${name}`)
  return t.handler(args ?? {})
}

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
  // --- [1] create 转发 copy_from / sort_order --------------------------------
  const donor = ks.create({ title: '重建源', difficulty: 0.2 })
  const c1 = await req('POST', '/api/knowledge', { title: '重建后', copy_from: donor.knowledge_id })
  check(c1.status === 200 && c1.body?.difficulty === 0.2, '[1] copy_from 经 HTTP 生效（继承 difficulty=0.2）', `status=${c1.status} diff=${c1.body?.difficulty}`)

  const c2 = await req('POST', '/api/knowledge', { title: '定序号', sort_order: 77 })
  check(c2.body?.sort_order === 77, '[1b] sort_order 经 HTTP 生效（此前被丢弃）', `${c2.body?.sort_order}`)

  // --- [2] 非法 knowledge_type ------------------------------------------------
  const bad = await req('POST', '/api/knowledge', { title: '脏类型', knowledge_type: 'concept' })
  check(bad.status === 400 && bad.body?.code === 'INVALID_KNOWLEDGE_TYPE', '[2] 非法 knowledge_type → 400 INVALID_KNOWLEDGE_TYPE', JSON.stringify(bad.body))

  // --- [3] tag_mode -----------------------------------------------------------
  const tagged = ks.create({ title: '标签', tag_ids: ['A', 'B'] })
  const t1 = await req('PATCH', `/api/knowledge/${tagged.knowledge_id}`, { tag_ids: ['C'], tag_mode: 'add' })
  check(t1.status === 200 && t1.body?.tag_ids?.join(',') === 'A,B,C', '[3] PATCH tag_mode=add → A,B,C', `${t1.status} ${t1.body?.tag_ids}`)
  const t2 = await req('PATCH', `/api/knowledge/${tagged.knowledge_id}`, { tag_ids: ['A'], tag_mode: 'remove' })
  check(t2.body?.tag_ids?.join(',') === 'B,C', '[3b] PATCH tag_mode=remove → B,C', `${t2.body?.tag_ids}`)
  const t3 = await req('PATCH', `/api/knowledge/${tagged.knowledge_id}`, { tag_mode: 'add' })
  check(t3.status === 400 && t3.body?.code === 'TAG_MODE_NEEDS_TAG_IDS', '[3c] tag_mode 缺 tag_ids → 400', JSON.stringify(t3.body))

  // --- [4] content 局部编辑 ---------------------------------------------------
  const doc = ks.create({ title: '长文', content: '# T\n\n系数 a = 2。' })
  const a1 = await req('PATCH', `/api/knowledge/${doc.knowledge_id}`, { content_append: '## 补充\n\n新一节。' })
  check(a1.body?.content === '# T\n\n系数 a = 2。\n\n## 补充\n\n新一节。', '[4] content_append 生效', JSON.stringify(a1.body?.content))
  const a2 = await req('PATCH', `/api/knowledge/${doc.knowledge_id}`, { content_search_replace: { old: 'a = 2', new: 'a = 9' } })
  check(a2.body?.content?.includes('a = 9') && !a2.body?.content?.includes('a = 2'), '[4b] content_search_replace 生效', JSON.stringify(a2.body?.content))
  const a3 = await req('PATCH', `/api/knowledge/${doc.knowledge_id}`, { content_search_replace: { old: '不存在', new: 'x' } })
  check(a3.status === 400 && a3.body?.code === 'SEARCH_NOT_FOUND', '[4c] 替换片段找不到 → 400 SEARCH_NOT_FOUND', JSON.stringify(a3.body))

  // --- [5] before_id / after_id ----------------------------------------------
  const root = ks.create({ title: '根' })
  const A = ks.create({ title: 'A', parent_id: root.knowledge_id })
  const B = ks.create({ title: 'B', parent_id: root.knowledge_id })
  const C = ks.create({ title: 'C', parent_id: root.knowledge_id })
  const kids = async () =>
    (await req('GET', '/api/knowledge')).body
      .filter((k) => k.parent_id === root.knowledge_id)
      .sort((x, y) => x.sort_order - y.sort_order)
      .map((k) => k.title)
      .join('')
  check((await kids()) === 'ABC', '[5] 自动稀疏 sort_order，新建顺序 ABC', await kids())
  const r5 = await req('PATCH', `/api/knowledge/${C.knowledge_id}`, { before_id: A.knowledge_id })
  check(r5.status === 200 && (await kids()) === 'CAB', '[5b] PATCH before_id 把 C 插到 A 前 → CAB', await kids())

  // --- [6] move 带 before_id --------------------------------------------------
  const mRoot = ks.create({ title: '移动根' })
  const M1 = ks.create({ title: 'M1', parent_id: mRoot.knowledge_id })
  const M2 = ks.create({ title: 'M2', parent_id: mRoot.knowledge_id })
  const M3 = ks.create({ title: 'M3' })
  const m6 = await req('POST', `/api/knowledge/${M3.knowledge_id}/move`, { parent_id: mRoot.knowledge_id, before_id: M2.knowledge_id })
  const mOrder = (await req('GET', '/api/knowledge')).body
    .filter((k) => k.parent_id === mRoot.knowledge_id)
    .sort((x, y) => x.sort_order - y.sort_order)
    .map((k) => k.title)
    .join('')
  check(m6.status === 200 && mOrder === 'M1M3M2', '[6] move + before_id 一步换父+定位 → M1 M3 M2', `${m6.status} ${mOrder}`)
  const m6bad = await req('POST', `/api/knowledge/${M1.knowledge_id}/move`, { parent_id: mRoot.knowledge_id, after_id: A.knowledge_id })
  check(m6bad.status === 400 && m6bad.body?.code === 'ANCHOR_NOT_SIBLING', '[6b] move 锚点非兄弟 → 400', JSON.stringify(m6bad.body))

  // --- [7] MCP handler：response_mode=minimal ---------------------------------
  const mk = ks.create({ title: 'MCP 节点', content: '很长很长的正文'.repeat(50), tag_ids: ['A'] })
  const upFull = await callTool('akg_update_knowledge', { knowledge_id: mk.knowledge_id, difficulty: 0.3 })
  check(typeof upFull?.content === 'string' && upFull.difficulty === 0.3, '[7] MCP update 默认 full：回完整对象（含正文）', Object.keys(upFull ?? {}).slice(0, 4).join(','))

  const upMin = await callTool('akg_update_knowledge', {
    knowledge_id: mk.knowledge_id,
    tag_ids: ['B'],
    tag_mode: 'add',
    response_mode: 'minimal',
  })
  check(
    upMin?.ok === true && upMin.knowledge_id === mk.knowledge_id && !('content' in upMin) && upMin.changed_fields?.includes('tag_mode'),
    '[7b] MCP update response_mode=minimal：只回 {ok, knowledge_id, changed_fields}，不回灌正文',
    JSON.stringify(upMin),
  )
  check(upMin.changed_fields?.join(',') === 'tag_ids,tag_mode', '[7c] changed_fields 精确列出变更字段', upMin.changed_fields?.join(','))

  const crMin = await callTool('akg_create_knowledge', { title: 'MCP 新建', content: 'x'.repeat(200), response_mode: 'minimal' })
  check(crMin?.ok === true && crMin.title === 'MCP 新建' && !('content' in crMin), '[7d] MCP create response_mode=minimal 不回灌正文', JSON.stringify(crMin))

  const mvMin = await callTool('akg_move_knowledge', { knowledge_id: M3.knowledge_id, parent_id: null, response_mode: 'minimal' })
  check(mvMin?.ok === true && mvMin.parent_id === null && 'moved_descendants' in mvMin && !('content' in mvMin), '[7e] MCP move response_mode=minimal 形状正确', JSON.stringify(mvMin))

  // --- [8] MCP handler 层错误透传 --------------------------------------------
  let threw = null
  try {
    await callTool('akg_create_knowledge', { title: '脏', knowledge_type: 'method' })
  } catch (e) {
    threw = e
  }
  check(threw && threw.status === 400, '[8] MCP handler 遇非法类型抛出 ApiError(400)', threw ? `status=${threw.status} msg=${threw.message?.slice(0, 40)}` : '未抛')

  // --- [9] 写后自检：静默丢弃必须变红 ----------------------------------------
  // 背景：曾反复出现「返回成功、edit_count 照增、但 content_hash 纹丝不动」。
  // 现在服务层写完回读比对，落不下去就报错；空 patch 直接拒。
  const wg = await req('POST', '/api/knowledge', { title: '自检节点', content: '起始正文' })
  const wgId = wg.body.knowledge_id

  const empty = await req('PATCH', `/api/knowledge/${wgId}`, {})
  check(
    empty.status === 400 && empty.body?.code === 'EMPTY_UPDATE',
    '[9a] 空 patch → 400 EMPTY_UPDATE（不再「edit_count+1 什么都没改」）',
    `status=${empty.status} code=${empty.body?.code}`,
  )
  const afterEmpty = await req('GET', `/api/knowledge/${wgId}`)
  check(
    afterEmpty.body.knowledge.edit_count === 0,
    '[9b] 空 patch 被拒后 edit_count 未增',
    String(afterEmpty.body.knowledge.edit_count),
  )

  // 长正文（含完整表格）：必须一字不差落库、hash 必须变
  const bigTable = [
    '## 麦克劳林展开式',
    '',
    '| 函数 | 展开式 | 收敛域 |',
    '|------|--------|--------|',
    ...Array.from({ length: 400 }, (_, i) => `| $x^{${i}}$ | $\\frac{1}{${i + 1}}$ | $(-1,1)$ |`),
    '',
    '> 大段解释：' + '内容'.repeat(300),
  ].join('\n')
  const big = await req('PATCH', `/api/knowledge/${wgId}`, { content: bigTable })
  const readBack = await req('GET', `/api/knowledge/${wgId}`)
  const hashChanged = readBack.body.knowledge.content_hash !== wg.body.content_hash
  check(
    big.status === 200 && readBack.body.knowledge.content === bigTable && hashChanged,
    `[9c] 长正文（${bigTable.length} 字符）一字不差落库且 hash 更新`,
    `status=${big.status} 落库=${readBack.body.knowledge.content?.length} hash变更=${hashChanged}`,
  )

  // MCP 层：minimal 响应也必须带回可用于自检的指纹
  const updMin = await callTool('akg_update_knowledge', {
    knowledge_id: wgId,
    content: '通过 MCP 写的正文',
    response_mode: 'minimal',
  })
  check(
    updMin?.ok === true &&
      typeof updMin.content_hash === 'string' &&
      updMin.content_length === '通过 MCP 写的正文'.length &&
      !('content' in updMin),
    '[9d] MCP update response_mode=minimal 带 content_hash / content_length（可一次往返自检）',
    JSON.stringify(updMin),
  )

  const crMin2 = await callTool('akg_create_knowledge', {
    title: 'MCP 自检新建',
    content: '创建正文',
    response_mode: 'minimal',
  })
  check(
    crMin2?.ok === true && typeof crMin2.content_hash === 'string' && crMin2.content_length === 4,
    '[9e] MCP create response_mode=minimal 同样带指纹',
    JSON.stringify(crMin2),
  )

  // 变异哨兵：注掉 forward 或回读校验时，[9a]/[9c] 必须变红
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
