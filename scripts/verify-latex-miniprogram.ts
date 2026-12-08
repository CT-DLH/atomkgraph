/**
 * 验证小程序详情页的 LaTeX 链路（node 里跑，不需要微信开发者工具）。
 *
 * 公式渲染是小程序**本地**做的（@rojer/katex-mini 把 TeX 排成 rich-text 的
 * nodes），不走服务端、不发网络请求。所以这里的验证重点是：
 *   ① 公式节点被替换成 KaTeX 排好的节点（不是图片、不是 $...$ 原文）
 *   ② 全程零网络请求（旧方案会并发打 /api/latex）
 *   ③ 行内 / 块级都能排，非法公式降级为可读原文
 *   ④ 正文完整性：文字不丢、公式占位数量对得上
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/verify-latex-miniprogram.ts
 * 前置：后端已在 127.0.0.1:3939 运行（需要真实正文来跑页面）
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

// 小程序的 utils/pages 是 CommonJS（微信运行时的模块格式）。
// 必须以小程序目录为基准解析：pnpm 严格隔离，从 scripts/ 直接 require 找不到
// @rojer/katex-mini（它只声明在 apps/miniprogram 里）。
const mpEntry = fileURLToPath(new URL('../apps/miniprogram/index.js', import.meta.url))
const require_ = createRequire(mpEntry)

const BASE = 'http://127.0.0.1:3939'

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

// ─────────────────────────────────────────────────────────────
// 1. 打桩微信运行时
// ─────────────────────────────────────────────────────────────

interface WxRequestOpts {
  url: string
  method?: string
  data?: unknown
  header?: Record<string, string>
  timeout?: number
  success?: (res: { statusCode: number; data: unknown }) => void
  fail?: (e: { errMsg: string }) => void
}

/** 记录所有请求，用来断言「公式渲染不发网络请求」。 */
const requestLog: string[] = []

const wxStub = {
  request(opts: WxRequestOpts) {
    const method = (opts.method || 'GET').toUpperCase()
    requestLog.push(method + ' ' + opts.url)

    fetch(opts.url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(opts.data ?? null),
    })
      .then(async (res) => {
        const text = await res.text()
        let data: unknown = text
        try {
          data = JSON.parse(text)
        } catch {
          /* 非 JSON 原样返回 */
        }
        opts.success?.({ statusCode: res.status, data })
      })
      .catch((e: Error) => opts.fail?.({ errMsg: String(e?.message ?? e) }))
  },
  setNavigationBarTitle() {
    /* 页面标题，不影响验证 */
  },
  navigateTo() {
    /* 不做跳转 */
  },
  redirectTo() {
    /* 不做跳转 */
  },
}

;(globalThis as Record<string, unknown>).wx = wxStub

/** 捕获 Page(config) 传进来的配置对象。 */
let pageConfig: Record<string, any> | null = null
;(globalThis as Record<string, unknown>).Page = (cfg: Record<string, any>) => {
  pageConfig = cfg
}

// ─────────────────────────────────────────────────────────────
// 2. 加载 detail.js（此时 Page/wx 已就位）
// ─────────────────────────────────────────────────────────────

console.log('\n[1] 加载小程序详情页模块')
let loadError = ''
try {
  require_('./pages/detail/detail.js')
} catch (e) {
  loadError = e instanceof Error ? e.message : String(e)
}
assert(!loadError, '[1] detail.js 可被 require（无语法/依赖错误）', loadError)
assert(pageConfig !== null, '[1] 调用 Page() 注册页面')
if (!pageConfig) {
  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  process.exit(1)
}

const cfg = pageConfig as Record<string, any>

/** 造一个最小页面实例：只实现 setData 合并语义。 */
function makePage() {
  const inst: Record<string, any> = {
    data: JSON.parse(JSON.stringify(cfg.data || {})),
    setData(patch: Record<string, unknown>) {
      Object.assign(inst.data, patch)
    },
  }
  for (const k of Object.keys(cfg)) {
    const v = cfg[k]
    if (typeof v === 'function') inst[k] = v.bind(inst)
  }
  return inst
}

// ─────────────────────────────────────────────────────────────
// 3. 找一个正文带公式的知识点（优先带块级公式）
// ─────────────────────────────────────────────────────────────

interface OutlineNode {
  id: string
  title: string
  children?: OutlineNode[]
}

