// R19 题目面板验证（真实浏览器）。
//
// 对应「优化待做」四条：
//   [1] 概述 —— 有 AI 概述的题显示概述；没有的做**智能截断**（不是 `replace(/[$\\]/g,'')` 那种硬切）
//   [2] 公式 —— 易错点提醒里的 $...$ 渲染成 KaTeX（此前是纯文本，原样显示 $ 符号）
//   [3] 一题多解 —— 答案 1 块 + 解析 N 块，**各自默认折叠**，折叠标题可区分答案与解析
//   [4] 外观 —— 侧栏头部不再有主题/语言按钮，改到设置页「外观」区
//   [30]-[37] R23 新增 —— ① 题干里的**单个换行**要折行（此前被 Markdown 合并成一行，
//              这是「选择题选项全堆在一行」的根因）；② 题目卡片里的**关联知识点图**
//              （概念题 1 个节点、综合题多个，节点显示知识点标题、可点击跳转）
//
// 运行：node scripts/verify-question-panel.mjs
//   （需 server:3939 + web dev server 在跑；web 地址可用 AKG_WEB 覆盖）
import puppeteer from 'puppeteer-core'
import fs from 'node:fs'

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

const WEB = process.env.AKG_WEB ?? 'http://127.0.0.1:5199/'
const API = process.env.AKG_API ?? 'http://127.0.0.1:3939'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
function check(cond, msg, detail = '') {
  results.push({ ok: !!cond, msg })
  console.log(`${cond ? '✅' : '❌'} ${msg}${detail ? '  -> ' + detail : ''}`)
}

/**
 * 给 React 受控 input 赋值（直接改 el.value 不会触发 onChange）。
 * 详见 verify-inline-editor.mjs 里的同一工具。
 */
async function setReactInput(page, selector, value) {
  await page.evaluate(
    (sel, v) => {
      const el = document.querySelector(sel)
      if (!el) return
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
      const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value').set
      setter.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    },
    selector,
    value,
  )
}

// ── 准备被试数据（走真实 HTTP，跑完清理） ─────────────────────────────────
const api = async (method, path, body) => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  return { ok: res.ok, status: res.status, data }
}

try {
  const ping = await fetch(`${API}/api/knowledge/tree`)
  if (!ping.ok) throw new Error(String(ping.status))
} catch (e) {
  console.error(`后端 ${API} 不可用：${e.message}`)
  process.exit(1)
}

const kn = await api('POST', '/api/knowledge', { title: '__R19 题目面板验证__', content: '验证用容器' })
const kid = kn.data.knowledge_id
const created = []
let kid2 = null // 先声明再赋值：中断清理要能引用它（const 在赋值前是 TDZ，handler 里会抛）

// 一律打上 source_detail 标记：万一清理没跑到，也能一眼认出并批量删掉这批夹具。
// （R39 体检时发现生产库里躺着 6 套同样的夹具题——这个脚本被打断 6 次，而清理是直线代码。）
const MARK = 'verify:question-panel'

// 清理必须在中断时也执行：Ctrl-C / 超时被杀都算「脚本没跑完」，但库里的数据已经写进去了
let cleaned = false
async function cleanup() {
  if (cleaned) return
  cleaned = true
  for (const qid of created) await api('DELETE', `/api/questions/${qid}`).catch(() => {})
  if (kid2) await api('DELETE', `/api/knowledge/${kid2}`).catch(() => {})
  if (kid) await api('DELETE', `/api/knowledge/${kid}`).catch(() => {})
  console.log('（已清理测试数据）')
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    cleanup().finally(() => process.exit(130))
  })
}

