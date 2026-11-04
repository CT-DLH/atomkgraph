// R28 渲染体检的「真渲染对拍」脚本。
//
// 为什么必须有它：`lintMarkdown` 是**手写的分隔符扫描器**，它必须与页面真正用的
// 渲染器（marked + marked-katex-extension）说同一套规则。扫描器与渲染器一旦漂移，
// 体检就会变成噪音：要么误报（把好公式报成错），要么漏报（用户看到红色报错但 AI 被告知一切正常）。
//
// 所以这里不测「我以为的行为」，而是**真的渲染一遍再对比**：
//   ① 精心挑的边界用例（每种「看起来对、其实原样显示」的写法各一条）；
//   ② **真库数据**——从运行中的 server 拉全部知识点正文，逐篇对拍。
//      合成用例永远覆盖不到真实写法（R23 的教训：真库才挖出 16 行漏网）。
//
// 运行：node scripts/verify-md-parity.mjs        （需后端在 3939 运行；不可用时只跑合成用例）

import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')

// marked / marked-katex-extension 装在 apps/web 下（前端渲染用的就是这两个），
// 从 apps/web 的 package.json 位置解析，避免在根目录再造一份依赖。
const webRequire = createRequire(pathToFileURL(resolve(ROOT, 'apps/web/package.json')).href)
const { Marked } = webRequire('marked')
const markedKatexMod = webRequire('marked-katex-extension')
const markedKatex = markedKatexMod.default ?? markedKatexMod

// 与 apps/web/src/components/MarkdownView.tsx **逐项一致**的配置。
// 这里刻意重写而不是 import 那个组件（它是 .tsx + React），但参数必须一模一样：
//   throwOnError:false / output:'html' / nonStandard:true / breaks:true
const marked = new Marked(markedKatex({ throwOnError: false, output: 'html', nonStandard: true }))
marked.use({ breaks: true })

const { lintMarkdown } = await import(
  pathToFileURL(resolve(ROOT, 'packages/shared/src/markdown-check.ts')).href
)

