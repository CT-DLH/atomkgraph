// R15 原地编辑器验证（真实浏览器）。
//
// 检测（对应「直接在阅读界面编辑」的三项验收）：
//   [1] 详情页不再有「编辑」按钮，正文区直接是可编辑的 ProseMirror
//   [2] 标题行内可编辑：点击 h2 → 变 input → 改 → 回车提交 → 后端 title 更新
//   [3] 属性折叠面板：默认收起；展开后有 父节点/难度/权重/标签
//   [4] 正文编辑 → 失焦自动保存 → 后端 content 更新；「已保存」提示出现
//   [5] 公式与挖空在编辑态正确渲染（$..$ → .katex，==..== → .akg-cloze）
//   [6] 往返保真：改一个字符再改回来，最终 content 必须与原始完全一致
// 运行：node scripts/verify-inline-editor.mjs （需 server:3939 + vite 在跑）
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
 * 给 React 受控 input 赋值。
 * 直接 `el.value = v` 只改 DOM，React 的 onChange 收不到（React 重写了 value 的 setter，
 * 内部 _valueTracker 会认为「值没变」而跳过合成事件）。
 * 必须调用**原生 setter** 绕过 tracker，再手动派发 input 事件。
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

// —— 挑一个「有公式 + 有挖空」的知识点当被试（最能暴露往返丢字符） ——
const all = await (await fetch(`${API}/api/knowledge`)).json()
let target = null
for (const k of all) {
  const c = k.content ?? ''
  if (c.includes('$') && c.length > 200 && c.includes('\n')) {
    target = k
    break
  }
}
if (!target) {
  console.error('找不到合适的测试知识点（需要含公式与正文）')
  process.exit(1)
}
const original = { title: target.title, content: target.content }
console.log(`被试节点：${target.title}（${target.knowledge_id}，正文 ${target.content.length} 字）\n`)

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage()
await page.setViewport({ width: 1440, height: 900 })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
// 记录非 2xx 的**接口/脚本**请求；静态资源（favicon 之类）不算本次改动的回归
const badResponses = []
page.on('response', (r) => {
  if (r.status() < 400) return
  const u = r.url()
  if (u.includes('favicon')) return
  badResponses.push(`${r.status()} ${u}`)
})
page.on('console', (m) => {
  if (m.type() !== 'error') return
  // 「Failed to load resource: ... 404」这类通用消息无法判断对象，交给 badResponses 精确判定
  if (m.text().includes('Failed to load resource')) return
  errors.push(m.text())
})

// 直达该节点（URL 会话参数：?node=）
await page.goto(`${WEB}?node=${target.knowledge_id}`, { waitUntil: 'networkidle2', timeout: 30000 })
await sleep(1800)

// ── [1] 详情页结构 ──────────────────────────────────────────
const struct = await page.evaluate(() => {
  const detail = document.querySelector('.detail')
  const h2 = detail?.querySelector('h2')
  const prose = detail?.querySelector('.detail-editor .akg-prose')
  // 「编辑」按钮应该没有了：找 .edit-btn 里文字正好是「编辑」的
  const btns = [...(detail?.querySelectorAll('.edit-btn') ?? [])].map((b) => b.textContent?.trim())
  return { hasH2: !!h2, h2Text: h2?.textContent?.trim() ?? '', hasProse: !!prose, btns }
})
check(struct.hasH2, '标题以 h2 渲染（可点击进入行内编辑）', struct.h2Text)
check(struct.hasProse, '正文区直接是 ProseMirror 编辑器（.detail-editor .akg-prose）')
check(!struct.btns.includes('编辑'), '不再有「编辑」按钮', JSON.stringify(struct.btns))
check(struct.btns.includes('历史版本'), '保留了「历史版本」按钮')

const pmEditable = await page.$eval('.detail-editor .akg-prose', (el) => el.getAttribute('contenteditable'))
check(pmEditable === 'true', '编辑器 contenteditable=true（可直接打字）', pmEditable ?? 'null')

