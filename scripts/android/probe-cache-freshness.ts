/**
 * 决定性权衡实验：长 max-age 的代价到底有多大？
 *
 * 为什么必须测
 * ────────────
 * 前面的矩阵证明「长 max-age 能让浏览器离线冷启动」。但这个结论有个必须量化的
 * 副作用：如果 index.html 被缓存一年，我改完前端重新部署，用户还能拿到新版吗？
 *
 * 而 index.html 恰恰是**唯一不可能带 hash 的文件**（它是入口，URL 必须稳定）。
 * assets 下的 JS/CSS 都有 hash，新版自然是新 URL——但只要 index.html 不更新，
 * 浏览器就永远引用旧的那份 assets。所以这个实验决定「长 max-age」能不能用。
 *
 * 实验设计
 * ────────
 * 同一 URL，服务端内容从 v1 换成 v2，用**普通导航**（page.goto，不是 reload）
 * 再次访问，看拿到的是 v1 还是 v2。
 *   · 拿到 v2 → 长 max-age 不影响更新，可以放心用
 *   · 拿到 v1 → 用户被钉在旧版本，必须引入其他机制（版本探测 / 手动清缓存）
 *
 * 同时对照：no-cache（必然拿到 v2）与短 max-age（过期前拿到 v1、过期后拿到 v2）。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/probe-cache-freshness.ts
 */
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const HERE = dirname(fileURLToPath(import.meta.url))

function page(version: string) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>fresh probe</title></head>
<body><div id="root"></div>
<script>
  document.getElementById('root').innerHTML =
    '<p id="ver">VERSION:${version}</p>' + '<p>' + new Array(200).join('filler ') + '</p>';
</script></body></html>`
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

/** 起一个「内容可以换」的站点：version 变量由外部改写。 */
async function startMutable(cacheControl: string) {
  const state = { version: 'v1' }
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': cacheControl,
    })
    res.end(page(state.version))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    url: `http://127.0.0.1:${port}/`,
    setVersion: (v: string) => {
      state.version = v
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

const READ_VERSION = `(function () {
  var el = document.getElementById('ver');
  return el ? el.textContent : null;
})()`

async function runCase(browser: any, label: string, cacheControl: string, expireWaitMs: number) {
  const site = await startMutable(cacheControl)
  const ctx = await browser.createBrowserContext()
  const p = await ctx.newPage()

  // 第一次访问：拿到 v1
  await p.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 15000 })
  const first = (await p.evaluate(READ_VERSION)) as string

  // 服务端升级到 v2
  site.setVersion('v2')

  if (expireWaitMs > 0) await new Promise((r) => setTimeout(r, expireWaitMs))

  // 普通导航再次访问（不是 reload —— reload 会强制回源，测不出真实用户行为）
  await p.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 15000 })
  const second = (await p.evaluate(READ_VERSION)) as string

  await ctx.close()
  await site.close()

  const gotNew = String(second).includes('v2')
  const yn = (v: boolean) => (v ? '✓' : '✗')
  console.log(`\n  ${label}`)
  console.log(`    cache-control: ${cacheControl}`)
  console.log(`    首次 ${first}  →  服务端升级后再次导航 ${second}`)
  console.log(`    拿到新版：${yn(gotNew)}`)
  return { label, gotNew, first, second }
}

async function main() {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })

  console.log('实验：index.html 换了缓存策略后，前端更新还能不能送到用户手里')
  console.log('（用普通导航模拟用户重新打开网址；reload 会强制回源，测不出真实行为）')

  const results = []
  results.push(await runCase(browser, 'A no-cache（当前线上）', 'no-cache', 200))
  results.push(await runCase(browser, 'B 短 max-age=600（未过期）', 'public, max-age=600', 300))
  results.push(await runCase(browser, 'C 短 max-age=1（已过期）', 'public, max-age=1', 2000))
  results.push(
    await runCase(browser, 'D 长 max-age=31536000 immutable', 'public, max-age=31536000, immutable', 300),
  )

  await browser.close()

  console.log('\n' + '='.repeat(64))
  console.log('结论')
  console.log('='.repeat(64))
  for (const r of results) {
    console.log(`  ${r.label.padEnd(34)} 更新后拿到新版：${r.gotNew ? '是' : '否'}`)
  }
  console.log('')
  const longCase = results[3]
  const shortCase = results[1]
  const expiredCase = results[2]
  if (longCase && !longCase.gotNew) {
    console.log('  ⚠ 长 max-age 的代价是实打实的：用户会一直停留在旧版本，')
    console.log('    因为 index.html 无法带 hash，它不更新 → 新 assets 永远不被引用。')
  }
  if (shortCase && !shortCase.gotNew && expiredCase?.gotNew) {
    console.log('  ✓ 短 max-age 的行为符合预期：窗口内用缓存（离线可用），')
    console.log('    过期后回源（拿到新版）——但过期且断网时打不开（见离线矩阵）。')
  }
  console.log('')
  console.log('  → 所以浏览器路线不存在「免费」的离线冷启动：')
  console.log('    要么牺牲更新速度（长 max-age），要么牺牲离线冷启动（no-cache）。')
}

main().catch((e) => {
  console.error('\n脚本异常：', e?.stack ?? e)
  process.exitCode = 1
})
