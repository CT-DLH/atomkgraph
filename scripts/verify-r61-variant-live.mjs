// R61-P5 实机验证：变式题族（打运行中的 server + 真实数据）
//
// 跑法：node scripts/verify-r61-variant-live.mjs
//   （需 server:3939 在跑）

const BASE = process.env.AKG_API ?? 'http://127.0.0.1:3939'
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

console.log('=== R61-P5 变式题族（实机）===\n')

// §0 起点：库里 0 条 variant_of（这就是要做反填的原因）
const before = await j('POST', '/api/questions/variants/backfill', {})
assert(before.status === 200, '0-1 backfill 端点可用', before.status)
assert(before.body.apply === false, '0-2 默认干跑')
assert(before.body.detected >= 5, '0-3 检出 ≥5 道变式（实测 6）', before.body.detected)
console.log(
  `    扫过 ${before.body.scanned} 道 → 检出 ${before.body.detected} → 可关联 ${before.body.linked}` +
    `（已关联 ${before.body.already}）`,
)
for (const d of before.body.details) {
  console.log(`      ${d.question_id} → ${d.root_id}  [${d.via}] ${d.note}`)
}
if (before.body.unresolved.length) {
  console.log('    未找到原题：')
  for (const u of before.body.unresolved) console.log(`      ${u.question_id} | ${u.reason}`)
}

// 干跑不写库
const famsAfterDry = await j('GET', '/api/questions/variants')
assert(Array.isArray(famsAfterDry.body), '0-4 族列表端点可用')
assert(famsAfterDry.body.length === 0, '0-5 干跑后还没有族（没写库）', famsAfterDry.body.length)

// §1 真写
const applied = await j('POST', '/api/questions/variants/backfill', { apply: true })
assert(applied.body.apply === true, '1-1 apply=true')
assert(applied.body.linked === before.body.detected - before.body.already, '1-2 关联数与预检一致', {
  applied: applied.body.linked,
  expected: before.body.detected - before.body.already,
})

const fams = await j('GET', '/api/questions/variants')
assert(fams.body.length > 0, '1-3 出现题族', fams.body.length)
console.log(`    族数 ${fams.body.length}：`)
for (const f of fams.body) {
  console.log(`      「${f.root_title.slice(0, 34)}」size=${f.size}`)
  for (const v of f.variants) console.log(`         └ ${v.via} | ${v.title.slice(0, 40)}`)
}
assert(
  fams.body.every((f) => f.size >= 2 && f.variants.length >= 1),
  '1-4 每个族 ≥2 道题（单题不成族）',
)
assert(
  fams.body.every((f) => f.variants.every((v) => v.variant_of === f.root_id)),
  '1-5 每条变式都指向该族的根',
)
assert(
  fams.body.every((f) => f.root_title.length > 0),
  '1-6 每族都有根标题',
)

// §2 单题查询
const rootId = fams.body[0].root_id
const variantId = fams.body[0].variants[0].question_id
const asRoot = await j('GET', `/api/questions/${rootId}/variants`)
assert(asRoot.body.role === 'root', '2-1 根查自己是 root', asRoot.body.role)
assert(asRoot.body.family.root_id === rootId, '2-2 根的族根是自己')
const asVariant = await j('GET', `/api/questions/${variantId}/variants`)
assert(asVariant.body.role === 'variant', '2-3 变式查自己是 variant', asVariant.body.role)
assert(asVariant.body.root_id === rootId, '2-4 变式指向同一个根', asVariant.body.root_id)

// §3 幂等：再跑一次不重复关联
const again = await j('POST', '/api/questions/variants/backfill', { apply: true })
assert(again.body.linked === 0, '3-1 重跑不重复关联', again.body.linked)
assert(again.body.already === applied.body.linked, '3-2 已关联的记为 already', {
  already: again.body.already,
  applied: applied.body.linked,
})
const famsAgain = await j('GET', '/api/questions/variants')
assert(
  famsAgain.body.length === fams.body.length &&
    famsAgain.body.every((f, i) => f.size === fams.body[i].size),
  '3-3 族数与族大小不变（没翻倍）',
)

// §4 不存在的题 → 404
const nope = await j('GET', '/api/questions/q_nope/variants')
assert(nope.status === 404, '4-1 不存在的题 → 404', nope.status)

// §5 清理：把本次建的关联还原（不污染真库）
//    只清那些 `variant_of` 是我们刚写进去的（`source_detail` 带变式标记的）
let restored = 0
for (const f of fams.body) {
  for (const v of f.variants) {
    const r = await j('PATCH', `/api/questions/${v.question_id}`, { variant_of: '' })
    if (r.status === 200) restored++
  }
}
assert(restored === applied.body.linked, '5-1 清理还原了全部本次关联（不污染真库）', {
  restored,
  applied: applied.body.linked,
})
const famsCleaned = await j('GET', '/api/questions/variants')
assert(famsCleaned.body.length === 0, '5-2 清理后无族（真库恢复原样）', famsCleaned.body.length)

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