// ── [5] 编辑态公式 / 挖空渲染 ──────────────────────────────
const render = await page.evaluate(() => {
  const root = document.querySelector('.detail-editor')
  return {
    katex: root?.querySelectorAll('.katex').length ?? 0,
    inlineMath: root?.querySelectorAll('.akg-math-inline').length ?? 0,
    blockMath: root?.querySelectorAll('.akg-math-block').length ?? 0,
    cloze: root?.querySelectorAll('.akg-cloze').length ?? 0,
    rawDollar: (root?.textContent ?? '').includes('$'),
  }
})
const srcInline = (target.content.match(/(?<!\$)\$(?!\$)[^$\n]+?\$(?!\d)/g) ?? []).length
const srcCloze = (target.content.match(/==[^=\n]+?==/g) ?? []).length
check(
  srcInline === 0 || render.inlineMath > 0,
  `行内公式渲染成节点（源 ${srcInline} 处 → 编辑态 ${render.inlineMath} 个）`,
)
check(srcCloze === 0 || render.cloze > 0, `挖空渲染成节点（源 ${srcCloze} 处 → 编辑态 ${render.cloze} 个）`)
check(render.katex > 0 || srcInline === 0, `katex 实际渲染（${render.katex} 个 .katex）`)

// ── [2] 标题行内编辑 ───────────────────────────────────────
await page.click('.detail-header h2')
await sleep(300)
const titleInput = await page.$('.detail-header input')
check(!!titleInput, '点击标题后出现行内 input')
const newTitle = original.title + '✦'
await setReactInput(page, '.detail-header input', newTitle)
await page.keyboard.press('Enter')
await sleep(1200)
const afterTitle = await (await fetch(`${API}/api/knowledge/${target.knowledge_id}`)).json()
check(afterTitle.knowledge.title === newTitle, '标题已保存到后端', afterTitle.knowledge.title)
// 改回来
await page.click('.detail-header h2')
await sleep(250)
await setReactInput(page, '.detail-header input', original.title)
await page.keyboard.press('Enter')
await sleep(1200)
const restoredTitle = await (await fetch(`${API}/api/knowledge/${target.knowledge_id}`)).json()
check(restoredTitle.knowledge.title === original.title, '标题改回原值', restoredTitle.knowledge.title)

// ── [3] 属性折叠面板 ──────────────────────────────────────
const metaClosed = await page.evaluate(() => {
  const panel = [...document.querySelectorAll('.detail *')].find((el) =>
    el.textContent?.trim().startsWith('属性与设置'),
  )
  if (!panel) return { found: false }
  // 折叠时不应有「父节点」下拉
  return { found: true, hasSelect: !!document.querySelector('.detail select') }
})
check(metaClosed.found, '存在「属性与设置」折叠入口')
check(!metaClosed.hasSelect, '默认处于收起状态（无父节点下拉）')
await page.evaluate(() => {
  const btn = [...document.querySelectorAll('.detail button')].find((b) =>
    b.textContent?.trim().startsWith('属性与设置'),
  )
  btn?.click()
})
await sleep(400)
const metaOpen = await page.evaluate(() => ({
  hasSelect: !!document.querySelector('.detail select'),
  labels: [...document.querySelectorAll('.detail label')].map((l) => l.textContent?.trim()),
}))
check(metaOpen.hasSelect, '展开后出现父节点下拉')
check(
  ['父节点', '类型', '难度', '权重', '标签'].every((x) => metaOpen.labels.some((l) => l?.includes(x))),
  '展开后包含 父节点/类型/难度/权重/标签',
  JSON.stringify(metaOpen.labels),
)

// ── [4] 正文编辑 → 失焦自动保存 ───────────────────────────
// 在文档末尾加一个标记字符，然后点别处失焦
await page.click('.detail-editor .akg-prose')
// 点击后先让编辑器把选区落定。正文中心可能正落在行内公式节点上：
// 不等一帧就按 Ctrl+End，点击产生的 NodeSelection 会在 Ctrl+End **之后**才生效，
// 紧接着输入的两个字符就把那个公式节点替换掉了（表现为「敲两个字丢了一个公式」，
// 与编辑器的 Markdown 往返无关）。
await sleep(250)
await page.keyboard.down('Control')
await page.keyboard.press('End')
await page.keyboard.up('Control')
await page.keyboard.type('ZZ')
await sleep(200)
// 失焦：点页面空白
await page.mouse.click(20, 400)
await sleep(1500)
const afterEdit = await (await fetch(`${API}/api/knowledge/${target.knowledge_id}`)).json()
check(
  afterEdit.knowledge.content.includes('ZZ'),
  '正文编辑后失焦自动保存（后端已含新增字符）',
  `content 长度 ${target.content.length} → ${afterEdit.knowledge.content.length}`,
)

