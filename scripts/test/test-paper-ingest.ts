// R61 录入建卷 测试（P3）
//
// 覆盖：
//   §1 PaperPlanner：建卷 / 复用（只认已确认）/ 预检卷转正 / 大题按顺序建
//   §2 applyQuestions 写卷归属：paper_order 按 part 分段、补录不撞号
//   §3 幂等：同一份材料导两次 → 一张卷、题不重复
//   §4 降级：没给 paper 上下文 → 全进散题池（老行为零回归）
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/test-paper-ingest.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { QuestionQueryService } from '../../packages/core/src/services/question-query-service.js'
import { PaperPlanner, makePaperOrder, PART_ORDER_STRIDE } from '../../packages/core/src/ingest/paper-plan.js'
import { applyQuestions } from '../../packages/core/src/ingest/apply.js'
import { applyUnifiedPlan, type UnifiedPlan } from '../../packages/core/src/ingest/unified.js'
import { PaperRepository } from '../../packages/core/src/repositories/paper-repo.js'
import {
  QuestionRepository,
  QuestionRevisionRepository,
} from '../../packages/core/src/repositories/question-repo.js'
import type { DB } from '../../packages/core/src/db/connection.js'
import type { ExtractedQuestion } from '../../packages/core/src/ingest/extract.js'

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

const db: DB = openDatabase(':memory:')
const planner = new PaperPlanner(db)
const paperRepo = new PaperRepository(db)
const view = new QuestionQueryService(db)
void new KnowledgeService(db)

/** 造一批题（模拟 exercise-sheet 切出来的结果）。 */
function mkQuestions(parts: string[], seed: string): ExtractedQuestion[] {
  const out: ExtractedQuestion[] = []
  for (const part of parts) {
    for (let i = 1; i <= 2; i++) {
      out.push({
        content: `${seed}-${part}-第${i}题的题干内容足够长以通过校验`,
        options: [],
        type: 'short',
        answer: '',
        answer_origin: 'missing',
        source_detail: `${seed} · ${part} 第 ${i} 题`,
        paper_part: part,
        question_no: String(i),
      })
    }
  }
  return out
}

// ===========================================================================
console.log('\n[R61-P3] §1 PaperPlanner')
// ===========================================================================
const ctx = planner.plan(
  { db, identityKey: 'hash-A', title: '2025 春季 微积分期末', kind: 'exam', year: 2025, term: '春季', subject: '微积分' },
  ['一、单项选择题', '二、解答题'],
)
assert(!!ctx, '1-1 建卷成功')
assert(ctx!.paper.title === '2025 春季 微积分期末', '1-2 卷标题正确', ctx!.paper.title)
assert(ctx!.paper.kind === 'exam', '1-3 kind 正确')
assert(ctx!.paper.year === 2025, '1-4 年份正确')
assert(ctx!.paper.confirmed === true, '1-5 默认已确认')
assert(ctx!.partByTitle.size === 2, '1-6 两个大题', [...ctx!.partByTitle.keys()])
assert(
  ctx!.partByTitle.get('一、单项选择题')!.sort_order === 0 &&
    ctx!.partByTitle.get('二、解答题')!.sort_order === 1,
  '1-7 大题 sort_order 按传入顺序（0/1）',
  [...ctx!.partByTitle.values()].map((p) => p.sort_order),
)

// 无 identityKey → 不建卷
assert(planner.plan({ db, title: '没 key' }, []) === null, '1-8 无 identityKey → 不建卷（散题池）')
assert(planner.plan({ db, identityKey: 'k', title: '   ' }, []) === null, '1-9 空标题 → 不建卷')

// 复用已确认的同源卷
const ctx2 = planner.plan({ db, identityKey: 'hash-A', title: '不该生效的新标题' }, ['三、证明题'])
assert(ctx2!.paper.paper_id === ctx!.paper.paper_id, '1-10 同 identityKey → 复用同一张卷')
assert(ctx2!.paper.title === '2025 春季 微积分期末', '1-11 复用时不改标题', ctx2!.paper.title)
assert(ctx2!.partByTitle.size === 1, '1-12 只建新传的大题')
assert(
  ctx2!.partByTitle.get('三、证明题')!.sort_order === 2,
  '1-13 新大题接在已有之后（sort_order=2），不抢占已有顺序',
  ctx2!.partByTitle.get('三、证明题')!.sort_order,
)
assert(paperRepo.findParts(ctx!.paper.paper_id).length === 3, '1-14 卷下共 3 个大题')

