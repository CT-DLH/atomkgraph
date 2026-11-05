// R61 题目视图查询层 测试
//
// 覆盖（方案 P1）：
//   §1 范围语义：数学 / 计算机 / 未关联 三数不重不漏；子树的「含子孙」开关
//   §2 层级与排序：基础 → 综合（按关联数升序）→ 未关联；失效关联标记
//   §3 游标分页：keyset 与 OFFSET 结果一致、无重复无跳题、深分页
//   §4 Facets：计数在「除自己之外」的过滤条件上算（勾了基础题，综合题的计数仍在）
//   §5 卷：散题池 / 按卷过滤 / paper_part 分组 / 删卷退题
//   §6 其它过滤：关键词 / 完整性 / 难度 / 题型 / 来源
//
// 用**真库副本**跑：这些都是 SQL 语义与真实数据分布强相关的断言，
// 在 :memory: 上造 10 行 fixture 测不出「数学 68 / 计算机 205」这类不变量。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/test-question-view.ts

import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, closeDatabase } from '../packages/core/src/db/connection.js'
import { QuestionQueryService } from '../packages/core/src/services/question-query-service.js'
import { PaperRepository } from '../packages/core/src/repositories/paper-repo.js'
import { decodeCursor } from '../packages/core/src/question-cursor.js'
import type { DB } from '../packages/core/src/db/connection.js'

let pass = 0
let fail = 0
function assert(cond: boolean, label: string, detail?: unknown): void {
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
const dst = join(tmpdir(), `akg-qview-${Date.now()}.db`)
copyFileSync(src, dst)
for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext)

const db: DB = openDatabase(dst)
const svc = new QuestionQueryService(db)

// 先把「顶级根」找出来（断言里要按标题定位）
const roots = db
  .prepare(
    'SELECT knowledge_id id, title FROM knowledge WHERE parent_id IS NULL AND deleted_at IS NULL AND is_orphan = 0',
  )
  .all() as Array<{ id: string; title: string }>
const titleOf = new Map(roots.map((r) => [r.title, r.id]))
const mathId = titleOf.get('数学')
const csId = titleOf.get('计算机')

/** 按给定查询翻遍所有页，收齐全部行（分页上限 200，所以必须翻页）。 */
function fetchAll(q: Parameters<QuestionQueryService['query']>[0] = {}) {
  const rows: ReturnType<QuestionQueryService['query']>['items'] = []
  let c: string | null = null
  for (;;) {
    const r = svc.query({ ...q, limit: 200, ...(c ? { cursor: decodeCursor(c) } : {}) })
    rows.push(...r.items)
    if (!r.has_more || !r.next_cursor) break
    c = r.next_cursor
  }
  return rows
}

// ===========================================================================
console.log('\n[R61] §1 范围语义')
// ===========================================================================
const allRes = svc.query({ limit: 1 })
assert(allRes.scope.total === 291, '1-1 全库范围总数 = 291', allRes.scope.total)

const math = svc.query({ scope: { kind: 'knowledge', id: mathId! }, limit: 200 })
const cs = svc.query({ scope: { kind: 'knowledge', id: csId! }, limit: 200 })
const un = svc.query({ scope: { kind: 'unassigned' }, limit: 200 })

assert(math.scope.total === 68, '1-2 数学子树 = 68 题', math.scope.total)
assert(cs.scope.total === 205, '1-3 计算机子树 = 205 题', cs.scope.total)
assert(un.scope.total === 18, '1-4 未关联 = 18 题（12 零关联 + 6 只有失效关联）', un.scope.total)
assert(
  math.scope.total + cs.scope.total + un.scope.total === 291,
  '1-5 三数相加 = 291（不重不漏）',
  math.scope.total + cs.scope.total + un.scope.total,
)

const mathIds = new Set(math.items.map((i) => i.question_id))
const overlap = cs.items.filter((i) => mathIds.has(i.question_id))
assert(overlap.length === 0, '1-6 当前数据下数学与计算机无重叠题', overlap.length)

// 含子孙开关：微积分直接挂 0 题，不含子孙必须是 0
const calc = db
  .prepare("SELECT knowledge_id id FROM knowledge WHERE title = '微积分' AND deleted_at IS NULL")
  .get() as { id: string } | undefined
