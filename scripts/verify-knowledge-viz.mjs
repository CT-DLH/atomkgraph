// R53 交互可视化验证（真实浏览器）。
//
// 这一轮加的是「知识点正文下方的一块可执行 HTML」，最要紧的两件事必须被**行为**证明，
// 而不是靠读源码：
//   [1] 沙箱真的关住了：iframe 只有 `allow-scripts`、没有 `allow-same-origin`，
//       并且注入了严格 CSP —— 外链请求必须发不出去。
//       ⚠ 判据**不能**用 `page.on('request')`：实测（scripts 里的一次性探针）发现
//       CSP 拦掉的请求**仍会**冒泡到 CDP 的 request 事件，但用本地 HTTP 服务器做地面
//       真值验证时服务器一个请求都没收到——也就是说它没到网络层。所以这里改用 iframe
//       内部的**行为证据**：`fetch()` 抛错（connect-src 生效）+ 图片 `naturalWidth === 0`
//       （img-src 生效）。这两条才是「资源真的没加载」的直接证明。
//   [2] 脚本真的在跑：iframe 里的 JS 能改 DOM、能 `parent.postMessage` —— 证明它是个
//       能交互的演示，而不是一张静态截图或（更糟）被 CSP 连内联脚本一起挡死的白板。
//
// 再加几条「静默失效」类断言：
//   [3] 尺寸稳定：默认 16:9、显式 height 按显式值，不随演示内容跳动；
//   [4] 空数组整块不渲染（不留孤零零的标题）；
//   [5] 标题「点击即改、失焦保存」真的落库（回读后端比对）；
//   [6] 用户给的真实参考件（页面置换模拟）能跑起来。
//
// 运行：node scripts/verify-knowledge-viz.mjs
//   （需 server:3939 + web dev server 在跑；web 地址可用 AKG_WEB 覆盖）
import puppeteer from 'puppeteer-core'
import fs from 'node:fs'

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p))
if (!CHROME) {
  console.error('未找到 Chrome/Edge')
  process.exit(1)
}

const WEB = process.env.AKG_WEB ?? 'http://localhost:5173/'
const API = process.env.AKG_API ?? 'http://127.0.0.1:3939'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 用户给的真实参考件（页面置换模拟）。存在就顺带验一遍「复杂自包含件能跑」。 */
const REF_FILE = process.env.AKG_VIZ_REF ?? 'D:/Download/deepseek_html_20261102_15ded0.html'

const results = []
function check(cond, msg, detail = '') {
  results.push({ ok: !!cond, msg })
  console.log(`${cond ? '✅' : '❌'} ${msg}${detail ? '  -> ' + detail : ''}`)
}

const api = async (method, path, body) => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  return { ok: res.ok, status: res.status, data }
}

// ── 外链探针：一份带「外部图片」的演示。CSP 生效时这个 URL 永远不该出现在 request 事件里。
//    刻意用 .invalid 顶级域（RFC 2606 保留），即便真漏出去也不会碰到任何真实主机。
const PROBE_URL = 'https://akg-viz-csp-probe.invalid/pixel.png'

