/**
 * 为什么「断网按刷新」会白屏，但「关掉页面再打开」可以？
 *
 * 这个差别不是 bug，是浏览器的两套加载语义：
 *   · 普通导航（点链接 / 地址栏回车 / 重开标签页）→ 可用缓存
 *   · reload（F5 / location.reload）→ 浏览器**强制**带 `cache-control: max-age=0`
 *     去回源验证，断网时这个验证请求失败 → 直接白屏
 *
 * 这一条能不能靠响应头绕开？理论上 `immutable` 会让浏览器跳过重验证。
 * 本脚本就是实测这一点，因为结论决定最终给 index.html 用哪种缓存头：
 *   · immutable 能让断网刷新也可用 → 但要评估「失去手动刷新自救」的风险
 *   · immutable 也没用               → 保持现状，如实告知用户「断网别按刷新」
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/probe-reload-cache.ts
 */
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import puppeteer from 'puppeteer-core'

const HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>reload probe</title></head>
<body><div id="root"></div>
<script>
  document.getElementById('root').innerHTML =
    '<p id="ok">RENDERED-BY-JS</p>' + '<p>' + new Array(150).join('filler ') + '</p>';
</script></body></html>`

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

async function startServer(cacheControl: string) {
  const server: Server = createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': cacheControl,
    })
    res.end(HTML)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

const RENDERED = `(function () {
  var ok = document.getElementById('ok');
  return ok != null && ok.textContent === 'RENDERED-BY-JS';
})()`

async function runCase(browser: any, label: string, cacheControl: string) {
  const site = await startServer(cacheControl)
  const ctx = await browser.createBrowserContext()
  const page = await ctx.newPage()

  await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 15000 })
  const online = (await page.evaluate(RENDERED)) as boolean

  await site.close() // = 电脑关掉后端
  await page.setOfflineMode(true)

  // 场景 A：reload（F5）
  let reloadOk = false
  let reloadErr = ''
  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 12000 })
    reloadOk = (await page.evaluate(RENDERED)) as boolean
  } catch (e) {
    reloadErr = ((e as Error).message.split('\n')[0] ?? '').slice(0, 40)
  }

  await page.setOfflineMode(false)
  await ctx.close()

  const yn = (v: boolean) => (v ? '✓' : '✗')
  console.log(`\n  ${label}`)
  console.log(`    cache-control: ${cacheControl}`)
  console.log(`    在线 ${yn(online)}   断网后按刷新(F5) ${yn(reloadOk)}  ${reloadErr}`)
  return { label, reloadOk }
}

async function main() {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })

  console.log('实验：断网时「按刷新」能否仍打开页面')

  const results = []
  results.push(await runCase(browser, 'A 当前方案（长 max-age，无 immutable）', 'public, max-age=31536000'))
  results.push(
    await runCase(browser, 'B 加 immutable', 'public, max-age=31536000, immutable'),
  )
  results.push(await runCase(browser, 'C 加 stale-while-revalidate', 'public, max-age=31536000, stale-while-revalidate=604800'))

  await browser.close()

  console.log('\n' + '='.repeat(62))
  console.log('结论')
  console.log('='.repeat(62))
  for (const r of results) {
    console.log(`  ${r.label.padEnd(38)} 断网刷新可用：${r.reloadOk ? '是' : '否'}`)
  }
  console.log('')
  if (!results.some((r) => r.reloadOk)) {
    console.log('  → 断网按刷新必然白屏，任何响应头都绕不开。')
    console.log('    这是浏览器的硬行为：F5 强制回源验证，验证请求发不出去就失败。')
    console.log('    但「关掉页面再打开」（普通导航）是另一套路径，走缓存 → 可用。')
    console.log('    所以：断网时不要按刷新，直接从地址栏重新进入即可。')
  } else {
    console.log('  → 有响应头能让断网刷新也可用。')
  }
}

main().catch((e) => {
  console.error('\n脚本异常：', e?.stack ?? e)
  process.exitCode = 1
})