assert(!!calc, '1-7 找到「微积分」节点')
const calcSub = svc.query({
  scope: { kind: 'knowledge', id: calc!.id },
  includeSubtree: true,
  limit: 200,
})
const calcDirect = svc.query({
  scope: { kind: 'knowledge', id: calc!.id },
  includeSubtree: false,
  limit: 200,
})
assert(calcSub.scope.total === 67, '1-8 微积分（含子孙）= 67 题', calcSub.scope.total)
assert(
  calcDirect.scope.total === 0,
  '1-9 微积分（不含子孙）= 0 题（题都挂在子节点上）',
  calcDirect.scope.total,
)
assert(calcSub.scope.path === '数学 / 微积分', '1-10 范围路径回显正确', calcSub.scope.path)

// ===========================================================================
console.log('\n[R61] §2 层级与排序')
// ===========================================================================
const many = svc.query({ limit: 200 })
const tiersInOrder = many.items.map((i) => i.tier)
const firstComp = tiersInOrder.indexOf('comprehensive')
const lastBasic = tiersInOrder.lastIndexOf('basic')
const firstUnlinked = tiersInOrder.indexOf('unlinked')
assert(lastBasic >= 0 && firstComp === lastBasic + 1, '2-1 基础题全部排在综合题之前', {
  lastBasic,
  firstComp,
})
assert(firstUnlinked === -1 || firstComp < firstUnlinked, '2-2 综合题全部排在未关联之前', {
  firstComp,
  firstUnlinked,
})

const comps = many.items.filter((i) => i.tier === 'comprehensive')
let ascOk = true
for (let i = 1; i < comps.length; i++) {
  if (comps[i]!.live_links < comps[i - 1]!.live_links) ascOk = false
}
assert(ascOk, '2-3 综合题按关联知识点数升序（2点 → 3点 → …）', comps.map((c) => c.live_links).slice(0, 12))

assert(
  many.items.filter((i) => i.tier === 'basic').every((i) => i.live_links === 1),
  '2-4 基础题恰好 1 条活关联',
)
assert(
  many.items.filter((i) => i.tier === 'unlinked').every((i) => i.live_links === 0),
  '2-5 未关联题 0 条活关联',
)

// 失效关联标记。必须翻遍全库再找：实测「带失效边的题」全部是 live=0 的题，
// 而 live=0 排在**最后**（18 道）——只看前 200 条会一条都看不到，
// 那会得到一个假的「没有失效边」结论。
const fullSet = fetchAll()
const withStale = fullSet.filter((i) => i.stale_links > 0)
assert(withStale.length > 0, '2-6 有失效关联的题被标出来', withStale.length)
assert(
  withStale.every((i) => i.stale_links >= 1),
  '2-7 失效关联计数 ≥ 1',
)
// 实测事实：失效边只出现在 live=0 的题上。这条一旦变红，说明数据里出现了
// 「既有活关联又有失效边」的题，那时 UI 的提示文案要跟着改（现在是「建议重挂」）。
assert(
  withStale.every((i) => i.live_links === 0),
  '2-8 当前数据下失效边只出现在无活关联的题上',
  withStale.filter((i) => i.live_links > 0).length,
)
assert(
  un.items.filter((i) => i.stale_links > 0).length === 6,
  '2-9 未关联的 18 道中 6 道有失效关联（旧的零关联口径看不见它们）',
  un.items.filter((i) => i.stale_links > 0).length,
)
assert(fullSet.length === 291, '2-10 翻页收齐 291 条（无漏）', fullSet.length)

// ===========================================================================
console.log('\n[R61] §3 游标分页')
// ===========================================================================
const pageSize = 25
const paged: string[] = []
let cursor: string | null = null
let pages = 0
for (;;) {
  const r = svc.query({
    limit: pageSize,
    ...(cursor ? { cursor: decodeCursor(cursor) } : {}),
  })
  paged.push(...r.items.map((i) => i.question_id))
  pages++
  if (!r.has_more || !r.next_cursor) break
  cursor = r.next_cursor
  if (pages > 50) break
}
assert(pages === 12, '3-1 291 题按每页 25 分出 12 页', { pages, fetched: paged.length })
assert(new Set(paged).size === paged.length, '3-2 无重复题', {
  total: paged.length,
  uniq: new Set(paged).size,
})
assert(paged.length === 291, '3-3 翻页收齐 291 条（没漏）', paged.length)
assert(
  JSON.stringify(paged) === JSON.stringify(fullSet.map((i) => i.question_id)),
  '3-4 每页 25 与每页 200 得到的序列**完全一致**（分页大小不影响顺序）',
  {
    firstDiff: paged.findIndex((x, i) => x !== fullSet[i]?.question_id),
    pagedLen: paged.length,
    fullLen: fullSet.length,
  },
)

