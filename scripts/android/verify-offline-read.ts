/**
 * 核心链路验证：离线 → 点开知识点 → 看到正文。
 *
 * 上一轮失败的原因值得记下来（这是窄屏测试的通用陷阱）：
 * 测试在「设置页」完成同步后，窄屏下侧栏是**浮层且已关闭**，
 * 所以 `document.querySelectorAll('aside button')` 点不到任何条目 ——
 * 不是功能坏了，是没点对地方。
 *
 * 本脚本的做法：
 *   1. 在线时先记下目标知识点的 id 与标题
 *   2. 断网
 *   3. 通过 URL 直达 + 展开浮层两条路都验证
 *   4. 断言详情区出现该标题与正文
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/verify-offline-read.ts
 */
import { existsSync } from 'node:fs'
import puppeteer, { type Page } from 'puppeteer-core'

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

/** 页面里是否存在离线提示条（证明离线状态被正确识别）。 */
const HAS_OFFLINE_BANNER = `(function () {
  return document.querySelector('.akg-offline-banner') != null;
})()`

/** 展开窄屏侧栏浮层。 */
async function openSidebar(page: Page): Promise<boolean> {
  return (await page.evaluate(`(function () {
    var btn = document.querySelector('.akg-mobile-nav-btn');
    if (!btn) return false;
    btn.click();
    return true;
  })()`)) as boolean
}