// 预检卷（未确认）→ 转正后复用
const draft = planner.plan({ db, identityKey: 'hash-B', title: '预检卷', confirmed: false }, [])
assert(!!draft, '1-15 预检也能建卷')
assert(draft!.paper.confirmed === false, '1-16 预检卷 confirmed=false')
// 未确认的卷不参与 findByIdentityKey
assert(
  paperRepo.findByIdentityKey('hash-B') === null,
  '1-17 未确认的卷不被 findByIdentityKey 命中（防 dry-run 占位）',
)
const promoted = planner.plan({ db, identityKey: 'hash-B', title: '正式卷' }, [])
assert(promoted!.paper.paper_id === draft!.paper.paper_id, '1-18 再次 plan 时复用那张预检卷（不建副本）')
assert(promoted!.paper.confirmed === true, '1-19 并把它标为已确认')
assert(promoted!.warnings.length > 0, '1-20 这件事要有 warning（不能静默）', promoted!.warnings)

// ===========================================================================
console.log('\n[R61-P3] §2 applyQuestions 写卷归属')
// ===========================================================================
const partA = ctx!.partByTitle.get('一、单项选择题')!
const partB = ctx!.partByTitle.get('二、解答题')!

const batch1 = mkQuestions(['一、单项选择题', '二、解答题'], 'A')
const r1 = applyQuestions(db, batch1, { paper: ctx! })
assert(r1.created === 4, '2-1 落库 4 题', r1.created)
assert(r1.paper_attached === 4, '2-2 4 题全归入卷', r1.paper_attached)
assert(r1.paper_id === ctx!.paper.paper_id, '2-3 回传卷 id')

const rows = db
  .prepare('SELECT question_id, paper_id, paper_part_id, paper_no, paper_order FROM question ORDER BY paper_order')
  .all() as Array<{
  question_id: string
  paper_id: string
  paper_part_id: string
  paper_no: string
  paper_order: number
}>
assert(rows.length === 4, '2-4 库里 4 行')
assert(rows.every((r) => r.paper_id === ctx!.paper.paper_id), '2-5 全部挂在卷上')
// 前两题在 partA、后两题在 partB（按计划顺序）
assert(
  rows[0]!.paper_part_id === partA.part_id && rows[1]!.paper_part_id === partA.part_id,
  '2-6 前两题在「一、单项选择题」',
  rows.map((r) => r.paper_part_id),
)
assert(
  rows[2]!.paper_part_id === partB.part_id && rows[3]!.paper_part_id === partB.part_id,
  '2-7 后两题在「二、解答题」',
)
// partA 的两题 order = 1,2；partB 的两题 order = 3,4（**连续递增，不按 part 重置**）
assert(
  JSON.stringify(rows.map((r) => r.paper_order)) === JSON.stringify([1, 2, 3, 4]),
  '2-8 paper_order 全卷连续递增 1,2,3,4（不是每个 part 各自从 1 开始）',
  rows.map((r) => r.paper_order),
)
assert(
  JSON.stringify(rows.map((r) => r.paper_no)) === JSON.stringify(['1', '2', '1', '2']),
  '2-9 paper_no 原样保留（两个 part 各有 1、2）',
  rows.map((r) => r.paper_no),
)
// 卷内顺序按 paper_order 升序取回
const inPaper = view.query({ paperId: ctx!.paper.paper_id, sort: 'paper_order', limit: 50 })
assert(inPaper.total === 4, '2-10 视图查到 4 题', inPaper.total)
assert(
  JSON.stringify(inPaper.items.map((i) => i.paper_order)) === JSON.stringify([1, 2, 3, 4]),
  '2-11 按卷面顺序返回',
)

// 补录：接在已有之后（不撞号）
const batch2 = mkQuestions(['一、单项选择题'], 'B')
const r2 = applyQuestions(db, batch2, { paper: ctx! })
assert(r2.created === 2, '2-12 补录 2 题', r2.created)
const rows2 = db
  .prepare('SELECT paper_order FROM question WHERE paper_id = ? ORDER BY paper_order')
  .all(ctx!.paper.paper_id) as Array<{ paper_order: number }>
assert(
  rows2.map((r) => r.paper_order).join(',') === '1,2,3,4,5,6',
  '2-13 补录的接在已有之后（1..6，不撞号）',
  rows2.map((r) => r.paper_order),
)
assert(rows2.length === 6, '2-14 卷内共 6 题')