// 题 A：有 AI 概述 + 两种解法 + 易错点含公式
const qA = await api('POST', '/api/questions', {
  source_detail: MARK, // 清理没跑到时靠它认人
  content:
    '设曲面 $\\Sigma$ 是平面 $y+z=5$ 被柱面 $x^2+y^2=25$ 所截得的部分，求 $\\iint_\\Sigma (x+y+z)\\,\\mathrm{d}S$。',
  type: 'short',
  answer: '$25\\sqrt2\\pi$',
  summary: '利用对称性化简曲面积分',
  analyses: [
    { title: '解法一：利用对称性', content: '由对称性 $\\iint_D x\\,\\mathrm{d}x\\mathrm{d}y=0$，只需算 $y$ 项。' },
    { title: '解法二：直接硬算', content: '把 $z=5-y$ 代入后逐项积分，过程冗长但直观。' },
  ],
  pitfall: '① 忘记把 $z=5-y$ 代入化简；② 漏乘面积元素系数 $\\sqrt{1+z_x^2+z_y^2}=\\sqrt2$。',
  diagnosis_hint: '多半是没想起 $\\iint_D x\\,\\mathrm{d}x\\mathrm{d}y=0$ 的对称性。',
  relate_knowledge_ids: [kid],
  source: 'manual',
  source_detail: '高数期末卷 A·第 3 题',
})
created.push(qA.data.question_id)
const qAId = qA.data.question_id

// 题 B：没有概述（验证智能截断）+ 单解析（验证向后兼容）
const longStem =
  '已知某函数在闭区间上连续且可导，试证明存在一点使得该点处的导数等于区间端点的平均变化率，并说明其几何意义与物理含义的对应关系'
const qB = await api('POST', '/api/questions', {
  source_detail: MARK, // 清理没跑到时靠它认人
  content: longStem,
  type: 'short',
  answer: '拉格朗日中值定理',
  analysis: '构造辅助函数后应用罗尔定理。',
  relate_knowledge_ids: [kid],
})
created.push(qB.data.question_id)
const qBId = qB.data.question_id

// 题 C：含公式、没有概述 —— 专验「兜底截断不剥公式符号」
// （旧实现 `replace(/[$\\]/g,'')` 会把它切成「设曲面 Sigma 是平面 y+z=5 …」这种丢字符的残片）
const stemC =
  '设曲面 $\\Sigma$ 是平面 $y+z=5$ 被柱面 $x^2+y^2=25$ 所截得的部分，求 $\\iint_\\Sigma (x+y+z)\\,\\mathrm{d}S$ 的值。'
const qC = await api('POST', '/api/questions', {
  source_detail: MARK, // 清理没跑到时靠它认人
  content: stemC,
  type: 'short',
  answer: '$25\\sqrt2\\pi$',
  analysis: '先投影再积分。',
  relate_knowledge_ids: [kid],
})
created.push(qC.data.question_id)
const qCId = qC.data.question_id

// R23 被试数据：题 D —— **关联 2 个知识点**（综合题）且题干含**单换行**
const kn2 = await api('POST', '/api/knowledge', { title: '__R23 关联点2__', parent_id: kid })
kid2 = kn2.data.knowledge_id
const qD = await api('POST', '/api/questions', {
  source_detail: MARK, // 清理没跑到时靠它认人
  content: '第一行题干\n第二行题干（单换行，必须折行）',
  type: 'single',
  options: ['甲', '乙'],
  answer: 'A',
  relate_knowledge_ids: [kid, kid2],
})
created.push(qD.data.question_id)
const qDId = qD.data.question_id
if (!kid2) console.error('知识点 2 创建失败：', JSON.stringify(kn2))
if (!qDId) console.error('题 D 创建失败：', JSON.stringify(qD))
console.log(
  `被试知识点 ${kid}\n  题 A（有概述 / 2 解法 / 公式易错点）${qAId}\n  题 B（无概述 / 单解析）${qBId}\n  题 C（无概述 / 含公式）${qCId}\n  题 D（单换行 / 关联 2 个知识点）${qDId}\n`,
)

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage()
await page.setViewport({ width: 1440, height: 1000 })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
const badResponses = []
page.on('response', (r) => {
  if (r.status() < 400) return
  const u = r.url()
  if (u.includes('favicon')) return
  badResponses.push(`${r.status()} ${u}`)
})
page.on('console', (m) => {
  if (m.type() !== 'error') return
  if (m.text().includes('Failed to load resource')) return
  errors.push(m.text())
})

await page.goto(`${WEB}?node=${kid}`, { waitUntil: 'networkidle2', timeout: 30000 })
await sleep(2000)
// 记下用户原有偏好，测试完恢复（脚本不该改人家的主题/语言）
const initialPrefs = await page.evaluate(() => ({
  theme: localStorage.getItem('akg-theme'),
  lang: localStorage.getItem('akg-lang'),
}))

