// 一次性操作 + 验证：把「计算机体系结构」子树下的题通过真实 UI 归进一张新卷。
// 走的是用户实际会走的路径（题库视图 → 多选归卷 → 全选本页 → 新建卷 → 归卷），
// 而不是直接调 API——因为「归卷后列表/卷分组要一起刷」只有浏览器能验。
//
// 跑法：node scripts/_fold-ca.mjs   （需 server:3939 + vite:5173 在跑）

import puppeteer from 'puppeteer-core'
import fs from 'node:fs'

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p))
const WEB = process.env.AKG_WEB ?? 'http://localhost:5173/'
const API = process.env.AKG_API ?? 'http://127.0.0.1:3939'
const CA_ID = process.env.AKG_SCOPE ?? 'kn_7d93add59c994918'
const PAPER_TITLE = process.env.AKG_PAPER_TITLE ?? '2023级计算机体系结构期末回忆版'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
let fail = 0
const assert = (c, label, d) => {
  if (c) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${d !== undefined ? ` — ${JSON.stringify(d)}` : ''}`)
  }
}
const api = async (p, opt) => (await fetch(API + p, opt)).json()

async function waitForValue(page, fn, expected, timeout = 25000) {
  const t0 = Date.now()
  let last = null
  for (;;) {
    last = await page.evaluate(fn, expected)
    if (last === expected) return last
    if (Date.now() - t0 > timeout) return last
    await sleep(200)
  }
}
const READ_SCOPE_TOTAL = () => {
  for (const el of document.querySelectorAll('span')) {
    const m = (el.textContent ?? '').match(/范围内\s*(\d+)\s*题/)
    if (m) return Number(m[1])
  }
  return null
}

// ---- 归卷前基准 ----
const scopeRes = await api(`/api/questions?limit=200&sort=priority&scope=${CA_ID}`)
const S = scopeRes.scope.total
const ids = scopeRes.items.map((i) => i.question_id)
const looseBefore = (await api('/api/questions?limit=1&sort=priority&paper_id=none')).total
const mathBefore = (await api('/api/questions?limit=1&sort=priority&scope=kn_1057de1cb65242f4')).scope.total
const csBefore = (await api('/api/questions?limit=1&sort=priority&scope=kn_5bd4794f10b444dd')).scope.total
const papersBefore = await api('/api/papers')
console.log(`归卷前：范围「${scopeRes.scope.path}」${S} 题 | 散题池 ${looseBefore} | 数学 ${mathBefore} | 计算机 ${csBefore} | 卷 ${papersBefore.length} 张`)
if (ids.length !== S) {
  console.error(`范围里翻不完：取到 ${ids.length} 条但总数 ${S}（一页 200 应该够，说明数据异常）`)
  process.exit(1)
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const page = await browser.newPage()
await page.setViewport({ width: 1680, height: 1000 })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
// 「新建卷」用的是 window.prompt：在这里填标题，等价于用户手输
let promptAsked = false
page.on('dialog', async (d) => {
  promptAsked = true
  await d.accept(PAPER_TITLE)
})

try {
  // 分享链接直达「某范围内的题库」（P3 后范围在 URL 里）
  await page.goto(`${WEB}?view=questions&scope=${CA_ID}`, { waitUntil: 'networkidle2', timeout: 60000 })
  const crumb = await page.evaluate(() => {
    const h = [...document.querySelectorAll('h2')].find((e) => (e.textContent ?? '').startsWith('题库'))
    return h?.textContent?.trim() ?? null
  })
  assert((crumb ?? '') === `题库 · ${scopeRes.scope.title}`, 'A 面包屑显示范围标题', crumb)
  const got = await waitForValue(page, READ_SCOPE_TOTAL, S)
  assert(got === S, `B 进入范围后「范围内 ${S} 题」`, got)

  // 进入多选
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.textContent ?? '').trim() === '多选归卷')
    b?.click()
  })
  await sleep(600)
  const mode = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.textContent ?? '').includes('取消多选'))
    return b?.textContent?.trim() ?? null
  })
  assert(!!mode, 'C 进入多选模式', mode)

  // 全选本页（18 题在一页内，PAGE_SIZE=50）
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.textContent ?? '').trim() === '全选本页')
    b?.click()
  })
  await sleep(600)
  const picked = await page.evaluate(() => {
    const el = [...document.querySelectorAll('span')].find((s) => /^已选\s*\d+\s*题$/.test((s.textContent ?? '').trim()))
    return el?.textContent?.trim() ?? null
  })
  assert(picked === `已选 ${S} 题`, `D 全选本页选中 ${S} 题`, picked)

  // 目标保持「＋ 新建卷…」→ 点归卷（会弹 prompt 要标题）
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.textContent ?? '').trim() === '归卷')
    b?.click()
  })
  await sleep(2500)
  assert(promptAsked, 'E 走了「新建卷」的 prompt（没有静默归进已有卷）')
  const msg = await page.evaluate(() => {
    const el = [...document.querySelectorAll('span')].find((s) => (s.textContent ?? '').includes('已归卷'))
    return el?.textContent?.trim() ?? null
  })
  assert(new RegExp(`已归卷\\s*${S}\\s*题`).test(msg ?? ''), `F UI 提示「已归卷 ${S} 题」`, msg)

  // ---- 后端核验 ----
  const papers = await api('/api/papers')
  assert(papers.length === papersBefore.length + 1, 'G 后端只多了一张卷', { before: papersBefore.length, after: papers.length })
  const np = papers.find((p) => p.title === PAPER_TITLE)
  assert(!!np, `H 卷标题是「${PAPER_TITLE}」`, papers.map((p) => p.title))
  if (!np) throw new Error('没建出卷，后续断言无意义')
  const detail = await api(`/api/papers/${np.paper_id}`)
  assert(detail?.question_count === S, `I 卷内 ${S} 题`, detail?.question_count)

  const inScope = await api(`/api/questions?limit=200&sort=priority&scope=${CA_ID}`)
  // 逐题比对 paper_id（不能只判「有不一致」——前面卷没建出来时这里会空过）
  const wrong = inScope.items.filter((i) => i.paper?.paper_id !== np.paper_id)
  assert(wrong.length === 0 && inScope.items.length === S, `J 范围内 ${S} 题全部归属新卷`, wrong.map((i) => [i.question_id, i.paper?.paper_id]))
  const outside = await api(`/api/questions?limit=200&sort=priority&paper_id=${np.paper_id}`)
  assert(outside.total === S, 'J2 这张卷里恰好只有这 18 题（没有多抓）', outside.total)

  const orders = inScope.items.map((i) => i.paper_order).sort((a, b) => a - b)
  assert(JSON.stringify(orders) === JSON.stringify([...Array(S).keys()].map((x) => x + 1)), 'K paper_order 是 1..N 连续不撞号', orders)
  const nos = inScope.items.map((i) => i.paper_no)
  assert(nos.every((n) => n && String(n).trim() !== ''), 'L 卷面题号已写入（paper_no 非空）', nos.slice(0, 4))

  // 归卷不该动关联，也不该影响别的范围
  const looseAfter = (await api('/api/questions?limit=1&sort=priority&paper_id=none')).total
  assert(looseAfter === looseBefore - S, `M 散题池正好少 ${S} 题`, { looseBefore, looseAfter })
  const mathAfter = (await api('/api/questions?limit=1&sort=priority&scope=kn_1057de1cb65242f4')).scope.total
  const csAfter = (await api('/api/questions?limit=1&sort=priority&scope=kn_5bd4794f10b444dd')).scope.total
  assert(mathAfter === mathBefore && csAfter === csBefore, 'N 其它范围计数未受影响', { mathBefore, mathAfter, csBefore, csAfter })

  // ---- UI 的「按卷」Tab 能还原卷面 ----
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.textContent ?? '').trim() === '按卷')
    b?.click()
  })
  await sleep(1800)
  // 判据取**分组标题按钮的文本**，不是整页 innerText：整页里题目卡片的
  // source_detail 也含「计算机体系结构」，用 innerText 会假通过（第一版就这样骗过去了）。
  const groupHeadings = await page.evaluate(() =>
    [...document.querySelectorAll('section')].map((s) => s.querySelector('button')?.textContent?.trim() ?? ''),
  )
  assert(groupHeadings.includes(PAPER_TITLE), `O 「按卷」Tab 有这张卷的分组`, groupHeadings)
  const looseHeading = groupHeadings.find((t) => t.startsWith('散题池'))
  const counted = await page.evaluate(
    (title) => {
      const sec = [...document.querySelectorAll('section')].find((s) => s.querySelector('button')?.textContent?.trim() === title)
      return sec ? sec.querySelectorAll('[data-question-card]').length : -1
    },
    PAPER_TITLE,
  )
  assert(counted === S, `O2 该卷分组里渲染了 ${S} 张题卡`, counted)
  const looseCounted = await page.evaluate(() => {
    const sec = [...document.querySelectorAll('section')].find((s) =>
      (s.querySelector('button')?.textContent ?? '').trim().startsWith('散题池'),
    )
    return sec ? sec.querySelectorAll('[data-question-card]').length : 0
  })
  assert(!looseHeading || looseCounted === 0, `P 本范围的题已从散题池分组移出（该分组现渲染 ${looseCounted} 张）`, {
    looseHeading,
    looseCounted,
  })
  await page.screenshot({ path: 'scripts/_shot-fold-ca.png', fullPage: false })
  assert(errors.length === 0, 'Q 页面无运行时错误', errors.slice(0, 3))
} finally {
  await browser.close()
}

console.log('')
console.log(fail === 0 ? `✅ 归卷完成并全部校验通过（${pass}/${pass}）` : `❌ ${fail}/${pass + fail} 项失败`)
console.log(`截图：scripts/_shot-fold-ca.png`)
process.exit(fail === 0 ? 0 : 1)
