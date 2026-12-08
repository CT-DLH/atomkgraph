/**
 * 给「小程序详情页」实际产出的 rich-text 节点树截图。
 *
 * 为什么要这一步
 * ──────────────
 * verify-latex-miniprogram.ts 只断言结构（有 42 个 KaTeX 节点、无 data-URI 图片占位、
 * 非公式文本逐字保留）。结构对 ≠ 看着对：KaTeX 排出来的公式字形、行距、行内/块级
 * 布局在真机上是否正确，只有看图才能发现。
 *
 * 新方案产出的节点是带 katex class 的 span（不是 img），所以：
 *   - 需要把 katex.min.css 内联到 HTML 里，否则浏览器不知道 .katex、.mord 等类长什么样
 *   - 字体文件需要转成 data URI，否则相对路径的字体在 file:/// 环境里加载不了
 *
 * 做法：打桩 wx/Page 跑一次真实 renderContent，把得到的节点树用
 * **rich-text 的渲染语义**（name → 标签、attrs → 属性、type:'text' → 文本）
 * 转成 HTML，再套上小程序同款内联样式 + KaTeX CSS，浏览器里截图。
 * 这样呈现的就是真机上会看到的样子。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/shot-miniprogram.ts
 * 前置：后端已在 127.0.0.1:3939 运行
 */
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const require_ = createRequire(path.join(process.cwd(), 'apps/miniprogram/index.js'))
const BASE = 'http://127.0.0.1:3939'
const OUT = '.cache/shots'
mkdirSync(OUT, { recursive: true })

function findBrowser(): string {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  for (const p of candidates) if (existsSync(p)) return p
  throw new Error('找不到 Chrome/Edge')
}

