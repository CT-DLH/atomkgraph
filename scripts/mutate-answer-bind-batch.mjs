// 变异测试：验证 test-answer-bind-batch.ts 的断言真会红。
//
// 五处「分批才引入」的错：只跑一批 / 批内沿用全局编号 / 跨批不查一稿多投 /
// 某批失败被吞 / 默认批大小悄悄变大。
//
// 运行：node scripts/mutate-answer-bind-batch.mjs

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const BIND = 'packages/core/src/ingest/answer-bind.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    // 循环条件写错 → 只回填第一批，后面的题静默「无对应解答」
    name: 'M1 只跑第一批',
    file: BIND,
    from: '  for (let start = 0; start < questions.length; start += batchSize) {',
    to: '  for (let start = 0; start < 1; start += batchSize) {',
    expect: '2-1',
  },
  {
    // 批内沿用全局编号 → 模型看到「#7」会去答案册里找第 7 题，整批报无对应
    name: 'M2 批内不重新编号',
    file: BIND,
    from: '  const local = batch.map((q, i) => ({ ...q, index: i }))',
    to: '  const local = batch',
    expect: '2-1c',
  },
  {
    // 跨批不查一稿多投：两批各把本批第一题贴上同一段解答，两题答案一样
    name: 'M3 跨批不查一稿多投',
    file: BIND,
    from: '      if (owner !== undefined) {',
    to: '      if (false) {',
    expect: '2-3',
  },
  {
    // 某批失败当成「这批没答案」继续：库里一半有答案一半空，和「卷子本来没答案」分不开
    name: 'M4 批失败被吞掉',
    file: BIND,
    from: '      throw new Error(`${range} 回填失败，本组未写库：${(e as Error).message}`)',
    to: '      r = { items: [], unmatched: [], problems: [], llm_calls: 0 }',
    expect: '2-4',
  },
  {
    // 默认批大小悄悄变大：单次输出又回到「生成慢 + 可能被 maxTokens 截断」的老路
    name: 'M5 默认批大小变大',
    file: BIND,
    from: 'export const DEFAULT_BIND_BATCH = 6',
    to: 'export const DEFAULT_BIND_BATCH = 20',
    expect: '2-1',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-answer-bind-batch.ts'], {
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
    const hitExpected = failedLine.includes(c.expect)
    console.log(
      `✓ ${c.name} → 变红（${hitExpected ? '' : `注意：先红的是 ${c.expect} 之外的一条`}）${failedLine.trim().slice(0, 70)}`,
    )
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${res.ok ? '（测试全过）' : ''}`)
    bad++
  }
}

console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
