// R29「一题多问（sub_questions）」+ R41「按分折算判分」单元测试：归一纯函数 + Repository 往返
// + 版本/回滚 + 判分。
// 运行：npx tsx scripts/test-subquestions.ts
//
// 与 `apps/mcp/verify-r29-api.mjs`（HTTP + MCP 双层）的分工：
//   · 这里测**纯函数与 Repository 边界**——脏 JSON、旧快照、幂等这些端到端不好构造的取值细节；
//   · 那个测**传输层**——路由是否真转发、MCP schema 是否真把参数接住。
//
// 本模块的风险点（测试重点全部围绕它们）：
//   ① 归一**不能改写语义**：题干里的 `(1)` 不许自动拆（R23 的教训），只剔脏/去空/补默认；
//   ② `sub_questions` 是**整体替换**语义，且旧快照回滚**不能清空**现值（R25 踩过）；
//      `full_score`（R41）同理——`normalizeFullScore(undefined)` 会归 0，无条件展开等于清零；
//   ③ 判分必须走**小问级**、按分值折算（R41）：R29 时是「整题一律不判」，
//      而按母题 answer 比字母会把整段作答判错并记进 SM-2，掌握度被莫名拉低；
//   ④ 作答格式对不上时**退回「不判分」而不是「全判错」**——静默污染掌握度最难查。
//
// 防空转断言：凡 `every/some` 之前先断集合非空（本项目踩过多次）；分值/比例这类
// 「默认值恰好等于期望值」的地方，务必先把现值改成非默认值再断言，否则变异抓不到。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { SCHEMA_VERSION } from '../../packages/core/src/db/schema.js'
import type { DB } from '../../packages/core/src/db/connection.js'
import {
  gradeSubQuestions,
  KnowledgeService,
  QuizService,
  normalizeSubQuestions,
} from '../../packages/core/src/index.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'

let ok = 0
let bad = 0
function check(cond: unknown, msg: string, extra = ''): void {
  if (cond) {
    ok++
    console.log(`✅ ${msg}${extra ? `  -> ${extra}` : ''}`)
  } else {
    bad++
    console.log(`❌ ${msg}${extra ? `  -> ${extra}` : ''}`)
  }
}
const j = (v: unknown): string => JSON.stringify(v)

// ───────────────────────────────────────────────────────────────────────────
// A. normalizeSubQuestions：只做「剔脏 / 去空 / 补默认」，绝不改写语义
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[A] 归一纯函数')

check(j(normalizeSubQuestions(undefined)) === '[]', '[A1] undefined → []')
check(j(normalizeSubQuestions(null)) === '[]', '[A2] null → []')
check(j(normalizeSubQuestions(42)) === '[]', '[A3] 非数组 → []')
check(j(normalizeSubQuestions('{坏 JSON')) === '[]', '[A4] JSON 坏掉 → []（不让脏数据把整题渲染搞崩）')
check(j(normalizeSubQuestions('[]')) === '[]', '[A5] JSON 字符串形式的空数组 → []')

// 元素是字符串：AI 常把「只有提问内容」的小问直接写成字符串
const asStr = normalizeSubQuestions(['求 f(x) 的最小值', '  求 f\'(x)  '])
check(
  asStr.length === 2 && asStr[0]?.content === '求 f(x) 的最小值' && asStr[1]?.content === "求 f'(x)" && asStr[0]?.label === '',
  '[A6] 字符串元素 → 「无标号 + trim 后正文」的小问',
  j(asStr),
)

// 空 content 必须丢：一个没有提问的小问，留下的唯一效果是空壳
const withEmpty = normalizeSubQuestions([
  { label: '(1)', content: '真问题' },
  { label: '(2)', content: '   ' },
  { label: '(3)' },
  { label: '(4)', content: '' },
])
check(
  withEmpty.length === 1 && withEmpty[0]?.label === '(1)',
  '[A7] content 去空白后为空 → 丢弃（空壳小问没有存在意义）',
  j(withEmpty),
)