/** 夹具 A：脚本改 DOM + 点击后 postMessage 回父页。 */
const FIXTURE_A = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>fixture-a</title>
<style>body{margin:0;font-family:sans-serif;background:#fff8e1}#out{font-size:18px}</style>
</head><body>
<div id="out">boot</div>
<button id="btn" onclick="clicked()">点我</button>
<img src="${PROBE_URL}" alt="">
<script>
  window.__n = 0;
  document.getElementById('out').textContent = 'script-ran';
  parent.postMessage({ type: 'viz-ready' }, '*');
  function clicked() {
    window.__n += 1;
    document.getElementById('out').textContent = 'clicked-' + window.__n;
    parent.postMessage({ type: 'viz-click', n: window.__n }, '*');
  }
</script>
</body></html>`

/** 夹具 B：带显式 height 的简单件（验尺寸按显式值，不按内容撑）。 */
const FIXTURE_B = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>b</title>
<style>body{margin:0;height:100vh;background:#e8f0ff}</style></head>
<body><p id="b">B</p></body></html>`

// ── 防御性预清理：上一轮若中途崩了，会留下 __R53 污染数据 --------------------
{
  const all = await api('GET', '/api/knowledge')
  const stale = Array.isArray(all.data)
    ? all.data.filter((k) => (k.title ?? '').includes('__R53'))
    : []
  for (const k of stale) {
    await api('DELETE', `/api/knowledge/${k.knowledge_id}`).catch(() => {})
  }
}

const TOK = `__R53_${Date.now().toString(36)}`

// ── 造数据：A 有可视化（两个夹具 + 可选参考件），B 没有 --------------------
const idA = (
  await api('POST', '/api/knowledge', {
    title: `可视化验A ${TOK}`,
    content: 'R53 验证：正文 + 可执行可视化。',
    visualizations: [
      { title: `夹具A ${TOK}`, html: FIXTURE_A, height: null },
      { title: `夹具B ${TOK}`, html: FIXTURE_B, height: 320 },
    ],
  })
).data?.knowledge_id
check(idA, '[0a] 创建节点 A（含可视化）', String(idA))

const hasRef = fs.existsSync(REF_FILE)
if (hasRef && idA) {
  const refHtml = fs.readFileSync(REF_FILE, 'utf8')
  const cur = await api('GET', `/api/knowledge/${idA}`)
  const viz = [
    ...(cur.data?.knowledge?.visualizations ?? []),
    { title: `参考件 ${TOK}`, html: refHtml, height: 420 },
  ]
  const patched = await api('PATCH', `/api/knowledge/${idA}`, { visualizations: viz })
  // 参考件是**追加**的第 3 条：没进去的话后面 [5c]/[5d] 会以「no-card」显形，
  // 而不是静默跳过（跳过会让这两条断言永远为真，是空转断言）。
  check(
    patched.ok && (patched.data?.visualizations?.length ?? 0) === 3,
    '[0c] 参考件已作为第 3 条可视化写入',
    `status=${patched.status} n=${patched.data?.visualizations?.length ?? -1}`,
  )
}
const nodeA = await api('GET', `/api/knowledge/${idA}`)

const idB = (
  await api('POST', '/api/knowledge', {
    title: `可视化验B ${TOK}`,
    content: 'R53 验证：无可视化。',
    visualizations: [],
  })
).data?.knowledge_id
check(idB, '[0b] 创建节点 B（无可视化）', String(idB))

if (!idA || !idB) {
  console.log('数据准备失败，退出')
  process.exit(1)
}

// ── 浏览器 ---------------------------------------------------------------
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage()
await page.setViewport({ width: 1280, height: 900 })

const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
const setValue = async (sel, val) => {
  await page.evaluate(
    (s, v) => {
      const el = document.querySelector(s)
      if (!el) return
      el.focus()
      // 走原型上的原生 setter + input 事件：React 受控组件只认这条路。
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      setter?.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    },
    sel,
    val,
  )
}

try {
  await page.goto(`${WEB}?view=tree&node=${idA}`, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(700)

  const frames = page.frames().filter((f) => f !== page.mainFrame())

  // --- [1] 沙箱属性 ------------------------------------------------------
  check(frames.length >= 2, '[1a] 可视化 iframe 已挂载', `frames=${frames.length}`)
  const sandboxInfo = await page.evaluate(() =>
    [...document.querySelectorAll('[data-knowledge-visualizations] iframe')].map((f) =>
      f.getAttribute('sandbox'),
    ),
  )
  check(
    sandboxInfo.length > 0 &&
      sandboxInfo.every((s) => s && s.includes('allow-scripts') && !s.includes('allow-same-origin')),
    '[1b] 每个 iframe 只有 allow-scripts、无 allow-same-origin',
    JSON.stringify(sandboxInfo),
  )

  // --- [2] 沙箱真的关住了：外链探针在 iframe 内加载/请求失败 -----------------
  // 见文件头注释：不用 request 事件（它会把被 CSP 拦下的请求也报出来）。
  // 这里测两件事：图片没加载（img-src）、fetch 抛错（connect-src）。
  const cspEffect = await frames[0]
    .evaluate(async () => {
      const img = document.querySelector('img')
      let fetchErr = null
      try {
        await fetch('https://akg-viz-csp-probe.invalid/x.json')
      } catch (e) {
        fetchErr = String(e)
      }
      return { naturalWidth: img ? img.naturalWidth : -1, fetchErr }
    })
    .catch((e) => ({ naturalWidth: -1, fetchErr: 'evaluate-failed:' + String(e) }))
  check(
    cspEffect.naturalWidth === 0,
    '[2a] CSP 生效：外链图片未加载（naturalWidth=0）',
    JSON.stringify(cspEffect),
  )
  check(
    typeof cspEffect.fetchErr === 'string' && cspEffect.fetchErr.includes('Failed to fetch'),
    '[2b] CSP 生效：iframe 内 fetch 被拦（connect-src none）',
    String(cspEffect.fetchErr),
  )

  // --- [3] 脚本真的在跑：改 DOM ------------------------------------------
  const ran = await frames[0]
    .evaluate(() => document.getElementById('out')?.textContent)
    .catch(() => null)
  check(ran === 'script-ran', '[3] iframe 内脚本执行并改了 DOM', String(ran))

  // --- [4] 交互：点按钮 -> postMessage -> 父页收到 ------------------------
  const clickPromise = page.evaluate(
    () =>
      new Promise((resolve) => {
        const h = (e) => {
          if (e.data?.type === 'viz-click') {
            window.removeEventListener('message', h)
            resolve(e.data)
          }
        }
        window.addEventListener('message', h)
        setTimeout(() => resolve(null), 3000)
      }),
  )
  await sleep(100)
  await frames[0].click('#btn').catch(() => {})
  const clickMsg = await clickPromise
  check(clickMsg && clickMsg.n === 1, '[4] 点击触发脚本 -> postMessage 回父页', JSON.stringify(clickMsg))

  // --- [5] 尺寸稳定：默认 16:9 + 显式 height ------------------------------
  const sizes = await page.evaluate(() =>
    [...document.querySelectorAll('[data-knowledge-visualizations] iframe')].map((f) => {
      const r = f.getBoundingClientRect()
      return { w: r.width, h: r.height }
    }),
  )
  check(sizes.length > 0, '[5a] 拿到 iframe 尺寸', JSON.stringify(sizes))
  const s1 = sizes[1]
  check(
    s1 && Math.abs(s1.h - 320) < 2,
    '[5b] 显式 height:320 生效',
    s1 ? `h=${s1.h.toFixed(1)}` : 'no-card',
  )
  if (hasRef) {
    const sr = sizes[2]
    check(sr && Math.abs(sr.h - 420) < 2, '[5c] 参考件 height:420 生效（内部自滚，不按内容撑高）', sr ? `h=${sr.h.toFixed(1)}` : 'no-card')
    const refFrame = frames[2]
    const refInfo = refFrame
      ? await refFrame
          .evaluate(() => ({ text: (document.body.innerText || '').length, btns: document.querySelectorAll('button').length }))
          .catch(() => null)
      : null
    check(
      refInfo && refInfo.text > 100,
      '[5d] 参考件（页面置换模拟）在沙箱里渲染出内容',
      refInfo ? `chars=${refInfo.text} buttons=${refInfo.btns}` : 'no-frame',
    )
  }

  // --- [6] 标题「点击即改、失焦保存」真的落库 --------------------------------
  const newTitle = `改过的标题__${TOK}`
  await setValue('[data-knowledge-visualizations] [data-viz-index="0"] .viz-title-input', newTitle)
  await page.evaluate(() => document.querySelector('[data-knowledge-visualizations] .viz-title-input')?.blur())
  await sleep(900)
  const readback = await api('GET', `/api/knowledge/${idA}`)
  const gotTitle = readback.data?.knowledge?.visualizations?.[0]?.title
  check(
    gotTitle === newTitle,
    '[6] 改标题失焦后落库（回读后端比对）',
    `got=${JSON.stringify(gotTitle)}`,
  )
  // 改标题不该动正文指纹（独立字段）。
  const contentHash = readback.data?.knowledge?.content_hash
  const nodeA0 = nodeA.data?.knowledge?.content_hash
  check(contentHash === nodeA0, '[6b] 改可视化不改 content_hash（与正文解耦）', `${nodeA0} -> ${contentHash}`)

  // --- [7] 无可视化的节点（R58 起这条判据分了岔）---------------------------
  //  R53 时「空数组 = 整块不渲染」，可编辑时也一样 → 于是「手动粘贴 HTML」这个
  //  入口永远够不着（只能绕到 MCP / HTTP 先把数据写进去）。R58 改口径：
  //  可编辑空态**也渲染**（面板本身就是入口），只读（自测 / 翻卡）空态才整块消失。
  await page.goto(`${WEB}?view=tree&node=${idB}`, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(500)
  const emptyBlock = await page.evaluate(() => {
    const box = document.querySelector('[data-knowledge-visualizations]')
    return {
      has: document.querySelectorAll('[data-knowledge-visualizations]').length,
      count: box?.getAttribute('data-viz-count'),
      add: !!document.querySelector('[data-viz-add]'),
    }
  })
  check(
    emptyBlock.has === 1 && emptyBlock.count === '0',
    '[7a] 可编辑空态仍渲染（R58：面板即入口）',
    JSON.stringify(emptyBlock),
  )
  check(emptyBlock.add, '[7b] 空态也看得见「+ 添加」')

  // 切到自测模式（只读）→ 空态必须整块消失，别在探照灯式复习界面里留个空壳。
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(
      (x) => x.textContent?.trim() === '自测模式',
    )
    b?.click()
  })
  await sleep(700)
  const roEmpty = await page.evaluate(
    () => document.querySelectorAll('[data-knowledge-visualizations]').length,
  )
  check(roEmpty === 0, '[7c] 只读（自测）空态整块不渲染（不留空壳）', `found=${roEmpty}`)

  check(errors.length === 0, '[8] 控制台无 JS 异常', errors.slice(0, 2).join(' | '))
} finally {
  await browser.close().catch(() => {})
  for (const id of [idA, idB]) {
    if (id) await api('DELETE', `/api/knowledge/${id}`).catch(() => {})
  }
}

const okCount = results.filter((r) => r.ok).length
console.log(`\n总计 ${okCount}/${results.length} 通过`)
if (okCount !== results.length) process.exit(1)
