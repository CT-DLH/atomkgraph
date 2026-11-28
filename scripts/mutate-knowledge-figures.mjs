// 变异验证：确认 test-knowledge-figures.ts 真的能抓到回归，而不是单测自嗨。
//
// 每个变异精确替换**一个**字符串 → 跑测试（期望变红）→ 还原。
// 还原走 finally + SIGINT/SIGTERM 双保险：超时被 kill 时 finally 不执行，
// 信号处理器必须兜底，否则源码会带着变异残留（踩过这个坑）。
//
// 运行：node scripts/mutate-knowledge-figures.mjs

import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
// 不能用 `pnpm exec`：git bash 的 shell alias/PATH 在 node 子进程里不继承 → spawnSync ENOENT。
// 用绝对 node 路径 + tsx 的 cli.mjs 最稳。
const TSX_CLI = require.resolve('tsx/cli')

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'packages/core/src/ingest/knowledge-figures.ts')
const testScript = join(root, 'scripts/test-knowledge-figures.ts')

const original = readFileSync(src, 'utf8')

// 变异点 → 说明。每个 old 必须在源码里恰好出现一次。
const MUTANTS = [
  {
    name: '禁用整个补图（直接返回空结果）',
    old: 'export function repairKnowledgeFigures(nodes: SplitNode[], body: string): FigureRepairResult {\n  const figures = collectSectionFigures(body)',
    new: 'export function repairKnowledgeFigures(nodes: SplitNode[], body: string): FigureRepairResult {\n  return { repaired: 0, unmapped: 0, placeholdersRemoved: 0, problems: [], total: collectSectionFigures(body).length }\n  const figures = collectSectionFigures(body)',
  },
  {
    name: '禁用去重（已有图的也重复补）',
    old: 'const missing = figures.filter((f) => !have.has(f.url))',
    new: 'const missing = figures',
  },
  {
    name: '兜底不记待复核 warning',
    old: 'if (!best) {\n      result.problems.push(',
    new: 'if (false && !best) {\n      result.problems.push(',
  },
  {
    name: '不清占位符（xxx.png 假引用留在正文）',
    old: 'cleanPlaceholders(nodes)',
    new: 'void cleanPlaceholders // 变异：不清占位符',
  },
  {
    name: '正则放宽（xxx.png 被当成真图）',
    old: "const IMAGE_URL = /\\/api\\/assets\\/fig-[0-9a-f]{6,}\\.(?:png|jpe?g|webp|svg)/i",
    new: "const IMAGE_URL = /\\/api\\/assets\\/[A-Za-z0-9._-]+\\.(?:png|jpe?g|webp|svg)/i",
  },
]

function restore() {
  const cur = readFileSync(src, 'utf8')
  if (cur !== original) {
    writeFileSync(src, original, 'utf8')
    console.log('  ↩ 源码已还原')
  }
}
process.on('SIGINT', () => { restore(); process.exit(130) })
process.on('SIGTERM', () => { restore(); process.exit(143) })

function runTest() {
  const r = spawnSync(process.execPath, [TSX_CLI, testScript], { cwd: root, encoding: 'utf8', timeout: 60000 })
  return (r.status ?? 1) === 0
}

let allGood = true
try {
  // 基线：未变异时必须全绿
  if (!runTest()) {
    console.log('✗ 基线测试就失败，变异验证无意义')
    process.exitCode = 1
  } else {
    console.log('✓ 基线全绿')
  }

  for (const m of MUTANTS) {
    const count = original.split(m.old).length - 1
    if (count !== 1) {
      console.log(`✗ 变异点不唯一（${count} 处）：${m.name}`)
      allGood = false
      continue
    }
    console.log(`→ 变异：${m.name}`)
    writeFileSync(src, original.replace(m.old, m.new), 'utf8')
    const passed = runTest()
    restore()
    if (passed) {
      console.log(`✗ 变异「${m.name}」下测试仍然全过 —— 这个回归抓不到！`)
      allGood = false
    } else {
      console.log(`✓ 变异「${m.name}」被测试抓到（测试变红）`)
    }
  }

  // 最终确认还原干净、测试恢复全绿
  if (readFileSync(src, 'utf8') !== original) {
    console.log('✗ 源码未能还原')
    process.exitCode = 1
  } else if (!runTest()) {
    console.log('✗ 还原后测试不再全绿')
    process.exitCode = 1
  } else {
    console.log('✓ 源码已还原，测试恢复全绿')
  }
  if (!allGood) process.exitCode = 1
} finally {
  restore()
}