// ─── 打桩微信运行时（同 verify-latex-miniprogram.ts）───
const wxStub = {
  request(opts: any) {
    const method = (opts.method || 'GET').toUpperCase()
    const url = opts.url
    if (!/^https?:\/\//.test(url)) {
      opts.fail?.({ errMsg: '相对 URL: ' + url })
      return
    }
    fetch(url, {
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
  setNavigationBarTitle() {},
  navigateTo() {},
  redirectTo() {},
}
;(globalThis as any).wx = wxStub
let pageCfg: any = null
;(globalThis as any).Page = (c: any) => {
  pageCfg = c
}
require_('./pages/detail/detail.js')

/** rich-text 渲染语义 → HTML。rich-text 只认内联 style，这里照搬。 */
function nodesToRichHtml(nodes: any[]): string {
  const esc = (s: string) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const render = (arr: any[]): string =>
    (arr || [])
      .map((n) => {
        if (!n) return ''
        const kids = render(n.children)
        if (n.name) {
          const attrs = n.attrs || {}
          const src = attrs.src ? ` src="${esc(attrs.src)}"` : ''
          const style = attrs.style ? ` style="${esc(attrs.style)}"` : ''
          const cls = attrs.class ? ` class="${esc(attrs.class)}"` : ''
          return `<${n.name}${src}${cls}${style}>${kids}</${n.name}>`
        }
        const style = n.style ? ` style="${esc(n.style)}"` : ''
        return `<span${style}>${esc(n.text || '').replace(/\n/g, '<br>')}</span>`
      })
      .join('')
  return render(nodes)
}

/** 把 katex.min.css 里的字体 url 转成 data URI，供 file:/// 环境使用。 */
function inlineKatexCss(): string {
  // katex 装在小程序包内：apps/miniprogram/node_modules/katex（严格隔离，根节点找不到）
  // require_ 的基准已是小程序目录，所以 resolve('katex') 能找到它。
  const katexDir = path.dirname(require_.resolve('katex'))
  const cssPath = path.join(katexDir, 'katex.min.css')
  const fontsDir = path.join(katexDir, 'fonts')
  let css = readFileSync(cssPath, 'utf8')

  for (const f of readdirSync(fontsDir).filter((x) => x.endsWith('.woff2'))) {
    const buf = readFileSync(path.join(fontsDir, f))
    const b64 = buf.toString('base64')
    const dataUri = `data:application/font-woff2;charset=utf-8;base64,${b64}`
    css = css.replace(
      new RegExp(`url\\(['"]?./fonts/${f}['"]?\\)`, 'g'),
      `url(${dataUri})`
    )
    css = css.replace(
      new RegExp(`url\\(['"]?fonts/${f}['"]?\\)`, 'g'),
      `url(${dataUri})`
    )
  }
  return css
}

async function main() {
  // 找一个含块级公式的知识点：块级最能暴露排版问题
  const outline = (await (await fetch(BASE + '/api/knowledge/outline?depth=0&children=0')).json()) as any
  const stack: any[] = [...(outline.roots || [])]
  let target: any = null
  let seen = 0
  while (stack.length && seen < 400) {
    const cur = stack.shift()
    if (seen++ > 400) break
    const d = (await (await fetch(BASE + '/api/knowledge/' + encodeURIComponent(cur.id))).json()) as any
    const c: string = d?.knowledge?.content || ''
    if (c.includes('$$')) {
      target = { id: cur.id, title: d.knowledge.title }
      break
    }
    ;(cur.children || []).forEach((x) => stack.push(x))
  }
  if (!target) throw new Error('没找到含块级公式的知识点')
  console.log(`选中「${target.title}」`)

  const page: any = {
    data: JSON.parse(JSON.stringify(pageCfg.data || {})),
    setData(p: any) {
      Object.assign(page.data, p)
    },
  }
  for (const k of Object.keys(pageCfg)) {
    if (typeof pageCfg[k] === 'function') page[k] = pageCfg[k].bind(page)
  }
  page.onLoad({ id: target.id })

  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150))
    if (!page.data.loading && (page.data.nodes || []).length > 0) break
  }

  const nodes = page.data.nodes || []
  const katexCount = JSON.stringify(nodes).split('katex').length - 1
  console.log(`节点数 ${nodes.length}，含 katex class 的节点近似计数 ${katexCount}`)

  const bodyHtml = nodesToRichHtml(nodes)
  const katexCss = inlineKatexCss()

  // 套上小程序同款外壳：页面底色、卡片、内边距、系统字体 + KaTeX CSS
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
  html,body { margin:0; padding:0; background:#f5f6f8;
    -webkit-font-smoothing:antialiased; }
  body { font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif; }
  .screen { width:375px; min-height:812px; padding:12px; box-sizing:border-box; }
  .card { background:#fff; border-radius:16px; padding:24px 20px; }
  .title { font-size:21px; font-weight:600; color:#111; margin-bottom:14px; line-height:1.4; }
  .content { }
  .content span { vertical-align:middle; }
</style>
<style>${katexCss}</style>
</head>
<body><div class="screen"><div class="card">
<div class="title">${target.title}</div>
<div class="content">${bodyHtml}</div>
</div></div></body></html>`

  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const bp = await browser.newPage()
  await bp.setViewport({ width: 375, height: 812, deviceScaleFactor: 2, isMobile: true })
  await bp.setContent(html, { waitUntil: 'networkidle0', timeout: 60000 })
  await bp.screenshot({ path: `${OUT}/miniprogram-detail-latex.png`, fullPage: true })

  // 量一下公式节点是否有正常尺寸（没有撑破容器，没有 0 大小）
  const report = await bp.evaluate(() => {
    const katexNodes = Array.from(document.querySelectorAll('.content .katex')) as HTMLElement[]
    const content = document.querySelector('.content')!
    const overflow = katexNodes.filter(
      (n) => n.getBoundingClientRect().width > content.clientWidth + 1
    ).length
    const zeroSize = katexNodes.filter(
      (n) => n.getBoundingClientRect().width === 0 || n.getBoundingClientRect().height === 0
    ).length
    const sizes = katexNodes.slice(0, 6).map(
      (n) => `${Math.round(n.getBoundingClientRect().width)}x${Math.round(n.getBoundingClientRect().height)}`
    )
    const contentH = content.getBoundingClientRect().height
    return { total: katexNodes.length, overflow, zeroSize, sizes, contentH: Math.round(contentH) }
  })

  await browser.close()

  console.log(
    `\nKaTeX 节点 ${report.total} 个，溢出容器 ${report.overflow} 个，零尺寸 ${report.zeroSize} 个`
  )
  console.log(`前几个尺寸: ${report.sizes.join(', ')}`)
  console.log(`正文高度: ${report.contentH}px`)
  console.log(`✓ 截图 ${OUT}/miniprogram-detail-latex.png`)

  if (report.overflow > 0 || report.zeroSize > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('脚本异常：', e?.stack ?? e)
  process.exitCode = 1
})
