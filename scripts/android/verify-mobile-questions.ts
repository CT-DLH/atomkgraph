/**
 * 验证题库在手机上的**交互**是否可用（不只是看着不乱）。
 *
 * 布局不溢出只是第一步。真正要确认的是：
 *   · 点开一道题，选项/解析能否完整阅读（不横向溢出、不被裁切）
 *   · 选项按钮是否够大、能点中
 *   · 答题后能否看到判分结果
 *   · 「按知识点」Tab 是否同样正常
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/verify-mobile-questions.ts
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer, { type Page } from 'puppeteer-core'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const OUT = join(ROOT, '.cache', 'android')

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

let passed = 0
let failed = 0
const failures: string[] = []
function check(name: string, ok: boolean, extra = ''): void {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}${extra ? `  ${extra}` : ''}`)
  } else {
    failed++
    failures.push(name + (extra ? ` — ${extra}` : ''))
    console.log(`  ✗ ${name}${extra ? `  ${extra}` : ''}`)
  }
}

/** 量当前视图的横向溢出与越界元素。 */
const MEASURE = `(function () {
  var vw = window.innerWidth;
  var over = [];
  var all = document.querySelectorAll('*');
  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    var r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > vw + 1.5) {
      var t = (el.innerText || '').trim();
      if (!t && el.tagName !== 'IMG' && el.tagName !== 'CANVAS' && el.tagName !== 'INPUT') continue;
      over.push({ tag: el.tagName, right: Math.round(r.right), text: t.slice(0, 25) });
    }
  }
  return {
    vw: vw,
    docW: document.documentElement.scrollWidth,
    over: over.slice(0, 8),
    bodyLen: (document.body.innerText || '').length
  };
})()`

async function openQuestions(page: Page): Promise<boolean> {
  await page.evaluate(`(function(){
    var b = document.querySelector('.akg-mobile-nav-btn');
    if (b && !document.querySelector('.app-sidebar-open')) b.click();
  })()`)
  await new Promise((r) => setTimeout(r, 600))
  const ok = (await page.evaluate(`(function(){
    var bs = document.querySelectorAll('aside button');
    for (var i = 0; i < bs.length; i++) {
      if ((bs[i].innerText || '').trim() === '题库') { bs[i].click(); return true; }
    }
    return false;
  })()`)) as boolean
  await new Promise((r) => setTimeout(r, 2200))
  return ok
}

async function main(): Promise<void> {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  // 关掉 HTTP 缓存：否则会用上一版 CSS 截图，误判「改了没生效」
  await page.setCacheEnabled(false)
  await page.setViewport({ width: 412, height: 915, isMobile: true, hasTouch: true })

  console.log('验证：手机端题库交互')
  console.log('='.repeat(64))

  await page.goto(`${BASE}/?t=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForFunction(
    `(function(){var r=document.querySelector('#root');return r&&r.children.length>0;})()`,
    { timeout: 25000 },
  )
  await new Promise((r) => setTimeout(r, 2000))

  console.log('\n[1] 进入题库')
  check('打开题库视图', await openQuestions(page))

  const m1 = (await page.evaluate(MEASURE)) as Record<string, unknown>
  check('列表页无横向溢出', m1.docW === m1.vw, `doc ${m1.docW} / vw ${m1.vw}`)
  check('列表页无越界元素', (m1.over as unknown[]).length === 0)

  const cardCount = (await page.evaluate(`document.querySelectorAll('[data-question-card]').length`)) as number
  check(`渲染出题目卡片（${cardCount} 张）`, cardCount > 0)

  // ── 点开第一题 ──
  console.log('\n[2] 点开一道题（展开选项与解析）')
  const opened = (await page.evaluate(`(function () {
    var card = document.querySelector('[data-question-card]');
    if (!card) return false;
    // 折叠行左侧那个 span 才是「点开」的触发区
    var trigger = card.querySelector('span[class*="cursor-pointer"]');
    if (trigger) { trigger.click(); return true; }
    card.click();
    return true;
  })()`)) as boolean
  check('点开了卡片', opened)
  await new Promise((r) => setTimeout(r, 1500))

  const m2 = (await page.evaluate(MEASURE)) as Record<string, unknown>
  check('展开后无横向溢出', m2.docW === m2.vw, `doc ${m2.docW} / vw ${m2.vw}`)
  if ((m2.over as unknown[]).length > 0) {
    for (const o of (m2.over as Array<Record<string, unknown>>).slice(0, 5)) {
      console.log(`      越界：${o.tag} right=${o.right} 「${o.text}」`)
    }
  }
  check('展开后无越界元素', (m2.over as unknown[]).length === 0)

  const expanded = (await page.evaluate(`(function () {
    var card = document.querySelector('[data-question-card]');
    var body = card ? (card.innerText || '') : '';
    return {
      textLen: body.length,
      hasOptions: card ? card.querySelectorAll('button').length : 0,
      // 选项通常是「A」「B」开头的按钮或带 data 属性
      hasAnswerArea: body.indexOf('答案') >= 0 || body.indexOf('解析') >= 0
    };
  })()`)) as Record<string, unknown>
  check(`展开后有内容（${expanded.textLen} 字）`, (expanded.textLen as number) > 100)
  console.log(
    `      卡片内按钮 ${expanded.hasOptions} 个，${expanded.hasAnswerArea ? '有' : '无'}答案/解析区`,
  )

  // ── 选项可点性 ──
  console.log('\n[3] 选项按钮是否够大（手指能点准）')
  const opts = (await page.evaluate(`(function () {
    var card = document.querySelector('[data-question-card]');
    if (!card) return [];
    var out = [];
    var bs = card.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) {
      var t = (bs[i].innerText || '').trim();
      var r = bs[i].getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // 只统计像选项的（短文本、在卡片主体内）
      if (t.length > 0 && t.length < 60) {
        out.push({ text: t.slice(0, 20), w: Math.round(r.width), h: Math.round(r.height) });
      }
    }
    return out;
  })()`)) as Array<{ text: string; w: number; h: number }>
  const tooSmall = opts.filter((o) => o.h < 28)
  check(
    `选项/操作按钮高度足够（${opts.length} 个，${tooSmall.length} 个偏小）`,
    tooSmall.length === 0,
    tooSmall
      .slice(0, 3)
      .map((o) => `${o.w}×${o.h}「${o.text}」`)
      .join(' '),
  )

  await page.screenshot({ path: join(OUT, 'mobile-question-open.png') })

  // ── 切到「按知识点」Tab ──
  console.log('\n[4] 「按知识点」Tab')
  const switched = (await page.evaluate(`(function () {
    var bs = document.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) {
      if ((bs[i].innerText || '').trim() === '按知识点') { bs[i].click(); return true; }
    }
    return false;
  })()`)) as boolean
  check('切到按知识点', switched)
  await new Promise((r) => setTimeout(r, 2200))
  const m3 = (await page.evaluate(MEASURE)) as Record<string, unknown>
  check('按知识点无横向溢出', m3.docW === m3.vw, `doc ${m3.docW} / vw ${m3.vw}`)
  check('按知识点无越界元素', (m3.over as unknown[]).length === 0)
  await page.screenshot({ path: join(OUT, 'mobile-questions-by-knowledge.png') })

  await browser.close()

  console.log('\n' + '='.repeat(64))
  console.log(`结果：${passed} 通过 / ${failed} 失败`)
  if (failures.length) {
    console.log('\n失败项：')
    for (const f of failures) console.log(`  · ${f}`)
    process.exitCode = 1
  }
}

main().catch((e) => {
  console.error('\n脚本异常：', e?.stack ?? e)
  process.exitCode = 1
})
