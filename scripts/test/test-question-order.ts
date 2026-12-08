// R61 题库视图地基 测试
//
// 覆盖三件事（对应方案 P0）：
//   ① `source` 筛选不再静默丢弃（`exam` 能筛、未知值报错而不是返回全库）；
//   ② `liveKnowledgeIds` —— 关联指向已软删知识点时不算「已有挂载」，
//      于是那些题能被重新挂载（这是「18 道未关联题」的根因之一）；
//   ③ `question-order` —— SQL 排序片段与 JS 比较器**逐位等价**。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/test-question-order.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { linkQuestions, applyLinks } from '../../packages/core/src/ingest/link.js'
import {
  compareQuestions,
  questionTier,
  questionOrderSql,
  TIER_RANK,
  type QuestionTier,
} from '../../packages/shared/src/question-order.js'
import type { DB } from '../../packages/core/src/db/connection.js'
import type { ChatFn } from '../../packages/core/src/ingest/extract.js'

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
const ks = new KnowledgeService(db)
const qs = new QuestionRepository(db)

// ===========================================================================
// §1 source 筛选：不再静默丢弃
// ===========================================================================
console.log('\n[R61] §1 source 筛选不再白名单丢弃')

const qAi = qs.create({ content: 'AI 抽出来的题', source: 'ai' })
const qManual = qs.create({ content: '手工录的题', source: 'manual' })
// 关键用例：库里真实存在的第三种来源（历史导入写的真题标记）。
// 旧实现里 `list({source:'exam'})` 的条件会被丢掉 → 返回全库。
const qExam = qs.create({ content: '真题卷里的题', source: 'exam' })

assert(qExam.source === 'exam', '1-1 exam 来源能落库（类型不再收窄）', qExam.source)
assert(
  qs.findById(qExam.question_id)?.source === 'exam',
  '1-2 读回时 exam 没有被归一成别的值',
  qs.findById(qExam.question_id)?.source,
)

const examOnly = qs.list({ source: 'exam' })
assert(examOnly.length === 1, '1-3 source=exam 只返回 1 道（旧实现返回全部 3 道）', examOnly.length)
assert(examOnly[0]?.question_id === qExam.question_id, '1-4 返回的确实是那道 exam 题')

const aiOnly = qs.list({ source: 'ai' })
assert(aiOnly.length === 1 && aiOnly[0]?.question_id === qAi.question_id, '1-5 source=ai 仍精确', aiOnly.length)

const all = qs.list()
assert(all.length === 3, '1-6 不传 source 时返回全部 3 道', all.length)

const bogus = qs.list({ source: 'no_such_source' })
assert(bogus.length === 0, '1-7 未知来源返回空集（不是静默返回全库）', bogus.length)

const available = qs.distinctSources()
assert(
  available.includes('ai') && available.includes('manual') && available.includes('exam'),
  '1-8 distinctSources 列出库里实际存在的三种取值',
  available,
)
assert(!available.includes('no_such_source'), '1-9 distinctSources 不含不存在的值')

// ===========================================================================
// §2 liveKnowledgeIds：失效关联不算「已有挂载」
// ===========================================================================
console.log('\n[R61] §2 失效关联（指向已删知识点）')

const parent = ks.create({ title: '计算机网络' })
const childA = ks.create({ title: '香农定理', parent_id: parent.knowledge_id })
const childB = ks.create({ title: '奈奎斯特定理', parent_id: parent.knowledge_id })

const qLinked = qs.create({
  content: '计算信道极限容量',
  relate_knowledge_ids: [childA.knowledge_id],
})
assert(qs.liveKnowledgeIds(qLinked.question_id).length === 1, '2-1 正常关联 → 1 条活关联')
assert(qs.findKnowledgeIds(qLinked.question_id).length === 1, '2-2 原始读法也返回 1 条')
assert(qs.staleLinkCount(qLinked.question_id) === 0, '2-3 无失效关联')