// ===========================================================================
console.log('\n[R61-P3] §3 幂等：同一份材料导两次')
// ===========================================================================
// 同 identityKey 再 plan → 同一张卷；同题干再 apply → 指纹查重跳过
const ctxAgain = planner.plan({ db, identityKey: 'hash-A', title: 'x' }, ['一、单项选择题'])
assert(ctxAgain!.paper.paper_id === ctx!.paper.paper_id, '3-1 同 identityKey 复用同一张卷')
assert(paperRepo.findAll().length === 2, '3-2 库里共 2 张卷（hash-A 与 hash-B），没多建', paperRepo.findAll().length)

const dup = applyQuestions(db, batch1, { paper: ctxAgain! })
assert(dup.skipped === 4, '3-3 同一批题重导 → 全部跳过（指纹查重）', dup.skipped)
assert(dup.created === 0, '3-4 没有新建', dup.created)
assert(dup.paper_attached === 0, '3-5 跳过的题不写卷归属（不占号）', dup.paper_attached)
const rows3 = db
  .prepare('SELECT COUNT(*) AS n, MAX(paper_order) AS m FROM question WHERE paper_id = ?')
  .get(ctxAgain!.paper.paper_id) as { n: number; m: number }
assert(rows3.n === 6, '3-6 卷内仍是 6 题（没翻倍）', rows3.n)
assert(rows3.m === 6, '3-7 paper_order 最大值仍是 6（跳过的没占号）', rows3.m)

// ===========================================================================
console.log('\n[R61-P3] §4 降级：不给 paper → 散题池（零回归）')
// ===========================================================================
const noPaper = mkQuestions(['一、单项选择题'], 'C')
const r4 = applyQuestions(db, noPaper)
assert(r4.created === 2, '4-1 落库 2 题', r4.created)
assert(r4.paper_attached === 0, '4-2 paper_attached = 0')
assert(r4.paper_id === '', '4-3 paper_id 为空串（无卷）', r4.paper_id)
const loose = db
  .prepare("SELECT COUNT(*) AS n FROM question WHERE paper_id = ''")
  .get() as { n: number }
assert(loose.n === 2, '4-4 这 2 题在散题池', loose.n)
const looseView = view.query({ paperId: '', limit: 10 })
assert(looseView.total === 2, '4-5 视图散题池筛出 2 题', looseView.total)

// 大题标题不在预建列表里 → 仍挂卷，只是没有 part 归属（不踢出卷）
const oddPart: ExtractedQuestion[] = [
  {
    content: '题干里的大题标题不在预建列表里的情况测试内容',
    options: [],
    type: 'short',
    answer: '',
    answer_origin: 'missing',
    source_detail: 'x',
    paper_part: '五、附加题',
    question_no: '1',
  },
]
const r5 = applyQuestions(db, oddPart, { paper: ctxAgain! })
assert(r5.created === 1, '4-6 未知大题标题仍能落库', r5.created)
assert(r5.paper_attached === 1, '4-7 仍算挂进卷（不因大题对不上就踢出卷）', r5.paper_attached)
const oddRow = db
  .prepare("SELECT paper_id, paper_part_id FROM question WHERE content LIKE '题干里的大题标题%'")
  .get() as { paper_id: string; paper_part_id: string }
assert(oddRow.paper_id === ctxAgain!.paper.paper_id, '4-8 paper_id 正确')
assert(oddRow.paper_part_id === '', '4-9 part 归属为空（如实反映「没匹配上」）', oddRow.paper_part_id)

// ===========================================================================
console.log('\n[R61-P3] §5 applyUnifiedPlan：计划里的 BuiltQuestion 字段要翻成 ExtractedQuestion')
// ===========================================================================
// 这条守的是一个**静默失败**：`--from-plan` 落库时，计划里的题只有 `group`/`no`
// （BuiltQuestion 的命名），而 `applyQuestions` 读的是 `paper_part`/`question_no`。
// 原先只有「建计划」那条路径做了映射，「落库」那条没做，结果是：
// 卷建起来了、大题也建好了，但**每道题的 paper_part_id 全是空**，
// 而 apply.ts 对「大题匹配不上」是故意降级的（仍挂卷、无 part 归属），所以不报错。
const planPaper: UnifiedPlan = {
  parent_id: '',
  knowledge: { parent_path: '', items: [], ops: [], counts: { create: 0, update: 0, unchanged: 0, conflict: 0 }, cross_level: 0 } as unknown as UnifiedPlan['knowledge'],
  questions: [
    {
      exercise_path: '习题',
      attach_path: '',
      // 只给 group / no —— 模拟 JSON 里读回来的形态
      question: {
        no: '1',
        group: '一、单项选择题',
        content: '计划形态的题一（只带 group/no，模拟 --from-plan）',
        options: ['A', 'B', 'C', 'D'],
        type: 'single',
        answer: 'A',
        answer_origin: 'original',
        analysis: '',
        difficulty: 2,
        source_detail: 'x',
        needs_review: false,
        issues: [],
      },
    },
    {
      exercise_path: '习题',
      attach_path: '',
      question: {
        no: '1',
        group: '二、解答题',
        content: '计划形态的题二（只带 group/no，模拟 --from-plan）',
        options: [],
        type: 'short',
        answer: '略',
        answer_origin: 'original',
        analysis: '',
        difficulty: 2,
        source_detail: 'x',
        needs_review: false,
        issues: [],
      },
    },
  ],
  sheets: [],
  counts: { content: 0, exercise: 1, answer: 0, summary: 0 } as unknown as UnifiedPlan['counts'],
  warnings: [],
  failed_sections: [],
  stats: {
    knowledge_sections: 0,
    knowledge_nodes: 0,
    questions: 2,
    answers_missing: 0,
    needs_review: 0,
    aligned: 0,
  } as unknown as UnifiedPlan['stats'],
}

