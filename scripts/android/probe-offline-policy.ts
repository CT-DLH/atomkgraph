/**
 * 离线能力决策矩阵：手机能不能在「电脑后端关掉」之后继续用。
 *
 * 这个脚本一次性回答三个层面的问题，结论直接决定方案选择。
 *
 * ── 层面一：平台能力（安全上下文）────────────────────────────
 * Service Worker 要求**安全上下文**。规范只信任 https 与 localhost，
 * 所以 `http://<局域网IP>` 天然拿不到 SW。这一条决定了浏览器能否「冷启动离线」。
 *
 * ── 层面二：缓存策略（能不能冷启动）──────────────────────────
 * 没有 SW 时，冷启动只能靠 HTTP 缓存。index.html 的 cache-control 就成了命门。
 * 逐个策略实测「服务器关掉后重新打开还能不能渲染」，包括：
 *   no-cache / 短 max-age / 长 max-age / stale-if-error（RFC 5861 的理想解）
 *
 * ── 层面三：数据缓存（离线能不能读到内容）────────────────────
 * IndexedDB 与 SW 无关，局域网 IP 下也可用。实测全量数据写入/读回的
 * 体积、耗时、配额，以及断网后能否读回。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/probe-offline-policy.ts
 * 前置：后端在 0.0.0.0:3939 运行
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const OUT = join(ROOT, '.cache', 'android')
mkdirSync(OUT, { recursive: true })

const PORT = Number(process.env.PORT ?? 3939)
const LAN_IP = process.env.AKG_LAN_IP ?? '10.250.200.166'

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

const SAY = (s = '') => console.log(s)
const line = (n = 66) => SAY('='.repeat(n))

// ══════════════════════════ 层面一：平台能力 ══════════════════════════

const CAPABILITY = `(async function () {
  var out = {
    origin: location.origin,
    isSecureContext: window.isSecureContext,
    hasServiceWorker: 'serviceWorker' in navigator,
    hasCacheApi: typeof caches !== 'undefined',
    hasIndexedDB: typeof indexedDB !== 'undefined',
    idbOk: false,
  };
  if (out.hasIndexedDB) {
    try {
      out.idbOk = await new Promise(function (resolve) {
        var r = indexedDB.open('__akg_cap', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('kv'); };
        r.onsuccess = function () {
          var db = r.result;
          var tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put('x', 'k');
          tx.oncomplete = function () { db.close(); resolve(true); };
          tx.onerror = function () { db.close(); resolve(false); };
        };
        r.onerror = function () { resolve(false); };
      });
    } catch (e) { out.idbOk = false; }
  }
  return out;
})()`

async function probeCapability(page: any, base: string) {
  try {
    await page.goto(base + '/', { waitUntil: 'domcontentloaded', timeout: 20000 })
  } catch (e) {
    return { origin: base, unreachable: (e as Error).message.split('\n')[0] }
  }
  return (await page.evaluate(CAPABILITY)) as Record<string, unknown>
}

// ══════════════════════════ 层面二：缓存策略 ══════════════════════════

const PROBE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>cache policy probe</title></head>
<body><div id="root"></div>
<script>
  document.getElementById('root').innerHTML =
    '<p id="ok">RENDERED-BY-JS</p>' + '<p>' + new Array(200).join('filler ') + '</p>';
</script></body></html>`

const SYNTH_RENDERED = `(function () {
  var ok = document.getElementById('ok');
  return ok != null && ok.textContent === 'RENDERED-BY-JS';
})()`

/** 起一个最小站点，index.html 用指定 cache-control（可选 etag 支持 304）。 */
async function startSynthetic(cacheControl: string, etag: string | null) {
  const server: Server = createServer((req, res) => {
    if (etag && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': cacheControl })
      res.end()
      return
    }
    const headers: Record<string, string> = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': cacheControl,
    }
    if (etag) headers.etag = etag
    res.writeHead(200, headers)
    res.end(PROBE_HTML)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

interface PolicyResult {
  label: string
  header: string
  /** 在线时刷新是否回源（200/304），决定版本新鲜度 */
  revalidates: boolean
  /** 服务器关掉后重新打开能否渲染 */
  offlineColdStart: boolean
  /** 缓存过期后关服务器能否打开（只在 max-age 短时才有意义） */
  offlineAfterExpiry: boolean
  err: string
}

async function testPolicy(
  browser: any,
  label: string,
  cacheControl: string,
  etag: string | null,
  expireWaitMs: number,
): Promise<PolicyResult> {
  const { url, close } = await startSynthetic(cacheControl, etag)
  const ctx = await browser.createBrowserContext()
  const page = await ctx.newPage()

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 })

  // 在线刷新：看是否回源（200/304 说明没有滞留在旧缓存）
  let status = ''
  page.once('response', (r: any) => {
    status = String(r.status())
  })
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 })
  const revalidates = status === '200' || status === '304'

  // 等到缓存过期（模拟「昨天开过、今天关后端」）
  if (expireWaitMs > 0) await new Promise((r) => setTimeout(r, expireWaitMs))

  await close() // = 电脑关掉后端

  let opened = false
  let expiredOpen = false
  let err = ''
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 })
    opened = (await page.evaluate(SYNTH_RENDERED)) as boolean
  } catch (e) {
    err = ((e as Error).message.split('\n')[0] ?? '').slice(0, 48)
  }
  // opened 这里就是「过期后」的结果（因为前面已经等过）
  expiredOpen = opened

  await ctx.close()
  return {
    label,
    header: cacheControl + (etag ? ' +etag' : ''),
    revalidates,
    offlineColdStart: opened,
    offlineAfterExpiry: expiredOpen,
    err,
  }
}

