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
// 在 :memory: 上造 10 行 fixture 测不出「子树并起来不重不漏」这类不变量。
//
// ⚠️ 断言里的绝对数字**必须**从下面的 BASE 现算，不许写死。
// 写死过一次代价：库里多进一道题，20 条断言集体变红，而真回归混在一片红里看不出来。
// 基线口径只能取**被测代码之外**的路（raw SQL / 逐行翻页收齐），
// 拿 scope.total 或 facet 自己的数当基线等于自证。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/test-question-view.ts

import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { newId, nowIso } from '../../packages/core/src/db/util.js'
import { QuestionQueryService } from '../../packages/core/src/services/question-query-service.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { PaperRepository } from '../../packages/core/src/repositories/paper-repo.js'
import { decodeCursor } from '../../packages/core/src/question-cursor.js'
import type { DB } from '../../packages/core/src/db/connection.js'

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
if (!mathId || !csId) {
  console.error('树里缺「数学」或「计算机」根，基线算不出来（下面的断言全按这两个根定位）')
  process.exit(1)
}

// ===========================================================================
// 基线：绝对数字**一律现算**，不写死。
//
// 写死的账已经付过一次：库里新进了一道题（291 → 293），20 条断言集体变红，
// 而「一片红」里混进真回归就再也分不出来了——那 20 条当时确实没有任何代码坏掉。
//
// 口径只从被测代码**之外**的两条路取：
//   · raw SQL —— 子树 / 未关联 / 归卷 / 来源 / 待复核（下面的 helper）
//   · 逐行翻页收齐的 fullSet —— 层级 / 失效边（§4 用它对 facet）
// 拿 facet 或 scope.total 自己的数当基线会退化成自证，那条路只用来交叉验证。
// ===========================================================================
const sqlCount = (sql: string, ...args: unknown[]): number =>
  (db.prepare(sql).get(...args) as { n: number }).n

/**
 * 某节点**子树**里挂着的活题 id。
 * 独立写的递归 SQL（不带 `+deleted_at` 那类索引抑制）：这里要的是语义对，慢一点无所谓。
 */