// OFFSET 与 keyset 一致性
const offs = svc.query({ limit: 25, offset: 50 })
const key = (() => {
  let c: string | null = null
  for (let i = 0; i < 2; i++) {
    const r = svc.query({ limit: 25, ...(c ? { cursor: decodeCursor(c) } : {}) })
    c = r.next_cursor
  }
  return svc.query({ limit: 25, cursor: decodeCursor(c) })
})()
assert(
  JSON.stringify(offs.items.map((i) => i.question_id)) ===
    JSON.stringify(key.items.map((i) => i.question_id)),
  '3-5 OFFSET=50 与 keyset 第 3 页一致（两套分页同源）',
)

const tailPage = svc.query({ limit: 200 })
assert(tailPage.items.length === 200, '3-6 limit=200 返回 200 条', tailPage.items.length)
assert(tailPage.has_more === true, '3-7 291 > 200 → has_more = true')
assert(tailPage.total === 291, '3-8 total = 符合条件的总数（不是本页条数）', tailPage.total)

const clamped = svc.query({ limit: 99999 })
assert(clamped.items.length <= 200, '3-9 limit 被钳到 200（防内存打满）', clamped.items.length)

assert(decodeCursor('not-a-cursor') === null, '3-10 非法游标解码为 null（调用方可回 400）')
assert(decodeCursor('') === null, '3-11 空游标为 null')
assert(decodeCursor(undefined) === null, '3-12 undefined 游标为 null')

// ===========================================================================
console.log('\n[R61] §4 Facets')
// ===========================================================================
const facets = svc.facets({})
assert(!!facets, '4-1 facets 可求')
assert(facets.tiers.length === 3, '4-2 层级 facet 三档', facets.tiers.map((t) => `${t.key}=${t.count}`))
const tierSum = facets.tiers.reduce((n, t) => n + t.count, 0)
assert(tierSum === 291, '4-3 层级计数合计 = 291', tierSum)
assert(
  facets.tiers.find((t) => t.key === 'basic')?.count === 154,
  '4-4 基础 154',
  facets.tiers.find((t) => t.key === 'basic')?.count,
)
assert(
  facets.tiers.find((t) => t.key === 'comprehensive')?.count === 119,
  '4-5 综合 119',
  facets.tiers.find((t) => t.key === 'comprehensive')?.count,
)
assert(
  facets.tiers.find((t) => t.key === 'unlinked')?.count === 18,
  '4-6 未关联 18',
  facets.tiers.find((t) => t.key === 'unlinked')?.count,
)

// 关键语义：勾了「基础题」之后，综合题的计数**仍是全量**（除自己之外的过滤）
const facetsBasic = svc.facets({ tiers: ['basic'] })
assert(
  facetsBasic.tiers.find((t) => t.key === 'comprehensive')?.count === 119,
  '4-7 勾「基础」后「综合」计数仍是 119（不是 0）',
  facetsBasic.tiers.find((t) => t.key === 'comprehensive')?.count,
)
assert(
  facetsBasic.tiers.find((t) => t.key === 'basic')?.count === 154,
  '4-8 勾「基础」后「基础」计数仍是 154',
)

const scopeFacet = facets.scopes
assert(
  scopeFacet.some((s) => s.key === mathId && s.count === 68),
  '4-9 范围 facet 含数学 68',
  scopeFacet.find((s) => s.key === mathId),
)
assert(
  scopeFacet.some((s) => s.key === csId && s.count === 205),
  '4-10 范围 facet 含计算机 205',
  scopeFacet.find((s) => s.key === csId),
)
assert(
  scopeFacet.some((s) => s.key === 'unassigned' && s.count === 18),
  '4-11 范围 facet 永远含「未关联」18',
  scopeFacet.find((s) => s.key === 'unassigned'),
)

assert(facets.types.length >= 2, '4-12 题型 facet 至少两类', facets.types.map((t) => `${t.key}=${t.count}`))
assert(facets.bands.length === 4, '4-13 难度带四档', facets.bands.map((t) => `${t.key}=${t.count}`))
assert(
  facets.bands.reduce((n, b) => n + b.count, 0) === 291,
  '4-14 难度带计数合计 = 291',
  facets.bands.reduce((n, b) => n + b.count, 0),
)

