// Phase 0 - P2：SM-2 复习闭环验证
// 模拟「答对/答错 → 间隔更新 → 到期判定 → 掌握度派生」的完整周期

import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { sm2Update, deriveMastery, isDue, INITIAL_SM2 } from '../../packages/core/src/sm2.js'
import type { SM2State } from '../../packages/core/src/sm2.js'
import { aggregateMastery, inferFromParent } from '../../packages/core/src/mastery.js'

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`断言失败：${msg}`)
}

async function main() {
  const outDir = resolve(process.cwd(), 'scripts/output')
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })

  const trace: Array<{ step: string; state: SM2State; mastery: ReturnType<typeof deriveMastery>; due: boolean }> = []
  const DAY = 86400000

  // 场景：连续 5 次答对（grade 5），观察间隔增长
  let state = { ...INITIAL_SM2 }
  let baseTime = new Date('2026-01-01T00:00:00Z')

  console.log('===== 场景1：连续答对 =====')
  for (let i = 1; i <= 5; i++) {
    state = sm2Update(state, 5, baseTime)
    const m = deriveMastery(state, 40, 80, baseTime)
    const due = isDue(state, baseTime)
    trace.push({ step: `答对第${i}次`, state: { ...state }, mastery: m, due })
    console.log(`  第${i}次答对 → 间隔=${state.interval_days}天 EF=${state.ease_factor} 掌握度=${m.score}(${m.status})`)
    baseTime = new Date(baseTime.getTime() + state.interval_days * DAY)
  }

  // 断言：间隔应递增
  assert(state.interval_days >= 6, '连续答对后间隔应 >= 6 天')
  assert(state.ease_factor >= 2.5, '连续满分后 EF 应 >= 2.5')
  assert(deriveMastery(state, 40, 80, baseTime).score >= 80, '连续答对后应达到已掌握')

  // 场景2：答错重置
  console.log('\n===== 场景2：答错重置 =====')
  const beforeWrong = { ...state }
  state = sm2Update(state, 1, baseTime)
  const afterWrong = { ...state }
  console.log(`  答错前 间隔=${beforeWrong.interval_days}天 → 答错后 间隔=${afterWrong.interval_days}天 repetitions=${afterWrong.repetitions}`)
  assert(afterWrong.repetitions === 0, '答错后 repetitions 应重置为 0')
  assert(afterWrong.interval_days === 1, '答错后间隔应重置为 1 天')

  // 场景3：遗忘曲线衰减
  console.log('\n===== 场景3：遗忘曲线衰减 =====')
  let fresh = sm2Update({ ...INITIAL_SM2 }, 5, new Date('2026-01-01T00:00:00Z'))
  fresh = sm2Update(fresh, 5, new Date('2026-01-02T00:00:00Z'))
  fresh = sm2Update(fresh, 5, new Date('2026-01-08T00:00:00Z'))
  const atReview = deriveMastery(fresh, 40, 80, new Date('2026-01-08T00:00:00Z'))
  const overdue = deriveMastery(fresh, 40, 80, new Date('2026-03-01T00:00:00Z'))
  console.log(`  刚复习完 掌握度=${atReview.score} → 逾期2个月后 掌握度=${overdue.score}`)
  assert(overdue.score < atReview.score, '逾期后掌握度应衰减')

  // 场景4：到期判定（fresh 间隔为 16 天，最后复习 2026-01-08）
  console.log('\n===== 场景4：到期判定 =====')
  const notDue = isDue(fresh, new Date('2026-01-09T00:00:00Z'))
  const dueNow = isDue(fresh, new Date('2026-01-25T00:00:00Z'))
  console.log(`  间隔=${fresh.interval_days}天：1天后 due=${notDue}，17天后 due=${dueNow}`)
  assert(dueNow === true, '超过间隔后应判定为到期')
  assert(notDue === false, '未到间隔不应判定为到期')

  // 场景5：父节点聚合
  console.log('\n===== 场景5：父节点掌握度聚合 =====')
  const children = [
    { score: 90, weight: 1, difficulty: 0.8 },
    { score: 40, weight: 1, difficulty: 0.5 },
    { score: 60, weight: 1, difficulty: 0.2 },
  ]
  const aggNoSelf = aggregateMastery(null, children)
  const aggWithSelf = aggregateMastery(70, children)
  console.log(`  无自身记录聚合=${aggNoSelf}；自身70分时=${aggWithSelf}`)
  assert(aggNoSelf > 0 && aggNoSelf <= 100, '聚合结果应在 0-100')

  // 场景6：冷启动推断
  console.log('\n===== 场景6：冷启动智能推断 =====')
  const infer = inferFromParent(95, 80)
  const noInfer = inferFromParent(50, 80)
  console.log(`  父节点95分 → 推断子节点=${infer.shouldInfer}(${infer.inferredScore})；父节点50分 → 推断=${noInfer.shouldInfer}`)
  assert(infer.shouldInfer === true, '父节点已掌握应触发推断')
  assert(noInfer.shouldInfer === false, '父节点未掌握不应推断')

  const report = { scenarios: 6, passed: 6, trace }
  const reportPath = resolve(outDir, 'sm2-report.json')
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf-8')
  console.log('\n✅ 全部 6 个场景通过')
  console.log(`报告已写入：${reportPath}`)
}

main().catch((e) => {
  console.error('❌', e.message)
  process.exit(1)
})
