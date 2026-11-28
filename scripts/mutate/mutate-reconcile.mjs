// 变异验证：确认增量比对 + force 放行的测试真能抓到回归。
// 精确单字符串替换 → 跑两条测试（期望变红）→ finally + 信号还原。
// 运行：node scripts/mutate-reconcile.mjs

import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const TSX_CLI = require.resolve('tsx/cli')
const mergeSrc = join(root, 'packages/core/src/ingest/knowledge-merge.ts')
const reconSrc = join(root, 'packages/core/src/ingest/reconcile-update.ts')
const tests = ['scripts/test-knowledge-merge.ts', 'scripts/test-reconcile-update.ts']

const mergeOriginal = readFileSync(mergeSrc, 'utf8')
const reconOriginal = readFileSync(reconSrc, 'utf8')

// 每个变异：改哪个文件、old/new、必须在源码里恰好出现一次
const MUTANTS = [
  {
    name: 'force 放行失效（预留护栏不认 force）',
    file: mergeSrc,
    original: mergeOriginal,
    old: 'if (sem.relation === \'same\' && tk && reserved.length > 0 && !sem.force) {',
    new: 'if (sem.relation === \'same\' && tk && reserved.length > 0) {',
  },
  {
    name: 'reconcile 不产出 force 标记',
    file: reconSrc,
    original: reconOriginal,
    old: '        force: true,',
    new: '        // 变异：无 force',
  },
  {
    name: 'reconcile 忽略 focusUids（比对所有节点）',
    file: reconSrc,
    original: reconOriginal,
    old: '  const targets = all.filter((t) => focusUids.has(t.uid))',
    new: '  const targets = all',
  },
]

const M4 = {
  name: '全覆盖门槛退回 0.3（同义重写又变冲突）',
  file: mergeSrc,
  original: mergeOriginal,
  old: "const minOverlap = opts.forceAppend ? 0 : (opts.skipOverlapGate ? 0.1 : (opts.minOverlap ?? 0.3))",
  new: "const minOverlap = opts.forceAppend ? 0 : (opts.skipOverlapGate ? 0.3 : (opts.minOverlap ?? 0.3))",
}

function restore() {
  if (readFileSync(mergeSrc, 'utf8') !== mergeOriginal) writeFileSync(mergeSrc, mergeOriginal, 'utf8')
  if (readFileSync(reconSrc, 'utf8') !== reconOriginal) writeFileSync(reconSrc, reconOriginal, 'utf8')
}
process.on('SIGINT', () => { restore(); process.exit(130) })
process.on('SIGTERM', () => { restore(); process.exit(143) })

function runTests() {
  for (const t of tests) {
    const r = spawnSync(process.execPath, [TSX_CLI, join(root, t)], { cwd: root, encoding: 'utf8', timeout: 60000 })
    if ((r.status ?? 1) !== 0) return false
  }
  return true
}

let allGood = true
try {
  if (!runTests()) { console.log('✗ 基线失败，变异无意义'); process.exitCode = 1 }
  else console.log('✓ 基线全绿')

  for (const m of [...MUTANTS, M4]) {
    const count = m.original.split(m.old).length - 1
    if (count !== 1) { console.log(`✗ 变异点不唯一(${count}): ${m.name}`); allGood = false; continue }
    console.log(`→ 变异：${m.name}`)
    writeFileSync(m.file, m.original.replace(m.old, m.new), 'utf8')
    const passed = runTests()
    restore()
    if (passed) { console.log(`✗ 变异「${m.name}」下测试仍全过 —— 抓不到！`); allGood = false }
    else console.log(`✓ 变异「${m.name}」被抓到（测试变红）`)
  }

  restore()
  if (!runTests()) { console.log('✗ 还原后测试不再全绿'); process.exitCode = 1 }
  else console.log('✓ 源码已还原，测试恢复全绿')
  if (!allGood) process.exitCode = 1
} finally { restore() }
