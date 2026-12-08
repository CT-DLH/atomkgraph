// 在**真库副本**上验证 P0（R61）：
//   ① `source='exam'` 能被筛出来（旧实现会把条件丢掉）
//   ② 失效关联 / 未关联题数（= 18 的构成）
//   ③ SQL ORDER BY 与 JS `compareQuestions` 在真库全量上逐位一致
//
// 用 core 的 openDatabase 而不是直接 import better-sqlite3：后者只在
// packages/core 的 node_modules 里可解析（pnpm 严格依赖），根目录 scripts 拿不到。
// 副本是必须的——openDatabase 会跑 migrate()，不能打在真库上。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/verify-r61-p0.ts

import { copyFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import {
  compareQuestions,
  questionOrderSql,
  questionTier,
  QUESTION_LIVE_CTE_SQL,
  type QuestionTier,
} from '../../packages/shared/src/question-order.js'

const src = join(process.cwd(), 'apps/server/data/atomkgraph.db')
if (!existsSync(src)) {
  console.error(`真库不存在：${src}`)
  process.exit(1)
}
const dst = join(tmpdir(), `akg-r61-p0-${Date.now()}.db`)
copyFileSync(src, dst)
// WAL 旁文件也要带上，否则副本可能读到旧的页
for (const ext of ['-wal', '-shm']) {
  if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext)
}

const db = openDatabase(dst)
const repo = new QuestionRepository(db)

console.log('=== P0（R61）真库验证 ===\n')

// ---- ① source ----
const srcs = db
  .prepare("SELECT source, COUNT(*) c FROM question WHERE deleted_at IS NULL AND source <> '' GROUP BY source ORDER BY c DESC")
  .all() as Array<{ source: string; c: number }>
console.log('1. source 实际取值：')
for (const r of srcs) console.log(`   ${r.source}: ${r.c} 题`)
const examN = repo.list({ source: 'exam' }).length
const allN = repo.list().length
console.log(`   → repo.list({source:'exam'}) = ${examN} 题（旧实现会返回全部 ${allN} 题）`)
console.log(`   → distinctSources() = ${JSON.stringify(repo.distinctSources())}`)

// ---- ② 失效关联 / 未关联 ----
// ⚠️ 口径必须带 `q.deleted_at IS NULL`。不带这个条件会得到 265——
// 那个数字里混进了 259 道**已软删**的题（历史测试夹具），业务上它们不在任何列表里。
const staleIds = db
  .prepare(
    `SELECT DISTINCT qk.question_id AS id
       FROM question_knowledge qk
       JOIN question q ON q.question_id = qk.question_id AND q.deleted_at IS NULL
       LEFT JOIN knowledge k ON k.knowledge_id = qk.knowledge_id
      WHERE k.knowledge_id IS NULL OR k.deleted_at IS NOT NULL`,
  )
  .all() as Array<{ id: string }>
const allQ = repo.list()
let zeroLive = 0
let staleButNoLive = 0
for (const q of allQ) {
  const live = repo.liveKnowledgeIds(q.question_id)
  const stale = repo.staleLinkCount(q.question_id)
  if (live.length === 0) zeroLive++
  if (live.length === 0 && stale > 0) staleButNoLive++
}
console.log(`\n2. 关联口径（活题）：`)
console.log(`   有失效关联的题数            = ${staleIds.length}`)
console.log(`   活关联为 0 的题数（未关联） = ${zeroLive}`)
console.log(`   其中「只有失效关联」        = ${staleButNoLive}`)
console.log(`   其中「完全零关联」          = ${zeroLive - staleButNoLive}`)
console.log(`   → 合计 = ${zeroLive}（旧口径只看得见「完全零关联」那部分）`)

// ---- ③ 层级分布 ----
const tiers: Record<QuestionTier, number> = { basic: 0, comprehensive: 0, unlinked: 0 }
const marks: Array<{
  question_id: string
  live_links: number
  tier: QuestionTier
  difficulty: number
  paper_order: number
  paper_no: string
}> = []
for (const q of allQ) {
  const live = repo.liveKnowledgeIds(q.question_id).length
  const tier = questionTier(live)
  tiers[tier] = (tiers[tier] ?? 0) + 1
  marks.push({
    question_id: q.question_id,
    live_links: live,
    tier,
    difficulty: q.difficulty,
    paper_order: 0,
    paper_no: '',
  })
}
console.log(`\n3. 层级分布（活关联口径）：`)
console.log(`   基础     (1 个关联)  = ${tiers.basic}`)
console.log(`   综合     (≥2 个关联) = ${tiers.comprehensive}`)
console.log(`   未关联   (0 个关联)  = ${tiers.unlinked}`)
console.log(`   合计 = ${tiers.basic + tiers.comprehensive + tiers.unlinked} / ${allQ.length}`)

