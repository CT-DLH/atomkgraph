/**
 * 定位移动端视口下的横向溢出源。
 *
 * 为什么单独做这一步：APK 是 WebView 套壳，如果 web 前端在窄屏下溢出，
 * 用户只能左右拖拽才能看全内容——这是套壳方案最常见的翻车点。
 * 需要精确找出「谁比视口宽」，而不是笼统地把 overflow 藏起来。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/probe-overflow.ts
 */
import { existsSync } from 'node:fs'
import puppeteer from 'puppeteer-core'

const BASE = process.env.AKG_BASE ?? 'http://127.0.0.1:3939'
const PATH = process.env.AKG_PATH ?? '/'

function findBrowser(): string {
  const c = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  for (const p of c) if (existsSync(p)) return p
  throw new Error('找不到 Chrome/Edge')
}

async function main() {
  const b = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const p = await b.newPage()
  await p.setViewport({ width: 412, height: 915, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await p.goto(BASE + PATH, { waitUntil: 'networkidle2', timeout: 45000 })
  // 等 React 渲染完成（图表/树可能异步挂载）
  await new Promise((r) => setTimeout(r, 2500))

  const info = await p.evaluate(() => {
    const vw = document.documentElement.clientWidth
    type Row = { tag: string; cls: string; id: string; w: number; left: number; depth: number; text: string }
    const rows: Row[] = []
    const walk = (el: Element, depth: number) => {
      if (depth > 8) return
      const r = el.getBoundingClientRect()
      // 只收「本身比视口宽」的元素，父容器溢出不算新问题
      if (r.width > vw + 2) {
        rows.push({
          tag: el.tagName.toLowerCase(),
          cls: el.className && typeof el.className === 'string' ? el.className.slice(0, 100) : '',
          id: (el as HTMLElement).id || '',
          w: Math.round(r.width),
          left: Math.round(r.left),
          depth,
          text: (el.textContent || '').trim().slice(0, 40),
        })
      }
      for (const c of Array.from(el.children)) walk(c, depth + 1)
    }
    walk(document.body, 0)

    // 顺便量一下最外层的布局结构，判断是不是「侧栏 + 详情」被硬挤
    const root = document.querySelector('#root')
    const rootKids = root
      ? Array.from(root.children).map((c) => {
          const r = c.getBoundingClientRect()
          return {
            tag: c.tagName.toLowerCase(),
            cls: c.className && typeof c.className === 'string' ? c.className.slice(0, 80) : '',
            w: Math.round(r.width),
          }
        })
      : []

    return {
      vw,
      docScrollW: document.documentElement.scrollWidth,
      bodyScrollW: document.body.scrollWidth,
      offenders: rows.slice(0, 20),
      rootKids,
    }
  })

  console.log(`视口宽 ${info.vw}，文档 scrollWidth ${info.docScrollW}，溢出 ${info.docScrollW - info.vw}px\n`)

  console.log('#root 直接子元素：')
  for (const k of info.rootKids) console.log(`  <${k.tag}> w=${k.w}  .${k.cls}`)

  console.log('\n比视口宽的元素（按出现顺序）：')
  if (info.offenders.length === 0) {
    console.log('  无')
  } else {
    for (const o of info.offenders) {
      console.log(
        `  ${'  '.repeat(o.depth)}<${o.tag}${o.id ? '#' + o.id : ''}> w=${o.w} left=${o.left}  .${o.cls}`,
      )
      if (o.text) console.log(`  ${'  '.repeat(o.depth)}  「${o.text}」`)
    }
  }

  await b.close()
}

main().catch((e) => {
  console.error(e?.stack ?? e)
  process.exitCode = 1
})