const facetsMath = svc.facets({ scope: { kind: 'knowledge', id: mathId! } })
assert(
  facetsMath.tiers.reduce((n, t) => n + t.count, 0) === 68,
  '4-15 选中数学后层级计数合计 = 68（facet 跟着范围走）',
  facetsMath.tiers.reduce((n, t) => n + t.count, 0),
)
assert(
  facetsMath.scopes.find((s) => s.key === csId)?.count === 205,
  '4-16 选中数学后「计算机」仍显示 205（切换过去还有多少题）',
  facetsMath.scopes.find((s) => s.key === csId)?.count,
)

// ===========================================================================
console.log('\n[R61] §5 卷与散题池')
// ===========================================================================
const loose = svc.query({ paperId: '', limit: 5 })
assert(loose.total === 291, '5-1 未归卷时散题池 = 全库 291', {
  total: loose.total,
  scope: loose.scope.total,
})
assert(
  loose.items.every((i) => i.paper === null),
  '5-2 散题池里的题 paper 字段为 null',
)

const paperRepo = new PaperRepository(db)
const paper = paperRepo.create({
  title: '2025 春季 微积分期末',
  kind: 'exam',
  year: 2025,
  term: '春季',
  subject: '微积分',
  totalScore: 100,
  durationMin: 120,
  identityKey: 'test-identity-key-0001',
  confirmed: true,
})
assert(paper.paper_id.startsWith('pp_'), '5-3 卷 id 前缀 pp_', paper.paper_id)

const part1 = paperRepo.ensurePart({
  paperId: paper.paper_id,
  title: '一、单项选择题',
  kind: 'choice',
  sortOrder: 0,
})
const part2 = paperRepo.ensurePart({
  paperId: paper.paper_id,
  title: '二、解答题',
  kind: 'solve',
  sortOrder: 1,
})
const part1Again = paperRepo.ensurePart({
  paperId: paper.paper_id,
  title: '一、单项选择题',
  kind: 'choice',
  sortOrder: 0,
})
assert(part1Again.part_id === part1.part_id, '5-4 ensurePart 同名幂等（不叠重复大题）')
assert(paperRepo.findParts(paper.paper_id).length === 2, '5-5 卷下两个大题')

const calcItems = calcSub.items.slice(0, 5)
const upd = db.prepare(
  'UPDATE question SET paper_id = ?, paper_part_id = ?, paper_no = ?, paper_order = ? WHERE question_id = ?',
)
calcItems.forEach((it, i) => {
  upd.run(paper.paper_id, i < 3 ? part1.part_id : part2.part_id, String(i + 1), i + 1, it.question_id)
})

const inPaper = svc.query({ paperId: paper.paper_id, limit: 50 })
assert(inPaper.items.length === 5, '5-6 卷内 5 题', inPaper.items.length)
assert(
  inPaper.items.every((i) => i.paper?.title === '2025 春季 微积分期末'),
  '5-7 卷信息正确回填',
)
assert(
  inPaper.items.every((i) => i.paper_part !== null),
  '5-8 大题信息正确回填',
)
const byPaperOrder = svc.query({ paperId: paper.paper_id, sort: 'paper_order', limit: 50 })
const noSeq = byPaperOrder.items.map((i) => i.paper_no)
assert(
  JSON.stringify(noSeq) === JSON.stringify(['1', '2', '3', '4', '5']),
  '5-9 sort=paper_order 按卷面题号序',
  noSeq,
)

const looseAfter = svc.query({ paperId: '', limit: 1 })
assert(looseAfter.total === 286, '5-10 挂走 5 道后散题池 = 286', looseAfter.total)

const part1Only = svc.query({ paperId: paper.paper_id, paperPartId: part1.part_id, limit: 50 })
assert(part1Only.items.length === 3, '5-11 按大题过滤 = 3 题', part1Only.items.length)

const detail = paperRepo.detail(paper.paper_id)
assert(detail?.question_count === 5, '5-12 卷详情题数 = 5', detail?.question_count)
assert(detail?.parts.length === 2, '5-13 卷详情含两个大题')
assert(
  detail?.parts[0]?.question_count === 3 && detail?.parts[1]?.question_count === 2,
  '5-14 各大题题数正确（3 / 2）',
  detail?.parts.map((p) => p.question_count),
)
// 「卷已不存在」的断言在上面已用 `detail === null` 钉过，这里再确认一次非空
assert(detail !== null, '5-14b 卷详情非空（供下方统计断言使用）')
const d = detail!
assert(
  d.basic_count + d.comprehensive_count + d.unlinked_count === 5,
  '5-15 卷内层级计数合计 = 5',
  [d.basic_count, d.comprehensive_count, d.unlinked_count],
)