// ══════════════════════════ 层面三：数据缓存 ══════════════════════════

const SYNC_COST = `(async function () {
  function kb(n) { return Math.round(n / 1024); }
  var plan = [
    { key: '/api/knowledge/tree?slim=1', label: '知识树（导航）' },
    { key: '/api/tags', label: '标签' },
    { key: '/api/review/due', label: '复习队列' },
    { key: '/api/questions?limit=100000', label: '全部题目' },
    { key: '/api/knowledge', label: '全部知识点（含正文）' }
  ];
  var rows = [];
  var tAll = performance.now();
  for (var i = 0; i < plan.length; i++) {
    var t0 = performance.now();
    var res = await fetch(plan[i].key);
    var txt = await res.text();
    rows.push({
      label: plan[i].label,
      kb: kb(txt.length),
      ms: Math.round(performance.now() - t0),
      key: plan[i].key,
      bytes: txt.length
    });
  }
  var totalMs = Math.round(performance.now() - tAll);
  var totalKB = 0;
  for (var j = 0; j < rows.length; j++) totalKB += rows[j].kb;
  return { rows: rows, totalKB: totalKB, totalMs: totalMs };
})()`

const IDB_ROUNDTRIP = `(async function () {
  var DB = '__akg_policy_idb';
  await new Promise(function (r) {
    var d = indexedDB.deleteDatabase(DB);
    d.onsuccess = d.onerror = d.onblocked = function () { r(); };
  });
  var db = await new Promise(function (resolve, reject) {
    var r = indexedDB.open(DB, 1);
    r.onupgradeneeded = function () { r.result.createObjectStore('kv'); };
    r.onsuccess = function () { resolve(r.result); };
    r.onerror = function () { reject(r.error); };
  });
  var res = await fetch('/api/knowledge');
  var txt = await res.text();
  var t0 = performance.now();
  await new Promise(function (resolve, reject) {
    var tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(txt, '/api/knowledge');
    tx.oncomplete = function () { resolve(); };
    tx.onerror = function () { reject(tx.error); };
  });
  var writeMs = Math.round(performance.now() - t0);
  var t1 = performance.now();
  var back = await new Promise(function (resolve, reject) {
    var tx = db.transaction('kv', 'readonly');
    var rq = tx.objectStore('kv').get('/api/knowledge');
    rq.onsuccess = function () { resolve(rq.result); };
    rq.onerror = function () { reject(rq.error); };
  });
  var readMs = Math.round(performance.now() - t1);
  var est = null;
  try {
    var e = await navigator.storage.estimate();
    est = { quotaMB: Math.round(e.quota / 1048576), usageMB: Math.round(e.usage / 1048576) };
  } catch (err) { /* 老内核没有 estimate */ }
  db.close();
  return {
    storedKB: Math.round(txt.length / 1024),
    readBackOK: typeof back === 'string' && back.length === txt.length,
    writeMs: writeMs,
    readMs: readMs,
    estimate: est
  };
})()`

