/**
 * 验证题库顶部筛选面板的折叠行为。
 *
 * 要确认的四件事
 * ──────────────
 *   1. 窄屏默认**收起**（这就是「省半屏」的目的）
 *   2. 点「筛选」能展开，再点「收起筛选」能收回去
 *   3. 收起后仍能看见当前筛选条件摘要（否则用户不知道题为什么变少）
 *   4. 关键入口不能被折叠藏掉：Tab 切换、多选归卷、未关联提示条
 *
 * 第 4 条最容易出错 —— 第一版就把「多选归卷」和「未关联」收进了折叠区，
 * 那是散题归卷的唯一入口，收起来等于功能消失。
 *
 * 同时量一下折叠前后顶部占用的高度，确认真的省了空间。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/verify-question-panel.ts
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

/** 当前面板可见性与关键控件是否存在。 */
const STATE = `(function () {
  function vis(el) {
    if (!el) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  var panels = document.querySelectorAll('.akg-filter-panel');
  var panelVisible = false;
  for (var i = 0; i < panels.length; i++) if (vis(panels[i])) panelVisible = true;

  var toggle = document.querySelector('.akg-panel-toggle');
  var summary = document.querySelector('.akg-filter-summary');

  // 关键控件：按文字找
  function hasButtonText(t) {
    var bs = document.querySelectorAll('button');
    for (var j = 0; j < bs.length; j++) {
      if ((bs[j].innerText || '').trim().indexOf(t) >= 0 && vis(bs[j])) return true;
    }
    return false;
  }

  return {
    panelVisible: panelVisible,
    toggleText: toggle ? (toggle.innerText || '').trim() : null,
    toggleExists: toggle != null,
    summaryVisible: vis(summary),
    summaryText: summary ? (summary.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80) : '',
    hasTabPaper: hasButtonText('按卷'),
    hasTabKnowledge: hasButtonText('按知识点'),
    hasSelectMode: hasButtonText('多选归卷') || hasButtonText('取消多选'),
    hasUnlinked: hasButtonText('未关联'),
    // 顶部第一张题卡距离视口顶部的距离 —— 衡量「省了多少空间」
    firstCardTop: (function () {
      var c = document.querySelector('[data-question-card]');
      if (!c) return -1;
      return Math.round(c.getBoundingClientRect().top);
    })()
  };
})()`