// ── [1] 概述 vs 智能截断 ──────────────────────────────────────────────────
const heads = await page.evaluate(() =>
  [...document.querySelectorAll('[data-question-card]')].map((card) => {
    const h = card.querySelector('[data-question-headline]')
    return {
      id: card.getAttribute('data-question-card'),
      kind: h?.getAttribute('data-question-headline'),
      text: h?.textContent?.trim() ?? '',
    }
  }),
)
const headA = heads.find((h) => h.id === qAId)
const headB = heads.find((h) => h.id === qBId)
const headC = heads.find((h) => h.id === qCId)
check(!!headA && headA.kind === 'summary', '[1] 有概述的题：折叠行用 AI 概述', JSON.stringify(headA))
check(headA?.text === '利用对称性化简曲面积分', '[2] 概述文本正确显示', headA?.text)
check(!!headB && headB.kind === 'truncated', '[3] 无概述的题：回退到兜底截断', JSON.stringify(headB))
check(headB?.text.endsWith('…'), '[4] 兜底截断带省略号', headB?.text)
const headCore = (headB?.text ?? '').replace(/…$/, '')
check(
  longStem.startsWith(headCore) && headCore.length >= 30 && headCore.length <= 40,
  '[5] 兜底截断是题干的**前 40 字前缀**（不是剥掉公式符号后的残片）',
  `${headCore.length} 字：${headCore}`,
)
// 含公式的题干：旧实现会把 $ 和 \ 全剥掉，结果不再是原题干的连续前缀
const coreC = (headC?.text ?? '').replace(/…$/, '')
check(!!headC && headC.kind === 'truncated', '[5a] 含公式且无概述的题也走兜底截断', JSON.stringify(headC))
check(stemC.startsWith(coreC) && coreC.length > 0, '[5b] 截断结果是题干前缀（未剥公式符号）', coreC)
check(coreC.includes('$'), '[5c] 保留了公式标记 $（旧实现会剥掉）', coreC)

// ── [3] 一题多解：块结构 + 默认折叠 ───────────────────────────────────────
await page.click(`[data-question-card="${qAId}"] [data-question-headline]`)
await sleep(500)
const blocks = await page.evaluate((id) => {
  const card = document.querySelector(`[data-question-card="${id}"]`)
  return [...card.querySelectorAll('[data-block]')].map((b) => ({
    block: b.getAttribute('data-block'),
    label: b.querySelector('button')?.textContent?.replace(/[▾▸]/g, '').trim(),
    expanded: b.querySelector('button')?.getAttribute('aria-expanded'),
  }))
}, qAId)
check(blocks.length === 3, '[6] 答案 + 2 个解析 = 3 块', JSON.stringify(blocks.map((b) => b.block)))
check(blocks[0]?.block === 'answer' && blocks[0]?.label === '答案', '[7] 第 1 块是「答案」', JSON.stringify(blocks[0]))
check(blocks[1]?.label === '解法一：利用对称性', '[8] 第 2 块用解法名作标题', blocks[1]?.label)
check(blocks[2]?.label === '解法二：直接硬算', '[9] 第 3 块用解法名作标题', blocks[2]?.label)
check(
  blocks.every((b) => b.expanded === 'false'),
  '[10] 三块默认全部折叠',
  JSON.stringify(blocks.map((b) => b.expanded)),
)

// 展开答案块 → 内容出现
await page.click(`[data-question-card="${qAId}"] [data-block="answer"] button`)
await sleep(300)
const answerOpen = await page.evaluate((id) => {
  const b = document.querySelector(`[data-question-card="${id}"] [data-block="answer"]`)
  return {
    expanded: b?.querySelector('button')?.getAttribute('aria-expanded'),
    hasMath: (b?.querySelectorAll('.katex').length ?? 0) > 0,
    text: b?.textContent?.replace(/[▾▸]/g, '').trim() ?? '',
  }
}, qAId)
check(answerOpen.expanded === 'true', '[11] 点击后答案块展开')
check(answerOpen.hasMath, '[12] 答案里的 $25\\sqrt2\\pi$ 渲染成 KaTeX')