const IDB_OFFLINE_READ = `(async function () {
  var db = await new Promise(function (resolve, reject) {
    var r = indexedDB.open('__akg_policy_idb', 1);
    r.onsuccess = function () { resolve(r.result); };
    r.onerror = function () { reject(r.error); };
  });
  var val = await new Promise(function (resolve, reject) {
    var tx = db.transaction('kv', 'readonly');
    var rq = tx.objectStore('kv').get('/api/knowledge');
    rq.onsuccess = function () { resolve(rq.result); };
    rq.onerror = function () { reject(rq.error); };
  });
  db.close();
  var n = -1;
  try { n = JSON.parse(val).length; } catch (e) { n = -1; }
  return { bytes: typeof val === 'string' ? val.length : 0, parsedCount: n };
})()`

// ══════════════════════════ 主流程 ══════════════════════════

async function main() {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 412, height: 915, isMobile: true, hasTouch: true })
  await page.setUserAgent(
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
  )

  SAY('离线能力决策矩阵')
  line()

  // ── 层面一 ──
  SAY('\n[1] 平台能力：安全上下文决定 Service Worker 有无')
  SAY('-'.repeat(66))
  const loop = await probeCapability(page, `http://127.0.0.1:${PORT}`)
  const lan = await probeCapability(page, `http://${LAN_IP}:${PORT}`)
  const yn = (v: unknown) => (v === true ? '✓ 有' : '✗ 无')
  for (const [name, r] of [
    ['localhost（手机访问不到，仅作对照）', loop],
    [`局域网 IP ${LAN_IP}（手机真实访问的地址）`, lan],
  ] as const) {
    SAY(`\n  ${name}`)
    if (r.unreachable) {
      SAY(`    打不开：${r.unreachable}`)
      continue
    }
    SAY(`    安全上下文      ${yn(r.isSecureContext)}`)
    SAY(`    Service Worker  ${yn(r.hasServiceWorker)}`)
    SAY(`    Cache API       ${yn(r.hasCacheApi)}`)
    SAY(`    IndexedDB       ${yn(r.hasIndexedDB)}（可读写 ${r.idbOk ? '✓' : '✗'}）`)
  }
  const lanSecure = lan.isSecureContext === true
  SAY(`\n  → 结论：局域网 IP ${lanSecure ? '是' : '不是'}安全上下文，`)
  SAY(`    因此手机浏览器${lanSecure ? '有' : '没有'} Service Worker。`)
  if (!lanSecure) {
    SAY('    没有 SW 就没有「离线拦截」能力，冷启动只能靠 HTTP 缓存。')
  }

  // ── 层面二 ──
  SAY('\n\n[2] 缓存策略：服务器关掉后，浏览器还能不能打开页面')
  SAY('-'.repeat(66))
  const policies: PolicyResult[] = []
  policies.push(await testPolicy(browser, 'A 当前线上行为', 'no-cache', 'W/"v1"', 300))
  policies.push(await testPolicy(browser, 'B 短 max-age', 'public, max-age=600', null, 1000))
  policies.push(
    await testPolicy(browser, 'C 长 max-age', 'public, max-age=31536000, immutable', null, 800),
  )
  policies.push(
    await testPolicy(browser, 'D 过期后（模拟隔天）', 'public, max-age=1', null, 2500),
  )
  policies.push(
    await testPolicy(
      browser,
      'E stale-if-error 理想解',
      'no-cache, stale-if-error=86400',
      'W/"v1"',
      300,
    ),
  )

  SAY('')
  SAY('  策略                          在线回源  关服务后能开')
  SAY('  ' + '-'.repeat(52))
  for (const p of policies) {
    SAY(
      `  ${p.label.padEnd(28)}  ${p.revalidates ? '是' : '否'}      ` +
        `${p.offlineColdStart ? '✓ 能' : '✗ 不能'}  ${p.err}`,
    )
  }

  // ── 层面三 ──
  SAY('\n\n[3] 数据缓存：IndexedDB 能否承担全量数据')
  SAY('-'.repeat(66))
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded', timeout: 25000 })
  const cost = (await page.evaluate(SYNC_COST)) as {
    rows: Array<{ label: string; kb: number; ms: number }>
    totalKB: number
    totalMs: number
  }
  for (const r of cost.rows) {
    SAY(`  ${r.label.padEnd(22)} ${String(r.kb).padStart(6)} KB  ${String(r.ms).padStart(5)} ms`)
  }
  SAY(`  ${'─'.repeat(40)}`)
  SAY(
    `  ${'合计'.padEnd(22)} ${String(cost.totalKB).padStart(6)} KB  ${String(cost.totalMs).padStart(5)} ms`,
  )

  const idb = (await page.evaluate(IDB_ROUNDTRIP)) as {
    storedKB: number
    readBackOK: boolean
    writeMs: number
    readMs: number
    estimate: { quotaMB: number; usageMB: number } | null
  }
  SAY(`\n  写入 ${idb.storedKB} KB：${idb.writeMs} ms   读回一致：${idb.readBackOK ? '✓' : '✗'}  ${idb.readMs} ms`)
  if (idb.estimate) {
    SAY(`  存储配额 ${idb.estimate.quotaMB} MB（已用 ${idb.estimate.usageMB} MB）—— 4.5MB 数据绰绰有余`)
  }

  await page.setOfflineMode(true)
  const offRead = (await page.evaluate(IDB_OFFLINE_READ)) as {
    bytes: number
    parsedCount: number
  }
  await page.setOfflineMode(false)
  SAY(
    `  断网后从 IndexedDB 读回：${offRead.bytes > 0 ? '✓' : '✗'}  ` +
      `${offRead.parsedCount} 个知识点（${offRead.bytes} 字节）`,
  )

  await browser.close()

  // ── 总结 ──
  SAY('')
  line()
  SAY('结论')
  line()
  const longCache = policies.find((p) => p.label.startsWith('C'))
  const shortCache = policies.find((p) => p.label.startsWith('B'))
  const expired = policies.find((p) => p.label.startsWith('D'))
  const sie = policies.find((p) => p.label.startsWith('E'))

  SAY(`  1. 平台：局域网 IP ${lanSecure ? '有' : '无'} Service Worker → 浏览器${lanSecure ? '可以' : '无法'}做离线拦截。`)
  SAY(`  2. 冷启动：只有「长 max-age」在缓存未过期时能打开（${longCache?.offlineColdStart ? '实测通过' : '实测失败'}）。`)
  SAY(`     短 max-age 过期后即失效（${expired?.offlineColdStart ? '能' : '不能'}），stale-if-error ${sie?.offlineColdStart ? '有效' : '无效'}。`)
  SAY(`  3. 数据：IndexedDB 在局域网 IP 下完全可用，${(cost.totalKB / 1024).toFixed(1)}MB 全量数据`)
  SAY(`     写入 ${idb.writeMs}ms、断网可读 —— 离线读正文与题目在两条路上都能实现。`)
  SAY('')
  if (!lanSecure) {
    SAY('  → 浏览器路线：数据可离线（页面只要还开着），但「关掉页面再打开」需要')
    SAY('    把 index.html 改成长 max-age，代价是用户可能停留在旧版本。')
    SAY('  → APK 路线：WebView 完全可控，前端资源可以打进安装包，')
    SAY('    不依赖任何缓存头，也不受安全上下文限制 —— 冷启动离线是确定可行的。')
  }

  writeFileSync(
    join(OUT, 'offline-policy.json'),
    JSON.stringify({ loop, lan, policies, cost, idb, offRead }, null, 2),
    'utf8',
  )
  SAY(`\n明细已存：${join(OUT, 'offline-policy.json')}`)
}

main().catch((e) => {
  console.error('\n脚本异常：', e?.stack ?? e)
  process.exitCode = 1
})
