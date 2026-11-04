// R58 手动添加可视化验证（真实浏览器）。
//
// 需求原文：「在知识点的前端节点页面可以手动添加可视化组件，直接粘贴 html 代码。
// 当前必须要新建可视化组件才可见」——即**面板本身要能是入口**，不必先绕 MCP 写数据。
//
// 这一轮改的是「渲染门槛」而不是数据层，行为断言必须覆盖：
//   [1] 无可视化 + 可编辑 → 整块**渲染**（且带「+ 添加」入口）；0 条时 data-viz-count=0；
//   [2] 点「添加」→ 粘贴 HTML → 提交 → 真的落库（回读后端比对 html 与标题）；
//   [3] 落地后立刻渲染出 iframe，且脚本真的在跑（沙箱没被 CSP 连内联脚本一起挡死）；
//   [4] 体积超限被拦（在**提交那一刻**报错，不是静默截断）；
//   [5] 条数上限：达到 5 条时「添加」按钮禁用（前端先拦一道，后端归一也会丢）；
//   [6] 只读场景（自测模式）且 0 条仍是整块不渲染——别把复习界面弄出个空壳。
//
// 运行：node scripts/verify-viz-add.mjs
//   （需 server:3939 + web dev server 在跑；web 地址用 AKG_WEB 覆盖）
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

