// 题库系统冒烟测试（Phase 2A）：批改纯函数 + QuizService 编排
// 运行：npx tsx scripts/test-quiz.ts

import {
  openDatabase,
  gradeAnswer,
  normalizeJudge,
  normalizeMultiple,
  toSm2Grade,
  QuizService,
  KnowledgeService,
  QuestionRepository,
} from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const db = openDatabase(':memory:')

// ---- 1) 批改纯函数 ----
assert(normalizeJudge('正确') === 'true', 'judge 正确→true')
assert(normalizeJudge('×') === 'false', 'judge ×→false')
assert(normalizeMultiple('B, A, A') === 'a,b', 'multiple 去重排序')
console.log('[1] normalize OK')

assert(gradeAnswer('judge', '对', 'true').correct === true, 'judge 判对')
assert(gradeAnswer('single', 'A', 'a').correct === true, 'single 大小写无关')
assert(gradeAnswer('multiple', 'A,B', 'b,a').correct === true, 'multiple 集合相等')
assert(gradeAnswer('multiple', 'A,B', 'A,C').correct === false, 'multiple 不等')
assert(gradeAnswer('short', '略', '任意').autoGradable === false, 'short 不可自动判分')
console.log('[2] gradeAnswer OK')

// R22：difficulty 是 0-1 的得分期望比例，越小越难。
// 难题（0.2，得分期望低）答对 → 给满级 5；送分题（0.9）答对 → 4。
assert(toSm2Grade(true, 0.2) === 5, '难题答对→5')
assert(toSm2Grade(true, 0.9) === 4, '简单答对→4')
assert(toSm2Grade(false, 0.5) === 1, '答错→1')
assert(toSm2Grade(null, 0.5) === null, '不可判分→null')
console.log('[3] toSm2Grade OK')

// ---- 2) QuizService 编排 ----
const ks = new KnowledgeService(db)
const qrepo = new QuestionRepository(db)
const quiz = new QuizService(db)

const k = ks.create({ title: '操作系统', knowledge_type: 'mechanism' })
const q1 = qrepo.create({ content: '进程和线程的区别？', type: 'single', answer: 'A', relate_knowledge_ids: [k.knowledge_id], difficulty: 0.7 })
const q2 = qrepo.create({ content: '进程有哪三种状态？', type: 'multiple', answer: 'A,B,C', relate_knowledge_ids: [k.knowledge_id] })
const q3 = qrepo.create({ content: '操作系统是硬件管理软件。', type: 'judge', answer: '正确', relate_knowledge_ids: [k.knowledge_id] })

// 出题
const drawn = quiz.drawQuestions([k.knowledge_id], 10)
assert(drawn.length === 3, `应抽到 3 题，实际 ${drawn.length}`)
console.log('[4] drawQuestions OK ->', drawn.length)

// 答对：应更新掌握度
const r1 = quiz.submitAnswer(q1.question_id, 'A', { duration: 5 })!
assert(r1.correct === true, '答对应为 true')
assert(r1.feedback !== null, '答对应有掌握度反馈')
assert(r1.addedToWrongSet === false, '答对不进错题集')
console.log(`[5] 答对 OK -> mastery=${r1.feedback!.mastery.score}`)

// 答错：应进错题集
const r2 = quiz.submitAnswer(q2.question_id, 'A,C')!
assert(r2.correct === false, '答错应为 false')
assert(r2.addedToWrongSet === true, '答错进错题集')
console.log('[6] 答错 OK')

// 判断题各种写法
const r3 = quiz.submitAnswer(q3.question_id, '对')!
assert(r3.correct === true, '判断题「对」应判正确')
console.log('[7] 判断题归一 OK')

// 简答题不可判分，不触发掌握度
const q4 = qrepo.create({ content: '谈谈你对操作系统的理解', type: 'short', answer: '', relate_knowledge_ids: [k.knowledge_id] })
const r4 = quiz.submitAnswer(q4.question_id, '任意回答')!
assert(r4.autoGradable === false, '简答不可自动判分')
assert(r4.feedback === null, '简答不触发掌握度更新')
console.log('[8] 简答不自动判分 OK')

// 错题集
const wrong = quiz.wrongSet()
assert(wrong.length === 1, `错题集应有 1 题，实际 ${wrong.length}`)
assert(wrong[0]!.question.question_id === q2.question_id, '错题集应含 q2')
assert(wrong[0]!.wrongCount === 1, '错误次数应为 1')
console.log('[9] 错题集 OK ->', wrong[0]!.question.content)

// 不存在的题
assert(quiz.submitAnswer('q_not_exist', 'A') === null, '不存在的题返回 null')
console.log('[10] 不存在题目 OK')

db.close()
console.log('\n✅ 题库系统冒烟测试全部通过（10/10）')