async function walkFind(): Promise<{ id: string; title: string; content: string } | null> {
  const outline = (await (await fetch(BASE + '/api/knowledge/outline?depth=0&children=0')).json()) as {
    roots: OutlineNode[]
  }
  const stack: OutlineNode[] = [...(outline.roots || [])]
  let seen = 0
  let fallback: { id: string; title: string; content: string } | null = null
  while (stack.length && seen < 400) {
    const cur = stack.shift() as OutlineNode
    if (seen++ > 400) break
    const d = (await (await fetch(BASE + '/api/knowledge/' + encodeURIComponent(cur.id))).json()) as any
    const c: string = (d && d.knowledge && d.knowledge.content) || ''
    if (c.includes('$$')) {
      // 有块级公式，最理想：能同时验行内 + 块级两种分支
      return { id: cur.id, title: d.knowledge.title, content: c }
    }
    if (!fallback && c.includes('$')) {
      fallback = { id: cur.id, title: d.knowledge.title, content: c }
    }
    ;(cur.children || []).forEach((x) => stack.push(x))
  }
  return fallback
}

// ─────────────────────────────────────────────────────────────
// 4. 节点树工具
// ─────────────────────────────────────────────────────────────

/** 收集节点树里的原始公式节点（还没被替换）。 */
function collectMath(nodes: any[]): any[] {
  const out: any[] = []
  const walk = (arr: any[]) => {
    for (const n of arr || []) {
      if (!n) continue
      if (n.math === 'inline' || n.math === 'block') out.push(n)
      if (n.children && n.children.length) walk(n.children)
    }
  }
  walk(nodes)
  return out
}

/** 数节点树里的原始公式节点（还没被替换）。 */
function countMath(nodes: any[]): number {
  return collectMath(nodes).length
}

/** 数节点树里 KaTeX 排好的节点（含 katex 类名）。 */
function countKatex(nodes: any[]): number {
  let count = 0
  const walk = (arr: any[]) => {
    for (const n of arr || []) {
      if (!n) continue
      if (n.attrs && /katex/.test(String(n.attrs.class || ''))) count++
      if (n.children && n.children.length) walk(n.children)
    }
  }
  walk(nodes)
  return count
}

/** 数节点树里的图片节点。 */
function countImages(nodes: any[]): number {
  let count = 0
  const walk = (arr: any[]) => {
    for (const n of arr || []) {
      if (!n) continue
      if (n.name === 'img') count++
      if (n.children && n.children.length) walk(n.children)
    }
  }
  walk(nodes)
  return count
}

/** 数节点树里的「带 data-tex 的占位节点」（未被渲染的公式）。 */
function countUnrendered(nodes: any[]): number {
  let count = 0
  const walk = (arr: any[]) => {
    for (const n of arr || []) {
      if (!n) continue
      if (n.math === 'inline' || n.math === 'block') count++
      if (n.attrs && n.attrs['data-tex']) count++
      if (n.children && n.children.length) walk(n.children)
    }
  }
  walk(nodes)
  return count
}

/** 收集节点树里的文本（用于正文完整性比对）。 */
function plainText(arr: any[]): string {
  let s = ''
  for (const n of arr || []) {
    if (!n) continue
    if (n.type === 'text') s += n.text || ''
    if (n.name === 'img') s += '\u0001'
    if (n.math === 'inline' || n.math === 'block') s += '\u0001'
    if (n.children) s += plainText(n.children)
  }
  return s
}

// ─────────────────────────────────────────────────────────────
// 5. 验证
// ─────────────────────────────────────────────────────────────

