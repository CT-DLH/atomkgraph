/**
 * 验证题库「已作答题目换色」：
 *   1. 批量接口返回已作答 id 集合
 *   2. 题库里已作答卡片有 data-answered=1，且计算样式确实变色（不是只看截图）
 *   3. 未作答卡片没被染色
 *   4. 在卡片里提交一次作答后，该卡片立刻翻成已作答（onAnswered 回调）
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/verify-answered-color.ts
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
  await new Promise((r) => setTimeout(r, 2500))
  return ok
}

async function main(): Promise<void> {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  await page.setCacheEnabled(false) // 关键：否则拿到旧 CSS，误判「改了没生效」
  await page.setViewport({ width: 1366, height: 900 })

  console.log('验证：题库已作答题目换色')
  console.log('='.repeat(64))

  // 先导航（fetch 要在页面上下文里，about:blank 上相对路径解析不了）
  await page.goto(`${BASE}/?t=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForFunction(
    `(function(){var r=document.querySelector('#root');return r&&r.children.length>0;})()`,
    { timeout: 25000 },
  )
  await new Promise((r) => setTimeout(r, 1500))

  // [1] 接口
  const ids = (await page.evaluate(`(async function () {
    var r = await fetch('/api/quiz/attempted-questions');
    var j = await r.json();
    return Array.isArray(j) ? j : [];
  })()`)) as string[]
  check('批量接口返回已作答 id 数组', ids.length > 0, `${ids.length} 道`)
  const idSet = new Set(ids)

  // 进入题库
  check('打开题库视图', await openQuestions(page))

  // [2] 已作答卡片与样式
  const state = (await page.evaluate(`(function () {
    var rows = document.querySelectorAll('[data-question-row]');
    var answered = [], unanswered = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var box = row.querySelector('.akg-answered');
      var id = row.getAttribute('data-question-row');
      if (row.getAttribute('data-answered') === '1') {
        var cs = box ? getComputedStyle(box) : null;
        answered.push({
          id: id,
          hasBox: !!box,
          bg: cs ? cs.backgroundColor : '',
          borderLeft: cs ? cs.borderLeftWidth + ' ' + cs.borderLeftColor : '',
          hasBadge: (row.innerText || '').indexOf('已作答') >= 0
        });
      } else {
        unanswered.push({ id: id, hasBox: !!box });
      }
    }
    return { total: rows.length, answered: answered.slice(0, 6), unanswered: unanswered.slice(0, 3),
             answeredCount: answered.length, unansweredCount: unanswered.length };
  })()`)) as Record<string, unknown>

  check('渲染出题目卡片', (state.total as number) > 0, `${state.total} 张`)
  check('题库里出现已作答标记', (state.answeredCount as number) > 0, `${state.answeredCount} 张已作答`)
  const ans = state.answered as Array<Record<string, string | boolean>>
  if (ans.length) {
    check('已作答卡片带 .akg-answered 容器', ans.every((a) => a.hasBox))
    check('已作答卡片有「已作答」徽标', ans.every((a) => a.hasBadge))
    check(
      '已作答卡片计算样式有绿色左边框',
      ans.every((a) => String(a.borderLeft).includes('3px')),
      ans[0]?.borderLeft,
    )
    check(
      '已作答卡片 id 确实在接口集合里',
      ans.every((a) => idSet.has(String(a.id))),
      ans[0]?.id,
    )
  }
  const un = state.unanswered as Array<Record<string, string | boolean>>
  check('未作答卡片没有被染色', un.every((u) => u.hasBox === false))

  // 截图留档
  await page.screenshot({ path: join(OUT, 'answered-color-desktop.png'), fullPage: false })

  // [3] 答一道未作答的题 → 立刻变已作答
  // 找一张未作答、且折叠行能点开的卡片
  const target = (await page.evaluate(`(function () {
    var rows = document.querySelectorAll('[data-question-row]:not([data-answered="1"])');
    for (var i = 0; i < rows.length; i++) {
      var card = rows[i].querySelector('[data-question-card]');
      if (card && card.querySelector('span[class*="cursor-pointer"]')) {
        return rows[i].getAttribute('data-question-row');
      }
    }
    return null;
  })()`)) as string | null
  check('找到一张未作答的题用于实测', !!target, target ?? '')

  if (target) {
    // 展开
    await page.evaluate(`(function () {
      var row = document.querySelector('[data-question-row="${target}"]');
      var trigger = row && row.querySelector('span[class*="cursor-pointer"]');
      if (trigger) trigger.click();
    })()`)
    await new Promise((r) => setTimeout(r, 800))

    // 客观题：点一个选项按钮，再点「批改」
    const submitted = (await page.evaluate(`(function () {
      var row = document.querySelector('[data-question-row="${target}"]');
      if (!row) return { ok:false, why:'no row' };
      var bs = row.querySelectorAll('button');
      var option = null, submit = null;
      for (var j = 0; j < bs.length; j++) {
        var t = (bs[j].innerText || '').trim();
        if (!option && t.charAt(0) === 'A' && t.length > 1) option = bs[j];
        if (t === '批改') submit = bs[j];
      }
      if (!option) return { ok:false, why:'no option button' };
      if (!submit) return { ok:false, why:'no 批改 button' };
      option.click();
      return { ok:true, opt:(option.innerText||'').trim().slice(0,10), phase:'option' };
    })()`)) as Record<string, string | boolean>
    console.log(`      选项探测：${JSON.stringify(submitted)}`)
    await new Promise((r) => setTimeout(r, 300))
    const sub2 = (await page.evaluate(`(function () {
      var row = document.querySelector('[data-question-row="${target}"]');
      var bs = row.querySelectorAll('button');
      for (var j = 0; j < bs.length; j++) if ((bs[j].innerText||'').trim() === '批改') { bs[j].click(); return {ok:true}; }
      return {ok:false};
    })()`)) as Record<string, string | boolean>
    console.log(`      批改探测：${JSON.stringify(sub2)}`)
    await new Promise((r) => setTimeout(r, 2000))

    const flipped = (await page.evaluate(`(function () {
      var row = document.querySelector('[data-question-row="${target}"]');
      return row ? row.getAttribute('data-answered') === '1' : false;
    })()`)) as boolean
    check('作答后卡片立刻翻成已作答', flipped)
  }

  await browser.close()
  console.log('\n' + '='.repeat(64))
  console.log(`通过 ${passed} / 失败 ${failed}`)
  if (failures.length) {
    console.log('失败项：')
    for (const f of failures) console.log('  - ' + f)
  }
  process.exit(failed > 0 ? 1 : 0)
}

void main()