// 软删被关联的知识点：边**刻意保留**（可恢复），读路径必须过滤。
//
// ⚠️ 这里必须用**裸 SQL**，不能走 `ks.remove()`：服务层自 R61 起会在软删前把
// 「只挂本节点」的题改挂父节点（`planQuestionReassign` → `applyQuestionReassign`），
// 于是根本不产生失效边。失效边是**历史脏数据/异常路径**的形态（父节点也没了、
// 或旧版本直接改 deleted_at），R61 的读路径过滤针对的正是它。
// 用服务层软删会造成 2-4~2-12 全红——那是测试与实现脱节，不是回归（2026-12-07 实测）。
const softDeleteRaw = (id: string): void => {
  db.prepare('UPDATE knowledge SET deleted_at = ? WHERE knowledge_id = ?').run(new Date().toISOString(), id)
}

// 先验证服务层的新语义：软删叶子时，只挂它的题改挂到父，而不是留死边。
const qReassign = qs.create({ content: '奈奎斯特采样定理的适用条件', relate_knowledge_ids: [childB.knowledge_id] })
ks.remove(childB.knowledge_id)
assert(
  qs.liveKnowledgeIds(qReassign.question_id).join() === parent.knowledge_id,
  '2-0a 服务层软删叶子 → 题自动改挂父节点（不留失效边）',
  qs.liveKnowledgeIds(qReassign.question_id),
)
assert(qs.staleLinkCount(qReassign.question_id) === 0, '2-0b 改挂后没有失效关联')

softDeleteRaw(childA.knowledge_id)
assert(qs.findKnowledgeIds(qLinked.question_id).length === 1, '2-4 裸软删后原始读法仍看到那条边（刻意保留）')
assert(qs.liveKnowledgeIds(qLinked.question_id).length === 0, '2-5 活关联归 0（这是修复核心）')
assert(qs.staleLinkCount(qLinked.question_id) === 1, '2-6 失效关联计数为 1')

const hydrated = qs.findById(qLinked.question_id)!
assert(
  hydrated.relate_knowledge_ids.length === 0,
  '2-7 hydrate 不再把死 id 返回给前端（图上不会渲染空节点）',
  hydrated.relate_knowledge_ids,
)

// `deepestKnowledgeId` 是答题记掌握度的落点：绝不能落在已删节点上
assert(
  qs.deepestKnowledgeId(qLinked.question_id) === undefined,
  '2-8 deepestKnowledgeId 不会选中已删节点（否则 recordAnswer 静默不生效）',
  qs.deepestKnowledgeId(qLinked.question_id),
)

// 恢复知识点 → 边自动复活（这就是「保边不删」的价值）
db.prepare('UPDATE knowledge SET deleted_at = NULL WHERE knowledge_id = ?').run(childA.knowledge_id)
assert(qs.liveKnowledgeIds(qLinked.question_id).length === 1, '2-9 恢复知识点后关联自动复活')
assert(qs.staleLinkCount(qLinked.question_id) === 0, '2-10 失效计数归 0')
assert(
  qs.deepestKnowledgeId(qLinked.question_id) === childA.knowledge_id,
  '2-11 恢复后 deepestKnowledgeId 正确指向它',
)

// 再次裸软删，准备挂载测试（同样不能走服务层，否则会被改挂到父）
softDeleteRaw(childA.knowledge_id)
assert(qs.liveKnowledgeIds(qLinked.question_id).length === 0, '2-12 再次软删后活关联归 0')

// ===========================================================================
// §3 挂载：失效边不再导致「永久跳过」
// ===========================================================================
console.log('\n[R61] §3 linkQuestions 对失效关联的题不再永久跳过')

// 挂载要有一个**活**候选节点：上面 childA/childB 都被软删了，只剩父节点时
// outline 里没有叶子可挂，模型给的 K2 会因「不存在」被丢弃（实测）。
const childC = ks.create({ title: '香农定理（重新录入）', parent_id: parent.knowledge_id })

