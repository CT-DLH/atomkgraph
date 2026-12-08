// 题库/知识树 SQL 性能预算测试。
//
// 为什么存在：本仓 26 个套件全是**功能**断言，没有一条管耗时——所以递归 CTE 写成
// O(n²) 时 102 条断言全绿通过（test-question-view.ts 就是这样放过的）。功能测试抓不住
// 「结果对但每次全扫已展开集合」，只有耗时与查询计划断言能抓住。
//
// 三条腿，缺一不可：
//   ① **计划断言**（最锐利）：递归步必须走 idx_knowledge_parent，出现 idx_knowledge_deleted
//      即红。SQLite 一旦被 deleted_at 的 IS NULL 勾走，join 顺序就翻成「外层扫全表 × 内层扫
//      已展开集合」= O(n²)，而计划是确定性的，不像耗时那样受机器影响。
//   ② **耗时预算**（真库副本 + 合成数据各跑一遍）。
//   ③ **规模敏感**：数据 ×10，耗时必须只 ×约 10。O(n²) 会 ×100 → 立刻红。
//
// 真库 apps/server/data/*.db 是 gitignore 的，所以合成数据那条腿是**硬**的（CI 无本地库也能跑），
// 真库那条腿存在才跑。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/test-perf-budget.ts
//      pnpm verify:perf

