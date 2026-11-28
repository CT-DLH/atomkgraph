// 变异测试：验证 verify-knowledge-api.ts 的断言真的会红。
//
// 专打「路由层静默丢参数」这一类（项目历史上丢过 copy_from / sort_order / references）：
// 三个新端点全靠 body 里的值原样转交，漏一个就是「接口 200、行为不对」，测试不红就白写。

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const ROUTES = 'apps/server/src/routes.ts'

const CASES = [
  {
    name: 'M1 dry_run 失效（永远预检，apply 变成空操作）',
    file: ROUTES,
    from: '    const dryRun = body?.dry_run !== false',
    to: '    const dryRun = true',
    expect: '4-5',
  },
  {
    name: 'M2 max_level 不转交（永远切到默认 2 层）',
    file: ROUTES,
    from: "    const maxLevel = typeof body?.max_level === 'number' ? Math.min(3, Math.max(0, body.max_level)) : 2\n    const tree = buildOutline(r.doc, { maxLevel })",
    to: '    const maxLevel = 2\n    const tree = buildOutline(r.doc, { maxLevel })',
    expect: '2-4',
  },
  {
    name: 'M3 nodes 不转交（接口 200 但什么都没建）',
    file: ROUTES,
    from: '      plan = merger.plan(body.parent_id, body.nodes as MergeInputNode[])',
    to: '      plan = merger.plan(body.parent_id, [])',
    expect: '4-3',
  },
  {
    // 路由忽略 ocr_engine 字段（永远 rapidocr）→ 视觉这条路在 HTTP 上等于不存在
    name: 'M4 ocr_engine 字段被忽略',
    file: ROUTES,
    from: "    const ocrEngine: 'rapidocr' | 'vision' = rawEngine === 'vision' ? 'vision' : 'rapidocr'",
    to: "    const ocrEngine: 'rapidocr' | 'vision' = 'rapidocr' // MUTANT",
    expect: '5-2',
  },
  {
    // ocr 字段被忽略（永远 auto）→ 「文本层乱码要重转」无法从 HTTP 触发
    name: 'M5 ocr 字段被忽略',
    file: ROUTES,
    from: "    const ocr: 'auto' | 'off' | 'force' = rawOcr === 'off' || rawOcr === 'force' ? rawOcr : 'auto'",
    to: "    const ocr: 'auto' | 'off' | 'force' = 'auto' // MUTANT",
    expect: '5-3b',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/verify-knowledge-api.ts'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out }
  } catch (e) {
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

let good = 0
let bad = 0
for (const raw of CASES) {
  const orig = readFileSync(raw.file, 'utf8')
  const crlf = orig.includes('\r\n')
  const c = {
    ...raw,
    from: crlf ? raw.from.replace(/\n/g, '\r\n') : raw.from,
    to: crlf ? raw.to.replace(/\n/g, '\r\n') : raw.to,
  }
  if (!orig.includes(c.from)) {
    console.log(`✗ ${c.name}：变异点没匹配上（实现改了？）`)
    bad++
    continue
  }
  writeFileSync(c.file, orig.replace(c.from, c.to))
  let res
  try {
    res = runTest()
  } finally {
    writeFileSync(c.file, orig)
  }
  const failedLine = res.out.split('\n').find((l) => l.includes('✗'))
  if (!res.ok && failedLine) {
    console.log(`✓ ${c.name} → 变红（${failedLine.trim().slice(0, 78)}）`)
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${res.ok ? '（测试全过）' : ''}`)
    bad++
  }
}

console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
