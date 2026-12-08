// R55 题目字段级操作测试
//
// 与知识点侧 `scripts/test-field-ops.ts` 同一套设计：内容 / 选项 / 多解 / 小问
// 各自支持「整体替换 + 三种逐条手术（search_replace / upsert / remove）」，
// 复用的是 shared 的 `applyText*` / `applyItem*` 原语。
//
// 覆盖重点：
//   [1] 内容：append / search_replace / 找不到报错 / 三者互斥
//   [2] 选项：按下标 search_replace / upsert（追加 & 命中）/ remove / 互斥
//   [3] 多解：同上，且 upsert 命中只覆盖传入字段
//   [4] 小问：同上（含可选字段沿用）
//   [5] PATCH 语义回归：未传字段保持原值；空 patch 不留版本
//
// 纯内存 DB，不依赖 LLM / 向量索引 / HTTP。
// 运行：npx tsx scripts/test-question-field-ops.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { FieldOpError } from '../../packages/shared/src/field-ops.js'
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
/** 断言某次调用抛出指定 code 的 FieldOpError。 */
function throwsCode(fn: () => unknown, code: string, msg: string): void {
  try {
    fn()
    check(false, msg, '未抛异常')
  } catch (e) {
    const got = e instanceof FieldOpError ? e.code : `(非 FieldOpError: ${(e as Error).name})`
    check(e instanceof FieldOpError && e.code === code, msg, `实际 code=${got}`)
  }
}

const db: DB = openDatabase(':memory:')
const repo = new QuestionRepository(db)
const reload = (id: string): Question => repo.findById(id) as Question

/** 造一道有选项 / 多解 / 小问的题，供各段独立使用（互不污染）。 */
function newQ() {
  return repo.create({
    content: '已知函数 $f(x)=x^2$。',
    type: 'single',
    options: ['选项甲', '选项乙', '选项丙'],
    answer: 'A',
    analyses: [
      { title: '解法一', content: '用幂函数求导公式。' },
      { title: '解法二', content: '用定义直接算。' },
    ],
    sub_questions: [
      { label: '(1)', content: '第一问：求导。', answer: '2x' },
      { label: '(2)', content: '第二问：代入求值。', answer: '2' },
    ],
  })
}

// ── [1] 题干 ───────────────────────────────────────────────────────────────
console.log('\n[1] 题干：append / search_replace')
const q1 = newQ()
repo.update(q1.question_id, { content_append: '补充：定义域为全体实数。' })
const c1 = reload(q1.question_id).content
check(c1.startsWith('已知函数 $f(x)=x^2$。'), '[1a] append 不清空原文')
check(c1.endsWith('补充：定义域为全体实数。'), '[1b] append 追加到末尾')

const q2 = newQ()
repo.update(q2.question_id, { content_search_replace: { old: '$f(x)=x^2$', new: '$f(x)=x^3$' } })
check(reload(q2.question_id).content.includes('$f(x)=x^3$'), '[1c] search_replace 命中替换')
check(!reload(q2.question_id).content.includes('x^2$'), '[1d] 旧片段已被替换')

throwsCode(
  () => repo.update(q2.question_id, { content_search_replace: { old: '不存在的片段', new: 'x' } }),
  'SEARCH_NOT_FOUND',
  '[1e] old 找不到 → SEARCH_NOT_FOUND（绝不静默不动）',
)
throwsCode(
  () => repo.update(q2.question_id, { content: '覆盖', content_append: '追加' }),
  'CONTENT_OPS_CONFLICT',
  '[1f] content 与 content_append 互斥',
)
throwsCode(
  () => repo.update(q2.question_id, { content_append: 'a', content_search_replace: { old: 'x', new: 'y' } }),
  'CONTENT_OPS_CONFLICT',
  '[1g] content_append 与 content_search_replace 互斥',
)

// ── [2] 选项 ───────────────────────────────────────────────────────────────
console.log('\n[2] 选项：按下标逐条手术')
const q3 = newQ()
repo.update(q3.question_id, { option_search_replace: { id: '1', old: '选项乙', new: '选项乙改' } })
check(reload(q3.question_id).options[1] === '选项乙改', '[2a] option_search_replace 按下标改一条')
check(reload(q3.question_id).options[0] === '选项甲', '[2b] 其它选项纹丝不动')

throwsCode(
  () => repo.update(q3.question_id, { option_search_replace: { id: '9', old: '选项', new: 'x' } }),
  'OPTION_NOT_FOUND',
  '[2c] 选项下标不存在 → OPTION_NOT_FOUND',
)

const q4 = newQ()
repo.update(q4.question_id, { option_upsert: { text: '选项丁' } })
check(
  reload(q4.question_id).options.length === 4 && reload(q4.question_id).options[3] === '选项丁',
  '[2d] option_upsert 省略下标 → 追加到末尾',
)
repo.update(q4.question_id, { option_upsert: { index: '0', text: '首项改' } })
check(
  reload(q4.question_id).options[0] === '首项改' && reload(q4.question_id).options.length === 4,
  '[2e] option_upsert 命中替换且长度不变',
)
throwsCode(
  () => repo.update(q4.question_id, { option_upsert: { text: '   ' } }),
  'EMPTY_OPTION_TEXT',
  '[2f] option_upsert.text 空白 → EMPTY_OPTION_TEXT',
)