check(j(normalizeSubQuestions([null, 1, 'x', []])).includes('x'), '[A8] 非对象元素被丢弃、字符串仍被接住')
check(normalizeSubQuestions([null, 1, [], {}]).length === 0, '[A9] 全脏输入 → 空数组')

// type：**没写就不声明**。默认成 short 等于替调用方断言「这问不可判分」，
// 而实际可能是一道给了选项的单选题 —— 那是凭空改写语义。
const noType = normalizeSubQuestions([{ content: 'x' }])
check(noType[0] !== undefined && !('type' in noType[0]), '[A10] 未写 type → **不产生** type 键（不默认 short）', j(noType[0]))
const aliased = normalizeSubQuestions([{ content: 'x', type: 'multi_choice' }, { content: 'y', type: 'tf' }])
check(aliased[0]?.type === 'multiple' && aliased[1]?.type === 'judge', '[A11] 写了 type → 走 normalizeQuestionType 别名归一', j(aliased.map((s) => s.type)))

// options 复用母题同一套归一（剥 `A.` 前缀），两个入口不能各写一份
const optNorm = normalizeSubQuestions([
  { content: '选出正确的一项', type: 'single', options: ['A. 甲', 'B、乙', '(C) 丙', 'D）丁'] },
])
check(
  j(optNorm[0]?.options) === j(['甲', '乙', '丙', '丁']),
  '[A12] 小问选项剥前缀（与母题 normalizeOptions 同一套规则）',
  j(optNorm[0]?.options),
)
const noOpt = normalizeSubQuestions([{ content: 'x', options: [] }, { content: 'y', options: 'not-an-array' }])
check(noOpt.every((s) => !('options' in s)), '[A13] 空/非数组 options → 不产生 options 键', j(noOpt))

const emptyText = normalizeSubQuestions([{ content: 'x', answer: '   ', analysis: '' }])
check(
  emptyText[0] !== undefined && !('answer' in emptyText[0]) && !('analysis' in emptyText[0]),
  '[A14] answer/analysis 全空白 → 不产生键（存出来的 JSON 更小、往返稳定）',
  j(emptyText[0]),
)

const nested = normalizeSubQuestions([
  {
    content: 'x',
    analysis: '单解析',
    analyses: [
      { title: '解法一', content: '硬算' },
      { title: '', content: '  ' },
    ],
  },
])
check(
  nested[0]?.analyses?.length === 1 && nested[0]?.analyses?.[0]?.title === '解法一',
  '[A15] analyses 复用母题归一（脏元素被剔）+ 单解析**保留**（多解优先由读侧决定，写侧不删数据）',
  j(nested[0]),
)
check(
  !('analyses' in (normalizeSubQuestions([{ content: 'x', analyses: [] }])[0] ?? {})),
  '[A16] 空 analyses → 不产生键',
)

check(
  j(Object.keys(normalizeSubQuestions([{ content: 'x', 未知字段: 1, foo: 'bar' }])[0] ?? {}).sort()) ===
    j(['content', 'label']),
  '[A17] 未知键被丢弃',
)

// label 冲突：判据必须是**显示后的标签**（空 label 按位置补 (1)(2)…）。
// `['', '(1)']` 在界面上就是两个 (1) —— 只比原值会把这一组漏掉。
const conflict = normalizeSubQuestions([
  { content: 'a', label: '' },
  { content: 'b', label: '(1)' },
])
check(
  conflict[0]?.label === '(1)' && conflict[1]?.label === '(2)',
  '[A18] 空 label 与已写的 (1) 冲突 → 整组重编（判据是显示后的标签）',
  j(conflict.map((s) => s.label)),
)

const dupLabel = normalizeSubQuestions([
  { content: 'a', label: '①' },
  { content: 'b', label: '①' },
  { content: 'c', label: '②' },
])
check(
  j(dupLabel.map((s) => s.label)) === j(['(1)', '(2)', '(3)']),
  '[A19] 重复 label → 整组按顺序重编（只改冲突项会来回打架、不幂等）',
  j(dupLabel.map((s) => s.label)),
)

