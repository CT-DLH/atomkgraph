// R61 题库视图截图（给人看效果；也可用于回归时目视对比）。
// 跑法：node scripts/shot-r61-library.mjs
import puppeteer from 'puppeteer-core'
import fs from 'node:fs'
import { mkdirSync } from 'node:fs'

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

const WEB = process.env.AKG_WEB ?? 'http://localhost:5173/'
const OUT = process.env.AKG_OUT ?? '.cache/shots'
mkdirSync(OUT, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage()
await page.setViewport({ width: 1600, height: 1000 })
// 固定浅色主题，截图可比
await page.goto(WEB, { waitUntil: 'networkidle2', timeout: 30000 })
await page.evaluate(() => {
  document.documentElement.setAttribute('data-theme', 'light')
})
await sleep(1500)

const shots = [
  ['r61-library-paper.png', `${WEB}?view=questions&scope=all`],
  ['r61-library-math.png', `${WEB}?view=questions&scope=kn_1057de1cb65242f4`],
]
for (const [name, url] of shots) {
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(3000)
  await page.screenshot({ path: `${OUT}/${name}` })
  console.log(`已保存 ${OUT}/${name}`)
}

// 按知识点 Tab（在页面上点一下）
await page.goto(`${WEB}?view=questions`, { waitUntil: 'networkidle2', timeout: 30000 })
await sleep(2500)
await page.evaluate(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '按知识点')
  btn?.click()
})
await sleep(3000)
await page.screenshot({ path: `${OUT}/r61-library-by-knowledge.png` })
console.log(`已保存 ${OUT}/r61-library-by-knowledge.png`)

await browser.close()
