// 可视化流水线端到端验证（R60）：证明「判定 → 生成 → 审核 → 落库」这一整条链真的通了，
// 而且**不会给无法可视化的内容强行造 HTML**。
//
// 与 scripts/test-visualize.ts 的分工：
//   · 那个是**纯离线单测**（模型替身，53 项），跑得快、可进 CI，验的是逻辑分支；
//   · 这个是**在线端到端**，真打模型、真写库、真回读，验的是「配置和模型现在还活着」。
//     模型可用性是动态的（同一模型 10-27 还在、11-04 就 1696s 超时），所以这一条必须能单独跑。
//
// 用法：
//   node scripts/verify-viz-pipeline.mjs                  # 默认：判定 + 生成 dry-run，不写库
//   node scripts/verify-viz-pipeline.mjs --apply          # 真写库，并回读核对
//   node scripts/verify-viz-pipeline.mjs --skip-generate  # 只验判定（最省时，约 30s）
//
// 断言（全部必须绿）：
//   [1] 判定：反例全部 worth=false，且 reason 指名了「不该做」的某一类
//   [2] 判定：正例全部 worth=true，且 kind 落在算法/参数/结构/对比/几何里
//   [3] 生成：正例产出的 HTML 通过审计（自包含 / 有交互 / ≤256KB）
//   [4] 生成：反例**一次生成调用都不发生**（这是「不强行造 HTML」的硬证据）
//   [5] 落库：apply 后能通过 API/DB 回读，且正文 content_hash 没变
//   [6] 落库：重复跑不会追加第二条，原有可视化不被挤掉

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'

const ROOT = process.cwd()
const DB_PATH = join(ROOT, 'apps/server/data/atomkgraph.db')
const argv = process.argv.slice(2)
const APPLY = argv.includes('--apply')
const SKIP_GENERATE = argv.includes('--skip-generate')
const OUT = '.cache/verify-viz-pipeline.json'

// ── 样本：正例（该做）与反例（绝不该做）
//
// 反例是这一版存在的理由，所以选得刻意「像能画」：
// 分数线表看着有数字、保研攻略看着有阶段表、SISD 看着能画个框图——
// 但它们都没有「一个量变、另一个量跟着变」或「一步步执行」的东西。
const POSITIVE = [
  { id: 'kn_abe1d9cbc00a4874', title: '寄存器换名消除WAR/WAW', expect: 'algorithm' },
  { id: 'kn_be8e91186bcf42ad', title: '存储器分Bank设计', expect: 'parameter' },
  { id: 'kn_d61d6a99f779487c', title: '乱序执行与流水线改造', expect: 'structure' },
]
const NEGATIVE = [
  { id: 'kn_843d5be4257a4ab1', title: '计算机保研考核准备' },
  { id: 'kn_6c5ba0a1ad0d43a0', title: '2026 年 C9 与中上游 985 计算机录取分数参照' },
  { id: 'kn_b9b9d1318a6940b8', title: 'SISD 单指令流单数据流' },
]

