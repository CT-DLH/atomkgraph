// R27「关系可编辑删除 + 参考文献可检索」—— HTTP + MCP handler 双层验证（真实 server + 真实 HTTP）。
//
// 覆盖两件事：
//   [A] 关系编辑：PATCH /api/relations/:id —— 改类型 / 调权重 / 改端点，以及四类拒绝
//   [B] 关系删除：DELETE /api/relations/:id —— 删除 + 带回快照（可确认、可重建）
//   [C] 文献检索：GET /api/references/search —— 字面匹配 + 命中证据
//   [D] MCP 层复验上面各项（handler 不是路由的简单转发，必须单独断言）
//
// 运行：npx tsx apps/mcp/verify-r27-api.mjs
//
// 变异测试（改完务必确认脚本会变红）：
//   · update() 不做端点存在性校验 → [A6] 必须红
//   · update() 不做自环校验 → [A7] 必须红
//   · update() 不做等价查重 → [A8] 必须红
//   · update() 空 patch 也照写（changed=[]）→ [A4] 必须红
//   · deleteRelation() 不返回快照 → [B2] 必须红
//   · deleteRelation() 对不存在的 id 返回 ok → [B3] 必须红
//   · matchReferences 大小写敏感 → [C3b] 必须红
//   · matchReferences 保留标点不归一 → [C3c] 必须红
//   · matchReferences mode 默认改成 any → [C11] 必须红
//   · searchReferences 回落去搜正文 → [C13] 必须红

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
const j = (v) => JSON.stringify(v)

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-r27-'))
const { createApp } = await import('../server/src/app.js')

const dbPath = join(tmpDir, 'test.db')

const backend = createApp({ dbPath })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })

process.env.AKG_API_BASE = base
const { LEGACY_TOOLS } = await import('./src/server.js')
const { ApiError } = await import('./src/client.js')
/**
 * 调一个 MCP 工具，并把两种结局归一成 `{ok, data}` / `{ok:false, error}`。
 * handler 成功时返回**原始结果对象**（MCP 信封由 setRequestHandler 包），
 * 抛错时（如后端 400/404/409）由协议层转成 error——不归一就会踩空。
 */
