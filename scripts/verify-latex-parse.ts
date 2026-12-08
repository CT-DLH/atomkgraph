// 验证 markdown.js 对公式的解析：行内 + 块级，且代码块里的 $ 不被误判。
//
// 断言一律走 nodesToHtml 的**输出**，而不是去猜节点的 style 串内容。
// 样式常量里没有 "math" 字样（S.math 是一串 font-family/border-radius），
// 用 style 字符串做特征匹配很容易写错，而 HTML 里的 class="akg-math" 才是真实契约。
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)
const MD = require_('../apps/miniprogram/utils/markdown.js') as {
  markdownToNodes: (md: string) => Array<Record<string, any>>
  nodesToHtml: (nodes: Array<Record<string, any>>) => string
}

let pass = 0
let fail = 0
function assert(cond: boolean, label: string, extra?: string) {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${extra ? ' —— ' + extra : ''}`)
  }
}

/** 数 HTML 里出现了多少个公式占位。 */
function mathCount(html: string): number {
  return (html.match(/class="akg-math/g) || []).length
}

console.log('\n[1] 行内公式')
{
  const html = MD.nodesToHtml(MD.markdownToNodes('当 $n \\to \\infty$ 时，$a_n \\to 0$。'))
  assert(mathCount(html) === 2, `[1] 识别出 2 个行内公式（实际 ${mathCount(html)}）`)
  assert(html.includes('data-tex='), '[1] 每个公式带 data-tex 源码')
  assert(!html.includes('data-display'), '[1] 行内公式不带块级标记')
}

console.log('\n[2] 块级公式 $$...$$')
{
  const html = MD.nodesToHtml(MD.markdownToNodes('$$\\frac{a}{b}$$'))
  assert(mathCount(html) === 1, `[2] 识别出 1 个块级公式（实际 ${mathCount(html)}）`)
  assert(html.includes('data-display="block"'), '[2] 带块级标记')
  // 源码要完整（反斜杠不能被吃掉）
  assert(html.includes('frac{a}{b}'), '[2] tex 源码完整')
}

console.log('\n[3] 代码块里的 $ 不被当成公式')
{
  const html = MD.nodesToHtml(
    MD.markdownToNodes('代码示例：\n\n```\nprice = $100\n```\n\n正文有 $x$。'),
  )
  assert(html.includes('price = $100'), '[3] 代码块内的 $100 原样保留')
  assert(mathCount(html) === 1, `[3] 正文 $x$ 被识别为公式（${mathCount(html)} 个）`)
}

console.log('\n[4] 行内与块级混排')
{
  const html = MD.nodesToHtml(
    MD.markdownToNodes('先看 $x$，再看块级：\n\n$$y^2$$\n\n结尾 $z$。'),
  )
  assert(mathCount(html) === 3, `[4] 共 3 个公式（实际 ${mathCount(html)}）`)
  assert((html.match(/data-display="block"/g) || []).length === 1, '[4] 其中 1 个是块级')
}

console.log('\n[5] 无公式时不产生占位')
{
  const html = MD.nodesToHtml(MD.markdownToNodes('普通文本，没有任何公式。'))
  assert(mathCount(html) === 0, '[5] 普通文本无公式占位')
}

console.log('\n[6] 非法公式不崩，产出占位')
{
  const html = MD.nodesToHtml(MD.markdownToNodes('错的 $\\unknowncmd{公式}$ 结束'))
  assert(mathCount(html) === 1, '[6] 非法公式仍产出占位（交给 KaTeX 降级）')
}

console.log('\n[7] HTML 转义：公式源码里的引号不破坏属性')
{
  const html = MD.nodesToHtml(MD.markdownToNodes('$a "b" c$'))
  assert(html.includes('data-tex="'), '[7] 属性结构完整')
  // 源码里的引号必须转义成实体，不能把属性截断
  assert(html.includes('&quot;'), '[7] 引号已转义')
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
if (fail > 0) process.exitCode = 1
