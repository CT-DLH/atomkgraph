// R3-b2 视觉截图：domain 缩放下拍分区领土，肉眼确认互不重叠、允许接壤。
// 用法：node scripts/shot-territory.mjs（需 web:5173 已起）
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
    const btns = [...document.querySelectorAll('button')]
    const b = btns.find((x) => /图谱/.test(x.textContent || ''))
    b && b.click()
  })
  await page.waitForSelector(M, { timeout: 10000 })
  await sleep(1200)

  const getZoom = () =>
    page.evaluate(() => {
      const t = document.querySelector('.graph-toolbar')
      if (!t) return null
      const m = (t.textContent || '').match(/缩放\s*([\d.]+)/)
      return m ? Number(m[1]) : null
    })
  const canvasBox = async () =>
    page.$eval(M, (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })
  const cdp = await page.target().createCDPSession()
  const setZoom = async (target) => {
    const box = await canvasBox()
    const cx = Math.round(box.x + box.w / 2)
    const cy = Math.round(box.y + box.h / 2)
    for (let i = 0; i < 80; i++) {
      const z = await getZoom()
      if (z == null) break
      const d = target - z
      if (Math.abs(d) <= Math.max(0.05, target * 0.18)) break
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: d > 0 ? -10 : 10, modifiers: 2,
      })
      await sleep(35)
    }
    await sleep(400)
  }

  await setZoom(0.85)
  console.log('[i] zoom =', await getZoom(), '（层 1：顶层分区）')
  const box = await canvasBox()
  await page.screenshot({ path: 'scripts/_shot-territory-l1.png', clip: { x: box.x, y: box.y, width: box.w, height: box.h } })
  console.log('[i] saved scripts/_shot-territory-l1.png')

  await setZoom(1.45)
  console.log('[i] zoom =', await getZoom(), '（层 1+2：子分支浮现）')
  const box2 = await canvasBox()
  await page.screenshot({ path: 'scripts/_shot-territory-l2.png', clip: { x: box2.x, y: box2.y, width: box2.w, height: box2.h } })
  console.log('[i] saved scripts/_shot-territory-l2.png')

  await setZoom(2.6)
  console.log('[i] zoom =', await getZoom(), '（层 3/4：更细分）')
  const box3 = await canvasBox()
  await page.screenshot({ path: 'scripts/_shot-territory-l34.png', clip: { x: box3.x, y: box3.y, width: box3.w, height: box3.h } })
  console.log('[i] saved scripts/_shot-territory-l34.png')
} finally {
  await browser.close()
}
