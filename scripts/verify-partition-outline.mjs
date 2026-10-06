// R3-b1 视觉验证：分区外框（凸包）+ 标题 是否真的画出来了。
// 做法：在 CanvasRenderingContext2D 上装「探针」，记录 draw 调用里的
//       填充色 / 描边色 / 文本，再对比不同 zoom 下的行为是否随连续插值变化。
// 用法：node scripts/verify-partition-outline.mjs（需 server:3939 + web:5173 已起）
import puppeteer from 'puppeteer-core'
import fs from 'node:fs'

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p))

if (!CHROME) {
  console.error('❌ 未找到 Chrome/Edge')
  process.exit(1)
}

const BASE = process.env.AKG_WEB ?? 'http://localhost:5173/'
const M = '.graph-canvas'
let pass = 0
let fail = 0
const check = (name, ok, extra) => {
  ok ? pass++ : fail++
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? ' -> ' + extra : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 探针：记录一次绘制里出现的分区轮廓特征
// 分区色固定 88,166,255，但 alpha 会随 zoom 连续变化，故只匹配 RGB 三元组。
const PROBE = `
(() => {
  if (window.__pkProbe) return
  const P = { fills: [], strokes: [], texts: [], hullPaths: 0, resets: 0 }
  window.__pkProbe = P
  const proto = CanvasRenderingContext2D.prototype
  const wrap = (name, hook) => {
    const orig = proto[name]
    proto[name] = function (...a) { const r = orig.apply(this, a); try { hook(this, a) } catch {} ; return r }
  }
  window.__pkReset = () => { P.fills.length = 0; P.strokes.length = 0; P.texts.length = 0; P.hullPaths = 0; P.resets++ }
  wrap('fill', (ctx) => { P.fills.push(String(ctx.fillStyle)) })
  wrap('stroke', (ctx) => { P.strokes.push(String(ctx.strokeStyle)) })
  wrap('fillText', (ctx, a) => { P.texts.push(String(a[0])) })
  // 分区轮廓用二次贝塞尔圆角多边形 → 统计 quadraticCurveTo 次数
  wrap('quadraticCurveTo', () => { P.hullPaths++ })
})()
`

// 是否含分区色（88,166,255）
const isPartitionColor = (s) => /88,\s*166,\s*255/.test(s)

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 900 })
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message))
  await page.evaluateOnNewDocument(PROBE)

  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await sleep(400)
  // 切到图谱视图
  await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button')]
    const b = btns.find((x) => /图谱/.test(x.textContent || ''))
    b && b.click()
  })
  await page.waitForSelector(M, { timeout: 10000 })
  await sleep(1200)
  console.log('[i] 已进入图谱视图')

  // 读取画布的 zoom（工具栏「缩放 0.60（domain）」）
  const getZoom = () =>
    page.evaluate(() => {
      const t = document.querySelector('.graph-toolbar')
      if (!t) return null
      const m = (t.textContent || '').match(/缩放\s*([\d.]+)/)
      return m ? Number(m[1]) : null
    })

  // 把画布调到指定 zoom：Ctrl+wheel（模拟触控板捏合）→ 缩放
  // 每步 factor = exp(-deltaY*0.01)，取 deltaY=±10 → 每步约 1.105 倍，避免过冲
  const canvasBox = async () => page.$eval(M, (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })
  let cdp = null
  const setZoom = async (target) => {
    if (!cdp) cdp = await page.target().createCDPSession()
    const box = await canvasBox()
    const cx = Math.round(box.x + box.w / 2)
    const cy = Math.round(box.y + box.h / 2)
    for (let i = 0; i < 80; i++) {
      const z = await getZoom()
      if (z == null) break
      const d = target - z
      if (Math.abs(d) <= Math.max(0.05, target * 0.18)) break
      // Ctrl 修饰（modifiers:2）→ onWheel 走缩放分支；deltaY<0 放大
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: d > 0 ? -10 : 10, modifiers: 2,
      })
      await sleep(35)
    }
    await sleep(300)
    return getZoom()
  }
  const snapshot = () =>
    page.evaluate(
      (isPk) => {
        const P = window.__pkProbe
        const pkFill = P.fills.filter((s) => new RegExp(isPk).test(s)).length
        const pkStroke = P.strokes.filter((s) => new RegExp(isPk).test(s)).length
        return {
          hullPaths: P.hullPaths,
          partitionFill: pkFill,
          partitionStroke: pkStroke,
          labelTexts: P.texts.slice(),
          totalFill: P.fills.length,
        }
      },
      '88,\\s*166,\\s*255',
    )

  // labelAlpha 由 zoom 连续决定：<0.3 → 0；0.3~1.5 渐显；>=1.5 → 1
  // 外框整块以 `labelAlpha > 0.02` 为门，因此只有 zoom>=0.3 才可见。
  // 说明：画布是 effect 驱动重绘（无 rAF 循环），只在 vp/data 变化时重画。
  // 步骤：① 先 setZoom 到目标（途中会经历多个中间帧，先不计）
  //       ② settle 后 reset 探针
  //       ③ 再打一次「1 单位」的极小缩放抖动 → 只此一帧被计入
  // 这样拿到的就是「目标 zoom 下」的纯净一帧。
  const measure = async (target) => {
    const z = await setZoom(target)
    await sleep(250)
    await page.evaluate(() => window.__pkReset())
    const box = await canvasBox()
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: Math.round(box.x + box.w / 2), y: Math.round(box.y + box.h / 2),
      deltaX: 0, deltaY: 1, modifiers: 2,
    })
    await sleep(300)
    const s = await snapshot()
    const z2 = await getZoom()
    return { z: z2 ?? z, ...s }
  }

  // ---------- [1] 极远（overview）：alpha=0 → 外框与标题都不画 ----------
  console.log('\n[1] overview zoom≈0.2：labelAlpha=0，外框不画')
  const a = await measure(0.2)
  check('zoom 处于 overview（<0.3）', a.z != null && a.z < 0.3, `zoom=${a.z}`)
  check('overview 下不画分区外框（alpha=0）', a.hullPaths === 0, `quadraticCurveTo x${a.hullPaths}`)
  check('overview 下不画分区标题', a.labelTexts.length === 0, `texts=${a.labelTexts.length}`)

  // ---------- [2] 中距（domain）：alpha 渐显 → 外框 + 标题出现 ----------
  console.log('\n[2] domain zoom≈0.9：labelAlpha≈0.5，外框 + 标题可见')
  const b = await measure(0.9)
  check('zoom 处于 domain（0.3~1.5）', b.z != null && b.z >= 0.3 && b.z < 1.5, `zoom=${b.z}`)
  check('画出了分区凸包轮廓（quadraticCurveTo）', b.hullPaths > 0, `quadraticCurveTo x${b.hullPaths}`)
  check('凸包被填充（88,166,255 淡蓝）', b.partitionFill > 0, `fill x${b.partitionFill}`)
  check('凸包被虚线描边', b.partitionStroke > 0, `stroke x${b.partitionStroke}`)
  check('画出了分区标题文本', b.labelTexts.length > 0, `texts=${JSON.stringify(b.labelTexts.slice(0, 6))}`)

  // ---------- [3] 近景（detail）：alpha=1 → 外框仍在，节点更大 ----------
  console.log('\n[3] detail zoom≈2.0：labelAlpha=1，外框仍可见')
  const c = await measure(2.0)
  check('zoom 处于 detail（>=1.5）', c.z != null && c.z >= 1.5, `zoom=${c.z}`)
  check('detail 下分区外框依然绘制（alpha=1）', c.hullPaths > 0, `quadraticCurveTo x${c.hullPaths}`)

  // ---------- [4] 连续性：alpha 随 zoom 单调不减 ----------
  console.log('\n[4] 连续性：外框可见度随 zoom 提升（0.2 → 0.9 → 2.0）')
  check(
    'overview 不可见 → domain 可见 → detail 可见（非硬切）',
    a.hullPaths === 0 && b.hullPaths > 0 && c.hullPaths > 0,
    `hull: ${a.hullPaths} / ${b.hullPaths} / ${c.hullPaths}`,
  )
  console.log(`  [i] zoom ${a.z} → ${b.z} → ${c.z}；hull ${a.hullPaths} → ${b.hullPaths} → ${c.hullPaths}`)

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  process.exitCode = fail === 0 ? 0 : 1
} finally {
  await browser.close()
}