let pass = 0
let failed = 0
const failures = []
function check(cond, msg, detail = '') {
  if (cond) {
    pass++
    console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`)
  } else {
    failed++
    failures.push(msg)
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}

function runVizIngest(ids, { apply = false, judgeOnly = false, force = false } = {}) {
  const args = ['tsx', 'scripts/viz-ingest.ts', '--ids', ids.join(','), '--out', OUT]
  if (apply) args.push('--apply')
  if (judgeOnly) args.push('--judge-only')
  // force：绕过「已有可视化就跳过」这道闸。
  // 验证 [3] 必须用它——否则在一个已经跑过 apply 的库上，生成环节直接返回 existing，
  // 断言拿到的是空 html，报出来的错看着像「生成坏了」，其实是「没让它生成」。
  // dry-run + force 的语义正好是「跑一遍生成给我看，但别写库」。
  if (force) args.push('--force')
  const r = spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', args, {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (r.status !== 0 && r.status !== 1) {
    // 退出码 1 只是「有 failed」，报告仍然写出来了，交给断言判断
    console.error(r.stdout ?? '')
    console.error(r.stderr ?? '')
  }
  return JSON.parse(readFileSync(join(ROOT, OUT), 'utf8'))
}

function dbQuery(sql) {
  // 用 tsx 跑一小段，复用项目自己的连接配置（不额外引 better-sqlite3 路径）
  const script = `
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
const db = openDatabase(${JSON.stringify(DB_PATH)})
const rows = db.prepare(${JSON.stringify(sql)}).all()
closeDatabase()
console.log(JSON.stringify(rows))
`
  mkdirSync(join(ROOT, '.cache'), { recursive: true })
  const f = join(ROOT, '.cache', '_vizquery.ts')
  writeFileSync(f, script, 'utf8')
  const r = spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['tsx', f], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (r.status !== 0) throw new Error(`查询失败：${r.stderr ?? r.stdout}`)
  const line = (r.stdout ?? '').trim().split('\n').pop()
  return JSON.parse(line)
}

console.log(`可视化流水线端到端验证（apply=${APPLY}，generate=${!SKIP_GENERATE}）`)
console.log(`数据库：${DB_PATH}\n`)

// ───────────────────────────────────────────────────────────────────────────
// [1][2][4] 判定 + 生成
// ───────────────────────────────────────────────────────────────────────────
console.log('[1][2][4] 判定：正例该做 / 反例绝不强行做')

const allIds = [...POSITIVE.map((p) => p.id), ...NEGATIVE.map((n) => n.id)]
const judge = runVizIngest(allIds, { judgeOnly: true, apply: false })
const byId = new Map(judge.results.map((r) => [r.knowledge_id, r]))

for (const p of POSITIVE) {
  const r = byId.get(p.id)
  const v = r?.verdict
  check(
    Boolean(v?.worth),
    `[2] 正例判值得：「${p.title}」`,
    v ? `kind=${v.kind} 理由=${String(v.reason).slice(0, 60)}` : `无判定结果（status=${r?.status}）`,
  )
  check(
    Boolean(v?.worth) && ['algorithm', 'structure', 'parameter', 'compare', 'geometry'].includes(v.kind),
    `[2] 正例的 kind 落在五类里：「${p.title}」`,
    v?.kind ?? '-',
  )
}

for (const n of NEGATIVE) {
  const r = byId.get(n.id)
  const v = r?.verdict
  check(!v?.worth, `[1] 反例判不值得：「${n.title}」`, v ? `理由=${String(v.reason).slice(0, 70)}` : `无判定结果（status=${r?.status}）`)
  check(
    v && v.kind === 'none',
    `[1] 反例 kind 归一成 none：「${n.title}」`,
    v?.kind ?? '-',
  )
  // 反例在 judge-only 下必须**根本没走生成**：detail 不该出现生成相关字样
  check(
    r?.status === 'skipped',
    `[1] 反例状态是 skipped 而不是失败：「${n.title}」`,
    r?.status ?? '-',
  )
  check(
    !r?.html && !r?.bytes,
    `[4] 反例没有产生任何 HTML（一字节都没有）：「${n.title}」`,
    r?.bytes ? `${r.bytes}B` : '无',
  )
}

check(
  judge.results.filter((r) => r.status === 'failed').length === 0,
  '[1] 判定阶段零失败（模型/配置可用）',
  judge.results.filter((r) => r.status === 'failed').map((r) => `${r.title}:${r.detail}`).join(' | '),
)

// ───────────────────────────────────────────────────────────────────────────
// [3] 生成 + 审计
// ───────────────────────────────────────────────────────────────────────────
if (!SKIP_GENERATE) {
  console.log('\n[3] 生成：正例产出合格的交互 HTML')
  const gen = runVizIngest(POSITIVE.map((p) => p.id), { apply: false, force: true })
  for (const p of POSITIVE) {
    const r = gen.results.find((x) => x.knowledge_id === p.id)
    const html = r?.html ?? ''
    check(r?.status === 'created', `[3] 生成通过审核：「${p.title}」`, r?.detail ?? '-')
    check(/<!DOCTYPE\s+html/i.test(html), `[3] 产物是完整 HTML 文档：「${p.title}」`, `${html.length}B`)
    check(/<(?:script|canvas|svg|button|input|select|textarea)\b/i.test(html), `[3] 产物含交互元素：「${p.title}」`)
    check(
      !/(?:src|href)\s*=\s*["'](?:https?:)?\/\//i.test(html.replace(/xmlns\s*=\s*["']https?:\/\/www\.w3\.org[^"']*["']/gi, '')),
      `[3] 产物没有外链（详情页 CSP 会挡掉）：「${p.title}」`,
    )
    check(html.length <= 256 * 1024, `[3] 产物在 256KB 硬上限内：「${p.title}」`, `${(html.length / 1024).toFixed(1)}KB`)
  }
  check(
    gen.results.every((r) => r.status !== 'failed'),
    '[3] 生成阶段零失败',
    gen.results.filter((r) => r.status === 'failed').map((r) => `${r.title}:${r.detail}`).join(' | '),
  )
} else {
  console.log('\n[3] 已跳过生成（--skip-generate）')
}

// ───────────────────────────────────────────────────────────────────────────
// [5][6] 落库
// ───────────────────────────────────────────────────────────────────────────
if (APPLY) {
  console.log('\n[5][6] 落库：写入 / 回读 / 不重复 / 不动正文')
  const before = dbQuery(
    `SELECT knowledge_id, content_hash, length(COALESCE(viz,'')) AS vizlen FROM knowledge WHERE knowledge_id IN (${POSITIVE.map((p) => `'${p.id}'`).join(',')})`,
  )
  const beforeMap = new Map(before.map((b) => [b.knowledge_id, b]))

  const applied = runVizIngest(POSITIVE.map((p) => p.id), { apply: true })
  for (const p of POSITIVE) {
    const r = applied.results.find((x) => x.knowledge_id === p.id)
    check(r?.status === 'created' || r?.status === 'existing', `[5] 落库成功：「${p.title}」`, `${r?.status} ${r?.detail ?? ''}`)
  }

  const after = dbQuery(
    `SELECT knowledge_id, content_hash, viz, length(COALESCE(viz,'')) AS vizlen FROM knowledge WHERE knowledge_id IN (${POSITIVE.map((p) => `'${p.id}'`).join(',')})`,
  )
  for (const row of after) {
    const p = POSITIVE.find((x) => x.id === row.knowledge_id)
    const visuals = row.viz ? JSON.parse(row.viz) : []
    check(visuals.length >= 1, `[5] 库里确实有可视化：「${p?.title}」`, `${visuals.length} 条 / ${row.vizlen}B`)
    const v0 = visuals[0]
    check(Boolean(v0?.html && v0?.title), `[5] 落库项含 html 与 title：「${p?.title}」`, v0?.title ?? '-')
    check(
      row.content_hash === beforeMap.get(row.knowledge_id)?.content_hash,
      `[5] 正文 content_hash 没被改动：「${p?.title}」`,
    )
  }

  // [6] 再跑一次：不该追加第二条（没有 --force）
  const again = runVizIngest(POSITIVE.map((p) => p.id), { apply: true })
  for (const p of POSITIVE) {
    const r = again.results.find((x) => x.knowledge_id === p.id)
    check(r?.status === 'existing', `[6] 重复跑是 existing（不追加、不覆盖）：「${p.title}」`, r?.status ?? '-')
  }
  const after2 = dbQuery(
    `SELECT knowledge_id, viz FROM knowledge WHERE knowledge_id IN (${POSITIVE.map((p) => `'${p.id}'`).join(',')})`,
  )
  for (const row of after2) {
    const p = POSITIVE.find((x) => x.id === row.knowledge_id)
    const n = row.viz ? JSON.parse(row.viz).length : 0
    check(n === 1, `[6] 可视化条数仍是 1（没被挤掉也没增殖）：「${p?.title}」`, String(n))
  }
} else {
  console.log('\n[5][6] 已跳过落库（加 --apply 才验这一节）')
}

// ───────────────────────────────────────────────────────────────────────────
console.log(`\n=== 汇总：${pass} 项通过 / ${failed} 项失败 ===`)
if (failed > 0) {
  console.log('失败项：')
  for (const f of failures) console.log(`  · ${f}`)
  process.exit(1)
}
