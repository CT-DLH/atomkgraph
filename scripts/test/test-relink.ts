// R61 重挂载服务 测试（P2）
//
// 覆盖：
//   §1 findRelinkTargets 的口径与视图「未关联」逐字一致（这是本模块最容易写错的地方：
//      两处口径不一致的症状是「视图里 18 道、重挂只处理 12 道」）
//   §2 四种结局各有归宿：linked / no_candidate / failed，且**不硬凑**
//   §3 apply=false 不写库、apply=true 才写；写边时 is 不影响原有失效边
//   §4 pruneStaleLinks 默认干跑、真删需显式 false、报告 orphaned
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/test-relink.ts

import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { QuestionQueryService } from '../../packages/core/src/services/question-query-service.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import {
  findRelinkTargets,
  relinkQuestions,
  pruneStaleLinks,
} from '../../packages/core/src/services/relink-service.js'
import type { DB } from '../../packages/core/src/db/connection.js'
import type { ChatFn } from '../../packages/core/src/ingest/extract.js'

let pass = 0
let fail = 0
function assert(cond: boolean, label: string, detail?: unknown): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  }
}

const src = join(process.cwd(), 'apps/server/data/atomkgraph.db')
if (!existsSync(src)) {
  console.error(`真库不存在：${src}`)
  process.exit(1)
}
const dst = join(tmpdir(), `akg-relink-${Date.now()}.db`)
copyFileSync(src, dst)
for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext)

const db: DB = openDatabase(dst)
const svc = new QuestionQueryService(db)
const repo = new QuestionRepository(db)

// ===========================================================================
console.log('\n[R61] §1 目标选取口径与视图一致')
// ===========================================================================
const targets = findRelinkTargets(db)
const viewUnassigned = svc.query({ scope: { kind: 'unassigned' }, limit: 200 })
// 数量是**数据事实**，不能写死（旧版写死 18，题库一动就假红）。真正的守护是下面
// 1-2/1-3 的「两处同源」：重挂目标集必须与视图「未关联」逐字一致。
assert(targets.length > 0, `1-1 找到 ${targets.length} 道待重挂的题（非空）`, targets.length)
assert(
  targets.length === viewUnassigned.scope.total,
  '1-2 与视图「未关联」计数**完全一致**（两处同源）',
  { relink: targets.length, view: viewUnassigned.scope.total },
)
// 逐 id 比对，不只是数量相等（数量相等但集合不同是更隐蔽的错误）
const targetIds = new Set(targets.map((t) => t.question_id))
const viewIds = new Set(viewUnassigned.items.map((i) => i.question_id))
assert(
  targetIds.size === viewIds.size && [...targetIds].every((id) => viewIds.has(id)),
  '1-3 集合逐个相同（不只是数量相同）',
  {
    onlyInRelink: [...targetIds].filter((id) => !viewIds.has(id)),
    onlyInView: [...viewIds].filter((id) => !targetIds.has(id)),
  },
)

const neverLinked = targets.filter((t) => t.stale_links === 0)
const hadStale = targets.filter((t) => t.stale_links > 0)
// 同样不写死 12/6（旧快照）；守的是「两类互斥且覆盖全部」+「两种形态都真实存在」。
assert(
  neverLinked.length + hadStale.length === targets.length,
  `1-4 两类互斥且覆盖全部（${neverLinked.length} 从未挂 / ${hadStale.length} 有失效边）`,
  neverLinked.length + hadStale.length,
)
assert(
  neverLinked.length > 0 && hadStale.length > 0,
  `1-5 两种待重挂形态都出现（${neverLinked.length} / ${hadStale.length}）`,
  { neverLinked: neverLinked.length, hadStale: hadStale.length },
)

