// 变异测试：验证 test-extract-checkpoint.ts 的断言真的会红（R66 Step 2）。
//
// 每个变异故意写坏一处「检查点/容错」实现，跑测试期望变红，然后立即还原。
// 覆盖：缓存 key 的四个维度、文档身份隔离、立即落盘、坏文件降级、
// 复用真的省调用、失败不进检查点、逐条容错、子树跳过留痕、mismatch 不叠噪音。

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const CK = 'packages/core/src/ingest/extract-checkpoint.ts'
const EK = 'packages/core/src/ingest/extract-knowledge.ts'
const UNI = 'packages/core/src/ingest/unified.ts'
const MERGE = 'packages/core/src/ingest/knowledge-merge.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    name: 'M1 缓存 key 不看正文（改了材料仍复用旧节点）',
    file: EK,
    from: '      sha1(sec.body),',
    to: "      '', // MUTANT",
    expect: '1-2',
  },
  {
    name: 'M2 缓存 key 不看整形开关（关掉整形仍拿整形结果）',
    file: EK,
    from: '      String(opts.shape !== false),',
    to: "      'true', // MUTANT",
    expect: '1-4',
  },
  {
    name: 'M3 缓存 key 不看切块上限',
    file: EK,
    from: '      String(opts.maxSectionChars ?? MAX_SECTION_CHARS),',
    to: "      '2600', // MUTANT",
    expect: '1-5',
  },
  {
    name: 'M4 导读 key 不包含实际 payload（正文改了仍复用旧导读）',
    file: EK,
    from: "  return sha1([`g${EXTRACT_PROMPT_VERSION}`, sec.path, sha1(guideInput(sec).payload)].join('|'))",
    to: "  return sha1([`g${EXTRACT_PROMPT_VERSION}`, sec.path].join('|')) // MUTANT",
    expect: '1-8',
  },
  {
    name: 'M5 检查点文件不按文档隔离（跨材料串节点）',
    file: CK,
    from: "    this.file = join(dir, `${(sourceKey || 'unknown').slice(0, 16)}.json`)",
    to: "    this.file = join(dir, 'checkpoint.json') // MUTANT",
    expect: '2-7',
  },
  {
    name: 'M6 put 之后不落盘（等于退出时才写）',
    file: CK,
    from: '    this.data.sections[key] = snap\n    this.flush()',
    to: '    this.data.sections[key] = snap // MUTANT',
    expect: '2-1',
  },
  {
    name: 'M7 坏文件不挪走（下次读还是坏）',
    file: CK,
    from: '        renameSync(this.file, `${this.file}.bad`)',
    to: '        void 0 // MUTANT',
    expect: '2-10',
  },
  {
    name: 'M8 抽好的节不复用（每次重抽）',
    file: UNI,
    from: '      if (cached) {',
    to: '      if (false && cached) { // MUTANT',
    expect: '3-4',
  },
  {
    name: 'M9 抽成功也不写检查点（重跑白跑）',
    file: UNI,
    from: '        if (key) {\n          opts.checkpoint!.putSection(key, {',
    to: '        if (false) {\n          opts.checkpoint!.putSection(key, { // MUTANT',
    expect: '3-4',
  },
  {
    name: 'M10 失败的节也被写成空结果（下次以为这节做完了）',
    file: UNI,
    from: "      } catch (err) {\n        const code = err instanceof LLMError ? err.code : 'EXTRACT_FAILED'",
    to: "      } catch (err) {\n        if (key) opts.checkpoint!.putSection(key, { nodes: [] }) // MUTANT\n        const code = err instanceof LLMError ? err.code : 'EXTRACT_FAILED'",
    expect: '3-10',
  },
  {
    name: 'M11 一条写失败就整批抛（回到「整章 0 节」）',
    file: MERGE,
    from: '          if (!opts.tolerateItemErrors) throw e',
    to: '          throw e // MUTANT',
    expect: '4-0',
  },
  {
    name: 'M12 子树被跳过却不留痕（库里少一棵树而日志说成功）',
    file: MERGE,
    from: "          failed.push({ path: opPath, error: '父节点未写入，连同子树跳过' })\n          continue",
    to: '          continue // MUTANT',
    expect: '4-8',
  },
  {
    name: 'M13 有失败时仍报「预检与实际不符」（噪音盖住真原因）',
    file: MERGE,
    from: '    if (failed.length === 0) {',
    to: '    if (true) { // MUTANT',
    expect: '4-11',
  },
  {
    name: 'M14 录入不打开逐条容错（选项传了等于没传）',
    file: UNI,
    from: 'apply(plan.knowledge, { dryRun: false, tolerateItemErrors: true })',
    to: 'apply(plan.knowledge, { dryRun: false }) // MUTANT',
    expect: '4-0',
  },
]

/** 正在被改写的文件与原始内容：异常 / Ctrl-C / kill 时都要还原，绝不能把 MUTANT 留在源码里 */
let pending = null
function restore() {
  if (!pending) return
  writeFileSync(pending.file, pending.orig)
  pending = null
}
process.on('SIGINT', () => {
  restore()
  process.exit(130)
})
process.on('SIGTERM', () => {
  restore()
  process.exit(143)
})

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-extract-checkpoint.ts'], {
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
  // 仓库是 CRLF（git autocrlf），脚本里写的是 LF —— 按实际换行符改写，否则永远匹配不上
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
  pending = { file: c.file, orig }
  writeFileSync(c.file, orig.replace(c.from, c.to))
  let res
  try {
    res = runTest()
  } finally {
    restore()
  }
  const failedLine = res.out.split('\n').find((l) => l.includes('✗'))
  if (!res.ok && failedLine) {
    const hitExpected = failedLine.includes(c.expect)
    console.log(
      `✓ ${c.name} → 变红（${hitExpected ? '' : `注意：先红的是 ${c.expect} 之外的一条 `}${failedLine.trim().slice(0, 60)}）`,
    )
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${res.ok ? '（测试全过）' : ''}`)
    bad++
  }
}

console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
