// 变异测试：验证 test-answer-bind.ts 的断言真会红。
//
// 五处「模型可能做出来、事后极难查」的错：编号越界 / 一稿多投 / 重复回填 / 空答案 / 吞掉模型的告警。
//
// 运行：node scripts/mutate-answer-bind.mjs

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const BIND = 'packages/core/src/ingest/answer-bind.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    // 编号越界不校验：模型编一个 #99，落库时对不上题，或者更糟——按数组下标写到了别的题上
    name: 'M1 编号越界不拦',
    file: BIND,
    from: '    if (!Number.isInteger(idx) || !valid.has(idx)) {',
    to: '    if (!Number.isInteger(idx)) {',
    expect: '1-2',
  },
  {
    // 一稿多投不拦：同一段解答贴给两道题，两题答案一样，事后只能比对原文才发现
    name: 'M2 一稿多投不拦',
    file: BIND,
    from: '    const dup = [...claimed.entries()].find(([, a]) => a === answer && answer.length > 40)',
    to: '    const dup: [number, string] | undefined = undefined',
    expect: '1-3',
  },
  {
    // 不做 1-based 转换：模型输出的 #1 会落到第 2 题上，整组答案串位
    name: 'M3 下标不做 1-based 转换',
    file: BIND,
    from: '    const idx = typeof it.index === \'number\' ? it.index - 1 : NaN // 模型按 1-based 输出',
    to: '    const idx = typeof it.index === \'number\' ? it.index : NaN',
    expect: '1-1',
  },
  {
    // 空答案也算回填：题目看起来「有答案」，实际是空串，复习时才发现
    name: 'M4 空答案也算回填',
    file: BIND,
    from: '    if (!answer && !analysis) continue // 空条目等于没回填，交给 unmatched',
    to: '    if (false) continue',
    expect: '1-5',
  },
  {
    // 吞掉模型自己的告警：模型说「第 2 题无对应解答」，代码不记，等于没说
    name: 'M5 吞掉模型的 issues',
    file: BIND,
    from: '  for (const s of issues) problems.push(`模型报告：${s}`)',
    to: '  for (const s of issues) void s',
    expect: '1-8',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-answer-bind.ts'], {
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
  // 仓库文件是 CRLF，js 里写的多行片段是 LF —— 不按实际换行符改写就永远匹配不上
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
    writeFileSync(c.file, orig) // 无论如何先还原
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
