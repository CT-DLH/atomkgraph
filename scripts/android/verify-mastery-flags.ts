/**
 * 验证题库「手动标记不会/不熟练」功能（端到端，HTTP 层）：
 *   1. PATCH /api/questions/:id 设置 mastery_flag='weak' 生效
 *   2. GET /api/quiz/mastery-flags 列出该题（方便后续定位复习）
 *   3. 列表查询带 mastery_flag 能过滤出对应题目
 *   4. PATCH mastery_flag='' 取消标记
 *   5. normalizeMasteryFlag 拒绝非法值（400）
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/verify-mastery-flags.ts
 */
const BASE = 'http://127.0.0.1:3939'
let passed = 0
let failed = 0
const failures: string[] = []
function check(name: string, ok: boolean, extra = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}${extra ? `  ${extra}` : ''}`) }
  else { failed++; failures.push(name + (extra ? ` — ${extra}` : '')); console.log(`  ✗ ${name}${extra ? `  ${extra}` : ''}`) }
}

async function main(): Promise<void> {
  // 取一道未标记的题
  const list = await (await fetch(`${BASE}/api/questions?sort=priority&limit=1&with_facets=1`)).json()
  const q = list.items[0]
  console.log(`目标题目：${q.question_id}  原 flag: '${q.mastery_flag}'`)

  // 1. PATCH 设置 weak
  const p1 = await (await fetch(`${BASE}/api/questions/${q.question_id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mastery_flag: 'weak' }),
  })).json()
  check('PATCH mastery_flag=weak', p1.mastery_flag === 'weak', q.question_id)

  // 2. mastery-flags 列出
  const flags = await (await fetch(`${BASE}/api/quiz/mastery-flags`)).json()
  check('mastery-flags 接口列出该题', flags.some((f: any) => f.question_id === q.question_id), `${flags.length} 道`)

  // 3. 列表过滤 mastery_flag=weak
  const flt = await (await fetch(`${BASE}/api/questions?mastery_flag=weak&limit=100`)).json()
  check('列表 mastery_flag=weak 过滤', flt.items.some((f: any) => f.question_id === q.question_id), `${flt.items.length} 道`)

  // 4. PATCH 清空
  await fetch(`${BASE}/api/questions/${q.question_id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mastery_flag: '' }),
  })
  const after = await (await fetch(`${BASE}/api/questions/${q.question_id}`)).json()
  check('PATCH mastery_flag=\"\" 取消标记', after.mastery_flag === '', q.question_id)
  const flags2 = await (await fetch(`${BASE}/api/quiz/mastery-flags`)).json()
  check('清空后 mastery-flags 不再包含该题', !flags2.some((f: any) => f.question_id === q.question_id))

  // 5. 非法值拒绝
  const bad = await fetch(`${BASE}/api/questions/${q.question_id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mastery_flag: 'invalid' }),
  })
  check('非法 mastery_flag 返回 400', bad.status === 400, `status=${bad.status}`)

  console.log('\n' + '='.repeat(64))
  console.log(`通过 ${passed} / 失败 ${failed}`)
  if (failures.length) { console.log('失败项：'); for (const f of failures) console.log('  - ' + f) }
  process.exit(failed > 0 ? 1 : 0)
}
void main()
