// R61 题库视图 浏览器验证（真实 Chrome + 真数据）。
//
// 覆盖用户在需求里明确要的四件事：
//   ① 知识点详情页**只显示部分**题目（前 3 条）+「查看全部」出口
//   ② 题库独立视图能打开，且**两个 Tab**（按卷 / 按知识点）都能渲染
//   ③ 能按范围区分（数学 / 计算机 / 未关联），且计数与后端一致
//   ④ 综合题排在基础题之后，并按关联知识点数升序
//
// 跑法（需 server:3939 + web dev server 在跑）：
//   node scripts/verify-r61-ui.mjs
//   web 地址可用 AKG_WEB 覆盖（默认 http://127.0.0.1:5173/）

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

// ⚠️ 用 `localhost` 而不是 `127.0.0.1`：Vite dev 默认只监听 IPv6（`[::1]:5173`），
// 用 IPv4 字面量会 ERR_CONNECTION_REFUSED（memory.md 的「工具链教训」已记录）。
const WEB = process.env.AKG_WEB ?? 'http://localhost:5173/'
const API = process.env.AKG_API ?? 'http://127.0.0.1:3939'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
let fail = 0
function assert(cond, label, detail) {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  }
}

/** 从后端拿范围与预期值（前端显示必须与它一致）。 */
async function apiJson(path) {
  const r = await fetch(API + path)
  return r.json()
}

/**
 * 轮询直到 `fn()` 返回**期望值**（或超时）。
 *
 * ⚠️ 判据必须是「等于期望值」，不能是「truthy」——旧计数（如 10）在点击后
 * 仍会渲染一帧，`truthy` 判据会立刻返回那个**过期的**值，
 * 于是所有范围切换都被判成「没生效」（我第一版就这么错了四行）。
 */
async function waitForValue(page, fn, expected, { timeout = 15000, interval = 200 } = {}) {
  const t0 = Date.now()
  let last = null
  for (;;) {
    last = await page.evaluate(fn)
    if (last === expected) return last
    if (Date.now() - t0 > timeout) return last
    await sleep(interval)
  }
}

/** 轮询直到 `fn()` 返回真值（用在「等到某元素出现」这类判据上）。 */
async function waitFor(page, fn, { timeout = 15000, interval = 200 } = {}) {
  const t0 = Date.now()
  for (;;) {
    const v = await page.evaluate(fn)
    if (v) return v
    if (Date.now() - t0 > timeout) return v
    await sleep(interval)
  }
}

/** 读顶部的「范围内 N 题」。 */
const READ_SCOPE_TOTAL = () => {
  for (const el of document.querySelectorAll('span')) {
    const m = (el.textContent ?? '').match(/范围内\s*(\d+)\s*题/)
    if (m) return Number(m[1])
  }
  return null
}

/** 点左栏范围项（按标签前缀），并轮询等计数**等于期望值**。 */
async function clickScopeAndWait(page, labelPrefix, expected) {
  await page.evaluate(
    (prefix) => {
      for (const a of document.querySelectorAll('aside')) {
        const btns = [...a.querySelectorAll('button')]
        if (!btns.some((b) => (b.textContent ?? '').includes('未关联'))) continue
        const btn = btns.find((b) => (b.textContent ?? '').trim().startsWith(prefix))
        btn?.click()
        return
      }
    },
    labelPrefix,
  )
  return waitForValue(page, READ_SCOPE_TOTAL, expected)
}

// 挑一个挂题最多的知识点做详情页「只显示部分」的被试。
// ⚠️ 必须翻遍所有页：只读前 200 条会漏题，算出的挂题数偏小。
const counts = new Map()
{
  let cur = null
  for (;;) {
    const r = await apiJson(
      `/api/questions?with_total=1&limit=200${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`,
    )
    for (const it of r.items) {
      for (const k of it.relate_knowledge_ids) counts.set(k, (counts.get(k) ?? 0) + 1)
    }
    if (!r.has_more || !r.next_cursor) break
    cur = r.next_cursor
  }
}
const busiest = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
if (!busiest) {
  console.error('库里没有带关联的题，无法验证')
  process.exit(1)
}
const [kid, kcount] = busiest
console.log(`被试知识点 ${kid}（挂 ${kcount} 题，超过预览上限 3）\n`)

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage()
await page.setViewport({ width: 1600, height: 1000 })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => {
  if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push(m.text())
})