const planRes = applyUnifiedPlan(db, planPaper, {
  sourceHash: 'plan-shaped-fixture',
  paper: { title: '计划形态卷', kind: 'exam', confirmed: true },
})
assert(planRes.paper.attached === 2, '5-1 计划形态的题全部挂进卷', planRes.paper.attached)
const planRows = db
  .prepare(
    `SELECT q.paper_part_id, q.paper_no, p.title
     FROM question q LEFT JOIN paper_part p ON p.part_id = q.paper_part_id
     WHERE q.content LIKE '计划形态的题%' ORDER BY q.paper_order`,
  )
  .all() as Array<{ paper_part_id: string; paper_no: string; title: string | null }>
assert(planRows.length === 2, '5-2 两题都落库', planRows.length)
assert(
  planRows[0]!.title === '一、单项选择题' && planRows[1]!.title === '二、解答题',
  '5-3 group 被翻成 paper_part_id 并正确归属到大题（**原先这里是空**）',
  planRows.map((r) => r.title),
)
assert(
  planRows.map((r) => r.paper_no).join(',') === '1,1',
  '5-4 no 被翻成 paper_no，卷面题号原样保留（两个大题各从 1 开始）',
  planRows.map((r) => r.paper_no),
)

// ===========================================================================
console.log('\n[R61-P3] §6 makePaperOrder 编法')
// ===========================================================================
assert(makePaperOrder(0, 1) === 1, '6-1 第 0 大题第 1 题 → 1')
assert(makePaperOrder(0, 5) === 5, '6-2 第 0 大题第 5 题 → 5')
assert(makePaperOrder(1, 1) === PART_ORDER_STRIDE + 1, '6-3 第 1 大题第 1 题 → 10001（与第 0 大题不撞）')
assert(
  makePaperOrder(1, 1) > makePaperOrder(0, 9999),
  '6-4 第 1 大题的第 1 题 排在 第 0 大题的第 9999 题之后（分段正确）',
  { a: makePaperOrder(1, 1), b: makePaperOrder(0, 9999) },
)

// ===========================================================================
console.log('\n[R61-P3] §7 PaperRepository.attachQuestions（人工挂卷 / 退卷）')
// ===========================================================================
// 这段守的是「挂卷这一步必须可追溯」：attach 走 QuestionRepository.update，
// 才会留 revision 快照；原先 routes.ts 里的内联 UPDATE 不留，导致
// `GET /api/questions/:id/revisions` 看不到挂卷、rollback 也滚不回来。
const attachPaper = paperRepo.create({ title: '人工挂卷测试卷', kind: 'manual', confirmed: true })
const part1 = paperRepo.createPart({ paperId: attachPaper.paper_id, title: '一、选择题', sortOrder: 0 })
const part2 = paperRepo.createPart({ paperId: attachPaper.paper_id, title: '二、解答题', sortOrder: 1 })
const qRepo = new QuestionRepository(db)
const revRepo = new QuestionRevisionRepository(db)
const looseIds = Array.from(
  { length: 5 },
  (_v, i) => qRepo.create({ type: 'short', content: `人工挂卷第 ${i + 1} 题的题干内容足够长以通过校验` }).question_id,
)

const revBefore = revRepo.countByQuestion(looseIds[0]!)
const a1 = paperRepo.attachQuestions(attachPaper.paper_id, part1.part_id, looseIds.slice(0, 3))
assert(a1.attached === 3 && a1.missing.length === 0, '7-1 第一批 3 道挂上', a1)
const a2 = paperRepo.attachQuestions(attachPaper.paper_id, part2.part_id, looseIds.slice(3))
assert(a2.attached === 2 && a2.missing.length === 0, '7-2 第二批 2 道挂上（不同大题）', a2)

