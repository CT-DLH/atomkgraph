// 用真实浏览器渲染 demo 并截图，做视觉验证。
//
// 这一步补的是「接口都对、但页面是白的」这类自动化断言抓不到的问题：
// JS 报错、CSS 布局塌陷、事件没绑上，只有真渲染才看得出来。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/shot-demo.ts
// 前置：后端已在 127.0.0.1:3939 运行
import puppeteer from 'puppeteer-core'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const BASE = 'http://127.0.0.1:3939'
const OUT = '.cache/shots'

/** 找本机可用的 Chrome / Edge。 */
function findBrowser(): string {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  for (const p of candidates) if (existsSync(p)) return p
  throw new Error('找不到 Chrome/Edge，无法截图')
}

async function main() {
  mkdirSync(OUT, { recursive: true })

  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })

  // iPhone 12 尺寸：375x812，DPR 2
  const page = await browser.newPage()
  await page.setViewport({ width: 375, height: 812, deviceScaleFactor: 2, isMobile: true, hasTouch: true })

  /** 收集页面上的 JS 错误——白屏最常见的根因。 */
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console.error: ' + m.text())
  })
  page.on('requestfailed', (r) => errors.push('requestfailed: ' + r.url() + ' ' + (r.failure()?.errorText || '')))

  console.log('\n[1] 加载首页（知识点树）')
  await page.goto(BASE + '/demo/', { waitUntil: 'networkidle0', timeout: 30000 })
  // 等树渲染出来（.tree-row 出现即说明数据已到并渲染完）
  await page.waitForSelector('.tree-row', { timeout: 20000 })
  const rowCount = await page.$$eval('.tree-row', (els) => els.length)
  console.log(`  · 树渲染出 ${rowCount} 行`)
  await page.screenshot({ path: join(OUT, 'demo-1-tree.png') })
  console.log('  ✓ 截图 demo-1-tree.png')

  console.log('\n[2] 点开第一个知识点（详情页）')
  // 点第一行的标题区
  await page.click('.tree-main')
  await page.waitForSelector('.article-title', { timeout: 20000 })
  const title = await page.$eval('.article-title', (el) => el.textContent?.trim())
  const hasContent = await page.$('.content')
  const contentLen = hasContent ? await page.$eval('.content', (el) => el.innerHTML.length) : 0
  console.log(`  · 标题: ${title}`)
  console.log(`  · 正文 HTML 长度: ${contentLen}`)
  await page.screenshot({ path: join(OUT, 'demo-2-detail.png') })
  console.log('  ✓ 截图 demo-2-detail.png')

  console.log('\n[3] 展开折叠（验证折叠不请求后端、本地重算）')
  const before = await page.$$eval('.tree-row', (els) => els.length)
  await page.click('[data-back]')
  await page.waitForSelector('.tree-row', { timeout: 10000 })
  // 找一个有箭头的行点折叠
  const arrow = await page.$('.tree-arrow:not(.empty)')
  if (arrow) {
    await arrow.click()
    await new Promise((r) => setTimeout(r, 400))
    const after = await page.$$eval('.tree-row', (els) => els.length)
    console.log(`  · 折叠前行数 ${before} → 折叠后 ${after}`)
  }

  console.log('\n[4] 进入做题页')
  // 找一个**真的有题目**的知识点：从树里逐层展开去找，
  // 直接点第一个节点（「数学」根节点）多半没题，做题页就测不到。
  const quizKid = await page.evaluate(async () => {
    // 返回体形如 { total, groups: [{ knowledge_id, title, direct, subtree }] }。
    // 取 direct > 0（该节点自己就挂着题）的第一个——subtree 大的多为容器节点，
    // 它自己未必有题，直接抽题可能抽到空。
    const res = await fetch('/api/questions/groups/by-knowledge?limit=80')
    const data = await res.json()
    const groups = (data && data.groups) || []
    for (const g of groups) {
      if (g.knowledge_id && (g.direct || 0) > 0) return g.knowledge_id
    }
    return null
  }).catch(() => null)

  if (quizKid) {
    console.log(`  · 定位到有题的知识点: ${quizKid}`)
    // 直接把 demo 切到做题页：抽题是随机的（库里简答题占近 18%），
    // 想稳定截到「选择题判分」这一屏，得先确认这批题里有选择题。
    const hasChoice = await page.evaluate(async (kid) => {
      const res = await fetch('/api/quiz/draw?knowledgeIds=' + encodeURIComponent(kid) + '&count=50')
      const list = await res.json()
      return Array.isArray(list) && list.some((q) => q.type !== 'short')
    }, quizKid).catch(() => false)
    console.log(`  · 该知识点含可自动判分的题目: ${hasChoice ? '是' : '否（只会是简答）'}`)

    await page.evaluate((kid) => {
      const btn = document.createElement('div')
      btn.setAttribute('data-open', kid)
      document.getElementById('app').appendChild(btn)
      btn.click()
    }, quizKid)
    await page.waitForSelector('.article-title', { timeout: 20000 })

    const entry = await page.$('[data-quiz]')
    if (entry) {
      await entry.click()
      await page.waitForSelector('.progress-bar, .empty-title', { timeout: 20000 })
      const hasQuiz = await page.$('.progress-bar')
      if (hasQuiz) {
        // 抽到的若是简答题，点「下一题」直到出现选择题（最多翻 10 题）
        let optCount = 0
        for (let i = 0; i < 10; i++) {
          optCount = await page.$$eval('.option', (els) => els.length)
          if (optCount > 0) break
          const nextBtn = await page.$('[data-next]')
          if (!nextBtn) break
          await nextBtn.click()
          await new Promise((r) => setTimeout(r, 200))
        }

        const prog = await page.$eval('.progress-text, .progress-bar > div', (el) => el.textContent?.trim())
        console.log(`  · 做题页已渲染: ${prog}`)
        console.log(`  · 选项数量: ${optCount}`)
        await page.screenshot({ path: join(OUT, 'demo-3-quiz.png') })
        console.log('  ✓ 截图 demo-3-quiz.png')

        if (optCount > 0) {
          await page.click('.option')
          await new Promise((r) => setTimeout(r, 200))
          const picked = await page.$$eval('.option.picked', (els) => els.length)
          console.log(`  · 选中态生效: ${picked > 0 ? '是' : '否'}`)
          await page.click('[data-submit]')
          await page.waitForSelector('.result', { timeout: 20000 })
          const resultText = await page.$eval('.result', (el) => el.textContent?.trim())
          const answerCount = await page.$$eval('.option.is-answer', (els) => els.length)
          const answerVals = await page.$$eval('.answer-value', (els) =>
            els.map((e) => e.textContent?.trim()),
          )
          console.log(`  · 判分结果: ${resultText}`)
          console.log(`  · 高亮正确答案的选项数: ${answerCount}`)
          console.log(`  · 展示的答案文本: ${JSON.stringify(answerVals)}`)
          await page.screenshot({ path: join(OUT, 'demo-4-graded.png') })
          console.log('  ✓ 截图 demo-4-graded.png')
        } else {
          await page.type('#answer-input', '测试作答内容')
          await new Promise((r) => setTimeout(r, 200))
          await page.click('[data-submit]')
          await page.waitForSelector('.result', { timeout: 20000 })
          const resultText = await page.$eval('.result', (el) => el.textContent?.trim())
          console.log(`  · 简答题判分结果: ${resultText}`)
          await page.screenshot({ path: join(OUT, 'demo-4-graded.png') })
          console.log('  ✓ 截图 demo-4-graded.png（简答题）')
        }
      } else {
        console.log('  · 该知识点无题目（空态正常显示）')
      }
    }
  } else {
    console.log('  · 未找到有题目的知识点，跳过做题截图')
  }

  console.log('\n[5] 页面错误检查')
  if (errors.length === 0) {
    console.log('  ✓ 无 JS 错误 / 无资源加载失败')
  } else {
    console.log(`  ✗ 发现 ${errors.length} 个错误:`)
    errors.slice(0, 10).forEach((e) => console.log('    ' + e))
  }

  await browser.close()

  if (errors.length > 0) {
    process.exitCode = 1
    return
  }
  console.log('\n全部通过，截图在 .cache/shots/\n')
}

main().catch((e) => {
  console.error('\n截图失败：', e && e.message ? e.message : e)
  process.exitCode = 1
})
