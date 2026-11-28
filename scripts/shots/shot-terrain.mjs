// R3-b4 分档揭示 + 独立斑块截图：总览 / 二级块 / 原子节点 三档。
// 用法：node scripts/shot-terrain.mjs（需 vite:5173 已起）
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
const BASE = process.env.AKG_WEB ?? 'http://localhost:5173/'
const M = '.graph-canvas'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 900 })
  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await sleep(400)
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => /图谱/.test(x.textContent || ''))
    b && b.click()
  })
  await page.waitForSelector(M, { timeout: 10000 })
  await sleep(1500)

  const frame = () => page.evaluate(() => window.__akgFrame ?? null)
  const cdp = await page.target().createCDPSession()
  const canvasBox = async () =>
    page.$eval(M, (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })

  const setZoom = async (target) => {
    for (let i = 0; i < 400; i++) {
      const f = await frame()
      if (!f) return
      const l = Math.log(target / f.zoom)
      if (Math.abs(l) < 0.002) break
      const tick = Math.max(0.012, Math.min(0.15, Math.abs(l) / 25))
      const step = Math.max(-tick, Math.min(tick, l))
      const box = await canvasBox()
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: Math.round(box.x + box.w / 2),
        y: Math.round(box.y + box.h / 2),
        deltaX: 0,
        deltaY: Math.max(-90, Math.min(90, -step / 0.01)),
        modifiers: 2,
      })
      await sleep(28)
    }
    await sleep(400)
  }

  /** 拖动相机，把视口中心挪到指定世界坐标（单指拖动）。 */
  const panTo = async (cx, cy) => {
    for (let i = 0; i < 12; i++) {
      const f = await frame()
      if (!f) return
      const box = await canvasBox()
      // 世界 → 屏幕的位移：Δscreen = Δworld · zoom
      const dxs = (f.cx - cx) * f.zoom
      const dys = (f.cy - cy) * f.zoom
      if (Math.abs(dxs) < 2 && Math.abs(dys) < 2) break
      const x0 = box.x + box.w / 2
      const y0 = box.y + box.h / 2
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: Math.round(x0), y: Math.round(y0), button: 'left', clickCount: 1,
      })
      for (let k = 1; k <= 6; k++) {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: Math.round(x0 + (dxs * k) / 6),
          y: Math.round(y0 + (dys * k) / 6),
          button: 'left',
        })
      }
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: Math.round(x0 + dxs),
        y: Math.round(y0 + dys),
        button: 'left',
        clickCount: 1,
      })
      await sleep(90)
    }
    await sleep(250)
  }
  const shoot = async (name, note) => {
    const f = await frame()
    console.log(
      `[i] ${name}: zoom=${f ? f.zoom.toFixed(2) : '?'} activeLevel=${f?.activeLevel} showNodes=${f?.showNodes} blocks=${f?.blocks} ${note}`,
    )
    const box = await canvasBox()
    await page.screenshot({
      path: `scripts/_shot-terrain-${name}.png`,
      clip: { x: box.x, y: box.y, width: box.w, height: box.h },
    })
    console.log(`[i] saved scripts/_shot-terrain-${name}.png`)
  }

  // 总览（fit 平台 ~0.9）：尺寸驱动揭示下的自适应马赛克——
  // 数学保持整块，计算机密集链自动多展开几层；无节点（最深容器层最大块
  // 94 世界 ×0.92=86 < 580 门槛，远未到点）
  await setZoom(0.92)
  await shoot('overview', '（总览：自适应马赛克，密集处自动细分，无节点）')

  // 用户验收点：zoom 0.74 + 相机对准计算机块中心。当时 bug：计算机在屏上
  // 569×589px 却不分裂。修复后：操作系统的 4 个子块（内存管理/文件系统/
  // IO与设备管理/进程管理）应已完全浮现（523×0.74=387 ≥ T(2)=340），仍无节点。
  await setZoom(0.74)
  await panTo(283, -4)
  await shoot('domain', '（验收点 zoom 0.74：操作系统的4个子块已浮现，无节点）')

  // R3-b4c 树驱动深层拆分（核心验收）：zoom 1.2 对准 同步与互斥（450×477，
  // center (388,-118)，屏上 540×572 ≥ T(4)=460）——10 个章节子块（信号/信号量/
  // 条件变量/临界区…）应全部浮现；原子节点门槛挂最深容器层（94×1.2=113 < 580）
  // → 无点、无「计算机 · N 项」聚合圆。
  await setZoom(1.2)
  await panTo(388, -118)
  await shoot('section', '（R3-b4c 验收 zoom 1.2：同步与互斥按树拆出章节子块，无聚合圆）')

  // 章节再分裂：zoom 3.0 对准 信号量（341×194，center (434,-259)，屏上 1023×582，
  // 短边 582 ≥ T(5)=520）——3.1~3.9 子块全浮现；逐级按树展开、仍无点。
  await setZoom(3.0)
  await panTo(434, -259)
  await shoot('chapter', '（zoom 3.0：信号量再分裂出 3.1~3.9 子块）')

  // 稀疏区高倍（1.9）：泰勒展开一带。**防泄漏语义**：原子节点门槛已挂最深
  // 容器层（94×1.9=179 < 580）→ 高 zoom 下稀疏区仍只见块、不见点、不见聚合圆。
  await setZoom(1.9)
  await panTo(-500, -300)
  await shoot('sector', '（稀疏区高倍：只见块，节点不泄漏）')

  // 原子视图：zoom 6.5 对准 信号量的应用（94 世界短边 ×6.5=611 ≥ 580 门槛）
  // → 最深容器层足够宽裕，原子知识点以点出现在叶子块内；aggregate=false
  // 彻底停用聚合——只有点，绝无「N 项」簇。
  await setZoom(6.5)
  await panTo(554, -260)
  await shoot('atomic', '（zoom 6.5：原子知识点出现在叶子块内，无聚合）')
} finally {
  await browser.close()
}
