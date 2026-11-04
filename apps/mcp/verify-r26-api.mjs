// R26「MCP 工具反馈与易用性打磨」—— HTTP + MCP handler 双层验证（真实 server + 真实 HTTP）。
//
// 对应优化待做 §一/§二/§三 与尾部清单的**传输层**行为：
//   [1] 关系创建：错误回显具体 ID（高一#3）+ duplicated 标志（低三#11）
//   [2] 关系批量：同上，且逐项独立
//   [3] 删除 dry_run 预检（高一#2）：算出影响面但一个字节都不删
//   [4] akg_list_questions：subtree 递归（二中#4）+ source/since/until/mode/limit（低三#10）
//   [5] akg_batch：partial 计数摘要（二中#6）+ response_mode minimal（二中#7 / 尾部#6）
//   [6] akg_move_knowledge：parent_id 可省略（低三#9）
//   [7] 同父同名 duplicate_warning 软提示（尾部#4）
//   [8] detail 子节点带 {id, title}（尾部#2）
//   [9] MCP 层复验上面各项（handler 不是路由的简单转发，虚拟字段在这里处理）
//   [10] content_file：读本地 md 当正文（尾部#5）+ 四道护栏
//
// 未覆盖：search 面包屑（需 embedding API key，端点会 503）——见脚本末尾说明。
//
// 运行：npx tsx apps/mcp/verify-r26-api.mjs
//
// 变异测试（改完务必确认脚本会变红）：
//   · relation-repo 错误信息改回不带 ID 的「知识点不存在」→ [1a]/[1b]/[2a] 必须红
//   · createWithStatus 不返回 duplicated → [1c]/[1d]/[2b] 必须红
//   · service remove 忽略 dryRun（照删）→ [3c]/[3d] 必须红
//   · 路由不展开 subtree（直接用 knowledge_id）→ [4b] 必须红
//   · list 的 mode=summary 不裁剪 → [4g]/[4h] 必须红
//   · batch 不输出 partial → [5a] 必须红
//   · batch minimal 不裁剪 title/data → [5c]/[5d] 必须红
//   · 路由把「省略 parent_id」当成 null → [6a] 必须红
//   · 去掉 duplicate_warning 分支 → [7a] 必须红
//   · detail 不返回 children → [8a] 必须红
//   · resolveContentFile 直接 return（不读文件）→ [10a] 必须红

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-r26-'))
const { createApp } = await import('../server/src/app.js')

const dbPath = join(tmpDir, 'test.db')

const backend = createApp({ dbPath })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })

