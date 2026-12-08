/**
 * 验证版本探测真的能推动更新 —— 这是「长缓存」方案的安全阀。
 *
 * 要证明的完整闭环
 * ──────────────
 *   1. 页面加载 v1，缓存里存下 v1 的 index.html
 *   2. 服务端换成 v2（模拟 pnpm build:web + 用户重开）
 *   3. 用户**再次普通导航**访问同一 URL
 *   4. 期望：页面自动跳到 ?akgv=<v2>，最终渲染 v2 的内容
 *
 * 为什么不能用 reload 测：reload 强制回源，绕过了「长缓存」这个前提，
 * 测不出方案的真实行为。必须用与用户相同的普通导航。
 *
 * 同时验证防死循环：跳过之后 sessionStorage 有记录，不会反复跳。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/verify-version-update.ts
 */
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import puppeteer from 'puppeteer-core'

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

/** 造一个迷你 SPA：index.html 引用带 hash 的 assets，assets 里写着版本号。 */
function makeSite(version: string): { html: string; js: string; css: string } {
  const js = `assets/index-${version}.js`
  const css = `assets/index-${version}.css`
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>ver probe</title>
<link rel="stylesheet" href="/${css}"></head>
<body><div id="root"></div>
<script type="module" src="/${js}"></script></body></html>`
  return { html, js, css }
}

/**
 * 服务端实现与真实后端一致的语义：
 *   · /            → index.html，长 max-age（离线可用）
 *   · /api/version → no-store，返回当前 assets 指纹
 *   · /assets/*    → immutable
 */
async function startSite() {
  const state = { version: 'v1' }
  const server: Server = createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0] ?? '/'
    const site = makeSite(state.version)

    if (url === '/api/version') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store, must-revalidate',
        pragma: 'no-cache',
      })
      // 与真实实现一致：版本 = assets 文件名，排序拼接
      res.end(JSON.stringify({ version: [`/${site.css}`, `/${site.js}`].sort().join('|') }))
      return
    }
    if (url === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=31536000',
      })
      res.end(site.html)
      return
    }
    if (url.startsWith('/assets/')) {
      const isJs = url.endsWith('.js')
      res.writeHead(200, {
        'content-type': isJs ? 'text/javascript' : 'text/css',
        'cache-control': 'public, max-age=31536000, immutable',
      })
      if (isJs) {
        // 关键：assets 被真的执行，把当前版本写进 DOM —— 这样才能断言「渲染的是哪一版」
        res.end(
          `document.getElementById('root').innerHTML = '<p id="ver">VERSION:${state.version}</p>';`,
        )
      } else {
        res.end('body{}')
      }
      return
    }
    res.writeHead(404).end('nope')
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

/**
 * 注入与产品代码等价的版本探测逻辑。
 *
 * 为什么不在测试里 import 真实模块：真实模块被打包进 dist，取不出来。
 * 这里是**等价复刻** —— 同样的规则（assets 指纹）、同样的防循环（sessionStorage）、
 * 同样的跳转方式（?akgv=）。若产品逻辑改了，这个测试要同步改。
 */
const INJECT = `
(function () {
  function versionFromRefs(refs) {
    var hits = [];
    for (var i = 0; i < refs.length; i++) {
      var m = /\\/assets\\/[^"'?#]+\\.(?:js|css)/.exec(refs[i]);
      if (m) hits.push(m[0]);
    }
    return hits.sort().join('|');
  }
  function currentVersion() {
    var refs = [];
    var ss = document.querySelectorAll('script[src]');
    for (var i = 0; i < ss.length; i++) refs.push(ss[i].getAttribute('src') || '');
    var ls = document.querySelectorAll('link[href]');
    for (var j = 0; j < ls.length; j++) refs.push(ls[j].getAttribute('href') || '');
    return versionFromRefs(refs);
  }
  var mine = currentVersion();
  if (!mine) return;
  try { if (sessionStorage.getItem('akg-version-reload') === mine) return; } catch (e) { return; }
  fetch('/api/version', { cache: 'no-store' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (info) {
      if (!info || !info.version || info.version === mine) return;
      try { sessionStorage.setItem('akg-version-reload', mine); } catch (e) { return; }
      var u = new URL(location.href);
      u.searchParams.set('akgv', info.version);
      location.replace(u.toString());
    })
    .catch(function () {});
})();
`

const READ_VERSION = `(function () {
  var el = document.getElementById('ver');
  return el ? el.textContent : null;
})()`

let passed = 0
let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}${extra ? `  ${extra}` : ''}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${extra ? `  ${extra}` : ''}`)
  }
}

async function main(): Promise<void> {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const ctx = await browser.createBrowserContext()
  const page = await ctx.newPage()

  console.log('验证：版本探测能否推动更新（长缓存的安全阀）')
  console.log('='.repeat(64))

  const site = await startSite()

  // ── 1. 首次访问 v1 ──
  console.log('\n[1] 首次访问（v1）')
  await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 15000 })
  await page.evaluate(INJECT)
  await new Promise((r) => setTimeout(r, 800))
  const v1 = (await page.evaluate(READ_VERSION)) as string
  check('渲染 v1', String(v1).includes('v1'), v1)

  // ── 2. 服务端升级到 v2 ──
  console.log('\n[2] 服务端升级到 v2（模拟重新构建部署）')
  site.setVersion('v2')

  // ── 3. 普通导航（用户重开页面） ──
  console.log('\n[3] 用户再次普通导航访问同一 URL')
  await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 15000 })
  await page.evaluate(INJECT)
  // 等跳转完成（location.replace 会触发新导航）
  await new Promise((r) => setTimeout(r, 2500))

  const afterNav = (await page.evaluate(READ_VERSION)) as string
  const finalUrl = page.url()
  check('最终渲染 v2', String(afterNav).includes('v2'), afterNav)
  check('URL 带上了 akgv 参数', finalUrl.includes('akgv'), finalUrl.replace(site.url, '/'))

  // ── 4. 防死循环 ──
  console.log('\n[4] 防死循环（again 不应再跳）')
  const urlBefore = page.url()
  await page.evaluate(INJECT)
  await new Promise((r) => setTimeout(r, 1500))
  check('没有再次跳转', page.url() === urlBefore)

  // ── 5. 断网时静默（不因探测失败而卡住） ──
  console.log('\n[5] 断网时探测应静默失败')
  await page.setOfflineMode(true)
  const beforeOffline = page.url()
  let threw = false
  try {
    await page.evaluate(INJECT)
    await new Promise((r) => setTimeout(r, 1200))
  } catch {
    threw = true
  }
  const afterOffline = page.url()
  check('断网时没有抛异常', !threw)
  check('断网时没有跳转', afterOffline === beforeOffline)
  await page.setOfflineMode(false)

  await site.close()
  await ctx.close()
  await browser.close()

  console.log('\n' + '='.repeat(64))
  console.log(`结果：${passed} 通过 / ${failed} 失败`)
  if (failed > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('\n脚本异常：', e?.stack ?? e)
  process.exitCode = 1
})