// 后面 §2~§4 的计数全部对齐这两个实测值，不再写死数字：
// N = 初始待重挂题数；S = 其中带失效边的题数（每道恰好 1 条死边，所以 S 也是死边条数）。
const N = targets.length
const S = hadStale.length
// 死边**条数**与「带死边的题数」不是一回事：一道题可能挂了 2 个都已删的节点
// （实测 §4 时 4 条边 / 3 道题）。两个口径分开算，否则 4-2 会与 4-3 打架。
const S_EDGES = targets.reduce((a, t) => a + t.stale_links, 0)
// pruneStaleLinks 默认扫**全库**活题的死边；本测试只关心这批目标题，必须显式收敛，
// 否则「全库 4 条 / 目标里 3 条」会让 4-2 的期望值与实现口径打架。
const TARGET_IDS = targets.map((t) => t.question_id)

// 已经有活关联的题**不能**出现在目标里（否则会重复挂边）
const withLive = repo.list({ limit: 5 })
assert(
  withLive.every((q) => !targetIds.has(q.question_id)),
  '1-6 已有活关联的题不参与重挂',
)

// 指定 question_ids 时只处理指定的
const one = findRelinkTargets(db, { questionIds: [targets[0]!.question_id] })
assert(one.length === 1 && one[0]!.question_id === targets[0]!.question_id, '1-7 可指定单题')
const none = findRelinkTargets(db, { questionIds: ['q_does_not_exist'] })
assert(none.length === 0, '1-8 不存在的 id 返回空（不报错）')

// ===========================================================================
console.log('\n[R61] §2 四种结局都有归宿')
// ===========================================================================
// 假模型：给**一批里的每道题**都挂到 K2（树里的第 2 个编号）。
//
// ⚠️ 必须按批回答：`linkQuestions` 默认 `batchSize=5`，把 5 道题的题干
// 用 `Q1…Q5` 编号一起送进一次调用（见 link.ts 的 runBatch）。只回 `q:1`
// 的话每批只有第一道题有 picks——18 道里只有 4 道挂上，而统计看上去「跑了 4 次调用」，
// 很容易被误读成「模型没选中剩下的」。这里回 q1..q8 覆盖任何批大小。
const picksFor = (n: number): string =>
  JSON.stringify({
    picks: Array.from({ length: n }, (_, i) => ({
      q: i + 1,
      nodes: [{ id: 'K2', confidence: 0.9, reason: '测试' }],
    })),
  })

const chatAll: ChatFn = async () => ({
  content: picksFor(8),
  finish_reason: 'stop',
  truncated: false,
})

// 先只跑一道，避免动到全部 18 道（后面的用例还要用它们）
const dryOne = await relinkQuestions({
  db,
  chat: chatAll,
  questionIds: [targets[0]!.question_id],
  apply: false,
})
assert(dryOne.targets === 1, '2-1 只处理指定的 1 道', dryOne.targets)
assert(dryOne.linked === 1, '2-2 判为 linked', dryOne.linked)
assert(dryOne.items.length === 1, '2-3 每条目标都有结果（不静默丢题）', dryOne.items.length)
assert(dryOne.items[0]!.status === 'linked', '2-4 状态为 linked')
assert(dryOne.items[0]!.picks.length > 0, '2-5 有 picks')
assert(dryOne.links > 0, '2-6 dry-run 也给出「会写几条」的预估（不是 0）', dryOne.links)

// dry-run 不写库
assert(
  repo.liveKnowledgeIds(targets[0]!.question_id).length === 0,
  '2-7 dry-run **没有**写库',
  repo.liveKnowledgeIds(targets[0]!.question_id).length,
)
assert(
  findRelinkTargets(db).length === N,
  `2-8 dry-run 后待重挂数不变（${N}）`,
  findRelinkTargets(db).length,
)

// 模型说「没有合适节点」
const chatNone: ChatFn = async () => ({
  content: JSON.stringify({ picks: [] }),
  finish_reason: 'stop',
  truncated: false,
})
const noneRes = await relinkQuestions({
  db,
  chat: chatNone,
  questionIds: [targets[0]!.question_id],
  apply: false,
})
assert(noneRes.no_candidate === 1, '2-9 模型没选节点 → no_candidate', noneRes.no_candidate)
assert(noneRes.failed === 0, '2-10 不算 failed（两者处置不同：前者人工挂，后者可重跑）')
assert(noneRes.items[0]!.reason.length > 0, '2-11 给出原因', noneRes.items[0]!.reason)