async function main() {
  // ── injectLatex 单元行为 ──
  const MD = require_('./utils/markdown.js') as {
    markdownToNodes: (md: string) => any[]
    injectLatex: (nodes: any[]) => any[]
  }
  const latex = require_('./utils/latex.js') as {
    render: (tex: string, display?: boolean) => any[]
  }

  console.log('\n[2] injectLatex：公式被本地排成 KaTeX 节点')
  {
    const before = MD.markdownToNodes('当 $n \\to \\infty$ 时。')
    const mathBefore = collectMath(before)
    assert(mathBefore.length === 1, `[2] 解析出 1 个公式节点`)

    const after = MD.injectLatex(before)
    const mathAfter = collectMath(after)
    assert(mathAfter.length === 0, '[2] 替换后不再有原始公式节点（残留 0）')
    assert(countKatex(after) > 0, '[2] 产出 KaTeX 排版节点（含 katex 类）')
    assert(countImages(after) === 0, '[2] 不产出图片节点（公式是文本，不是图）')
    assert(countUnrendered(after) === 0, '[2] 无未渲染的公式占位')
  }

  console.log('\n[3] 渲染器：行内 / 块级 / 非法公式')
  {
    const inline = latex.render('n', false)
    assert(inline.length > 0 && /katex/.test(JSON.stringify(inline)), '[3] 行内公式产出 KaTeX 节点')

    const block = latex.render('\\frac{a}{b}', true)
    const blockJson = JSON.stringify(block)
    assert(/katex-display/.test(blockJson), '[3] 块级公式带 katex-display 类（居中独占行）')
    assert(/display\s*:/.test(blockJson), '[3] 块级公式另压了内联 display（class 失效时布局不塌）')

    const invalid = latex.render('\\thiscommanddoesnotexist{', false)
    assert(
      invalid.length > 0 && !/katex/.test(JSON.stringify(invalid)),
      '[3] 非法公式降级为可读原文（不抛异常、不产 KaTeX 节点）',
    )
    assert(
      JSON.stringify(invalid).includes('KaTeX parse error') ||
        JSON.stringify(invalid).includes('$'),
      '[3] 非法公式内容可读',
    )

    const empty = latex.render('   ', false)
    assert(empty.length === 0, '[3] 空公式不产出节点')
  }

  const target = await walkFind()
  assert(!!target, '[4] 在库中找到正文含公式的知识点')
  if (!target) {
    console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
    process.exitCode = 1
    return
  }

  const hasBlock = target.content.includes('$$')
  console.log(`  · 选中「${target.title}」（${target.id}）${hasBlock ? '，含块级公式' : '，仅行内公式'}`)

  console.log('\n[5] 解析：公式节点被识别')
  const rawNodes = MD.markdownToNodes(target.content)
  const rawMath = collectMath(rawNodes)
  assert(rawMath.length > 0, `[5] 解析出 ${rawMath.length} 个公式节点`)
  const inlineCount = rawMath.filter((n) => n.math === 'inline').length
  const blockCount = rawMath.filter((n) => n.math === 'block').length
  assert(inlineCount > 0, `[5] 其中行内 ${inlineCount} 个`)
  if (hasBlock) {
    assert(blockCount > 0, `[5] 其中块级 ${blockCount} 个（源含 $$）`)
  }

  // ── 真跑页面：onLoad → load → renderContent ──
  console.log('\n[6] 跑详情页 renderContent（本地渲染，不发公式请求）')
  const beforeReq = requestLog.length
  const page = makePage()
  page.onLoad({ id: target.id })

  // 本地渲染是同步的，load() 里一次 setData 就完成，只需等接口返回
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100))
    if (!page.data.loading) break
  }

  assert(!page.data.error, '[6] 页面加载无错误', String(page.data.error || ''))
  assert(countKatex(page.data.nodes || []) > 0, '[6] 页面正文里公式已渲染成 KaTeX 节点')

  const nodes = page.data.nodes || []

  // 渲染不发网络请求：旧方案会并发打 N 次 /api/latex
  const newRequests = requestLog.slice(beforeReq)
  const latexReqs = newRequests.filter((r) => r.includes('/api/latex'))
  assert(
    latexReqs.length === 0,
    `[6] 公式渲染零网络请求（/api/latex 请求 ${latexReqs.length} 次）`,
    latexReqs.slice(0, 3).join('; '),
  )

  console.log('\n[7] 公式渲染结果')
  assert(countMath(nodes) === 0, '[7] 无残留公式节点（全部替换）')
  assert(countKatex(nodes) > 0, `[7] 产出 ${countKatex(nodes)} 个 KaTeX 节点`)
  // KaTeX 会把根号横线等渲染成 <img src="data:image/svg+xml,...">，
  // 微信 rich-text 的 img 只支持网络图片，data URI 在真机上不显示。
  // latex.js 必须把这些 img 替换成不带 src 的 span，不能留坏图片占位。
  const badImgs: string[] = []
  const collectBadImgs = (arr: any[]) => {
    for (const n of arr || []) {
      if (!n) continue
      if (n.name === 'img' && n.attrs && String(n.attrs.src || '').startsWith('data:'))
        badImgs.push(String(n.attrs.src).slice(0, 60))
      if (n.children && n.children.length) collectBadImgs(n.children)
    }
  }
  collectBadImgs(nodes)
  assert(badImgs.length === 0, '[7] 无 data-URI 图片占位（rich-text 不支持）', badImgs.slice(0, 3).join('; '))
  assert(countUnrendered(nodes) === 0, '[7] 无未渲染占位（没有 $...$ 原样留在正文）')

  // 行内 / 块级都要有结果
  const nodeJson = JSON.stringify(nodes)
  assert(/mord|mathnormal/.test(nodeJson), '[7] 行内公式产出 KaTeX 字形节点')
  if (hasBlock) {
    assert(/katex-display/.test(nodeJson), '[7] 块级公式产出 katex-display 节点')
  }

  // ── 正文完整性：文字不能丢 ──
  console.log('\n[8] 正文完整性')
  const first = rawNodes[0] as any
  const stripped = !!(first && first.h === 1 && String(first.text || '').trim() === target.title.trim())
  // 原文中非公式文本片段（公式节点是 {type:'text', math: 'inline'|'block'}，排除掉）
  const origTexts: string[] = []
  const collectOrig = (arr: any[]) => {
    for (const n of arr || []) {
      if (!n) continue
      if (n.type === 'text' && !(n.math === 'inline' || n.math === 'block')) origTexts.push(n.text || '')
      if (n.children) collectOrig(n.children)
    }
  }
  collectOrig(page.stripDuplicateTitle(rawNodes))
  const origPlain = origTexts.join('')

  // 渲染后的全部文本（KaTeX 渲染出的字符也算，但不影响子序列判断）
  const rendTexts: string[] = []
  const collectRend = (arr: any[]) => {
    for (const n of arr || []) {
      if (!n) continue
      if (n.type === 'text') rendTexts.push(n.text || '')
      if (n.children) collectRend(n.children)
    }
  }
  collectRend(nodes)
  const rendPlain = rendTexts.join('')

  // 零宽字符会干扰子序列判断，去掉再比
  const zw = /\u200B|\u200C|\u200D|\uFEFF/g
  const isSubseq = (a: string, b: string) => {
    let i = 0
    for (const ch of b) if (a[i] === ch) i++
    return i === a.length
  }
  assert(
    stripped,
    `[8] 正文首个 h1 与页面标题重复，已去掉（省 ${stripped ? String(first.text).length : 0} 字）`,
  )
  assert(
    isSubseq(origPlain.replace(zw, ''), rendPlain.replace(zw, '')),
    `[8] 非公式文本逐字保留（原文 ${origPlain.length} 字，全部出现在渲染结果中）`,
    `原文片段: ${JSON.stringify(origPlain.slice(0, 80))}\n渲染片段: ${JSON.stringify(rendPlain.slice(0, 120))}`,
  )

  // ── 降级路径：渲染器不可用 / 渲染抛错时，正文不能被拖垮 ──
  console.log('\n[9] 降级：渲染器不可用时正文照常可读')
  {
    const latexPath = require_.resolve('./utils/latex.js')
    const cache = require_.cache[latexPath]
    const originalExports = cache ? cache.exports : null
    const raw = MD.markdownToNodes('公式 $x^2$ 与 $y^2$ 结束')

    // 场景一：渲染器模块存在但缺少 render 函数（安装异常、版本不匹配）
    if (cache) {
      const saved = cache.exports
      cache.exports = {}
      const noRender = MD.injectLatex(raw)
      assert(
        collectMath(noRender).length === 2,
        '[9] 渲染器不可用时原样保留公式节点，不丢内容',
      )
      assert(countKatex(noRender) === 0, '[9] 渲染器不可用时不产出 KaTeX 节点')
      cache.exports = saved
    }

    // 场景二：渲染器抛异常（底层 KaTeX 初始化失败等）。
    // 关键是 injectLatex 不能把异常透出去——一个公式炸掉会毁掉整篇正文。
    if (cache) {
      const saved = cache.exports
      cache.exports = {
        render: () => {
          throw new Error('模拟渲染器崩溃')
        },
      }
      let threw = false
      let degraded: any = null
      try {
        degraded = MD.injectLatex(raw)
      } catch {
        threw = true
      }
      cache.exports = saved
      assert(!threw, '[9] 渲染器抛错时 injectLatex 不抛异常（不炸掉整篇正文）')
      assert(
        !!degraded && collectMath(degraded).length === 2,
        '[9] 渲染器抛错时退回公式节点，正文完整',
      )
    }

    if (originalExports) {
      cache!.exports = originalExports
    }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  if (fail > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('\n脚本异常：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})