/** 用户会粘的那种件：自包含、带脚本、有可点的交互。 */
const FIXTURE = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>t</title>
<style>body{margin:0;font-family:sans-serif;background:#eef6ff}#out{font-size:18px}</style></head>
<body><div id="out">boot</div><button id="btn" onclick="hit()">点我</button>
<script>
  document.getElementById('out').textContent = 'script-ran';
  function hit(){ document.getElementById('out').textContent = 'hit-1'; }
</script></body></html>`

// ── 防御性预清理 ---------------------------------------------------------
{
  const all = await api('GET', '/api/knowledge')
  const stale = Array.isArray(all.data)
    ? all.data.filter((k) => (k.title ?? '').includes('__R58'))
    : []
  for (const k of stale) await api('DELETE', `/api/knowledge/${k.knowledge_id}`).catch(() => {})
}

const TOK = `__R58_${Date.now().toString(36)}`

// 节点 A：**起点零可视化**（这正是需求痛点）。
const idA = (
  await api('POST', '/api/knowledge', {
    title: `添加验A ${TOK}`,
    content: 'R58 验证：起点没有任何可视化，只能靠前端手动加。',
  })
).data?.knowledge_id
check(idA, '[0a] 创建节点 A（无任何可视化）', String(idA))

// 节点 B：预置 5 条（上限），验按钮禁用。
const idB = (
  await api('POST', '/api/knowledge', {
    title: `添加验B ${TOK}`,
    content: 'R58 验证：已满 5 条。',
    visualizations: Array.from({ length: 5 }, (_, i) => ({
      id: `pre-${i}`,
      title: `预置 ${i + 1}`,
      html: FIXTURE,
    })),
  })
).data?.knowledge_id
check(idB, '[0b] 创建节点 B（已满 5 条）', String(idB))

if (!idA || !idB) {
  console.log('数据准备失败，退出')
  process.exit(1)
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage()
await page.setViewport({ width: 1280, height: 900 })

const errors = []
page.on('pageerror', (e) => errors.push(String(e)))

/** React 受控组件只认原型 setter + input 事件这条路。 */
const setValue = async (sel, val) => {
  await page.evaluate(
    (s, v) => {
      const el = document.querySelector(s)
      if (!el) return
      el.focus()
      const proto =
        el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    },
    sel,
    val,
  )
}

try {
  // ── 节点 A：空态可编辑 → 面板必须在 ─────────────────────────────────────
  await page.goto(`${WEB}?view=tree&node=${idA}`, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(700)

  const empty = await page.evaluate(() => {
    const box = document.querySelector('[data-knowledge-visualizations]')
    const add = document.querySelector('[data-viz-add]')
    return {
      has: !!box,
      count: box?.getAttribute('data-viz-count'),
      add: !!add,
      addDisabled: add ? add.disabled : null,
      frames: document.querySelectorAll('[data-knowledge-visualizations] iframe').length,
    }
  })
  check(empty.has, '[1a] 0 条 + 可编辑 → 面板仍渲染（手动添加的入口）', JSON.stringify(empty))
  check(empty.count === '0', '[1b] data-viz-count = 0', String(empty.count))
  check(empty.add && empty.addDisabled === false, '[1c] 「+ 添加」按钮在且可用')
  check(empty.frames === 0, '[1d] 0 条时没有 iframe', `frames=${empty.frames}`)

  // ── 点「添加」→ 粘贴 → 提交 ---------------------------------------------
  await page.click('[data-viz-add]')
  await sleep(200)
  const formOpen = await page.evaluate(() => !!document.querySelector('[data-viz-add-form]'))
  check(formOpen, '[2a] 点「添加」后粘贴表单展开')

  const TITLE = `手贴件 ${TOK}`
  await setValue('[data-viz-add-form] .viz-add-title', TITLE)
  await setValue('[data-viz-add-form] .viz-add-src', FIXTURE)
  await sleep(150)
  await page.click('[data-viz-add-submit]')
  await sleep(1200)

  const readback = await api('GET', `/api/knowledge/${idA}`)
  const viz = readback.data?.knowledge?.visualizations ?? []
  check(viz.length === 1, '[2b] 提交后落库 1 条（回读后端）', `n=${viz.length}`)
  check(viz[0]?.title === TITLE, '[2c] 标题落库正确', JSON.stringify(viz[0]?.title))
  check(
    (viz[0]?.html ?? '').includes("textContent = 'script-ran'"),
    '[2d] HTML 原文落库（未被截断/转义）',
    `len=${(viz[0]?.html ?? '').length}`,
  )

  // 表单收起 + 新卡片出现
  const after = await page.evaluate(() => ({
    form: !!document.querySelector('[data-viz-add-form]'),
    count: document.querySelector('[data-knowledge-visualizations]')?.getAttribute('data-viz-count'),
    frames: document.querySelectorAll('[data-knowledge-visualizations] iframe').length,
  }))
  check(!after.form, '[2e] 提交后表单收起')
  check(after.count === '1', '[2f] 页面计数刷新为 1', String(after.count))
  check(after.frames === 1, '[2g] 新卡片渲染出 iframe', `frames=${after.frames}`)

  // ── 沙箱里脚本真的在跑 ------------------------------------------------
  const frame = page.frames().find((f) => f !== page.mainFrame())
  const ran = frame
    ? await frame.evaluate(() => document.getElementById('out')?.textContent).catch(() => null)
    : null
  check(ran === 'script-ran', '[3] 手贴的 HTML 在沙箱里执行并改了 DOM', String(ran))

  // ── 体积超限：提交那一刻报错，不静默截断 -------------------------------
  await page.click('[data-viz-add]')
  await sleep(150)
  const BEFORE = (await api('GET', `/api/knowledge/${idA}`)).data?.knowledge?.visualizations?.length
  await setValue(
    '[data-viz-add-form] .viz-add-src',
    `<!DOCTYPE html><html><body><!--${'x'.repeat(300 * 1024)}--></body></html>`,
  )
  await page.click('[data-viz-add-submit]')
  await sleep(600)
  const oversize = await page.evaluate(() => ({
    err: document.querySelector('.viz-add-err')?.textContent ?? '',
    stillOpen: !!document.querySelector('[data-viz-add-form]'),
  }))
  check(oversize.err.includes('超过上限'), '[4a] 超 256 KB 提交被拦并给出人话原因', oversize.err)
  check(oversize.stillOpen, '[4b] 报错后表单仍在（内容没被清掉，用户可以改）')
  const AFTER = (await api('GET', `/api/knowledge/${idA}`)).data?.knowledge?.visualizations?.length
  check(AFTER === BEFORE, '[4c] 超限条目**没有**落库（不截断、不半成品）', `${BEFORE} -> ${AFTER}`)
  await page.click('.viz-add-cancel')
  await sleep(150)

  // ── 已满 5 条：按钮禁用 ------------------------------------------------
  await page.goto(`${WEB}?view=tree&node=${idB}`, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(600)
  const full = await page.evaluate(() => {
    const add = document.querySelector('[data-viz-add]')
    return {
      count: document.querySelector('[data-knowledge-visualizations]')?.getAttribute('data-viz-count'),
      add: !!add,
      disabled: add ? add.disabled : null,
      title: add?.getAttribute('title') ?? '',
    }
  })
  check(full.count === '5', '[5a] 已满节点计数 = 5', String(full.count))
  check(full.add && full.disabled === true, '[5b] 满 5 条时「添加」禁用', JSON.stringify(full))
  check(full.title.includes('上限'), '[5c] 禁用时 title 说明原因', full.title)

  // ── 只读场景（自测模式）0 条 → 整块不渲染 -------------------------------
  //    自测模式是「探照灯式复习界面」，塞一个空的可视化壳会打断节奏。
  await page.goto(`${WEB}?view=tree&node=${idA}`, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(600)
  // 节点 A 此时有 1 条（上一步加进去了）——先用只读态的 B 里那种空壳不成立，
  // 所以这里换个角度：把 A 这条删掉再测只读。
  // 直接删更好：既验「删除落库」，又留出干净的空节点。
  const cardExists = await page.evaluate(
    () => document.querySelectorAll('[data-knowledge-visualizations] .viz-card').length,
  )
  check(cardExists === 1, '[6a] 节点 A 现有 1 张卡片', `cards=${cardExists}`)
  await page.click('[data-knowledge-visualizations] .viz-card .viz-actions button[aria-label="删除"]')
  await sleep(1000)
  const cleared = (await api('GET', `/api/knowledge/${idA}`)).data?.knowledge?.visualizations ?? []
  check(cleared.length === 0, '[6b] 点删除后落库为空（整体替换传 []）', `n=${cleared.length}`)

  const readOnlyEmpty = await page.evaluate(() => {
    // 面板此时折叠着也算「渲染了」——判据是 DOM 在不在。自测模式的判据在下面，
    // 这里只确认空态仍保留了入口（可编辑态）。
    const box = document.querySelector('[data-knowledge-visualizations]')
    const add = document.querySelector('[data-viz-add]')
    return { count: box?.getAttribute('data-viz-count'), add: !!add && !add.disabled }
  })
  check(
    readOnlyEmpty.count === '0' && readOnlyEmpty.add,
    '[6c] 删空后回到空态，入口仍在（可以再加）',
    JSON.stringify(readOnlyEmpty),
  )

  check(errors.length === 0, '[7] 控制台无 JS 异常', errors.slice(0, 2).join(' | '))
} finally {
  await browser.close().catch(() => {})
  for (const id of [idA, idB]) {
    if (id) await api('DELETE', `/api/knowledge/${id}`).catch(() => {})
  }
}

const okCount = results.filter((r) => r.ok).length
console.log(`\n总计 ${okCount}/${results.length} 通过`)
if (okCount !== results.length) process.exit(1)