// 模型调用抛错
const chatThrow: ChatFn = async () => {
  throw new Error('模拟网络超时 timeout')
}
const failRes = await relinkQuestions({
  db,
  chat: chatThrow,
  questionIds: [targets[0]!.question_id],
  apply: false,
})
assert(failRes.failed === 1, '2-12 模型调用失败 → failed（不是 no_candidate）', failRes.failed)
assert(failRes.linked === 0 && failRes.no_candidate === 0, '2-13 failed 不混进其它计数')
assert(failRes.items[0]!.status === 'failed', '2-14 状态为 failed')
assert(
  /超时|timeout|失败/i.test(failRes.items[0]!.reason),
  '2-15 失败原因保留原文（便于判断是超时还是别的问题）',
  failRes.items[0]!.reason,
)

// 模型输出坏 JSON
const chatBadJson: ChatFn = async () => ({
  content: '这不是 JSON',
  finish_reason: 'stop',
  truncated: false,
})
const badJsonRes = await relinkQuestions({
  db,
  chat: chatBadJson,
  questionIds: [targets[0]!.question_id],
  apply: false,
})
assert(badJsonRes.failed === 1, '2-16 坏 JSON → failed', badJsonRes.failed)

// 「不硬凑」：minConfidence 不给就别放宽。模型给 0.2 的把握，默认阈值 0.4 应丢弃
const chatLowConf: ChatFn = async () => ({
  content: JSON.stringify({
    picks: [{ q: 1, nodes: [{ id: 'K2', confidence: 0.2, reason: '不太确定' }] }],
  }),
  finish_reason: 'stop',
  truncated: false,
})
const lowConf = await relinkQuestions({
  db,
  chat: chatLowConf,
  questionIds: [targets[0]!.question_id],
  apply: false,
})
assert(
  lowConf.linked === 0 && lowConf.no_candidate === 1,
  '2-17 把握不足（0.2 < 0.4）不挂边——宁可少挂（不硬凑）',
  { linked: lowConf.linked, no_candidate: lowConf.no_candidate },
)
assert(lowConf.stats.low_confidence > 0, '2-18 统计里记下「把握不足被丢弃」', lowConf.stats.low_confidence)

// 空目标集：直接返回全 0，不报错
const emptyRes = await relinkQuestions({
  db,
  chat: chatAll,
  questionIds: ['q_nope'],
})
assert(emptyRes.targets === 0 && emptyRes.links === 0, '2-19 空目标集返回全 0（不报错）')
assert(emptyRes.items.length === 0, '2-20 items 为空数组')

// ===========================================================================
console.log('\n[R61] §3 真写：apply=true')
// ===========================================================================
const before = findRelinkTargets(db).length
assert(before === N, `3-1 写之前仍是 ${N}`, before)

// 真跑全部 18 道（用假模型）
const applied = await relinkQuestions({ db, chat: chatAll, apply: true })
assert(applied.targets === N, `3-2 处理 ${N} 道`, applied.targets)
assert(applied.linked === N, `3-3 全部挂上`, applied.linked)
assert(applied.links === N, `3-4 写入 ${N} 条边`, applied.links)

const after = findRelinkTargets(db)
assert(after.length === 0, '3-5 待重挂数降到 0', after.length)
assert(
  svc.query({ scope: { kind: 'unassigned' }, limit: 1 }).scope.total === 0,
  '3-6 视图「未关联」也降到 0（两处口径同步）',
  svc.query({ scope: { kind: 'unassigned' }, limit: 1 }).scope.total,
)

// 关键：原有的失效边**没被动过**（写边用 overwrite:false 的理由）
const stillStale = targets.filter((t) => t.stale_links > 0)
let preserved = 0
for (const t of stillStale) {
  if (repo.staleLinkCount(t.question_id) === t.stale_links) preserved++
}
assert(
  preserved === stillStale.length,
  '3-7 原有失效边全部保留（overwrite:false——删了就真没了，保留可在恢复时复活）',
  { total: stillStale.length, preserved },
)

