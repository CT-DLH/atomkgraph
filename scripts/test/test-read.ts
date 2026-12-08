// R5 阅读计数与编辑时间 测试
// 覆盖：计数 +1 / 冷却窗口 / 时长累加 / 掌握度阅读维度 / 知识库读回一致性

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService, READ_COOLDOWN_MS } from '../../packages/core/src/services/knowledge-service.js'
import { ReviewService } from '../../packages/core/src/services/review-service.js'
import { readingFactor, compositeMastery, DEFAULT_MASTERY_WEIGHTS } from '../../packages/core/src/mastery.js'
import type { DB } from '../../packages/core/src/db/connection.js'

let pass = 0
let fail = 0
function assert(cond: boolean, label: string): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}`)
  }
}

const db: DB = openDatabase(':memory:')
const svc = new KnowledgeService(db)

console.log('\n[R5] 阅读计数')
const k = svc.create({ title: '进程调度' })
const base = svc.get(k.knowledge_id)!
assert(base.read_count === 0, '新建知识点阅读次数为 0')
assert(base.last_read_at === null, '新建知识点 last_read_at 为 null')
assert(base.read_duration_sec === 0, '新建知识点累计停留为 0')

const t0 = new Date('2026-09-28T10:00:00Z')
const r1 = svc.recordRead(k.knowledge_id, { durationSec: 30, now: t0 })!
assert(r1.counted === true, '[1] 首次阅读计入次数')
assert(r1.read_count === 1, '[1] 阅读次数 = 1')
assert(r1.read_duration_sec === 30, '[1] 累计停留 30 秒')
assert(r1.last_read_at === t0.toISOString(), '[1] last_read_at 记录为首次阅读时间')

// 冷却窗口内（30 分钟）：不计次数，只累加时长
const t1 = new Date(t0.getTime() + 30 * 60 * 1000)
const r2 = svc.recordRead(k.knowledge_id, { durationSec: 45, now: t1 })!
assert(r2.counted === false, '[2] 冷却窗口内不计入次数')
assert(r2.read_count === 1, '[2] 阅读次数仍为 1')
assert(r2.read_duration_sec === 75, '[2] 停留时长累加为 75 秒')
assert(r2.last_read_at === t0.toISOString(), '[2] 冷却期内 last_read_at 不刷新')

// 恰好到冷却边界：应重新计数
const t2 = new Date(t0.getTime() + READ_COOLDOWN_MS)
const r3 = svc.recordRead(k.knowledge_id, { durationSec: 10, now: t2 })!
assert(r3.counted === true, '[3] 恰好满 1 小时重新计入次数')
assert(r3.read_count === 2, '[3] 阅读次数 = 2')
assert(r3.read_duration_sec === 85, '[3] 停留时长累加为 85 秒')
assert(r3.last_read_at === t2.toISOString(), '[3] last_read_at 刷新为本次时间')

// 不存在的知识点
assert(svc.recordRead('kn_not_exist') === null, '[4] 不存在的知识点返回 null')

// 负数时长被夹为 0
const t3 = new Date(t0.getTime() + 3 * READ_COOLDOWN_MS)
const r4 = svc.recordRead(k.knowledge_id, { durationSec: -100, now: t3 })!
assert(r4.read_duration_sec === 85, '[5] 负数时长不减少累计值')
assert(r4.read_count === 3, '[5] 次数正常 +1')

console.log('\n[R5] 阅读维度参与掌握度')
assert(readingFactor(0, 0) === 0, '[6] 从未阅读 → 阅读因子 0')
assert(readingFactor(5, 30 * 60) === 1, '[6] 5 次 + 30 分钟 → 阅读因子饱和为 1')
const half = readingFactor(5, 0)
assert(Math.abs(half - 0.5) < 1e-9, '[6] 5 次 0 时长 → 阅读因子 0.5')

// 权重和为 1
const wsum =
  DEFAULT_MASTERY_WEIGHTS.accuracy +
  DEFAULT_MASTERY_WEIGHTS.sm2 +
  DEFAULT_MASTERY_WEIGHTS.effort +
  DEFAULT_MASTERY_WEIGHTS.reading
assert(Math.abs(wsum - 1) < 1e-9, '[7] 四维权重之和为 1')

// 阅读维度应抬高综合分（同其他条件）
const noRead = compositeMastery({ sm2Score: 50, accuracy: 0.5, studyMinutes: 0, askCount: 0, readCount: 0, readDurationSec: 0 })
const withRead = compositeMastery({ sm2Score: 50, accuracy: 0.5, studyMinutes: 0, askCount: 0, readCount: 5, readDurationSec: 1800 })
assert(withRead.score > noRead.score, `[7] 有阅读记录掌握度更高（${withRead.score} > ${noRead.score}）`)
assert(noRead.score === 35, `[7] 无阅读时 0.5*45 + 0.5*25 = ${noRead.score}`)

console.log('\n[R5] 阅读记录参与聚合掌握度')
const review = new ReviewService(db)
const k2 = svc.create({ title: '页面置换算法' })
// 制造答题记录使 SM-2 生效（先答题，再阅读）
review.recordAnswer(k2.knowledge_id, 4)
const beforeRead = review.deriveMasteryForKnowledge(
  k2.knowledge_id,
  { ease_factor: 2.5, interval_days: 1, repetitions: 1, last_review_at: new Date().toISOString() },
  3,
).score
svc.recordRead(k2.knowledge_id, { durationSec: 600 })
const afterRead = review.deriveMasteryForKnowledge(
  k2.knowledge_id,
  { ease_factor: 2.5, interval_days: 1, repetitions: 1, last_review_at: new Date().toISOString() },
  3,
).score
assert(afterRead >= beforeRead, `[8] 阅读后掌握度不降低（${afterRead} >= ${beforeRead}）`)

console.log('\n[R5] 编辑时间字段可用')
const updated = svc.update(k2.knowledge_id, { content: '内容变更' })!
assert(typeof updated.update_time === 'string' && updated.update_time.length > 0, '[9] update_time 可用作编辑时间展示')
assert(updated.update_time >= k2.create_time, '[9] 编辑时间不早于创建时间')

closeDatabase()
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