// 假模型：固定给「香农定理」这个节点（树里的 K 编号由 buildKnowledgeOutline 生成，
// 这里不依赖具体编号——只断言「有 picks」即可，编号正确性由 test-ingest 覆盖）。
const fakeChat: ChatFn = async () => ({
  content: JSON.stringify({ picks: [{ q: 1, nodes: [{ id: 'K2', confidence: 0.9, reason: '测试' }] }] }),
  finish_reason: 'stop',
  truncated: false,
})

const linkRes = await linkQuestions(
  db,
  [{ question_id: qLinked.question_id, content: '计算信道极限容量' }],
  { chat: fakeChat },
)
// 关键：旧实现在这里会给出「已有挂载，跳过」（因为死边占了位置），picks 为空。
assert(
  linkRes.decisions[0]!.note !== '已有挂载，跳过（--link-overwrite 可重挂）',
  '3-1 失效关联的题不再被当成「已有挂载」而跳过',
  linkRes.decisions[0]!.note,
)
assert(linkRes.stats.llm_calls === 1, '3-2 确实调用了模型（没被跳过）', linkRes.stats.llm_calls)
assert(linkRes.decisions[0]!.picks.length > 0, '3-3 拿到了挂载建议', linkRes.decisions[0]!.picks)

// 而**有活关联**的题仍然要跳过（这是原本就正确的保护，不能被改坏）
const writeBack = applyLinks(db, linkRes.decisions, () => qLinked.question_id, { source: 'ai' })
assert(writeBack.links > 0, '3-4 挂载边写进库', writeBack.links)
assert(qs.liveKnowledgeIds(qLinked.question_id).includes(childC.knowledge_id), '3-5 现在有活关联了（挂到重新录入的叶子）')

const second = await linkQuestions(
  db,
  [{ question_id: qLinked.question_id, content: '计算信道极限容量' }],
  { chat: fakeChat },
)
assert(
  second.decisions[0]!.note === '已有挂载，跳过（--link-overwrite 可重挂）',
  '3-6 有活关联的题仍被跳过（保护未被改坏）',
  second.decisions[0]!.note,
)
assert(second.stats.llm_calls === 0, '3-7 跳过时不花模型调用', second.stats.llm_calls)

// ===========================================================================
// §4 question-order：层级与比较器
// ===========================================================================
console.log('\n[R61] §4 排序层级')

assert(questionTier(0) === 'unlinked', '4-1 0 条关联 → 未关联')
assert(questionTier(1) === 'basic', '4-2 1 条关联 → 基础')
assert(questionTier(2) === 'comprehensive', '4-3 2 条关联 → 综合')
assert(questionTier(5) === 'comprehensive', '4-4 5 条关联 → 仍是综合')
assert(questionTier(-1) === 'unlinked', '4-5 负数防御性归未关联')

assert(TIER_RANK.basic < TIER_RANK.comprehensive, '4-6 基础排在综合之前')
assert(TIER_RANK.comprehensive < TIER_RANK.unlinked, '4-7 综合排在未关联之前（未关联最后）')

interface Row {
  id: string
  links: number
  difficulty: number
  paper_order?: number
  paper_no?: string
}

/** 把测试行转成比较器入参。 */
const mk = (r: Row) => ({
  question_id: r.id,
  live_links: r.links,
  tier: questionTier(r.links) as QuestionTier,
  difficulty: r.difficulty,
  paper_order: r.paper_order ?? 0,
  paper_no: r.paper_no ?? '',
})

const fixture: Row[] = [
  { id: 'q_comp5', links: 5, difficulty: 0.6 },
  { id: 'q_basic_hard', links: 1, difficulty: 0.3 },
  { id: 'q_unlinked', links: 0, difficulty: 0.9 },
  { id: 'q_comp2', links: 2, difficulty: 0.5 },
  { id: 'q_basic_easy', links: 1, difficulty: 0.9 },
  { id: 'q_comp3', links: 3, difficulty: 0.7 },
]