const found = paperRepo.findByIdentityKey('test-identity-key-0001')
assert(found?.paper_id === paper.paper_id, '5-16 identity_key 命中已确认的卷')
assert(paperRepo.findByIdentityKey('no-such-key') === null, '5-17 未知 identity_key 返回 null')
const draftPaper = paperRepo.create({ title: '预检中的卷', identityKey: 'draft-key', confirmed: false })
assert(
  paperRepo.findByIdentityKey('draft-key') === null,
  '5-18 未确认的卷不参与 identity_key 复用（防 dry-run 占位）',
)
assert(
  paperRepo.findAllByIdentityKey('draft-key').length === 1,
  '5-19 但仍能用 findAllByIdentityKey 查到它（预检回显）',
  draftPaper.paper_id,
)

const removed = paperRepo.remove(paper.paper_id)
assert(removed.removed === true, '5-20 删卷成功')
assert(removed.detached_questions === 5, '5-21 退回散题池 5 道', removed.detached_questions)
assert(
  svc.query({ paperId: '', limit: 1 }).total === 291,
  '5-22 删卷后散题池恢复 291（题未被删）',
  svc.query({ paperId: '', limit: 1 }).total,
)
assert(paperRepo.detail(paper.paper_id) === null, '5-23 卷已不存在')

// ===========================================================================
console.log('\n[R61] §6 其它过滤')
// ===========================================================================
const kw = svc.query({ q: '积分', limit: 200 })
assert(kw.total > 0, '6-1 关键词「积分」有命中', kw.total)
assert(
  kw.items.every((i) => i.content.includes('积分') || i.summary.includes('积分')),
  '6-2 命中项确实含关键词',
)

const noAnswer = svc.query({ hasAnswer: false, limit: 200 })
const noAnsCount = db
  .prepare("SELECT COUNT(*) n FROM question WHERE deleted_at IS NULL AND TRIM(answer) = ''")
  .get() as { n: number }
assert(noAnswer.total === noAnsCount.n, '6-3 缺答案计数与库一致', {
  got: noAnswer.total,
  want: noAnsCount.n,
})

const pending = svc.query({ needsReview: true, limit: 50 })
assert(pending.total === 3, '6-4 待复核 3 道', pending.total)

// 失效关联过滤。
// ⚠️ 口径必须带 `question.deleted_at IS NULL`。不加这个条件会得到 265——
// 那个数字里混进了 259 道**已软删**的题（其中 258 道是历史测试夹具），
// 业务上它们不该出现在任何列表里。这里钉死正确值，防止再写错。
const stale = svc.query({ staleOnly: true, limit: 200 })
assert(stale.total === 6, '6-5 失效关联过滤 = 6 道（活题口径）', stale.total)
assert(
  stale.items.every((i) => i.stale_links > 0),
  '6-6 筛出的题都有失效关联',
)

const mathBasic = svc.query({
  scope: { kind: 'knowledge', id: mathId! },
  tiers: ['basic'],
  limit: 200,
})
assert(mathBasic.items.every((i) => i.tier === 'basic'), '6-7 范围+层级组合生效', mathBasic.items.length)
assert(
  mathBasic.items.every((i) => i.domains.some((d) => d.title === '数学')),
  '6-8 数学范围内的题 domains 含数学',
)

const hard = svc.query({ difficultyMax: 0.4, limit: 200 })
assert(
  hard.items.every((i) => i.difficulty <= 0.4),
  '6-9 难度区间过滤生效',
  hard.items.length,
)

const shorts = svc.query({ types: ['short'], limit: 200 })
assert(
  shorts.items.every((i) => i.type === 'short'),
  '6-10 题型过滤生效',
  shorts.items.length,
)

// R61 修复点：exam 可筛（旧实现条件被丢弃 → 返回全库 291）
const examQ = svc.query({ source: 'exam', limit: 200 })
assert(examQ.total === 24, '6-11 source=exam 筛出 24 道（旧实现返回全库）', examQ.total)