// ---- ④ 排序一致性（真库全量） ----
// 用**生产用的 CTE 契约**（QUESTION_LIVE_CTE_SQL 定义 live）+ 生产用的 ORDER BY 生成函数
const orderSql = questionOrderSql('priority')
const liveCte = `WITH ${QUESTION_LIVE_CTE_SQL}`
const sqlOrder = (
  db
    .prepare(
      `${liveCte}
       SELECT q.question_id FROM question q LEFT JOIN live ON live.question_id = q.question_id
        WHERE q.deleted_at IS NULL ORDER BY ${orderSql}`,
    )
    .all() as Array<{ question_id: string }>
).map((r) => r.question_id)

const jsOrder = [...marks].sort((a, b) => compareQuestions(a, b)).map((r) => r.question_id)
const firstDiff = sqlOrder.findIndex((x, i) => x !== jsOrder[i])
console.log(`\n4. 真库排序一致性（${marks.length} 题）：`)
console.log(`   → ${firstDiff === -1 ? '✅ SQL 与 JS 逐位完全相同' : `❌ 第 ${firstDiff} 位分叉：${sqlOrder[firstDiff]} vs ${jsOrder[firstDiff]}`}`)

// ---- ⑤ 排序前 10 条 ----
const top = db
  .prepare(
    `${liveCte}
     SELECT q.question_id, COALESCE(live.n,0) links, q.difficulty, substr(q.content,1,36) c
       FROM question q LEFT JOIN live ON live.question_id = q.question_id
      WHERE q.deleted_at IS NULL ORDER BY ${orderSql} LIMIT 10`,
  )
  .all() as Array<{ links: number; difficulty: number; c: string }>
console.log(`\n5. priority 前 10 条（应 basic 打头、同档 difficulty 降序）：`)
for (const r of top) {
  const tier = questionTier(r.links)
  console.log(`   [${tier.padEnd(13)}] links=${r.links} diff=${r.difficulty} | ${r.c.replace(/\n/g, ' ')}`)
}

// 末尾应是 unlinked（如果存在）。
// ⚠️ 不能用 `ORDER BY <order> DESC` 来取「ASC 的末尾」——DESC 会把**所有**键一起反转
// （包括末位兜底），得到的不是同一条序列的倒序，而是另一套排列。必须正序取最后 N 条。
const all = db
  .prepare(
    `${liveCte}
     SELECT q.question_id, COALESCE(live.n,0) links
       FROM question q LEFT JOIN live ON live.question_id = q.question_id
      WHERE q.deleted_at IS NULL ORDER BY ${orderSql}`,
  )
  .all() as Array<{ links: number }>
const tail = all.slice(-3)
console.log(`\n6. 正序末 3 条关联数（应为 0 = unlinked 收尾）：${tail.map((t) => t.links).join(', ')}`)

// 分层必须严格：tier 逆序对为 0，且 unlinked 在末尾连续
const rank = (n: number): number => (n <= 0 ? 2 : n === 1 ? 0 : 1)
let violations = 0
for (let i = 1; i < all.length; i++) {
  if (rank(all[i]!.links) < rank(all[i - 1]!.links)) violations++
}
const unlinkedPos = all.map((r, i) => (r.links === 0 ? i : -1)).filter((i) => i >= 0)
const unlinkedOk =
  unlinkedPos.length === 0 ||
  (Math.min(...unlinkedPos) === all.length - unlinkedPos.length &&
    Math.max(...unlinkedPos) === all.length - 1)
console.log(`   分层逆序对数 = ${violations}（应为 0）`)
console.log(
  `   unlinked 位次 = [${unlinkedPos.length ? Math.min(...unlinkedPos) : '-'}, ${unlinkedPos.length ? Math.max(...unlinkedPos) : '-'}]` +
    ` / 共 ${all.length} 条 → ${unlinkedOk ? '✅ 末尾连续' : '❌ 不在末尾'}`,
)

closeDatabase()
// Windows 下 sqlite 句柄释放有延迟，副本清理失败是无害的（memory.md 已记录该现象）
try {
  rmSync(dst, { force: true })
  for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
} catch {
  console.log('（临时副本清理被 Windows 句柄占用，可忽略）')
}
console.log('\n✅ P0 验证完成')