async function main(): Promise<void> {
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 412, height: 915, isMobile: true, hasTouch: true })

  console.log('核心链路：离线 → 点开知识点 → 看到正文')
  console.log('='.repeat(64))

  // ── 1. 在线同步（用页面自己的 req 顺带把详情键也写进缓存） ──
  console.log('\n[1] 在线准备')
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForFunction(
    `(function(){var r=document.querySelector('#root');return r&&r.children.length>0;})()`,
    { timeout: 25000 },
  )

  // 走产品 UI 同步
  await page.evaluate(`(function () {
    var els = document.querySelectorAll('button, a, [role="tab"], li');
    for (var i = 0; i < els.length; i++) {
      var t = (els[i].innerText || '').trim();
      if (t === '设置') { els[i].click(); return; }
    }
  })()`)
  await new Promise((r) => setTimeout(r, 1000))
  await page.evaluate(`(function () {
    var els = document.querySelectorAll('button');
    for (var i = 0; i < els.length; i++) {
      if ((els[i].innerText || '').indexOf('下载全部') >= 0) { els[i].click(); return; }
    }
  })()`)
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500))
    const ready = (await page.evaluate(`(function () {
      var els = document.querySelectorAll('button');
      for (var j = 0; j < els.length; j++) {
        if ((els[j].innerText || '').indexOf('下载全部') >= 0) return true;
      }
      return false;
    })()`)) as boolean
    if (ready) break
  }
  const cachedCount = (await page.evaluate(`(async function () {
    var db = await new Promise(function (resolve, reject) {
      var r = indexedDB.open('akg-offline', 1);
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
    });
    var keys = await new Promise(function (resolve) {
      var tx = db.transaction('http', 'readonly');
      var rq = tx.objectStore('http').getAllKeys();
      rq.onsuccess = function () { resolve(rq.result || []); };
    });
    db.close();
    return keys;
  })()`)) as string[]
  check(`全量同步完成（${cachedCount.length} 个键）`, cachedCount.length >= 5)

  // 找一个**侧栏里当前可见**的知识点。
  //
  // 结构（探针实测）：树节点是 `div.flex.items-center` 行，
  // 标题在它的子元素 `span.flex-1.cursor-pointer` 里，文本形如「▸极限未审」。
  // 所以：
  //   · 点击必须点那个 span（或它所在的 div 行），点 button 没用
  //   · 匹配用「包含」而不是相等，因为行里混着箭头与状态
  //   · 树默认只展开顶层，深层节点是折叠的、点不到 —— 必须从**当前可见**的里面挑
  await openSidebar(page)
  await new Promise((r) => setTimeout(r, 1200))

  const target = (await page.evaluate(`(async function () {
    // 挑一个「标题短、正文长」的可见节点：顶层容器（如「数学」）正文往往很短，
    // 用它测试会得到「正文只有 50 字」这种误导性结果 —— 那不是 bug。
    // 所以先从缓存里查每个候选的正文长度，取第一个正文 > 300 字的。
    var db = await new Promise(function (res, rej) {
      var r = indexedDB.open('akg-offline', 1);
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
    var all = await new Promise(function (res) {
      var tx = db.transaction('http', 'readonly');
      var rq = tx.objectStore('http').get('/api/knowledge');
      rq.onsuccess = function () { res(rq.result ? rq.result.text : null); };
    });
    db.close();
    if (!all) return null;
    var ks = JSON.parse(all);
    var byTitle = {};
    for (var i = 0; i < ks.length; i++) {
      var t = ks[i].title, c = ks[i].content || '';
      if (t && c.length > 300) byTitle[t] = { len: c.length, id: ks[i].knowledge_id };
    }
    var spans = document.querySelectorAll('aside span.flex-1.cursor-pointer');
    for (var j = 0; j < spans.length; j++) {
      var tt = (spans[j].textContent || '').trim();
      if (byTitle[tt]) return { title: tt, contentLen: byTitle[tt].len, id: byTitle[tt].id };
    }
    return null;
  })()`)) as { title: string; contentLen: number; id: string } | null

  if (!target) {
    console.log('  ✗ 侧栏里找不到「正文足够长」的可见节点')
    await browser.close()
    process.exitCode = 1
    return
  }
  console.log(`  目标：「${target.title}」（正文 ${target.contentLen} 字，${target.id}）`)

  // 在线时点开一次，让详情键进入缓存（真实用户也是这么用的）
  await page.evaluate(`(function () {
    var want = ${JSON.stringify(target.title)};
    var spans = document.querySelectorAll('aside span.flex-1.cursor-pointer');
    for (var i = 0; i < spans.length; i++) {
      if ((spans[i].textContent || '').trim() === want) { spans[i].click(); return; }
    }
  })()`)
  await new Promise((r) => setTimeout(r, 2500))

  // ── 2. 断网 ──
  console.log('\n[2] 断网')
  await page.setOfflineMode(true)

  // 断网后重新导航
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 20000 })
  await new Promise((r) => setTimeout(r, 4000))

  // 关键：切回树视图。
  //
  // UI 状态（含 mode）持久化在 localStorage 的 `akg-ui-state` 里，
  // 而刚才为了点「下载全部」进过设置页 —— 重载后页面会**回到设置页**。
  // 此时点侧栏的知识点不会切视图，详情区自然不显示。
  // 第一次跑测试就栽在这儿：功能是好的，是测试忘了切视图。
  const switched = (await page.evaluate(`(function () {
    var els = document.querySelectorAll('button');
    for (var i = 0; i < els.length; i++) {
      if ((els[i].innerText || '').trim() === '树视图') { els[i].click(); return true; }
    }
    return false;
  })()`)) as boolean
  check('切回树视图', switched)
  await new Promise((r) => setTimeout(r, 1500))

  const banner = (await page.evaluate(HAS_OFFLINE_BANNER)) as boolean
  check('出现离线提示条', banner)

  const sidebarText = (await page.evaluate(`(function () {
    var a = document.querySelector('aside');
    return a ? (a.innerText || '').length : 0;
  })()`)) as number
  check(`侧栏树从缓存渲染（${sidebarText} 字）`, sidebarText > 200)

  // ── 3. 断网点开知识点 ──
  console.log('\n[3] 断网下点开知识点')
  await openSidebar(page)
  await new Promise((r) => setTimeout(r, 1000))

  const clicked = (await page.evaluate(`(function () {
    var want = ${JSON.stringify(target.title)};
    var spans = document.querySelectorAll('aside span.flex-1.cursor-pointer');
    for (var i = 0; i < spans.length; i++) {
      if ((spans[i].textContent || '').trim() === want) {
        spans[i].click();
        return want;
      }
    }
    return null;
  })()`)) as string | null
  check('点到了目标条目', clicked != null, clicked ?? '')

  await new Promise((r) => setTimeout(r, 4000))

  const detail = (await page.evaluate(`(function () {
    var body = document.body.innerText || '';
    var prose = document.querySelector('.akg-prose, .detail-editor');
    var titleEl = document.querySelector('.detail-header h1, .detail-title, h1');
    return {
      bodyLen: body.length,
      hasTitle: body.indexOf(${JSON.stringify(target.title)}) >= 0,
      hasProse: prose != null,
      proseLen: prose ? (prose.innerText || '').length : 0,
      titleText: titleEl ? (titleEl.innerText || '').slice(0, 60) : ''
    };
  })()`)) as Record<string, unknown>

  check('详情区出现该知识点标题', detail.hasTitle as boolean, detail.titleText as string)
  check('正文编辑器已挂载', detail.hasProse as boolean)
  check(`正文有实际内容（${detail.proseLen} 字）`, (detail.proseLen as number) > 100)

  // ── 4. 断网时的可写操作应明确失败而非静默 ──
  console.log('\n[4] 断网时写操作的行为')
  const writeAttempt = (await page.evaluate(`(async function () {
    // 模拟写请求：断网时应抛错，而不是假装成功
    try {
      var res = await fetch('/api/knowledge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'x' })
      });
      return { reached: true, status: res.status };
    } catch (e) {
      return { reached: false, err: String(e).slice(0, 50) };
    }
  })()`)) as Record<string, unknown>
  check(
    '断网时写请求确实失败（不会假成功）',
    writeAttempt.reached === false,
    JSON.stringify(writeAttempt),
  )

  await page.setOfflineMode(false)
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
