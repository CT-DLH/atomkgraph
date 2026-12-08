/**
 * 验证 demo 里的 LaTeX 公式渲染（端到端）。
 *
 * 只看「接口通」不够——要确认浏览器里 KaTeX 真的加载了、公式真的排出来了，
 * 而不是那串 `$...$` 原文还在。用真实浏览器打开 demo，找一个正文带公式的
 * 知识点点进去，检查 `.akg-math.rendered` 是否存在。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/verify-latex-demo.ts
 * 前置：后端已在 3939 运行
 */
import puppeteer from 'puppeteer-core'
import { existsSync } from 'node:fs'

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

async function main() {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 375, height: 812, deviceScaleFactor: 2, isMobile: true })

  const errors: string[] = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console.error: ' + m.text())
  })
  page.on('requestfailed', (r) => errors.push('requestfailed: ' + r.url()))

  console.log('\n[1] 打开 demo 首页')
  await page.goto(BASE + '/demo/', { waitUntil: 'networkidle0', timeout: 30000 })
  await page.waitForSelector('.tree-row', { timeout: 20000 })

  // KaTeX 库是否真的加载了
  const katexLoaded = await page.evaluate(
    () => typeof window.katex !== 'undefined' && typeof window.katex.renderToString === 'function',
  )
  assert(katexLoaded, '[1] KaTeX 库已加载（window.katex 可用）')

  const cssLoaded = await page.evaluate(() => {
    // 取一个 KaTeX 的字形类，若 CSS 生效则其计算样式非空
    const probe = document.createElement('span')
    probe.className = 'katex'
    probe.innerHTML = '<span class="mord"></span>'
    document.body.appendChild(probe)
    const r = getComputedStyle(probe.querySelector('.mord')).fontFamily
    probe.remove()
    return r && r.length > 0
  })
  assert(cssLoaded, '[1] KaTeX CSS 已生效')

  console.log('\n[2] 找一个正文带公式的知识点')
  // 在页面内用 fetch 遍历树（限制数量，避免扫全库），找正文含 $...$ 的节点
  const found = await page.evaluate(async () => {
    const outline = await (await fetch('/api/knowledge/outline?depth=0&children=0')).json()
    const stack = [...outline.roots].slice(0, 40)
    let seen = 0
    while (stack.length && seen < 40) {
      const cur = stack.shift()
      if (seen++ > 40) break
      const d = await (await fetch('/api/knowledge/' + encodeURIComponent(cur.id))).json()
      const c = d && d.knowledge && d.knowledge.content
      if (c && c.includes('$')) return { id: cur.id, title: d.knowledge.title, snippet: c.slice(0, 40) }
      ;(cur.children || []).forEach((x) => stack.push(x))
    }
    return null
  })

  assert(!!found, '[2] 找到正文含公式的知识点')
  if (!found) {
    console.log('  · 库中前 40 个节点没有含公式的正文，跳过渲染验证')
  } else {
    console.log(`  · 节点「${found.title}」正文片段：${JSON.stringify(found.snippet)}`)

    // 用 data-open 直接导航
    await page.evaluate((id) => {
      const btn = document.createElement('div')
      btn.setAttribute('data-open', id)
      document.getElementById('app').appendChild(btn)
      btn.click()
    }, found.id)
    await page.waitForSelector('.content', { timeout: 20000 })

    console.log('\n[3] 公式是否真的渲染出来')
    const stats = await page.evaluate(() => {
      const total = document.querySelectorAll('.akg-math').length
      const rendered = document.querySelectorAll('.akg-math.rendered').length
      // 渲染后的公式里会带 KaTeX 自己的类名（如 .katex、.mord）
      const katexNodes = document.querySelectorAll('.content .katex').length
      // 残留检测：只看**未渲染的公式占位元素**里还有没有 $ 原文。
      // 不能扫整段 innerHTML——代码块里的 $（如 shell 命令、LaTeX 源码示例）
      // 本来就该保留原文，那是内容而非「未渲染的公式」。
      const pending = Array.from(document.querySelectorAll('.akg-math:not(.rendered)'))
      const leftovers = pending
        .map((e) => e.textContent || '')
        .filter((t) => t.indexOf('$') >= 0)
      return { total, rendered, katexNodes, leftoverCount: leftovers.length }
    })

    assert(stats.total > 0, `[3] 正文里识别出 ${stats.total} 个公式占位`)
    assert(
      stats.rendered === stats.total,
      `[3] 全部渲染（${stats.rendered}/${stats.total}）`,
      stats.rendered < stats.total ? '有公式没渲染' : '',
    )
    assert(stats.katexNodes > 0, `[3] 产出 KaTeX 排版节点（${stats.katexNodes} 个 .katex）`)
    assert(stats.leftoverCount === 0, `[3] 无残留的 $...$ 原文（剩余 ${stats.leftoverCount}）`)

    await page.screenshot({ path: '.cache/shots/demo-5-latex.png' })
    console.log('  ✓ 截图 .cache/shots/demo-5-latex.png')
  }

  console.log('\n[4] 页面错误')
  if (errors.length === 0) {
    console.log('  ✓ 无 JS 错误 / 无资源加载失败')
  } else {
    console.log(`  ✗ ${errors.length} 个错误:`)
    errors.slice(0, 10).forEach((e) => console.log('    ' + e))
  }

  await browser.close()

  const ok = errors.length === 0
  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  if (fail > 0 || !ok) process.exitCode = 1
}

main().catch((e) => {
  console.error('\n脚本异常：', e && e.message ? e.message : e)
  process.exitCode = 1
})
