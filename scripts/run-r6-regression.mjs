// R6 回归运行器：顺序跑关键测试脚本（各自 :memory:，互不干扰）。
import { spawnSync } from 'node:child_process'

const tests = [
  'test-repos.ts',
  'test-services.ts',
  'test-quiz.ts',
  'test-search.ts',
  'test-import.ts',
  'test-export.ts',
  'test-revision.ts',
  'test-question-link.ts',
  'test-question-search.ts',
  'test-draft.ts',
  'test-mastery.ts',
  'test-db.ts',
  'test-graph-engine.ts',
  'test-tag-vnodes.ts',
  // R5 阅读计数 / R4 AI 学生评论 / R3 分区层 + 领土
  'test-read.ts',
  'test-comment.ts',
  'test-partition.ts',
  'test-territory.ts',
  // R3-b3 语义噪声地形（树布局 + 有机领土）
  'test-terrain.ts',
  // R18 字段级操作（标签增删 / 正文局部编辑 / 类型枚举 / 排序锚点）
  'test-field-ops.ts',
  // R19 题目概述 + 一题多解（含题干兜底截断）
  'test-question-ops.ts',
]

let failed = 0
for (const t of tests) {
  const r = spawnSync('npx', ['tsx', `scripts/${t}`], { stdio: 'inherit', shell: true })
  if (r.status !== 0) {
    console.error(`\n❌ ${t} 失败（exit ${r.status}）`)
    failed++
  }
}
console.log(failed === 0 ? '\n✅ 全部回归通过' : `\n❌ ${failed} 个测试失败`)
process.exit(failed === 0 ? 0 : 1)
