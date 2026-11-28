// 插图占位台账的离线测试：只验证解析与报表，不调模型、不裁图、不写生产库。
// 运行：npx tsx scripts/test-figure-inventory.ts
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildInventory, inventoryMarkdown } from './figure-inventory.js'

let pass = 0
let fail = 0
function check(name: string, cond: unknown, detail?: unknown): void {
  if (cond) {
    pass++
    return
  }
  fail++
  console.log(`✗ ${name}${detail !== undefined ? `（实际 ${JSON.stringify(detail)}）` : ''}`)
}
function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    fail++
    console.log(`✗ ${name}（期望 ${e}，实际 ${a}`)
  } else pass++
}

const tmp = mkdtempSync(join(tmpdir(), 'akg-fig-inv-'))
try {
  const png = join(tmp, 'fig-abc.png')
  writeFileSync(png, 'fake png')

  const MD = [
    '<!-- 视觉清洗产物 v2 -->',
    '',
    '<!-- page 63 -->',
    '第 3 章正文',
    '',
    '⟦图3.1：两台主机通过路由器通信⟧',
    `![图3.1 两台主机通过路由器通信](/api/assets/fig-abc.png)`,
    '',
    '<!-- page 64 -->',
    '⟦图3.2：封装成帧示意⟧',
    '<!-- fig:3.2|bbox=100,200,800,600 -->',
  ].join('\n')

  // -------------------------------------------------------------------------
  // 1. 解析
  // -------------------------------------------------------------------------
  const inv = buildInventory(MD, { source: 'ch3.clean.md', assetsDir: tmp })
  eq('1-1 两页', inv.summary.pages, 2)
  eq('1-2 页码归属', inv.pages, [63, 64])
  eq('1-3 两张图', inv.summary.figures, 2)
  eq('1-4 一张已裁图', inv.summary.withImage, 1)
  eq('1-5 一张纯占位', inv.summary.placeholders, 1)
  eq('1-6 图号', inv.figures.map((f) => f.no), ['3.1', '3.2'])
  eq('1-7 图注来自 ⟦图⟧ 行', inv.figures[0]?.caption, '两台主机通过路由器通信')
  eq('1-8 页码按 page 标记归属', inv.figures.map((f) => f.page), [63, 64])
  eq('1-9 已裁图定位到本地文件', inv.figures[0]?.assetExists, true)
  eq('1-10 占位没有图片 URL', inv.figures[1]?.imageUrl, '')
  check('1-11 自动裁图一律标需复核', inv.figures.every((f) => f.needsReview))
  eq('1-12 缺文件数', inv.summary.missingAssets, 0)
  eq('1-13 没有额外问题', inv.problems, [])

  // -------------------------------------------------------------------------
  // 2. 异常形态
  // -------------------------------------------------------------------------
  const missing = buildInventory(
    ['<!-- page 63 -->', '⟦图3.1：示意⟧', '![图3.1 示意](/api/assets/fig-nope.png)'].join('\n'),
    { assetsDir: tmp },
  )
  eq('2-1 图文件不存在计入缺文件', missing.summary.missingAssets, 1)
  check('2-2 问题点名页与图号', missing.problems[0]?.includes('第 63 页图 3.1'), missing.problems)
  check('2-3 单条也带原因', missing.figures[0]?.problems.some((p) => p.includes('本地图文件不存在')))

  const noAssets = buildInventory(MD)
  eq('2-4 不给 assets 不算缺文件', noAssets.summary.missingAssets, 0)
  check('2-5 不给 assets 明说没校验', noAssets.problems.some((p) => p.includes('未校验')))

  const traversal = buildInventory(
    ['<!-- page 1 -->', '⟦图1.1：示意⟧', '![图1.1 示意](/api/assets/../../etc/passwd)'].join('\n'),
    { assetsDir: tmp },
  )
  eq('2-6 路径穿越不拼出本地路径', traversal.figures[0]?.assetPath, '')
  eq('2-7 路径穿越计入缺文件', traversal.summary.missingAssets, 1)

  const orphan = buildInventory(
    ['<!-- page 9 -->', '⟦图9.9：图注后什么都没有⟧', '紧接着的正文段落。'].join('\n'),
  )
  eq('2-8 图注后没有图片也记一条', orphan.summary.placeholders, 1)
  check('2-9 点名缺图片引用', orphan.problems.some((p) => p.includes('第 9 页图 9.9')), orphan.problems)

  const altFallback = buildInventory(
    ['<!-- page 5 -->', '![图5.7 从 alt 里认图号](/api/assets/fig-abc.png)'].join('\n'),
    { assetsDir: tmp },
  )
  eq('2-10 没有 ⟦图⟧ 行时从图片 alt 取图号', altFallback.figures[0]?.no, '5.7')

  eq('2-11 空 md 全零', buildInventory('').summary.figures, 0)
  eq('2-12 空 md 没有页', buildInventory('').summary.pages, 0)

  // -------------------------------------------------------------------------
  // 3. 报表
  // -------------------------------------------------------------------------
  const report = inventoryMarkdown(inv)
  check('3-1 表头在', report.includes('| 页 | 图号 | 图注 | 图片文件 | 状态 |'))
  check('3-2 两行图', (report.match(/^\| \d+ \|/gm) ?? []).length === 2, report)
  check('3-3 状态区分裁图与占位', report.includes('已裁图 · 位置需复核') && report.includes('占位（未裁图）'))
  check('3-4 汇总带需复核数', report.includes('全部 2 张需人工复核位置'))
  check('3-5 管道符转义', inventoryMarkdown(buildInventory(
    ['<!-- page 1 -->', '⟦图1.1：a|b⟧', '<!-- fig:1.1|bbox=1,2,3,4 -->'].join('\n'),
  )).includes('a\\|b'))
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