// ── [2] 易错点里的公式渲染 ────────────────────────────────────────────────
const pitfall = await page.evaluate((id) => {
  const el = document.querySelector(`[data-question-card="${id}"] [data-pitfall]`)
  return {
    found: !!el,
    katex: el?.querySelectorAll('.katex').length ?? 0,
    text: el?.textContent ?? '',
  }
}, qAId)
check(pitfall.found, '[13] 存在易错点提示块')
check(pitfall.katex > 0, '[14] 易错点里的 $z=5-y$ 等渲染成 KaTeX', `${pitfall.katex} 个 .katex`)
check(
  !pitfall.text.includes('$z=5-y$'),
  '[15] 易错点不再原样显示 $...$ 源码',
  pitfall.text.slice(0, 60),
)

// 单解析题：只有 1 个解析块（向后兼容）
await page.click(`[data-question-card="${qBId}"] [data-question-headline]`)
await sleep(400)
const blocksB = await page.evaluate((id) => {
  const card = document.querySelector(`[data-question-card="${id}"]`)
  return [...card.querySelectorAll('[data-block]')].map((b) => ({
    block: b.getAttribute('data-block'),
    label: b.querySelector('button')?.textContent?.replace(/[▾▸]/g, '').trim(),
  }))
}, qBId)
check(blocksB.length === 2, '[16] 单解析题仍是「答案 + 解析」2 块', JSON.stringify(blocksB.map((b) => b.block)))
check(blocksB[1]?.label === '解析', '[17] 单解析块标题为「解析」', blocksB[1]?.label)

// AI 概述入口存在
const aiRow = await page.evaluate(
  (id) => !!document.querySelector(`[data-question-card="${id}"] [data-ai-summary]`),
  qBId,
)
check(aiRow, '[18] 详情区有概述行（含 AI 生成入口）')
const genBtn = await page.evaluate((id) => {
  const row = document.querySelector(`[data-question-card="${id}"] [data-ai-summary]`)
  return row?.querySelector('button')?.textContent?.trim() ?? ''
}, qBId)
check(/生成/.test(genBtn), '[19] 概述行提供生成按钮', genBtn)

// ── [5] 题目来源（R20） ───────────────────────────────────────────────────
const cardSel = (id) => `[data-question-card="${id}"]`
const srcBadge = await page.evaluate((sel) => {
  const el = document.querySelector(`${sel} [data-source-detail]`)
  return { found: !!el, text: el?.textContent?.trim() ?? '' }
}, cardSel(qAId))
check(srcBadge.found, '[S1] 题目卡片显示来源徽标')
check(srcBadge.text === '高数期末卷 A·第 3 题', '[S2] 来源文本正确', srcBadge.text)

// ── [6] 多次作答 + 历史（R20） ───────────────────────────────────────────
const answerSel = `${cardSel(qAId)} input[placeholder^="写下你的解答"]`
await setReactInput(page, answerSel, '第一次的解法：用对称性')
await sleep(250)
await page.evaluate((sel) => {
  const btns = [...document.querySelectorAll(`${sel} button`)]
  btns.find((b) => b.textContent?.trim() === '记录作答')?.click()
}, cardSel(qAId))
await sleep(1300)
const firstAttempt = await page.evaluate((sel) => ({
  no: document.querySelector(`${sel} [data-attempt-no]`)?.textContent?.trim() ?? '',
  retry: !!document.querySelector(`${sel} [data-retry]`),
}), cardSel(qAId))
check(!!firstAttempt.no, '[A1] 作答后显示「第 N 次作答」', firstAttempt.no)
check(firstAttempt.retry, '[A2] 出现「再做一次」按钮')

// 再做一次 → 作答态清空（但历史保留）
await page.click(`${cardSel(qAId)} [data-retry]`)
await sleep(500)
const afterRetry = await page.evaluate((sel) => ({
  no: !!document.querySelector(`${sel} [data-attempt-no]`),
  retry: !!document.querySelector(`${sel} [data-retry]`),
}), cardSel(qAId))
check(!afterRetry.no && !afterRetry.retry, '[A3] 「再做一次」清空本次作答态（可重新作答）')

