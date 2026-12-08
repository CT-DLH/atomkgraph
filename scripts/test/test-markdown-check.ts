// R28「写入时返回 Markdown/LaTeX 渲染体检」单元测试。
// 运行：node node_modules/tsx/dist/cli.mjs scripts/test-markdown-check.ts
//
// 与另外两个脚本的分工：
//   · 本脚本：纯函数判定 + 写路径（Service/Repository）是否真的挂上 `md_check`；
//   · `apps/web/verify-md-parity.mjs`：用**真实 marked + katex** 渲染同一份内容，
//     断言「体检说坏 ⇒ 真渲染出红色报错」「体检说好 ⇒ 真不报错」（防误报/漏报）；
//   · `apps/mcp/verify-r28-api.mjs`：HTTP + MCP 双层，断言字段真的回了调用方。
//
// 断言纪律（本项目踩过太多次）：
//   1. `every/some/includes` 对空集合平凡为真 → 先断集合非空；
//   2. 变异测试必须能让本脚本**干净变红**（不崩、能定位到哪条）。

import { openDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/index.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { lintMarkdown, checkMarkdownFields } from '../../packages/shared/src/markdown-check.js'
import type { DB } from '../../packages/core/src/db/connection.js'

let pass = 0
let failed = 0
function check(cond: unknown, msg: string, detail = ''): void {
  if (cond) {
    pass++
    console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`)
  } else {
    failed++
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}
const j = (v: unknown): string => JSON.stringify(v)

/** 安全执行：让「应该被拒绝/不该抛」的分支变成红断言，而不是让脚本崩掉。 */
function safe<T>(fn: () => T): { v: T | null; err: string } {
  try {
    return { v: fn(), err: '' }
  } catch (e) {
    return { v: null, err: e instanceof Error ? e.message : String(e) }
  }
}

const kinds = (r: { errors: { kind: string }[]; warnings: { kind: string }[] }): string[] => [
  ...r.errors.map((e) => 'E:' + e.kind),
  ...r.warnings.map((e) => 'W:' + e.kind),
]

// ───────────────────────────────────────────────────────────────────────────
// [A] 正常内容：不该报错，且统计对不对
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[A] 正常内容：识别公式、统计准确、不误报')

const docNormal = [
  '# 导数',
  '',
  '定义：$f\'(x)=\\lim_{h\\to 0}\\frac{f(x+h)-f(x)}{h}$',
  '',
  '$$',
  '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
  '$$',
  '',
  '第 4 行还有一个行内公式 $e^{i\\pi}+1=0$。',
].join('\n')

const rA = lintMarkdown(docNormal)
check(rA.ok, '[A1] 正常文档 ok=true', j(kinds(rA)))
check(rA.errors.length === 0, '[A2] 正常文档没有 error', j(rA.errors.length))
check(rA.stats.formulas === 3, '[A3] 识别出 3 个公式', j(rA.stats))
check(rA.stats.inline_formulas === 2, '[A4] 行内 2 个', j(rA.stats.inline_formulas))
check(rA.stats.block_formulas === 1, '[A5] 块级 1 个', j(rA.stats.block_formulas))
check(rA.stats.lines === 9, '[A6] 行数统计对', j(rA.stats.lines))

const rA2 = lintMarkdown('没有任何公式的一段话，只讲概念。')
check(rA2.ok && rA2.stats.formulas === 0, '[A7] 无公式内容 ok 且公式数 0', j(rA2.stats))

// ───────────────────────────────────────────────────────────────────────────
// [B] katex 语法错误：必须是 error，且带行号 / 原文 / 原始报错
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[B] katex 语法错误')

const docBadCmd = '求解\n\n$$\n\\fraq{1}{2}\n$$'
const rB1 = lintMarkdown(docBadCmd)
check(!rB1.ok, '[B1] 公式命令拼错（\\fraq）→ ok=false')
check(rB1.errors.length === 1, '[B2] 恰好 1 条 error', j(rB1.errors.length))
const e1 = rB1.errors[0]
check(e1?.kind === 'math-parse', '[B3] kind=math-parse', j(e1?.kind))
check(e1?.line === 3, '[B4] 行号指向公式块开符行（第 3 行）', j(e1?.line))
check(
  (e1?.message ?? '').includes('Undefined control sequence'),
  '[B5] message 里带 katex 原始报错',
  j(e1?.message),
)
check(
  (e1?.message ?? '').includes('\\fraq'),
  '[B6] message 里带出错命令名（模型据此知道改什么）',
  j(e1?.message),
)
check(
  (e1?.message ?? '').includes('\u0332') === false,
  '[B7] 报错里的组合下划线 U+0332 已被清掉（否则模型看到的是乱码）',
  j((e1?.message ?? '').includes('\u0332')),
)
check((e1?.source ?? '').includes('\\fraq'), '[B8] source 是出错原文片段', j(e1?.source))

// 行内公式错误：行号更精确（就在那一行）
const rB2 = lintMarkdown('第一行正常\n第二行有 $\\left( x$ 这种没闭合的括号')
check(!rB2.ok, '[B9] 行内公式 \\left 没配对 → ok=false')
check(rB2.errors[0]?.line === 2, '[B10] 行内错误报在那一行（第 2 行）', j(rB2.errors[0]?.line))
check(
  (rB2.errors[0]?.message ?? '').includes("Expected '\\right'"),
  '[B11] 行内错误带 katex 原文',
  j(rB2.errors[0]?.message),
)

// 一条正文里多个错误 → 全都要报出来（不是只报第一个）
const docMulti = ['$\\fraq{1}{2}$', '', '$\\badcmd{x}$', '', '$\\left(x$'].join('\n')
const rB3 = lintMarkdown(docMulti)
check(rB3.errors.length === 3, '[B12] 三个坏公式全部报出（不是只报第一条）', j(rB3.errors.length))
check(
  rB3.errors.every((e) => typeof e.line === 'number' && e.line >= 1),
  '[B13] 每条 error 都带行号',
)

// ───────────────────────────────────────────────────────────────────────────
// [C] 定界符 / 结构问题（「看起来没问题、实际原样显示」的那一类）
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[C] 定界符与结构')

const rC1 = lintMarkdown('$$\nx^2\n后面还有正文')
check(!rC1.ok, '[C1] 公式块没闭合 → ok=false')
check(
  rC1.errors.some((e) => e.kind === 'math-unclosed' && e.line === 1),
  '[C2] 报 math-unclosed @第 1 行',
  j(kinds(rC1)),
)

const rC2 = lintMarkdown('$$ \nx^2\n$$')
check(
  rC2.errors.some((e) => e.kind === 'math-unclosed' && (e.message ?? '').includes('行尾有空白')),
  '[C3] 开符行尾随空格（marked 认不出来）→ error 且说明原因',
  j(kinds(rC2)),
)

const rC3 = lintMarkdown('$$\nx^2\n$$ ')
check(
  rC3.errors.some((e) => (e.message ?? '').includes('想闭合')),
  '[C4] 闭符行尾随空格 → 指出「看起来想闭合但不是」',
  j(kinds(rC3)),
)

const rC4 = lintMarkdown('正文一行\n$$\nx\n$$')
check(
  rC4.warnings.some((e) => (e.message ?? '').includes('没有空行')),
  '[C5] 公式块前缺空行 → warning（段落会把它吞掉）',
  j(kinds(rC4)),
)

// 有空行时不该误报 C5
const rC5 = lintMarkdown('正文一行\n\n$$\nx\n$$')
check(
  !rC5.warnings.some((e) => (e.message ?? '').includes('没有空行')),
  '[C6] 有空行时不误报「缺空行」',
  j(kinds(rC5)),
)

const rC6 = lintMarkdown('价格是 $5 和 $6，还有 $x^2 忘了闭合')
check(rC6.ok, '[C7] 孤立 $ 不升级成 error（金额是合法文本）', j(kinds(rC6)))
check(
  rC6.warnings.some((e) => (e.message ?? '').includes('没有配对')),
  '[C8] 但要有 warning 提示「有几个未配对 $」',
  j(kinds(rC6)),
)

const rC7 = lintMarkdown('$$\n\n$$')
check(
  rC7.warnings.some((e) => e.kind === 'math-empty'),
  '[C9] 空公式块 → warning math-empty',
  j(kinds(rC7)),
)

const rC8 = lintMarkdown('```python\nprint(1)\n')
check(
  rC8.errors.some((e) => e.kind === 'fence-unclosed' && e.line === 1),
  '[C10] 代码围栏没闭合 → error @第 1 行',
  j(kinds(rC8)),
)

// 表格里公式含裸 `|`（真库实测挖出来的：markdown 先按 | 切单元格）
const tablePipe = '| 函数 | 值 |\n| --- | --- |\n| $|x|$ | 1 |'
const rC9 = lintMarkdown(tablePipe)
check(
  rC9.errors.some((e) => e.kind === 'math-table-pipe' && e.line === 3),
  '[C11] 表格单元格里的 $|x|$ → error math-table-pipe @第 3 行',
  j(kinds(rC9)),
)
check(rC9.stats.formulas === 0, '[C12] 被 | 切断的公式不计入公式数', j(rC9.stats.formulas))

const rC10 = lintMarkdown('绝对值 $|x|$ 写在正文里是完全正常的')
check(
  rC10.ok && rC10.stats.formulas === 1,
  '[C13] 表格之外 $|x|$ 不误报（正常渲染）',
  j([rC10.ok, rC10.stats.formulas]),
)

const rC11 = lintMarkdown('| 函数 | 值 |\n| --- | --- |\n| $\\lvert x\\rvert$ | 1 |')
check(rC11.ok, '[C14] 表格里用 \\lvert…\\rvert 写绝对值不报错', j(kinds(rC11)))

// ───────────────────────────────────────────────────────────────────────────
// [D] 不该检查的地方：代码块 / 行内代码 / 转义的美元符
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[D] 代码与转义：不误报')

const rD1 = lintMarkdown('```\n$$\n\\fraq{1}{2}\n$$\n```')
check(rD1.ok, '[D1] 围栏里的坏公式不检查（页面也不会渲染它）', j(kinds(rD1)))
check(rD1.stats.formulas === 0, '[D2] 围栏里的 $ 不计入公式数', j(rD1.stats))

const rD2 = lintMarkdown('代码 `$\\fraq{1}{2}$` 后面正常')
check(rD2.ok && rD2.stats.formulas === 0, '[D3] 行内代码里的 $ 不当公式', j(rD2.stats))

const rD3 = lintMarkdown('价格 \\$5 和 \\$6，没有公式')
check(rD3.ok && rD3.warnings.length === 0, '[D4] 转义的 \\$ 不算未配对', j(kinds(rD3)))

// 围栏数量统计（有闭合的）
const rD4 = lintMarkdown('```js\nconst a = 1\n```\n\n```\n\$x\$\n```')
check(rD4.stats.code_fences === 2, '[D5] 两个围栏都数到', j(rD4.stats.code_fences))

// ───────────────────────────────────────────────────────────────────────────
// [E] 多字段（题目）：field 归属 + 聚合 ok
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[E] 多字段聚合')

const rE1 = checkMarkdownFields([
  { field: 'content', text: '求 $\\fraq{1}{2}$ 的值' },
  { field: 'options[1]', text: '选项 B 正常' },
])
check(!rE1.ok, '[E1] 任一字段坏 → 整体 ok=false')
check(rE1.errors[0]?.field === 'content', '[E2] error 带 field=content', j(rE1.errors[0]?.field))
check(
  j(rE1.fields) === j(['content', 'options[1]']),
  '[E3] fields 按输入顺序列出所有检查过的非空字段',
  j(rE1.fields),
)
check(rE1.fields?.includes('content') === true, '[E4] 检查过的字段列在 fields 里', j(rE1.fields))

const rE2 = checkMarkdownFields([
  { field: 'content', text: '正常题干 $x^2$' },
  { field: 'options[0]', text: '$\\left( x$' },
  { field: 'analyses[0].content', text: '解析里也有坏公式 $\\bad$' },
])
check(rE2.errors.length === 2, '[E5] 两个字段各有 1 条 error', j(rE2.errors.length))
check(
  j(rE2.errors.map((e) => e.field).sort()) === j(['analyses[0].content', 'options[0]']),
  '[E6] field 各自归位（不串字段）',
  j(rE2.errors.map((e) => e.field)),
)

const rE3 = checkMarkdownFields([{ field: 'content', text: '' }, { field: 'a', text: null }])
check(rE3.ok && (rE3.fields ?? []).length === 0, '[E7] 空字段跳过、fields 为空', j(rE3))

// ───────────────────────────────────────────────────────────────────────────
// [F] 写路径：Service / Repository 必须真的挂上 md_check
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[F] 写路径接入')

const db: DB = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const qrepo = new QuestionRepository(db)

const kGood = ks.create({ title: '导数', content: '公式 $f\'(x)$ 正常' })
check(kGood.md_check?.ok === true, '[F1] create 返回 md_check 且 ok=true', j(kGood.md_check?.stats))
check(
  (kGood.md_check?.stats.formulas ?? 0) === 1,
  '[F2] create 的 stats 数到 1 个公式',
  j(kGood.md_check?.stats.formulas),
)

const kBad = ks.create({ title: '坏公式', content: '$$\n\\fraq{1}{2}\n$$' })
check(kBad.md_check?.ok === false, '[F3] create 坏公式 → md_check.ok=false')
check(
  kBad.md_check?.errors[0]?.field === 'content',
  '[F4] 知识点体检的 field 固定为 content',
  j(kBad.md_check?.errors[0]?.field),
)
check(
  (kBad.md_check?.errors[0]?.line ?? 0) === 1,
  '[F5] 行号是正文内的真实行号',
  j(kBad.md_check?.errors[0]?.line),
)

// create 空正文：仍返回 md_check（ok），调用方不必判空
const kEmpty = ks.create({ title: '空节点' })
check(kEmpty.md_check?.ok === true, '[F6] 空正文也回 md_check（ok=true）', j(kEmpty.md_check?.stats))

// update 只改标题 → 不挂 md_check（避免「正文被改了」的错觉）
const u1 = ks.update(kGood.knowledge_id, { title: '导数（改名）' })
check(u1?.md_check === undefined, '[F7] 只改标题 → 不回 md_check', j(u1?.md_check))

// update 改正文（坏的）→ 挂上，且是落库后的内容
const u2 = ks.update(kGood.knowledge_id, { content: '$\\badcmd$' })
check(u2?.md_check?.ok === false, '[F8] 改正文为坏公式 → md_check.ok=false')

// update 用 content_append 追加坏公式 → 体检的是**合并后**全文
const kAppend = ks.create({ title: '追加', content: '正常开头 $x$' })
const u3 = ks.update(kAppend.knowledge_id, { content_append: '$$\n\\nope\n$$' })
check(
  u3?.md_check?.errors.length === 1,
  '[F9] content_append 引入的坏公式也被检出',
  j(u3?.md_check?.errors.length),
)
check(
  (u3?.md_check?.errors[0]?.line ?? 0) > 1,
  '[F10] 行号是合并后正文里的行号（不是追加片段的第 1 行）',
  j(u3?.md_check?.errors[0]?.line),
)

// update 改标签 → 不挂 md_check
const u4 = ks.update(kAppend.knowledge_id, { tag_ids: [] })
check(u4?.md_check === undefined, '[F11] 只改标签 → 不回 md_check', j(u4?.md_check))

// detail 读侧也能拿到体检
const d1 = ks.detail(kBad.knowledge_id)
check(d1?.md_check?.ok === false, '[F12] detail 返回 md_check（读侧可复查）', j(d1?.md_check?.ok))
const d2 = ks.detail(kEmpty.knowledge_id)
check(d2?.md_check?.ok === true, '[F13] detail 正常内容 ok=true')

// 题目：create / update 都要挂，且 field 归属对
const q1 = qrepo.create({
  content: '求 $\\fraq{1}{2}$ 的值',
  type: 'single',
  options: ['1', '$2$'],
  answer: 'A',
})
check(q1.md_check?.ok === false, '[F14] 题目 create 坏题干 → md_check.ok=false')
check(q1.md_check?.errors[0]?.field === 'content', '[F15] 题目 error 指向 content')

const q2 = qrepo.create({ content: '正常题干 $x^2$', type: 'single', options: ['A', 'B'], answer: 'A' })
const qu = qrepo.update(q2.question_id, { options: ['$\\left( x$', 'B'] })
check(qu?.md_check?.ok === false, '[F16] 题目 update 坏选项 → md_check.ok=false')
check(
  qu?.md_check?.errors[0]?.field === 'options[0]',
  '[F17] field 精确到 options[0]（下标是实际位置，不是笼统的 options）',
  j(qu?.md_check?.errors[0]?.field),
)

// 只改难度 → 不挂
const qu2 = qrepo.update(q2.question_id, { difficulty: 0.9 })
check(qu2?.md_check === undefined, '[F18] 题目只改难度 → 不回 md_check', j(qu2?.md_check))

// analyses 多解析也要检查
const q3 = qrepo.create({
  content: '题干正常',
  type: 'short',
  analyses: [{ title: '解法一', content: '$$\n\\fraq\n$$' }],
})
check(q3.md_check?.ok === false, '[F19] analyses[i].content 里的坏公式被检出')
check(
  (q3.md_check?.errors[0]?.field ?? '').startsWith('analyses['),
  '[F20] field 指向 analyses[0].content',
  j(q3.md_check?.errors[0]?.field),
)

// ───────────────────────────────────────────────────────────────────────────
// [G] 真实库数据：不崩、结论自洽、证据可回溯
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[G] 真实数据 roundtrip')

// 塞一批贴近真实写法的内容（含公式、表格、代码、中文）
const samples: Array<[string, string]> = [
  ['高数', '洛必达法则：$\\lim\\frac{f(x)}{g(x)}=\\lim\\frac{f\'(x)}{g\'(x)}$\n\n| 条件 | 说明 |\n| --- | --- |\n| 0/0 | 可用 |'],
  ['线代', '$$\nA^{-1} = \\frac{1}{|A|}A^*\n$$'],
  ['编程', '```ts\nconst x = $y // 这行里的 $ 不是公式\n```'],
  ['坏例子', '均值不等式 $\\frac{a+b}{2} \\ge \\sqrt{ab$ 少了个括号'],
]
for (const [title, content] of samples) ks.create({ title, content })

const all = ks.list()
check(all.length >= 4, '[G1] 取样库非空（防空转断言）', j(all.length))
let gOk = 0
let gBad = 0
let inconsistent = 0
let missingEvidence = 0
for (const k of all) {
  const r = lintMarkdown(k.content)
  if (r.ok !== (r.errors.length === 0)) inconsistent++
  if (r.ok) gOk++
  else gBad++
  // 关键断言：每条 error 的 source 必须真的出现在原文里（不能是编造的）
  for (const e of r.errors) {
    if (e.kind === 'math-parse' && e.source && !k.content.includes(e.source.replace(/…$/, ''))) {
      missingEvidence++
      console.log('   ⚠️ 无法回溯的证据：', k.title, j(e.source))
    }
  }
}
check(inconsistent === 0, '[G2] ok 与 errors 长度自洽', j(inconsistent))
check(gOk > 0, '[G3] 有正常内容（不是全坏）', j(gOk))
check(gBad > 0, '[G4] 坏内容确实被检出', j(gBad))
check(missingEvidence === 0, '[G5] 每条 error 的 source 都能在原文里找到', j(missingEvidence))

// 大文档性能：不该慢到影响写路径
const bigDoc = Array.from({ length: 300 }, (_, i) => `第 ${i} 段：$a_${i}+b_${i}=c_${i}$`).join('\n\n')
const t0 = Date.now()
const rBig = lintMarkdown(bigDoc)
const cost = Date.now() - t0
check(rBig.stats.formulas === 300, '[G6] 300 个公式全部识别', j(rBig.stats.formulas))
check(cost < 3000, '[G7] 300 公式的体检耗时 < 3s（写路径可接受）', cost + 'ms')

// ───────────────────────────────────────────────────────────────────────────
// [H] 导入拆解：汇总 md_errors（一次导入几十个节点，不能逐条回报告）
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[H] 导入汇总')

const { ImportService } = await import('../../packages/core/src/services/import-service.js')

const importerBad = new ImportService(db, async () => [
  { title: '导入-好', content: '公式 $x^2$ 正常', parent_hint: null, knowledge_type: 'fact' as const },
  { title: '导入-坏', content: '$$\n\\fraq{1}{2}\n$$', parent_hint: null, knowledge_type: 'fact' as const },
])
const imp1 = await importerBad.importText('随便一段原文')
check(imp1.created === 2, '[H1] 两个节点都建了（渲染问题不阻断导入）', j(imp1.created))
check(imp1.md_errors === 1, '[H2] 汇总出 1 条渲染错误', j(imp1.md_errors))
check(
  (imp1.md_issue_ids ?? []).length === 1 && (imp1.md_issue_ids?.[0] ?? '').startsWith('kn_'),
  '[H3] 指出有问题的节点 id',
  j(imp1.md_issue_ids),
)

const importerGood = new ImportService(db, async () => [
  { title: '导入-全好', content: '只有文字，没有公式', parent_hint: null, knowledge_type: 'fact' as const },
])
const imp2 = await importerGood.importText('原文')
check(imp2.md_errors === undefined, '[H4] 全部正常时**不带** md_errors（不刷屏）', j(imp2.md_errors))

db.close()

console.log(`\n总计 ${pass + failed} 项：✅ ${pass} / ❌ ${failed}`)
if (failed > 0) process.exit(1)
