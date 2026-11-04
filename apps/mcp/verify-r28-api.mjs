// R28「写入时返回 Markdown/LaTeX 渲染体检」—— HTTP + MCP handler 双层验证
// （真实 server + 真实 HTTP，临时库，不碰正式数据）。
//
// 为什么两层都要测：handler 不是路由的简单转发——
// minimal 模式的字段裁剪在 MCP 层做，批量结果的裁剪在路由层做，
// 任一处漏了，调用方（AI）就收不到「渲染坏了」的信号。
//
// 覆盖：
//   [A] POST /api/knowledge  —— 好/坏正文的 md_check、行号、field
//   [B] PATCH /api/knowledge/:id —— 只在动了正文时回 md_check；content_append 合并后再查
//   [C] GET /api/knowledge/:id —— 读侧也能复查
//   [D] POST /api/knowledge/batch —— 顶层 md_errors + 逐项 md_check（minimal 也不许裁掉）
//   [E] 题目 create/update —— 多字段体检与 field 归属
//   [F] MCP 层：akg_create_knowledge / akg_update_knowledge 的 minimal 模式必须带回 md_check
//
// 运行：node node_modules/tsx/dist/cli.mjs apps/mcp/verify-r28-api.mjs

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

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-r28-'))
const { createApp } = await import('../server/src/app.js')

const backend = createApp({ dbPath: join(tmpDir, 'test.db') })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })

process.env.AKG_API_BASE = base
const { LEGACY_TOOLS } = await import('./src/server.js')
const { ApiError } = await import('./src/client.js')

/** 调 MCP 工具并把两种结局归一成 {ok,data} / {ok:false,error}（handler 成功时返回原始对象）。 */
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

const BAD_BLOCK = '$$\n\\fraq{1}{2}\n$$' // 块级坏公式
const BAD_INLINE = '求 $\\left( x$ 的值' // 行内坏公式（\left 未配对）
const GOOD = '由 $x^2+y^2=z^2$ 可得\n\n$$\n\\frac{a}{b}\n$$'