const keepLabel = normalizeSubQuestions([
  { content: 'a', label: '①' },
  { content: 'b', label: '②' },
])
check(
  j(keepLabel.map((s) => s.label)) === j(['①', '②']),
  '[A20] **无冲突的既有标号一个都不改**（AI 写的 ①② / I. 要原样保留，否则与题干交叉引用对不上）',
  j(keepLabel.map((s) => s.label)),
)

// 幂等：对已归一的数据再跑一次必须完全不变
const once = normalizeSubQuestions([
  { content: 'a', label: '(1)', type: 'single', options: ['A. 甲', 'B. 乙'], answer: 'A' },
  { content: 'b', label: '(2)', analyses: [{ title: 't', content: 'c' }] },
])
check(j(normalizeSubQuestions(once)) === j(once), '[A21] 幂等：归一两次 = 归一一次', j(normalizeSubQuestions(once)) === j(once) ? '' : j(once))

// **不做自动拆分**：题干里的 (1) 完全可能是普通编号或正文引用，自动拆不可逆（R23 教训）
const noSplit = normalizeSubQuestions([{ content: '已知 x=1，\n(1) 求 y\n(2) 求 z' }])
check(
  noSplit.length === 1 && noSplit[0]?.content.includes('(1) 求 y') && noSplit[0]?.content.includes('(2) 求 z'),
  '[A22] **不从题干里自动拆小问**（只接受显式结构化输入）',
  `长度 ${noSplit.length}`,
)

// ───────────────────────────────────────────────────────────────────────────
// B. Repository 往返：create / update / brief / md_check
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[B] Repository 往返')

const dir = mkdtempSync(join(tmpdir(), 'akg-r29-'))
const file = join(dir, 'q.db')
let db: DB | null = null

