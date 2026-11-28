// R61-P5 多选归卷 UI 验证（真实 Chrome）
//
// 为什么单测不够：归卷是「前端多选 → 后端建卷/挂卷」的完整链路，
// 中间任何一环（选择状态、prompt 新建、attach 调用、刷新）出错，
// 单测都看不到。尤其「归卷后列表要刷新」这一点只有浏览器能验证。
//
// 跑法：node scripts/verify-r61-fold-ui.mjs
//   （需 server:3939 + web dev server 在跑）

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

// Vite dev 只监听 IPv6，必须用 localhost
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

async function waitFor(page, fn, { timeout = 15000, interval = 200 } = {}) {
  const t0 = Date.now()
  for (;;) {
    const v = await page.evaluate(fn)
    if (v) return v
    if (Date.now() - t0 > timeout) return v
    await sleep(interval)
  }
}

// 先确认散题池里有足够的题可归
const looseRes = await fetch(`${API}/api/questions?paper_id=none&limit=1`)
const loose = await looseRes.json()
console.log(`散题池 ${loose.total} 题\n`)
if (loose.total < 2) {
  console.error('散题池不足 2 题，无法验证归卷')
  process.exit(1)
}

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
// 自动接受「新建卷标题」的 prompt
page.on('dialog', async (d) => {
  if (d.type() === 'prompt') await d.accept('R61 多选归卷测试卷')
  else await d.accept()
})