await setReactInput(page, answerSel, '第二次的解法：直接硬算')
await sleep(250)
await page.evaluate((sel) => {
  const btns = [...document.querySelectorAll(`${sel} button`)]
  btns.find((b) => b.textContent?.trim() === '记录作答')?.click()
}, cardSel(qAId))
await sleep(1300)
const secondNo = await page.evaluate(
  (sel) => document.querySelector(`${sel} [data-attempt-no]`)?.textContent?.trim() ?? '',
  cardSel(qAId),
)
check(/第\s*2\s*次/.test(secondNo), '[A4] 第二次作答显示「第 2 次作答」', secondNo)

// 展开作答历史：两次都在，最新在前
await page.click(`${cardSel(qAId)} [data-block="attempts"] button`)
await sleep(400)
const hist = await page.evaluate((sel) => {
  const rows = [...document.querySelectorAll(`${sel} [data-attempts] > div`)]
  return rows.map((r) => r.textContent?.trim() ?? '')
}, cardSel(qAId))
check(hist.length === 2, '[A5] 作答历史里有 2 条记录', JSON.stringify(hist))
check(hist[0]?.includes('第二次的解法'), '[A6] 最新一条在前', hist[0])
check(hist[1]?.includes('第一次的解法'), '[A7] 较早一条在后', hist[1])
check(
  /作答历史（2 次）/.test(
    await page.evaluate(
      (sel) => document.querySelector(`${sel} [data-block="attempts"] button`)?.textContent ?? '',
      cardSel(qAId),
    ),
  ),
  '[A8] 折叠标题显示总次数',
)

// ── [4] 设置页「外观」 ────────────────────────────────────────────────────
const sidebarIcons = await page.evaluate(() => ({
  sun: document.querySelectorAll('aside .lucide-sun').length,
  moon: document.querySelectorAll('aside .lucide-moon').length,
  languages: document.querySelectorAll('aside .lucide-languages').length,
}))
check(
  sidebarIcons.sun === 0 && sidebarIcons.moon === 0 && sidebarIcons.languages === 0,
  '[20] 侧栏头部不再有主题/语言按钮',
  JSON.stringify(sidebarIcons),
)

await page.goto(`${WEB}?view=settings`, { waitUntil: 'networkidle2', timeout: 30000 })
await sleep(1800)
const appearance = await page.evaluate(() => {
  const sec = document.querySelector('[data-settings-appearance]')
  return {
    found: !!sec,
    themes: [...(sec?.querySelectorAll('[data-theme-option]') ?? [])].map((b) => b.getAttribute('data-theme-option')),
    langs: [...(sec?.querySelectorAll('[data-lang-option]') ?? [])].map((b) => b.getAttribute('data-lang-option')),
    htmlTheme: document.documentElement.getAttribute('data-theme'),
  }
})
check(appearance.found, '[21] 设置页有「外观」区')
check(
  appearance.themes.includes('light') && appearance.themes.includes('dark'),
  '[22] 外观区含浅色/暗黑两个主题选项',
  JSON.stringify(appearance.themes),
)
check(
  appearance.langs.includes('zh') && appearance.langs.includes('en'),
  '[23] 外观区含中/英两个语言选项',
  JSON.stringify(appearance.langs),
)

// 切主题 → data-theme 立即变化
const before = appearance.htmlTheme
await page.click('[data-theme-option="dark"]')
await sleep(400)
const afterDark = await page.evaluate(() => document.documentElement.getAttribute('data-theme'))
check(afterDark === 'dark', '[24] 点「暗黑」后 html[data-theme]=dark', `${before} → ${afterDark}`)
await page.click('[data-theme-option="light"]')
await sleep(400)
const afterLight = await page.evaluate(() => document.documentElement.getAttribute('data-theme'))
check(afterLight === 'light', '[25] 点「浅色」后 html[data-theme]=light', afterLight)

// 切语言 → 侧栏文案变化
await page.click('[data-lang-option="en"]')
await sleep(500)
const enTitle = await page.evaluate(
  () => document.querySelector('aside h1')?.textContent?.trim() ?? '',
)
const enApplied = await page.evaluate(() => localStorage.getItem('akg-lang'))
check(enApplied === 'en', '[26] 切英文后语言写入 localStorage', String(enApplied))
await page.click('[data-lang-option="zh"]')
await sleep(400)
const zhApplied = await page.evaluate(() => localStorage.getItem('akg-lang'))
check(zhApplied === 'zh', '[27] 切回中文', `${enTitle} / ${String(zhApplied)}`)