// ===========================================================================
console.log('\n[R61] §7 分组端点（按知识点 / 按卷）')
// ===========================================================================
// 按知识点分组：归属口径必须与答题记掌握度的落点同源（每道题取最深的活关联）
const knG = svc.groupsByKnowledge({ scope: { kind: 'knowledge', id: mathId! } })
assert(knG.total === 68, '7-1 数学范围内分组总数 = 68', knG.total)
assert(knG.groups.length > 0, '7-2 有分组', knG.groups.length)
assert(
  knG.groups.reduce((n, g) => n + g.direct, 0) === 68,
  '7-3 各分组 direct 之和 = 68（不重不漏）',
  knG.groups.reduce((n, g) => n + g.direct, 0),
)
// ⚠️ 关键断言：分组 id 必须是**知识点 id**（kn_ 开头），不能是题目 id（q_ 开头）。
// 这个 bug 在只有计数断言时不会暴露——写错过一次（select 了 qk.question_id），
// 症状是所有分组标题都显示成 `q_00bf…`，而计数完全正常。
assert(
  knG.groups.filter((g) => g.knowledge_id).every((g) => g.knowledge_id.startsWith('kn_')),
  '7-4 分组 id 是知识点 id（kn_ 前缀），不是题目 id',
  knG.groups.filter((g) => g.knowledge_id && !g.knowledge_id.startsWith('kn_')).map((g) => g.knowledge_id).slice(0, 3),
)
// 标题必须是真标题，不能是 id 回显
assert(
  knG.groups.filter((g) => g.knowledge_id).every((g) => g.title && !g.title.startsWith('kn_') && !g.title.startsWith('q_')),
  '7-5 分组标题是真标题（不是 id 占位）',
  knG.groups.filter((g) => g.knowledge_id).map((g) => g.title).slice(0, 3),
)
assert(
  knG.groups.every((g) => g.path.length > 0 || !g.knowledge_id),
  '7-6 每组带路径（UI 可显示面包屑）',
)
// 有题的分组在前（实测 994 节点里只有 328 个有题，不该平铺空节点）
assert(
  knG.groups.every((g) => g.direct > 0 || g.subtree > 0),
  '7-7 只返回有题的分组（不平铺空节点）',
  knG.groups.filter((g) => g.direct === 0 && g.subtree === 0).length,
)
// 分组里的层级分布合计 = 该组题数
assert(
  knG.groups.every((g) => g.tiers.basic + g.tiers.comprehensive + g.tiers.unlinked === g.direct),
  '7-8 每组层级分布合计 = 该组题数',
)

// 按卷分组：不设门槛 + 散题池永远出现
const pG = svc.groupsByPaper({ scope: { kind: 'knowledge', id: mathId! } })
assert(pG.total === 68, '7-9 数学范围内卷分组总数 = 68', pG.total)
const looseGroup = pG.groups.find((g) => g.paper_id === '')
assert(!!looseGroup, '7-10 散题池分组存在（实测 46% 的微积分题没来源分组）')
assert(looseGroup!.question_count === 68, '7-11 当前所有题都未归卷 → 散题池 68', looseGroup!.question_count)
assert(
  pG.groups[pG.groups.length - 1]!.paper_id === '',
  '7-12 散题池排在最后（卷在前）',
  pG.groups.map((g) => g.paper_id),
)

// 建卷挂题后，分组应出现真实卷
const pRepo = new PaperRepository(db)
const pg = pRepo.create({ title: '分组测试卷', kind: 'exam', year: 2030, confirmed: true })
const pgPart = pRepo.ensurePart({ paperId: pg.paper_id, title: '一、单选', sortOrder: 0 })
db.prepare(
  "UPDATE question SET paper_id = ?, paper_part_id = ?, paper_order = 1, paper_no = '1' WHERE question_id = ?",
).run(pg.paper_id, pgPart.part_id, calcSub.items[0]!.question_id)
const pG2 = svc.groupsByPaper({ scope: { kind: 'knowledge', id: mathId! } })
const realGroup = pG2.groups.find((g) => g.paper_id === pg.paper_id)
assert(!!realGroup, '7-13 挂进卷后出现该卷的分组')
assert(realGroup!.title === '分组测试卷', '7-14 卷标题正确', realGroup!.title)
assert(realGroup!.question_count === 1, '7-15 该卷 1 题（1 题也是卷，不设门槛）', realGroup!.question_count)
assert(realGroup!.parts.length === 1, '7-16 卷内大题分解带出', realGroup!.parts)
assert(realGroup!.parts[0]!.count === 1, '7-17 大题题数正确', realGroup!.parts[0])
assert(pG2.groups[0]!.paper_id === pg.paper_id, '7-18 有年份的卷排在散题池之前')
assert(pG2.groups[pG2.groups.length - 1]!.paper_id === '', '7-19 散题池仍在最后')
pRepo.remove(pg.paper_id)

closeDatabase()
try {
  rmSync(dst, { force: true })
  for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
} catch {
  /* Windows 句柄延迟，无害 */
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail > 0) process.exit(1)