const q5 = newQ()
repo.update(q5.question_id, { option_remove: { id: '0' } })
check(
  reload(q5.question_id).options.length === 2 && reload(q5.question_id).options[0] === '选项乙',
  '[2g] option_remove 删一条（后续前移）',
)
throwsCode(
  () => repo.update(q5.question_id, { options: ['a'], option_remove: { id: '0' } }),
  'OPTION_OPS_CONFLICT',
  '[2h] options 与 option_remove 互斥',
)

// ── [3] 多解解析 ───────────────────────────────────────────────────────────
console.log('\n[3] 多解解析：按下标逐条手术')
const q6 = newQ()
repo.update(q6.question_id, {
  analysis_search_replace: { id: '1', old: '用定义直接算。', new: '用极限定义算。' },
})
check(reload(q6.question_id).analyses[1]!.content === '用极限定义算。', '[3a] analysis_search_replace 命中')
check(reload(q6.question_id).analyses[0]!.content === '用幂函数求导公式。', '[3b] 其它解析不动')

repo.update(q6.question_id, { analysis_upsert: { title: '解法三', content: '用图像法。' } })
check(
  reload(q6.question_id).analyses.length === 3 && reload(q6.question_id).analyses[2]!.title === '解法三',
  '[3c] analysis_upsert 省略下标 → 追加',
)
repo.update(q6.question_id, { analysis_upsert: { index: '0', content: '改后的解法一正文。' } })
const a0 = reload(q6.question_id).analyses[0]!
check(a0.title === '解法一' && a0.content === '改后的解法一正文。', '[3d] upsert 命中：只覆盖 content，title 沿用')

repo.update(q6.question_id, { analysis_remove: { id: '2' } })
check(reload(q6.question_id).analyses.length === 2, '[3e] analysis_remove 删一条')
throwsCode(
  () => repo.update(q6.question_id, { analysis_upsert: { content: '  ' } }),
  'EMPTY_ANALYSIS_CONTENT',
  '[3f] analysis_upsert.content 空白 → EMPTY_ANALYSIS_CONTENT',
)

// ── [4] 小问 ───────────────────────────────────────────────────────────────
console.log('\n[4] 小问：按下标逐条手术')
const q7 = newQ()
repo.update(q7.question_id, {
  sub_question_search_replace: { id: '1', old: '第二问：代入求值。', new: '第二问：代入 x=1 求值。' },
})
check(
  reload(q7.question_id).sub_questions[1]!.content === '第二问：代入 x=1 求值。',
  '[4a] sub_question_search_replace 命中',
)

repo.update(q7.question_id, { sub_question_upsert: { index: '0', content: '第一问：求导数。' } })
const s0 = reload(q7.question_id).sub_questions[0]!
check(
  s0.label === '(1)' && s0.answer === '2x' && s0.content === '第一问：求导数。',
  '[4b] sub_question_upsert 命中：只覆盖 content，label/answer 沿用',
)

repo.update(q7.question_id, { sub_question_upsert: { label: '(3)', content: '第三问：新加。', answer: '3' } })
const subs = reload(q7.question_id).sub_questions
check(subs.length === 3 && subs[2]!.label === '(3)' && subs[2]!.answer === '3', '[4c] upsert 省略下标 → 追加')

repo.update(q7.question_id, { sub_question_remove: { id: '2' } })
check(reload(q7.question_id).sub_questions.length === 2, '[4d] sub_question_remove 删一条')
throwsCode(
  () => repo.update(q7.question_id, { sub_question_upsert: { content: '' } }),
  'EMPTY_SUB_QUESTION_CONTENT',
  '[4e] sub_question_upsert.content 空 → EMPTY_SUB_QUESTION_CONTENT',
)
throwsCode(
  () => repo.update(q7.question_id, { sub_questions: [], sub_question_remove: { id: '0' } }),
  'SUB_QUESTION_OPS_CONFLICT',
  '[4f] sub_questions 与 sub_question_remove 互斥',
)

// ── [5] PATCH 语义 / 版本 ──────────────────────────────────────────────────
console.log('\n[5] PATCH 语义与版本')
const q8 = newQ()
repo.update(q8.question_id, { difficulty: 0.3 })
const back8 = reload(q8.question_id)
check(
  back8.difficulty === 0.3 && back8.content === '已知函数 $f(x)=x^2$。' && back8.options.length === 3,
  '[5a] 只改 difficulty，其余字段保持原值',
)

const q9 = newQ()
const beforeRev = repo.listRevisions(q9.question_id).length
repo.update(q9.question_id, {})
check(repo.listRevisions(q9.question_id).length === beforeRev, '[5b] 空 patch 不留版本（不堆噪音）')
repo.update(q9.question_id, { content_append: '补充。' })
check(repo.listRevisions(q9.question_id).length === beforeRev + 1, '[5c] 实质改动留一版快照')

closeDatabase()
console.log(`\n总计 ${pass}/${pass + failed} 通过`)
process.exit(failed === 0 ? 0 : 1)
