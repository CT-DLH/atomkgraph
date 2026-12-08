/**
 * 探测 @rojer/katex-mini 的 parseLatex 输出结构。
 *
 * 决定用它替换服务端图片方案之前，必须先确认两件事：
 *   1. 产出的节点是 rich-text 认的（name/attrs/children/type），而不是 HTML 字符串
 *   2. 公式的排版靠的是 class（微信 rich-text 明确「全局支持 class 和 style」）
 *      还是内联 style——若两者都有则可直接用，若缺了关键样式则需要补
 *
 * 只在开发期用，不参与验证。
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

// 以小程序目录为基准解析：pnpm 严格隔离，从 scripts/ 解析会失败
const entry = fileURLToPath(new URL('../apps/miniprogram/index.js', import.meta.url))
const require_ = createRequire(entry)
const mod = require_('@rojer/katex-mini')

const cases = [
  { name: '行内', tex: 'n', display: false },
  { name: '块级分式', tex: '\\frac{a}{b}', display: true },
  { name: '非法公式', tex: '\\thiscommanddoesnotexist{', display: false },
]

for (const c of cases) {
  console.log(`\n=== ${c.name}: parseLatex(${JSON.stringify(c.tex)}, display=${c.display}) ===`)
  try {
    const out = mod.parseLatex(c.tex, { displayMode: c.display, throwError: false })
    const arr = Array.isArray(out) ? out : [out]
    console.log('类型:', Array.isArray(out) ? 'array' : typeof out)
    console.log('节点数:', arr.length)
    console.log('顶层 name:', arr.map((n) => n.name).join(','))
    console.log(JSON.stringify(arr, null, 1).slice(0, 1200))
  } catch (e) {
    console.log('抛异常:', e instanceof Error ? e.message : String(e))
  }
}

// 结构性检查：rich-text 元素节点必须有 name，文本节点必须有 text
function validate(nodes: any[], path: string, errs: string[]) {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (!n || typeof n !== 'object') {
      errs.push(`${path}[${i}] 不是对象`)
      continue
    }
    if (!n.name && !n.text) errs.push(`${path}[${i}] 缺 name/text`)
    if (Array.isArray(n.children)) validate(n.children, `${path}[${i}].children`, errs)
  }
}

console.log('\n=== 结构合法性（rich-text 契约） ===')
for (const c of cases.slice(0, 2)) {
  const out = mod.parseLatex(c.tex, { displayMode: c.display, throwError: false })
  const arr = Array.isArray(out) ? out : [out]
  const errs: string[] = []
  validate(arr, 'root', errs)
  console.log(`${c.name}: ${errs.length ? '✗ ' + errs.slice(0, 3).join('; ') : '✓ 节点结构合法'}`)
}

// 是否含关键排版 class
console.log('\n=== 排版信息是否靠 class 承载 ===')
const block = JSON.stringify(mod.parseLatex('\\frac{a}{b}', { displayMode: true, throwError: false }))
console.log('含 .katex-display:', block.includes('katex-display'))
console.log('含 .mfrac:', block.includes('mfrac'))
console.log('含 .mord:', block.includes('mord'))
