// R29「一题多问（sub_questions）」—— HTTP + MCP 双层验证
// （真实 server + 真实 HTTP，临时库，不碰正式数据）。
//
// 为什么两层都要测：`sub_questions` 要穿过 4 道关才到用户眼前——
//   ① 路由层转发（R25 就在这里丢过 `copy_from`/`sort_order`/`references`）；
//   ② Repository 归一（脏输入被纠正，而不是被静默丢弃）；
//   ③ 批量 op 的 `questionPatchOf`（漏一个 put 就静默丢失）；
//   ④ MCP schema（schema 里没这个字段，AI 根本传不进来）。
// 任一处漏，现象都是「接口返回成功，但小问没了」——最坏的失败。
//
// 覆盖：
//   [A] POST /api/questions —— 转发、归一、脏输入
//   [B] PATCH /api/questions/:id —— 整体替换 / 不传不动 / [] 清空
//   [C] GET 详情与列表 —— 读得到；summary 模式保留结构
//   [D] POST /api/knowledge/batch —— question_create / question_update 都带得动
//   [E] MCP 工具 schema 与描述 —— 字段存在、"多问 vs 多解"讲清楚了
//   [F] POST /api/quiz/answer —— 全主观小问时不可自动判分
//   [G] R41 按分折算判分 —— full_score/score 转发、得分明细、MCP 字段与阈值描述
//
// 运行：node node_modules/tsx/dist/cli.mjs apps/mcp/verify-r29-api.mjs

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

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-r29-'))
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

const TWO_SUBS = [
  { label: '(1)', content: '求 $f(x)$ 的最小值', type: 'short', answer: '-1', analysis: '配方得 $(x-1)^2-1$' },
  { label: '(2)', content: "求 $f'(x)$", type: 'short', answer: '2x-2', analysis: '按幂函数求导' },
]