const orders = (
  db
    .prepare('SELECT paper_order FROM question WHERE paper_id = ? ORDER BY paper_order')
    .all(attachPaper.paper_id) as Array<{ paper_order: number }>
).map((r) => r.paper_order)
assert(
  JSON.stringify(orders) === JSON.stringify([1, 2, 3, 4, 5]),
  '7-3 paper_order 全卷连续 1..5（两批接续、跨大题不重置、无重复无跳号）',
  orders,
)

// 挂卷 +1 条 revision（内联 UPDATE 的旧实现这里是 +0）
assert(
  revRepo.countByQuestion(looseIds[0]!) === revBefore + 1,
  '7-4 挂卷留下 revision 快照（+1）',
  { before: revBefore, after: revRepo.countByQuestion(looseIds[0]!) },
)

// missing 里的 id 不能中断整批：前面一道有效题照样挂上
const a3 = paperRepo.attachQuestions(attachPaper.paper_id, part1.part_id, ['q-not-exist-xxx', looseIds[0]!])
assert(a3.attached === 1 && a3.missing.join(',') === 'q-not-exist-xxx', '7-5 不存在的 id 进 missing 且不中断整批', a3)

const detachRes = paperRepo.attachQuestions(attachPaper.paper_id, '', looseIds, { detach: true })
assert(detachRes.attached === 5 && detachRes.missing.length === 0, '7-6 退卷 5 道全成功', detachRes)
const cleared = db
  .prepare(
    `SELECT COUNT(*) AS n FROM question
      WHERE question_id IN (${looseIds.map(() => '?').join(',')})
        AND paper_id = '' AND paper_part_id = '' AND paper_no = '' AND paper_order = 0`,
  )
  .get(...looseIds) as { n: number }
assert(cleared.n === 5, '7-7 退卷把四列全清（paper_id/part_id/no 空串、order 0）', cleared.n)

// 7-8 回滚撤销挂卷：挂卷产生的那条 revision 存的是「挂卷前」快照，
// 回滚到它应当把题退回散题池（rollback 原先不套用 paper 四列，撤不回来）
const rbId = qRepo.create({ type: 'short', content: '回滚撤销挂卷验证用的题干内容足够长以通过校验' }).question_id
paperRepo.attachQuestions(attachPaper.paper_id, part1.part_id, [rbId])
const preAttachRev = qRepo.listRevisions(rbId)[0]! // 最新一条 = 挂卷前的快照
const rb = qRepo.rollback(rbId, preAttachRev.revision_id)!
assert(
  rb.paper_id === '' && rb.paper_part_id === '' && rb.paper_no === '' && rb.paper_order === 0,
  '7-8 回滚到挂卷前的快照 → 题退回散题池（四列全清）',
  { paper_id: rb.paper_id, paper_part_id: rb.paper_part_id, paper_no: rb.paper_no, paper_order: rb.paper_order },
)

// 7-9 老快照（v24 之前没有 paper 四列）回滚**不能**把题踢出卷。
// 这条才是条件式展开真正的护栏：改成无条件展开，undefined 会被落库成 ''
// （paper_order 归 0），等于「回滚一次内容编辑就把题移出卷」。
const legacyId = qRepo.create({ type: 'short', content: '老快照不清卷验证用的题干内容足够长以通过校验' }).question_id
paperRepo.attachQuestions(attachPaper.paper_id, part1.part_id, [legacyId])
const legacySnap: Record<string, unknown> = { ...qRepo.findById(legacyId)! }
for (const k of ['paper_id', 'paper_part_id', 'paper_no', 'paper_order']) delete legacySnap[k]
db.prepare(
  'INSERT INTO question_revision (revision_id, question_id, snapshot, change_note, create_time) VALUES (?, ?, ?, ?, ?)',
).run('qrev_legacy_no_paper_keys', legacyId, JSON.stringify(legacySnap), 'v23 老快照（无卷归属四列）', new Date().toISOString())
const kept = qRepo.rollback(legacyId, 'qrev_legacy_no_paper_keys')!
assert(
  kept.paper_id === attachPaper.paper_id && kept.paper_part_id === part1.part_id && kept.paper_order === 1,
  '7-9 回滚到 v24 前的老快照（无 paper 四键）→ 题仍在卷里，不被踢出',
  { paper_id: kept.paper_id, paper_part_id: kept.paper_part_id, paper_order: kept.paper_order },
)

closeDatabase()

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail > 0) process.exit(1)