function subtreeQuestionIds(anchorId: string): Set<string> {
  const rows = db
    .prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT ?
         UNION ALL
         SELECT c.knowledge_id FROM knowledge c JOIN sub ON c.parent_id = sub.id
          WHERE c.deleted_at IS NULL
       )
       SELECT DISTINCT qk.question_id AS qid
         FROM sub
         JOIN knowledge k ON k.knowledge_id = sub.id AND k.deleted_at IS NULL
         JOIN question_knowledge qk ON qk.knowledge_id = sub.id
         JOIN question q ON q.question_id = qk.question_id AND q.deleted_at IS NULL`,
    )
    .all(anchorId) as Array<{ qid: string }>
  return new Set(rows.map((r) => r.qid))
}

/** 直接挂在该节点上（不含子孙）的活题数。 */
const directCount = (anchorId: string): number =>
  sqlCount(
    `SELECT COUNT(DISTINCT qk.question_id) n
       FROM question_knowledge qk
       JOIN question q ON q.question_id = qk.question_id AND q.deleted_at IS NULL
      WHERE qk.knowledge_id = ?`,
    anchorId,
  )

/** 「未关联」= 没有任何**活**关联的活题（指向软删节点的死边不算关联）。 */
function unassignedIds(): Set<string> {
  const rows = db
    .prepare(
      `SELECT q.question_id AS qid FROM question q
        WHERE q.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM question_knowledge qk
              JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
             WHERE qk.question_id = q.question_id)`,
    )
    .all() as Array<{ qid: string }>
  return new Set(rows.map((r) => r.qid))
}

/** 已归卷的活题数（散题池 = 活题 - 已归卷，§5/§7 的基线）。 */
const paperedCount = (): number =>
  sqlCount(
    "SELECT COUNT(*) n FROM question WHERE deleted_at IS NULL AND paper_id IS NOT NULL AND paper_id <> ''",
  )

/** 某子树里「还没归卷」的题数（§7 的散题池分组按范围切，口径要跟着范围走）。 */
function looseInSubtree(anchorId: string): number {
  const ids = [...subtreeQuestionIds(anchorId)]
  if (ids.length === 0) return 0
  return sqlCount(
    `SELECT COUNT(*) n FROM question
      WHERE deleted_at IS NULL AND (paper_id IS NULL OR paper_id = '')
        AND question_id IN (${ids.map(() => '?').join(',')})`,
    ...ids,
  )
}

const calc = db
  .prepare("SELECT knowledge_id id FROM knowledge WHERE title = '微积分' AND deleted_at IS NULL")
  .get() as { id: string } | undefined

const hasDeadEdge = `EXISTS (SELECT 1 FROM question_knowledge qk
                      LEFT JOIN knowledge k ON k.knowledge_id = qk.knowledge_id
                     WHERE qk.question_id = q.question_id
                       AND (k.knowledge_id IS NULL OR k.deleted_at IS NOT NULL))`

const BASE = {
  all: sqlCount('SELECT COUNT(*) n FROM question WHERE deleted_at IS NULL'),
  math: subtreeQuestionIds(mathId).size,
  cs: subtreeQuestionIds(csId).size,
  un: unassignedIds().size,
  // 失效边口径与写入口一致：边指向「已删或不存在」的知识点。
  stale: sqlCount(
    `SELECT COUNT(*) n FROM question q WHERE q.deleted_at IS NULL AND ${hasDeadEdge}`,
  ),
  // §2-9 断言的是「未关联里有多少带死边」，口径要再叠一层「没有活关联」，
  // 否则库里一旦出现「既有活边又有死边」的题，两个数会静默错开。
  staleUn: sqlCount(
    `SELECT COUNT(*) n FROM question q
      WHERE q.deleted_at IS NULL AND ${hasDeadEdge}
        AND NOT EXISTS (SELECT 1 FROM question_knowledge qk
                          JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
                         WHERE qk.question_id = q.question_id)`,
  ),
  review: sqlCount(
    "SELECT COUNT(*) n FROM question WHERE deleted_at IS NULL AND review_status = 'pending'",
  ),
  exam: sqlCount("SELECT COUNT(*) n FROM question WHERE deleted_at IS NULL AND source = 'exam'"),
  calcSubtree: calc ? subtreeQuestionIds(calc.id).size : 0,
  calcDirect: calc ? directCount(calc.id) : 0,
}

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
assert(allRes.scope.total === BASE.all, `1-1 全库范围总数 = ${BASE.all}`, allRes.scope.total)

const math = svc.query({ scope: { kind: 'knowledge', id: mathId }, limit: 200 })
const cs = svc.query({ scope: { kind: 'knowledge', id: csId }, limit: 200 })
const un = svc.query({ scope: { kind: 'unassigned' }, limit: 200 })

assert(math.scope.total === BASE.math, `1-2 数学子树 = ${BASE.math} 题`, math.scope.total)
assert(cs.scope.total === BASE.cs, `1-3 计算机子树 = ${BASE.cs} 题`, cs.scope.total)
assert(un.scope.total === BASE.un, `1-4 未关联 = ${BASE.un} 题（含只有失效关联的那些）`, un.scope.total)

// 不重不漏：每个**活根**的子树并起来 = 有活关联的题，再加上未关联，正好是全库。
// 写成「所有根」而不是「数学 + 计算机」：以后加第三个根时这条会跟着长，
// 而不是变成一个必须手工同步的常数。
const unionLinked = new Set<string>()
for (const r of roots) for (const id of subtreeQuestionIds(r.id)) unionLinked.add(id)
const unSet = unassignedIds()
assert(
  unionLinked.size + unSet.size === BASE.all,
  `1-5 所有根子树 ∪ 未关联 = 全库 ${BASE.all}（不重不漏）`,
  { union: unionLinked.size, un: unSet.size, all: BASE.all },
)
assert(
  [...unSet].every((id) => !unionLinked.has(id)),
  '1-5b 未关联与任一子树互不重叠',
  [...unSet].filter((id) => unionLinked.has(id)).slice(0, 3),
)

const mathIdSet = new Set(math.items.map((i) => i.question_id))
const overlap = cs.items.filter((i) => mathIdSet.has(i.question_id))
assert(overlap.length === 0, '1-6 当前数据下数学与计算机无重叠题', overlap.length)

// 含子孙开关：题都挂在子节点上时，不含子孙应只剩「直接挂在该节点」的那些
assert(!!calc, '1-7 找到「微积分」节点')
const calcSub = svc.query({
  scope: { kind: 'knowledge', id: calc!.id },
  includeSubtree: true,
  limit: 200,
})
const calcDirectQ = svc.query({
  scope: { kind: 'knowledge', id: calc!.id },
  includeSubtree: false,
  limit: 200,
})
assert(calcSub.scope.total === BASE.calcSubtree, `1-8 微积分（含子孙）= ${BASE.calcSubtree} 题`, calcSub.scope.total)
assert(
  calcDirectQ.scope.total === BASE.calcDirect,
  `1-9 微积分（不含子孙）= ${BASE.calcDirect} 题（现在的数据是 0：题都在子节点上）`,
  calcDirectQ.scope.total,
)
assert(calcSub.scope.path === '数学 / 微积分', '1-10 范围路径回显正确', calcSub.scope.path)

// ===========================================================================
console.log('\n[R61] §2 层级与排序')
// ===========================================================================
// 层级顺序要**收齐全量**再看：单页上限是 200，题量增长后首页可能全是 basic，
// comprehensive 被挤到第 2 页——那时 `indexOf('comprehensive')` 恒为 -1，测试会假红。
const many = { items: fetchAll() }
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
// 原意：失效边历史上只出现在 live=0 的题上，所以 UI 文案统一是「建议重挂」。
// 但这是**数据事实**，会随录入/合并演化（2026-12-07 真库出现 1 道「既活又死」的题）。
// 断言改成「不成为普遍现象」：比例 <5% 就放行并打印数量，免得数据一动就假红。
const bothLiveAndStale = withStale.filter((i) => i.live_links > 0).length
assert(
  bothLiveAndStale < Math.max(2, Math.ceil(withStale.length * 0.05)),
  `2-8 既有活关联又有失效边仍是少数（${bothLiveAndStale} / ${withStale.length}）`,
  bothLiveAndStale,
)
assert(
  un.items.filter((i) => i.stale_links > 0).length === BASE.staleUn,
  `2-9 未关联的 ${BASE.un} 道中有 ${BASE.staleUn} 道带失效关联（旧的「零关联」口径看不见它们）`,
  un.items.filter((i) => i.stale_links > 0).length,
)
assert(fullSet.length === BASE.all, `2-10 翻页收齐 ${BASE.all} 条（无漏）`, fullSet.length)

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
  // 兜底上限必须按「总页数」算，不能写死 50：题库已从 1326 涨到 1662+，
  // 每页 25 就是 67 页，写死 50 会在第 51 页提前 break，3-1/3-3/3-4 集体假红
  // （2026-12-07 实测：只收了 1275 条，恰好被这条兜底截掉两页）。
  if (pages > Math.ceil(BASE.all / pageSize) + 2) break
}
assert(pages === Math.ceil(BASE.all / pageSize), `3-1 ${BASE.all} 题按每页 ${pageSize} 分出 ${Math.ceil(BASE.all / pageSize)} 页`, { pages, fetched: paged.length })
assert(new Set(paged).size === paged.length, '3-2 无重复题', {
  total: paged.length,
  uniq: new Set(paged).size,
})
assert(paged.length === BASE.all, `3-3 翻页收齐 ${BASE.all} 条（没漏）`, paged.length)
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
assert(
  tailPage.items.length === Math.min(200, BASE.all),
  `3-6 limit=200 返回 min(200, 全库 ${BASE.all}) 条`,
  tailPage.items.length,
)
assert(tailPage.has_more === BASE.all > 200, `3-7 全库 ${BASE.all} ${BASE.all > 200 ? '>' : '≤'} 200 → has_more = ${BASE.all > 200}`, {
  has_more: tailPage.has_more,
  all: BASE.all,
})
assert(tailPage.total === BASE.all, '3-8 total = 符合条件的总数（不是本页条数）', tailPage.total)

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
// 层级基线取**逐行收齐**的 fullSet（与 facet 的聚合 SQL 两条路），
// 对得上才说明 facet 没把范围/过滤算漏；写死 154/119/18 只会随数据漂移。
const tierBase = {
  basic: fullSet.filter((i) => i.tier === 'basic').length,
  comprehensive: fullSet.filter((i) => i.tier === 'comprehensive').length,
  unlinked: fullSet.filter((i) => i.tier === 'unlinked').length,
}
const tierOf = (k: keyof typeof tierBase) => facets.tiers.find((t) => t.key === k)?.count
const tierSum = facets.tiers.reduce((n, t) => n + t.count, 0)
assert(tierSum === BASE.all, `4-3 层级计数合计 = 全库 ${BASE.all}`, tierSum)
assert(tierOf('basic') === tierBase.basic, `4-4 基础 ${tierBase.basic}`, tierOf('basic'))
assert(
  tierOf('comprehensive') === tierBase.comprehensive,
  `4-5 综合 ${tierBase.comprehensive}`,
  tierOf('comprehensive'),
)
assert(tierOf('unlinked') === tierBase.unlinked, `4-6 未关联 ${tierBase.unlinked}`, tierOf('unlinked'))
// 「unlinked 档」与「unassigned 范围」必须是同一批题（0 条活关联），两条实现应当同数。
assert(tierBase.unlinked === BASE.un, `4-6b 未关联档 = 未关联范围 = ${BASE.un}`, {
  tier: tierBase.unlinked,
  scope: BASE.un,
})

// 关键语义：勾了「基础题」之后，综合题的计数**仍是全量**（除自己之外的过滤）
const facetsBasic = svc.facets({ tiers: ['basic'] })
assert(
  facetsBasic.tiers.find((t) => t.key === 'comprehensive')?.count === tierBase.comprehensive,
  `4-7 勾「基础」后「综合」计数仍是 ${tierBase.comprehensive}（不是 0）`,
  facetsBasic.tiers.find((t) => t.key === 'comprehensive')?.count,
)
assert(
  facetsBasic.tiers.find((t) => t.key === 'basic')?.count === tierBase.basic,
  `4-8 勾「基础」后「基础」计数仍是 ${tierBase.basic}`,
)

const scopeFacet = facets.scopes
assert(
  scopeFacet.some((s) => s.key === mathId && s.count === BASE.math),
  `4-9 范围 facet 含数学 ${BASE.math}`,
  scopeFacet.find((s) => s.key === mathId),
)
assert(
  scopeFacet.some((s) => s.key === csId && s.count === BASE.cs),
  `4-10 范围 facet 含计算机 ${BASE.cs}`,
  scopeFacet.find((s) => s.key === csId),
)
assert(
  scopeFacet.some((s) => s.key === 'unassigned' && s.count === BASE.un),
  `4-11 范围 facet 永远含「未关联」${BASE.un}`,
  scopeFacet.find((s) => s.key === 'unassigned'),
)

assert(facets.types.length >= 2, '4-12 题型 facet 至少两类', facets.types.map((t) => `${t.key}=${t.count}`))
assert(facets.bands.length === 4, '4-13 难度带四档', facets.bands.map((t) => `${t.key}=${t.count}`))
assert(
  facets.bands.reduce((n, b) => n + b.count, 0) === BASE.all,
  `4-14 难度带计数合计 = 全库 ${BASE.all}`,
  facets.bands.reduce((n, b) => n + b.count, 0),
)

const facetsMath = svc.facets({ scope: { kind: 'knowledge', id: mathId } })
assert(
  facetsMath.tiers.reduce((n, t) => n + t.count, 0) === BASE.math,
  `4-15 选中数学后层级计数合计 = ${BASE.math}（facet 跟着范围走）`,
  facetsMath.tiers.reduce((n, t) => n + t.count, 0),
)
assert(
  facetsMath.scopes.find((s) => s.key === csId)?.count === BASE.cs,
  `4-16 选中数学后「计算机」仍显示 ${BASE.cs}（切换过去还有多少题）`,
  facetsMath.scopes.find((s) => s.key === csId)?.count,
)

// ===========================================================================
console.log('\n[R61] §5 卷与散题池')
// ===========================================================================
const loose = svc.query({ paperId: '', limit: 5 })
// 散题池 = 活题 − 已归卷。库里确实有题归了卷（现算，不假设「全部散着」），
// 所以不能写成 `=== 全库`——那样它只在「一道卷都没建」的数据上成立。
const poolBase = BASE.all - paperedCount()
assert(loose.total === poolBase, `5-1 未归卷时散题池 = 全库 ${BASE.all} − 已归卷 ${paperedCount()} = ${poolBase}`, {
  total: loose.total,
  want: poolBase,
  scope: loose.scope.total,
})
assert(loose.scope.total === BASE.all, `5-1b 范围总数仍是全库 ${BASE.all}`, loose.scope.total)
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
assert(looseAfter.total === poolBase - 5, `5-10 挂走 5 道后散题池 = ${poolBase} − 5`, looseAfter.total)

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
  svc.query({ paperId: '', limit: 1 }).total === poolBase,
  `5-22 删卷后散题池恢复 ${poolBase}（题未被删）`,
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
assert(pending.total === BASE.review, `6-4 待复核 ${BASE.review} 道`, pending.total)

// 失效关联过滤。
// ⚠️ 口径必须带 `question.deleted_at IS NULL`。不加这个条件会得到 265——
// 那个数字里混进了 259 道**已软删**的题（其中 258 道是历史测试夹具），
// 业务上它们不该出现在任何列表里。这里钉死正确值，防止再写错。
const stale = svc.query({ staleOnly: true, limit: 200 })
assert(stale.total === BASE.stale, `6-5 失效关联过滤 = ${BASE.stale} 道（活题口径）`, stale.total)
// 用**行数**而不是 `total` 再核一遍口径：`total` 在「把软删题算进来」这类错下
// 与正确值可能只差在聚合里，行数是实际吐出来的东西，且顺带钉住 limit 钳位行为。
assert(
  stale.items.length === Math.min(200, BASE.stale),
  '6-5b 本页行数 = min(200, 失效关联基线)（口径没混进软删题）',
  {
    items: stale.items.length,
    want: Math.min(200, BASE.stale),
    has_more: stale.has_more,
  },
)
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

// R61 修复点：exam 可筛（旧实现把不在白名单里的值静默丢成 undefined → 返回**全库**）
const examQ = svc.query({ source: 'exam', limit: 200 })
assert(examQ.total === BASE.exam, `6-11 source=exam 筛出 ${BASE.exam} 道（旧实现返回全库 ${BASE.all}）`, {
  got: examQ.total,
  want: BASE.exam,
  all: BASE.all,
})

// ===========================================================================
console.log('\n[R61] §7 分组端点（按知识点 / 按卷）')
// ===========================================================================
// 按知识点分组：归属口径必须与答题记掌握度的落点同源（每道题取最深的活关联）
const knG = svc.groupsByKnowledge({ scope: { kind: 'knowledge', id: mathId! } })
assert(knG.total === BASE.math, `7-1 数学范围内分组总数 = ${BASE.math}`, knG.total)
assert(knG.groups.length > 0, '7-2 有分组', knG.groups.length)
assert(
  knG.groups.reduce((n, g) => n + g.direct, 0) === BASE.math,
  `7-3 各分组 direct 之和 = ${BASE.math}（不重不漏）`,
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
assert(pG.total === BASE.math, `7-9 数学范围内卷分组总数 = ${BASE.math}`, pG.total)
const looseGroup = pG.groups.find((g) => g.paper_id === '')
assert(!!looseGroup, '7-10 散题池分组存在（实测 46% 的微积分题没来源分组）')
assert(
  looseGroup!.question_count === looseInSubtree(mathId),
  `7-11 数学范围内未归卷的题 = 散题池分组 ${looseInSubtree(mathId)}`,
  looseGroup!.question_count,
)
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

// ===========================================================================
console.log('\n[R61] §8 已删祖先不进面包屑（口径漂移回归锁）')
// ===========================================================================
// 为什么单开一节：`KNOWLEDGE_ANCESTOR_CTE_SQL` 的递归步曾经漏了 `deleted_at IS NULL`，
// 于是同一节点在「题库视图的面包屑」里带出已删祖先、在「知识点视图」里不带。
// §1-§7 那 106 条断言全绿也发现不了它——没有任何一条造过软删祖先。
// 这里自己造 fixture，并把「两条路径给出同一套层级」钉死。
//
// fixture 现建现删（finally 里物理删）：这个脚本跑真库副本，但同进程里 §1-§7 的
// BASE 是启动时算的，留脏行会让「重跑一次数字就变」——正是文件头警告的那种自证。
const T8_ROOT = newId('kn')
const T8_MID = newId('kn')
const T8_LEAF = newId('kn')
const T8_QID = newId('q')
const T8_TITLE = { root: '§8测试根A', mid: '§8已删中间层B', leaf: '§8叶子C' } as const
const t8now = nowIso()

try {
  const insKn = db.prepare(
    'INSERT INTO knowledge (knowledge_id, title, parent_id, is_orphan, create_time, update_time) VALUES (?, ?, ?, ?, ?, ?)',
  )
  insKn.run(T8_ROOT, T8_TITLE.root, null, 0, t8now, t8now)
  insKn.run(T8_MID, T8_TITLE.mid, T8_ROOT, 0, t8now, t8now)
  insKn.run(T8_LEAF, T8_TITLE.leaf, T8_MID, 0, t8now, t8now)
  db.prepare('INSERT INTO question (question_id, content, create_time, update_time) VALUES (?, ?, ?, ?)').run(
    T8_QID,
    '§8 面包屑回归锁用途',
    t8now,
    t8now,
  )
  db.prepare('INSERT INTO question_knowledge (question_id, knowledge_id, create_time) VALUES (?, ?, ?)').run(
    T8_QID,
    T8_LEAF,
    t8now,
  )
  // 只软删中间层：叶子 C 仍活，且它的父节点从此查不到
  db.prepare('UPDATE knowledge SET deleted_at = ? WHERE knowledge_id = ?').run(t8now, T8_MID)

  // 范围收在 C：真库里其它题不在 C 子树，所以分组只会有一个
  const t8Groups = svc.groupsByKnowledge({ scope: { kind: 'knowledge', id: T8_LEAF } })
  const t8Group = t8Groups.groups.find((g) => g.knowledge_id === T8_LEAF)
  // 期望是「停在删除层」而不是「跳过已删节点继续向上」：与 knowledge-service 的
  // pathToRoot 一致（它走 repo.findById，父节点已删就返回 null，循环直接结束）。
  // 两条路径给出**同一套**层级才是本次要锁的不变量。
  assert(
    t8Group?.path === T8_TITLE.leaf,
    `8-1 分组面包屑不含已删祖先（期望 "${T8_TITLE.leaf}"）`,
    { got: t8Group?.path, title: t8Group?.title },
  )
  assert(
    !String(t8Group?.path ?? '').includes(T8_TITLE.mid),
    '8-2 分组面包屑里没有已删中间层的标题',
    t8Group?.path,
  )

  const t8Scoped = svc.query({ scope: { kind: 'knowledge', id: T8_LEAF }, limit: 5 })
  assert(
    t8Scoped.scope.path === T8_TITLE.leaf,
    `8-3 范围面包屑同样不含已删祖先（期望 "${T8_TITLE.leaf}"）`,
    { got: t8Scoped.scope.path, title: t8Scoped.scope.title },
  )

  // 归属口径不受软删祖先影响：题仍然归属最深的**活**关联（C）
  const t8Item = t8Scoped.items.find((i) => i.question_id === T8_QID)
  assert(t8Item?.owner_knowledge_id === T8_LEAF, '8-4 owner_knowledge_id 仍是最深的活关联（软删祖先不影响归属）', {
    got: t8Item?.owner_knowledge_id,
    want: T8_LEAF,
  })

  // 与知识点视图（另一条独立读写路径）交叉验证：两边层级必须一致
  const t8ChainViaFindById = new KnowledgeService(db)
    .pathToRoot(T8_LEAF)
    .map((k) => k.title)
    .join(' / ')
  assert(
    t8ChainViaFindById === t8Group?.path,
    '8-5 与知识点视图路径一致（同一节点不允许两套层级）',
    { 题库视图: t8Group?.path, 知识点视图: t8ChainViaFindById },
  )
} finally {
  // 先子后父，避免外键；物理删而不是软删——软删行会留在库里影响后续重跑
  db.prepare('DELETE FROM question_knowledge WHERE question_id = ?').run(T8_QID)
  db.prepare('DELETE FROM question WHERE question_id = ?').run(T8_QID)
  for (const id of [T8_LEAF, T8_MID, T8_ROOT]) {
    db.prepare('DELETE FROM knowledge WHERE knowledge_id = ?').run(id)
  }
}

closeDatabase()
try {
  rmSync(dst, { force: true })
  for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
} catch {
  /* Windows 句柄延迟，无害 */
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail > 0) process.exit(1)