const sorted = [...fixture].sort((a, b) => compareQuestions(mk(a), mk(b)))
const order = sorted.map((r) => r.id)
assert(
  JSON.stringify(order) ===
    JSON.stringify(['q_basic_easy', 'q_basic_hard', 'q_comp2', 'q_comp3', 'q_comp5', 'q_unlinked']),
  '4-8 基础 → 综合(2→3→5) → 未关联，同档内先易后难',
  order,
)

// 卷面顺序：**同难度时**按 paper_order 升序（difficulty 是更高级的键）
const paperFixture: Row[] = [
  { id: 'q_p3', links: 1, difficulty: 0.6, paper_order: 3, paper_no: '3' },
  { id: 'q_p1', links: 1, difficulty: 0.6, paper_order: 1, paper_no: '1' },
  { id: 'q_p10', links: 1, difficulty: 0.6, paper_order: 10, paper_no: '10' },
  { id: 'q_p2', links: 1, difficulty: 0.6, paper_order: 2, paper_no: '2' },
]
const sortedPaper = [...paperFixture].sort((a, b) => compareQuestions(mk(a), mk(b))).map((r) => r.id)
assert(
  JSON.stringify(sortedPaper) === JSON.stringify(['q_p1', 'q_p2', 'q_p3', 'q_p10']),
  '4-9 同难度时按 paper_order 升序（10 排在 3 之后，因为它是整数键）',
  sortedPaper,
)

// paper_no 只做字符串兜底：**必须与 SQLite BINARY 一致**（`'10' < '2'`）。
// 若这里改用 localeCompare({numeric:true})，SQL 排序与 JS 排序会在同一批数据上分叉
// ——这正是本模块要消灭的漂移（5-3 就是钉它的）。
const noFixture: Row[] = [
  { id: 'q_no2', links: 1, difficulty: 0.6, paper_order: 1, paper_no: '2' },
  { id: 'q_no10', links: 1, difficulty: 0.6, paper_order: 1, paper_no: '10' },
]
const sortedNo = [...noFixture].sort((a, b) => compareQuestions(mk(a), mk(b))).map((r) => r.id)
assert(
  JSON.stringify(sortedNo) === JSON.stringify(['q_no10', 'q_no2']),
  '4-9b paper_no 用逐字节比较（与 SQLite BINARY 一致，不引入 numeric 分歧）',
  sortedNo,
)

// 全序严格确定：完全相同输入必得完全相同输出（分页稳定的前提）
const dupes: Row[] = [
  { id: 'q_b', links: 1, difficulty: 0.6 },
  { id: 'q_a', links: 1, difficulty: 0.6 },
  { id: 'q_c', links: 1, difficulty: 0.6 },
]
const d1 = [...dupes].sort((a, b) => compareQuestions(mk(a), mk(b))).map((r) => r.id)
const d2 = [...dupes].reverse().sort((a, b) => compareQuestions(mk(a), mk(b))).map((r) => r.id)
assert(JSON.stringify(d1) === JSON.stringify(d2), '4-10 末位 question_id 兜底 → 全序严格确定', [d1, d2])

// ===========================================================================
// §5 SQL 片段与 JS 比较器逐位等价
// ===========================================================================
console.log('\n[R61] §5 SQL 排序与 JS 比较器等价')

// 用「真 SQL」跑一遍 fixture，再与 JS 排序比对。
// 这是本测试最重要的一条：两处各写一份排序必然漂移，所以必须在数据上钉死。
db.exec(`
  CREATE TABLE IF NOT EXISTS _order_fixture (
    question_id TEXT PRIMARY KEY,
    live_links  INTEGER NOT NULL,
    difficulty  REAL NOT NULL,
    paper_order INTEGER NOT NULL DEFAULT 0,
    paper_no    TEXT NOT NULL DEFAULT '',
    create_time TEXT NOT NULL DEFAULT ''
  );
  DELETE FROM _order_fixture;
`)
const ins = db.prepare(
  'INSERT INTO _order_fixture (question_id, live_links, difficulty, paper_order, paper_no, create_time) VALUES (?, ?, ?, ?, ?, ?)',
)
for (const r of fixture) ins.run(r.id, r.links, r.difficulty, r.paper_order ?? 0, r.paper_no ?? '', '2026-01-01T00:00:00Z')

