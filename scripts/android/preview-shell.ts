/**
 * 验证「APK 的 WebView 打开后端页面」这条路能走通。
 *
 * 为什么需要这一步
 * ────────────────
 * APK 本身只是个壳，真正的风险在页面：如果 web 前端在移动端视口下
 * 布局崩坏、或公式字体加载失败，装到手机上照样不能用。
 * 而 Android 模拟器启动慢（几分钟）且本机未见 AVD，
 * 所以用 Chrome 的移动端视口 + 触屏模拟来预演，成本低得多。
 *
 * 检查项
 * ──────
 *   [1] 页面能打开（HTTP 200，有 #root）
 *   [2] 前端脚本执行成功（#root 里出现实际 DOM，而不是空白）
 *   [3] 移动端视口下无横向溢出（最常见的套壳事故）
 *   [4] 没有资源加载失败（字体/JS/CSS 404 会让公式变成方块）
 *   [5] 窄屏导航可闭环：☰ 按钮存在 → 点击后侧栏进入视口 → 点遮罩后退出
 *   [6] 截图存档，人眼复核
 *
 * [5] 是重点：早期版本的窄屏规则把侧栏移出屏幕，却没有任何入口拉回来，
 * 用户会卡在一个没有导航的页面里。这条断言专门守住那个回归。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/preview-shell.ts
 * 前置：后端已在 0.0.0.0:3939 运行
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const OUT = join(ROOT, '.cache', 'android')
mkdirSync(OUT, { recursive: true })

const PORT = Number(process.env.PORT ?? 3939)
const HOST = process.env.AKG_HOST ?? '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`

let pass = 0
let fail = 0
const ok = (cond: boolean, label: string, detail = '') => {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}${detail ? '  ' + detail : ''}`)
  } else {
    fail++
    console.log(`  ✗ ${label}${detail ? '  ' + detail : ''}`)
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
  console.log(`目标：${BASE}\n`)

  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })

  const page = await browser.newPage()

  // 用真实的手机参数：Pixel 7 尺寸 + 触屏 + 移动 UA。
  // WebView 的视口行为与此非常接近，所以这一步的结论对 APK 有效。
  await page.setViewport({
    width: 412,
    height: 915,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  })
  await page.setUserAgent(
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
  )

  const failedRequests: string[] = []
  page.on('requestfailed', (r) => failedRequests.push(r.url()))
  page.on('response', (r) => {
    if (r.status() >= 400) failedRequests.push(`${r.status()} ${r.url()}`)
  })
  const consoleErrors: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  })
  page.on('pageerror', (e) => consoleErrors.push(String(e)))

  console.log('[1] 页面能否打开')
  const resp = await page.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 45000 })
  ok(resp != null && resp.status() === 200, 'HTTP 200', resp ? `status=${resp.status()}` : '无响应')
  ok(
    (await page.$('#root')) != null,
    'HTML 里有 #root 挂载点',
    '前端是 React，没这个说明拿到的是错误页',
  )

  console.log('\n[2] 前端脚本是否真的跑起来了')
  // 等 #root 里长出内容；纯静态 HTML 立刻有，React 渲染需要时间
  let contentLen = 0
  let textLen = 0
  try {
    await page.waitForFunction(
      () => {
        const r = document.querySelector('#root')
        return r && r.children.length > 0
      },
      { timeout: 30000 },
    )
    contentLen = await page.evaluate(
      () => document.querySelector('#root')!.children.length,
    )
    textLen = await page.evaluate(
      () => (document.body.innerText || '').trim().length,
    )
  } catch {
    // 超时：保持 0，下面断言会失败并给出线索
  }
  ok(contentLen > 0, '#root 里渲染出子节点', `children=${contentLen}`)
  ok(textLen > 20, '页面有可见文字', `${textLen} 字`)

  console.log('\n[3] 移动端视口下的布局')
  const layout = await page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
    bodyScrollW: document.body.scrollWidth,
  }))
  // 横向溢出是套壳最常见的翻车点：内容比屏幕宽，用户只能左右拖
  const overflowPx = layout.scrollW - layout.clientW
  ok(
    overflowPx <= 2,
    '无横向溢出',
    `scrollWidth=${layout.scrollW} clientWidth=${layout.clientW} 差=${overflowPx}px`,
  )

  console.log('\n[4] 资源加载')
  ok(failedRequests.length === 0, '无失败请求', failedRequests.slice(0, 5).join('; '))
  ok(consoleErrors.length === 0, '无 JS 报错', consoleErrors.slice(0, 3).join(' | '))

  console.log('\n[5] 窄屏导航闭环（☰ 能否拉出侧栏并收回）')
  const navBtn = await page.$('.akg-mobile-nav-btn')
  ok(navBtn != null, '窄屏渲染出 ☰ 按钮')

  if (navBtn) {
    // 侧栏初始应当在视口外（transform: translateX(-100%)）
    const asideBefore = await page.evaluate(() => {
      const a = document.querySelector('.app > aside')
      if (!a) return null
      const r = a.getBoundingClientRect()
      return { right: Math.round(r.right), visible: r.right > 0 }
    })
    ok(
      asideBefore != null && asideBefore.visible === false,
      '侧栏初始收起（在视口左侧外）',
      asideBefore ? `right=${asideBefore.right}px` : '找不到 aside',
    )

    await page.click('.akg-mobile-nav-btn')
    // 等滑入动画（CSS 0.22s）结束
    await new Promise((r) => setTimeout(r, 400))

    const asideOpen = await page.evaluate(() => {
      const a = document.querySelector('.app > aside')
      if (!a) return null
      const r = a.getBoundingClientRect()
      return {
        left: Math.round(r.left),
        width: Math.round(r.width),
        openClass: document.querySelector('.app')!.classList.contains('app-sidebar-open'),
      }
    })
    ok(
      asideOpen != null && asideOpen.openClass === true,
      '.app 上出现 app-sidebar-open',
      asideOpen ? `openClass=${asideOpen.openClass}` : '找不到 aside',
    )
    ok(
      asideOpen != null && asideOpen.left >= -2 && asideOpen.width > 100,
      '侧栏滑入视口内',
      asideOpen ? `left=${asideOpen.left}px width=${asideOpen.width}px` : '',
    )

    await page.screenshot({ path: join(OUT, 'shell-preview-nav-open.png') })

    // 点遮罩关闭
    const backdrop = await page.$('.app-sidebar-backdrop')
    ok(backdrop != null, '存在遮罩层')
    if (backdrop) {
      await page.click('.app-sidebar-backdrop')
      await new Promise((r) => setTimeout(r, 400))
      const closed = await page.evaluate(() => ({
        openClass: document.querySelector('.app')!.classList.contains('app-sidebar-open'),
        asideRight: Math.round(
          document.querySelector('.app > aside')!.getBoundingClientRect().right,
        ),
      }))
      ok(
        closed.openClass === false && closed.asideRight <= 1,
        '点遮罩后侧栏收回',
        `openClass=${closed.openClass} right=${closed.asideRight}px`,
      )
    }
  }

  console.log('\n[6] 截图')
  const shot = join(OUT, 'shell-preview.png')
  await page.screenshot({ path: shot, fullPage: false })
  console.log(`  ✓ ${shot}`)

  // 顺便看看有没有公式：有的话再抓 KaTeX 的渲染尺寸
  const katex = await page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('.katex')) as HTMLElement[]
    return {
      count: nodes.length,
      zero: nodes.filter(
        (n) => n.getBoundingClientRect().width === 0 || n.getBoundingClientRect().height === 0,
      ).length,
      sample: nodes
        .slice(0, 4)
        .map(
          (n) =>
            `${Math.round(n.getBoundingClientRect().width)}x${Math.round(n.getBoundingClientRect().height)}`,
        ),
    }
  })
  if (katex.count > 0) {
    console.log(`\n[7] 公式（本页有 ${katex.count} 个 .katex 节点）`)
    ok(katex.zero === 0, '没有零尺寸公式', `零尺寸 ${katex.zero}`)
    console.log(`  尺寸样本：${katex.sample.join(', ')}`)
  } else {
    console.log('\n[7] 本页无公式节点（首页可能不含公式，看详情页更准）')
    pass++ // 不当作失败
  }

  await browser.close()

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  if (fail > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('\n脚本异常：', e?.stack ?? e)
  process.exitCode = 1
})
