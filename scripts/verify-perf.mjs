// 性能真机验证：针对用户反馈「拖动卡顿 + 缩放时节点闪烁跳动」的修复效果。
//   [1] 拖动帧率（detail zoom≈2.2，领土绘制最重的场景）
//   [2] 同档缩放稳定性：zoom 在一个 clusterZoomBand 档内连续变化时，
//       核心区簇的世界坐标签名（csig）必须逐位不变——不再逐帧重排桶。
//   [3] 跨档缩放：跨过档边界时簇集合只在两侧各自稳定、且两侧不同（恰好重排一次）。
//   [4] 领土路径点约束：稀疏化后每帧投影的领土路径点数应有界（对比原始顶点数）。
// 运行：node scripts/verify-perf.mjs   （需 vite:5173 已起）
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

// clusterZoomBand 同款分档：bandIdx = round(ln z / ln 1.12)
const LOG_STEP = Math.log(1.12)
const bandIdx = (z) => Math.round(Math.log(Math.max(0.05, z)) / LOG_STEP)

const results = []
const check = (ok, msg, detail = '') => {
  results.push(!!ok)
  console.log(`${ok ? '✅' : '❌'} ${msg}${detail ? '  -> ' + detail : ''}`)
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1200, height: 800 })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await sleep(400)
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => /图谱/.test(x.textContent || ''))
    b && b.click()
  })
  await page.waitForSelector(M, { timeout: 10000 })
  await sleep(1500)

  const cdp = await page.target().createCDPSession()
  const canvasBox = async () =>
    page.$eval(M, (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })
  const frame = () => page.evaluate(() => window.__akgFrame ?? null)

  // 精确调zoom：每 tick 的对数步长自适应（远跳大步、近调细步），以光标为锚点 Ctrl+wheel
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
        modifiers: 2, // Ctrl
      })
      await sleep(28)
    }
    await sleep(300)
  }

  // 逐帧采样器：页面内 rAF 循环读取 __akgFrame
  const startRec = () =>
    page.evaluate(() => {
      window.__rec = []
      window.__recStop = false
      const loop = () => {
        const f = window.__akgFrame
        if (f)
          window.__rec.push({
            t: performance.now(),
            zoom: f.zoom,
            units: f.units,
            clusters: f.clusters,
            csig: f.csig,
            terrPts: f.terrPts,
            terrRaw: f.terrRaw,
          })
        if (!window.__recStop) requestAnimationFrame(loop)
      }
      requestAnimationFrame(loop)
    })
  const stopRec = () => page.evaluate(() => { window.__recStop = true })
  const takeRec = () => page.evaluate(() => window.__rec)

  // ---- [1] 拖动帧率（zoom 2.2 detail，领土最重场景）----
  await setZoom(2.2)
  const zf = await frame()
  console.log(`[i] 已就位 zoom=${zf ? zf.zoom.toFixed(3) : '?'}，开始拖动测帧`)
  await startRec()
  const box = await canvasBox()
  const cx0 = Math.round(box.x + box.w / 2)
  const cy0 = Math.round(box.y + box.h / 2)
  const t0 = await page.evaluate(() => performance.now())
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx0, y: cy0, button: 'left', clickCount: 1, buttons: 1 })
  let lx = cx0
  let ly = cy0
  for (let i = 1; i <= 60; i++) {
    lx = cx0 + Math.round(160 * Math.sin((i / 60) * Math.PI * 2))
    ly = cy0 + Math.round(100 * Math.sin((i / 60) * Math.PI * 4))
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: lx, y: ly, buttons: 1 })
    await sleep(22)
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: lx, y: ly, button: 'left', clickCount: 1 })
  const t1 = await page.evaluate(() => performance.now())
  await sleep(200)
  await stopRec()
  const dragAll = await takeRec()
  const drag = dragAll.filter((s) => s.t >= t0 && s.t <= t1)
  if (drag.length >= 5) {
    const dur = (drag[drag.length - 1].t - drag[0].t) / 1000
    const fps = (drag.length - 1) / dur
    let maxGap = 0
    for (let i = 1; i < drag.length; i++) maxGap = Math.max(maxGap, drag[i].t - drag[i - 1].t)
    check(fps >= 24, '[1] 拖动帧率 ≥ 24fps（detail 领土全开）', `${fps.toFixed(1)} fps`)
    check(maxGap < 250, '[1b] 无 >250ms 卡死帧', `最大帧间隔 ${Math.round(maxGap)}ms`)
    const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length
    const tp = avg(drag.map((s) => s.terrPts))
    const tr = avg(drag.map((s) => s.terrRaw))
    console.log(`[i] 拖动期间领土路径点：屏幕点均值 ${Math.round(tp)} / 原始顶点均值 ${Math.round(tr)}（比 ${(tr > 0 ? tp / tr : 0).toFixed(2)}）`)
  } else {
    check(false, '[1] 拖动期间采样到足够帧', `仅 ${drag.length} 帧`)
  }

  // ---- [2] 同档缩放稳定性（band -6：0.49 ↔ 0.53，档边界 0.479/0.536）----
  await setZoom(0.51)
  await startRec()
  await setZoom(0.53) // 上扫
  await setZoom(0.49) // 下扫
  await sleep(150)
  await stopRec()
  const rec2 = await takeRec()
  const b6 = rec2.filter((s) => bandIdx(s.zoom) === -6)
  check(b6.length >= 10, '[2] 档内扫掠采样充足', `${b6.length} 帧`)
  if (b6.length >= 10) {
    const sigs = new Set(b6.map((s) => s.csig))
    const cls = new Set(b6.map((s) => s.clusters))
    const zmin = Math.min(...b6.map((s) => s.zoom))
    const zmax = Math.max(...b6.map((s) => s.zoom))
    check(
      sigs.size === 1 && cls.size === 1,
      '[2] 同档缩放核心区簇集合逐位不变（不再逐帧生灭/跳位）',
      `csig 变体 ${sigs.size} 个、簇数变体 ${cls.size} 个，跨 ${b6.length} 帧（zoom ${zmin.toFixed(3)}→${zmax.toFixed(3)}）`,
    )
  }

  // ---- [3] 跨档缩放（-5 档 0.582 → -4 档 0.626，边界 0.6005，恰好跨一次）----
  await setZoom(0.582)
  await startRec()
  await setZoom(0.626)
  await sleep(150)
  await stopRec()
  const rec3 = await takeRec()
  const b5 = rec3.filter((s) => bandIdx(s.zoom) === -5)
  const b4 = rec3.filter((s) => bandIdx(s.zoom) === -4)
  check(b5.length >= 6 && b4.length >= 6, '[3] 跨档扫掠两侧采样充足', `-5 档 ${b5.length} 帧 / -4 档 ${b4.length} 帧`)
  if (b5.length >= 6 && b4.length >= 6) {
    const sig5 = new Set(b5.map((s) => s.csig))
    const sig4 = new Set(b4.map((s) => s.csig))
    check(sig5.size === 1, '[3a] 跨档前簇集合稳定', `csig 变体 ${sig5.size} 个 / ${b5.length} 帧`)
    check(sig4.size === 1, '[3b] 跨档后簇集合稳定', `csig 变体 ${sig4.size} 个 / ${b4.length} 帧`)
    check(b5[0].csig !== b4[0].csig, '[3c] 跨档恰好重排一次（网格确实换档）')
  }

  // ---- [4] 领土路径点约束（用拖动段数据）----
  if (drag.length >= 5) {
    const tpMax = Math.max(...drag.map((s) => s.terrPts))
    check(tpMax <= 30000, '[4] 每帧领土路径点有界', `峰值 ${tpMax}`)
  }

  if (errors.length) console.log('[!] 页面运行时错误：', errors.join(' | '))
  check(errors.length === 0, '[5] 页面无运行时错误')
} finally {
  await browser.close()
}

const failed = results.filter((x) => !x).length
console.log('')
console.log(failed === 0 ? `✅ 性能真机验证全部通过（${results.length}/${results.length}）` : `❌ ${failed}/${results.length} 项失败`)
process.exit(failed === 0 ? 0 : 1)
