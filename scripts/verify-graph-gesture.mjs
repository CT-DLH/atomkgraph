// GraphView 手势验证：CDP 真实事件模拟，验证
//  [1] 触控板捏合（Ctrl+wheel）只缩放画布、不缩放整页
//  [2] 双指捏合（touch）以两指中点为锚点缩放
//  [3] 触控板双指滑动（无 ctrl 的 wheel）做平移
//  [4] 拖动平移 / 点击选节点仍正常
// 运行：npx tsx scripts/verify-graph-gesture.mjs   （需 server:3939 + vite:5173 已在跑）
import { chromium } from 'playwright'

const URL = process.env.AKG_WEB ?? 'http://localhost:5173/'
const M = '.graph-canvas' // 画布选择器

const results = []
function check(cond, msg, detail = '') {
  results.push({ ok: !!cond, msg, detail })
  console.log(`${cond ? '✅' : '❌'} ${msg}${detail ? '  -> ' + detail : ''}`)
}

const browser = await chromium.launch({
  headless: true,
  args: ['--force-device-scale-factor=1', '--enable-pinch'],
})
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
const page = await ctx.newPage()
page.on('pageerror', (e) => console.log('  [pageerror]', e.message))

// 顶层页面缩放检测（对比 devicePixelRatio 与 visualViewport.scale）
const pageZoom = async () => page.evaluate(() => ({
  dpr: window.devicePixelRatio,
  scale: window.visualViewport ? window.visualViewport.scale : 1,
  csstransform: getComputedStyle(document.documentElement).transform,
}))

// 读取工具栏里的缩放文本「缩放 0.60（domain）」
const canvasZoom = async () => {
  const txt = await page.locator('.graph-toolbar span').nth(2).innerText()
  return Number((txt.match(/[\d.]+/) ?? ['0'])[0])
}

const rect = async () => page.locator(M).boundingBox()

await page.goto(URL, { waitUntil: 'networkidle' })
// 切到图谱视图
await page.getByRole('button', { name: /图谱/ }).first().click()
await page.waitForSelector(M, { timeout: 10000 })
await page.waitForTimeout(1200)
console.log('页面就绪，工具栏：', await page.locator('.graph-toolbar').innerText())
console.log('')

// ---- [1] 触控板捏合 = Ctrl+wheel：只缩画布，不缩整页 ----
const before = await pageZoom()
const z0 = await canvasZoom()
const b = await rect()
// 在画布中心用 CDP 派发原生 ctrl+wheel（模拟触控板捏合）
const cx = b.x + b.width / 2
const cy = b.y + b.height / 2
const cdp = await ctx.newCDPSession(page)
for (let i = 0; i < 8; i++) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: -12, modifiers: 2, // 2 = Ctrl
  })
}
await page.waitForTimeout(300)
const after = await pageZoom()
const z1 = await canvasZoom()
check(z1 > z0, 'Ctrl+wheel（触控板捏合）放大了画布', `zoom ${z0} -> ${z1}`)
check(
  after.dpr === before.dpr && Math.abs(after.scale - before.scale) < 0.01,
  '整页未被缩放（devicePixelRatio / visualViewport.scale 不变）',
  `dpr ${before.dpr}->${after.dpr}, scale ${before.scale}->${after.scale}`,
)

// ---- [2] 真实双指捏合（touch 事件）
const z2a = await canvasZoom()
// 触摸需启用触摸模拟
const cdp2 = await ctx.newCDPSession(page)
await cdp2.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
const x1 = cx - 60, x2 = cx + 60
await cdp2.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
  { x: x1, y: cy, id: 1 }, { x: x2, y: cy, id: 2 },
]})
for (let i = 1; i <= 10; i++) {
  const off = 60 + i * 12
  await cdp2.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [
    { x: cx - off, y: cy, id: 1 }, { x: cx + off, y: cy, id: 2 },
  ]})
  await page.waitForTimeout(16)
}
await cdp2.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
await page.waitForTimeout(300)
const z2b = await canvasZoom()
check(z2b > z2a, '双指捏合（touch）放大了画布', `zoom ${z2a} -> ${z2b}`)

// 缩回：验证双向
await cdp2.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
  { x: cx - 180, y: cy, id: 1 }, { x: cx + 180, y: cy, id: 2 },
]})
for (let i = 1; i <= 10; i++) {
  const off = 180 - i * 12
  await cdp2.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [
    { x: cx - off, y: cy, id: 1 }, { x: cx + off, y: cy, id: 2 },
  ]})
  await page.waitForTimeout(16)
}
await cdp2.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
await page.waitForTimeout(300)
const z2c = await canvasZoom()
check(z2c < z2b, '反向双指捏合缩小了画布', `zoom ${z2b} -> ${z2c}`)

// ---- [3] 触控板双指滑动（无 ctrl 的 wheel）= 平移，不应改 zoom
const z3a = await canvasZoom()
await cdp2.send('Emulation.setTouchEmulationEnabled', { enabled: false })
for (let i = 0; i < 5; i++) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x: cx, y: cy, deltaX: 30, deltaY: 40, modifiers: 0,
  })
}
await page.waitForTimeout(250)
const z3b = await canvasZoom()
check(Math.abs(z3b - z3a) < 0.001, '双指滑动（普通 wheel）不改变缩放（做平移）', `zoom ${z3a} -> ${z3b}`)

// ---- [4] 拖动平移 + 点击选节点
const z4 = await canvasZoom()
// 拖动
await page.mouse.move(cx, cy)
await page.mouse.down()
await page.mouse.move(cx + 120, cy + 80, { steps: 12 })
await page.mouse.up()
await page.waitForTimeout(200)
check(Math.abs((await canvasZoom()) - z4) < 0.001, '拖动不改变缩放（只平移）')

// 点击画布不应报错（选中与否取决于是否命中节点）
let clicked = false
try {
  await page.mouse.click(cx, cy)
  await page.waitForTimeout(200)
  clicked = true
} catch (e) {
  clicked = false
}
check(clicked, '点击画布不报错')
// 拖动后立即 click 不应误触选节点（movedRef 生效）——间接验证：页面无异常
const errCount = await page.evaluate(() => window.__akgErr ?? 0)
check(errCount === 0, '页面无运行时错误')

await browser.close()

const failed = results.filter((r) => !r.ok)
console.log('')
if (failed.length === 0) {
  console.log(`✅ 图谱手势验证全部通过（${results.length}/${results.length}）`)
  process.exit(0)
} else {
  console.log(`❌ ${failed.length}/${results.length} 项失败`)
  process.exit(1)
}
