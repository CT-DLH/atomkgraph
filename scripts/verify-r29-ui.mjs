// R29「一题多问」+ R41「按分折算判分」网页端验证 —— 真实浏览器。
//
// 这一层验「**用户看到的样子**」，因为这个特性的全部价值都在展示上：
// 需求原话是「解析直接对应每个小题」，实现得对不对，只能看页面上
// 各小问的答案/解析是不是**各自独立折叠**、是不是挂在对应的小问下面。
//
// R41 追加：用户还能像单选题一样**点选项作答**（R29 时是只读文本），
// 判分后逐问回显得分、整题按得分率折算——这一层同样只能在浏览器里验。
//
// 覆盖：
//   [1] 题目卡片展开后出现小问容器
//   [2] 小问数量与后端一致（先断数量，防后面空转断言）
//   [3] 小问标号按后端原样显示（不擅自改成统一编号）
//   [4] 各小问的答案/解析**默认折叠**（未点开时看不到内容）
//   [5] R41：客观小问的选项是**可点选按钮**、每问各自显示分值（R29 的只读列表已反转）
//   [6] 点第 1 个小问的「答案」→ 只展开这一个
//   [7] 第 2 个小问保持折叠（**独立折叠**正是本需求的核心承诺）
//   [8] 小问解析里的 $公式$ 真渲染成 katex（不是原样吐出）
//   [9] 小问内嵌的多解法各自成块
//   [10] 有一题多问时母题不显示「答案（无）」空块
//   [11] 逐问作答控件；有客观小问时按钮是「批改」，全主观才退成「记录作答」
//   [12] **零回归**：没有小问的题完全不渲染小问容器，照旧点选项作答
//   [13] 编辑器能加小问并真落库（后端回读确认）
//   [14] R41：按分折算判分 —— 点选项 → 批改 → 逐问得分 + 整题得分率回显
//   [15] 浏览器控制台无 JS 异常
//
// 运行：node scripts/verify-r29-ui.mjs
//   （需 server + web dev server；地址可用 AKG_WEB / AKG_API 覆盖）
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

// ── 防御性预清理：上一轮若中途崩了，会留下 __R29 污染数据 --------------------
{
  const all = await api('GET', '/api/knowledge')
  const stale = Array.isArray(all.data)
    ? all.data.filter((k) => (k.title ?? '').includes('__R29'))
    : []
  for (const k of stale) await api('DELETE', `/api/knowledge/${k.knowledge_id}`)
  if (stale.length > 0) console.log(`（预清理：删掉上轮遗留 ${stale.length} 个被试节点）`)
}

// ── 被试数据（跑完删除，不动用户任何数据） ──────────────────────────────────
// 标题带本轮唯一 token：万一脚本崩在清理前，下一轮也不会被这轮残留带偏。
const TOK = `r29tok${Date.now().toString(36)}`

const hub = await api('POST', '/api/knowledge', {
  title: `__R29 多小问面板__ ${TOK}`,
  content: '多小问渲染的被试节点。',
  knowledge_type: 'mechanism',
})
const idHub = hub.data?.knowledge_id
if (!idHub) {
  console.error('被试知识点创建失败：', JSON.stringify(hub))
  process.exit(1)
}

// 小问 1：纯计算（答案 + 解析里带公式）
// 小问 2：带选项 + **内嵌多解法**（验证「一题多解」嵌在「一题多问」里仍各自成块）
const qMulti = await api('POST', '/api/questions', {
  type: 'short',
  content: `已知 $f(x)=x^2-2x$，完成下列各问：${TOK}`,
  relate_knowledge_ids: [idHub],
  sub_questions: [
    { label: '(1)', content: '求 $f(x)$ 的最小值', answer: '-1', analysis: '配方得 $(x-1)^2-1$' },
    {
      label: '(2)',
      content: '下列哪个是导数',
      type: 'single',
      options: ['甲选项', '乙选项'],
      answer: 'A',
      // R41：手写分值（第 1 问不写 → 落回默认 1 分）。
      // 两问分值不同，才能验出「显示的是各自的分值」而不是「总量均分」。
      score: 5,
      analyses: [
        { title: '解法一：直接求导', content: '$2x-2$' },
        { title: '解法二：对称性', content: '由对称轴得' },
      ],
    },
  ],
})
const idMulti = qMulti.data?.question_id
if (!idMulti) {
  console.error('被试多小问题创建失败：', JSON.stringify(qMulti))
  process.exit(1)
}

