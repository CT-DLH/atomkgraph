// 变异验证：test-graph-context.ts 的断言真的会抓到实现被改坏。
// 只动源码字符串，跑测试期望变红，然后立即还原。

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const CTX = 'packages/core/src/ingest/graph-context.ts'
const EK = 'packages/core/src/ingest/extract-knowledge.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    name: 'M1 planned 节点不再标出来（模型以为它已经入库）',
    file: CTX,
    from: "const state = n.state === 'planned' ? ' [本次新建]' : ''",
    to: "const state = '' // MUTANT",
    expect: '2-4',
  },
  {
    name: 'M2 幻觉编号被当成真实节点（模型编的 K999 能解析）',
    file: CTX,
    from: '    if (byAlias) return byAlias\n    return this.nodes.get(ref)',
    to: '    if (byAlias) return byAlias\n    return this.nodes.get(ref) ?? this.nodes.values().next().value // MUTANT',
    expect: '2-1',
  },
  {
    name: 'M3 挂载树不过滤 planned（挂到不存在的 id）',
    file: CTX,
    from: "        if (!child || child.state !== 'real') continue",
    to: "        if (!child) continue // MUTANT",
    expect: '3-4',
  },
  {
    name: 'M4 抽取 prompt 不再注入图谱现状',
    file: EK,
    from: "{ role: 'system', content: sectionSystemPrompt(sec, opts.graphOutline) },",
    to: "      { role: 'system', content: sectionSystemPrompt(sec) }, // MUTANT",
    expect: '6-1',
  },
]

function runTest() {
  try {
    execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/test/test-graph-context.ts'], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
    return ''
  } catch (e) {
    return `${e.stdout ?? ''}${e.stderr ?? ''}`
  }
}

let caught = 0
for (const c of CASES) {
  const original = readFileSync(c.file, 'utf8')
  if (!original.includes(c.from)) {
    console.log(`  ✗ ${c.name}：找不到变异锚点`)
    continue
  }
  writeFileSync(c.file, original.replace(c.from, c.to))
  let out = ''
  try {
    out = runTest()
  } finally {
    writeFileSync(c.file, original)
  }
  const ok = out.includes(`✗ ${c.expect}`)
  console.log(`  ${ok ? '✓' : '✗'} ${c.name}`)
  if (ok) caught++
}
console.log(`\n变异被抓 ${caught}/${CASES.length}`)
if (caught !== CASES.length) process.exitCode = 1
