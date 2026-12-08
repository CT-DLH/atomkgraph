/**
 * 窄屏详情页体检：公式、表格、代码块在 412px 视口下会不会撑破布局。
 *
 * 为什么单独一个脚本
 * ──────────────────
 * preview-shell.ts 打开的是首页（没有知识点），拿不到公式与表格。
 * 而「排版崩坏」恰恰只在有重内容的详情页才暴露：KaTeX 行间公式、
 * Markdown 表格、代码块都是天然宽于手机屏的元素。
 *
 * 检查的是**元素级**溢出：找出所有右边界越过视口的元素并报告，
 * 这样即使文档整体 scrollWidth 被 overflow:hidden 兜住（看起来没溢出），
 * 也能发现「某张表被裁掉了右半边」这种更隐蔽的问题。
 *
 * 两个实现细节（都是踩过的坑）
 * ────────────────────────────
 * 1. **evaluate 的回调必须是字符串**。tsx 通过 esbuild 的 keepNames 会给函数
 *    声明注入 `__name(...)` 包装，而那段包装在浏览器的执行上下文里并不存在，
 *    于是 `ReferenceError: __name is not defined`。写成字符串源码就没有这层变换。
 * 2. **不能用 networkidle2**。详情页会持续发请求（复习进度、图谱、会话轮询），
 *    网络永远不「静止」，等待会一直挂着不返回。改成 domcontentloaded +
 *    显式等正文渲染。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/probe-detail.ts [knowledgeId...]
 * 前置：后端已在 3939 运行
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const OUT = join(ROOT, '.cache', 'android')
mkdirSync(OUT, { recursive: true })

const PORT = Number(process.env.PORT ?? 3939)
const BASE = `http://127.0.0.1:${PORT}`

// 默认挑「带公式 + 带表格」的节点：最容易揭示排版问题
const DEFAULT_IDS = ['kn_c58feced704c4b31', 'kn_4cc7af5a5af7489f', 'kn_0bce7d7aaf1d4a6d']

let pass = 0
let fail = 0
const ok = (cond: boolean, label: string, detail = '') => {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}${detail ? '  ' + detail : ''}`)
  } else {
    fail++
    console.log(`  ✗ ${label}${detail ? '  ' + detail : ''}`)
  }
}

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

/**
 * 等待正文出现。两种正文载体都要认：
 *   · 阅读态 = RichEditor，正文在 .akg-prose 里（Tiptap 的 ProseMirror 容器）
 *   · 自测/翻卡态 = MarkdownView，正文在 .markdown 里
 * 只认其中一个会在另一种模式下白等到超时。
 *
 * ⚠ 必须以 IIFE 形式（立即调用并返回布尔值）。传 `() => {...}` 这种
 * 「函数表达式」时，waitForFunction / evaluate 把它当表达式求值，
 * 得到一个函数对象——它恒为真，于是「正文渲染完成」永远通过（假阳性）。
 */
const WAIT_BODY = `(function () {
  var el = document.querySelector('.akg-prose') || document.querySelector('.markdown');
  return el != null && (el.innerText || '').trim().length > 40;
})()`

/** 采集布局统计。同样必须是 IIFE，理由同上。 */
const COLLECT = `(function () {
  var vw = document.documentElement.clientWidth;
  var all = document.querySelectorAll('.akg-prose *, .markdown *, .detail *');
  var offenders = [];
  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    var r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    var over = Math.round(r.right - vw);
    if (over > 2) {
      offenders.push({
        tag: el.tagName.toLowerCase(),
        cls: (el.className || '').toString().slice(0, 60),
        over: over
      });
    }
  }
  offenders.sort(function (a, b) { return b.over - a.over; });
  var katex = document.querySelectorAll('.katex');
  var katexZero = 0, katexOverflow = 0;
  for (var j = 0; j < katex.length; j++) {
    var kr = katex[j].getBoundingClientRect();
    if (kr.width === 0) katexZero++;
    if (kr.right - vw > 2) katexOverflow++;
  }
  return {
    vw: vw,
    scrollW: document.documentElement.scrollWidth,
    katexCount: katex.length,
    katexZero: katexZero,
    katexOverflow: katexOverflow,
    tableCount: document.querySelectorAll('.akg-prose table, .markdown table').length,
    preCount: document.querySelectorAll('.akg-prose pre, .markdown pre').length,
    offenders: offenders.slice(0, 8)
  };
})()`

async function main() {
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_IDS
  console.log(`目标：${BASE}\n节点：${ids.join(', ')}`)

  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  await page.setViewport({
    width: 412,
    height: 915,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  })
  await page.setUserAgent(
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
  )

  const consoleErrors: string[] = []
  page.on('pageerror', (e) => consoleErrors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  })

  for (const id of ids) {
    console.log(`\n── 节点 ${id} ──`)
    await page.goto(`${BASE}/?view=tree&node=${id}`, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    })

    let rendered = false
    try {
      await page.waitForFunction(WAIT_BODY, { timeout: 20000 })
      rendered = true
    } catch {
      /* 下面断言会报 */
    }
    ok(rendered, '正文渲染完成')
    if (!rendered) continue

    const stats = (await page.evaluate(COLLECT)) as {
      vw: number
      scrollW: number
      katexCount: number
      katexZero: number
      katexOverflow: number
      tableCount: number
      preCount: number
      offenders: Array<{ tag: string; cls: string; over: number }>
    }

    ok(
      stats.scrollW - stats.vw <= 2,
      '文档无横向溢出',
      `scrollWidth=${stats.scrollW} clientWidth=${stats.vw}`,
    )
    ok(stats.katexCount > 0, '页面含公式', `${stats.katexCount} 个 .katex`)
    ok(stats.katexZero === 0, '公式都有非零尺寸', `零尺寸 ${stats.katexZero}`)
    ok(
      stats.katexOverflow === 0,
      '公式不超出视口',
      stats.katexOverflow > 0 ? `${stats.katexOverflow} 个越界` : '',
    )
    if (stats.tableCount > 0 || stats.preCount > 0) {
      console.log(`  · 表格 ${stats.tableCount} 个，代码块 ${stats.preCount} 个`)
    }

    if (stats.offenders.length) {
      console.log('  ⚠ 越界元素（右边界超出视口）：')
      for (const o of stats.offenders) {
        console.log(`     <${o.tag}> +${o.over}px  .${o.cls}`)
      }
    }
    ok(
      stats.offenders.length === 0,
      '没有元素被裁切到视口外',
      stats.offenders.length ? `${stats.offenders.length} 个越界` : '',
    )

    const shot = join(OUT, `detail-${id}.png`)
    await page.screenshot({ path: shot })
    console.log(`  · 截图 ${shot}`)
  }

  ok(consoleErrors.length === 0, '无 JS 报错', consoleErrors.slice(0, 3).join(' | '))

  await browser.close()
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  if (fail > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('\n脚本异常：', e?.stack ?? e)
  process.exitCode = 1
})
