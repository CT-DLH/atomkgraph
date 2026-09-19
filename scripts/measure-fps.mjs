// 用无头 Chrome 实测渲染帧率（对应 Phase 0 - P1）
import puppeteer from 'puppeteer-core'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 3999
const sizes = [10000, 20000, 50000, 100000]
const results = []

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1600,900'],
})

try {
  for (const n of sizes) {
    const page = await browser.newPage()
    await page.setViewport({ width: 1600, height: 900 })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))

    await page.goto(`http://localhost:${PORT}/render-test.html#${n}`, {
      waitUntil: 'networkidle0',
      timeout: 60000,
    })

    // 等待数据加载并渲染若干秒后采样
    await new Promise((r) => setTimeout(r, 4000))

    const stats = await page.evaluate(() => {
      // 采集 2 秒内的 rAF 帧数
      return new Promise((resolve) => {
        let frames = 0
        const t0 = performance.now()
        function tick() {
          frames++
          const dt = performance.now() - t0
          if (dt >= 2000) {
            resolve({
              fps: Number((frames * 1000 / dt).toFixed(1)),
              hud: document.getElementById('hud')?.textContent || '',
            })
          } else {
            requestAnimationFrame(tick)
          }
        }
        requestAnimationFrame(tick)
      })
    })

    results.push({ nodes: n, ...stats, errors })
    console.log(`${n} 节点：${stats.fps} fps  | HUD: ${stats.hud}${errors.length ? '  错误:' + errors.join(';') : ''}`)
    await page.close()
  }
} finally {
  await browser.close()
}

const report = { tested_at: new Date().toISOString(), results }
const { writeFileSync, mkdirSync } = await import('node:fs')
mkdirSync('scripts/output', { recursive: true })
writeFileSync('scripts/output/fps-report.json', JSON.stringify(report, null, 2))
console.log('\n报告已写入 scripts/output/fps-report.json')
