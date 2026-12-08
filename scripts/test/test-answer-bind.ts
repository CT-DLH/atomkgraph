// 答案回填的校验逻辑测试（只测 normalizeBind，不调模型）
//
// 回填是「模型说哪道题对应哪段解答」——模型会做错的三件事：
//   编号越界 / 同一段解答贴给两道题 / 一道题回填两遍。
// 这三种错一旦落库，表现分别是「凭空多出答案」「两题答案一样」「后写的覆盖前写的」，
// 事后都要人工比对原文才能发现，所以必须由代码拦。
//
// 运行：npx tsx scripts/test-answer-bind.ts

import { normalizeBind, type BindQuestion, type BindResult } from '../../packages/core/src/ingest/answer-bind.js'

function assert(cond: unknown, msg: string): void {
  if (cond) return
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    console.log(`✗ ${msg}（期望 ${e}，实际 ${a}）`)
    throw new Error(`断言失败: ${msg}（期望 ${e}，实际 ${a}）`)
  }
}
function hasProblem(r: BindResult, needle: string): boolean {
  return r.problems.some((p) => p.includes(needle))
}

const qs: BindQuestion[] = [
  { index: 0, content: '计算二重积分，其中区域 D 由直线围成', type: 'short' },
  { index: 1, content: '设 f(x) 是连续函数，满足积分方程', type: 'short' },
  { index: 2, content: '求曲面在指定平面方向的切平面方程', type: 'short' },
]

const LONG = '作坐标变换后原式化为二重积分，逐项计算得 16/15。'.repeat(3)

// 1-1 正常：两题回填、一题没匹配
const ok = normalizeBind(qs, {
  items: [
    { index: 1, answer: LONG, analysis: '' },
    { index: 3, answer: '切平面方程为 2x+y+z=4。', analysis: '' },
  ],
})
eq('1-1 回填两条', ok.items.length, 2)
eq('1-1b 下标转 0-based', ok.items.map((i) => i.index), [0, 2])
eq('1-1c 第 2 题未匹配', ok.unmatched, [1])

// 1-2 编号越界：0 和 99 都不在清单里（模型可能用 0-based 或编一个）
const outOfRange = normalizeBind(qs, {
  items: [
    { index: 0, answer: '零号', analysis: '' },
    { index: 99, answer: '不存在', analysis: '' },
  ],
})
eq('1-2 越界不进 items', outOfRange.items.length, 0)
assert(hasProblem(outOfRange, '编号 0 不在题目清单里'), '1-2b 0 号要报')
assert(hasProblem(outOfRange, '编号 99 不在题目清单里'), '1-2c 99 号要报')
eq('1-2d 全部未匹配', outOfRange.unmatched, [0, 1, 2])

// 1-3 一稿多投：同一段长解答贴给两道题（最常见的是把 (1) 的解答挪给 (2)）
const dupAnswer = normalizeBind(qs, {
  items: [
    { index: 1, answer: LONG, analysis: '' },
    { index: 2, answer: LONG, analysis: '' },
  ],
})
eq('1-3 只保留第一条', dupAnswer.items.length, 1)
eq('1-3b 保留的是第 1 题', dupAnswer.items[0]?.index, 0)
assert(hasProblem(dupAnswer, '拿到同一段答案'), '1-3c 一稿多投要报')
eq('1-3d 第 3 题算未匹配', dupAnswer.unmatched, [1, 2])

// 1-4 同一道题回填两次：保留第一次
const twice = normalizeBind(qs, {
  items: [
    { index: 1, answer: '第一次的答案。', analysis: '' },
    { index: 1, answer: '第二次的答案。', analysis: '' },
  ],
})
eq('1-4 只留一条', twice.items.length, 1)
eq('1-4b 内容是第一次', twice.items[0]?.answer, '第一次的答案。')
assert(hasProblem(twice, '回填了两次'), '1-4c 重复回填要报')

// 1-5 空答案不算回填（等于没配到，要进 unmatched）
const empty = normalizeBind(qs, { items: [{ index: 1, answer: '  ', analysis: '' }] })
eq('1-5 空答案不产出', empty.items.length, 0)
eq('1-5b 仍算未匹配', empty.unmatched, [0, 1, 2])

// 1-6 只有解析没有答案：保留（选择题的解析有用），但 answer 为空
const analysisOnly = normalizeBind(qs, { items: [{ index: 2, answer: '', analysis: '因为法向量平行。' }] })
eq('1-6 只回填解析', analysisOnly.items.length, 1)
eq('1-6b 答案为空', analysisOnly.items[0]?.answer, '')

// 1-7 短答案相同不算一稿多投：填空题答案都是「0」很常见
const shortSame = normalizeBind(qs, {
  items: [
    { index: 1, answer: '0', analysis: '' },
    { index: 2, answer: '0', analysis: '' },
  ],
})
eq('1-7 短答案允许重复', shortSame.items.length, 2)
assert(!hasProblem(shortSame, '拿到同一段答案'), '1-7b 不该报一稿多投')

// 1-8 模型自己报的 issues 要转成 problems（不能静默吞掉）
const withIssues = normalizeBind(qs, { issues: ['第 2 题无对应解答'] })
assert(hasProblem(withIssues, '模型报告：第 2 题无对应解答'), '1-8 模型 issues 要留痕')
eq('1-8b 没回填就全未匹配', withIssues.unmatched, [0, 1, 2])

// 1-9 非数字 index 不能被当成第 0 题
const weird = normalizeBind(qs, { items: [{ index: '一', answer: 'x', analysis: '' }] })
eq('1-9 非数字编号丢弃', weird.items.length, 0)
assert(hasProblem(weird, '编号 一 不在题目清单里'), '1-9b 要报')

console.log('✅ 答案回填校验测试全部通过')