// ── [30]-[36] R23：单换行折行 + 关联知识点图 ─────────────────────────────
// 回到详情页（前面在设置页切主题/语言）。**必须显式带 view=tree**：
// `readSession()` 的 mode 在 URL 缺席时会回退到 localStorage，而中间去过
// `?view=settings`，不带 view 就会被恢复到设置页 → 详情页根本没有题目卡片。
await page.goto(`${WEB}?view=tree&node=${kid}`, { waitUntil: 'networkidle2', timeout: 30000 })
await page.waitForSelector(`[data-question-card="${qDId}"]`, { timeout: 20000 })
await sleep(400)

// 展开题 D 卡片（含单换行题干 + 2 个关联知识点）
await page.click(`[data-question-card="${qDId}"] [data-question-headline]`)
await sleep(600)

const wrapInfo = await page.evaluate((id) => {
  const card = document.querySelector(`[data-question-card="${id}"]`)
  const md = card?.querySelector('.markdown')
  return {
    html: md?.innerHTML ?? '',
    text: md?.textContent ?? '',
  }
}, qDId)
check(
  wrapInfo.html.includes('<br'),
  '[30] 单个换行被渲染成折行（<br>）——「全部堆在一行」的修复',
  wrapInfo.html.slice(0, 90),
)
check(
  wrapInfo.text.includes('第一行题干') && wrapInfo.text.includes('第二行题干'),
  '[31] 两行文本都还在（不是被压成一行，也不是被吃掉）',
  JSON.stringify(wrapInfo.text.slice(0, 60)),
)

// ── [30a] 选择题选中选项要高亮 ─────────────────────────────────────────────
// 防的是**静默失效**：styles.css 里曾有一条**未包 @layer** 的全局 `button{}`
// （background/border/padding），而未分层的规则优先级高于任何 @layer——
// 于是 Tailwind 的 `bg-primary/10` / `border-primary` 被悄悄盖掉，类名照旧挂在
// DOM 上、样式却不生效，用户点了选项毫无反馈。
// ⚠️ 只有读 computedStyle 抓得到这种失效：断言 className 里有没有那个类是不行的
// （类一直在，是它没赢）。测量前先把鼠标移开，否则读到的是 hover:bg-accent 而非选中态。
await page.click(`[data-question-card="${qDId}"] [data-answer-options] button`).catch(() => {})
await page.mouse.move(5, 5)
await sleep(200)
const hlMain = await page.evaluate((id) => {
  const btns = [...document.querySelectorAll(`[data-question-card="${id}"] [data-answer-options] button`)]
  if (btns.length < 2) return null
  const on = getComputedStyle(btns[0])
  const off = getComputedStyle(btns[1])
  return { onBg: on.backgroundColor, offBg: off.backgroundColor, onBd: on.borderColor, offBd: off.borderColor }
}, qDId)
check(
  !!hlMain && hlMain.onBg !== hlMain.offBg && hlMain.onBd !== hlMain.offBd,
  '[30a] 母题选项选中后背景与边框都高亮（未分层的全局 button 样式不再盖掉工具类）',
  JSON.stringify(hlMain),
)

const lg = await page.evaluate((id) => {
  const card = document.querySelector(`[data-question-card="${id}"]`)
  const section = card?.querySelector('[data-question-linkgraph]')
  const toggle = section?.querySelector('[data-linkgraph-toggle]')
  return { has: !!section, label: toggle?.textContent?.trim() ?? '', expanded: toggle?.getAttribute('aria-expanded') }
}, qDId)
check(lg.has, '[32] 题目卡片里有「关联知识点」图（默认折叠）')
check(lg.expanded === 'false', '[33] 默认折叠——不点开就不发请求', String(lg.expanded))
check(lg.label.includes('关联知识点（2）'), '[34] 标题显示关联数量', lg.label)
check(lg.label.includes('综合题'), '[35] 多知识点时标注为「综合题」', lg.label)

// 注意：下面几处点击都用 `.catch(() => {})` 吞掉「元素不存在」——
// 若图整块没渲染出来（例如实现被注掉），我们**要的是随后那些断言变红**，
// 而不是在这里抛异常把后面几十条断言一起带走（「红得不干净」）。
const clickSoft = (sel) => page.click(sel).catch(() => {})

