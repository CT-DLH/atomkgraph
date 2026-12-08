/**
 * 手机端各视图截图巡检。
 *
 * 为什么要先截图再动手
 * ──────────────────
 * 「没适配」是个笼统的感受，具体坏在哪儿必须眼见为实：
 * 可能是被裁切、可能是横向溢出、可能是控件挤成两行、也可能根本点不到。
 * 先截一张，才能针对真正的问题改，而不是凭猜重写一遍样式。
 *
 * 巡检的视图：题库（重点）、知识点详情、仪表盘、复习、设置、标签。
 * 每个视图都报告：横向溢出量、视口外元素、关键控件是否可点。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/probe-mobile-views.ts
 * 前置：后端在 0.0.0.0:3939 运行
 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer, { type Page } from 'puppeteer-core'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const OUT = join(ROOT, '.cache', 'android')
mkdirSync(OUT, { recursive: true })

const PORT = Number(process.env.PORT ?? 3939)
const BASE = `http://127.0.0.1:${PORT}`

function findBrowser(): string {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  for (const p of candidates) if (existsSync(p)) return p
  throw new Error('找不到 Chrome/Edge')
}

const VIEWS: Array<{ key: string; label: string }> = [
  { key: '题库', label: 'questions' },
  { key: '仪表盘', label: 'dashboard' },
  { key: '复习', label: 'review' },
  { key: '标签', label: 'tags' },
  { key: '设置', label: 'settings' },
]

/** 切到某个视图（通过侧栏按钮文字）。 */
async function switchView(page: Page, label: string): Promise<boolean> {
  const ok = (await page.evaluate(`(function () {
    var want = ${JSON.stringify(label)};
    var bs = document.querySelectorAll('aside button');
    for (var i = 0; i < bs.length; i++) {
      if ((bs[i].innerText || '').trim() === want) { bs[i].click(); return true; }
    }
    return false;
  })()`)) as boolean
  await new Promise((r) => setTimeout(r, 2200))
  return ok
}

/**
 * 量出这个视图的布局问题。
 *
 * 判据只挑「真的影响使用」的：
 *   · 文档横向溢出 —— 用户被迫左右拖动
 *   · 元素右边界超出视口 —— 内容被切掉
 *   · 可见文字太窄 —— 挤成竖排
 *   · 关键按钮小于 24px —— 手指点不准
 */
const INSPECT = `(function () {
  var vw = window.innerWidth;
  var docW = document.documentElement.scrollWidth;

  // 超出视口右边缘的元素（取最外层那些，避免把子元素重复报一遍）
  var over = [];
  var all = document.querySelectorAll('*');
  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    var r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > vw + 1.5) {
      // 只报「有实际内容」的，跳过纯装饰容器
      var t = (el.innerText || '').trim();
      var tag = el.tagName;
      if (!t && tag !== 'IMG' && tag !== 'CANVAS' && tag !== 'INPUT' && tag !== 'SVG') continue;
      over.push({
        tag: tag,
        cls: (el.className || '').toString().slice(0, 45),
        right: Math.round(r.right),
        w: Math.round(r.width),
        text: t.slice(0, 30)
      });
    }
  }
  // 只保留最外层 12 个
  over = over.slice(0, 12);

  // 过窄的可见文本容器（中文被挤成竖排）
  var narrow = [];
  var spans = document.querySelectorAll('span, div, td, th, button');
  for (var j = 0; j < spans.length; j++) {
    var e2 = spans[j];
    var r2 = e2.getBoundingClientRect();
    var txt = (e2.innerText || '').trim();
    if (txt.length < 3 || r2.height === 0) continue;
    if (r2.width > 0 && r2.width < 30 && txt.length > 3) {
      narrow.push({ w: Math.round(r2.width), text: txt.slice(0, 20) });
    }
  }
  narrow = narrow.slice(0, 8);

  // 过小的可点元素
  var tiny = [];
  var clickables = document.querySelectorAll('button, [role="button"], select, input[type="checkbox"]');
  for (var k = 0; k < clickables.length; k++) {
    var e3 = clickables[k];
    var r3 = e3.getBoundingClientRect();
    if (r3.width === 0 || r3.height === 0) continue;
    if (r3.width < 24 || r3.height < 24) {
      tiny.push({
        w: Math.round(r3.width), h: Math.round(r3.height),
        text: (e3.innerText || e3.type || '').trim().slice(0, 16)
      });
    }
  }
  tiny = tiny.slice(0, 10);

  return {
    vw: vw,
    docW: docW,
    overflowPx: docW - vw,
    elementsBeyond: over,
    narrowTexts: narrow,
    tinyTargets: tiny,
    bodyLen: (document.body.innerText || '').length
  };
})()`

async function main(): Promise<void> {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 412, height: 915, isMobile: true, hasTouch: true })

  console.log('手机端视图巡检（412×915）')
  console.log('='.repeat(66))

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForFunction(
    `(function(){var r=document.querySelector('#root');return r&&r.children.length>0;})()`,
    { timeout: 25000 },
  )
  await new Promise((r) => setTimeout(r, 2500))

  // 侧栏在窄屏是浮层：先打开，才能点视图切换
  await page.evaluate(`(function(){
    var b = document.querySelector('.akg-mobile-nav-btn');
    if (b) b.click();
  })()`)
  await new Promise((r) => setTimeout(r, 700))

  for (const v of VIEWS) {
    const switched = await switchView(page, v.key)
    if (!switched) {
      console.log(`\n[${v.label}] ✗ 找不到「${v.key}」按钮`)
      continue
    }
    // 切视图后侧栏可能自动收起，重新打开下一轮需要
    const info = (await page.evaluate(INSPECT)) as Record<string, unknown>
    console.log(`\n[${v.label}] 文档宽 ${info.docW} / 视口 ${info.vw}，横向溢出 ${info.overflowPx}px`)

    const beyond = info.elementsBeyond as Array<Record<string, unknown>>
    if (beyond.length > 0) {
      console.log(`  ⚠ ${beyond.length} 个元素超出右边界：`)
      for (const b of beyond.slice(0, 6)) {
        console.log(`      ${b.tag} .${String(b.cls).slice(0, 30)} right=${b.right} w=${b.w} 「${b.text}」`)
      }
    } else {
      console.log('  ✓ 没有元素超出右边界')
    }

    const narrow = info.narrowTexts as Array<Record<string, unknown>>
    if (narrow.length > 0) {
      console.log(`  ⚠ ${narrow.length} 处文字过窄（可能竖排）：`)
      for (const n of narrow.slice(0, 5)) console.log(`      w=${n.w} 「${n.text}」`)
    }

    const tiny = info.tinyTargets as Array<Record<string, unknown>>
    if (tiny.length > 0) {
      console.log(`  ⚠ ${tiny.length} 个可点元素偏小（<24px）：`)
      for (const t of tiny.slice(0, 5)) console.log(`      ${t.w}×${t.h} 「${t.text}」`)
    }

    await page.screenshot({ path: join(OUT, `mobile-${v.label}.png`) })

    // 下一轮要重新打开侧栏（切视图会自动收起）
    await page.evaluate(`(function(){
      var b = document.querySelector('.akg-mobile-nav-btn');
      if (b && !document.querySelector('.app-sidebar-open')) b.click();
    })()`)
    await new Promise((r) => setTimeout(r, 600))
  }

  await browser.close()
  console.log(`\n截图已存：${OUT}`)
}

main().catch((e) => {
  console.error('\n脚本异常：', e?.stack ?? e)
  process.exitCode = 1
})