// ── [6] 往返保真 ─────────────────────────────────────────
// 删掉刚加的两个字符，最终应恢复成与原文完全一致的 Markdown
await page.click('.detail-editor .akg-prose')
await sleep(250)
await page.keyboard.down('Control')
await page.keyboard.press('End')
await page.keyboard.up('Control')
await page.keyboard.press('Backspace')
await page.keyboard.press('Backspace')
await sleep(200)
await page.mouse.click(20, 400)
await sleep(1500)
const finalDoc = await (await fetch(`${API}/api/knowledge/${target.knowledge_id}`)).json()
const finalMd = finalDoc.knowledge.content
check(
  finalMd === original.content,
  '往返保真：改一个字符再改回，最终 Markdown 与原始完全一致',
  finalMd === original.content ? '' : `差异长度 ${Math.abs(finalMd.length - original.content.length)}`,
)
if (finalMd !== original.content) {
  // 打印首个差异位置，方便定位
  let i = 0
  while (i < Math.min(finalMd.length, original.content.length) && finalMd[i] === original.content[i]) i++
  console.log(`   首个差异 @${i}:`)
  console.log(`     原: ${JSON.stringify(original.content.slice(Math.max(0, i - 30), i + 30))}`)
  console.log(`     新: ${JSON.stringify(finalMd.slice(Math.max(0, i - 30), i + 30))}`)
}

// ── [7] R22 公式 / 挖空 双击就地编辑 ──────────────────────
// 修的问题：公式/挖空是 atom 节点，插入之后**只能选中删除、无法修改**。
// 想改一个已写进正文的公式，只能删了重插（连同周围文字一起重敲）。
// 现在双击就地出现输入框：Enter / 失焦提交，Esc 取消。
// 用一个「含行内公式」的节点做被试（与上面正文往返的节点解耦，互不干扰）。
const INLINE_RE = /(?<!\$)\$(?!\$)[^$\n]+?\$(?!\d)/g
let mathTarget = target
let mathSrc = target.content ?? ''
if (!INLINE_RE.test(mathSrc)) {
  const found = all.find(
    (k) => (k.content ?? '').length > 100 && new RegExp(INLINE_RE.source, 'g').test(k.content ?? ''),
  )
  if (found) {
    mathTarget = found
    mathSrc = found.content ?? ''
    await page.goto(`${WEB}?node=${mathTarget.knowledge_id}`, { waitUntil: 'networkidle2', timeout: 30000 })
    await sleep(1800)
  }
}
const mathOriginal = mathTarget.content ?? ''
const mathId = mathTarget.knowledge_id

/** 用真实鼠标事件双击第 index 个匹配元素（合成 dblclick 会绕过浏览器的手势判定）。 */
async function dblclickAt(sel, index = 0) {
  const handles = await page.$$(sel)
  const h = handles[index]
  if (!h) return false
  const box = await h.boundingBox()
  if (!box) return false
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { count: 2, delay: 30 })
  await sleep(400)
  return true
}

const beforeProbe = await page.evaluate(() => {
  const nodes = [...document.querySelectorAll('.detail-editor .akg-math-inline')]
  return { count: nodes.length, latex: nodes[0]?.getAttribute('data-latex') ?? null }
})
const mathInlineCount = beforeProbe.count
const beforeLatex = beforeProbe.latex