// 零回归对照：没有小问的普通题
const qPlain = await api('POST', '/api/questions', {
  type: 'single',
  content: `普通单选题 ${TOK}`,
  options: ['甲', '乙'],
  answer: 'A',
  relate_knowledge_ids: [idHub],
})
const idPlain = qPlain.data?.question_id
if (!idPlain) {
  console.error('被试普通题创建失败：', JSON.stringify(qPlain))
  process.exit(1)
}

// **关键对照**：母题本身是 single（本来会判分）。若「有小问就放行」这条判据失效，
// 页面会把它当可判分的单选题 → 按钮变「批改」、整段作答跟 'A' 比 → 永远判错。
// 这道题的存在就是为了让「放行」这条规则**显形**——只测 short 母题是抓不到的
// （short 本来就不判分，两种实现行为相同，是恒真断言）。
const qChoiceSub = await api('POST', '/api/questions', {
  type: 'single',
  content: `看似单选题其实是多问题 ${TOK}`,
  options: ['甲', '乙'],
  answer: 'A',
  relate_knowledge_ids: [idHub],
  sub_questions: [
    { label: '(1)', content: '第一问' },
    { label: '(2)', content: '第二问' },
  ],
})
const idChoiceSub = qChoiceSub.data?.question_id
if (!idChoiceSub) {
  console.error('被试「单选的母题 + 小问」创建失败：', JSON.stringify(qChoiceSub))
  process.exit(1)
}

