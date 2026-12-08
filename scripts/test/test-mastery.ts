// 综合掌握度纯函数测试（Phase 2B）
// 运行：npx tsx scripts/test-mastery.ts

import { weightedAccuracy, effortFactor, compositeMastery } from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

// ---- 1) 难度加权正确率 ----
assert(weightedAccuracy([]) === null, '无答题→null')
// R22：difficulty 是 0-1 的**得分期望比例**（越小越难）。
// 送分题（0.9）答错、难题（0.1）答对：难度权重 1.4 vs 4.6，加权后应明显偏向难题。
const acc1 = weightedAccuracy([
  { correct: false, difficulty: 0.9 },
  { correct: true, difficulty: 0.1 },
])!
assert(Math.abs(acc1 - 4.6 / 6) < 1e-9, `难度加权应=4.6/6，实际 ${acc1}`)
console.log('[1] weightedAccuracy OK ->', acc1.toFixed(3))

// 全对 = 1，全错 = 0
assert(weightedAccuracy([{ correct: true, difficulty: 0.5 }]) === 1, '全对→1')
assert(weightedAccuracy([{ correct: false, difficulty: 0.5 }]) === 0, '全错→0')
console.log('[2] 边界 OK')

// ---- 2) 学习投入修正 ----
assert(effortFactor(0, 0) === 0, '零投入→0')
assert(effortFactor(120, 20) === 1, '饱和→1')
assert(Math.abs(effortFactor(120, 0) - 0.5) < 1e-9, '仅时长饱和→0.5')
console.log('[3] effortFactor OK')

// ---- 3) 综合掌握度 ----
// 无答题记录 → 退化为纯 SM-2
const m0 = compositeMastery({ sm2Score: 60, accuracy: null })
assert(m0.score === 60, `退化应=SM-2 分，实际 ${m0.score}`)
console.log('[4] 退化 OK ->', m0.score)

// 有答题记录：accuracy=1, sm2=60, 零投入/零阅读
// → 1*100*0.45 + 60*0.25 + 0 + 0 = 60
const m1 = compositeMastery({ sm2Score: 60, accuracy: 1 })
assert(m1.score === 60, `综合应=60，实际 ${m1.score}`)
console.log('[5] 综合计算 OK ->', m1.score)

// 全对 + 高投入 + 充分阅读 → 高分
const m2 = compositeMastery({ sm2Score: 80, accuracy: 1, studyMinutes: 120, askCount: 20, readCount: 5, readDurationSec: 1800 })
assert(m2.score >= 90, `高表现应≥90，实际 ${m2.score}`)
assert(m2.status === 'mastered', '应判为已掌握')
console.log('[6] 高分/状态 OK ->', m2.score, m2.status, '(含阅读维度)')

// 全错 → 低分/薄弱
const m3 = compositeMastery({ sm2Score: 20, accuracy: 0 })
assert(m3.status === 'weak', `全错应 weak，实际 ${m3.status}`)
console.log('[7] 低分 OK ->', m3.score, m3.status)

console.log('\n✅ 综合掌握度测试全部通过（7/7）')
