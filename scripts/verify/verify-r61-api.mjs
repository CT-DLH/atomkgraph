// R61 题目视图 HTTP 层验证（真库副本 + app.inject，不占端口）
//
// 覆盖：
//   §1 GET /api/questions 的向后兼容（旧参数走旧路径，返回**裸数组**）
//   §2 GET /api/questions 的视图路径（scope/tier/facets/cursor）
//   §3 参数校验：未知 source / sort / tier / band / scope / cursor 必须 400（不静默回落）
//   §4 卷 CRUD：建卷 / 改卷 / 大题 / 归卷 / 删卷（题退散题池）
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/verify-r61-api.mjs

import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createApp } from '../../apps/server/src/app.js'

let pass = 0
let fail = 0
function assert(cond, label, detail) {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  }
}

const src = join(process.cwd(), 'apps/server/data/atomkgraph.db')
if (!existsSync(src)) {
  console.error(`真库不存在：${src}`)
  process.exit(1)
}
const dst = join(tmpdir(), `akg-r61api-${Date.now()}.db`)
copyFileSync(src, dst)
for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext)

const { app, db, close } = createApp({ dbPath: dst })

const get = async (url) => {
  const r = await app.inject({ method: 'GET', url })
  let body = null
  try {
    body = JSON.parse(r.body)
  } catch {
    body = r.body
  }
  return { status: r.statusCode, body }
}
const send = async (method, url, payload) => {
  const r = await app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload } : {}),
  })
  let body = null
  try {
    body = JSON.parse(r.body)
  } catch {
    body = r.body
  }
  return { status: r.statusCode, body }
}