const createdPapers = []
try {
  // =========================================================================
  console.log('[R61-Fold] §1 进入多选模式')
  // =========================================================================
  // `?v=<ts>` + 禁缓存：Vite HMR 在代码大改后可能仍在发旧模块
  // （表现是整个题库视图不渲染、所有断言全红）。
  await page.setCacheEnabled(false)
  await page.goto(`${WEB}?view=questions&scope=all&_=${Date.now()}`, {
    waitUntil: 'networkidle2',
    timeout: 40000,
  })
  // 等题库视图**真正渲染**出来才继续，不靠固定 sleep：
  // 首次冷启动 Vite 要预构建依赖，可能好几秒。
  const booted = await waitFor(
    page,
    () => {
      const h2 = [...document.querySelectorAll('h2')].find((e) => e.textContent?.trim() === '题库')
      return !!h2
    },
    { timeout: 40000 },
  )
  assert(!!booted, '1-0 题库视图完成渲染（页面已就绪）')

  const foldBtn = await page.evaluate(() =>
    [...document.querySelectorAll('button')]
      .find((b) => b.textContent?.trim() === '多选归卷')
      ?.textContent?.trim(),
  )
  assert(foldBtn === '多选归卷', '1-1 有「多选归卷」按钮', foldBtn)

  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '多选归卷')
    btn?.click()
  })
  // 等勾选框出现
  const hasCheckbox = await waitFor(page, () => document.querySelector('[data-select-question]') !== null)
  assert(!!hasCheckbox, '1-2 进入多选模式后出现勾选框')

  const cancelLabel = await page.evaluate(() =>
    [...document.querySelectorAll('button')]
      .find((b) => b.textContent?.trim().startsWith('取消多选'))
      ?.textContent?.trim(),
  )
  assert(!!cancelLabel, '1-3 按钮变成「取消多选（N）」', cancelLabel)

  // =========================================================================
  console.log('\n[R61-Fold] §2 勾选题目')
  // =========================================================================
  const picked = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll('[data-select-question]')].slice(0, 2)
    for (const b of boxes) b.click()
    return boxes.map((b) => b.getAttribute('data-select-question'))
  })
  assert(picked.length === 2, '2-1 页面上至少 2 道可勾选的题', picked.length)
  await sleep(500)

  const countText = await page.evaluate(() => {
    for (const el of document.querySelectorAll('span, button')) {
      const t = el.textContent?.trim() ?? ''
      const m = t.match(/已选\s*(\d+)\s*题/)
      if (m) return Number(m[1])
    }
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('取消多选'))
    const m2 = btn?.textContent?.match(/取消多选（(\d+)）/)
    return m2 ? Number(m2[1]) : null
  })
  assert(countText === 2, '2-2 已选计数 = 2', countText)

  // =========================================================================
  console.log('\n[R61-Fold] §3 归入新卷')
  // =========================================================================
  // 目标选「＋ 新建卷…」（value=''），点归卷 → prompt 里填标题
  const beforePapers = (await (await fetch(`${API}/api/papers`)).json()).length

  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '归卷')
    btn?.click()
  })

  // 等成功提示出现
  const msg = await waitFor(page, () => {
    for (const el of document.querySelectorAll('span')) {
      const t = el.textContent?.trim() ?? ''
      if (t.startsWith('已归卷')) return t
    }
    return null
  })
  assert(!!msg, '3-1 出现「已归卷 N 题」提示', msg)
  assert(/已归卷\s*2\s*题/.test(msg ?? ''), '3-2 归卷 2 题', msg)

  // 后端确认：新卷存在且有 2 题
  const papersAfter = await (await fetch(`${API}/api/papers`)).json()
  assert(papersAfter.length === beforePapers + 1, '3-3 后端多了一张卷', {
    before: beforePapers,
    after: papersAfter.length,
  })
  const newPaper = papersAfter.find((p) => p.title === 'R61 多选归卷测试卷')
  assert(!!newPaper, '3-4 卷标题是 prompt 里填的', papersAfter.map((p) => p.title))
  if (newPaper) {
    createdPapers.push(newPaper.paper_id)
    const detail = await (await fetch(`${API}/api/papers/${newPaper.paper_id}`)).json()
    assert(detail.question_count === 2, '3-5 卷内有 2 题', detail.question_count)
    // paper_order 必须是 1,2（后端顺序生成）
    const inPaper = await (
      await fetch(`${API}/api/questions?paper_id=${newPaper.paper_id}&sort=paper_order&limit=50`)
    ).json()
    const orders = inPaper.items.map((i) => i.paper_order)
    assert(JSON.stringify(orders) === JSON.stringify([1, 2]), '3-6 paper_order 由后端生成 1,2', orders)
    // 归入的正是刚才勾选的那些
    const ids = inPaper.items.map((i) => i.question_id).sort()
    assert(
      JSON.stringify(ids) === JSON.stringify([...picked].sort()),
      '3-7 卷内正是勾选的那 2 道题',
      { inPaper: ids, picked: [...picked].sort() },
    )
  }

  // 散题池减少 2
  const looseAfter = await (await fetch(`${API}/api/questions?paper_id=none&limit=1`)).json()
  assert(looseAfter.total === loose.total - 2, '3-8 散题池减少 2 题', {
    before: loose.total,
    after: looseAfter.total,
  })

  // =========================================================================
  console.log('\n[R61-Fold] §4 归入已有卷')
  // =========================================================================
  // 再选 1 题，归入刚建的那张卷。
  //
  // ⚠️ 页面上有**两个** select：先是「排序」下拉（基础题优先…），
  // 然后是「归卷目标」下拉。`document.querySelector('select')` 抓到的是排序那个
  // ——我第一版就这么错了，导致「下拉里找不到刚建的卷」这条假失败。
  // 判据用「含『＋ 新建卷…』选项的那个 select」定位。
  await sleep(1500)
  const pick = await page.evaluate((pid) => {
    // 找归卷目标下拉（唯一含「＋ 新建卷…」的那个）
    const sel = [...document.querySelectorAll('select')].find((s) =>
      [...s.querySelectorAll('option')].some((o) => o.textContent?.includes('新建卷')),
    )
    if (!sel) return { ok: false, why: 'no select' }
    const hasOpt = [...sel.querySelectorAll('option')].some((o) => o.value === pid)
    // 重新勾一道题（上一次归卷已清空勾选）
    document.querySelector('[data-select-question]')?.click()
    return { ok: hasOpt, why: hasOpt ? '' : 'option missing', opts: sel.options.length }
  }, createdPapers[0])
  assert(pick.ok, '4-1 归卷下拉里能选到刚建的卷（可复用）', pick)
  await sleep(400)

  const reuseOk = await page.evaluate((pid) => {
    const sel = [...document.querySelectorAll('select')].find((s) =>
      [...s.querySelectorAll('option')].some((o) => o.textContent?.includes('新建卷')),
    )
    if (!sel) return false
    sel.value = pid
    sel.dispatchEvent(new Event('change', { bubbles: true }))
    return sel.value === pid
  }, createdPapers[0])
  assert(reuseOk, '4-2 选中已有卷', reuseOk)

  await sleep(300)
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '归卷')
    btn?.click()
  })
  const msg2 = await waitFor(page, () => {
    for (const el of document.querySelectorAll('span')) {
      const t = el.textContent?.trim() ?? ''
      if (t.startsWith('已归卷')) return t
    }
    return null
  })
  assert(!!msg2, '4-3 归入已有卷成功', msg2)

  if (createdPapers[0]) {
    const d2 = await (await fetch(`${API}/api/papers/${createdPapers[0]}`)).json()
    assert(d2.question_count === 3, '4-4 该卷现在 3 题', d2.question_count)
    // 补录的 order 接在后面，不撞号
    const inPaper2 = await (
      await fetch(`${API}/api/questions?paper_id=${createdPapers[0]}&sort=paper_order&limit=50`)
    ).json()
    const o2 = inPaper2.items.map((i) => i.paper_order)
    assert(JSON.stringify(o2) === JSON.stringify([1, 2, 3]), '4-5 补录接在后面（1,2,3 不撞号）', o2)
  }

  // =========================================================================
  console.log('\n[R61-Fold] §5 无 JS 错误')
  // =========================================================================
  assert(errors.length === 0, '5-1 无页面 JS 错误', errors.slice(0, 3))
} finally {
  // 清理：删掉本次建的卷（题退回散题池），不污染真库。
  //
  // ⚠️ 这里必须**兜底扫全表**，不能只信 `createdPapers`：第一次跑这个脚本时
  // 有一条断言提前失败（下拉定位写错），`createdPapers` 还没 push 就被 finally 接走，
  // 于是留下了一张测试卷 + 1 道归卷题，害得 `test-question-view.ts` 的
  // 「散题池 = 291」变成 290 而**假红**。
  // 教训：往共享真库写数据的脚本，清理必须按**标识**（标题前缀）扫，
  // 不能只依赖内存里记下的 id。
  const cleanupTargets = new Set(createdPapers)
  try {
    const all = await (await fetch(`${API}/api/papers`)).json()
    for (const p of all) {
      if (typeof p.title === 'string' && p.title.startsWith('R61 多选归卷测试卷')) {
        cleanupTargets.add(p.paper_id)
      }
    }
  } catch {
    /* ignore */
  }
  for (const pid of cleanupTargets) {
    try {
      const r = await fetch(`${API}/api/papers/${pid}`, { method: 'DELETE' })
      const body = await r.json()
      console.log(`  清理 ${pid}：退回 ${body.detached_questions} 题`)
    } catch {
      /* ignore */
    }
  }
  await browser.close()
}

// 确认清理后散题池恢复
const finalLoose = await (await fetch(`${API}/api/questions?paper_id=none&limit=1`)).json()
assert(finalLoose.total === loose.total, '6-1 清理后散题池恢复原数（不污染真库）', {
  before: loose.total,
  after: finalLoose.total,
})

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