import { existsSync, copyFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { QuestionQueryService } from '../../packages/core/src/services/question-query-service.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { QUESTION_DEPTH_CTE_SQL, QUESTION_DOMAIN_CTE_SQL, knowledgeSubtreeCteSql } from '../../packages/shared/src/question-order.js'

let pass = 0
let fail = 0
function assert(cond: boolean, label: string, detail?: unknown): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

/** 跑 runs 次取中位数；先跑一次预热（SQLite 页缓存冷启动会虚高一个数量级）。 */
function medianMs(fn: () => unknown, runs = 5): number {
  fn()
  const ts: number[] = []
  for (let i = 0; i < runs; i++) {
    const t = performance.now()
    fn()
    ts.push(performance.now() - t)
  }
  ts.sort((a, b) => a - b)
  return ts[Math.floor(runs / 2)]!
}

// ---------------------------------------------------------------- 计划断言

/** EXPLAIN QUERY PLAN 的 detail 行（按循环嵌套顺序）。 */
function planOf(db: DB, sql: string, params: unknown[] = []): string[] {
  const st = db.prepare('EXPLAIN QUERY PLAN ' + sql)
  return (
    (params.length ? st.all(...params) : st.all()) as Array<{ detail: string }>
  ).map((r) => r.detail.trim())
}

/**
 * EXPLAIN QUERY PLAN 里「递归步」那一段（`RECURSIVE STEP` 之后的行）。
 *
 * 只比这一段的索引，不比整份计划：锚点分支（`SETUP`）走 `idx_knowledge_deleted` 是**对的**
 * ——它只扫一次 `parent_id IS NULL` 的根。病在递归步：那里一旦被勾走，join 顺序翻成
 * 「外层扫全部活节点 × 内层 SCAN 已展开集合」= O(n²)。
 */
function recursiveStepOf(plan: string[]): string {
  const i = plan.findIndex((d) => d.includes('RECURSIVE STEP'))
  return (i >= 0 ? plan.slice(i + 1) : plan).join(' | ')
}

function assertBudget(tag: string, m: ReturnType<typeof measure>, b: Budget): void {
  assert(m.depth <= b.depthCte, `${tag} 递归 depth CTE ≤ ${b.depthCte}ms`, `${m.depth.toFixed(1)}ms`)
  // up / sub 与 depth 同病同源（递归步被 deleted_at 勾走），一并守住
  assert(m.up <= b.depthCte, `${tag} 递归 up(根) CTE ≤ ${b.depthCte}ms`, `${m.up.toFixed(1)}ms`)
  assert(m.sub <= b.depthCte, `${tag} 递归 sub(子树) CTE ≤ ${b.depthCte}ms`, `${m.sub.toFixed(2)}ms`)
  assert(m.queryOne <= b.queryOne, `${tag} questions?limit=1 ≤ ${b.queryOne}ms`, `${m.queryOne.toFixed(1)}ms`)
  assert(
    m.scopedQuery <= b.queryOne,
    `${tag} 范围内 questions?limit=1 ≤ ${b.queryOne}ms`,
    `${m.scopedQuery.toFixed(1)}ms`,
  )
  assert(m.groups <= b.groups, `${tag} groupsByKnowledge ≤ ${b.groups}ms`, `${m.groups.toFixed(1)}ms`)
  const kb = (n: number) => `${(n / 1024).toFixed(0)}KB`
  assert(
    m.treeNavBytes <= b.treeBytes,
    `${tag} 侧栏导航树 ≤ ${Math.round(b.treeBytes / 1024)}KB`,
    kb(m.treeNavBytes),
  )
  // 瘦身必须真的瘦：导航版若超过完整版的 1/4，说明正文之类的大字段又漏回来了
  assert(
    m.treeNavBytes * 4 < m.treeFullBytes,
    `${tag} 导航树 < 完整树的 1/4（大字段没漏回侧栏）`,
    `${kb(m.treeNavBytes)} vs ${kb(m.treeFullBytes)}`,
  )
  for (const [name, plan] of Object.entries(m.plans)) {
    const step = recursiveStepOf(plan)
    assert(!step.includes('idx_knowledge_deleted'), `${tag} ${name} 递归步未被 idx_knowledge_deleted 勾走`, step)
    assert(step.includes('idx_knowledge_parent'), `${tag} ${name} 递归步走 parent_id 索引`, step)
  }
}

// ---------------------------------------------------------------- 合成数据

/**
 * 造一棵 nodeCount 节点的树（三分叉，同 gen-synthetic.ts 的形状）+ 每 5 个节点一道题。
 *
 * 刻意包含两类脏数据，否则测不出真实计划：
 *   · 约 10% 软删（`deleted_at` 非空）——这是勾走 idx_knowledge_deleted 的那根胡萝卜；
 *   · 约 8% 标为 is_orphan 的暂存根——顶级根的判据要带它。
 */
function buildSynthetic(nodeCount: number): DB {
  const db = openDatabase(':memory:')
  const now = new Date().toISOString()
  const insK = db.prepare(
    `INSERT INTO knowledge(knowledge_id, title, content, parent_id, knowledge_type, difficulty,
        sort_order, content_hash, deleted_at, is_orphan, create_time, update_time)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  const insQ = db.prepare(
    `INSERT INTO question(question_id, type, content, answer, difficulty, content_hash,
        source, create_time, update_time)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  )
  const insLink = db.prepare(
    `INSERT INTO question_knowledge(question_id, knowledge_id, source, create_time) VALUES(?,?,?,?)`,
  )
  const types = ['mechanism', 'derivation', 'fact', 'argument', 'skill']
  db.transaction(() => {
    for (let i = 0; i < nodeCount; i++) {
      const parentId = i === 0 ? null : `k${Math.max(0, Math.floor((i - 1) / 3))}`
      const deleted = i % 10 === 7 ? now : null
      const orphan = i % 13 === 11 ? 1 : 0
      insK.run(
        `k${i}`,
        `知识点 ${i}`,
        `第 ${i} 个知识点的占位正文，长度贴近真实条目。`,
        parentId,
        types[i % 5],
        0.2 + (i % 5) * 0.15,
        i,
        `h${i}`,
        deleted,
        orphan,
        now,
        now,
      )
    }
    const qCount = Math.floor(nodeCount / 5)
    for (let i = 0; i < qCount; i++) {
      insQ.run(
        `q${i}`,
        i % 4 === 0 ? 'multiple' : 'single',
        `合成题目 ${i}：设 f(x)=x^2+${i}，求其极小值点。`,
        String(i % 7),
        0.2 + (i % 5) * 0.15,
        `qh${i}`,
        'manual',
        now,
        now,
      )
      // 1~2 条关联，指向一定存在的节点（不故意造悬空外键，开 FK 会直接抛）
      const a = (i * 3) % nodeCount
      insLink.run(`q${i}`, `k${a}`, 'manual', now)
      if (i % 3 === 0) insLink.run(`q${i}`, `k${(a + 1) % nodeCount}`, 'manual', now)
    }
  })()
  return db
}

/** 顶级根里最大的那棵子树的根——scopeCondition 的递归子树以它为参数跑。 */
function biggestRoot(db: DB): string {
  const row = db
    .prepare(
      `SELECT knowledge_id AS id FROM knowledge
        WHERE parent_id IS NULL AND deleted_at IS NULL AND is_orphan = 0
        ORDER BY knowledge_id LIMIT 1`,
    )
    .get() as { id: string } | undefined
  return row?.id ?? 'k0'
}

// ---------------------------------------------------------------- 断言集合

interface Budget {
  depthCte: number
  queryOne: number
  groups: number
  /** 侧栏导航树（`?slim=1`）的 JSON 字节上限 */
  treeBytes: number
}

const BUDGET_1x: Budget = { depthCte: 10, queryOne: 80, groups: 100, treeBytes: 250 * 1024 }
// 10× 数据：线性放大的容忍上限取 8×（留 20% 余量给缓存效应），O(n²) 会慢 100× 必然红
const BUDGET_10x: Budget = {
  depthCte: BUDGET_1x.depthCte * 8,
  queryOne: BUDGET_1x.queryOne * 8,
  groups: BUDGET_1x.groups * 8,
  // 树的字节数本来就是节点数的线性函数，10× 数据允许它长到 8×
  treeBytes: BUDGET_1x.treeBytes * 8,
}

function measure(db: DB) {
  const svc = new QuestionQueryService(db)
  const rootId = biggestRoot(db)

  const depthSql = `WITH RECURSIVE ${QUESTION_DEPTH_CTE_SQL} SELECT COUNT(*) AS c, MAX(d) AS mx FROM depth`
  const upSql = `WITH RECURSIVE ${QUESTION_DOMAIN_CTE_SQL.split(', domains')[0]}
     SELECT COUNT(*) AS c FROM up`
  const subSql = `WITH RECURSIVE ${knowledgeSubtreeCteSql('SELECT ?')} SELECT COUNT(*) AS c FROM sub`

  return {
    depth: medianMs(() => db.prepare(depthSql).get()),
    up: medianMs(() => db.prepare(upSql).get()),
    sub: medianMs(() => db.prepare(subSql).get(rootId)),
    // 侧栏导航树的响应体大小（JSON.stringify 是 HTTP 载荷的忠实代理：
    // 同一条 treeNav() 结果，Fastify 序列化出来的就是这个字节数量级）。
    treeNavBytes: Buffer.byteLength(JSON.stringify(new KnowledgeService(db).treeNav()), 'utf8'),
    // 完整树（默认路径）留作对照：瘦身端点如果哪天又开始夹带正文，这个比值会告。
    treeFullBytes: Buffer.byteLength(JSON.stringify(new KnowledgeService(db).tree()), 'utf8'),
    queryOne: medianMs(() => svc.query({ limit: 1 })),
    // 侧栏点节点 = 带范围的列表首页。范围条件是一段 `EXISTS(... IN (子树 CTE))`，
    // 与「全部」那条路径的计划完全不同，必须单独量——否则「点树节点变慢」这类
    // 用户反馈根本不在断言覆盖范围内。
    scopedQuery: medianMs(() => svc.query({ scope: { kind: 'knowledge', id: rootId }, limit: 1 })),
    queryPage: medianMs(() => svc.query({ limit: 50 })),
    groups: medianMs(() => svc.groupsByKnowledge({})),
    facets: medianMs(() => svc.facets({})),
    plans: {
      depth: planOf(db, depthSql.replace('SELECT COUNT(*) AS c, MAX(d) AS mx FROM depth', 'SELECT * FROM depth')),
      up: planOf(db, upSql.replace('SELECT COUNT(*) AS c FROM up', 'SELECT * FROM up')),
      sub: planOf(db, subSql.replace('SELECT COUNT(*) AS c FROM sub', 'SELECT * FROM sub'), [rootId]),
    },
  }
}

function report(tag: string, m: ReturnType<typeof measure>): void {
  console.log(
    `[${tag}] depth=${m.depth.toFixed(1)} up=${m.up.toFixed(1)} sub=${m.sub.toFixed(2)} ` +
      `query(1)=${m.queryOne.toFixed(1)} query范围内(1)=${m.scopedQuery.toFixed(1)} ` +
      `query(50)=${m.queryPage.toFixed(1)} groups=${m.groups.toFixed(1)} facets=${m.facets.toFixed(1)} ` +
      `导航树=${(m.treeNavBytes / 1024).toFixed(0)}KB(完整 ${(m.treeFullBytes / 1024).toFixed(0)}KB)`,
  )
}

// ---------------------------------------------------------------- 主流程

console.log('=== 合成数据 1×（1500 节点）===')
const db1 = buildSynthetic(1500)
const m1 = measure(db1)
report('1×', m1)
assertBudget('1×', m1, BUDGET_1x)
db1.close()

console.log('\n=== 合成数据 10×（15000 节点）===')
const db10 = buildSynthetic(15000)
const m10 = measure(db10)
report('10×', m10)
assertBudget('10×', m10, BUDGET_10x)
db10.close()

console.log('\n=== 规模敏感（数据 ×10，耗时只能约 ×10）===')
const ratio = (a: number, b: number) => (b > 0.05 ? a / b : 1)
for (const key of ['depth', 'up', 'sub', 'queryOne', 'scopedQuery', 'groups'] as const) {
  const r = ratio(m10[key], m1[key])
  assert(r <= 30, `${key} 的 10× 数据耗时增幅 ≤ 30×（O(n²) 会到 100×）`, `×${r.toFixed(1)}`)
}

console.log('\n=== 真库副本（存在才跑）===')
const src = join(process.cwd(), 'apps/server/data/atomkgraph.db')
if (existsSync(src)) {
  const dst = join(tmpdir(), `akg-perf-${Date.now()}.db`)
  copyFileSync(src, dst)
  for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext)
  const db = openDatabase(dst)
  const m = measure(db)
  report('真库', m)
  // 体积预算必须按**节点数**缩放：BUDGET_1x 的 treeBytes 是按合成 1500 节点标定的，
  // 而真库已长到 2920 节点（2026-12-07），直接套 250KB 等于在断言「库别变大」——
  // 它红的时候真正超标的是节点数，不是「正文漏进侧栏」。
  // 防泄漏的判据是下面那条比例断言（导航 ≤ 完整树 1/4），那条与规模无关，必须留着。
  const realNodes = (
    db.prepare('SELECT COUNT(*) AS n FROM knowledge WHERE deleted_at IS NULL').get() as { n: number }
  ).n
  // 每节点 260B：实测真库 1938 活节点 / 380KB ≈ 200B/节点（合成树 89B/节点，
  // 因为真库标题更长、path 更深），留 30% 余量。这既容许库继续长大，
  // 又能抓住「正文/大字段漏进侧栏」（那会让每节点一跃到 KB 级）。
  const realBudget: Budget = { ...BUDGET_1x, treeBytes: Math.ceil(260 * realNodes) }
  assertBudget('真库', m, realBudget)
  db.close()
  rmSync(dst, { force: true })
  for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
} else {
  console.log(`  (跳过：${src} 不存在，真库是 gitignore 的本机数据)`)
}

console.log('')
console.log(fail === 0 ? `✅ 性能预算全部达标（${pass}/${pass}）` : `❌ ${fail}/${pass + fail} 项超预算`)
process.exit(fail === 0 ? 0 : 1)
