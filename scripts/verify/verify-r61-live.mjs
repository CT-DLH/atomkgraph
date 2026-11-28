// R61 实机验证：对**运行中的 server** 跑一遍新功能的端到端检查。
// 与 verify-r61-api.mjs 的区别：那个用 app.inject + 真库副本（隔离），
// 这个打真实端口（验证 tsx watch 真的重载了、schema 真的迁移了）。
//
// 跑法：node scripts/verify-r61-live.mjs

const BASE = 'http://127.0.0.1:3939'
let pass = 0
let fail = 0
function assert(cond, label, detail) {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  }
}

async function j(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  let parsed = null
  try {
    parsed = await res.json()
  } catch {
    parsed = null
  }
  return { status: res.status, body: parsed }
}

console.log('=== R61 实机验证（对照运行中的 server）===\n')

// §0 健康与 schema
const health = await j('GET', '/health')
assert(health.body?.ok === true, '0-1 服务健康')

// §1 schema v24 的列真的存在（否则 openDatabase 就没跑 migrate）
const paperList = await j('GET', '/api/papers')
assert(paperList.status === 200 && Array.isArray(paperList.body), '1-1 /api/papers 可用（schema v24 表已建）', paperList.status)

// §2 视图路径
const view = await j('GET', '/api/questions?with_total=1&limit=5')
assert(view.status === 200 && Array.isArray(view.body?.items), '2-1 视图路径可用', view.status)
assert(view.body.total === 291, '2-2 全库 291', view.body.total)
assert(view.body.items[0].tier === 'basic', '2-3 首条基础题', view.body.items[0].tier)
assert(typeof view.body.items[0].live_links === 'number', '2-4 live_links 是数字')
assert(Array.isArray(view.body.items[0].domains), '2-5 domains 是数组')

// §3 旧路径仍返回裸数组（MCP/CLI 兼容）
const legacy = await j('GET', '/api/questions?limit=3')
assert(Array.isArray(legacy.body), '3-1 只传 limit 仍是裸数组', typeof legacy.body)

// §4 source=exam（P0 修复点）
const exam = await j('GET', '/api/questions?source=exam')
assert(Array.isArray(exam.body) && exam.body.length === 24, '4-1 source=exam → 24（旧实现 291）', exam.body?.length)
const bad = await j('GET', '/api/questions?source=nope')
assert(bad.status === 400, '4-2 未知 source → 400', bad.status)

// §5 范围
const roots = await j('GET', '/api/questions?with_facets=1&limit=1')
const mathScope = roots.body.facets.scopes.find((s) => s.label === '数学')
const csScope = roots.body.facets.scopes.find((s) => s.label === '计算机')
assert(mathScope?.count === 68, '5-1 facet 数学 68', mathScope?.count)
assert(csScope?.count === 205, '5-2 facet 计算机 205', csScope?.count)
assert(
  roots.body.facets.scopes.find((s) => s.key === 'unassigned')?.count === 18,
  '5-3 facet 未关联 18',
)

const mathView = await j('GET', `/api/questions?scope=${mathScope.key}&limit=5`)
assert(mathView.body.scope.total === 68, '5-4 scope=数学 → 68', mathView.body.scope.total)
assert(mathView.body.scope.path === '数学', '5-5 路径回显', mathView.body.scope.path)

// §6 分组端点
const knGroups = await j('GET', `/api/questions/groups/by-knowledge?scope=${mathScope.key}`)
assert(knGroups.status === 200, '6-1 按知识点分组可用', knGroups.status)
assert(knGroups.body.total === 68, '6-2 分组总数 = 68', knGroups.body.total)
assert(knGroups.body.groups.length > 0, '6-3 有分组', knGroups.body.groups.length)
assert(
  knGroups.body.groups[0].title && knGroups.body.groups[0].title !== '(加载中…)',
  '6-4 分组标题是真标题（不是 id 占位）',
  knGroups.body.groups[0].title,
)
console.log(
  '    前 5 组：' +
    knGroups.body.groups
      .slice(0, 5)
      .map((g) => `${g.title}(${g.subtree})`)
      .join(' / '),
)

const paperGroups = await j('GET', `/api/questions/groups/by-paper?scope=${mathScope.key}`)
assert(paperGroups.status === 200, '6-5 按卷分组可用', paperGroups.status)
assert(paperGroups.body.total === 68, '6-6 分组总数 = 68', paperGroups.body.total)
const looseGroup = paperGroups.body.groups.find((g) => g.paper_id === '')
assert(!!looseGroup, '6-7 散题池分组存在（未归卷的题有归宿）')
console.log(
  '    卷分组：' +
    paperGroups.body.groups
      .slice(0, 8)
      .map((g) => `${g.title}(${g.question_count})`)
      .join(' / '),
)

// §7 层级排序
const tiers = await j('GET', '/api/questions?tier=basic&limit=200')
assert(tiers.body.total === 154, '7-1 tier=basic → 154', tiers.body.total)
const unlinked = await j('GET', '/api/questions?scope=unassigned&limit=5')
assert(unlinked.body.scope.total === 18, '7-2 未关联 18', unlinked.body.scope.total)

// §8 游标分页
const pg1 = await j('GET', '/api/questions?sort=priority&limit=20')
assert(!!pg1.body.next_cursor, '8-1 首页有 next_cursor')
const pg2 = await j('GET', `/api/questions?sort=priority&limit=20&cursor=${encodeURIComponent(pg1.body.next_cursor)}`)
assert(pg2.status === 200, '8-2 翻页 200', pg2.status)
const ids1 = new Set(pg1.body.items.map((i) => i.question_id))
assert(pg2.body.items.every((i) => !ids1.has(i.question_id)), '8-3 第二页无重叠')

// §9 参数校验
for (const [q, code] of [
  ['sort=nope', 'BAD_SORT'],
  ['tier=nope', 'BAD_TIER'],
  ['band=nope', 'BAD_BAND'],
  ['scope=whatever', 'BAD_SCOPE'],
]) {
  const r = await j('GET', `/api/questions?${q}`)
  assert(r.status === 400 && r.body.code === code, `9 ${q} → 400 ${code}`, { status: r.status, code: r.body?.code })
}

// §10 relink / prune（干跑，不动真库）
const relink = await j('POST', '/api/questions/relink', {})
assert(relink.status === 200, '10-1 relink 干跑 200', relink.status)
assert(relink.body.dry_run === true, '10-2 默认干跑')
assert(relink.body.targets === 18, '10-3 找到 18 道待重挂', relink.body.targets)
assert(
  relink.body.items.length === relink.body.targets,
  '10-4 每条目标都有结果',
  { targets: relink.body.targets, items: relink.body.items.length },
)

const prune = await j('POST', '/api/questions/prune-stale-links', {})
assert(prune.body.dry_run === true, '10-5 prune 默认干跑')
assert(prune.body.edges === 6, '10-6 报告 6 条失效边', prune.body.edges)

// 干跑后真库没变
const after = await j('GET', '/api/questions?scope=unassigned&limit=1')
assert(after.body.scope.total === 18, '10-7 干跑后未关联仍 18（没写库）', after.body.scope.total)

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