let pass = 0
let failed = 0
function check(cond, msg, detail = '') {
  if (cond) {
    pass++
    console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`)
  } else {
    failed++
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}
const j = (v) => JSON.stringify(v)

/** 渲染结果里有没有 katex 的**报错**（行内是 .katex-error，块级只是染红）。 */
function hasKatexError(html) {
  return /katex-error/.test(html) || /color:#cc0000/.test(html)
}

/** 渲染结果里有没有成功渲染出来的公式（`class="katex"` 是每个公式的根 span）。 */
function countRenderedFormulas(html) {
  return (html.match(/class="katex"/g) ?? []).length
}

/**
 * 「尝试渲染的公式」数量：成功的 `class="katex"` + 行内报错的 `class="katex-error"`。
 *
 * 注意区别：块级公式出错时 katex 仍会输出 `class="katex"`（只是里面染红），
 * 行内出错则**只有** `katex-error`——所以「有没有公式」要两者都数，
 * 而「成功渲染了几个」只能数前者。
 */
function countAttemptedFormulas(html) {
  return (html.match(/class="(?:katex|katex-error)"/g) ?? []).length
}

function render(src) {
  // katex 默认 strict:'warn'，遇到「数学模式里写中文」会打一堆风格警告。
  // 那是提示不是错误（前端 MarkdownView 也是这么用的），这里静音以免淹没断言输出。
  const warn = console.warn
  console.warn = () => {}
  try {
    return marked.parse(src ?? '') ?? ''
  } catch (e) {
    return 'THROW: ' + (e instanceof Error ? e.message : String(e))
  } finally {
    console.warn = warn
  }
}

console.log('=== ① 边界用例对拍（渲染器 vs 体检器） ===')

/**
 * 每个用例的期望：
 * - `math`：渲染出来有没有公式（false = 原样显示成文字）
 * - `parseErr`：是不是 katex 级语法错
 * - `mustFlag`：体检**必须**报出的 kind（用于「静默坏掉」那类：marked 不报错，但内容就是没渲染）
 */
const CASES = [
  { name: '行内 $x^2$', src: '前文 $x^2$ 后文', math: true, parseErr: false, mustFlag: [] },
  { name: '单行 $$x$$', src: '$$x^2$$', math: true, parseErr: false, mustFlag: [] },
  { name: '块级 $$ 独占行', src: '$$\nx^2\n$$', math: true, parseErr: false, mustFlag: [] },
  { name: '块级前后有空行', src: '正文\n\n$$\nx\n$$\n\n后文', math: true, parseErr: false, mustFlag: [] },
  { name: '单 $ 独占行', src: '$\nx\n$', math: true, parseErr: false, mustFlag: [] },
  { name: '空块', src: '$$\n\n$$', math: false, parseErr: false, mustFlag: ['math-empty'] },
  {
    name: '开符行尾随空格',
    src: '$$ \nx^2\n$$',
    math: false,
    parseErr: false,
    mustFlag: ['math-unclosed'],
  },
  {
    name: '闭符行尾随空格',
    src: '$$\nx^2\n$$ ',
    math: false,
    parseErr: false,
    mustFlag: ['math-unclosed'],
  },
  { name: '块级未闭合', src: '$$\nx^2\n后文', math: false, parseErr: false, mustFlag: ['math-unclosed'] },
  {
    name: '块级前缺空行',
    src: '正文一行\n$$\nx\n$$',
    math: false,
    parseErr: false,
    mustFlag: ['math-suspicious'],
  },
  { name: '围栏未闭合', src: '```\n$x$\n', math: false, parseErr: false, mustFlag: ['fence-unclosed'] },
  { name: '围栏内的坏公式', src: '```\n\\fraq{1}{2}\n```', math: false, parseErr: false, mustFlag: [] },
  { name: '行内代码里的 $', src: '代码 `$x$` 结束', math: false, parseErr: false, mustFlag: [] },
  { name: '转义 \\$', src: '价格 \\$5 和 \\$6', math: false, parseErr: false, mustFlag: [] },
  { name: '金额被当成公式', src: '价格 $5 和 $6', math: true, parseErr: false, mustFlag: [] },
  {
    name: '行内公式语法错',
    src: '这是 $\\frac{1}{$ 结束',
    math: true,
    parseErr: true,
    mustFlag: ['math-parse'],
  },
  {
    name: '块级公式语法错',
    src: '$$\n\\fraq{1}{2}\n$$',
    math: true,
    parseErr: true,
    mustFlag: ['math-parse'],
  },
  {
    name: '公式里 \\left 未配对',
    src: '$\\left( x$',
    math: true,
    parseErr: true,
    mustFlag: ['math-parse'],
  },
]

let caseMath = 0
let caseNoMath = 0
let caseErr = 0

for (const c of CASES) {
  const html = render(c.src)
  const r = lintMarkdown(c.src)
  const parseErrs = r.errors.filter((e) => e.kind === 'math-parse').length
  const rendered = countAttemptedFormulas(html) > 0

  if (rendered) caseMath++
  else caseNoMath++
  if (hasKatexError(html)) caseErr++

  // ① 渲染器是否报错 == 体检器是否报 math-parse（双向，任一侧偏了都算漂移）
  check(
    hasKatexError(html) === c.parseErr,
    `[${c.name}] 渲染器报错状态符合预期`,
    `渲染报错=${hasKatexError(html)} 期望=${c.parseErr}`,
  )
  check(
    parseErrs > 0 === c.parseErr,
    `[${c.name}] 体检器的 math-parse 与渲染器一致（不误报/不漏报）`,
    `体检=${parseErrs} 渲染报错=${hasKatexError(html)}`,
  )
  check(
    rendered === c.math,
    `[${c.name}] 渲染结果里是否真有公式符合预期`,
    `有公式=${rendered} 期望=${c.math}`,
  )
  for (const kind of c.mustFlag) {
    const all = [...r.errors, ...r.warnings]
    check(
      all.some((e) => e.kind === kind),
      `[${c.name}] 体检必须报出 ${kind}（这正是渲染器沉默但内容坏掉的情况）`,
      j(all.map((e) => e.kind)),
    )
  }
}

// 防空转：对拍样本必须既含「能渲染的」也含「渲染不出来的」
check(caseMath > 0, '[X1] 用例里有能正常渲染公式的样本', j(caseMath))
check(caseNoMath > 0, '[X2] 用例里有渲染不出公式的样本', j(caseNoMath))
check(caseErr > 0, '[X3] 用例里有渲染器真的报错的样本', j(caseErr))

console.log('\n=== ② 真库数据对拍（后端 3939） ===')

let docs = []
try {
  const res = await fetch('http://127.0.0.1:3939/api/knowledge', {
    signal: AbortSignal.timeout(5000),
  })
  if (res.ok) {
    const list = await res.json()
    if (Array.isArray(list)) {
      docs = list
        .filter((k) => typeof k?.content === 'string' && k.content.length > 0)
        .map((k) => ({ title: k.title ?? k.knowledge_id, content: k.content }))
    }
  }
} catch {
  console.log('⚠️  后端不可用，跳过真库对拍（先启动 apps/server）')
}

if (docs.length === 0) {
  console.log('⚠️  没有取到真实正文，真库对拍跳过')
} else {
  let errDocs = 0
  let cleanDocs = 0
  let mismatched = 0
  let countMismatch = 0
  let countChecked = 0
  const badExamples = []

  for (const d of docs) {
    const html = render(d.content)
    const r = lintMarkdown(d.content)
    const renderErr = hasKatexError(html)
    const parseErrs = r.errors.filter((e) => e.kind === 'math-parse').length
    if (renderErr) errDocs++
    else cleanDocs++
    if (renderErr !== parseErrs > 0) {
      mismatched++
      if (badExamples.length < 5) {
        badExamples.push(`${d.title}: 渲染报错=${renderErr} 体检=${parseErrs}`)
      }
    }
    // 公式数量对拍只对**完全干净**的文档做：一旦体检报了问题（公式被切断、
    // 块没渲染、内容被当代码…），渲染出的公式数本来就会与该行「看起来有几个 $」不同，
    // 那不是漂移，正是体检在起作用。
    const noIssues = !renderErr && r.errors.length === 0 && r.warnings.length === 0
    if (noIssues) {
      countChecked++
      const rendered = countRenderedFormulas(html)
      if (rendered !== r.stats.formulas) {
        countMismatch++
        if (badExamples.length < 5) {
          badExamples.push(`${d.title}: 公式数 渲染=${rendered} 体检=${r.stats.formulas}`)
        }
      }
    }
  }

  check(docs.length > 0, '[P1] 真库取样非空（防空转）', j(docs.length))
  check(cleanDocs > 0, '[P2] 真库里有正常文档', j(cleanDocs))
  check(mismatched === 0, '[P3] 每篇文档「渲染报错」与「体检 math-parse」一致', j(badExamples))
  check(countChecked > 0, '[P4] 有足够多的「完全干净」文档可做计数对拍', j(countChecked))
  check(countMismatch === 0, '[P5] 干净文档的公式数量与渲染结果一致', j(badExamples))
  console.log(
    `   真库 ${docs.length} 篇：无渲染报错 ${cleanDocs} / 有报错 ${errDocs}；` +
      `其中「零问题」${countChecked} 篇逐篇对上了公式数（不一致 ${countMismatch}）`,
  )
}

console.log(`\n总计 ${pass + failed} 项：✅ ${pass} / ❌ ${failed}`)
if (failed > 0) process.exit(1)