process.env.AKG_API_BASE = base
const { LEGACY_TOOLS } = await import('./src/server.js')
const { ApiError } = await import('./src/client.js')
/**
 * 调一个 MCP 工具，并把两种结局归一成 `{ok, data}` / `{ok:false, error}`：
 * handler 成功时返回的是**原始结果对象**（MCP 信封由 setRequestHandler 包），
 * 抛错时（如后端 400）镜像协议层转成 error。不归一的话，用例里两种形状混用很容易踩空。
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

try {
  // === [1] 关系创建：错误带 ID + duplicated ================================
  const r1a = await newK('__r26_rel_a__')
  const r1b = await newK('__r26_rel_b__')
  const bad = await req('POST', '/api/relations', {
    source_id: 'kn_typo_zzz',
    target_id: r1b.knowledge_id,
  })
  check(bad.status === 400, '[1a] 坏 source_id → 400')
  check(
    typeof bad.body?.error === 'string' && bad.body.error.includes('kn_typo_zzz'),
    '[1b] 错误信息里带出**具体 ID 值**（不是笼统「知识点不存在」）',
    bad.body?.error,
  )
  check(
    typeof bad.body?.error === 'string' && bad.body.error.startsWith('source_id'),
    '[1c] 错误信息指明是哪个字段',
    bad.body?.error,
  )
  const badTarget = await req('POST', '/api/relations', {
    source_id: r1a.knowledge_id,
    target_id: 'kn_typo_www',
  })
  check(
    badTarget.body?.error?.includes('kn_typo_www') && badTarget.body.error.startsWith('target_id'),
    '[1d] target_id 不存在同样带值带字段',
    badTarget.body?.error,
  )
  const ok1 = await req('POST', '/api/relations', {
    source_id: r1a.knowledge_id,
    target_id: r1b.knowledge_id,
    relation_type: 'prerequisite',
  })
  check(ok1.status === 200 && ok1.body?.duplicated === false, '[1e] 首次创建 duplicated=false')
  const ok2 = await req('POST', '/api/relations', {
    source_id: r1a.knowledge_id,
    target_id: r1b.knowledge_id,
    relation_type: 'prerequisite',
  })
  check(
    ok2.status === 200 && ok2.body?.duplicated === true && ok2.body.relation_id === ok1.body.relation_id,
    '[1f] 重发 duplicated=true 且复用同一条关系（幂等可感知）',
    j(ok2.body),
  )

  // === [2] 关系批量 ========================================================
  const batchRel = await req('POST', '/api/relations/batch', {
    relations: [
      { source_id: r1a.knowledge_id, target_id: r1b.knowledge_id, relation_type: 'related' },
      { source_id: r1a.knowledge_id, target_id: 'kn_nope_1' },
      { source_id: '', target_id: r1b.knowledge_id },
    ],
  })
  check(
    batchRel.body?.results?.[1]?.error?.includes('kn_nope_1'),
    '[2a] 批量失败项带出具体 ID',
    batchRel.body?.results?.[1]?.error,
  )
  check(
    batchRel.body?.results?.[0]?.duplicated === false,
    '[2b] 批量成功项带 duplicated',
  )
  check(
    batchRel.body?.results?.[2]?.error?.startsWith('source_id'),
    '[2c] 空字段也点名（不是笼统「不能为空」）',
    batchRel.body?.results?.[2]?.error,
  )

  // === [3] dry_run 预检 ====================================================
  const p3 = await newK('__r26_dry_parent__')
  const c3 = await newK('__r26_dry_child__', { parent_id: p3.knowledge_id })
  await req('POST', '/api/relations', { source_id: p3.knowledge_id, target_id: c3.knowledge_id })
  const pre = await req('DELETE', `/api/knowledge/${p3.knowledge_id}?dry_run=true`)
  check(pre.status === 200 && pre.body?.dry_run === true, '[3a] dry_run 返回 dry_run 标志')
  check(
    j(pre.body?.reparented_children) === j([c3.knowledge_id]),
    '[3b] 预检算出会被上提的子节点',
    j(pre.body?.reparented_children),
  )
  check((pre.body?.affected_relations ?? []).length === 1, '[3c] 预检算出会失效的关系')
  const stillThere = await req('GET', `/api/knowledge/${p3.knowledge_id}`)
  check(stillThere.status === 200, '[3d] 预检后节点还在（什么都没删）')
  check(
    (await req('GET', `/api/knowledge/${p3.knowledge_id}/questions`)).status === 200 &&
      (await req('GET', `/api/knowledge/${c3.knowledge_id}`)).body.knowledge.parent_id === p3.knowledge_id,
    '[3e] 预检后子节点仍挂在原父节点下（没被上提）',
  )
  const bothParams = await req(
    'DELETE',
    `/api/knowledge/${p3.knowledge_id}?dry_run=true&migrate_relations_to=${c3.knowledge_id}`,
  )
  check(bothParams.status === 400, '[3f] dry_run + migrate_relations_to 互斥 → 400', j(bothParams.body))
  const realDel = await req('DELETE', `/api/knowledge/${p3.knowledge_id}`)
  check(
    realDel.status === 200 &&
      j(realDel.body?.reparented_children) === j(pre.body?.reparented_children),
    '[3g] 真删的影响面与预检一致（预检可信）',
  )
  check((await req('GET', `/api/knowledge/${p3.knowledge_id}`)).status === 404, '[3h] 真删之后 404')

  // === [4] list_questions：subtree + 过滤 + 摘要 ===========================
  const p4 = await newK('__r26_q_parent__')
  const c4 = await newK('__r26_q_child__', { parent_id: p4.knowledge_id })
  const g4 = await newK('__r26_q_grand__', { parent_id: c4.knowledge_id })
  const mkQ = async (content, relateIds, extra = {}) =>
    (
      await req('POST', '/api/questions', {
        content,
        type: 'short',
        answer: '答',
        analysis: '解析'.padEnd(200, '乙'),
        relate_knowledge_ids: relateIds,
        ...extra,
      })
    ).body
  // Question 实体刻意不含 create_time（列表响应里拿不到），所以 since/until 的
  // 边界值用「建题前一刻」的时间戳：睡 20ms 再建，保证 create_time 严格晚于 t0。
  const t0 = new Date().toISOString()
  await new Promise((r) => setTimeout(r, 20))
  const qLeaf = await mkQ('挂在叶子上的题', [g4.knowledge_id])
  const qChild = await mkQ('挂在中间层的题', [c4.knowledge_id], { source: 'ai', source_detail: 'AI 生成' })
  const direct = await req('GET', `/api/questions?knowledge_id=${p4.knowledge_id}`)
  check(direct.body.length === 0, '[4a] 按父节点查（直接关联）为空——复现原始痛点', j(direct.body))
  const sub = await req('GET', `/api/questions?knowledge_id=${p4.knowledge_id}&subtree=true`)
  check(
    sub.body.length === 2 && sub.body.map((q) => q.question_id).includes(qLeaf.question_id),
    '[4b] subtree=true 把子孙节点的题都带出来（含孙子）',
    `${sub.body.length} 条`,
  )
  const bySource = await req('GET', '/api/questions?source=ai')
  check(
    bySource.body.map((q) => q.question_id).includes(qChild.question_id) &&
      !bySource.body.map((q) => q.question_id).includes(qLeaf.question_id),
    '[4c] source=ai 只留 AI 题',
  )
  const summary = await req('GET', `/api/questions?knowledge_id=${p4.knowledge_id}&subtree=true&mode=summary`)
  check(
    // 先断数量再断内容：空集合上 every() 恒真（本项目第 N 次踩空转断言）
    summary.body.length === 2 && summary.body.every((q) => q.content.length <= 81 && q.analysis === '' && j(q.analyses) === j([])),
    '[4d] mode=summary 全部截断且无解析',
    j(summary.body.map((q) => q.content.length)),
  )
  check(
    summary.body.map((q) => q.question_id).includes(qLeaf.question_id),
    '[4e] summary 仍保留 question_id（定位用）',
  )
  const limited = await req('GET', `/api/questions?knowledge_id=${p4.knowledge_id}&subtree=true&limit=1`)
  check(limited.body.length === 1, '[4f] limit=1 只回一条')
  const fullMode = await req('GET', `/api/questions?knowledge_id=${p4.knowledge_id}&subtree=true`)
  check(
    fullMode.body.some((q) => q.analysis.length > 0 && q.content === '挂在叶子上的题'),
    '[4g] 默认 full 模式不裁剪（题干与解析都完整）',
  )
  // since/until：t0 是建题前一刻（两道题的 create_time 都严格晚于它）
  const since = await req('GET', `/api/questions?knowledge_id=${p4.knowledge_id}&subtree=true&since=${encodeURIComponent(t0)}`)
  check(since.body.length === 2, '[4h] since=建题前一刻 → 两条都在（闭区间）', `${since.body.length}/2`)
  const until = await req('GET', `/api/questions?knowledge_id=${p4.knowledge_id}&subtree=true&until=${encodeURIComponent(t0)}`)
  check(until.body.length === 0, '[4i] until=建题前一刻 → 一条都没有（都晚于它）', `${until.body.length}`)
  const farFuture = await req('GET', `/api/questions?knowledge_id=${p4.knowledge_id}&subtree=true&since=2099-01-01T00:00:00.000Z`)
  check(farFuture.body.length === 0, '[4j] since 在未来 → 空', `${farFuture.body.length}`)

  // === [5] akg_batch：partial + minimal ====================================
  const b5 = await req('POST', '/api/knowledge/batch', {
    ops: [
      { op: 'create', ref: 'ok1', title: '__r26_batch_ok1__', content: 'x' },
      { op: 'update', knowledge_id: 'kn_不存在', patch: { title: 'y' } },
      { op: 'create', ref: 'ok2', title: '__r26_batch_ok2__', content: 'x' },
    ],
  })
  check(b5.body?.ok === false && b5.body?.partial === true, '[5a] 部分成功：ok:false + partial:true', j({ ok: b5.body?.ok, partial: b5.body?.partial }))
  check(
    b5.body?.succeeded === 2 && b5.body?.failed === 1,
    '[5b] 计数摘要正确（succeeded/failed）',
    j({ s: b5.body?.succeeded, f: b5.body?.failed }),
  )
  check(
    b5.body?.results?.[1]?.error?.includes('kn_不存在'),
    '[5b2] minimal 也保留失败项的错误信息（批量场景唯一定位手段）',
  )
  const b5m = await req('POST', '/api/knowledge/batch', {
    response_mode: 'minimal',
    ops: [
      { op: 'create', ref: 'm1', title: '__r26_batch_m1__', content: 'x' },
      { op: 'create', ref: 'm2', title: '__r26_batch_m2__', content: 'x', response_mode: 'minimal' },
    ],
  })
  check(
    b5m.body?.results?.every((r) => !('title' in r) && !('data' in r)) &&
      b5m.body.results.every((r) => r.ok === true && typeof r.knowledge_id === 'string'),
    '[5c] 顶层 minimal：成功项只剩 {index, op, ok, id}（无 title/data）',
    j(b5m.body?.results?.[0]),
  )
  // per-op minimal：只裁剪标了的那条
  const b5p = await req('POST', '/api/knowledge/batch', {
    ops: [
      { op: 'create', ref: 'p1', title: '__r26_batch_p1__', content: 'x' },
      { op: 'create', ref: 'p2', title: '__r26_batch_p2__', content: 'x', response_mode: 'minimal' },
    ],
  })
  check(
    'title' in b5p.body.results[0] && !('title' in b5p.body.results[1]),
    '[5d] per-op minimal 只裁剪标了的那条（不影响其他项）',
    j([Object.keys(b5p.body.results[0]), Object.keys(b5p.body.results[1])]),
  )

  // === [6] move：parent_id 可省略 ==========================================
  const p6 = await newK('__r26_mv_parent__')
  const n6 = await newK('__r26_mv_node__', { parent_id: p6.knowledge_id })
  const mv = await req('POST', `/api/knowledge/${n6.knowledge_id}/move`, { sort_order: 30 })
  check(
    mv.status === 200 && mv.body?.knowledge?.parent_id === p6.knowledge_id,
    '[6a] 省略 parent_id + sort_order：父节点不动（不是移顶层）',
    mv.body?.knowledge?.parent_id ?? 'null',
  )
  check(mv.body?.knowledge?.sort_order === 30, '[6b] sort_order 生效')
  const empty = await req('POST', `/api/knowledge/${n6.knowledge_id}/move`, {})
  check(empty.status === 400, '[6c] 什么都不带 → 400（无可执行操作）', empty.body?.error)
  const toTop = await req('POST', `/api/knowledge/${n6.knowledge_id}/move`, { parent_id: null })
  check(
    toTop.status === 200 && toTop.body?.knowledge?.parent_id === null,
    '[6d] 显式 null 仍可移到顶层（没把「可省略」做成「只能省略」）',
  )

  // === [7] 同父同名软提示 ==================================================
  const p7 = await newK('__r26_dup_parent__')
  const first7 = await newK('__r26_dup__', { parent_id: p7.knowledge_id })
  const second7 = await newK('__r26_dup__', { parent_id: p7.knowledge_id })
  check(
    Array.isArray(second7.duplicate_warning?.existing) &&
      second7.duplicate_warning.existing.some((e) => e.knowledge_id === first7.knowledge_id),
    '[7a] 同父同名再建 → duplicate_warning 带出既有节点 id',
    j(second7.duplicate_warning),
  )
  check(
    typeof second7.duplicate_warning?.message === 'string' && second7.knowledge_id !== first7.knowledge_id,
    '[7b] 软提示不拦——节点照样建成（提示只是附加信息）',
  )
  const third7 = await newK('__r26_unique_name__', { parent_id: p7.knowledge_id })
  check(third7.duplicate_warning === undefined, '[7c] 不同名不提示（不制造噪音）')

  // === [8] detail 子节点 ===================================================
  const det8 = await req('GET', `/api/knowledge/${p7.knowledge_id}`)
  check(
    Array.isArray(det8.body?.children) &&
      det8.body.children.some((c) => c.knowledge_id === first7.knowledge_id && c.title === '__r26_dup__'),
    '[8a] detail 的子节点带 {id, title}',
    j(det8.body?.children),
  )

  // === [9] MCP handler 层复验 ==============================================
  const m9a = await newK('__r26_mcp_a__')
  const m9b = await newK('__r26_mcp_b__')
  const mTool1 = await callTool('akg_create_relation', {
    source_id: m9a.knowledge_id,
    target_id: 'kn_mcp_typo',
  })
  check(
    mTool1.ok === false && mTool1.error.includes('kn_mcp_typo'),
    '[9a] MCP akg_create_relation 的坏 ID 报错也带值',
    (mTool1.error ?? '').slice(0, 120),
  )
  const mTool2 = await callTool('akg_create_relation', {
    source_id: m9a.knowledge_id,
    target_id: m9b.knowledge_id,
    relation_type: 'prerequisite',
  })
  check(mTool2.ok === true && mTool2.data.duplicated === false, '[9b] MCP 首次创建 duplicated=false', j(mTool2.data))
  const mTool3 = await callTool('akg_create_relation', {
    source_id: m9a.knowledge_id,
    target_id: m9b.knowledge_id,
    relation_type: 'prerequisite',
  })
  check(
    mTool3.ok === true && mTool3.data.duplicated === true,
    '[9c] MCP 重发 duplicated=true',
  )
  const mTool4 = await callTool('akg_list_questions', {
    knowledge_id: p4.knowledge_id,
    subtree: true,
    mode: 'summary',
  })
  const mTool4Arr = mTool4.data
  check(
    Array.isArray(mTool4Arr) && mTool4Arr.length === 2 && mTool4Arr.every((q) => q.analysis === ''),
    '[9d] MCP akg_list_questions 的 subtree + summary 生效',
    `${mTool4Arr?.length} 条`,
  )
  const mTool5 = await callTool('akg_delete_knowledge', { knowledge_id: m9a.knowledge_id, dry_run: true })
  check(
    mTool5.ok === true &&
      mTool5.data.dry_run === true &&
      mTool5.data.affected_relations.length === 1,
    '[9e] MCP dry_run 算出影响面（1 条关系）',
    j({ dry: mTool5.data?.dry_run, rel: mTool5.data?.affected_relations?.length }),
  )
  const stillAlive = await callTool('akg_knowledge_detail', { knowledge_id: m9a.knowledge_id })
  check(stillAlive.ok === true, '[9f] MCP dry_run 之后节点还在')
  const mTool6 = await callTool('akg_move_knowledge', {
    knowledge_id: n6.knowledge_id,
    sort_order: 40,
  })
  check(
    mTool6.ok === true && mTool6.data.knowledge.parent_id === null,
    '[9g] MCP move 省略 parent_id 成功（当前在顶层，保持顶层）',
    String(mTool6.data?.knowledge?.parent_id),
  )
  const mTool7 = await callTool('akg_batch', {
    response_mode: 'minimal',
    ops: [
      { op: 'create', ref: 'x1', title: '__r26_mcp_batch__', content: 'x' },
      { op: 'update', knowledge_id: 'kn_mcp_nope', patch: { title: 'y' } },
    ],
  })
  check(
    mTool7.ok === true &&
      mTool7.data.partial === true &&
      !('title' in mTool7.data.results[0]) &&
      mTool7.data.results[1].error.includes('kn_mcp_nope'),
    '[9h] MCP akg_batch 的 partial + minimal + 失败项保错误',
    j(mTool7.data?.results?.map((r) => Object.keys(r))),
  )

  // === [10] content_file ===================================================
  const mdPath = join(tmpDir, 'content.md')
  writeFileSync(
    mdPath,
    '# 来自文件\n\n行内公式 $E=mc^2$\n\n\\int_0^1 x\\,dx = \\tfrac12\n',
    'utf8',
  )
  const cf1 = await callTool('akg_create_knowledge', {
    title: '__r26_cf__',
    content_file: mdPath,
  })
  check(
    cf1.ok === true && typeof cf1.data.content === 'string' && cf1.data.content.includes('\\int'),
    '[10a] content_file 读本地 md 当正文（反斜杠原样落库）',
    `len=${cf1.data?.content?.length}`,
  )
  check(
    cf1.data.content.includes('$E=mc^2$'),
    '[10b] 文件内容逐字入库（公式标记没被转义搞坏）',
  )
  const cf2 = await callTool('akg_create_knowledge', {
    title: '__r26_cf2__',
    content: 'x',
    content_file: mdPath,
  })
  check(
    cf2.ok === false && cf2.error.includes('二选一'),
    '[10c] content 与 content_file 同时给 → 报错',
    cf2.error,
  )
  const cf3 = await callTool('akg_create_knowledge', { title: '__r26_cf3__', content_file: 'rel/x.md' })
  check(
    cf3.ok === false && cf3.error.includes('绝对路径'),
    '[10d] 相对路径 → 报错（Windows 上 /tmp 式路径同样拒）',
    cf3.error,
  )
  const cf4 = await callTool('akg_create_knowledge', { title: '__r26_cf4__', content_file: dbPath })
  check(
    cf4.ok === false && cf4.error.includes('只支持'),
    '[10e] 坏扩展名 → 报错',
    cf4.error,
  )
  const cf5 = await callTool('akg_create_knowledge', {
    title: '__r26_cf5__',
    content_file: join(tmpDir, 'no-such-file.md'),
  })
  check(
    cf5.ok === false && cf5.error.includes('读取失败'),
    '[10f] 文件不存在 → 显式报错（不静默建空节点）',
    cf5.error,
  )
  const cf6 = await callTool('akg_update_knowledge', {
    knowledge_id: cf1.data.knowledge_id,
    content_file: mdPath,
  })
  check(
    cf6.ok === true && cf6.data.content_hash === cf1.data.content_hash,
    '[10g] update 也支持 content_file（hash 与首次一致，证明内容相同）',
  )
} finally {
  await backend.app.close()
  // createApp 走的是 openDatabase 而不是 getDatabase，模块级 instance 为 null，
  // 所以 close() 里的 closeDatabase() 是空操作——DB 句柄必须在这里显式关，
  // 否则 Windows 上文件被锁，临时目录删不掉（EBUSY）。
  try {
    backend.db.close()
  } catch {
    /* 已经关过就忽略 */
  }
  // 清理失败不能掩盖测试结果——打印即可，不算失败。
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch (e) {
    console.log(`(临时目录清理失败，忽略: ${e.code})`)
  }
}

// 未覆盖说明：GET /api/search 的 breadcrumb 需要 embedding API key（未配置时 503），
// 无法在本脚本内断言；其数据来源 pathToRoot 已有既有用例，拼接逻辑在路由层一行 map。
console.log(`\n总计 ${pass + failed} 项：✅ ${pass} / ❌ ${failed}`)
if (failed > 0) process.exit(1)