// 复用生产用的 ORDER BY 生成函数 + 生产用的 live CTE 契约。
// 测试表把 `live.n` 直接投影出来，模拟调用方的 `LEFT JOIN live`。
const sqlOrder = questionOrderSql('priority')
const sqlQuery = `
  WITH live AS (SELECT question_id, live_links AS n FROM _order_fixture)
  SELECT q.question_id FROM _order_fixture q
    LEFT JOIN live ON live.question_id = q.question_id
   ORDER BY ${sqlOrder}`
const sqlRows = db.prepare(sqlQuery).all() as Array<{ question_id: string }>
const sqlOrderIds = sqlRows.map((r) => r.question_id)
assert(
  JSON.stringify(sqlOrderIds) === JSON.stringify(order),
  '5-1 SQL ORDER BY 与 compareQuestions 给出完全相同的顺序',
  { sql: sqlOrderIds, js: order },
)

// 用**真库规模**的随机数据再验一次（含大量并列，考末位兜底）
const rnd: Row[] = []
for (let i = 0; i < 500; i++) {
  rnd.push({
    id: `r_${String(i).padStart(4, '0')}`,
    links: [0, 1, 1, 2, 2, 3, 5][i % 7]!,
    difficulty: [0.2, 0.5, 0.6, 0.6, 0.8][i % 5]!,
    paper_order: i % 3 === 0 ? 0 : (i % 17) + 1,
    paper_no: String((i % 17) + 1),
  })
}
db.prepare('DELETE FROM _order_fixture').run()
const insR = db.prepare(
  'INSERT INTO _order_fixture (question_id, live_links, difficulty, paper_order, paper_no, create_time) VALUES (?, ?, ?, ?, ?, ?)',
)
for (const r of rnd) insR.run(r.id, r.links, r.difficulty, r.paper_order ?? 0, r.paper_no ?? '', '2026-01-01T00:00:00Z')
const jsBig = [...rnd].sort((a, b) => compareQuestions(mk(a), mk(b))).map((r) => r.id)
const sqlBig = (
  db
    .prepare(
      `WITH live AS (SELECT question_id, live_links AS n FROM _order_fixture)
       SELECT q.question_id FROM _order_fixture q
         LEFT JOIN live ON live.question_id = q.question_id
        ORDER BY ${sqlOrder}`,
    )
    .all() as Array<{ question_id: string }>
).map((r) => r.question_id)
assert(jsBig.length === 500, '5-2 随机集 500 条全部参与排序', jsBig.length)
assert(
  JSON.stringify(sqlBig) === JSON.stringify(jsBig),
  '5-3 500 条含大量并列时 SQL 与 JS 仍逐位相同（末位兜底生效）',
  {
    firstDiff: sqlBig.findIndex((x, i) => x !== jsBig[i]),
  },
)

// 其余排序模式也要能生成合法 SQL（跑通即通过，防止拼错列名）
for (const mode of ['difficulty_desc', 'difficulty_asc', 'paper_order', 'recent', 'coverage_desc'] as const) {
  let ok = true
  try {
    db.prepare(
      `WITH live AS (SELECT question_id, live_links AS n FROM _order_fixture)
       SELECT q.question_id FROM _order_fixture q
         LEFT JOIN live ON live.question_id = q.question_id
        ORDER BY ${questionOrderSql(mode)}`,
    ).all()
  } catch (e) {
    ok = false
    console.error(`    ${mode}: ${(e as Error).message}`)
  }
  assert(ok, `5-4 sort=${mode} 生成可执行 SQL`)
}

closeDatabase()

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail > 0) process.exit(1)
