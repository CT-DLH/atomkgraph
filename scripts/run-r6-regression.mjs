// R61 回归运行器：顺序跑关键测试脚本（各自 :memory: 或真库副本，互不干扰）。
//
// 两类脚本的分工：
//   `test-*.ts`  —— 单元/集成断言，`npx tsx` 跑（本文件负责）
//   `verify-*.mjs` —— 需要真实 HTTP 或浏览器的验证，见文件末尾的提示（不在此跑：
//                    它们依赖 server/Chrome 在跑，进了 CI 会假红）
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
  // R61 题库视图地基：source 筛选不丢弃 / 失效关联 / 排序 SQL 与 JS 等价
  'test-question-order.ts',
  // R61 题目视图查询层（真库副本）：范围语义 / 层级排序 / 游标分页 / facets / 卷
  'test-question-view.ts',
  // R61 重挂载服务：目标口径与视图同源 / 四种结局 / 不硬凑 / prune 干跑
  'test-relink.ts',
  // R61 录入建卷：PaperPlanner / paper_order 全卷递增 / 幂等 / 降级散题池
  'test-paper-ingest.ts',
  // R61-P5 变式题族：source_detail 反填 / 族列表 / 出题去重（练迁移不练记忆）
  'test-variant.ts',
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
console.log(
  '\nℹ 需要运行中环境的验证脚本（不在此跑，避免 CI 假红）：\n' +
    '   node scripts/verify-r61-p0.ts            真库副本：source/失效关联/排序一致性\n' +
    '   node node_modules/tsx/dist/cli.mjs scripts/verify-r61-api.mjs   app.inject：双路径/参数校验/卷 CRUD/重挂\n' +
    '   node scripts/verify-r61-live.mjs         打真实端口（需 server:3939）\n' +
    '   node scripts/verify-r61-ui.mjs           真实 Chrome（需 server:3939 + web:5173）',
)
process.exit(failed === 0 ? 0 : 1)