try {
  // =========================================================================
  console.log('\n[R61] §1 向后兼容（旧路径返回裸数组）')
  // =========================================================================
  const legacy = await get('/api/questions')
  assert(Array.isArray(legacy.body), '1-1 不带视图参数 → 裸数组（MCP/CLI 依赖此形状）', typeof legacy.body)
  assert(legacy.body.length === 291, '1-2 全库 291 道', legacy.body.length)
  assert(legacy.body[0].live_links === undefined, '1-3 旧路径不含视图派生字段')

  // 旧参数仍工作
  const legacyLimit = await get('/api/questions?mode=summary&limit=5')
  assert(Array.isArray(legacyLimit.body) && legacyLimit.body.length === 5, '1-4 mode+limit 仍生效')

  // 旧路径的 source 校验（R61 修复点）
  const examLegacy = await get('/api/questions?source=exam')
  assert(Array.isArray(examLegacy.body) && examLegacy.body.length === 24, '1-5 source=exam → 24 道（旧实现 291）', examLegacy.body.length)
  const badSource = await get('/api/questions?source=nope')
  assert(badSource.status === 400, '1-6 未知 source → 400（不静默返回全库）', badSource.status)
  assert(
    Array.isArray(badSource.body.available) && badSource.body.available.includes('exam'),
    '1-7 400 里列出可用取值',
    badSource.body.available,
  )

  // =========================================================================
  console.log('\n[R61] §2 视图路径')
  // =========================================================================
  // 视图路径需要至少一个「视图信号」参数。`limit`/`mode` 不算——
  // 它们是两条路径共用的，MCP 经常只传 limit，那时必须仍走旧路径（返回裸数组）。
  const view = await get('/api/questions?with_total=1&limit=50')
  assert(view.status === 200, '2-1 视图路径 200')
  assert(!Array.isArray(view.body) && Array.isArray(view.body.items), '2-2 返回 {items, total, ...}')
  assert(view.body.total === 291, '2-3 total = 291', view.body.total)
  assert(view.body.scope.total === 291, '2-4 scope.total = 291')
  assert(view.body.items[0].tier === 'basic', '2-5 首条是基础题', view.body.items[0].tier)
  assert(view.body.items[0].live_links === 1, '2-6 首条 live_links = 1')
  assert(Array.isArray(view.body.items[0].domains), '2-7 domains 是数组')

  // 只传 limit 不算视图信号（MCP/CLI 兼容）
  const limitOnly = await get('/api/questions?limit=3')
  assert(Array.isArray(limitOnly.body), '2-7b 只传 limit 仍走旧路径（裸数组）', typeof limitOnly.body)

  // 范围
  const knId = db.prepare(
    "SELECT knowledge_id id FROM knowledge WHERE title='数学' AND parent_id IS NULL AND deleted_at IS NULL",
  ).get().id
  const mathView = await get(`/api/questions?scope=${knId}&limit=10`)
  assert(mathView.body.scope.total === 68, '2-8 scope=数学 → 68', mathView.body.scope.total)
  assert(mathView.body.scope.path === '数学', '2-9 路径回显', mathView.body.scope.path)

  // knowledge_id 与 scope 等价（两种写法都接受）
  const viaKn = await get(`/api/questions?knowledge_id=${knId}&scope=knowledge&limit=1`)
  assert(viaKn.body.scope.total === 68, '2-10 scope=knowledge + knowledge_id 等价写法', viaKn.body.scope.total)

  const unassigned = await get('/api/questions?scope=unassigned&limit=5')
  assert(unassigned.body.scope.total === 18, '2-11 scope=unassigned → 18', unassigned.body.scope.total)

  // 层级
  const onlyBasic = await get('/api/questions?tier=basic&limit=200')
  assert(onlyBasic.body.total === 154, '2-12 tier=basic → 154', onlyBasic.body.total)
  assert(onlyBasic.body.items.every((i) => i.tier === 'basic'), '2-13 全部是基础题')

  // Facets
  const withFacets = await get('/api/questions?with_facets=1&limit=1')
  assert(!!withFacets.body.facets, '2-14 with_facets=1 返回 facets')
  assert(
    withFacets.body.facets.tiers.reduce((n, t) => n + t.count, 0) === 291,
    '2-15 facet 层级合计 = 291',
  )
  assert(
    withFacets.body.facets.scopes.some((s) => s.key === 'unassigned' && s.count === 18),
    '2-16 facet 含未关联 18',
  )

  // 游标分页（带 sort 作为视图信号）
  const p1 = await get('/api/questions?sort=priority&limit=10')
  assert(!!p1.body.next_cursor, '2-17 首页返回 next_cursor')
  assert(p1.body.has_more === true, '2-18 has_more = true')
  const p2 = await get(
    `/api/questions?sort=priority&limit=10&cursor=${encodeURIComponent(p1.body.next_cursor)}`,
  )
  assert(p2.status === 200, '2-19 带游标翻页 200')
  const ids1 = p1.body.items.map((i) => i.question_id)
  const ids2 = p2.body.items.map((i) => i.question_id)
  assert(ids1.every((id) => !ids2.includes(id)), '2-20 第二页与第一页无重叠')

  // 卷过滤（散题池）
  const loose = await get('/api/questions?paper_id=none&limit=1')
  assert(loose.body.total === 291, '2-21 paper_id=none → 散题池 291', loose.body.total)

  // 其它过滤（source 不是视图信号，需另带一个才能走视图路径）
  const examView = await get('/api/questions?source=exam&with_total=1&limit=200')
  assert(examView.body.total === 24, '2-22 视图路径 source=exam → 24', examView.body.total)
  const staleView = await get('/api/questions?stale_only=1&limit=50')
  assert(staleView.body.total === 6, '2-23 stale_only → 6', staleView.body.total)

  // =========================================================================
  console.log('\n[R61] §3 参数校验（不静默回落）')
  // =========================================================================
  const badSort = await get('/api/questions?sort=nope')
  assert(badSort.status === 400 && badSort.body.code === 'BAD_SORT', '3-1 未知 sort → 400', badSort.status)
  assert(Array.isArray(badSort.body.available), '3-2 400 里列出可用 sort', badSort.body.available)

  const badTier = await get('/api/questions?tier=nope')
  assert(badTier.status === 400 && badTier.body.code === 'BAD_TIER', '3-3 未知 tier → 400', badTier.status)

  const badBand = await get('/api/questions?band=nope')
  assert(badBand.status === 400 && badBand.body.code === 'BAD_BAND', '3-4 未知 band → 400', badBand.status)

  const badScope = await get('/api/questions?scope=whatever')
  assert(badScope.status === 400 && badScope.body.code === 'BAD_SCOPE', '3-5 未知 scope → 400', badScope.status)

  const badCursor = await get('/api/questions?sort=priority&cursor=not-a-cursor')
  assert(
    badCursor.status === 400 && badCursor.body.code === 'BAD_CURSOR',
    '3-6 非法游标 → 400（不静默从头开始）',
    badCursor.status,
  )

  // 合法 sort 全部可用
  for (const s of ['priority', 'difficulty_desc', 'difficulty_asc', 'paper_order', 'recent', 'coverage_desc']) {
    const r = await get(`/api/questions?sort=${s}&limit=3`)
    assert(r.status === 200 && Array.isArray(r.body.items), `3-7 sort=${s} 可用`)
  }

  // =========================================================================
  console.log('\n[R61] §4 卷 CRUD')
  // =========================================================================
  const created = await send('POST', '/api/papers', {
    title: '2025 春季 微积分期末',
    kind: 'exam',
    year: 2025,
    term: '春季',
    subject: '微积分',
    total_score: 100,
    duration_min: 120,
    identity_key: 'r61-api-test-key',
    confirmed: true,
  })
  assert(created.status === 200 && created.body.paper_id?.startsWith('pp_'), '4-1 建卷成功', created.body.paper_id)
  const pid = created.body.paper_id

  // 幂等：同 identity_key 再建 → 复用
  const again = await send('POST', '/api/papers', {
    title: '重复标题不该生效',
    identity_key: 'r61-api-test-key',
    confirmed: true,
  })
  assert(again.body.paper_id === pid, '4-2 同 identity_key 复用同一张卷（不建副本）', again.body.paper_id)
  assert(again.body.reused === true, '4-3 回显 reused=true')

  // 缺 title
  const noTitle = await send('POST', '/api/papers', { kind: 'exam' })
  assert(noTitle.status === 400 && noTitle.body.code === 'NO_TITLE', '4-4 缺 title → 400', noTitle.status)

  // 大题
  const partA = await send('POST', `/api/papers/${pid}/parts`, {
    title: '一、单项选择题',
    kind: 'choice',
    sort_order: 0,
  })
  assert(partA.status === 200 && partA.body.part_id?.startsWith('pt_'), '4-5 建大题成功', partA.body.part_id)
  const partB = await send('POST', `/api/papers/${pid}/parts`, { title: '二、解答题', kind: 'solve', sort_order: 1 })
  const partADup = await send('POST', `/api/papers/${pid}/parts`, { title: '一、单项选择题', sort_order: 0 })
  assert(partADup.body.part_id === partA.body.part_id, '4-6 同名大题幂等')
  const parts = await get(`/api/papers/${pid}/parts`)
  assert(parts.body.length === 2, '4-7 卷下两个大题', parts.body.length)

  // 归卷
  const pick = await get(`/api/questions?scope=${knId}&limit=5`)
  const qids = pick.body.items.map((i) => i.question_id)
  assert(qids.length === 5, '4-8 取 5 道待归卷的题', qids.length)
  const attach = await send('POST', `/api/papers/${pid}/attach`, {
    question_ids: qids.slice(0, 3),
    paper_part_id: partA.body.part_id,
  })
  assert(attach.status === 200 && attach.body.attached === 3, '4-9 归卷 3 道', attach.body)
  const attach2 = await send('POST', `/api/papers/${pid}/attach`, {
    question_ids: qids.slice(3),
    paper_part_id: partB.body.part_id,
  })
  assert(attach2.body.attached === 2, '4-10 再归卷 2 道')

  // 卷详情统计
  const detail = await get(`/api/papers/${pid}`)
  assert(detail.body.question_count === 5, '4-11 卷详情题数 5', detail.body.question_count)
  assert(
    detail.body.parts[0].question_count === 3 && detail.body.parts[1].question_count === 2,
    '4-12 各大题题数 3/2',
    detail.body.parts.map((p) => p.question_count),
  )

  // 卷内顺序按 paper_order
  const inPaper = await get(`/api/questions?paper_id=${pid}&sort=paper_order&limit=50`)
  assert(inPaper.body.total === 5, '4-13 卷内 5 题', inPaper.body.total)
  assert(
    inPaper.body.items.every((i) => i.paper?.paper_id === pid),
    '4-14 卷信息回填',
  )
  assert(
    inPaper.body.items.every((i) => i.paper_part !== null),
    '4-15 大题信息回填',
  )
  const orders = inPaper.body.items.map((i) => i.paper_order)
  assert(
    orders.every((v, i) => i === 0 || v >= orders[i - 1]),
    '4-16 paper_order 单调不减（卷面顺序）',
    orders,
  )

  // 挂不存在的题 → missing 报出来
  const badAttach = await send('POST', `/api/papers/${pid}/attach`, {
    question_ids: ['q_not_exist_1', qids[0]],
    paper_part_id: partA.body.part_id,
  })
  assert(badAttach.body.ok === false, '4-17 有缺失时 ok=false（不假装全成功）')
  assert(
    Array.isArray(badAttach.body.missing) && badAttach.body.missing.includes('q_not_exist_1'),
    '4-18 缺失的 id 被列出来',
    badAttach.body.missing,
  )

  // 卷列表（含散题池）
  const papersList = await get('/api/papers?include_loose=1')
  assert(Array.isArray(papersList.body), '4-19 卷列表返回数组')
  assert(papersList.body[0].is_loose === true, '4-20 首位是散题池虚拟条目')
  assert(papersList.body[0].question_count === 291 - 5, '4-21 散题池 = 286', papersList.body[0].question_count)
  assert(
    papersList.body.some((p) => p.paper_id === pid && p.question_count === 5),
    '4-22 列表中含刚建的卷（5 题）',
  )

  // 改卷
  const patched = await send('PATCH', `/api/papers/${pid}`, { title: '2025 春季 微积分期末（改）', year: 2026 })
  assert(patched.body.title.endsWith('（改）'), '4-23 改标题生效')
  assert(patched.body.year === 2026, '4-24 改年份生效')

  // 未确认的卷不参与复用
  const draft = await send('POST', '/api/papers', { title: '预检卷', identity_key: 'r61-draft-key' })
  assert(draft.body.confirmed === false, '4-25 默认未确认')
  const reusedDraft = await send('POST', '/api/papers', {
    title: '预检卷 v2',
    identity_key: 'r61-draft-key',
    confirmed: true,
  })
  assert(
    reusedDraft.body.paper_id !== draft.body.paper_id,
    '4-26 未确认的卷不被复用（防 dry-run 占位）',
    { draft: draft.body.paper_id, again: reusedDraft.body.paper_id },
  )
  // 确认它
  const confirmed = await send('PATCH', `/api/papers/${draft.body.paper_id}`, { confirmed: true })
  assert(confirmed.body.confirmed === true, '4-27 确认后 confirmed=true')
  const reuseNow = await send('POST', '/api/papers', {
    title: 'x',
    identity_key: 'r61-draft-key',
    confirmed: true,
  })
  assert(
    reuseNow.body.paper_id === draft.body.paper_id,
    '4-28 确认后才参与复用',
    { want: draft.body.paper_id, got: reuseNow.body.paper_id },
  )

  // 移出卷
  const detach = await send('POST', `/api/papers/${pid}/attach`, {
    question_ids: [qids[0]],
    detach: true,
  })
  assert(detach.body.attached === 1 && detach.body.paper_id === '', '4-29 移出卷成功')
  const afterDetach = await get(`/api/papers/${pid}`)
  assert(afterDetach.body.question_count === 4, '4-30 卷内剩 4 题', afterDetach.body.question_count)

  // 删卷 → 题退散题池（不删题）
  const del = await send('DELETE', `/api/papers/${pid}`)
  assert(del.status === 200 && del.body.detached_questions === 4, '4-31 删卷退回 4 道', del.body)
  const gone = await get(`/api/papers/${pid}`)
  assert(gone.status === 404, '4-32 卷已不存在 → 404', gone.status)
  const looseAfter = await get('/api/questions?paper_id=none&limit=1')
  assert(looseAfter.body.total === 291, '4-33 删卷后散题池恢复 291（题没被删）', looseAfter.body.total)

  // 不存在的卷
  const noPaper = await send('POST', '/api/papers/pp_nope/attach', { question_ids: ['q_x'] })
  assert(noPaper.status === 404, '4-34 挂到不存在的卷 → 404', noPaper.status)
  const noPaperPart = await send('POST', `/api/papers/${draft.body.paper_id}/attach`, {
    question_ids: [qids[1]],
    paper_part_id: 'pt_nope',
  })
  assert(noPaperPart.status === 404, '4-35 挂到不存在的大题 → 404', noPaperPart.status)

  // =========================================================================
  console.log('\n[R61] §6 详情页「只显示部分」（with_total）')
  // =========================================================================
  // 挑一个挂题数 > 3 的知识点（预览上限），验证 total 是真总数而不是本页条数。
  // 这个 bug 的实测症状：详情页显示「配套题目（3）」而实际 10 条，
  // 且「查看全部」按钮因 `total > items.length` 恒假而**永远不出现**。
  //
  // ⚠️ 必须**翻遍所有页**再统计：只读前 200 条会漏掉后面的题，
  // 得到的目标题数（8）比真实值（10）小，于是「total 正确」反而被判成失败。
  // 这个坑我在第一版里就踩了。
  const counts = new Map()
  {
    let cur = null
    for (;;) {
      const r = await get(
        `/api/questions?with_total=1&limit=200${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`,
      )
      for (const it of r.body.items) {
        for (const k of it.relate_knowledge_ids) counts.set(k, (counts.get(k) ?? 0) + 1)
      }
      if (!r.body.has_more || !r.body.next_cursor) break
      cur = r.body.next_cursor
    }
  }
  const busiest = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
  assert(!!busiest && busiest[1] > 3, '6-1 找到一个挂题数 > 3 的知识点', busiest)
  const [bkid, bcount] = busiest

  // 默认（不带 with_total）→ 裸数组
  const bare = await get(`/api/knowledge/${bkid}/questions?limit=3`)
  assert(Array.isArray(bare.body), '6-2 不带 with_total → 裸数组（MCP/CLI 兼容）', typeof bare.body)
  assert(bare.body.length === 3, '6-3 limit=3 只回 3 条', bare.body.length)

  // 带 with_total → { items, total, has_more }
  const withTotal = await get(`/api/knowledge/${bkid}/questions?limit=3&with_total=1`)
  assert(!Array.isArray(withTotal.body), '6-4 带 with_total → 对象')
  assert(withTotal.body.items.length === 3, '6-5 items 仍是 3 条', withTotal.body.items.length)
  assert(withTotal.body.total === bcount, `6-6 total 是**真实总数** ${bcount}（不是本页 3）`, withTotal.body.total)
  assert(withTotal.body.has_more === true, '6-7 has_more = true（还有更多，UI 要出「查看全部」）')

  // 不限 limit 时 total 与 items 长度一致
  const allOfKn = await get(`/api/knowledge/${bkid}/questions?with_total=1`)
  assert(allOfKn.body.total === allOfKn.body.items.length, '6-8 不限 limit 时 total = items 长度')
  assert(allOfKn.body.has_more === false, '6-9 不限 limit 时 has_more = false')

  // 子节点开关影响总数
  const noSub = await get(`/api/knowledge/${bkid}/questions?with_total=1&subtree=false`)
  assert(
    noSub.body.total <= withTotal.body.total,
    '6-10 不含子孙时总数 ≤ 含子孙时',
    { noSub: noSub.body.total, withSub: withTotal.body.total },
  )

  // 过滤条件下 total 跟着走
  const shortOnly = await get(`/api/knowledge/${bkid}/questions?with_total=1&source=ai`)
  assert(
    shortOnly.body.total <= allOfKn.body.total,
    '6-11 source 过滤后 total 变小',
    { filtered: shortOnly.body.total, all: allOfKn.body.total },
  )
  const badSrc = await get(`/api/knowledge/${bkid}/questions?source=nope`)
  assert(badSrc.status === 400, '6-12 未知 source 仍 400（没被 with_total 改动破坏）', badSrc.status)

  // =========================================================================
  console.log('\n[R61] §8 录入建卷（POST /api/ingest/apply 带 paper）')
  // =========================================================================
  // 两个大题，各 2 题 —— 验证 paper_order 全卷连续递增（不按大题重置）
  const mkQ = (part, no) => ({
    content: `R61 建卷验证 ${part} 第 ${no} 题：题干要够长以通过校验，随便写点内容凑字数。`,
    options: [],
    type: 'short',
    answer: '',
    answer_origin: 'missing',
    source_detail: `R61 测试卷 · ${part} 第 ${no} 题`,
    paper_part: part,
    question_no: String(no),
  })
  const applyRes = await send('POST', '/api/ingest/apply', {
    questions: [
      mkQ('一、单项选择题', 1),
      mkQ('一、单项选择题', 2),
      mkQ('二、解答题', 1),
      mkQ('二、解答题', 2),
    ],
    paper: {
      title: 'R61 导入测试卷',
      identity_key: 'r61-ingest-paper-key',
      kind: 'exam',
      year: 2026,
      term: '春季',
      subject: '微积分',
    },
  })
  assert(applyRes.status === 200, '8-1 apply 200', applyRes.status)
  assert(applyRes.body.created === 4, '8-2 落库 4 题', applyRes.body.created)
  assert(!!applyRes.body.paper?.paper_id, '8-3 回传卷 id', applyRes.body.paper)
  assert(applyRes.body.paper.attached === 4, '8-4 4 题归入卷', applyRes.body.paper.attached)
  assert(applyRes.body.paper.title === 'R61 导入测试卷', '8-5 卷标题正确', applyRes.body.paper.title)
  const newPaperId = applyRes.body.paper.paper_id

  // 卷详情：两个大题，各 2 题
  const newPaper = await get(`/api/papers/${newPaperId}`)
  assert(newPaper.body.question_count === 4, '8-6 卷内 4 题', newPaper.body.question_count)
  assert(newPaper.body.parts.length === 2, '8-7 两个大题', newPaper.body.parts.map((p) => p.title))
  assert(
    newPaper.body.parts[0].title === '一、单项选择题' && newPaper.body.parts[1].title === '二、解答题',
    '8-8 大题顺序与传入一致',
    newPaper.body.parts.map((p) => p.title),
  )
  assert(
    newPaper.body.parts.every((p) => p.question_count === 2),
    '8-9 每个大题 2 题',
    newPaper.body.parts.map((p) => p.question_count),
  )
  assert(newPaper.body.year === 2026, '8-10 年份写入', newPaper.body.year)

  // 卷面顺序：paper_order 必须是 1,2,3,4（**不是** 1,1,2,2）
  const paperQs = await get(`/api/questions?paper_id=${newPaperId}&sort=paper_order&limit=50`)
  const ingestOrders = paperQs.body.items.map((i) => i.paper_order)
  assert(
    JSON.stringify(ingestOrders) === JSON.stringify([1, 2, 3, 4]),
    '8-11 paper_order 全卷连续 1,2,3,4（按大题分段重置会让两个大题撞号成 1,1,2,2）',
    ingestOrders,
  )
  const nos = paperQs.body.items.map((i) => i.paper_no)
  assert(
    JSON.stringify(nos) === JSON.stringify(['1', '2', '1', '2']),
    '8-12 paper_no 原样保留（两个大题各有 1、2）',
    nos,
  )
  const partIds = paperQs.body.items.map((i) => i.paper_part?.title)
  assert(
    JSON.stringify(partIds) ===
      JSON.stringify(['一、单项选择题', '一、单项选择题', '二、解答题', '二、解答题']),
    '8-13 题按大题正确分组',
    partIds,
  )

  // 幂等：同一份材料再 apply 一次 → 全跳过、卷不翻倍
  const applyAgain = await send('POST', '/api/ingest/apply', {
    questions: [
      mkQ('一、单项选择题', 1),
      mkQ('一、单项选择题', 2),
      mkQ('二、解答题', 1),
      mkQ('二、解答题', 2),
    ],
    paper: { title: 'R61 导入测试卷', identity_key: 'r61-ingest-paper-key' },
  })
  assert(applyAgain.body.skipped === 4, '8-14 重导全部跳过', applyAgain.body.skipped)
  assert(applyAgain.body.paper.paper_id === newPaperId, '8-15 复用同一张卷（不建副本）', applyAgain.body.paper.paper_id)
  const paperAfter = await get(`/api/papers/${newPaperId}`)
  assert(paperAfter.body.question_count === 4, '8-16 卷内仍是 4 题（没翻倍）', paperAfter.body.question_count)
  const allPapers = await get('/api/papers')
  assert(
    allPapers.body.filter((p) => p.identity_key === 'r61-ingest-paper-key').length === 1,
    '8-17 库里只有 1 张该 identity_key 的卷',
  )

  // 不传 paper → 散题池（零回归）
  const noPaperApply = await send('POST', '/api/ingest/apply', {
    questions: [mkQ('三、无卷题', 1)],
  })
  assert(noPaperApply.body.created === 1, '8-18 不传 paper 仍能落库', noPaperApply.body.created)
  assert(noPaperApply.body.paper_attached === 0, '8-19 paper_attached = 0')
  assert(noPaperApply.body.paper.paper_id === '', '8-20 无卷', noPaperApply.body.paper.paper_id)
  // 清理：删卷（把题退回散题池）
  const delNew = await send('DELETE', `/api/papers/${newPaperId}`)
  assert(delNew.body.detached_questions === 4, '8-21 删卷退回 4 题', delNew.body)

  // ⚠️ 必须把本节造的题**软删掉**再往下走：后面 §7 的断言基于「未关联 = 18」，
  // 而这些新题都没有知识点关联——不清就会让计数变成 23，把正确实现判成失败。
  // （第一版就是这么假红的。教训：往同一个库副本里写数据的测试必须自己收尾。）
  for (const qid of [...applyRes.body.ids, ...noPaperApply.body.ids]) {
    await send('DELETE', `/api/questions/${qid}`)
  }
  const unassignedAfterCleanup = await get('/api/questions?scope=unassigned&limit=1')
  assert(
    unassignedAfterCleanup.body.scope.total === 18,
    '8-22 清理后未关联恢复 18（后续断言不受本节污染）',
    unassignedAfterCleanup.body.scope.total,
  )

  // =========================================================================
  console.log('\n[R61] §7 重挂载与失效边清理')
  // =========================================================================
  const relinkDry = await send('POST', '/api/questions/relink', {})
  assert(relinkDry.status === 200, '5-1 relink 干跑 200', relinkDry.status)
  assert(relinkDry.body.targets === 18, '5-2 找到 18 道待重挂', relinkDry.body.targets)
  assert(relinkDry.body.dry_run === true, '5-3 默认 dry_run = true')
  assert(
    relinkDry.body.items.length === relinkDry.body.targets,
    '5-4 每条目标都有结果（不静默丢题）',
    { targets: relinkDry.body.targets, items: relinkDry.body.items.length },
  )
  // 干跑不写库
  const afterDry = await get('/api/questions?scope=unassigned&limit=1')
  assert(afterDry.body.scope.total === 18, '5-5 干跑后未关联仍是 18（没写库）', afterDry.body.scope.total)

  // 无 LLM key 时 relink 应报错而不是假装成功
  // （这里只断言「要么成功、要么是 502/400 带原因」，不能是 200 + targets>0 + linked 0 的静默失败）
  assert(
    relinkDry.body.linked + relinkDry.body.no_candidate + relinkDry.body.failed ===
      relinkDry.body.targets,
    '5-6 三种结局之和 = 目标数（账平）',
    {
      linked: relinkDry.body.linked,
      no_candidate: relinkDry.body.no_candidate,
      failed: relinkDry.body.failed,
      targets: relinkDry.body.targets,
    },
  )

  // prune 默认干跑
  const pruneDry = await send('POST', '/api/questions/prune-stale-links', {})
  assert(pruneDry.body.dry_run === true, '5-7 prune 默认干跑')
  assert(pruneDry.body.edges === 6, '5-8 报告 6 条失效边（活题口径）', pruneDry.body.edges)
  const pruneDry2 = await send('POST', '/api/questions/prune-stale-links', {})
  assert(pruneDry2.body.edges === 6, '5-9 反复干跑稳定（没写库）', pruneDry2.body.edges)

  // 真删
  const pruned = await send('POST', '/api/questions/prune-stale-links', { dry_run: false })
  assert(pruned.body.dry_run === false, '5-10 显式 dry_run:false 才真删')
  assert(pruned.body.edges === 6, '5-11 删掉 6 条', pruned.body.edges)
  const prunedAgain = await send('POST', '/api/questions/prune-stale-links', {})
  assert(prunedAgain.body.edges === 0, '5-12 删完为 0', prunedAgain.body.edges)
  // 删失效边后，那 6 道题仍是「未关联」（本来就活关联为 0）
  const afterPrune = await get('/api/questions?scope=unassigned&limit=1')
  assert(afterPrune.body.scope.total === 18, '5-13 删失效边不改变「未关联」计数', afterPrune.body.scope.total)
} finally {
  await close()
  try {
    rmSync(dst, { force: true })
    for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
  } catch {
    /* Windows 句柄延迟，无害 */
  }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