try {
  // ─────────────────────────────────────────────────────────────────────────
  // [A] 创建：路由层必须真的转发 sub_questions
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[A] POST /api/questions')

  const k = await req('POST', '/api/knowledge', { title: 'R29 多小问验证', knowledge_type: 'mechanism' })
  const kid = k.body?.knowledge_id
  check(typeof kid === 'string', '[A0] 建知识点成功', j(k.status))

  const a1 = await req('POST', '/api/questions', {
    type: 'short',
    content: '已知 $f(x)=x^2-2x$，完成下列各问：',
    sub_questions: TWO_SUBS,
    relate_knowledge_ids: [kid],
  })
  check(a1.status === 200, '[A1] 创建成功', j(a1.status))
  check(a1.body?.sub_questions?.length === 2, '[A2] 响应里带回 2 个小问（路由层没丢）', j(a1.body?.sub_questions?.length))
  check(
    a1.body?.sub_questions?.[0]?.answer === '-1' && a1.body?.sub_questions?.[1]?.analysis === '按幂函数求导',
    '[A3] 小问内嵌的 answer/analysis 原样落库',
    j(a1.body?.sub_questions?.map((s) => [s.answer, s.analysis])),
  )
  const qid = a1.body?.question_id

  // 元素是字符串（AI 常这么写）：必须被接住，而不是被静默丢掉
  const a2 = await req('POST', '/api/questions', {
    type: 'short',
    content: '公共题干',
    sub_questions: ['求最小值', '  ', '求导数'],
  })
  check(
    a2.body?.sub_questions?.length === 2,
    '[A4] 字符串元素被接住、空白项被丢弃（归一而非拒绝）',
    j(a2.body?.sub_questions?.map((s) => s.content)),
  )

  // label 冲突：整组重编
  const a3 = await req('POST', '/api/questions', {
    type: 'short',
    content: '公共题干',
    sub_questions: [
      { content: 'a', label: '' },
      { content: 'b', label: '(1)' },
    ],
  })
  check(
    j(a3.body?.sub_questions?.map((s) => s.label)) === j(['(1)', '(2)']),
    '[A5] label 冲突（空 + 已写 (1)）→ 整组重编，不会出现两个 (1)',
    j(a3.body?.sub_questions?.map((s) => s.label)),
  )

  // 脏输入不能让请求 500
  const a4 = await req('POST', '/api/questions', { type: 'short', content: '公共题干', sub_questions: '{坏 JSON' })
  check(a4.status === 200 && j(a4.body?.sub_questions) === '[]', '[A6] 坏 JSON → 当 [] 处理，不 500', j(a4.status))

  // 零回归：不传 sub_questions 就是普通题
  const a5 = await req('POST', '/api/questions', { type: 'single', content: '普通单选题', options: ['甲', '乙'], answer: 'A' })
  check(j(a5.body?.sub_questions) === '[]', '[A7] 零回归：不传 → 空数组（行为与从前一致）')

  // ─────────────────────────────────────────────────────────────────────────
  // [B] PATCH：整体替换语义
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[B] PATCH /api/questions/:id')

  const b1 = await req('PATCH', `/api/questions/${qid}`, { sub_questions: [{ content: '只剩一问' }] })
  check(b1.status === 200 && b1.body?.sub_questions?.length === 1, '[B1] 整体替换：传 1 个 → 只剩 1 个', j(b1.body?.sub_questions?.length))

  const b2 = await req('PATCH', `/api/questions/${qid}`, { pitfall: '注意定义域' })
  check(
    b2.body?.sub_questions?.length === 1 && b2.body?.sub_questions?.[0]?.content === '只剩一问',
    '[B2] 不传 sub_questions → 原值不动（PATCH 语义），小问不会被顺手清空',
    j(b2.body?.sub_questions?.map((s) => s.content)),
  )

  const b3 = await req('PATCH', `/api/questions/${qid}`, { sub_questions: [] })
  check(j(b3.body?.sub_questions) === '[]', '[B3] 传 [] → 清空（退回普通单问题）')

  // 改小问时顺带带 md_check（R28：动了渲染字段就要体检）
  const b4 = await req('PATCH', `/api/questions/${qid}`, {
    sub_questions: [{ label: '(1)', content: '坏公式 $\\frac{1}{$' }],
  })
  check(b4.body?.md_check?.ok === false, '[B4] 改小问 → 触发渲染体检（坏公式被报出来）')
  check(
    b4.body?.md_check?.errors?.[0]?.field === 'sub_questions[0].content',
    '[B5] md_check 的 field 精确到「第 1 个小问的正文」',
    j(b4.body?.md_check?.errors?.[0]?.field),
  )

  // ─────────────────────────────────────────────────────────────────────────
  // [C] 读：详情 + 列表
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[C] 读路径')

  await req('PATCH', `/api/questions/${qid}`, { sub_questions: TWO_SUBS })
  const c1 = await req('GET', `/api/questions/${qid}`)
  check(c1.body?.sub_questions?.length === 2, '[C1] 详情返回全部小问', j(c1.body?.sub_questions?.length))

  const c2 = await req('GET', `/api/questions?knowledge_id=${kid}`)
  const listed = Array.isArray(c2.body) ? c2.body.find((x) => x.question_id === qid) : undefined
  check(listed !== undefined, '[C2] 列表能按知识点查到该题')
  check(listed?.sub_questions?.length === 2, '[C3] 列表带小问（否则前端渲染不出）', j(listed?.sub_questions?.length))

  const c4 = await callTool('akg_list_questions', { knowledge_id: kid, mode: 'summary' })
  const brief = Array.isArray(c4.data) ? c4.data.find((x) => x.question_id === qid) : undefined
  check(c4.ok && brief !== undefined, '[C4] MCP 摘要模式能查到')
  check(
    brief?.sub_questions?.length === 2,
    '[C5] **摘要模式保留小问结构**（「这题有三个小问」是定位信息，不能整块清空）',
    j(brief?.sub_questions?.length),
  )
  check(
    brief?.sub_questions?.every((s) => !s.answer && !s.analysis) === true,
    '[C6] 摘要模式砍掉小问的长文本（与母题同一口径）',
  )

  // ─────────────────────────────────────────────────────────────────────────
  // [D] akg_batch：题目 op 必须带得动
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[D] akg_batch')

  // 批量的题目回执刻意是**轻量摘要**（`data: {type, difficulty}`，不回灌正文/小问）——
  // 所以「批量的 sub_questions 没被 questionPatchOf 漏掉」不能靠回执断言，
  // 必须**写入后回读**。这也顺带验证了「回执 ok ≠ 真落库」这个 R21 的教训。
  const d1 = await callTool('akg_batch', {
    ops: [
      {
        op: 'question_create',
        ref: 'bq',
        question_type: 'short',
        content: '批量建的公共题干',
        sub_questions: [
          { label: '(1)', content: '第一问', answer: '甲' },
          { label: '(2)', content: '第二问', answer: '乙' },
        ],
        relate_knowledge_ids: [kid],
      },
    ],
  })
  check(d1.ok, '[D1] 批量 question_create 成功', d1.ok ? '' : d1.error)
  const dCreate = d1.data?.results?.[0]
  check(dCreate?.ok === true && typeof dCreate?.question_id === 'string', '[D2] 回执带 question_id', j(dCreate?.question_id))
  const dqid = dCreate?.question_id

  const d3 = await req('GET', `/api/questions/${dqid}`)
  check(
    d3.body?.sub_questions?.length === 2 && d3.body?.sub_questions?.[1]?.answer === '乙',
    '[D3] question_create 的 sub_questions 没被 `questionPatchOf` 漏掉（回读确认）',
    j(d3.body?.sub_questions?.map((s) => [s.content, s.answer])),
  )

  const d4 = await callTool('akg_batch', {
    ops: [
      {
        op: 'question_update',
        question_id: dqid,
        patch: { sub_questions: [{ label: '①', content: '批量改成只有一问' }] },
      },
    ],
  })
  check(d4.ok && d4.data?.results?.[0]?.ok === true, '[D4] 批量 question_update 成功', d4.ok ? '' : d4.error)

  const d5 = await req('GET', `/api/questions/${dqid}`)
  check(
    d5.body?.sub_questions?.length === 1 && d5.body?.sub_questions?.[0]?.content === '批量改成只有一问',
    '[D5] question_update 的 patch.sub_questions 生效（整体替换，回读确认）',
    j(d5.body?.sub_questions?.map((s) => s.content)),
  )

  // 顶层字段与 patch 的合并口径：题目的顶层字段优先被 patch 覆盖（与知识点 update 一致）
  const d6 = await callTool('akg_batch', {
    ops: [
      {
        op: 'question_update',
        question_id: dqid,
        sub_questions: [{ content: '顶层写的' }],
      },
    ],
  })
  check(d6.ok && d6.data?.results?.[0]?.ok === true, '[D6] question_update 也接受**顶层**题目字段（不必包在 patch 里）')
  const d7 = await req('GET', `/api/questions/${dqid}`)
  check(
    d7.body?.sub_questions?.[0]?.content === '顶层写的',
    '[D7] 顶层 sub_questions 同样生效',
    j(d7.body?.sub_questions?.map((s) => s.content)),
  )

  // ─────────────────────────────────────────────────────────────────────────
  // [E] MCP schema：字段不在 schema 里，AI 根本传不进来
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[E] MCP 工具 schema')

  const createTool = LEGACY_TOOLS.find((t) => t.name === 'akg_create_question')
  const updateTool = LEGACY_TOOLS.find((t) => t.name === 'akg_update_question')
  const batchTool = LEGACY_TOOLS.find((t) => t.name === 'akg_batch')
  const detailTool = LEGACY_TOOLS.find((t) => t.name === 'akg_question_detail')

  check(createTool !== undefined && updateTool !== undefined, '[E1] 两个题目写工具都存在')
  check(
    createTool?.inputSchema?.properties?.sub_questions !== undefined,
    '[E2] akg_create_question 的 schema 含 sub_questions',
  )
  check(
    updateTool?.inputSchema?.properties?.sub_questions !== undefined,
    '[E3] akg_update_question 的 schema 含 sub_questions',
  )
  check(
    createTool?.inputSchema?.properties?.sub_questions?.items?.properties?.answer !== undefined &&
      createTool?.inputSchema?.properties?.sub_questions?.items?.properties?.analysis !== undefined,
    '[E4] 小问项里 answer / analysis 有独立定义（AI 才知道能逐问带解析）',
  )

  const createDoc = createTool?.description ?? ''
  // 「小问项怎么填」的细节写在**字段的 description** 里（AI 读到数组项时看的正是那段），
  // 不是 tool.description。查错地方会得到「描述没写」的假结论——我一开始就栽在这。
  const subFieldDoc = createTool?.inputSchema?.properties?.sub_questions?.description ?? ''
  check(createDoc.includes('一题多问') && createDoc.includes('一题多解'), '[E5] 创建工具描述讲清了「多问 vs 多解」')
  check(
    subFieldDoc.includes('公共题干') && subFieldDoc.includes('不要重复母题题干'),
    '[E6] 字段描述写明「content 只放公共题干、小问别重复」——这是最容易写错的地方',
  )
  check(
    subFieldDoc.includes('不会') && subFieldDoc.includes('自动拆'),
    '[E7] 字段描述明确「不从题干自动拆小问」（否则 AI 会以为能省事）',
  )
  check(
    subFieldDoc.includes('整体替换'),
    '[E8] 字段描述声明「整体替换」（不声明的话 AI 只传一个新小问就把其它冲掉）',
  )
  check(
    (updateTool?.description ?? '').includes('整体替换'),
    '[E9] 更新工具描述也声明「整体替换」',
  )
  check(
    (detailTool?.description ?? '').includes('sub_questions'),
    '[E10] 详情工具描述提到 sub_questions（改之前先读，避免整体替换冲掉）',
  )
  // akg_batch 的题目 op 说明在 `ops` 数组项的 schema 里，不在顶层 description——
  // 所以整棵 schema 一起序列化再搜，避免又查错地方。
  check(
    JSON.stringify(batchTool ?? {}).includes('sub_questions'),
    '[E11] 批量工具的 schema 里能找到 sub_questions（AI 批量建大题时才会用）',
  )

  // ─────────────────────────────────────────────────────────────────────────
  // [F] 判分：有一题多问 → 不可自动判分
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[F] 判分')

  // 关键构造：母题是 single 且 answer='A'。不放行的话，(1)(2) 两段文本会被拿去和 'A' 比 → 永远判错。
  const fq = await req('POST', '/api/questions', {
    type: 'single',
    content: '已知 $f(x)=x^2-2x$，完成下列各问：',
    options: ['甲', '乙'],
    answer: 'A',
    relate_knowledge_ids: [kid],
    sub_questions: TWO_SUBS,
  })
  const f1 = await req('POST', '/api/quiz/answer', {
    question_id: fq.body?.question_id,
    answer: '(1) -1\n(2) 2x-2',
  })
  check(f1.status === 200, '[F1] 作答成功', j(f1.status))
  check(f1.body?.autoGradable === false, '[F2] 一题多问 → autoGradable=false', j(f1.body?.autoGradable))

  const f3 = await req('GET', `/api/questions/${fq.body?.question_id}/attempts`)
  const lastAttempt = f3.body?.attempts?.[0]
  check(lastAttempt !== undefined, '[F3] 作答历史有记录')
  check(
    lastAttempt?.correct === null,
    '[F4] correct 存 null（「没法判」≠「判错」，否则错题率虚高）',
    j(lastAttempt?.correct),
  )

  // 零回归
  const f5 = await req('POST', '/api/quiz/answer', { question_id: a5.body?.question_id, answer: 'A' })
  check(f5.body?.autoGradable === true && f5.body?.correct === true, '[F5] 零回归：无小问的单选题照旧自动判分')

  // ─────────────────────────────────────────────────────────────────────────
  // [G] R41：按分折算判分
  //
  // [F] 验的是「**全是主观小问** → 不判分」（这条口径 R41 没变）；
  // 这里验的是「**有客观小问** → 按分值折算后判分」，以及两个新字段穿过传输层。
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[G] 按分折算判分（R41）')

  const gq = await req('POST', '/api/questions', {
    type: 'single',
    content: '已知 $f(x)=x^2-2x$，完成下列各问：',
    options: ['甲', '乙'],
    answer: 'A',
    full_score: 10,
    relate_knowledge_ids: [kid],
    sub_questions: [
      { label: '(1)', content: '最小值是', type: 'single', options: ['-1', '0'], answer: 'A', score: 6 },
      { label: '(2)', content: '导数等于', type: 'multiple', options: ['$2x-2$', '$2x$'], answer: 'A', score: 4 },
      { label: '(3)', content: '说明理由（主观）', type: 'short' },
    ],
  })
  check(
    gq.body?.full_score === 10,
    '[G1] full_score 在**路由层**真被转发（service 支持 ≠ 路由转发，R25 就栽在这）',
    j(gq.body?.full_score),
  )
  check(
    gq.body?.sub_questions?.[0]?.score === 6,
    '[G2] 小问的 score 也真被转发',
    j(gq.body?.sub_questions?.map((s) => s.score)),
  )

  const g1 = await req('POST', '/api/quiz/answer', {
    question_id: gq.body?.question_id,
    answer: JSON.stringify({ '(1)': 'A', '(2)': 'A' }),
  })
  check(g1.body?.autoGradable === true, '[G3] 有客观小问 → autoGradable=true（R29 的「一律 false」已改）')
  check(
    g1.body?.earned === 10 && g1.body?.total === 10,
    '[G4] 全对得 10/10',
    j({ earned: g1.body?.earned, total: g1.body?.total }),
  )
  check(Array.isArray(g1.body?.subs) && g1.body.subs.length === 3, '[G5] 响应带回逐问明细', j(g1.body?.subs?.length))
  check(g1.body?.subs?.[2]?.gradable === false, '[G6] 主观小问 gradable=false（不计分也不参与折算）')

  const g2 = await req('POST', '/api/quiz/answer', {
    question_id: gq.body?.question_id,
    answer: JSON.stringify({ '(1)': 'B', '(2)': 'A' }),
  })
  check(
    g2.body?.earned === 4 && g2.body?.correct === false,
    '[G7] 4/10 = 0.4 < 0.6 → 判错',
    j({ earned: g2.body?.earned, ratio: g2.body?.ratio }),
  )

  // 非结构化作答（AI 或用户直接写「(1) A」这样的纯文本）→ **不判分**，而不是「全判错」。
  // 这条必须走 HTTP 层验：判成错会静默污染掌握度——用户看到「我明明填了却 0 分」，
  // 真因却在作答格式上，两条路径都「正常返回」，靠日志查不出来。
  const g2b = await req('POST', '/api/quiz/answer', {
    question_id: gq.body?.question_id,
    answer: '(1) A\n(2) A',
  })
  check(
    g2b.body?.autoGradable === false && g2b.body?.correct === null,
    '[G7b] 非结构化作答 → 不判分（不是全判错；判错会静默污染掌握度）',
    j({ autoGradable: g2b.body?.autoGradable, correct: g2b.body?.correct }),
  )

  // 前端编辑器走 PATCH，不是重新创建
  const g3 = await req('PATCH', `/api/questions/${gq.body?.question_id}`, { full_score: 20 })
  check(g3.body?.full_score === 20, '[G8] PATCH 能改母题满分', j(g3.body?.full_score))

  // MCP：AI 得能传进来，也得被告知「怎么算分」
  const createToolG = LEGACY_TOOLS.find((t) => t.name === 'akg_create_question')
  const updateToolG = LEGACY_TOOLS.find((t) => t.name === 'akg_update_question')
  check(
    createToolG?.inputSchema?.properties?.full_score !== undefined &&
      updateToolG?.inputSchema?.properties?.full_score !== undefined,
    '[G9] 两个题目写工具的 schema 都有 full_score',
  )
  check(
    createToolG?.inputSchema?.properties?.sub_questions?.items?.properties?.score !== undefined,
    '[G10] 小问项的 schema 有 score',
  )
  const fullDoc = createToolG?.inputSchema?.properties?.full_score?.description ?? ''
  check(
    fullDoc.includes('难度') || fullDoc.includes('difficulty'),
    '[G11] full_score 的字段描述明确「不是 difficulty」（两个都叫「分」，最容易混）',
  )
  const subDocG = createToolG?.inputSchema?.properties?.sub_questions?.description ?? ''
  check(
    subDocG.includes('0.6') || subDocG.includes('得分率'),
    '[G12] 小问字段描述写明「按得分率 0.6 判定」，AI 才知道要填 score',
  )
} finally {
  try {
    backend.db.close()
  } catch {
    /* 句柄释放失败不该影响断言结果 */
  }
  try {
    backend.app.close?.()
  } catch {
    /* 同上 */
  }
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    /* Windows 句柄释放延迟，留给系统清 temp */
  }
}

console.log(`\n总计 ${pass}/${pass + failed} 通过`)
if (failed > 0) process.exit(1)
