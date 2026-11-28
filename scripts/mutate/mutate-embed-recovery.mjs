// 变异验证：中断恢复测试真能抓到超时/重试/拆批回归。
// 精确字符串替换 → 跑 test-embed-recovery（期望变红）→ finally + 信号还原。
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const TSX_CLI = require.resolve('tsx/cli')
const src = join(root, 'packages/core/src/llm/embedding.ts')
const testScript = join(root, 'scripts/test-embed-recovery.ts')
const original = readFileSync(src, 'utf8')

const MUTANTS = [
  {
    name: '去掉 body 超时竞速（json 卡住 → 永久挂起）',
    old: '      data = (await withTimeout(\n        res.json() as Promise<{ data: Array<{ embedding: number[] }> }>,\n        deadline,\n        controller,\n      ))',
    new: '      data = (await res.json()) as { data: Array<{ embedding: number[] }> }',
  },
  {
    name: 'fetch 超时不抛 timeout 错误（连接中断不拆批）',
    old: "if (name === 'TimeoutError' || name === 'AbortError') throw embedTimeoutError(timeoutMs, '请求')",
    new: "if (false && (name === 'TimeoutError' || name === 'AbortError')) throw embedTimeoutError(timeoutMs, '请求')",
  },
]

function restore() {
  const cur = readFileSync(src, 'utf8')
  if (cur !== original) writeFileSync(src, original, 'utf8')
}
process.on('SIGINT', () => { restore(); process.exit(130) })
process.on('SIGTERM', () => { restore(); process.exit(143) })

function runTest() {
  const r = spawnSync(process.execPath, [TSX_CLI, testScript], { cwd: root, encoding: 'utf8', timeout: 30000 })
  return (r.status ?? 1) === 0
}

let allGood = true
try {
  if (!runTest()) { console.log('✗ 基线失败'); process.exitCode = 1 }
  else console.log('✓ 基线全绿')
  for (const m of MUTANTS) {
    const count = original.split(m.old).length - 1
    if (count !== 1) { console.log(`✗ 变异点不唯一(${count}): ${m.name}`); allGood = false; continue }
    console.log(`→ 变异：${m.name}`)
    writeFileSync(src, original.replace(m.old, m.new), 'utf8')
    const passed = runTest()
    restore()
    if (passed) { console.log(`✗ 变异「${m.name}」下测试仍过 —— 抓不到！`); allGood = false }
    else console.log(`✓ 变异「${m.name}」被抓到`)
  }
  restore()
  if (!runTest()) { console.log('✗ 还原后测试失败'); process.exitCode = 1 }
  else console.log('✓ 源码已还原，测试恢复全绿')
  if (!allGood) process.exitCode = 1
} finally { restore() }