// R41 按分折算的被试：两问都是单选题、**分值 6 / 4**（母题满分 10）。
// 刻意造「对一问错一问」→ 6/10 = 60% 恰好撞在判定线上，
// 能把「按比例折算」而不是「必须全对」这条口径显形。
const qScore = await api('POST', '/api/questions', {
  type: 'short',
  content: `按分折算判分 ${TOK}`,
  relate_knowledge_ids: [idHub],
  full_score: 10,
  sub_questions: [
    { label: '(1)', content: '第一问：选哪个', type: 'single', options: ['甲', '乙'], answer: 'A', score: 6 },
    { label: '(2)', content: '第二问：选哪个', type: 'single', options: ['甲', '乙'], answer: 'A', score: 4 },
  ],
})
const idScore = qScore.data?.question_id
if (!idScore) {
  console.error('被试「按分折算」创建失败：', JSON.stringify(qScore))
  process.exit(1)
}
console.log(
  `被试：hub=${idHub} multi=${idMulti} plain=${idPlain} choiceSub=${idChoiceSub} score=${idScore}\n`,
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
page.on('console', (m) => {
  if (m.type() !== 'error') return
  if (m.text().includes('Failed to load resource')) return
  errors.push(m.text())
})

/** 点击但不因元素缺失而抛异常：缺元素应当变成一条红色断言，而不是带走整轮。 */
const clickSoft = async (sel) => {
  try {
    await page.click(sel)
    return true
  } catch {
    return false
  }
}

/** 轮询等浏览器里的条件成立。args 会原样传给 page.evaluate——
 *  闭包变量在浏览器上下文里不存在，必须显式传参（本项目栽过两次）。 */
const waitDom = async (fn, ...args) => {
  const t0 = Date.now()
  while (Date.now() - t0 < 8000) {
    if (await page.evaluate(fn, ...args)) return true
    await sleep(150)
  }
  return false
}

/** 给 React 受控组件设值：必须走原型上的原生 setter，否则 React 收不到变更。 */
const setValue = async (sel, value) => {
  return page.evaluate(
    (s, v) => {
      const el = document.querySelector(s)
      if (!el) return false
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      setter?.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    },
    sel,
    value,
  )
}

try {
  // ⚠️ 必须带 `view=tree`：App.tsx 的 readSession() 在 URL 缺 view 时会回落
  // localStorage，「上次停在设置页」会让 ?node=X 被恢复成设置页、探针全部落空。
  await page.goto(`${WEB}?view=tree&node=${idHub}`, { waitUntil: 'networkidle2', timeout: 30000 })
  await page.waitForSelector(`[data-question-card="${idMulti}"]`, { timeout: 15000 }).catch(() => {})
  await sleep(600)

  // --- [1] 展开题目卡片 ------------------------------------------------------
  const cardFound = await page.evaluate(
    (qid) => !!document.querySelector(`[data-question-card="${qid}"] .cursor-pointer`),
    idMulti,
  )
  check(cardFound, '[1a] 题目卡片存在（前置，否则后面全是空转）')
  await clickSoft(`[data-question-card="${idMulti}"] .cursor-pointer`)
  await waitDom((qid) => !!document.querySelector(`[data-question-card="${qid}"] [data-sub-questions]`), idMulti)
  await sleep(300)

  const subCount = await page.evaluate(
    (qid) => ({
      attr: document.querySelector(`[data-question-card="${qid}"] [data-sub-questions]`)?.getAttribute('data-sub-questions'),
      nodes: document.querySelectorAll(`[data-question-card="${qid}"] [data-sub-question]`).length,
    }),
    idMulti,
  )
  check(subCount.nodes > 0, '[1b] 展开后渲染了小问容器', JSON.stringify(subCount))

  // --- [2] 数量与后端一致 ----------------------------------------------------
  const apiQ = await api('GET', `/api/questions/${idMulti}`)
  const apiSubCount = Array.isArray(apiQ.data?.sub_questions) ? apiQ.data.sub_questions.length : -1
  check(
    apiSubCount === 2 && subCount.nodes === 2 && subCount.attr === '2',
    '[2] 小问数量与后端一致（2 个）',
    `api=${apiSubCount} dom=${subCount.nodes} attr=${subCount.attr}`,
  )

  // --- [3] 标号原样显示 ------------------------------------------------------
  const labels = await page.evaluate(
    (qid) =>
      [...document.querySelectorAll(`[data-question-card="${qid}"] [data-sub-label]`)].map((n) =>
        (n.textContent ?? '').trim(),
      ),
    idMulti,
  )
  check(
    JSON.stringify(labels) === JSON.stringify(['(1)', '(2)']),
    '[3] 标号按后端原样显示',
    labels.join(' / '),
  )

  // --- [4] 默认折叠 ----------------------------------------------------------
  const folded = await page.evaluate((qid) => {
    const card = document.querySelector(`[data-question-card="${qid}"]`)
    const blocks = [...card.querySelectorAll('[data-block^="sub-"]')]
    return {
      blocks: blocks.length,
      // 未展开时 FoldBlock 的内容区不渲染 → 里面不可能有 .katex
      katex: card.querySelectorAll('[data-block^="sub-"] .katex').length,
      collapsed: blocks.every((b) => b.querySelector('button')?.getAttribute('aria-expanded') === 'false'),
    }
  }, idMulti)
  check(folded.blocks > 0, '[4a] 小问内出现了答案/解析折叠块', JSON.stringify(folded))
  check(folded.collapsed === true, '[4b] 全部**默认折叠**（未点开看不到内容）')
  check(folded.katex === 0, '[4c] 折叠状态下小问解析的公式未渲染（证明内容确实没挂载）')

  // --- [5] R41：客观小问的选项是**可点选按钮** + 每问各自显示分值 --------------
  // R29 时这里断言「选项不是按钮」（当时一题多问一律不判分，做成可点选会误导）。
  // R41 给了分值、能按得分率折算，选项**必须**可点——否则用户最初反馈的
  // 「一题多问无法和一般的单选题那样选择选项作答」这个痛点就没解决。
  // ⚠️ 这条是对 R29 行为的**反转**，别改回 `buttons === 0`。
  const optInfo = await page.evaluate((qid) => {
    const card = document.querySelector(`[data-question-card="${qid}"]`)
    const box = card.querySelector('[data-sub-question="1"] [data-sub-options]')
    return {
      attr: box?.getAttribute('data-sub-options') ?? null,
      buttons: box?.querySelectorAll('button').length ?? 0,
      scores: [...card.querySelectorAll('[data-sub-score]')].map((n) => n.getAttribute('data-sub-score')),
      summary: card.querySelector('[data-sub-score-summary]')?.textContent?.trim() ?? '',
    }
  }, idMulti)
  check(optInfo.attr === '2', '[5a] 第 2 个小问渲染了 2 个选项', JSON.stringify(optInfo))
  check(
    optInfo.buttons === 2,
    '[5b] 客观小问的选项是**可点选按钮**（R29 的「只读文本」已反转——要能像单选题那样作答）',
    `buttons=${optInfo.buttons}`,
  )
  check(
    optInfo.scores.length === 2 && optInfo.scores.includes('5'),
    '[5c] 每个小问各自显示分值（第 2 问手写 5 分；第 1 问未写 → 默认 1 分）',
    JSON.stringify(optInfo.scores),
  )
  check(
    optInfo.summary.includes('可自动判分'),
    '[5d] 分值汇总行点明「主观小问需自评」（否则用户会以为总分算错了）',
    optInfo.summary,
  )

  // --- [5e] 选中选项要高亮（小问级选项） -------------------------------------
  // 防的是「静默失效」：styles.css 里未分层的全局 `button{}` 曾盖掉 Tailwind 的
  // `bg-primary/10` / `border-primary`——类名照旧在 DOM 上，样式却没生效，
  // 用户点选项后毫无反馈。这类失效**只有读 computedStyle 抓得到**，
  // 断 className 里有没有那个类是不行的（类一直在）。
  await clickSoft(`[data-question-card="${idMulti}"] [data-sub-choice="1-A"]`)
  await page.mouse.move(5, 5) // 移开鼠标，排除 hover:bg-accent 的干扰
  await sleep(200)
  const hlSub = await page.evaluate((qid) => {
    const on = document.querySelector(`[data-question-card="${qid}"] [data-sub-choice="1-A"]`)
    const off = document.querySelector(`[data-question-card="${qid}"] [data-sub-choice="1-B"]`)
    if (!on || !off) return null
    const a = getComputedStyle(on)
    const b = getComputedStyle(off)
    return { onBg: a.backgroundColor, offBg: b.backgroundColor, onBd: a.borderColor, offBd: b.borderColor }
  }, idMulti)
  check(
    !!hlSub && hlSub.onBg !== hlSub.offBg && hlSub.onBd !== hlSub.offBd,
    '[5e] 选中选项背景与边框都高亮（防「未分层全局 button 样式盖掉工具类」回归）',
    JSON.stringify(hlSub),
  )

  // --- [6] 点第 1 个小问的「答案」→ 只展开这一个 ------------------------------
  await clickSoft(`[data-question-card="${idMulti}"] [data-block="sub-0-answer"] button`)
  await waitDom(
    (qid) =>
      document
        .querySelector(`[data-question-card="${qid}"] [data-block="sub-0-answer"] button`)
        ?.getAttribute('aria-expanded') === 'true',
    idMulti,
  )
  const ans0 = await page.evaluate(
    (qid) =>
      document.querySelector(`[data-question-card="${qid}"] [data-block="sub-0-answer"]`)?.textContent ?? '',
    idMulti,
  )
  check(ans0.includes('-1'), '[6] 第 1 个小问的答案展开后内容正确', ans0.trim().slice(0, 40))

  // --- [7] 第 2 个小问仍折叠（独立折叠） --------------------------------------
  const sub1State = await page.evaluate((qid) => {
    const card = document.querySelector(`[data-question-card="${qid}"]`)
    const b = card.querySelector('[data-block="sub-1-answer"] button')
    return { expanded: b?.getAttribute('aria-expanded') ?? null, text: card.querySelector('[data-block="sub-1-answer"]')?.textContent ?? '' }
  }, idMulti)
  check(sub1State.expanded === 'false', '[7] 第 2 个小问保持折叠（**各小问独立折叠**，互不影响）', String(sub1State.expanded))

  // --- [8] 小问解析里的公式真渲染 --------------------------------------------
  await clickSoft(`[data-question-card="${idMulti}"] [data-block="sub-0-analysis-0"] button`)
  await waitDom(
    (qid) =>
      document.querySelector(`[data-question-card="${qid}"] [data-block="sub-0-analysis-0"] .katex`) !== null,
    idMulti,
  )
  const katexInSub = await page.evaluate(
    (qid) =>
      document.querySelectorAll(`[data-question-card="${qid}"] [data-block="sub-0-analysis-0"] .katex`).length,
    idMulti,
  )
  check(katexInSub > 0, '[8] 小问解析里的 $公式$ 真渲染成 katex（不是原样吐出）', `katex=${katexInSub}`)

  // --- [9] 小问内嵌多解法各自成块 --------------------------------------------
  const sub1Blocks = await page.evaluate((qid) => {
    const card = document.querySelector(`[data-question-card="${qid}"]`)
    return [...card.querySelectorAll('[data-block^="sub-1-analysis-"]')].map((b) =>
      (b.querySelector('button')?.textContent ?? '').trim(),
    )
  }, idMulti)
  check(sub1Blocks.length === 2, '[9a] 第 2 个小问的两种解法各自成块', sub1Blocks.join(' | '))
  check(
    sub1Blocks.some((t) => t.includes('直接求导')) && sub1Blocks.some((t) => t.includes('对称性')),
    '[9b] 解法名用的是 AI/用户写的标题（不是「解析一/解析二」）',
    sub1Blocks.join(' | '),
  )

  // --- [10] 母题不显示空的「答案」块 -----------------------------------------
  const motherAnswer = await page.evaluate(
    (qid) => !!document.querySelector(`[data-question-card="${qid}"] [data-block="answer"]`),
    idMulti,
  )
  check(
    motherAnswer === false,
    '[10] 母题没有总答案时不渲染「答案（无）」空块（否则与各小问的答案自相矛盾）',
  )

  // --- [11] 逐问作答：有客观小问 → 「批改」；全主观 → 「记录作答」 ----------
  const answerArea = await page.evaluate((qid) => {
    const card = document.querySelector(`[data-question-card="${qid}"]`)
    return {
      // R41：作答控件落在**各小问里**，不再是母题下方那个大 Textarea
      controls: card.querySelectorAll('[data-sub-choice], [data-sub-judge], [data-sub-input]').length,
      legacyBulk: !!card.querySelector('[data-sub-answer-input]'),
      buttons: [...card.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim()),
    }
  }, idMulti)
  check(
    answerArea.controls >= 2,
    '[11a] 每个小问各自带着作答控件（R41 起不再是母题下方的大 Textarea）',
    `controls=${answerArea.controls}`,
  )
  check(
    answerArea.legacyBulk === false,
    '[11a2] 旧的「整段作答」多行输入已移除（作答要能落到具体某一问上）',
  )
  check(
    answerArea.buttons.includes('批改') && !answerArea.buttons.includes('记录作答'),
    '[11b] 有客观小问 → 按钮是「批改」（R29 时恒为「记录作答」）',
    answerArea.buttons.filter((t) => t.includes('作答') || t.includes('批改')).join('/'),
  )

  // --- [11c] 关键场景：小问全是主观题 → 退成「记录作答」 ---------------------
  // 这一组专治「只测 short 母题」的盲区（short 本来就不判分，两条实现等价、
  // 是恒真断言）。同时验证**母题选项不许渲染成可点选按钮**：母题是 single 且
  // 有选项，但作答对象是各小问，点了母题选项既不知道算哪一问的分、也判不出来。
  await clickSoft(`[data-question-card="${idChoiceSub}"] .cursor-pointer`)
  await waitDom(
    (qid) => !!document.querySelector(`[data-question-card="${qid}"] [data-sub-questions]`),
    idChoiceSub,
  )
  const choiceSubInfo = await page.evaluate((qid) => {
    const card = document.querySelector(`[data-question-card="${qid}"]`)
    return {
      subs: card.querySelectorAll('[data-sub-question]').length,
      buttons: [...card.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim()),
      subTexts: card.querySelectorAll('[data-sub-input]').length,
      answerOptions: !!card.querySelector('[data-answer-options]'),
    }
  }, idChoiceSub)
  check(choiceSubInfo.subs === 2, '[11c] 选择题母题的小问也渲染了（前置）', String(choiceSubInfo.subs))
  check(
    choiceSubInfo.buttons.includes('记录作答') && !choiceSubInfo.buttons.includes('批改'),
    '[11d] 小问全是主观题 → 按钮是「记录作答」（没有可判分的客观小问，判不出对错）',
    choiceSubInfo.buttons.filter((t) => t.includes('作答') || t.includes('批改')).join('/'),
  )
  check(
    choiceSubInfo.subTexts === 2,
    '[11e] 主观小问各自给一个文本域（标了「仅记录，不计分」）',
    String(choiceSubInfo.subTexts),
  )
  check(
    choiceSubInfo.answerOptions === false,
    '[11f] 有小问时母题选项**不渲染成可点选按钮**（作答对象是各小问，不是公共条件）',
  )

  // --- [12] 零回归：没有小问的题不渲染小问容器 --------------------------------
  await clickSoft(`[data-question-card="${idPlain}"] .cursor-pointer`)
  await waitDom(
    (qid) => !!document.querySelector(`[data-question-card="${qid}"] [data-block="answer"]`),
    idPlain,
  )
  const plainInfo = await page.evaluate((qid) => {
    const card = document.querySelector(`[data-question-card="${qid}"]`)
    return {
      subs: card.querySelectorAll('[data-sub-questions]').length,
      answerBlock: !!card.querySelector('[data-block="answer"]'),
      // R41：作答控件是母题自己的选项按钮（data-answer-options），
      // 且**不该**出现任何小问级控件。旧写法断的是 `[data-sub-answer-input]`
      // （那个大 Textarea 已整个移除），留在那里就成了恒真断言。
      answerOptions: card.querySelector('[data-answer-options]')?.getAttribute('data-answer-options') ?? null,
      subControls: card.querySelectorAll('[data-sub-choice], [data-sub-judge], [data-sub-input]').length,
    }
  }, idPlain)
  check(plainInfo.subs === 0, '[12a] 零回归：普通题完全没有小问容器')
  check(plainInfo.answerBlock === true, '[12b] 零回归：普通题照旧显示「答案」块')
  check(
    plainInfo.answerOptions === '2' && plainInfo.subControls === 0,
    '[12c] 零回归：普通题作答区仍是母题自己的选项按钮，且没有小问级控件',
    `options=${plainInfo.answerOptions} subControls=${plainInfo.subControls}`,
  )

  // --- [13] 就地编辑：点题干进编辑，点卡片外即保存，小问真落库 ----------------
  // R42：去掉了「编辑 / 保存」按钮。点题干 = 进编辑，离开编辑区（点外面）= 保存，
  // 与知识点详情页同一套手感。用普通题来测：它当前没有小问，加一个之后后端必须真有。
  const clickedStem = await clickSoft(`[data-question-card="${idPlain}"] [data-question-stem]`)
  check(clickedStem, '[13a] 点题干即进入编辑（不再有「编辑」按钮）')
  await waitDom((qid) => !!document.querySelector(`[data-question-card="${qid}"] [data-sub-editor]`), idPlain)
  const editorOpen = await page.evaluate(
    (qid) => ({
      subEditor: !!document.querySelector(`[data-question-card="${qid}"] [data-sub-editor]`),
      inlineBox: !!document.querySelector(`[data-question-card="${qid}"] [data-inline-edit]`),
      hasEditBtn: [...document.querySelector(`[data-question-card="${qid}"]`).querySelectorAll('button')].some(
        (b) => (b.textContent ?? '').trim() === '编辑',
      ),
    }),
    idPlain,
  )
  check(editorOpen.subEditor, '[13b] 编辑区出现小问编辑器')
  check(editorOpen.inlineBox && !editorOpen.hasEditBtn, '[13b2] 就地编辑态：出现行内编辑区，且没有「编辑」按钮')

  // 点「+ 添加小问」
  await page.evaluate((qid) => {
    const box = document.querySelector(`[data-question-card="${qid}"] [data-sub-editor]`)
    const btn = [...box.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('添加小问'))
    btn?.click()
  }, idPlain)
  await waitDom((qid) => !!document.querySelector(`[data-question-card="${qid}"] [data-sub-edit-row="0"]`), idPlain)
  check(
    await page.evaluate((qid) => !!document.querySelector(`[data-question-card="${qid}"] [data-sub-edit-row="0"]`), idPlain),
    '[13c] 点「+ 添加小问」后出现一行编辑框',
  )

  // 填：标号 / 提问 / 答案 / 解析（**选项留空**，顺带验证空选项不会变成一个空选项）
  const rowSel = `[data-question-card="${idPlain}"] [data-sub-edit-row="0"]`
  await setValue(`${rowSel} input`, '(甲)')
  await setValue(`${rowSel} textarea:nth-of-type(1)`, `编辑进来的一问 ${TOK}`)
  await setValue(`${rowSel} textarea:nth-of-type(3)`, '甲乙丙')
  await setValue(`${rowSel} textarea:nth-of-type(4)`, '解析正文 $y=2x$')

  // 保存：点编辑区**外**的空白处（失焦保存）——不再有「保存」按钮。
  // 用真实鼠标点，才会命中挂载在 document 上的 mousedown 监听。
  await page.mouse.click(6, 6)
  await sleep(1200)

  const afterSave = await api('GET', `/api/questions/${idPlain}`)
  const savedSubs = Array.isArray(afterSave.data?.sub_questions) ? afterSave.data.sub_questions : []
  check(savedSubs.length === 1, '[13d] 保存后后端确实有 1 个小问（不信 UI 回显，回读确认）', JSON.stringify(savedSubs))
  check(
    savedSubs[0]?.label === '(甲)' && (savedSubs[0]?.answer ?? '') === '甲乙丙',
    '[13e] 标号 / 答案按输入落库',
    JSON.stringify({ label: savedSubs[0]?.label, answer: savedSubs[0]?.answer }),
  )
  check(
    (savedSubs[0]?.options ?? []).length === 0,
    '[13f] 选项留空 → 不产生 options（空字符串不会被当成一个选项）',
    JSON.stringify(savedSubs[0]?.options),
  )

  // --- [14] R41 按分折算：点选项 → 批改 → 逐问得分 + 整题得分率回显 -------
  // 这一组是 R41 的核心承诺：小问有分值、按得分率折算整题对错。
  // 只测「能不能点」是不够的——分值算错、阈值判反都不会报错，只是悄悄判错。
  await clickSoft(`[data-question-card="${idScore}"] .cursor-pointer`)
  await waitDom(
    (qid) => !!document.querySelector(`[data-question-card="${qid}"] [data-sub-questions]`),
    idScore,
  )
  // 分值口径要显示在明面上（用户得能看出「这题为什么是 10 分」）
  const scoreSummary = await page.evaluate((qid) => {
    const card = document.querySelector(`[data-question-card="${qid}"]`)
    return {
      summary: card.querySelector('[data-sub-score-summary]')?.textContent ?? '',
      perSub: [...card.querySelectorAll('[data-sub-score]')].map((n) => n.getAttribute('data-sub-score')),
    }
  }, idScore)
  check(
    scoreSummary.summary.includes('10') && scoreSummary.summary.includes('2 问'),
    '[14a] 分值汇总写明「共 10 分 / 2 问」（不是只显示一个数字）',
    scoreSummary.summary.trim().replace(/\s+/g, ' '),
  )
  check(
    JSON.stringify(scoreSummary.perSub) === JSON.stringify(['6', '4']),
    '[14b] 每问各自显示自己的分值 6 / 4（来自后端 score，不是均分）',
    scoreSummary.perSub.join(' / '),
  )

  // 第 1 问（6 分）点对、第 2 问（4 分）点错 → 6/10 = 60% 恰好达线
  // 刻意让两问的「正确选项」都是 A，靠**只点第 1 问**制造错对混合。
  await clickSoft(`[data-question-card="${idScore}"] [data-sub-choice="0-A"]`)
  await clickSoft(`[data-question-card="${idScore}"] [data-sub-choice="1-B"]`)
  await sleep(200)
  await clickSoft(`[data-question-card="${idScore}"] [data-submit]`)
  await waitDom(
    (qid) => !!document.querySelector(`[data-question-card="${qid}"] [data-quiz-result]`),
    idScore,
  )
  await sleep(300)
  const gradedInfo = await page.evaluate((qid) => {
    const card = document.querySelector(`[data-question-card="${qid}"]`)
    return {
      result: card.querySelector('[data-quiz-result]')?.textContent ?? '',
      perSub: [...card.querySelectorAll('[data-sub-result]')].map((n) => (n.textContent ?? '').trim()),
      retry: !!card.querySelector('[data-retry]'),
    }
  }, idScore)
  check(
    gradedInfo.perSub.length === 2 && gradedInfo.perSub[0].includes('6/6') && gradedInfo.perSub[1].includes('0/4'),
    '[14c] 逐问回显各自的得分：第 1 问 6/6、第 2 问 0/4（答对的按分给分）',
    gradedInfo.perSub.join(' | '),
  )
  check(
    gradedInfo.result.includes('6/10'),
    '[14d] 整题回显「得分 6/10」（不是笼统的对/错）',
    gradedInfo.result.trim().slice(0, 60),
  )
  check(
    gradedInfo.result.includes('60%'),
    '[14e] 回显得分率 60%（用户得能看出「为什么这样算」）',
    gradedInfo.result.trim().slice(0, 60),
  )
  check(
    gradedInfo.result.includes('回答正确'),
    '[14f] 得分率 60% **恰好达线** → 整题判对（阈值是 ≥ 0.6，不是 > 0.6）',
    gradedInfo.result.trim().slice(0, 60),
  )
  check(gradedInfo.retry, '[14g] 批改后出现「再做一次」（历史保留）')

  // --- [15] 控制台无异常 -----------------------------------------------------
  check(errors.length === 0, '[15] 控制台无 JS 异常', errors.slice(0, 2).join(' | '))
} finally {
  await browser.close().catch(() => {})
  // 清理被试数据（这里失败只打印，不掩盖上面的断言结果）
  for (const id of [idMulti, idPlain, idChoiceSub, idScore]) {
    if (id) await api('DELETE', `/api/questions/${id}`).catch(() => {})
  }
  if (idHub) await api('DELETE', `/api/knowledge/${idHub}`).catch(() => {})
}

const okCount = results.filter((r) => r.ok).length
console.log(`\n总计 ${okCount}/${results.length} 通过`)
if (okCount !== results.length) process.exit(1)