try {
  db = openDatabase(file)
  check((SCHEMA_VERSION as number) >= 19, '[B0] schema ≥ v19（骨架/变式列）', String(SCHEMA_VERSION))

  const repo = new QuestionRepository(db)
  const bigQuestion = [
    {
      label: '(1)',
      content: '求 f(x) 的最小值',
      type: 'short' as const,
      answer: '-1',
      analysis: '配方得 $(x-1)^2-1$',
    },
    {
      label: '(2)',
      content: '求 $f\'(x)$',
      type: 'short' as const,
      answer: '2x-2',
      analysis: '按幂函数求导',
    },
  ]
  const q = repo.create({
    type: 'short',
    content: '已知 $f(x)=x^2-2x$，完成下列各问：',
    sub_questions: bigQuestion,
  })
  check(q.sub_questions.length === 2, '[B1] create 落库并回带 2 个小问', String(q.sub_questions.length))

  // 重新开库读（经过 rowToQuestion，而不是内存里那个对象）
  db.close()
  db = openDatabase(file)
  const repo2 = new QuestionRepository(db)
  const readBack = repo2.findById(q.question_id)
  check(readBack !== null, '[B2] 重新开库能读到该题')
  check(
    readBack?.sub_questions.length === 2 &&
      readBack.sub_questions[0]?.answer === '-1' &&
      readBack.sub_questions[1]?.analysis === '按幂函数求导',
    '[B3] 小问往返一致（含嵌套的 answer/analysis）',
    j(readBack?.sub_questions.map((s) => [s.label, s.answer])),
  )
  check(
    readBack?.sub_questions[0]?.type === 'short',
    '[B4] 显式声明的小问题型往返保留',
    String(readBack?.sub_questions[0]?.type),
  )

  // update 是**整体替换**
  const replaced = repo2.update(q.question_id, {
    sub_questions: [{ label: '①', content: '只剩一问' }],
  })
  check(
    replaced?.sub_questions.length === 1 && replaced.sub_questions[0]?.content === '只剩一问',
    '[B5] update 是整体替换（传一个 → 只剩一个）',
    j(replaced?.sub_questions.map((s) => s.content)),
  )
  check(
    replaced?.sub_questions[0] !== undefined && !('type' in replaced.sub_questions[0]),
    '[B6] 替换后旧小问的 type 不残留',
  )

  // 不传 = 不动
  const untouched = repo2.update(q.question_id, { pitfall: '注意定义域' })
  check(
    untouched?.sub_questions.length === 1 && untouched.sub_questions[0]?.content === '只剩一问',
    '[B7] update 不传 sub_questions → 原值不动（PATCH 语义）',
    j(untouched?.sub_questions.map((s) => s.content)),
  )

  // 传 [] = 清空 → 退回普通单问题
  const cleared = repo2.update(q.question_id, { sub_questions: [] })
  check(cleared?.sub_questions.length === 0, '[B8] update 传 [] → 清空（退回普通单问题）')

  // 脏 JSON 从库里读：不能让整题渲染崩
  db.prepare('UPDATE question SET sub_questions = ? WHERE question_id = ?').run('{坏', q.question_id)
  check(repo2.findById(q.question_id)?.sub_questions.length === 0, '[B9] 库里的脏 JSON → 读成 []（不抛错）')

  db.prepare('UPDATE question SET sub_questions = ? WHERE question_id = ?').run(
    j([{ content: 'a', label: '(1)' }, { content: 'b', label: '(1)' }]),
    q.question_id,
  )
  check(
    j(repo2.findById(q.question_id)?.sub_questions.map((s) => s.label)) === j(['(1)', '(2)']),
    '[B10] 读路径同样过归一（脏 label 在读出时就被纠正）',
  )

  // brief：保留结构、砍长文本
  repo2.update(q.question_id, {
    sub_questions: [
      { label: '(1)', content: '很长的提问'.repeat(20), answer: '答案甲', analysis: '解析甲' },
      { label: '(2)', content: '短问题', answer: '答案乙' },
    ],
  })
  const briefs = repo2.list({ mode: 'summary' })
  const brief = briefs.find((x) => x.question_id === q.question_id)
  check(brief !== undefined, '[B11] 摘要列表能找到该题')
  check(
    brief?.sub_questions.length === 2,
    '[B12] 摘要**保留小问结构**（「这题其实是三个小问」是定位信息，不能整块清空）',
    String(brief?.sub_questions.length),
  )
  check(
    (brief?.sub_questions[0]?.content.length ?? 0) <= 41 && (brief?.sub_questions[0]?.content ?? '').endsWith('…'),
    '[B13] 摘要里小问正文截断到 40 字',
    String(brief?.sub_questions[0]?.content.length),
  )
  check(
    brief?.sub_questions.every((s) => !s.answer && !s.analysis && (s.analyses ?? []).length === 0) === true,
    '[B14] 摘要里小问的 answer/analysis/analyses 被清空（与母题同一口径）',
  )

  // md_check：小问正文里的坏公式必须报出来，且 field 精确到小问
  const bad = repo2.create({
    type: 'short',
    content: '公共题干',
    sub_questions: [
      { label: '(1)', content: '正常 $x^2$' },
      { label: '(2)', content: '坏公式 $\\frac{1}{$' },
      { label: '(3)', content: '选项里也坏', type: 'single', options: ['好的', '$\\sqrt{$'] },
    ],
  })
  check(bad.md_check !== undefined && bad.md_check.ok === false, '[B15] 小问里的坏公式 → md_check.ok = false')
  const subErrs = (bad.md_check?.errors ?? []).filter((e) => e.field?.startsWith('sub_questions['))
  check(subErrs.length > 0, '[B16] 错误被归到 sub_questions[*] 字段上', j(subErrs.map((e) => e.field)))
  check(
    subErrs.some((e) => e.field === 'sub_questions[1].content'),
    '[B17] field 精确到「第 2 个小问的正文」',
    j(subErrs.map((e) => e.field)),
  )
  check(
    subErrs.some((e) => e.field === 'sub_questions[2].options[1]'),
    '[B18] field 精确到「第 3 个小问的第 2 个选项」',
    j(subErrs.map((e) => e.field)),
  )

  // 只改非正文/非小问字段时不该带 md_check（省上下文，R28 既有约定）
  const bumpOnly = repo2.update(bad.question_id, { difficulty: 0.5 })
  check(bumpOnly !== null && bumpOnly.md_check === undefined, '[B19] 只改难度 → 不带 md_check（R28 既有约定）')

  // ─────────────────────────────────────────────────────────────────────────
  // C. 版本历史：快照含小问 + 回滚恢复 + **旧快照不清空现值**
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[C] 版本历史')

  const v = repo2.create({
    type: 'short',
    content: '版本题',
    sub_questions: [{ label: '(1)', content: '第一版小问', answer: '甲' }],
  })
  repo2.update(v.question_id, {
    sub_questions: [{ label: '(1)', content: '第二版小问', answer: '乙' }],
  })
  const revs = repo2.listRevisions(v.question_id)
  // 快照是「**改前**状态」：create 不产版本，一次 update 产 1 条。
  // 所以「改小问会不会进历史」不能靠条数>=2 判，要看**那一条里装的是旧小问**。
  check(revs.length === 1, '[C1] 一次 update 产生 1 条改前快照', `共 ${revs.length} 版`)

  const firstRev = revs[revs.length - 1]
  check(firstRev !== undefined, '[C2] 取到最早一版')
  const snap = JSON.parse(firstRev?.snapshot ?? '{}') as { sub_questions?: unknown }
  check(
    Array.isArray(snap.sub_questions) && (snap.sub_questions as Array<{ content: string }>)[0]?.content === '第一版小问',
    '[C3] 快照里含 sub_questions（否则回滚回不到小问）',
    j(snap.sub_questions),
  )

  const rolled = repo2.rollback(v.question_id, firstRev?.revision_id ?? '')
  check(
    rolled?.sub_questions[0]?.content === '第一版小问' && rolled.sub_questions[0]?.answer === '甲',
    '[C4] 回滚恢复小问（含嵌套的 answer）',
    j(rolled?.sub_questions),
  )

  // R25 的坑：回滚 patch **逐字段列举**，旧快照里没有的键会变成 undefined。
  // 如果用 `snap.x ?? []` 兜底，就会把现值清空 —— 必须条件式 spread。
  db.prepare('INSERT INTO question_revision (revision_id, question_id, snapshot, change_note, create_time) VALUES (?,?,?,?,?)').run(
    'qrev_legacy_no_subq',
    v.question_id,
    j({
      question_id: v.question_id,
      type: 'short',
      content: '旧快照正文',
      options: [],
      answer: '旧答案',
      analysis: '',
      summary: '',
      analyses: [],
      // 注意：**故意没有 sub_questions 键**，模拟 R29 之前的快照
      difficulty: 0.6,
      relate_knowledge_ids: [],
      diagnosis_hint: '',
      pitfall: '',
      review_status: 'new',
      content_hash: '',
      deleted_at: null,
      source: 'manual',
      source_detail: '',
      create_time: '2026-01-01T00:00:00.000Z',
      update_time: '2026-01-01T00:00:00.000Z',
    }),
    'legacy snapshot without sub_questions',
    '2026-01-01T00:00:00.000Z',
  )
  const beforeLegacy = repo2.findById(v.question_id)
  check((beforeLegacy?.sub_questions.length ?? 0) > 0, '[C5] 前置：回滚前确实有小问')
  // R41：把小问分值/母题满分写成非默认值，才能区分「旧快照没这个键」到底是
  // 「保留现值」还是「清零」——两个值都是 0 时，断言恒真且抓不到任何变异。
  repo2.update(v.question_id, { full_score: 12 })
  const afterLegacy = repo2.rollback(v.question_id, 'qrev_legacy_no_subq')
  check(afterLegacy?.content === '旧快照正文', '[C6] 旧快照回滚成功（正文已换成旧的）')
  check(
    (afterLegacy?.sub_questions.length ?? 0) > 0,
    '[C7] **旧快照没有 sub_questions 键 → 不清空现值**（R25 的坑：不能用 `?? []` 兜底）',
    j(afterLegacy?.sub_questions.map((s) => s.content)),
  )
  check(
    afterLegacy?.full_score === 12,
    '[C8] 旧快照没有 full_score 键 → **不清零现值**（同 R25 的坑，`normalizeFullScore(undefined)` 会归 0）',
    String(afterLegacy?.full_score),
  )

  // ─────────────────────────────────────────────────────────────────────────
  // D. 按分折算判分（R41）：纯函数层
  //
  // 用户口径（R41 三问中选定的）：
  //   · 只判客观小题 —— 主观小问既不计分、也不参与折算；
  //   · 比例阈值判定 —— 得分率 ≥ 0.6 算整题「对」，不是要求满分；
  //   · 没写分值 → 母题满分均分；母题也没写 → 每题 1 分。
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[D] 按分折算判分（纯函数）')

  /** 只为拿到 `SubQuestion` 的上下文类型——脚本不依赖 `@atomkgraph/shared` 的运行时解析。 */
  const subFixture = (subs: Parameters<typeof gradeSubQuestions>[0]): typeof subs => subs

  // 典型多问题：两问客观（3 + 2 分）+ 一问主观（5 分，主观小问不计分）
  const SCORED = subFixture([
    { label: '(1)', content: '单选', type: 'single', options: ['甲', '乙'], answer: 'A', score: 3 },
    { label: '(2)', content: '多选', type: 'multiple', options: ['丙', '丁'], answer: 'A', score: 2 },
    { label: '(3)', content: '证明', type: 'short', answer: '略', score: 5 },
  ])

  const g1 = gradeSubQuestions(SCORED, j({ '(1)': 'A', '(2)': 'A' }))
  check(
    g1.autoGradable && g1.correct === true,
    '[D1] 客观小问全对 → 整题判对',
    j({ earned: g1.earned, total: g1.total }),
  )
  check(g1.total === 5, '[D2] 主观小问的 5 分**不计入**满分（3+2，不是 10）', String(g1.total))
  check(g1.earned === 5 && g1.ratio === 1, '[D3] 实得 5/5、得分率 1')
  check(
    g1.subs[2]?.gradable === false && g1.subs[2]?.correct === null,
    '[D4] 主观小问明细 gradable=false / correct=null（「不判」≠「判错」）',
    j(g1.subs[2]),
  )

  // 3/5 = 0.6 恰好压线：阈值必须是 `>=` 而不是 `>`，否则「错一题不致命」的容错就没了
  const g2 = gradeSubQuestions(SCORED, j({ '(1)': 'A', '(2)': 'B' }))
  check(
    g2.earned === 3 && g2.correct === true,
    '[D5] 3/5 = 0.6 **恰好达线**算对（阈值是 ≥ 不是 >）',
    j({ earned: g2.earned, ratio: g2.ratio }),
  )

  const g3 = gradeSubQuestions(SCORED, j({ '(1)': 'B', '(2)': 'B' }))
  check(g3.earned === 0 && g3.correct === false, '[D6] 全错 → 整题判错')

  // 非结构化作答：退回「不可判分」，**不能**全判错（静默污染掌握度最难查）
  const g4 = gradeSubQuestions(SCORED, '(1) A\n(2) A')
  check(g4.autoGradable === false && g4.correct === null, '[D7] 非结构化作答 → 不判分（不是「全判错」）')
  check(g4.total === 5, '[D8] 不判分时仍给出满分与逐问明细（页面要显示「本题 5 分」）', String(g4.total))

  const g5 = gradeSubQuestions(
    subFixture([{ label: '(1)', content: '证明', type: 'short', answer: '略', score: 4 }]),
    j({ '(1)': '任意' }),
  )
  check(g5.autoGradable === false && g5.correct === null, '[D9] 全是主观小问 → 不判分（与简答题同待遇）')

  // 数组式作答（AI 偶尔这么写）：按下标对应
  const g6 = gradeSubQuestions(SCORED, j(['A', 'A']))
  check(g6.earned === 5 && g6.correct === true, '[D10] 数组式作答按下标对应')

  // 分值回退：母题满分均分 → 每题 1 分
  const NO_SCORE = subFixture([
    { label: '(1)', content: '甲', type: 'single', answer: 'A' },
    { label: '(2)', content: '乙', type: 'single', answer: 'B' },
  ])
  const g7 = gradeSubQuestions(NO_SCORE, j({ '(1)': 'A', '(2)': 'B' }), 9)
  check(
    g7.total === 9 && g7.subs[0]?.score === 4.5,
    '[D11] 母题 full_score=9、2 问 → 每题均分 4.5',
    j(g7.subs.map((s) => s.score)),
  )
  const g8 = gradeSubQuestions(NO_SCORE, j({ '(1)': 'A', '(2)': 'B' }))
  check(g8.total === 2, '[D12] 母题也没写 → 每题 1 分', String(g8.total))

  // 小问写了非法分值（0 / 负数）：当作没写、回退——一个 0 分小问会让满分虚低
  const g9 = gradeSubQuestions(
    subFixture([
      { label: '(1)', content: '甲', type: 'single', answer: 'A', score: 0 },
      { label: '(2)', content: '乙', type: 'single', answer: 'B', score: -3 },
    ]),
    j({ '(1)': 'A', '(2)': 'B' }),
  )
  check(g9.total === 2, '[D13] 小问 score 写 0/负数 → 丢弃并回退到每题 1 分', String(g9.total))

  // 判断题小问：没有选项也能判分（`isGradableSub` 刻意不看 options）
  const g10 = gradeSubQuestions(
    subFixture([{ label: '(1)', content: '判断', type: 'judge', answer: '正确', score: 2 }]),
    j({ '(1)': 'true' }),
  )
  check(g10.autoGradable === true && g10.correct === true, '[D14] 判断题小问无选项也能判分（「正确」与 true 归一）')

  // 小问没写 type 但给了 options → 推断单选（前端与后端都靠 subQuestionType）
  const g11 = gradeSubQuestions(
    subFixture([{ label: '(1)', content: '甲', options: ['甲', '乙'], answer: 'B' }]),
    j({ '(1)': 'B' }),
  )
  check(g11.autoGradable === true && g11.correct === true, '[D15] 小问没写 type 但有 options → 按单选判分')

  // 自定义标号：判分必须按**显示标号**对齐，否则页面上填了却说「找不到作答」
  const g12 = gradeSubQuestions(
    subFixture([{ label: '①', content: '甲', type: 'single', answer: 'A', score: 2 }]),
    j({ '①': 'A' }),
  )
  check(g12.correct === true, '[D16] 按显示标号（①）对齐作答')
  const g13 = gradeSubQuestions(
    subFixture([{ label: '', content: '甲', type: 'single', answer: 'A' }]),
    j({ '(1)': 'A' }),
  )
  check(g13.correct === true, '[D17] 空标号 → 按位置补 (1)（渲染/提交/判分共用 subDisplayLabel）')

  // ─────────────────────────────────────────────────────────────────────────
  // E. 端到端：QuizService + DB（判分结果要真的落库、真的进 SM-2）
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[E] 一题多问判分：端到端')

  const ks = new KnowledgeService(db)
  const quiz = new QuizService(db)
  const k = ks.create({ title: 'R41 按分判分', knowledge_type: 'mechanism' })

  // 关键构造：母题本身是 **single**。若判分口径退回母题，会拿 'A' 跟整段 JSON 比 → 永远判错。
  const multi = repo2.create({
    type: 'single',
    content: '已知 $f(x)=x^2-2x$，完成下列各问：',
    options: ['甲', '乙'],
    answer: 'A',
    relate_knowledge_ids: [k.knowledge_id],
    sub_questions: [
      { label: '(1)', content: '最小值是', type: 'single', options: ['-1', '0'], answer: 'A', score: 6 },
      { label: '(2)', content: '导数等于', type: 'multiple', options: ['$2x-2$', '$2x$'], answer: 'A', score: 4 },
      { label: '(3)', content: '说明取到最小值的理由（主观）', type: 'short' },
    ],
  })

  const rA = quiz.submitAnswer(multi.question_id, j({ '(1)': 'A', '(2)': 'A' }))
  check(rA !== null, '[E1] 一题多问可作答')
  check(rA?.autoGradable === true, '[E2] 有客观小问 → **可自动判分**（R29 时这里恒为 false）')
  check(
    rA?.earned === 10 && rA?.total === 10,
    '[E3] 全对得 10/10（主观小问的默认 1 分不计入）',
    j({ earned: rA?.earned, total: rA?.total }),
  )
  check(
    rA?.subs?.length === 3 && rA.subs[2]?.gradable === false,
    '[E4] 逐问明细 3 条，第 3 问标 gradable=false',
    j(rA?.subs?.map((s) => [s.label, s.gradable, s.earned])),
  )

  const aA = quiz.attemptsFor(multi.question_id)[0]
  check(aA?.correct === true, '[E5] 作答历史 correct 存 true')
  check(aA?.grade !== null, '[E6] 判对 → 进 SM-2（grade 非 null）', String(aA?.grade))

  const rB = quiz.submitAnswer(multi.question_id, j({ '(1)': 'B', '(2)': 'A' }))
  check(
    rB?.earned === 4 && rB.correct === false,
    '[E7] 错 6 分题、对 4 分题 → 4/10 = 0.4 < 0.6 → 判错',
    j({ earned: rB?.earned, ratio: rB?.ratio }),
  )

  // 前端万一退回「多行纯文本」提交，只能退化成「不判分」，绝不能把整题判错
  const rC = quiz.submitAnswer(multi.question_id, '(1) A\n(2) A')
  check(rC?.autoGradable === false && rC.correct === null, '[E8] 纯文本作答 → 不判分（格式没对上 ≠ 全错）')
  const aC = quiz.attemptsFor(multi.question_id)[0]
  check(aC?.grade === null, '[E9] 不判分 → 不进 SM-2', String(aC?.grade))

  // full_score 落库往返 + 均分折算（数据层到判分层串起来）
  const withFull = repo2.create({
    type: 'single',
    content: '母题满分构造',
    answer: 'A',
    relate_knowledge_ids: [k.knowledge_id],
    full_score: 10,
    sub_questions: [
      { label: '(1)', content: '甲', type: 'single', answer: 'A' },
      { label: '(2)', content: '乙', type: 'single', answer: 'B' },
    ],
  })
  check(repo2.findById(withFull.question_id)?.full_score === 10, '[E10] full_score 落库往返', String(withFull.full_score))
  const rD = quiz.submitAnswer(withFull.question_id, j({ '(1)': 'A', '(2)': 'B' }))
  check(
    rD?.earned === 10 && rD?.total === 10,
    '[E11] 母题满分 10 均分到 2 问（5+5），全对得 10',
    j({ earned: rD?.earned, total: rD?.total }),
  )
  repo2.update(withFull.question_id, { full_score: 20 })
  check(
    repo2.findById(withFull.question_id)?.full_score === 20,
    '[E12] update 能改母题满分（路由层也必须转发这个字段）',
  )

  // ─────────────────────────────────────────────────────────────────────────
  // F. 零回归：没有小问的普通题，链路一行没变
  // ─────────────────────────────────────────────────────────────────────────
  console.log('\n[F] 零回归：普通单问题路径')

  const single = repo2.create({
    type: 'single',
    content: '普通单选题',
    options: ['甲', '乙'],
    answer: 'A',
    relate_knowledge_ids: [k.knowledge_id],
  })
  const rE = quiz.submitAnswer(single.question_id, 'A')
  check(rE?.autoGradable === true && rE.correct === true, '[F1] 无小问的单选题照旧自动判分')
  check(
    rE?.subs === undefined && rE?.total === undefined,
    '[F2] 无小问时**不带** subs/earned/total（普通题的响应形状不变）',
    j({ subs: rE?.subs, total: rE?.total }),
  )
  const singleAttempt = quiz.attemptsFor(single.question_id)[0]
  check(singleAttempt?.correct === true, '[F3] 零回归：correct 存 true')
} finally {
  try {
    db?.close()
  } catch {
    /* 句柄释放失败不该影响断言结果 */
  }
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* Windows 句柄释放延迟，留给系统清 temp */
  }
}

console.log(`\n总计 ${ok}/${ok + bad} 通过`)
if (bad > 0) process.exit(1)