try {
  // ─────────────────────────────────────────────────────────────────────────
  // [A] 创建知识点
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[A] POST /api/knowledge')

  const a1 = await req('POST', '/api/knowledge', { title: 'R28-好正文', content: GOOD })
  check(a1.status === 200, '[A1] 创建成功', j(a1.status))
  check(a1.body?.md_check?.ok === true, '[A2] 好正文 md_check.ok=true', j(a1.body?.md_check?.ok))
  check(
    a1.body?.md_check?.stats?.formulas === 2,
    '[A3] stats 数到 2 个公式（1 行内 + 1 块级）',
    j(a1.body?.md_check?.stats),
  )

  const a2 = await req('POST', '/api/knowledge', { title: 'R28-坏块级', content: BAD_BLOCK })
  check(a2.status === 200, '[A4] 坏正文**照样创建成功**（体检只报告，不拦截）', j(a2.status))
  check(a2.body?.md_check?.ok === false, '[A5] 坏正文 md_check.ok=false')
  check(a2.body?.md_check?.errors?.length === 1, '[A6] 恰好 1 条 error', j(a2.body?.md_check?.errors?.length))
  check(
    a2.body?.md_check?.errors?.[0]?.field === 'content',
    '[A7] error.field=content',
    j(a2.body?.md_check?.errors?.[0]?.field),
  )
  check(
    a2.body?.md_check?.errors?.[0]?.kind === 'math-parse',
    '[A8] error.kind=math-parse',
    j(a2.body?.md_check?.errors?.[0]?.kind),
  )
  check(
    (a2.body?.md_check?.errors?.[0]?.message ?? '').includes('Undefined control sequence'),
    '[A9] error.message 带 KaTeX 原始报错（HTTP 层没被截断/改写）',
    j(a2.body?.md_check?.errors?.[0]?.message?.slice(0, 80)),
  )

  const a3 = await req('POST', '/api/knowledge', { title: 'R28-坏行内', content: BAD_INLINE })
  check(
    a3.body?.md_check?.errors?.[0]?.line === 1,
    '[A10] 行内错误的行号正确（第 1 行）',
    j(a3.body?.md_check?.errors?.[0]?.line),
  )

  // 空正文：也要回 md_check（ok），调用方不必判空
  const a4 = await req('POST', '/api/knowledge', { title: 'R28-空正文' })
  check(a4.body?.md_check?.ok === true, '[A11] 空正文也回 md_check（ok=true）', j(a4.body?.md_check?.ok))

  // 结构性错误（不是 katex 报错，而是「原样显示、根本没渲染」）也必须能传到调用方——
  // 否则 AI 只知道「语法没错」，却不知道内容显示成了一堆 `$$`
  const a5 = await req('POST', '/api/knowledge', {
    title: 'R28-未闭合',
    content: '$$\nx^2\n后文没闭合',
  })
  check(a5.body?.md_check?.ok === false, '[A12] 未闭合公式块 → ok=false（结构性错误也要传出去）')
  check(
    (a5.body?.md_check?.errors ?? []).some((e) => e.kind === 'math-unclosed'),
    '[A13] kind=math-unclosed（区分于 math-parse）',
    j((a5.body?.md_check?.errors ?? []).map((e) => e.kind)),
  )

  // ─────────────────────────────────────────────────────────────────────────
  // [B] 更新知识点
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[B] PATCH /api/knowledge/:id')

  const kid = a1.body.knowledge_id
  const b1 = await req('PATCH', `/api/knowledge/${kid}`, { title: 'R28-好正文（改名）' })
  check(b1.status === 200, '[B1] 只改标题成功')
  check(b1.body?.md_check === undefined, '[B2] 只改标题 → **不回** md_check（正文没动）', j(b1.body?.md_check))

  const b2 = await req('PATCH', `/api/knowledge/${kid}`, { content: BAD_BLOCK })
  check(b2.body?.md_check?.ok === false, '[B3] 改成坏正文 → md_check.ok=false')
  check(
    b2.body?.md_check?.errors?.[0]?.line === 1,
    '[B4] 行号是**落库后正文**的行号',
    j(b2.body?.md_check?.errors?.[0]?.line),
  )

  // 追加式编辑：用**干净**的正文打底，坏公式是追加进去的，行号必须在后半段
  const b5node = await req('POST', '/api/knowledge', { title: 'R28-追加打底', content: GOOD })
  const b3 = await req('PATCH', `/api/knowledge/${b5node.body.knowledge_id}`, {
    content_append: '$$\n\\nope\n$$',
  })
  check(b3.status === 200, '[B5] content_append 成功', j(b3.status))
  const appendedErr = (b3.body?.md_check?.errors ?? []).find((e) =>
    (e.source ?? '').includes('nope'),
  )
  check(
    (appendedErr?.line ?? 0) > 3,
    '[B6] content_append 的坏公式行号是合并后全文里的位置（不是片段的第 1 行）',
    j([appendedErr?.line, b3.body?.md_check?.errors?.length]),
  )

  const b4 = await req('PATCH', `/api/knowledge/${kid}`, { tag_ids: [] })
  check(b4.body?.md_check === undefined, '[B7] 只改标签 → 不回 md_check', j(b4.body?.md_check))

  // ─────────────────────────────────────────────────────────────────────────
  // [C] 详情（读侧复查）
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[C] GET /api/knowledge/:id')

  const c1 = await req('GET', `/api/knowledge/${kid}`)
  check(c1.body?.md_check?.ok === false, '[C1] 详情返回 md_check，坏内容可复查', j(c1.body?.md_check?.ok))
  check(
    typeof c1.body?.md_check?.stats?.formulas === 'number',
    '[C2] 详情带 stats（公式数）',
    j(c1.body?.md_check?.stats),
  )
  const c2 = await req('GET', `/api/knowledge/${a4.body.knowledge_id}`)
  check(c2.body?.md_check?.ok === true, '[C3] 好/空内容的详情 ok=true')

  // ─────────────────────────────────────────────────────────────────────────
  // [D] 批量
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[D] POST /api/knowledge/batch')

  const d1 = await req('POST', '/api/knowledge/batch', {
    ops: [
      { op: 'create', title: 'R28-批量好', content: GOOD },
      { op: 'create', title: 'R28-批量坏', content: BAD_BLOCK },
    ],
  })
  check(d1.status === 200, '[D1] 批量成功（渲染问题不算 op 失败）', j(d1.status))
  check(d1.body?.md_errors >= 1, '[D2] 顶层 md_errors 统计到错误条数', j(d1.body?.md_errors))
  const badItem = (d1.body?.results ?? []).find((r) => r.title === 'R28-批量坏')
  const goodItem = (d1.body?.results ?? []).find((r) => r.title === 'R28-批量好')
  check(badItem?.md_check?.ok === false, '[D3] 有问题的 op 带 md_check', j(badItem?.md_check?.ok))
  check(goodItem?.md_check === undefined, '[D4] 正常的 op 不挂 md_check（防止刷屏）', j(goodItem?.md_check))

  // minimal：md_check 属于错误信息，必须留
  const d2 = await req('POST', '/api/knowledge/batch', {
    ops: [{ op: 'create', title: 'R28-批量坏-minimal', content: BAD_BLOCK }],
    response_mode: 'minimal',
  })
  check(d2.body?.results?.[0]?.md_check?.ok === false, '[D5] minimal 模式下 md_check 不被裁掉')
  check(d2.body?.md_errors >= 1, '[D6] minimal 模式下顶层 md_errors 仍在', j(d2.body?.md_errors))

  // 批量 update 也要有
  const d3 = await req('POST', '/api/knowledge/batch', {
    ops: [{ op: 'update', knowledge_id: kid, content: BAD_INLINE }],
  })
  check(
    d3.body?.results?.[0]?.md_check?.ok === false,
    '[D7] 批量 update 也带 md_check',
    j(d3.body?.results?.[0]?.md_check?.ok),
  )
  const d4 = await req('POST', '/api/knowledge/batch', {
    ops: [{ op: 'update', knowledge_id: kid, tag_ids: [] }],
  })
  check(
    d4.body?.results?.[0]?.md_check === undefined,
    '[D8] 批量 update 只改标签 → 不挂 md_check',
    j(d4.body?.results?.[0]?.md_check),
  )

  // ─────────────────────────────────────────────────────────────────────────
  // [E] 题目
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[E] 题目 create/update')

  const e1 = await req('POST', '/api/questions', {
    content: BAD_INLINE,
    type: 'single',
    options: ['1', '$2$'],
    answer: 'A',
  })
  check(e1.status === 200, '[E1] 建题成功（不因公式错被拦）', j(e1.status))
  check(e1.body?.md_check?.ok === false, '[E2] 题干坏公式 → md_check.ok=false')
  check(e1.body?.md_check?.errors?.[0]?.field === 'content', '[E3] field=content', j(e1.body?.md_check?.errors?.[0]?.field))

  const qid = e1.body.question_id
  const e2 = await req('PATCH', `/api/questions/${qid}`, { options: ['$\\left( x$', 'B'] })
  check(e2.body?.md_check?.ok === false, '[E4] 改选项为坏公式 → md_check.ok=false')
  // 题干本身也有错，所以 errors 里会有两条；重点是**选项那条带对了 field**
  check(
    (e2.body?.md_check?.errors ?? []).some((x) => x.field === 'options[0]'),
    '[E5] field 精确到 options[0]',
    j((e2.body?.md_check?.errors ?? []).map((x) => x.field)),
  )

  const e3 = await req('PATCH', `/api/questions/${qid}`, { difficulty: 0.9 })
  check(e3.body?.md_check === undefined, '[E6] 只改难度 → 不回 md_check')

  // ─────────────────────────────────────────────────────────────────────────
  // [F] MCP 层（handler 不是路由的简单转发）
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[F] MCP 工具层')

  const f1 = await callTool('akg_create_knowledge', { title: 'R28-MCP-坏', content: BAD_BLOCK })
  check(f1.ok, '[F1] akg_create_knowledge 调用成功')
  check(f1.data?.md_check?.ok === false, '[F2] full 模式带回 md_check', j(f1.data?.md_check?.ok))

  const f2 = await callTool('akg_create_knowledge', {
    title: 'R28-MCP-坏-minimal',
    content: BAD_BLOCK,
    response_mode: 'minimal',
  })
  check(f2.ok, '[F3] minimal 模式调用成功')
  check(
    f2.data?.md_check?.ok === false,
    '[F4] **minimal 模式也必须带回 md_check**（漏了 AI 就永远不知道渲染坏了）',
    j(f2.data?.md_check?.ok),
  )
  check(f2.data?.content === undefined, '[F5] minimal 仍不回灌正文')

  const f3 = await callTool('akg_update_knowledge', {
    knowledge_id: f1.data.knowledge_id,
    content: GOOD,
    response_mode: 'minimal',
  })
  check(f3.ok, '[F6] minimal update 成功')
  check(f3.data?.md_check?.ok === true, '[F7] 改成好正文后 minimal 也回 ok=true（有回执可确认已修好）', j(f3.data?.md_check?.ok))

  const f4 = await callTool('akg_update_knowledge', {
    knowledge_id: f1.data.knowledge_id,
    title: 'R28-MCP-改标题',
    response_mode: 'minimal',
  })
  check(f4.data?.md_check === undefined, '[F8] minimal 改标题 → 不带 md_check', j(f4.data?.md_check))

  const f5 = await callTool('akg_knowledge_detail', { knowledge_id: f1.data.knowledge_id })
  check(f5.data?.md_check?.ok === true, '[F9] akg_knowledge_detail 带回 md_check（读侧可复查）')

  const f6 = await callTool('akg_create_question', {
    content: '题干 $\\fraq{1}{2}$',
    type: 'single',
    options: ['A', 'B'],
    answer: 'A',
  })
  check(f6.data?.md_check?.ok === false, '[F10] MCP 建题也回 md_check')

  const f7 = await callTool('akg_batch', {
    ops: [{ op: 'create', title: 'R28-MCP-批量坏', content: BAD_BLOCK }],
    response_mode: 'minimal',
  })
  check(f7.data?.md_errors >= 1, '[F11] akg_batch 顶层 md_errors 透传到 MCP', j(f7.data?.md_errors))
  check(
    f7.data?.results?.[0]?.md_check?.ok === false,
    '[F12] akg_batch minimal 也保住 md_check',
    j(f7.data?.results?.[0]?.md_check?.ok),
  )

  // 工具描述必须把这件事说清楚（模型靠它知道字段存在）
  const createTool = LEGACY_TOOLS.find((t) => t.name === 'akg_create_knowledge')
  check(
    (createTool?.description ?? '').includes('md_check'),
    '[F13] akg_create_knowledge 的描述里提到 md_check',
  )
  const updateTool = LEGACY_TOOLS.find((t) => t.name === 'akg_update_knowledge')
  check(
    (updateTool?.description ?? '').includes('md_check'),
    '[F14] akg_update_knowledge 的描述里提到 md_check',
  )
  const batchTool = LEGACY_TOOLS.find((t) => t.name === 'akg_batch')
  check((batchTool?.description ?? '').includes('md_errors'), '[F15] akg_batch 的描述里提到 md_errors')
} finally {
  await backend.app.close()
  try {
    backend.db.close()
  } catch {
    /* 已关过则忽略 */
  }
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch (e) {
    console.log(`(临时目录清理失败，忽略: ${e.code})`)
  }
}

console.log(`\n总计 ${pass + failed} 项：✅ ${pass} / ❌ ${failed}`)
if (failed > 0) process.exit(1)