if (!beforeLatex) {
  check(false, '[7] 找不到可编辑的行内公式（无法验证双击编辑）')
} else {
  const clicked = await dblclickAt('.detail-editor .akg-math-inline', 0)
  check(clicked, '双击行内公式（真实鼠标事件）')

  const formState = await page.evaluate(() => {
    const node = document.querySelector('.detail-editor .akg-math-inline')
    const inp = node?.querySelector('input.akg-attr-input')
    return inp
      ? { value: inp.value, focused: document.activeElement === inp, tag: inp.tagName }
      : null
  })
  check(!!formState, '双击后原位出现编辑框（不再需要「删掉重插」）')
  check(
    !!formState && formState.value === beforeLatex,
    '编辑框预填当前 LaTeX（改而不是重写）',
    formState ? JSON.stringify(formState.value) : 'null',
  )
  check(!!formState && formState.focused, '编辑框自动获得焦点且内容全选（可直接覆盖输入）')

  // ── [7a] Enter 提交 → 写回正文 → 落库 ──
  // 用短 LaTeX 替换（编辑器已全选，输入即覆盖）：改的是「同一处公式」，
  // 而不是「删掉重插」——正是这次要修的行为。
  const shortLatex = 'a+b'
  await page.keyboard.type(shortLatex)
  await page.keyboard.press('Enter')
  await sleep(1600)
  const domAfter = await page.evaluate(() => {
    const node = document.querySelector('.detail-editor .akg-math-inline')
    return {
      latex: node?.getAttribute('data-latex') ?? null,
      hasInput: !!node?.querySelector('input.akg-attr-input'),
      katex: node?.querySelectorAll('.katex').length ?? 0,
      total: document.querySelectorAll('.detail-editor .akg-math-inline').length,
    }
  })
  check(domAfter.latex === shortLatex, 'Enter 提交后节点属性已更新', String(domAfter.latex))
  check(!domAfter.hasInput, '提交后编辑框退出（回到公式渲染态）')
  check(domAfter.katex > 0, '提交后重新渲染成 katex（不是残留的输入框）')
  check(domAfter.total === mathInlineCount, '公式节点数量不变（没被 ProseMirror 当成脏 DOM 删掉）')
  const afterMath = await (await fetch(`${API}/api/knowledge/${mathId}`)).json()
  check(
    (afterMath.knowledge.content ?? '').includes(`$${shortLatex}$`),
    '公式改动已随提交落库（接口 content 已含新 LaTeX）',
    `content 是否含 $${shortLatex}$`,
  )

  // ── [7b] Esc 取消 → 不留痕迹 ──
  await dblclickAt('.detail-editor .akg-math-inline', 0)
  await page.keyboard.type('escape-me')
  await page.keyboard.press('Escape')
  await sleep(300)
  const afterEsc = await page.evaluate(() => {
    const node = document.querySelector('.detail-editor .akg-math-inline')
    return {
      latex: node?.getAttribute('data-latex') ?? null,
      hasInput: !!node?.querySelector('input.akg-attr-input'),
    }
  })
  check(afterEsc.latex === shortLatex, 'Esc 取消：节点值未被输入框内容污染', String(afterEsc.latex))
  check(!afterEsc.hasInput, 'Esc 取消：编辑框已退出')
  const afterEscApi = await (await fetch(`${API}/api/knowledge/${mathId}`)).json()
  check(
    !(afterEscApi.knowledge.content ?? '').includes('escape-me'),
    'Esc 取消：后端也没被写入（真的没提交）',
  )

  // ── [7c] 改回原值 → 与原始 Markdown 完全一致 ──
  await dblclickAt('.detail-editor .akg-math-inline', 0)
  await page.keyboard.type(beforeLatex)
  await page.keyboard.press('Enter')
  await sleep(1600)
  const restored = await (await fetch(`${API}/api/knowledge/${mathId}`)).json()
  const restoredOk = restored.knowledge.content === mathOriginal
  if (!restoredOk) {
    // 兜底：万一输入长 LaTeX 时丢字符，直接把原文写回，别把测试数据留在脏状态
    await fetch(`${API}/api/knowledge/${mathId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: mathOriginal }),
    })
  }
  check(
    restoredOk,
    '改回原值后正文与原始 Markdown 完全一致（往返保真）',
    restoredOk ? '' : `${mathOriginal.length} → ${restored.knowledge.content.length}（已用接口兜底还原）`,
  )

  // ── [7d] 双击挖空 → 两个输入框（答案 + 提示） ──
  // 挖空与公式是同一类 atom 节点（插入后同样只能删不能改），用同一套就地编辑。
  // 当前页若没有挖空，另找一个含挖空的节点来验（不去改被试节点的选取口径，
  // 免得影响上面 [1]-[6] 的既有断言）。
  if (!(await page.evaluate(() => !!document.querySelector('.detail-editor .akg-cloze')))) {
    // 注意：不能用 `==[^=]+==` 在 Markdown 里猜——正文里的代码块常有 `count==0` 这种
    // 假挖空（实测就是这样误判的）。以**页面真的渲染出 .akg-cloze** 为准，逐个试。
    const cands = all.filter((k) => (k.content ?? '').includes('==')).slice(0, 12)
    let ready = false
    for (const k of cands) {
      await page.goto(`${WEB}?node=${k.knowledge_id}`, { waitUntil: 'networkidle2', timeout: 30000 })
      await sleep(1200)
      ready = await page.evaluate(() => !!document.querySelector('.detail-editor .akg-cloze'))
      if (ready) break
    }
    if (!ready) check(false, '[7d] 试了若干含 == 的节点，都没渲染出挖空')
  }
  const clozeBefore = await page.evaluate(() => {
    const n = document.querySelector('.detail-editor .akg-cloze')
    return n ? { answer: n.getAttribute('data-answer') ?? '', hint: n.getAttribute('data-hint') ?? '' } : null
  })
  if (!clozeBefore) {
    check(false, '[7d] 页面上找不到挖空节点')
  } else {
    await dblclickAt('.detail-editor .akg-cloze', 0)
    const clozeForm = await page.evaluate(() =>
      [...document.querySelectorAll('.detail-editor .akg-cloze input.akg-attr-input')].map((i) => i.value),
    )
    check(clozeForm.length === 2, '双击挖空 → 出现两个输入框（答案 + 提示）', JSON.stringify(clozeForm))
    check(
      clozeForm[0] === clozeBefore.answer && clozeForm[1] === clozeBefore.hint,
      '挖空编辑框预填 答案/提示',
      JSON.stringify(clozeForm),
    )

    // 提交：改答案 → Enter → 落库（挖空走的是同一条「控件提交即保存」通道）
    const newAnswer = clozeBefore.answer + 'X'
    await page.keyboard.type(newAnswer)
    await page.keyboard.press('Enter')
    await sleep(1600)
    const clozeAfter = await page.evaluate(
      () => document.querySelector('.detail-editor .akg-cloze')?.getAttribute('data-answer') ?? null,
    )
    check(clozeAfter === newAnswer, '挖空答案提交后节点已更新', String(clozeAfter))
    const clozeApi = await (await fetch(`${API}/api/knowledge/${clozeTargetId()}`)).json()
    check(
      (clozeApi.knowledge.content ?? '').includes(`==${newAnswer}`),
      '挖空改动已落库（接口 content 含 ==新答案）',
    )

    // 还原
    await dblclickAt('.detail-editor .akg-cloze', 0)
    await page.keyboard.type(clozeBefore.answer)
    await page.keyboard.press('Enter')
    await sleep(1600)
    const clozeRestored = await (await fetch(`${API}/api/knowledge/${clozeTargetId()}`)).json()
    check(
      !(clozeRestored.knowledge.content ?? '').includes(`==${newAnswer}`),
      '挖空已还原（不在测试数据里留下痕迹）',
      (clozeRestored.knowledge.content ?? '').includes(`==${newAnswer}`) ? '还原失败' : '',
    )
  }
}

/** 当前页面停留的节点 id（可从 URL 的 ?node= 读）。 */
function clozeTargetId() {
  return new URL(page.url()).searchParams.get('node')
}

check(errors.length === 0, '浏览器控制台无 JS 异常', errors.slice(0, 3).join(' | '))
check(badResponses.length === 0, '无失败的网络请求（接口/脚本）', badResponses.slice(0, 3).join(' | '))

await browser.close()

const pass = results.filter((r) => r.ok).length
console.log(`\n总计 ${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)
