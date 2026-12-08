// PDF 导出测试（R53）：结构断言走 HTML（不需要浏览器），真出 PDF 只在有 Chrome 时跑。
//
// 运行：npx tsx scripts/test-pdf-export.ts
//
// 为什么断言压在 HTML 上而不是 PDF 上：PDF 是二进制，抠文字出来比对既慢又脆
// （KaTeX 的公式在文本层里是散落的字形，中文还会落在数学字体里，取出来对不齐）。
// 版式正确性由 HTML 结构 + 人工抽查负责；PDF 这一层只验「真的生成了、能打开」。

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  openDatabase,
  KnowledgeService,
  QuestionRepository,
  PdfExportService,
  ExportService,
} from '../../packages/core/src/index.js'

let pass = 0
let failed = 0
function check(name: string, cond: unknown, detail?: string): void {
  if (cond) {
    pass += 1
    console.log(`✅ ${name}${detail ? `  -> ${detail}` : ''}`)
  } else {
    failed += 1
    // 用 ✗ 而不是 ❌：变异执行器（scripts/mutate-ingest.mjs）只认带 ✗ 的行
    console.log(`✗ ${name}${detail ? `  -> ${detail}` : ''}`)
  }
}

/**
 * 只取 `<body>` / `<main>` 里的内容做断言。
 *
 * 必须这么切：`<style>` 里就写着 `.q-ans`、`配套题目`、`page-break` 这些字，
 * 对全篇做 indexOf 会把样式表当成正文（第一版测试正是在这儿误报了 4 条）。
 */
function mainOf(html: string): string {
  const body = html.slice(html.indexOf('<body'))
  return body.slice(body.indexOf('<main>'))
}
function navOf(html: string): string {
  const body = html.slice(html.indexOf('<body'))
  const start = body.indexOf('<nav')
  return start < 0 ? '' : body.slice(start, body.indexOf('</nav>'))
}

// ── 夹具：一棵四层小树，覆盖表格/高亮/公式/一题多挂/参考文献 ────────────────
const db = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const qrepo = new QuestionRepository(db)

const root = ks.create({ title: '第 1 章 测试章', content: '章的导语**很重要**。' })
const secA = ks.create({
  title: '第一节 概念',
  parent_id: root.knowledge_id,
  content: [
    '正文里有==高亮==与==公式 $n$-PDU==，还有行内公式 $x^2$。',
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| 甲 | 乙 |',
    '',
    '> 一句话：引用块。',
    '',
    '- 列表项一',
    '- 列表项二',
  ].join('\n'),
  references: ['1. 《测试教材》第一版', '[维基](https://example.org/x)'],
})
// 图表块（d2，无需浏览器即可渲染）：验证正文里的 ```d2 被内联成 SVG 而非残留占位符。
ks.create({
  title: '图示节',
  parent_id: root.knowledge_id,
  content: ['下面是一张结构图：', '', '```d2', 'a: 概念 -> 结构: 包含', '```'].join('\n'),
})
const secB = ks.create({ title: '第二节 结构', parent_id: root.knowledge_id, content: '第二节正文。' })
ks.create({ title: '1.1 子节', parent_id: secA.knowledge_id, content: '子节正文。' })

const q1 = qrepo.create({
  type: 'single',
  content: '概念题：下面哪个是==正确==的？$a+b$',
  options: ['甲选项', '乙选项', '丙选项', '丁选项'],
  answer: 'B',
  analysis: '因为乙选项对。',
  relate_knowledge_ids: [secA.knowledge_id, secB.knowledge_id], // 一题多挂
})
// 存量脏数据：老库里的选项自带 `A.` 前缀（新写入路径在入口就剥掉了，直接 create 造不出来）。
// 只有这样才能验到「渲染层再剥一次」这条兜底（M204 就是钉它）。
db.prepare('UPDATE question SET options = ? WHERE question_id = ?').run(
  JSON.stringify(['A. 甲选项', '乙选项', '丙选项', '丁选项']),
  q1.question_id,
)
qrepo.create({
  type: 'short',
  content: '简答题：说说结构的组成。',
  answer: '由若干层组成。',
  relate_knowledge_ids: [secB.knowledge_id],
})

const svc = new PdfExportService(db)

// ── 1. 结构：根节点、标题层级、顺序 ───────────────────────────────────────
const built = await svc.buildHtml(root.knowledge_id)
check('[1] buildHtml 返回结果', built !== null)
if (!built) {
  console.log('夹具异常，后续跳过')
  process.exit(1)
}
const html = built.html
const main = mainOf(html)
const nav = navOf(html)

