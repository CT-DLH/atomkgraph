// 变异测试：验证 test-stream.ts 的断言真的会红（R66 Step 1）。
//
// 每个变异都是「故意写坏一处流式实现」，跑测试期望变红，然后**立即还原**。
// 覆盖：正文累积、reasoning 分离与累积、idle 重置、首包取消、res.ok、finish_reason、
// truncated、usage、onDelta、stream 开关、total 计时器。

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const CLIENT = 'packages/core/src/llm/client.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    name: 'M1 正文只保留最后一块（不累积）',
    file: CLIENT,
    from: '        content += d.content',
    to: '        content = d.content // MUTANT',
    expect: '1-1',
  },
  {
    name: 'M2 reasoning 混进正文',
    file: CLIENT,
    from: '      if (d?.reasoning_content) {\n        reasoning += d.reasoning_content',
    to: '      if (d?.reasoning_content) {\n        content += d.reasoning_content // MUTANT\n        reasoning += d.reasoning_content',
    expect: '2-1',
  },
  {
    name: 'M3 reasoning 不累积（只留最后一段）',
    file: CLIENT,
    from: '        reasoning += d.reasoning_content',
    to: '        reasoning = d.reasoning_content // MUTANT',
    expect: '2-3',
  },
  {
    name: 'M4 idle 计时器不重置（持续吐字也会被误杀）',
    file: CLIENT,
    from: '    if (idleTimer) clearTimeout(idleTimer)',
    to: '    // MUTANT: 故意不重置',
    expect: '4-1',
  },
  {
    name: 'M5 首包闸在收到首块后不取消',
    file: CLIENT,
    from: '        if (firstTimer) {\n          clearTimeout(firstTimer)\n          firstTimer = null\n        }',
    to: '        if (false) {\n          clearTimeout(firstTimer)\n          firstTimer = null\n        } // MUTANT',
    expect: '4-1',
  },
  {
    name: 'M6 不检查 res.ok（500 当流读）',
    file: CLIENT,
    from: "    if (!res.ok) {\n      const raw = await res.text()\n      throw new LLMError('LLM_REQUEST_FAILED', `${cfg.provider} ${res.status}`, {",
    to: "    if (false) {\n      const raw = await res.text()\n      throw new LLMError('LLM_REQUEST_FAILED', `${cfg.provider} ${res.status}`, { // MUTANT",
    expect: '6-1',
  },
  {
    name: 'M7 finish_reason 不记录',
    file: CLIENT,
    from: '      if (ch?.finish_reason) finish = normalizeFinish(ch.finish_reason)',
    to: '      if (false) finish = normalizeFinish(ch.finish_reason) // MUTANT',
    expect: '1-2',
  },
  {
    name: 'M8 流式永远不标截断',
    file: CLIENT,
    from: '    return {\n      content,\n      finish_reason: finish,\n      ...(reasoning ? { reasoning } : {}),\n      usage,\n      truncated: finish === \'length\',\n    }',
    to: '    return {\n      content,\n      finish_reason: finish,\n      ...(reasoning ? { reasoning } : {}),\n      usage,\n      truncated: false, // MUTANT\n    }',
    expect: '9-1',
  },
  {
    name: 'M9 usage 不取',
    file: CLIENT,
    from: '      if (evt.usage) {',
    to: '      if (false) { // MUTANT',
    expect: '1-3',
  },
  {
    name: 'M10 onDelta 不回调',
    file: CLIENT,
    from: '        opts.onDelta?.({ content: d.content })',
    to: '        void d.content // MUTANT',
    expect: '1-5',
  },
  {
    name: 'M11 stream 开关失效（默认全走流式）',
    file: CLIENT,
    from: '  if (opts.stream) {',
    to: '  if (true) { // MUTANT',
    expect: '8-1',
  },
  {
    name: 'M12 total 计时器不触发（只剩 idle 兜底）',
    file: CLIENT,
    from: "  let totalTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => abortWith('total'), totalCap)",
    to: '  let totalTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {}, totalCap) // MUTANT',
    expect: '4-1',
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
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-stream.ts'], {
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
