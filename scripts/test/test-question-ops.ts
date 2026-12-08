// R19 题目「AI 概述 + 一题多解」测试
//
// 覆盖三层：
//   A. 数据层：schema v10 迁移、summary/analyses 往返、脏数据归一化
//   B. 服务层：AI 概述生成（注入 mock）、批量补齐（跳过/覆盖/limit）、未配 LLM 时不写垃圾
//   C. 边界：导出/导入兼容（老 bundle 缺新列不炸）、题干兜底截断（公式不被劈开）
//
// 纯内存 DB，不依赖 LLM / 向量索引 / HTTP。
// 运行：npx tsx scripts/test-question-ops.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { SCHEMA_VERSION } from '../../packages/core/src/db/schema.js'
import { QuestionAttemptRepository, QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { QuizService } from '../../packages/core/src/services/quiz-service.js'
import { QuestionService, createLlmSummaryFn } from '../../packages/core/src/services/question-service.js'
import { ExportService, type ExportBundle } from '../../packages/core/src/services/export-service.js'
import { cleanSummary, MAX_SUMMARY_CHARS } from '../../packages/core/src/llm/question-summary-prompt.js'
import { summarizeStem } from '../../apps/web/src/lib/stem.js'
import type { DB } from '../../packages/core/src/db/connection.js'
import type { Question } from '../../packages/shared/src/types.js'

let pass = 0
let failed = 0
function check(cond: unknown, msg: string, detail = ''): void {
  if (cond) {
    pass++
    console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`)
  } else {
    failed++
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}

const db: DB = openDatabase(':memory:')
const knowledge = new KnowledgeService(db)
const repo = new QuestionRepository(db)

// ── A. schema / 迁移 ───────────────────────────────────────────────────────
console.log('\n[A] 数据层')
const ver = (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value
// 断言用 SCHEMA_VERSION 常量而非字面量：否则每次升版都要来改这一行（R22 就撞过）
check(ver === String(SCHEMA_VERSION), `[1] schema_version = ${SCHEMA_VERSION}`, ver)
const cols = (db.prepare('PRAGMA table_info(question)').all() as Array<{ name: string }>).map((c) => c.name)
check(cols.includes('summary'), '[2] question 表有 summary 列')
check(cols.includes('analyses'), '[3] question 表有 analyses 列')

// ── B. create / 读回往返 ───────────────────────────────────────────────────
const q1 = repo.create({
  content: '设曲面 Σ 是平面 $y+z=5$ 被柱面 $x^2+y^2=25$ 所截得的部分，求 $\\iint_\\Sigma (x+y+z)\\,\\mathrm{d}S$。',
  type: 'short',
  answer: '$25\\sqrt2\\pi$',
  analyses: [
    { title: '解法一：利用对称性', content: '由对称性 $\\iint_D x\\,\\mathrm{d}x\\mathrm{d}y=0$，只需算 $y$。' },
    { title: '解法二：直接投影硬算', content: '把 $z=5-y$ 代入，逐项积分。' },
  ],
  pitfall: '① 忘记把 $z=5-y$ 代入化简；② 漏乘面积元素系数 $\\sqrt2$。',
  diagnosis_hint: '多半是没想起 $\\iint_D x\\,\\mathrm{d}x\\mathrm{d}y=0$ 的对称性。',
  summary: '利用对称性化简曲面积分',
})
const back1 = repo.findById(q1.question_id) as Question
check(back1.summary === '利用对称性化简曲面积分', '[4] summary 往返一致', back1.summary)
check(back1.analyses.length === 2, '[5] analyses 往返 2 条', String(back1.analyses.length))
check(back1.analyses[1]!.title === '解法二：直接投影硬算', '[6] 第 2 条解法标题一致')
check(back1.pitfall.includes('$z=5-y$'), '[7] pitfall 原样保留（含公式标记）')

const q2 = repo.create({ content: '什么是进程？' })
check(q2.summary === '' && q2.analyses.length === 0, '[8] 不传时为空串 / 空数组')

// ── C. 脏数据归一化 ───────────────────────────────────────────────────────
const q3 = repo.create({
  content: '归一化用例',
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  analyses: [
    { title: 'ok', content: '内容' },
    null as never,
    '字符串不是对象' as never,
    42 as never,
    { title: '只有标题没内容' },
    { title: '', content: '   ' },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { title: 123 as any, content: 456 as any },
  ] as never,
})
const back3 = repo.findById(q3.question_id) as Question
// 期望：null / 字符串 / 数字 被剔除；只有标题的保留（标题本身是信息）；
// 标题与内容都是空白的那条被剔除（'   '.trim() 为空）。
check(
  back3.analyses.length === 2 &&
    back3.analyses[0]!.title === 'ok' &&
    back3.analyses[1]!.title === '只有标题没内容',
  '[9] 脏元素被剔除、空白块被滤掉',
  JSON.stringify(back3.analyses),
)

// JSON 字符串形态（HTTP 里可能以字符串传进来）
db.prepare('UPDATE question SET analyses = ? WHERE question_id = ?').run(
  JSON.stringify([{ title: 'A', content: 'a' }, { title: 'B', content: 'b' }]),
  q3.question_id,
)
check(repo.findById(q3.question_id)!.analyses.length === 2, '[10] JSON 字符串形态可解析')

// 非数组 → 空
db.prepare('UPDATE question SET analyses = ? WHERE question_id = ?').run('{"a":1}', q3.question_id)
check(repo.findById(q3.question_id)!.analyses.length === 0, '[11] 非数组 → 空数组（不抛错）')
db.prepare('UPDATE question SET analyses = ? WHERE question_id = ?').run('{坏 JSON', q3.question_id)
check(repo.findById(q3.question_id)!.analyses.length === 0, '[12] 坏 JSON → 空数组（不抛错）')

// ── D. update / PATCH 语义 ────────────────────────────────────────────────
console.log('\n[D] update（PATCH 语义）')
const beforeContent = back1.content
repo.update(q1.question_id, { summary: '换个概述' })
const afterPatch = repo.findById(q1.question_id) as Question
check(afterPatch.summary === '换个概述', '[13] summary 可单独更新')
check(afterPatch.content === beforeContent, '[14] 未传的 content 保持原值（PATCH 语义）')
check(afterPatch.analyses.length === 2, '[15] 未传的 analyses 保持原值')

repo.update(q1.question_id, { analyses: [{ title: '唯解', content: '只有一种' }] })
check(repo.findById(q1.question_id)!.analyses.length === 1, '[16] analyses 整体替换')
check(repo.findById(q1.question_id)!.analysis === '', '[17] 单解析字段不受 analyses 影响')

repo.update(q1.question_id, { analyses: [], analysis: '退回单解析' })
const cleared = repo.findById(q1.question_id) as Question
check(cleared.analyses.length === 0 && cleared.analysis === '退回单解析', '[18] 传 [] 清空多解析、保留单解析')

// ── E. QuestionService（AI 概述） ─────────────────────────────────────────
console.log('\n[E] QuestionService')
const calls: string[] = []
const svc = new QuestionService(db, async (ctx) => {
  calls.push(ctx.content.slice(0, 10))
  return `概述：${ctx.content.slice(0, 8)}`
})
const g1 = await svc.generateSummary(q2.question_id)
check(g1?.ok === true, '[19] 单题生成成功')
check(repo.findById(q2.question_id)!.summary.startsWith('概述：'), '[20] 概述已落库')
check(calls.length === 1, '[21] 生成器被调用 1 次', String(calls.length))
check((await svc.generateSummary('q_不存在')) === null, '[22] 题目不存在 → null')

// 生成器抛错 → ok:false，且**不写库**
const boom = new QuestionService(db, async () => {
  throw new Error('LLM 未配置')
})
const before = repo.findById(q2.question_id)!.summary
const g2 = await boom.generateSummary(q2.question_id)
check(g2?.ok === false && /未配置/.test(g2.error ?? ''), '[23] 生成失败返回 ok:false + 原因', g2?.error)
check(repo.findById(q2.question_id)!.summary === before, '[24] 失败时**不写库**（不落垃圾）')

// 批量：跳过已有概述
const b1 = repo.create({ content: '批量题 1', summary: '已有概述' })
const b2 = repo.create({ content: '批量题 2' })
const b3 = repo.create({ content: '批量题 3' })
const batch = await svc.generateSummaries([b1.question_id, b2.question_id, b3.question_id])
check(batch.candidates === 3 && batch.total === 3, '[25] candidates/total = 3', `${batch.candidates}/${batch.total}`)
check(batch.skipped === 1 && batch.generated === 2, '[26] 跳过 1 条已有、生成 2 条', `skip=${batch.skipped} gen=${batch.generated}`)

// force 覆盖
const forced = await svc.generateSummaries([b1.question_id], { force: true })
check(forced.generated === 1 && forced.skipped === 0, '[27] force=true 重生成已有概述')
check(repo.findById(b1.question_id)!.summary !== '已有概述', '[28] 覆盖生效')

// limit 截断
const limited = await svc.generateSummaries(undefined, { limit: 1 })
check(limited.total === 1 && limited.candidates > 1, '[29] limit=1 只处理 1 条，candidates 反映全量', `${limited.total}/${limited.candidates}`)

// 未配置 LLM：createLlmSummaryFn 应当**直接抛错**（而不是走 mock 返回占位串写库）
const unconfigured = createLlmSummaryFn({ provider: 'mock', model: 'mock', apiKey: '' })
let threw = false
try {
  await unconfigured({ content: '随便' })
} catch {
  threw = true
}
check(threw, '[30] 未配置 LLM 时生成器抛错（不写占位串）')
const svcUnconf = new QuestionService(db, unconfigured)
const g3 = await svcUnconf.generateSummary(b2.question_id)
check(g3?.ok === false, '[31] 未配 LLM 时 generateSummary 返回失败而非写入')

// ── F. 导出 / 导入兼容 ────────────────────────────────────────────────────
console.log('\n[F] 导出 / 导入')
const exp = new ExportService(db)
const bundle = exp.exportJson()
const qInBundle = bundle.questions.find((q) => q.question_id === b3.question_id)
check(!!qInBundle && typeof qInBundle.summary === 'string', '[32] exportJson 带 summary 字段')
check(Array.isArray(qInBundle?.analyses), '[33] exportJson 带 analyses 字段')

// 多解析要体现在 Markdown 导出里（题目须关联到知识点才会被树导出收录）
const kn = knowledge.create({ title: 'R19 导出用知识点' })
repo.create({
  content: '甲题',
  relate_knowledge_ids: [kn.knowledge_id],
  analyses: [
    { title: '解法一：对称性', content: '利用对称性。' },
    { title: '解法二：硬算', content: '直接积分。' },
  ],
})
const md = exp.exportTreeMarkdown()
check(md.includes('解析（解法一：对称性）'), '[34] Markdown 导出含多解法标题')
// 断言的是「各占一行」，不是某个前缀：导出改用紧凑缩进后（`   解析（…）：`，无 `- ` 前缀）
// 这条曾经因为 `/^- /` 写死而恒红——写死格式串的断言会在排版改动时假报警。
check(
  md.split('\n').filter((l) => l.includes('解析（解法')).length >= 2,
  '[35] 两种解法各占一行',
  md
    .split('\n')
    .filter((l) => l.includes('解析'))
    .slice(0, 4)
    .join(' / '),
)

// 老 bundle（缺 v10 新列）导入不应因「命名参数缺失」整批失败
const db2: DB = openDatabase(':memory:')
const exp2 = new ExportService(db2)
const legacy = {
  version: 1,
  exported_at: new Date().toISOString(),
  knowledge: [],
  questions: [
    {
      question_id: 'q_legacy',
      type: 'single',
      content: '老数据题目',
      options: ['A', 'B'],
      answer: 'A',
      analysis: '老的单解析',
      difficulty: 3,
      relate_knowledge_ids: [],
      review_status: 'default',
      content_hash: 'x',
      deleted_at: null,
      source: 'manual',
    },
  ],
  relations: [],
  tags: [],
} as unknown as ExportBundle
const restored = exp2.importJson(legacy)
check(restored.questions === 1, '[36] 老 bundle（无 summary/analyses）可导入', JSON.stringify(restored))
const legacyQ = new QuestionRepository(db2).findById('q_legacy') as Question
check(legacyQ.summary === '' && legacyQ.analyses.length === 0, '[37] 老数据补空默认值')
check(legacyQ.diagnosis_hint === '' && legacyQ.pitfall === '', '[38] 老数据 diagnosis_hint/pitfall 也补空')

// 新 bundle 往返
repo.update(b3.question_id, { analyses: [{ title: 'X', content: 'x' }, { title: 'Y', content: 'y' }] })
const fresh = exp.exportJson()
const db3: DB = openDatabase(':memory:')
new ExportService(db3).importJson(fresh)
const movedQ = new QuestionRepository(db3).findById(b3.question_id) as Question
check(movedQ.analyses.length === 2, '[39] 新 bundle 导入后多解析保留', JSON.stringify(movedQ.analyses))
check(movedQ.analyses[1]!.title === 'Y', '[40] 多解析顺序与标题保留')

// ── G. 题干兜底截断（summarizeStem） ──────────────────────────────────────
console.log('\n[G] 题干兜底截断')
check(summarizeStem('短题干') === '短题干', '[41] 短文本原样返回')
const long = '设曲面 Sigma 是平面 y+z=5 被柱面 x^2+y^2=25 所截得的那个部分，求这个曲面积分的值是多少呢'
const cut = summarizeStem(long, 20)
check(cut.endsWith('…') && [...cut].length <= 21, '[42] 超长截断并加省略号', cut)
check(summarizeStem('**加粗**标题 # 井号 `代码`', 40) === '加粗标题 # 井号 代码', '[43] 清掉 Markdown 装饰', summarizeStem('**加粗**标题 # 井号 `代码`', 40))
// 公式保护：第 20 个码点落在 $...$ 内 → 回退到 $ 之前
const withMath = '已知 $x^2+y^2=25$ 与 $z=5-y$ 相交，求积分'
const mcut = summarizeStem(withMath, 12)
check((mcut.match(/\$/g) ?? []).length % 2 === 0, '[44] 截断点不落在公式内部（$ 成对）', mcut)
// 码点：emoji 不被劈开
const emoji = '🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯🎯'
const ecut = summarizeStem(emoji, 5)
check([...ecut.replace('…', '')].length === 5, '[45] 按码点截断（emoji 不被劈开）', ecut)

// cleanSummary 清洗
check(cleanSummary('「利用对称性化简」') === '利用对称性化简', '[46] 去引号')
check(cleanSummary('概述：利用对称性') === '利用对称性', '[47] 去「概述：」前缀')
check(cleanSummary('第一行\n第二行解释') === '第一行', '[48] 只取第一行')
check(cleanSummary('あ'.repeat(100)).endsWith('…'), '[49] 超长硬截断')
check([...cleanSummary('あ'.repeat(100))].length === MAX_SUMMARY_CHARS + 1, '[50] 截断长度 = MAX + 省略号')

// ── H. 题目来源 + 作答历史（R20） ─────────────────────────────────────────
console.log('\n[H] 来源 + 作答历史')
const cols11 = (db.prepare('PRAGMA table_info(question)').all() as Array<{ name: string }>).map((c) => c.name)
check(cols11.includes('source_detail'), '[51] question 表有 source_detail 列')
const tbl = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='question_attempt'")
  .get() as { name: string } | undefined
check(!!tbl, '[52] question_attempt 表已建立')

const qSrc = repo.create({
  content: '来源用例',
  source: 'ai',
  source_detail: 'MIT 6.824 2017 Final·第 3 题',
})
check(
  (repo.findById(qSrc.question_id) as Question).source_detail === 'MIT 6.824 2017 Final·第 3 题',
  '[53] source_detail 往返一致',
)
check((repo.findById(qSrc.question_id) as Question).source === 'ai', '[54] source 枚举不受影响')
repo.update(qSrc.question_id, { source_detail: '改后的出处' })
check((repo.findById(qSrc.question_id) as Question).source_detail === '改后的出处', '[55] source_detail 可更新')
check((repo.findById(qSrc.question_id) as Question).content === '来源用例', '[56] 未传 content 保持原值')

const attempts = new QuestionAttemptRepository(db)
const a1 = attempts.create({ question_id: qSrc.question_id, answer: '我的答案', correct: true, grade: 5, duration: 12 })
check(a1.correct === true && a1.grade === 5 && a1.duration === 12, '[57] attempt 写入并可读回')
attempts.create({ question_id: qSrc.question_id, answer: '错的答案', correct: false, grade: 1 })
attempts.create({ question_id: qSrc.question_id, answer: '简答无法判分' }) // correct 省略 → null
check(attempts.countByQuestion(qSrc.question_id) === 3, '[58] 计数 = 3')
const aList = attempts.findByQuestion(qSrc.question_id)
check(aList.length === 3 && aList[0]!.correct === null, '[59] 时间倒序（最新在前），不可判分存 null')
check(aList[2]!.answer === '我的答案', '[60] 最早一条在末尾')
check(attempts.removeByQuestion(qSrc.question_id) === 3, '[61] 按题清理')
check(attempts.countByQuestion(qSrc.question_id) === 0, '[62] 清理后计数归零')

// QuizService：每次作答落库 + attempt_no 递增（允许重做同一道题）
const quiz = new QuizService(db)
const kq2 = repo.create({
  content: '1+1 等于几？',
  type: 'single',
  options: ['1', '2'],
  answer: 'B',
  relate_knowledge_ids: [kn.knowledge_id],
})
const r1 = quiz.submitAnswer(kq2.question_id, 'A')
check(r1?.attempt_no === 1, '[63] 首次作答 attempt_no=1', String(r1?.attempt_no))
check(attempts.countByQuestion(kq2.question_id) === 1, '[64] 作答已落库')
const r2 = quiz.submitAnswer(kq2.question_id, 'B')
check(r2?.attempt_no === 2, '[65] 第二次作答 attempt_no=2（可重做）', String(r2?.attempt_no))
check(r2?.correct === true, '[66] 第二次判对')
const hist = quiz.attemptsFor(kq2.question_id)
check(
  hist.length === 2 && hist[0]!.answer === 'B' && hist[0]!.correct === true,
  '[67] 历史两条，最新在前',
  JSON.stringify(hist.map((h) => [h.answer, h.correct])),
)
check(hist[1]!.answer === 'A' && hist[1]!.correct === false, '[68] 首次作答（错）同样留痕')
// 未判分题型：correct 存 null，区别于「答错」
const kqShort = repo.create({ content: '证明某某定理', type: 'short', answer: '略' })
const rShort = quiz.submitAnswer(kqShort.question_id, '我的证明过程')
check(rShort?.attempt_no === 1, '[69] 简答题也可作答并记录')
check(quiz.attemptsFor(kqShort.question_id)[0]!.correct === null, '[70] 不可判分 → correct=null')

closeDatabase()
console.log(`\n总计 ${pass}/${pass + failed} 通过`)
process.exit(failed === 0 ? 0 : 1)
