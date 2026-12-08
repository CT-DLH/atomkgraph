// R6x 回归运行器：**自动发现** + **显式排除** + 逐条超时/耗时。
//
// 为什么从「手抄 26 个文件名」改成自动发现：手抄漏过两次——唯一管耗时的
// `test-perf-budget.ts` 至今不在清单里，R62 的两个新脚本也没进。手工清单的本质问题是
// 「加了测试要记得改清单」，而记得改的人永远是最后一个知道清单存在的人。
// 现在规则反过来：文件名命中 test-*/verify-* 就自动进回归，想不跑必须写进 EXCLUDED
// 并写明理由；EXCLUDED 里指向不存在的文件会直接启动失败（防改名后排除表腐化）。
//
// 跑法：
//   node scripts/run-r6-regression.mjs                   全量
//   node scripts/run-r6-regression.mjs --only=test-db    只跑名字含该子串的套件（单点调试提速）
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..', '..')
const TSX_CLI = join(ROOT, 'node_modules/tsx/dist/cli.mjs')
const DEFAULT_TIMEOUT_S = 180

// 排除表：每一项都必须写**人话理由**（会打印出来，不是给人看的注释）。
// 理由全部经 Grep 复核，括号里是文件:行号的证据。
const EXCLUDED = {
  // ── 写真库 / 改真实配置 ──
  'scripts/test/test-chat-tools.ts':
    '写主库：L152 openDatabase(AKG_TEST_DB ?? apps/server/data/atomkgraph.db)，会把测试会话和知识写进真库',
  'scripts/test/test-chat-viz-landing.ts':
    '写主库：L62/L117 直接 openDatabase(apps/server/data/atomkgraph.db)，还会 fetch 127.0.0.1:3939',
  'scripts/verify/verify-r6-migration.ts':
    '写主库：L4 openDatabase(apps/server/data/atomkgraph.db)，迁移直接打在真库上',
  'scripts/verify/verify-viz-pipeline.mjs':
    '写主库：L27 DB_PATH = apps/server/data/atomkgraph.db，会留下 __viz_test__ 残留可视化',
  'scripts/verify/verify-chat-profiles.ts':
    '写主库 + 需要浏览器：L21 puppeteer-core、L29-31 找本机 Chrome、L88 AKG_DB_PATH 默认真库',
  // 2026-12-07 审计新发现：arg 缺省就是主库，脚本会真的软删节点再回滚——回滚只是把
  // deleted_at 抹掉，knowledge_revision / edit_count 的痕迹留在真库里。
  'scripts/test/test-delete-with-questions.ts':
    "写主库：L14 dbPath = process.argv[2] ?? 'apps/server/data/atomkgraph.db'，不传参就打到真库",

  // ── 需要浏览器 ──
  'scripts/verify/verify-graph-gesture.mjs':
    '需要浏览器：L7 import { chromium } from "playwright"，而 playwright 未在本仓 package.json 声明（依赖机器上碰巧装过）',

  // ── 需要 server 已在跑（连不上会静默降级成假绿） ──
  'apps/mcp/verify-protocol.mjs': '需要 server 已在跑：L23 API_BASE 默认 http://127.0.0.1:3939',
  'scripts/test/test-md-roundtrip.ts':
    '需要 server 已在跑：L15 API 默认 127.0.0.1:3939，连不上时 try/catch 只打一行警告就跳过「真实库数据」那半段，剩下的构造用例照样 exit 0',

  // ── 零断言探针（永远 exit 0，混进回归就是假绿） ──
  'scripts/test/test-explain.ts':
    '零断言探针 + 真打在线模型：全文只有 console.log，走 ExplainService.generateAndSave 真调 nvidia 模型，凭眼睛看输出',
  'scripts/test/test-embed.ts':
    '零断言探针：全文只有 console.log，产出 scripts/output/embed-report.json；配了 key 就真打 embedding API',
  'scripts/test/test-split.ts':
    '零断言探针 + 需外部入参：process.argv[2] 是待拆解的 md 路径，没有断言，只往 scripts/output 写文件',

  // ── 已知红灯（不是设计如此，是待修） ──
  'scripts/test/test-elevation.ts': '已知 1 条断言长期失败（L3 高程引擎），修好后再放回来，否则全量回归永远红',
  'scripts/test/test-server.ts':
    "createApp({ dbPath: ':memory:' })（L10）让 assetsDir 退化成相对路径，FST_STATIC_INVALID_OPTION 直接崩，不是断言失败",
}

// 默认 180s 是「挂住了」的兜底；实测接近这个量级的单独收紧，免得真挂住时要等 3 分钟。
const TIMEOUTS = {
  'scripts/test/test-visualize.ts': 120, // 实测 46~52s（含真库副本 + 判定调用），留一倍余量
}

// 自动发现：`scripts/**/test-*`、`apps/*/test-*`、`apps/*/verify-*.mjs`。
// 后缀同时认 .ts 和 .mjs——R62 的 test-r62-delete-api.mjs 就是 .mjs，只认 .ts 会继续漏。
// `scripts/verify-*` 不在其中：它们要真端口 / 真 Chrome，进全量必假红。
//
// 2026-12-07：scripts/ 按目录重构（ingest/optimize/test/figures/ocr/bench…），原来是单层
// readdir 扫 `scripts/test-*`，重构后一个都扫不到（ROOT 还算错了一级，直接 ENOENT
// `scripts/scripts`），于是 `pnpm test` 早就跑不起来了。现在递归扫 + 显式跳过产物目录；
// `verify-*.mjs` 仍不自动发现（保持原语义），免得把「要真端口」的脚本混进来假红。
const SKIP_DIRS = new Set(['node_modules', 'output', 'shots'])
function walkTests(dir, rel) {
  const found = []
  for (const f of readdirSync(dir)) {
    if (SKIP_DIRS.has(f)) continue
    const full = join(dir, f)
    if (statSync(full).isDirectory()) {
      found.push(...walkTests(full, `${rel}${f}/`))
      continue
    }
    if (/^test-.*\.(ts|mjs)$/.test(f)) found.push(`${rel}${f}`)
  }
  return found
}