// 再跑一次：已有活关联 → 不在目标里 → 不叠边
const second = await relinkQuestions({ db, chat: chatAll, apply: true })
assert(second.targets === 0, '3-8 重跑时目标为空（不重复挂边）', second.targets)
assert(second.links === 0, '3-9 不叠边', second.links)

// 幂等性：边数不变
const totalLinks = targets.reduce((n, t) => n + repo.liveKnowledgeIds(t.question_id).length, 0)
assert(totalLinks === N, `3-10 ${N} 道题共 ${N} 条活关联（没有叠加）`, totalLinks)

// ===========================================================================
console.log('\n[R61] §4 pruneStaleLinks')
// ===========================================================================
// 干跑：只报告
const dry = pruneStaleLinks(db, { questionIds: TARGET_IDS })
assert(dry.dry_run === true, '4-1 默认干跑')
assert(dry.edges === S_EDGES, `4-2 报告 ${S_EDGES} 条失效边（分布在 ${S} 道题上）`, dry.edges)
assert(dry.questions === S, `4-3 涉及 ${S} 道题`, dry.questions)
assert(dry.orphaned.length === 0, '4-4 没有题会因此变成孤儿（它们刚挂上了活关联）', dry.orphaned.length)

// 干跑不写库
assert(pruneStaleLinks(db, { questionIds: TARGET_IDS }).edges === S_EDGES, '4-5 反复干跑结果稳定（没写库）')

// 真删
const pruned = pruneStaleLinks(db, { dryRun: false, questionIds: TARGET_IDS })
assert(pruned.dry_run === false, '4-6 显式 dryRun:false 才真删')
assert(pruned.edges === S_EDGES, `4-7 删掉 ${S} 条`, pruned.edges)
assert(pruneStaleLinks(db, { questionIds: TARGET_IDS }).edges === 0, '4-8 删完再查为 0')

// ===========================================================================
console.log('\n[R61] §5 prune 的 orphaned 报告')
// ===========================================================================
// 造一道「只有失效边」的题，验证 prune 会把它报成 orphaned
const kn = db.prepare("SELECT knowledge_id id FROM knowledge WHERE deleted_at IS NULL LIMIT 1").get() as { id: string }
const q = repo.create({ content: 'R61 prune 测试题：只有一条失效边' })
const nowIso = new Date().toISOString()
db.prepare(
  "INSERT INTO question_knowledge (question_id, knowledge_id, source, confidence, create_time) VALUES (?, ?, 'manual', 1, ?)",
).run(q.question_id, kn.id, nowIso)
assert(repo.liveKnowledgeIds(q.question_id).length === 1, '5-1 先挂上一条活关联')
// 软删目标节点 → 那条边变成失效边
db.prepare('UPDATE knowledge SET deleted_at = ? WHERE knowledge_id = ?').run(nowIso, kn.id)
assert(repo.liveKnowledgeIds(q.question_id).length === 0, '5-2 目标软删后活关联归 0')
assert(repo.staleLinkCount(q.question_id) === 1, '5-3 失效关联 = 1')

const dry2 = pruneStaleLinks(db, { questionIds: [q.question_id] })
assert(dry2.edges === 1, '5-4 该题有 1 条待清理的失效边', dry2.edges)
assert(
  dry2.orphaned.includes(q.question_id),
  '5-5 该题被报为 orphaned（清完就真没归属了，UI 要提示）',
  dry2.orphaned,
)

// 恢复知识点 → 边自动复活（这就是「保边不删」的价值）
db.prepare('UPDATE knowledge SET deleted_at = NULL WHERE knowledge_id = ?').run(kn.id)
assert(repo.liveKnowledgeIds(q.question_id).length === 1, '5-6 恢复知识点后关联自动复活')

closeDatabase()
try {
  rmSync(dst, { force: true })
  for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
} catch {
  /* Windows 句柄延迟，无害 */
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail > 0) process.exit(1)
