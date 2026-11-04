// 验证会话恢复：深节点（默认折叠）刷新后是否被选中 + 自动展开 + 滚入可视区
// 用法：node scripts/verify-session.mjs（需 web:5173 与 server:3939 已启动）
import puppeteer from 'puppeteer-core'
import fs from 'node:fs'

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p))

if (!CHROME) {
  console.error('❌ 未找到 Chrome/Edge 可执行文件')
  process.exit(1)
}

const TITLE = '麦克劳林展开'
const BASE = process.env.AKG_WEB ?? 'http://localhost:5173/'
// 按标题解析 id，不要硬编码：这个知识点历史上被重建过（重建会换 id），
// 硬编码的 id 一旦过期，[2][6] 两步会莫名其妙失败，看起来像产品回归实则是夹具过期。
const API = process.env.AKG_API ?? 'http://127.0.0.1:3939'
const allKnowledge = await (await fetch(`${API}/api/knowledge`)).json().catch(() => [])
const NODE =
  (Array.isArray(allKnowledge) ? allKnowledge.find((k) => k.title === TITLE) : null)
    ?.knowledge_id ?? ''

const log = (...a) => console.log(...a)
let pass = 0
let fail = 0
const check = (name, ok, extra) => {
  if (ok) {
    pass++
    log('  ✓ ' + name + (extra ? ' -> ' + extra : ''))
  } else {
    fail++
    log('  ✗ ' + name + (extra ? ' -> ' + extra : ''))
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox'],
})

try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 900 })
  const text = async (sel) =>
    page.$eval(sel, (el) => (el.textContent || '').trim()).catch(() => '(none)')

  // ---------- 1) 冷启动：无任何历史 ----------
  log('\n[1] 冷启动（清空 localStorage）')
  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await page.evaluate(() => localStorage.clear())
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(1200)
  const empty = await text('.detail')
  check('无历史时不选中任何节点', empty.includes('从左侧选择一个知识点查看详情'), empty.slice(0, 24))

  // ---------- 2) 逐层展开并点击深节点 ----------
  log('\n[2] 点击打开深节点（默认折叠的第 3 层）')
  // 定位树里某一行（返回 caret 与标题 span 的真实坐标），用真实鼠标点击触发 React 合成事件
  const findRow = (label) =>
    page.evaluate((lb) => {
      const scroller = [...document.querySelectorAll('aside div')].find(
        (d) => getComputedStyle(d).overflowY === 'auto',
      )
      if (!scroller) return null
      const spans = [...scroller.querySelectorAll('span')]
      const span = spans.find((s) => s.textContent.trim() === lb)
      if (!span) return null
      const inner = span.parentElement
      const caret = inner.querySelector('button')
      const sr = span.getBoundingClientRect()
      const cr = caret?.getBoundingClientRect()
      return {
        span: { x: sr.x + 20, y: sr.y + sr.height / 2 },
        caret: cr ? { x: cr.x + cr.width / 2, y: cr.y + cr.height / 2 } : null,
        caretText: caret?.textContent ?? '',
      }
    }, label)

  for (const label of ['数学', '微积分', '泰勒展开']) {
    const r = await findRow(label)
    if (!r) {
      log('    ⚠ 未找到「' + label + '」')
      break
    }
    if (r.caret && r.caretText === '▸') {
      await page.mouse.click(r.caret.x, r.caret.y) // 点 caret 展开
      await sleep(600)
    }
  }
  const targetRow = await findRow('麦克劳林展开')
  if (!targetRow) {
    log('    ⚠ 展开后仍未找到「麦克劳林展开」')
  } else {
    await page.mouse.click(targetRow.span.x, targetRow.span.y)
    await sleep(1000)
  }
  const h2 = await text('.detail h2')
  check('详情页打开「' + TITLE + '」', h2 === TITLE, h2)
  const urlAfter = page.url()
  check('URL 带上 node 参数', urlAfter.includes('node=' + NODE), urlAfter.replace(BASE, ''))

  // ---------- 3) 刷新后恢复 ----------
  log('\n[3] 刷新页面')
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(1800)
  const h2b = await text('.detail h2')
  check('刷新后仍停在「' + TITLE + '」', h2b === TITLE, h2b)

  // ---------- 4) 侧栏选中态 + 祖先自动展开 + 滚入可视区 ----------
  const treeState = await page.evaluate((title) => {
    const spans = [...document.querySelectorAll('aside span')]
    const target = spans.find((s) => s.textContent.trim() === title && s.getBoundingClientRect().height > 0)
    if (!target) return { found: false }
    const row = target.parentElement
    const r = row.getBoundingClientRect()
    return {
      found: true,
      bg: getComputedStyle(row).backgroundColor,
      top: Math.round(r.top),
      inView: r.top >= 0 && r.bottom <= window.innerHeight,
    }
  }, TITLE)
  check('侧栏能定位到该节点（祖先已自动展开）', treeState.found, JSON.stringify(treeState))
  check('该节点带选中态背景', treeState.found && treeState.bg !== 'rgba(0, 0, 0, 0)', treeState.bg)
  check('该节点已滚入可视区', treeState.found && treeState.inView, 'top=' + treeState.top)

  // ---------- 5) 切换视图也持久化 ----------
  log('\n[5] 切到图谱视图后刷新')
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('aside button')].find((x) => x.textContent.includes('图谱'))
    if (b) b.click()
  })
  await sleep(1500)
  const urlView = page.url()
  check('URL 带上 view 参数', urlView.includes('view=graph'), urlView.replace(BASE, ''))
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(1500)
  const hasCanvas = await page.$('canvas.graph-canvas')
  check('刷新后仍停在图谱视图', !!hasCanvas)

  // ---------- 6) 直接访问分享链接 ----------
  log('\n[6] 冷启动直开带 node 的分享链接（模拟分享/收藏）')
  await page.evaluate(() => localStorage.clear())
  await page.goto(BASE + '?node=' + NODE + '&view=graph', { waitUntil: 'networkidle2' })
  await sleep(1800)
  const hasCanvas2 = await page.$('canvas.graph-canvas')
  check('分享链接直开图谱视图', !!hasCanvas2)
  check('URL 保持 view 参数（可再次分享）', page.url().includes('view=graph'), page.url().replace(BASE, ''))
  // 切回 tree 视图，确认恢复流程在非树视图下也未破坏选中
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('aside button')].find((x) => x.textContent.trim() === '树视图')
    if (b) b.click()
  })
  await sleep(1500)
  const h2d = await text('.detail h2')
  check('切回树视图后细节页仍是目标节点', h2d === TITLE, h2d)

  // ---------- 7) 节点失效后不留死引用 ----------
  log('\n[7] 陈旧 id 清理')
  await page.goto(BASE + '?node=kn_deleted_does_not_exist', { waitUntil: 'networkidle2' })
  await sleep(1800)
  const stored = await page.evaluate(
    () => JSON.parse(localStorage.getItem('akg-ui-state') || '{}').selectedId ?? null,
  )
  check('失效 id 被清空（不产生死引用）', stored === null, String(stored))
} finally {
  await browser.close()
}

log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail === 0 ? 0 : 1)