await clickSoft(`[data-question-card="${qDId}"] [data-linkgraph-toggle]`)
await sleep(1200)
const graph = await page.evaluate((id) => {
  const card = document.querySelector(`[data-question-card="${id}"]`)
  const nodes = [...card.querySelectorAll('[data-linkgraph-node]')]
  const svg = card.querySelector('[data-linkgraph-nodes]')
  return {
    count: nodes.length,
    declared: svg?.getAttribute('data-linkgraph-nodes'),
    labels: nodes.map((n) => n.querySelector('text')?.textContent ?? ''),
    // SVG 元素的 `className` 是 SVGAnimatedString（不是字符串），必须走 getAttribute
    clickable: nodes.every((n) => (n.getAttribute('class') ?? '').includes('cursor-pointer')),
    lines: card.querySelectorAll('[data-question-linkgraph] line').length,
  }
}, qDId)
check(graph.count === 2, '[36a] 图上两个关联知识点节点（综合题多叉）', `n=${graph.count}`)
check(graph.declared === '2', '[36b] 节点数与数据一致（不是画了固定数量的占位）', String(graph.declared))
// ⚠️ `every()` 对**空数组**返回 true —— 不先要求「节点真的存在」，
// 这几条在「图整块没渲染」时会静默通过（变异测试实测踩过）。
check(
  graph.count === 2 && graph.labels.every((l) => l && !/^kn_/.test(l)),
  '[36c] 节点显示的是知识点**标题**，不是 ID 短码（标题拉取成功）',
  JSON.stringify(graph.labels),
)
check(graph.lines === 2, '[36d] 每个关联知识点一条连线（星形）', `lines=${graph.lines}`)
check(
  graph.count === 2 && graph.clickable,
  '[36e] 节点可点击（点击跳转到该知识点）',
  `count=${graph.count} clickable=${graph.clickable}`,
)

// 单知识点题：概念题 → 1 个节点、摘要为「概念题」
await clickSoft(`[data-question-card="${qBId}"] [data-question-headline]`)
await sleep(600)
const single = await page.evaluate((id) => {
  const card = document.querySelector(`[data-question-card="${id}"]`)
  const toggle = card?.querySelector('[data-linkgraph-toggle]')
  return { label: toggle?.textContent?.trim() ?? '' }
}, qBId)
check(single.label.includes('关联知识点（1）'), '[37a] 单知识点题显示（1）', single.label)
check(single.label.includes('概念题'), '[37b] 单知识点时标注为「概念题」', single.label)

// 点击关联节点 → 真的跳到那个知识点。
// 判据用「题目列表按知识点反查」：kid 的题（qA）消失，而同时关联 kid2 的题（qD）还在——
// 这证明主体确实换了，而不是「点了没反应」或「整页重载」。
await clickSoft(`[data-question-card="${qDId}"] [data-linkgraph-node="${kid2}"]`)
await sleep(1800)
const jumped = await page.evaluate(
  (args) => ({
    kidCardsGone: !document.querySelector(`[data-question-card="${args.qAId}"]`),
    qdStillThere: !!document.querySelector(`[data-question-card="${args.qDId}"]`),
  }),
  { qAId, qDId },
)
check(
  jumped.kidCardsGone && jumped.qdStillThere,
  '[38] 点击关联节点真的跳转到该知识点（原知识点的题消失，两处共有的题还在）',
  JSON.stringify(jumped),
)

check(errors.length === 0, '[28] 浏览器控制台无 JS 异常', errors.slice(0, 3).join(' | '))
check(badResponses.length === 0, '[29] 无失败的网络请求', badResponses.slice(0, 3).join(' | '))

// 恢复用户原有偏好
await page.evaluate((p) => {
  if (p.theme) localStorage.setItem('akg-theme', p.theme)
  else localStorage.removeItem('akg-theme')
  if (p.lang) localStorage.setItem('akg-lang', p.lang)
  else localStorage.removeItem('akg-lang')
}, initialPrefs)

await browser.close()

// ── 清理 ──────────────────────────────────────────────────────────────────
await cleanup()

const pass = results.filter((r) => r.ok).length
console.log(`\n总计 ${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)