function discover() {
  const found = walkTests(join(ROOT, 'scripts'), 'scripts/')
  for (const app of readdirSync(join(ROOT, 'apps'))) {
    const dir = join(ROOT, 'apps', app)
    if (!statSync(dir).isDirectory()) continue
    for (const f of readdirSync(dir)) {
      if (/^test-.*\.(ts|mjs)$/.test(f) || /^verify-.*\.mjs$/.test(f)) found.push(`apps/${app}/${f}`)
    }
  }
  return found.sort()
}

// 守卫：排除表指向不存在的文件 = 有人改了名却没跟排除表，静默漏跑或静默报错都不如直接红。
for (const [file, reason] of Object.entries(EXCLUDED)) {
  if (existsSync(join(ROOT, file))) continue
  console.error(`❌ 陈旧排除项：${file} 不存在，但 EXCLUDED 里还留着它。`)
  console.error(`   理由原本是：${reason}`)
  console.error('   请从 EXCLUDED 删掉这一项（或修正文件名）后重跑。')
  process.exit(1)
}

const only = process.argv.slice(2).find((a) => a.startsWith('--only='))?.slice('--only='.length) ?? ''
const discovered = discover()
const targets = discovered.filter((f) => !EXCLUDED[f] && (!only || f.includes(only)))
const excludedCount = discovered.filter((f) => EXCLUDED[f]).length

if (targets.length === 0) {
  // 拼错 --only 时不能静默 exit 0，否则「只跑一个看看」会变成「什么都没跑但通过」。
  console.error(`❌ 没有可跑的套件（--only=${only || '（空）'}）。已发现 ${discovered.length} 个，排除 ${excludedCount} 个。`)
  process.exit(1)
}

console.log(
  `发现 ${discovered.length} 个套件｜排除 ${excludedCount} 个｜本次实跑 ${targets.length} 个｜单条超时 ${DEFAULT_TIMEOUT_S}s\n`,
)

// `--list`：只打印清单不执行。重构/改名后先看这一眼，比跑一遍再看汇总快得多。
if (process.argv.includes('--list')) {
  for (const f of targets) console.log(`  ${f}`)
  process.exit(0)
}

const results = []
const startedAt = Date.now()

for (const file of targets) {
  const timeout = (TIMEOUTS[file] ?? DEFAULT_TIMEOUT_S) * 1000
  const t0 = Date.now()
  // 用 node + tsx/cli.mjs 而不是 `npx tsx`：省掉 npx 的解析开销，且不经 shell，
  // 超时能直接杀掉子进程（shell: true 时杀的是 shell，TS 进程可能变孤儿继续占 CPU）。
  const r = spawnSync(process.execPath, [TSX_CLI, file], { cwd: ROOT, stdio: 'inherit', timeout })
  const secs = (Date.now() - t0) / 1000
  const timedOut = r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM'
  const code = timedOut ? 'TIMEOUT' : (r.status ?? r.error?.code ?? 'ERROR')
  results.push({ file, secs, code })
  console.log(timedOut || r.status !== 0 ? `\n✘ ${file}  ${secs.toFixed(1)}s  exit=${code}\n` : `\n✔ ${file}  ${secs.toFixed(1)}s\n`)
}

const failed = results.filter((r) => r.code !== 0)
const slowest = [...results].sort((a, b) => b.secs - a.secs).slice(0, 5)
const totalSecs = (Date.now() - startedAt) / 1000

console.log('── 回归汇总 ────────────────────────────')
console.log(`发现 ${discovered.length} 个｜排除 ${excludedCount} 个｜实跑 ${results.length} 个`)
console.log(`通过 ${results.length - failed.length} 个｜失败 ${failed.length} 个${failed.some((f) => f.code === 'TIMEOUT') ? '（含超时）' : ''}`)
console.log(`总耗时 ${totalSecs.toFixed(1)}s`)
console.log(`最慢 5 个：${slowest.map((r) => `${r.file} ${r.secs.toFixed(1)}s`).join('，')}`)
if (failed.length > 0) {
  console.log('\n失败明细：')
  for (const f of failed) console.log(`  ✘ ${f.file}  ${f.secs.toFixed(1)}s  exit=${f.code}`)
}
// 全量跑时把排除理由打出来，免得「被排除」等于「被遗忘」；单点调试时不必刷屏。
if (excludedCount > 0 && !only) {
  console.log(`\n被排除的 ${excludedCount} 个（理由见 EXCLUDED 表）：`)
  for (const f of discovered) if (EXCLUDED[f]) console.log(`  - ${f}：${EXCLUDED[f]}`)
  // 不自动发现是故意的：这些要真端口 / 真 Chrome，进全量必假红。
  const manual = readdirSync(join(ROOT, 'scripts')).filter((f) => /^verify-.*\.(ts|mjs)$/.test(f))
  console.log(`\nℹ scripts/verify-* 共 ${manual.length} 个不自动发现（依赖真实端口/浏览器），按需手跑。`)
}

process.exit(failed.length === 0 ? 0 : 1)