check('[2] 根节点自身出现在导出件里（子树导出曾整棵吞掉根）', html.includes('第 1 章 测试章'))
const secCount = html.match(/<section class="kn/g)?.length
check('[3] 节点数与树一致', secCount === 5, `实际 ${secCount}`)
check('[4] 一级节起新页', main.includes('kn page-break"'))
check('[5] 根节点的正文（章导语）也在', main.includes('章的导语'))

// ── 2. 编号 ──────────────────────────────────────────────────────────────
check('[6] 第一节编号为 1', /<span class="num">1<\/span><h3>第一节 概念/.test(main))
check('[7] 子节编号为 1.1', /<span class="num">1\.1<\/span><h4>1\.1 子节/.test(main))
// 断言「根那一段里根本没有编号 span」，而不是「没有空编号」——
// 后者在「根也被编成 1」时照样通过（这个弱断言被 M197 抓到过）
const rootSection = main.slice(main.indexOf('<section'), main.indexOf('</section>'))
check('[8] 根节点不编号', rootSection.length > 0 && !rootSection.includes('<span class="num">'))

// ── 3. Markdown 渲染与网页一致 ────────────────────────────────────────────
check('[9] 表格渲染成 table', main.includes('<table>') && main.includes('<th>列一</th>'))
check('[10] 引用块渲染成 blockquote', main.includes('<blockquote>'))
check('[11] 列表渲染成 li', main.includes('<li>列表项一</li>'))
check('[12] 高亮渲染成 cloze-text', main.includes('<span class="cloze-text">'))
check(
  '[13] 高亮**内部**的公式也要渲染（==$n$-PDU== 不能显示成字面 $n$）',
  /cloze-text">[^<]*<span class="katex/.test(main),
)
check('[14] 行内公式走 KaTeX', /<span class="katex/.test(main))
check('[15] 没有裸露的 $ 残留在正文里', !main.includes('$n$-PDU') && !main.includes('$x^2$'))

// ── 3b. 图表（d2）被服务端渲染内联，不是残留占位符 ───────────────────────
// `main` 不含 `<style>`，所以 `diagram-svg` / `diagram-pending` 只来自正文节点。
check('[15b] d2 图被内联成 SVG', main.includes('diagram-svg'))
check('[15c] 没有残留的图表占位符', !main.includes('diagram-pending'))
check('[15d] 图表渲染未报错', !main.includes('diagram--error'))

// ── 4. 题目与答案：紧跟知识点 ─────────────────────────────────────────────
// 只在 main 里找：目录里也有一模一样的节标题，全篇 indexOf 会先命中目录那一份
const iA = main.indexOf('第一节 概念')
const iQ1 = main.indexOf('概念题：下面哪个是')
const iB = main.indexOf('第二节 结构')
check('[16] 题目排在所属知识点之后', iA >= 0 && iQ1 > iA)
check('[17] 且排在下一个知识点之前（不是全堆到文末）', iQ1 > 0 && iB > iQ1, `iQ1=${iQ1} iB=${iB}`)
check('[18] 题干里的高亮也渲染了', /cloze-text">正确/.test(main))
check('[19] 选项渲染成 A./B./C./D.', main.includes('>A.</span>') && main.includes('>D.</span>'))
// 注意选项内容被 marked 包了一层 `<p>`，不能写成 `val">A.` 直接拼（M204 曾因此没被抓到）
check('[20] 选项没有重复字母前缀（A. A. xxx）', !/class="val">(?:<p>)?[A-H][.、)．]/.test(main))
check('[21] 答案紧随题目', main.includes('class="q-ans"') && main.includes('答案</span><p>B</p>'))
check('[22] 解析紧随答案', main.indexOf('class="q-ana"') > main.indexOf('class="q-ans"'))
check('[23] 配套题目小标题带数量', main.includes('配套题目 1 道'))

// ── 5. 一题多挂只出一次 ──────────────────────────────────────────────────
const stemCount = main.split('概念题：下面哪个是').length - 1
check('[24] 同时挂两个知识点的题只输出一次（PDF 是给人读的）', stemCount === 1, `出现 ${stemCount} 次`)
check('[25] 被去重的次数记进 stats', built.stats.questionsSkipped === 1, `skipped=${built.stats.questionsSkipped}`)
check('[26] 渲染出的题数 = 去重后数量', built.stats.questionsRendered === 2, `rendered=${built.stats.questionsRendered}`)

// ── 6. 参考文献 ──────────────────────────────────────────────────────────
check('[27] 有文献的节点出「参考文献」小节', main.includes('class="refs"') && main.includes('《测试教材》第一版'))
check('[28] 文献里的链接渲染成 a', main.includes('href="https://example.org/x"'))
check('[29] 没有文献的节点不出空小节', main.split('class="refs"').length - 1 === 1)

// ── 7. 目录 ──────────────────────────────────────────────────────────────
check('[30] 目录存在', nav.length > 0)
check('[31] 目录不含根节点（它就是封面标题）', nav.length > 0 && !nav.includes('第 1 章 测试章'))
check('[32] 目录含二级条目', nav.includes('1.1'))

// ── 8. 版式开关 ──────────────────────────────────────────────────────────
const noAns = await svc.buildHtml(root.knowledge_id, { answers: 'exclude' })
check('[33] answers=exclude 时不输出答案块', !!noAns && !mainOf(noAns.html).includes('class="q-ans"'))
check('[34] 但题干还在', !!noAns && mainOf(noAns.html).includes('概念题：下面哪个是'))

const shallow = await svc.buildHtml(root.knowledge_id, { maxDepth: 1 })
check('[35] maxDepth=1 时截断子节', !!shallow && !mainOf(shallow.html).includes('子节正文'))
check('[36] maxDepth=1 时保留一级节', !!shallow && mainOf(shallow.html).includes('第二节正文'))

const noToc = await svc.buildHtml(root.knowledge_id, { tocDepth: 0 })
check('[37] tocDepth=0 不出目录', !!noToc && !noToc.html.includes('<nav class="toc">'))

const noBreak = await svc.buildHtml(root.knowledge_id, { pageBreakDepth: null })
check('[38] pageBreakDepth=null 不强制分页', !!noBreak && !mainOf(noBreak.html).includes('kn page-break"'))

const appendix = await svc.buildHtml(root.knowledge_id, { questions: 'appendix' })
check('[39] appendix 版式不出 inline 题目', !!appendix && !mainOf(appendix.html).includes('配套题目'))
check('[40] appendix 版式有「习题」一章', !!appendix && mainOf(appendix.html).includes('<h2>习题</h2>'))

const noRefs = await svc.buildHtml(root.knowledge_id, { refs: false })
check('[41] refs=false 时不出参考文献', !!noRefs && !mainOf(noRefs.html).includes('class="refs"'))

// ── 9. 与 Markdown 导出同源（同一份计数） ────────────────────────────────
const tree = new ExportService(db).collectTree(root.knowledge_id)
check('[42] collectTree 含根且前序', !!tree && tree.nodes[0]?.node.knowledge_id === root.knowledge_id)
check('[43] collectTree 节点数与 HTML 一致', !!tree && tree.nodeCount === built.stats.nodes)
check('[44] 题目按节点挂好', !!tree && (tree.byNode.get(secA.knowledge_id) ?? []).length === 1)

// ── 10. 真出 PDF（没有浏览器就明确跳过，不算失败） ───────────────────────
const outDir = join(process.cwd(), 'scripts', 'output')
const outPdf = join(outDir, 'test-pdf-export.pdf')
let pdfSkipped = false
try {
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })
  const res = await svc.exportPdf(root.knowledge_id)
  check('[45] exportPdf 返回 pdf 与统计', res !== null && res.pdf.length > 1000)
  if (res) {
    writeFileSync(outPdf, res.pdf)
    check('[46] PDF 魔数是 %PDF', res.pdf.subarray(0, 5).toString('latin1') === '%PDF-')
    check('[47] 用了真实浏览器（非 mock）', /chrome|edge|chromium/i.test(res.chrome), res.chrome)
    check(
      '[48] 统计里的题数与 HTML 一致',
      res.stats.questionsRendered === built.stats.questionsRendered,
      `${res.stats.questionsRendered} vs ${built.stats.questionsRendered}`,
    )
    console.log(`   已写出 ${(res.pdf.length / 1024).toFixed(0)} KB → ${outPdf}`)
  }
} catch (e) {
  const msg = (e as Error).message
  if (msg.includes('找不到可用的 Chrome')) {
    pdfSkipped = true
    console.log(`⏭  [45-48] 跳过：${msg}`)
  } else {
    check('[45] exportPdf 不抛异常', false, msg)
  }
}

db.close()
const total = pass + failed
console.log(`\n总计 ${pass}/${total} 通过${pdfSkipped ? '（PDF 段落已跳过）' : ''}`)
if (failed > 0) {
  console.log(`失败 ${failed} 项`)
  process.exit(1)
}