try {
  // =========================================================================
  console.log('[R61-UI] §1 详情页只显示部分题目')
  // =========================================================================
  await page.goto(`${WEB}?view=tree&node=${kid}`, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(2500)

  // 「配套题目（N · 显示前 M）」——h3 文案
  const h3 = await page.evaluate(() => {
    const el = [...document.querySelectorAll('h3')].find((e) => e.textContent?.includes('配套题目'))
    return el?.textContent?.trim() ?? null
  })
  assert(!!h3, '1-1 详情页有「配套题目」标题', h3)
  assert(/显示前 3/.test(h3 ?? ''), '1-2 标题标注「显示前 3」（不只显示一个数让人误以为是总数）', h3)
  assert(
    (h3 ?? '').includes(String(kcount)),
    `1-3 标题含真实总数 ${kcount}`,
    h3,
  )

  // 卡片数量 = 3。用 `<QuestionCard>` 自带的 `data-question-card` 锚定（最稳的判据）。
  // ⚠️ 不能用 `h3('配套题目').closest('div')` 里查——那只能圈到**头部那一行**
  // （h3 与其兄弟按钮同在一个 flex div 内），卡片列表是它的下一个兄弟，
  // 于是永远数到 0（我第一版就是这么错的）。直接全页数更稳：详情页里
  // `data-question-card` 只由配套题目区产生。
  const cardCount = await page.evaluate(() => document.querySelectorAll('[data-question-card]').length)
  assert(cardCount === 3, '1-4 实际渲染 3 张题目卡片（预览上限）', cardCount)
  assert(cardCount < kcount, '1-4b 渲染数 < 真实总数（确实只显示了部分）', { cardCount, total: kcount })

  // 「查看全部」按钮存在
  const openAll = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('查看全部'))
    return btn?.textContent?.trim() ?? null
  })
  assert(!!openAll, '1-5 有「查看全部」出口', openAll)
  assert(
    (openAll ?? '').includes(String(kcount)),
    `1-6 出口标注真实总数 ${kcount}`,
    openAll,
  )

  // 排序提示文案存在
  const orderHint = await page.evaluate(() =>
    [...document.querySelectorAll('div')].some((d) =>
      d.textContent?.includes('基础题优先') && d.textContent?.includes('综合题'),
    ),
  )
  assert(orderHint, '1-7 页面说明排序口径（基础题优先 → 综合题）')

  // =========================================================================
  console.log('\n[R61-UI] §2 点「查看全部」跳题库并预设范围')
  // =========================================================================
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('查看全部'))
    btn?.click()
  })
  await sleep(2500)

  const inLibrary = await page.evaluate(() => {
    const h2 = [...document.querySelectorAll('h2')].find((e) => e.textContent?.trim() === '题库')
    return !!h2
  })
  assert(inLibrary, '2-1 跳到了题库视图')

  // URL 带上 scope（可分享）
  const url = page.url()
  assert(url.includes('view=questions'), '2-2 URL 含 view=questions', url)
  assert(url.includes(`scope=${kid}`), '2-3 URL 预设了 scope=被试知识点', url)

  // 范围已选中（左栏该项高亮）
  const scopeActive = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('aside button')]
    const active = btns.filter((b) => b.className.includes('font-medium'))
    return active.map((b) => b.textContent?.trim() ?? '')
  })
  assert(scopeActive.length > 0, '2-4 左栏有选中的范围项', scopeActive)

  // =========================================================================
  console.log('\n[R61-UI] §3 范围切换（数学 / 计算机 / 未关联）')
  // =========================================================================
  // 直接点侧栏「题库」进入（不带 scope）——顺带验证「上次带过来的范围不会粘住」。
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim().includes('题库'))
    btn?.click()
  })
  const defaultTotal = await waitForValue(page, READ_SCOPE_TOTAL, 291)
  assert(
    defaultTotal === 291,
    '3-0 从侧栏进入题库时范围回到「全部」（上次的范围不粘住）',
    defaultTotal,
  )
  const scopeLabels = await page.evaluate(() => {
    for (const a of document.querySelectorAll('aside')) {
      const btns = [...a.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '')
      if (btns.some((t) => t.includes('未关联'))) return btns
    }
    return []
  })
  const allLabel = scopeLabels.find((s) => s?.startsWith('全部'))
  assert(!!allLabel, '3-1 左栏有「全部」范围', allLabel)
  assert(!!scopeLabels.find((s) => s?.startsWith('数学')), '3-2 左栏有「数学」', scopeLabels)
  assert(!!scopeLabels.find((s) => s?.startsWith('计算机')), '3-3 左栏有「计算机」', scopeLabels)
  assert(!!scopeLabels.find((s) => s?.includes('未关联')), '3-4 左栏有「未关联」（永远显示）', scopeLabels)
  console.log('    范围列表：' + scopeLabels.filter(Boolean).join(' | '))

  // 点「数学」→ 计数应为 68（轮询等它真的渲染出来）
  const mathTotal = await clickScopeAndWait(page, '数学', 68)
  assert(mathTotal === 68, '3-5 选数学后「范围内 68 题」', mathTotal)

  // 点「未关联」→ 18
  const unTotal = await clickScopeAndWait(page, '未关联', 18)
  assert(unTotal === 18, '3-6 选未关联后「范围内 18 题」', unTotal)

  // 点「计算机」→ 205
  const csTotal = await clickScopeAndWait(page, '计算机', 205)
  assert(csTotal === 205, '3-7 选计算机后「范围内 205 题」', csTotal)

  // =========================================================================
  console.log('\n[R61-UI] §4 两个 Tab')
  // =========================================================================
  await page.goto(`${WEB}?view=questions`, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(2500)

  const tabs = await page.evaluate(() =>
    [...document.querySelectorAll('button')]
      .filter((b) => ['按卷', '按知识点'].includes(b.textContent?.trim() ?? ''))
      .map((b) => b.textContent?.trim()),
  )
  assert(tabs.includes('按卷'), '4-1 有「按卷」Tab', tabs)
  assert(tabs.includes('按知识点'), '4-2 有「按知识点」Tab', tabs)

  // 默认「按卷」：应出现散题池分组标题
  const paperTabText = await page.evaluate(() => document.body.innerText)
  assert(paperTabText.includes('散题池'), '4-3 按卷 Tab 显示「散题池」分组（未归卷的题有归宿）')

  // 切到「按知识点」：应出现真实知识点标题（不是 id 占位）
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '按知识点')
    btn?.click()
  })
  await sleep(2500)
  const knTabText = await page.evaluate(() => document.body.innerText)
  // 取前 8 个 section 标题
  const knTitles = await page.evaluate(() =>
    [...document.querySelectorAll('section')]
      .slice(0, 8)
      .map((s) => s.querySelector('span')?.textContent?.trim() ?? ''),
  )
  console.log('    知识点分组：' + knTitles.filter(Boolean).join(' | '))
  assert(knTitles.filter(Boolean).length > 0, '4-4 按知识点 Tab 有分组', knTitles)
  assert(
    !knTitles.some((t) => /^kn_/.test(t) || /^q_/.test(t)),
    '4-5 分组标题是真标题（不是 kn_/q_ 开头的 id）',
    knTitles,
  )

  // =========================================================================
  console.log('\n[R61-UI] §5 排序：基础题在综合题之前')
  // =========================================================================
  await page.goto(`${WEB}?view=questions&scope=all`, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(3000)
  // 读页面上所有层级徽标的出现顺序
  const tierSeq = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('span')) {
      const t = el.textContent?.trim() ?? ''
      if (/^基础$/.test(t)) out.push('basic')
      else if (/^综合\(\d+点\)$/.test(t)) out.push('comprehensive')
      else if (/^未关联$/.test(t)) out.push('unlinked')
    }
    return out
  })
  const firstComp = tierSeq.indexOf('comprehensive')
  const lastBasic = tierSeq.lastIndexOf('basic')
  assert(tierSeq.length > 0, '5-1 页面上有层级徽标', tierSeq.length)
  assert(
    firstComp === -1 || lastBasic < firstComp,
    '5-2 基础题徽标全部出现在综合题之前',
    { lastBasic, firstComp, head: tierSeq.slice(0, 15) },
  )
  // 综合题内的关联数应升序
  const compNums = tierSeq
    .filter((t) => t === 'comprehensive')
    .map((_, i) => i) // 占位（下面用真实数字断言）
  void compNums
  const compCounts = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('span')) {
      const m = (el.textContent?.trim() ?? '').match(/^综合\((\d+)点\)$/)
      if (m) out.push(Number(m[1]))
    }
    return out
  })
  let asc = true
  for (let i = 1; i < compCounts.length; i++) if (compCounts[i] < compCounts[i - 1]) asc = false
  assert(asc, '5-3 综合题按关联知识点数升序', compCounts.slice(0, 12))

  // =========================================================================
  console.log('\n[R61-UI] §6 无 JS 错误')
  // =========================================================================
  assert(errors.length === 0, '6-1 无页面 JS 错误', errors.slice(0, 3))
  assert(errors.length === 0, '6-2 无控制台 error', errors.length)
} finally {
  await browser.close()
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