const callTool = async (name, args) => {
  const t = LEGACY_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`未找到工具: ${name}`)
  try {
    return { ok: true, data: await t.handler(args ?? {}) }
  } catch (err) {
    const msg =
      err instanceof ApiError
        ? `后端返回 ${err.status}: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err)
    return { ok: false, error: msg }
  }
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

const newK = async (title, extra = {}) =>
  (await req('POST', '/api/knowledge', { title, content: '正文', ...extra })).body

const relsOf = async (id) => (await req('GET', `/api/knowledge/${id}/relations`)).body ?? []

try {
  // === [A] 关系编辑 ========================================================
  const a1 = await newK('__r27_a1__')
  const a2 = await newK('__r27_a2__')
  const a3 = await newK('__r27_a3__')

  const created = await req('POST', '/api/relations', {
    source_id: a1.knowledge_id,
    target_id: a2.knowledge_id,
    relation_type: 'prerequisite',
  })
  check(created.status === 200 && created.body?.relation_type === 'prerequisite', '[A1] 建一条前置关系')

  // 改类型：prerequisite → confusable
  const up1 = await req('PATCH', `/api/relations/${created.body.relation_id}`, {
    relation_type: 'confusable',
  })
  check(up1.status === 200 && up1.body?.relation?.relation_type === 'confusable', '[A2] 改类型成功')
  check(
    j(up1.body?.changed) === j(['relation_type']),
    '[A3] changed 只列真正变了的字段（不是把所有入参都算上）',
    j(up1.body?.changed),
  )

  // 传与现状相同的值 → 应当拒绝，不白记一次改动
  const up2 = await req('PATCH', `/api/relations/${created.body.relation_id}`, {
    relation_type: 'confusable',
  })
  check(up2.status === 400, '[A4] 值与现状相同 → 400（不产生无意义的改动）', up2.body?.error)
  check(
    typeof up2.body?.error === 'string' && up2.body.error.includes('没有任何可更新字段'),
    '[A5] 报错说明清楚「没有任何可更新字段」',
    up2.body?.error,
  )

  // 空 patch
  const up3 = await req('PATCH', `/api/relations/${created.body.relation_id}`, {})
  check(up3.status === 400, '[A6] 空 patch → 400', up3.body?.error)

  // 关系不存在 → 404（ID 打错是录入场景最常见的失误）
  const up4 = await req('PATCH', '/api/relations/rel_nope_000', { relation_type: 'related' })
  check(up4.status === 404, '[A7] 关系不存在 → 404（不是 400，区分「ID 错」与「值不合法」）')

  // 端点不存在 → 400 且带字段名与值
  const up5 = await req('PATCH', `/api/relations/${created.body.relation_id}`, {
    target_id: 'kn_typo_zzz',
  })
  check(up5.status === 400, '[A8] 新端点不存在 → 400')
  check(
    up5.body?.error?.includes('kn_typo_zzz') && up5.body?.error?.startsWith('target_id'),
    '[A9] 报错带字段名 + 具体 ID 值（批量场景下否则等于没说）',
    up5.body?.error,
  )

  // 改成自环 → 400
  const up6 = await req('PATCH', `/api/relations/${created.body.relation_id}`, {
    source_id: a2.knowledge_id,
  })
  check(up6.status === 400, '[A10] 改完变成自环 → 400', up6.body?.error)
  check(
    typeof up6.body?.error === 'string' && up6.body.error.includes('自环'),
    '[A11] 报错说明是「自环」问题',
    up6.body?.error,
  )

  // 改端点（合法）：a1→a2 变成 a1→a3
  const up7 = await req('PATCH', `/api/relations/${created.body.relation_id}`, {
    target_id: a3.knowledge_id,
  })
  check(
    up7.status === 200 && up7.body?.relation?.target_id === a3.knowledge_id,
    '[A12] 改端点成功（原来指向 a2，现在指向 a3）',
  )
  check(
    j(up7.body?.changed) === j(['target_id']),
    '[A13] changed 只含 target_id（source_id 没变就不该出现）',
    j(up7.body?.changed),
  )

  // 与既有关系等价 → 409，并指出冲突的 relation_id
  const other = await req('POST', '/api/relations', {
    source_id: a1.knowledge_id,
    target_id: a2.knowledge_id,
    relation_type: 'confusable',
  })
  const conflict = await req('PATCH', `/api/relations/${other.body.relation_id}`, {
    target_id: a3.knowledge_id,
  })
  check(conflict.status === 409, '[A14] 改完与另一条等价 → 409（不是让 SQL 抛 UNIQUE）')
  check(
    typeof conflict.body?.error === 'string' &&
      conflict.body.error.includes(created.body.relation_id),
    '[A15] 报错点出冲突的 relation_id（调用方据此先删哪条）',
    conflict.body?.error,
  )

  // 调权重：不动端点与类型
  const up8 = await req('PATCH', `/api/relations/${created.body.relation_id}`, { weight: 0.4 })
  check(
    up8.status === 200 && up8.body?.relation?.weight === 0.4,
    '[A16] 调权重成功',
    j(up8.body?.relation?.weight),
  )
  check(
    up8.body?.relation?.source_id === a1.knowledge_id &&
      up8.body?.relation?.target_id === a3.knowledge_id,
    '[A17] 调权重不牵动端点/类型',
  )

  // === [B] 关系删除 ========================================================
  const before = (await relsOf(a1.knowledge_id)).length
  check(before >= 2, '[B0] 前置断言：a1 上至少 2 条关系（否则删 1 条验证不出变化）', `实际 ${before}`)

  const del = await req('DELETE', `/api/relations/${created.body.relation_id}`)
  check(del.status === 200 && del.body?.ok === true, '[B1] 删除关系成功')

  const snap = del.body?.deleted
  check(
    snap &&
      snap.relation_id === created.body.relation_id &&
      snap.source_id === a1.knowledge_id &&
      snap.target_id === a3.knowledge_id &&
      snap.relation_type === 'confusable',
    '[B2] deleted 带回**完整快照**（可确认删的是哪条，也含重建所需全部参数）',
    j(snap),
  )

  const after = (await relsOf(a1.knowledge_id)).length
  check(after === before - 1, '[B3] 节点上关系数 -1', `${before} → ${after}`)

  const del2 = await req('DELETE', `/api/relations/${created.body.relation_id}`)
  check(del2.status === 404, '[B4] 重复删除 → 404（不是静默成功）', del2.body?.error)

  // 删掉的关系确实查不到了（findById 层面）
  const stillThere = (await relsOf(a3.knowledge_id)).some(
    (r) => r.relation_id === created.body.relation_id,
  )
  check(stillThere === false, '[B5] 被删关系不再出现在对端节点的关系列表里')

  // === [C] 参考文献检索 ====================================================
  const c1 = await newK('__r27_ref_c1__', {
    references: ['Goodfellow. Deep Learning. MIT Press, 2016.', '周志华. 机器学习. 清华大学出版社.'],
  })
  await newK('__r27_ref_c2__', {
    references: ['Goodfellow. Deep Learning. 中文版', '另有一条无关文献'],
  })
  // 正文里提到书名，但文献列表里没有 → 不该被搜到（否则「是否录入」的判断被污染）
  await newK('__r27_ref_c3__', { content: '本文参考了 Deep Learning 一书的思想' })

  const s1 = await req('GET', '/api/references/search?q=' + encodeURIComponent('Deep Learning'))
  check(s1.status === 200, '[C1] 检索端点可用')
  check(s1.body?.total_knowledge === 2, '[C2] 命中 2 个知识点（c1 / c2）', j(s1.body?.total_knowledge))
  check(
    s1.body?.results?.every((r) => r.knowledge_id !== undefined && r.title),
    '[C3] 每条结果带 knowledge_id + title',
  )
  // 先取出 c1 的命中结果再逐条断言：避免在同一处既做「存在性」又做「取值」判断，
  // 那样一旦取不到，断言会静默变成 undefined === 期望值 的假红/假绿。
  const c1res = (s1.body?.results ?? []).find((r) => r.knowledge_id === c1.knowledge_id)
  check(c1res != null, '[C4] c1 出现在命中结果里')
  check(c1res?.match_count === 1, '[C5] c1 命中 1 条', j(c1res?.match_count))
  check(
    c1res?.matches?.[0]?.index === 0,
    '[C6] 命中的是第 1 条文献（index=0）',
    j(c1res?.matches?.[0]?.index),
  )
  check(
    c1res?.matches?.[0]?.ref === 'Goodfellow. Deep Learning. MIT Press, 2016.',
    '[C7] 命中证据带回**文献原文**（便于肉眼确认）',
    j(c1res?.matches?.[0]?.ref),
  )
  const snip = c1res?.matches?.[0]?.snippet
  check(
    typeof snip === 'string' && snip.includes('Deep Learning'),
    '[C8] snippet 是原文里含命中词的一段（保留原始标点）',
    j(snip),
  )
  check(
    typeof snip === 'string' &&
      'Goodfellow. Deep Learning. MIT Press, 2016.'.includes(snip.replace(/^…|…$/g, '')),
    '[C9] snippet 确实是原文的**子串**（不是重新拼出来的文本）',
  )

  // 归一化：大小写 / 多余空格 / 全角标点
  const lower = await req('GET', '/api/references/search?q=' + encodeURIComponent('deep learning'))
  check(lower.body?.total_knowledge === 2, '[C3b] 大小写不敏感', j(lower.body?.total_knowledge))
  const padded = await req('GET', '/api/references/search?q=' + encodeURIComponent('  Deep   Learning  '))
  check(padded.body?.total_knowledge === 2, '[C3c] 多余空白不影响命中', j(padded.body?.total_knowledge))
  const fullwidth = await req(
    'GET',
    '/api/references/search?q=' + encodeURIComponent('机器学习。清华大学出版社'),
  )
  check(
    fullwidth.body?.total_knowledge === 1,
    '[C3d] 全角标点不影响命中（`.` 与 `。` 等价处理）',
    j(fullwidth.body?.total_knowledge),
  )

  // 多词 AND vs ANY
  const andQ = await req(
    'GET',
    '/api/references/search?q=' + encodeURIComponent('周志华 清华大学出版社'),
  )
  check(andQ.body?.total_knowledge === 1, '[C10] mode=all：多词须在同一条文献里全部命中')
  const andMiss = await req(
    'GET',
    '/api/references/search?q=' + encodeURIComponent('周志华 Deep Learning'),
  )
  check(
    andMiss.body?.total_knowledge === 0,
    '[C11] mode=all：两词分属不同文献 → 不命中（避免误判为已录入）',
    j(andMiss.body?.total_knowledge),
  )
  const anyQ = await req(
    'GET',
    '/api/references/search?q=' + encodeURIComponent('周志华 Deep Learning') + '&mode=any',
  )
  check(anyQ.body?.total_knowledge === 2, '[C12] mode=any：放宽为命中任一', j(anyQ.body?.total_knowledge))

  // 不回落正文：c3 正文里有 "Deep Learning" 但文献为空
  const bodyHit = (s1.body?.results ?? []).some((r) =>
    String(r.title ?? '').includes('__r27_ref_c3__'),
  )
  check(bodyHit === false, '[C13] **只搜文献字段**，不回落正文（否则「是否录入」的判断被污染）')

  // 空查询 → 400；limit 生效
  const noQ = await req('GET', '/api/references/search?q=' + encodeURIComponent('   '))
  check(noQ.status === 400, '[C14] q 为空 → 400')
  const lim = await req(
    'GET',
    '/api/references/search?q=' + encodeURIComponent('Deep Learning') + '&limit=1',
  )
  check(
    (lim.body?.results ?? []).length === 1 && lim.body?.total_knowledge === 1,
    '[C15] limit 限制返回条数',
    j(lim.body?.total_knowledge),
  )
  const badLim = await req(
    'GET',
    '/api/references/search?q=' + encodeURIComponent('Deep Learning') + '&limit=0',
  )
  check(badLim.status === 400, '[C16] limit=0 → 400（非法值显式拒绝）')

  // 多条命中聚合 + 面包屑：给 c1 加父节点后再检索
  const parent = await newK('__r27_ref_parent__')
  await req('PATCH', `/api/knowledge/${c1.knowledge_id}`, { parent_id: parent.knowledge_id })
  const s2 = await req('GET', '/api/references/search?q=' + encodeURIComponent('清华大学出版社'))
  const c1Hit = (s2.body?.results ?? []).find((r) => r.knowledge_id === c1.knowledge_id)
  check(
    c1Hit?.breadcrumb?.some((b) => b.knowledge_id === parent.knowledge_id),
    '[C17] 命中带 breadcrumb 祖先链（一眼看出录在哪一节的下面）',
    j(c1Hit?.breadcrumb),
  )

  // === [D] MCP 层复验 ======================================================
  const m1 = await callTool('akg_update_relation', {
    relation_id: other.body.relation_id,
    weight: 0.7,
  })
  check(m1.ok === true && m1.data?.relation?.weight === 0.7, '[D1] MCP akg_update_relation 改权重')
  check(
    j(m1.ok ? m1.data?.changed : null) === j(['weight']),
    '[D2] MCP 层同样带回 changed',
    j(m1.ok ? m1.data?.changed : null),
  )

  const m2 = await callTool('akg_update_relation', { relation_id: 'rel_nope_001', weight: 0.5 })
  check(m2.ok === false && /404/.test(m2.error ?? ''), '[D3] MCP 层关系不存在 → 404', m2.error)

  const m3 = await callTool('akg_delete_relation', { relation_id: other.body.relation_id })
  check(m3.ok === true && m3.data?.deleted?.relation_id === other.body.relation_id, '[D4] MCP akg_delete_relation 删除成功')

  const m4 = await callTool('akg_delete_relation', { relation_id: other.body.relation_id })
  check(m4.ok === false && /404/.test(m4.error ?? ''), '[D5] MCP 层重复删除 → 404', m4.error)

  const m5 = await callTool('akg_search_references', { q: 'Deep Learning' })
  check(m5.ok === true && m5.data?.total_knowledge === 2, '[D6] MCP akg_search_references 命中 2 个', j(m5.ok ? m5.data?.total_knowledge : null))
  check(
    (m5.ok ? (m5.data?.results ?? []) : []).every((r) => r.matches?.length > 0),
    '[D7] 每条结果都带**命中证据**（不是空壳列表）',
  )

  const m6 = await callTool('akg_search_references', { q: '完全不存在的文献标题xyz' })
  check(m6.ok === true && m6.data?.total_knowledge === 0, '[D8] 无命中 → 空结果（不报错）')

  // 幂等性：删掉的关系重建后能拿回等价的边
  const rebuild = await req('POST', '/api/relations', {
    source_id: a1.knowledge_id,
    target_id: a3.knowledge_id,
    relation_type: 'confusable',
  })
  check(
    rebuild.status === 200 && rebuild.body?.duplicated === false,
    '[D9] 删掉的关系可以重建（硬删除不留残影）',
  )
} finally {
  await backend.app.close()
  // createApp 走 openDatabase 而非 getDatabase，模块级 instance 为 null，
  // close() 里的 closeDatabase() 是空操作——DB 句柄必须显式关，
  // 否则 Windows 上文件被锁，临时目录删不掉（EBUSY）。
  try {
    backend.db.close()
  } catch {
    /* 已关过则忽略 */
  }
  // 清理失败不能掩盖测试结果——打印即可，不算失败。
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch (e) {
    console.log(`(临时目录清理失败，忽略: ${e.code})`)
  }
}

console.log(`\n总计 ${pass + failed} 项：✅ ${pass} / ❌ ${failed}`)
if (failed > 0) process.exit(1)
