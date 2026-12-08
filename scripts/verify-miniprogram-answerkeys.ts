// 验证 quiz 页的答案高亮解析 + 选项标志逻辑。
//
// 直接 require 小程序页面的真实实现（quiz.js 末尾有 module.exports），
// 不在这里复制一份算法——复制出来的副本永远会和实现漂开，
// 上一版就是因此漏掉了 'ABC' 无法拆分的问题。
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)

// 小程序页面在 Node 里没有 Page/wx 全局，先打桩
;(globalThis as any).Page = () => undefined
;(globalThis as any).wx = {
  showToast: () => undefined,
  showModal: () => undefined,
  navigateBack: () => undefined,
  request: () => undefined,
  setNavigationBarTitle: () => undefined,
}

const { parseAnswerKeys, normalizeQuestion } = require_(
  '../apps/miniprogram/pages/quiz/quiz.js',
) as {
  parseAnswerKeys: (input: string, expectedRaw: string) => string[]
  normalizeQuestion: (q: Record<string, unknown>) => Record<string, any>
}

let pass = 0
let fail = 0
function assert(cond: boolean, label: string, extra?: string) {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${extra ? ' —— ' + extra : ''}`)
  }
}

console.log('\n[1] 单选题答案解析')
{
  assert(JSON.stringify(parseAnswerKeys('choice', 'b')) === '["B"]', "单选 'b'（后端归一形）→ ['B']")
  assert(JSON.stringify(parseAnswerKeys('choice', 'B')) === '["B"]', "单选 'B' → ['B']")
}

console.log('\n[2] 多选题答案解析')
{
  assert(
    JSON.stringify(parseAnswerKeys('choice', 'a,b,c')) === '["A","B","C"]',
    "多选 'a,b,c'（后端归一形）→ ['A','B','C']",
  )
  assert(
    JSON.stringify(parseAnswerKeys('choice', 'ABC')) === '["A","B","C"]',
    "多选 'ABC' → ['A','B','C']（连续字母必须能拆）",
  )
  assert(JSON.stringify(parseAnswerKeys('choice', 'a,d')) === '["A","D"]', "跳选 'a,d' → ['A','D']")
  const dup = parseAnswerKeys('choice', 'a,a,b')
  assert(dup.filter((x) => x === 'A').length === 1, '重复字母只亮一次')
}

console.log('\n[3] 判断题答案解析')
{
  assert(JSON.stringify(parseAnswerKeys('judge', 'true')) === '["true"]', "'true' → ['true']")
  assert(JSON.stringify(parseAnswerKeys('judge', 'false')) === '["false"]', "'false' → ['false']")
  assert(
    JSON.stringify(parseAnswerKeys('judge', '错')) === '[]',
    '未识别值不亮任何选项（宁可不标，不可标错）',
  )
}

console.log('\n[4] 边界')
{
  assert(parseAnswerKeys('choice', '').length === 0, '空答案 → 空数组（不高亮）')
  assert(parseAnswerKeys('choice', null as any).length === 0, 'null 答案不崩')
  assert(parseAnswerKeys('judge', undefined as any).length === 0, 'undefined 答案不崩')
}

console.log('\n[5] normalizeQuestion：选项标志必须预置为 false')
{
  // 这是 WXML 不能调用方法后的关键约束：picked/isAnswer 必须一开始就存在，
  // 否则 rich-text 渲染前绑定到 undefined，选中态永远不会出现。
  const q = normalizeQuestion({
    question_id: 'q_test',
    type: 'single',
    content: '题干**加粗**',
    options: ['选项A', '选项B'],
    answer: 'A',
    analysis: '解析',
    pitfall: '',
  })
  assert(q.options.length === 2, '[5] 生成了 2 个选项')
  assert(q.options[0].picked === false, '[5] 选项 picked 预置 false')
  assert(q.options[0].isAnswer === false, '[5] 选项 isAnswer 预置 false')
  assert(q.options[0].key === 'A', '[5] 选项 key 是字母 A')
  assert(Array.isArray(q.contentNodes) && q.contentNodes.length > 0, '[5] 题干已转节点树')
  assert(typeof q.contentNodes === 'undefined' || !('content' in q), '[5] 不再暴露原始 content')
}

console.log('\n[6] normalizeQuestion：判断题用固定 true/false 选项')
{
  const qj = normalizeQuestion({
    question_id: 'q_j',
    type: 'judge',
    content: '判断这句话',
    options: [],
    answer: '对',
  })
  assert(qj.input === 'judge', '[5] 判断题 input=judge')
  assert(qj.options.length === 2, '[6] 判断题固定 2 个选项')
  assert(qj.options[0].key === 'true', '[6] 第一项 key=true')
  assert(qj.options[1].key === 'false', '[6] 第二项 key=false')
  // 后端把「对」归一成 true，所以正确答案应亮第一项
  assert(
    JSON.stringify(parseAnswerKeys('judge', 'true')) === '["true"]',
    '[6] 「对」归一后亮 true 项',
  )
}

console.log('\n[7] normalizeQuestion：简答题无选项')
{
  const qs = normalizeQuestion({
    question_id: 'q_s',
    type: 'short',
    content: '简述xxx',
    options: [],
    answer: '参考答案',
  })
  assert(qs.input === 'text', '[7] 简答题 input=text')
  assert(qs.options.length === 0, '[7] 简答题无选项')
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
if (fail > 0) process.exitCode = 1