async function main(): Promise<void> {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  // 必须关缓存：否则会用到上一版 CSS，白排查一轮（这坑踩过）
  await page.setCacheEnabled(false)
  await page.setViewport({ width: 412, height: 915, isMobile: true, hasTouch: true })

  console.log('验证：题库顶部筛选面板折叠')
  console.log('='.repeat(64))

  await page.goto(`${BASE}/?t=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForFunction(
    `(function(){var r=document.querySelector('#root');return r&&r.children.length>0;})()`,
    { timeout: 25000 },
  )
  await new Promise((r) => setTimeout(r, 2000))

  check('打开题库', await openQuestions(page))

  // ── 1. 窄屏默认收起 ──
  console.log('\n[1] 窄屏默认状态')
  const s1 = (await page.evaluate(STATE)) as Record<string, unknown>
  check('筛选面板默认为收起', s1.panelVisible === false, `panelVisible=${s1.panelVisible}`)
  check('折叠开关存在', s1.toggleExists === true, `文字「${s1.toggleText}」`)
  check('开关文字提示可展开', String(s1.toggleText).includes('筛选'))

  // ── 2. 关键入口没被藏掉 ──
  console.log('\n[2] 收起时关键入口仍可见')
  check('按卷 Tab 可见', s1.hasTabPaper === true)
  check('按知识点 Tab 可见', s1.hasTabKnowledge === true)
  check('多选归卷入口可见（散题归卷唯一入口）', s1.hasSelectMode === true)
  check('未关联提示条可见（异常提示不该藏）', s1.hasUnlinked === true)

  const collapsedTop = s1.firstCardTop as number
  console.log(`      收起时首张题卡距顶 ${collapsedTop}px`)

  // ── 3. 展开 ──
  console.log('\n[3] 点击展开')
  const opened = (await page.evaluate(`(function(){
    var b = document.querySelector('.akg-panel-toggle');
    if (!b) return false;
    b.click();
    return true;
  })()`)) as boolean
  check('点到了折叠开关', opened)
  await new Promise((r) => setTimeout(r, 900))

  const s2 = (await page.evaluate(STATE)) as Record<string, unknown>
  check('面板已展开', s2.panelVisible === true)
  check('开关变为「收起筛选」', String(s2.toggleText).includes('收起'))

  const expandedTop = s2.firstCardTop as number
  console.log(`      展开时首张题卡距顶 ${expandedTop}px`)
  check(
    `展开后题卡位置下移（多占 ${expandedTop - collapsedTop}px）`,
    expandedTop > collapsedTop,
  )
  // 折叠至少省 100px 才有意义（约等于一道题的高度）
  check(`折叠确实省出空间（${expandedTop - collapsedTop}px ≥ 100）`, expandedTop - collapsedTop >= 100)

  await page.screenshot({ path: join(OUT, 'mobile-questions-panel-open.png') })

  // ── 4. 展开后筛选条件生效 → 收起后显示摘要 ──
  console.log('\n[4] 设置筛选后收起，摘要应显示条件')
  // 勾一个层级 facet（基础/综合），制造「有筛选」的状态
  const toggled = (await page.evaluate(`(function () {
    var bs = document.querySelectorAll('.akg-filter-panel button');
    for (var i = 0; i < bs.length; i++) {
      var t = (bs[i].innerText || '').trim();
      if (t.indexOf('基础') === 0 && t.length < 20) { bs[i].click(); return t; }
    }
    return null;
  })()`)) as string | null
  check('勾选了一个层级筛选', toggled != null, toggled ?? '')
  await new Promise((r) => setTimeout(r, 1800))

  // 收起
  await page.evaluate(`(function(){
    var b = document.querySelector('.akg-panel-toggle');
    if (b) b.click();
  })()`)
  await new Promise((r) => setTimeout(r, 900))

  const s3 = (await page.evaluate(STATE)) as Record<string, unknown>
  check('已收回到折叠态', s3.panelVisible === false)
  check('摘要条出现', s3.summaryVisible === true)
  check(
    '摘要写出了筛选条件',
    String(s3.summaryText).length > 3,
    `「${s3.summaryText}」`,
  )

  await page.screenshot({ path: join(OUT, 'mobile-questions-panel-collapsed.png') })

  // ── 5. 摘要里的「清空」可复位 ──
  console.log('\n[5] 摘要里的「清空」')
  const cleared = (await page.evaluate(`(function () {
    var s = document.querySelector('.akg-filter-summary');
    if (!s) return false;
    var bs = s.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) {
      if ((bs[i].innerText || '').trim() === '清空') { bs[i].click(); return true; }
    }
    return false;
  })()`)) as boolean
  check('点到了清空', cleared)
  await new Promise((r) => setTimeout(r, 1800))
  const s4 = (await page.evaluate(STATE)) as Record<string, unknown>
  check('清空后摘要消失（无筛选条件）', s4.summaryVisible === false)

  // ── 6. 桌面端默认展开 ──
  console.log('\n[6] 桌面端应默认展开')
  const deskPage = await browser.newPage()
  await deskPage.setCacheEnabled(false)
  await deskPage.setViewport({ width: 1440, height: 900 })
  await deskPage.goto(`${BASE}/?t=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await deskPage.waitForFunction(
    `(function(){var r=document.querySelector('#root');return r&&r.children.length>0;})()`,
    { timeout: 25000 },
  )
  await new Promise((r) => setTimeout(r, 2000))
  await deskPage.evaluate(`(function(){
    var bs = document.querySelectorAll('aside button');
    for (var i = 0; i < bs.length; i++) {
      if ((bs[i].innerText || '').trim() === '题库') { bs[i].click(); return; }
    }
  })()`)
  await new Promise((r) => setTimeout(r, 2200))
  const sd = (await deskPage.evaluate(STATE)) as Record<string, unknown>
  check('桌面端默认展开', sd.panelVisible === true, `panelVisible=${sd.panelVisible}`)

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
