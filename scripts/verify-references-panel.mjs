// R24 参考文献（网页端）验证 —— 真实浏览器。
//
// 这一层专门验「**用户看到的样子**」，因为「附在内容最后」是个视觉承诺：
// 后端字段存对了、导出件也对了，网页上仍可能没渲染、渲染到正文前面、
// 或者把空清单渲染成一个孤零零的标题。
//
// 覆盖：
//   [1] 有文献的知识点：正文之后出现 [data-knowledge-references]，条数与 data-reference-count 一致
//   [2] 位置正确：参考文献块在**正文之后**（用 DOM 顺序断言，不看样式）
//   [3] 条目内容正确（剥掉了列表标记，重新编号为 1./2.）
//   [4] Markdown 链接真的渲染成 <a href>（而不是原样显示方括号）
//   [5] 无文献的知识点：整块不存在（不留空标题）
//   [6] 属性折叠面板里有 `[data-meta-references]`，且预填了现有文献
//   [7] 在面板里改文献 → 失焦保存 → 后端真的变了，且页面上的块随之更新
//   [8] 清空文献 → 页面上的块消失
//
// 运行：AKG_WEB=http://localhost:5173/ node scripts/verify-references-panel.mjs
//   （需 server:3939 + web dev server 在跑；web 地址可用 AKG_WEB 覆盖）
//
// 变异测试（改完务必确认脚本会变红）：
//   · 注掉 App.tsx 里的 <KnowledgeReferences ... /> → [1]/[2]/[3]/[4] 必须红
//   · 把 KnowledgeReferences 里 `refs.length === 0` 的早返回去掉 → [5] 必须红
//   · 注掉 MetaPanel 里的 <Textarea data-meta-references .../> → [6]/[7] 必须红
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

// ── 被试数据：两个临时知识点，跑完删除（不动用户任何数据） ────────────────
const REF1 = '《高等数学》同济七版 §3.2 P112'
const REF2 = '[维基百科·中值定理](https://zh.wikipedia.org/wiki/中值定理)'
const withRefs = await api('POST', '/api/knowledge', {
  title: '__R24 参考文献验证__',
  content: '这里是讲解正文（正文必须排在参考文献之前）。',
  // 第一条故意带 `1. ` 前缀：验「渲染前会剥掉、重新编号」这条链路端到端成立
  references: [`1. ${REF1}`, REF2],
})
const idWithRefs = withRefs.data.knowledge_id
const withoutRefs = await api('POST', '/api/knowledge', {
  title: '__R24 无文献验证__',
  // ⚠️ 正文里**不能**出现「参考文献」四个字：否则 [9b] 的「详情区里不该有这四个字」
  // 会被正文自己触发而永远红。断言的前提条件必须能被自证。
  content: '这个知识点不带任何出处。',
})
const idWithoutRefs = withoutRefs.data.knowledge_id
if (!idWithRefs || !idWithoutRefs) {
  console.error('被试数据创建失败：', JSON.stringify(withRefs), JSON.stringify(withoutRefs))
  process.exit(1)
}
console.log(`被试知识点 ${idWithRefs}（2 条文献）/ ${idWithoutRefs}（无文献）\n`)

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

/** 点击但**不因元素缺失而抛异常**：缺元素应当变成一条红色断言，而不是带走整轮。 */
const clickSoft = async (sel) => {
  try {
    await page.click(sel)
  } catch {
    /* 元素不存在时由上层的断言报红 */
  }
}

// ⚠️ 必须带上 `view=tree`：App.tsx 的 readSession() 在 URL 缺 view 时会**回落
// localStorage**，于是「上次停在设置页」会让 ?node=X 被恢复成设置页、探针全部落空。
await page.goto(`${WEB}?view=tree&node=${idWithRefs}`, { waitUntil: 'networkidle2', timeout: 30000 })
await page.waitForSelector(`[data-knowledge-references]`, { timeout: 10000 }).catch(() => {})
await sleep(800)

// --- [1]-[4] 有文献的知识点 -------------------------------------------------
const info = await page.evaluate(() => {
  const box = document.querySelector('[data-knowledge-references]')
  if (!box) return { exists: false }
  const lis = [...box.querySelectorAll('li')]
  const anchors = [...box.querySelectorAll('a')].map((a) => a.getAttribute('href'))
  const heading = box.querySelector('h3')
  // DOM 顺序：正文编辑器/渲染块 与 参考文献块 谁在前
  const body = document.querySelector('.detail-editor') ?? document.querySelector('.markdown')
  const order =
    body && body.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING ? 'after' : 'before'
  return {
    exists: true,
    count: box.getAttribute('data-reference-count'),
    liCount: lis.length,
    texts: lis.map((li) => li.textContent.trim()),
    heading: heading ? heading.textContent.trim() : null,
    anchors,
    order,
  }
})
check(info.exists === true, '[1a] 有文献的知识点渲染出 [data-knowledge-references]')
check(info.count === '2', '[1b] data-reference-count = 2（与 data-* 对得上，后续断言就有了前提）', String(info.count))
check(info.liCount === 2, '[1c] 列表项数 = 2（不是 0 也不是 4）', String(info.liCount))
check(info.heading === '参考文献', '[1d] 小标题是「参考文献」', String(info.heading))
check(
  info.texts?.[0]?.includes(REF1) && !info.texts?.[0]?.includes(`1. ${REF1}`),
  '[2] 第一条渲染时剥掉了输入里的 `1. ` 前缀（否则会出现「1. 1. …」）',
  JSON.stringify(info.texts?.[0]),
)
check(
  info.texts?.[1]?.includes('维基百科·中值定理') && !info.texts?.[1]?.includes(']('),
  '[3] 第二条的 Markdown 链接文本正常（方括号语法没被当字面量显示）',
  JSON.stringify(info.texts?.[1]),
)
check(
  (info.anchors ?? []).some((h) => h && h.includes('zh.wikipedia.org')),
  '[4] 链接真的渲染成了 <a href>（复用 MarkdownView 的好处）',
  JSON.stringify(info.anchors),
)
check(info.order === 'after', '[5] 参考文献排在**正文之后**（「附在内容最后」的视觉承诺）', String(info.order))

// --- [6] 属性面板里的编辑框 -------------------------------------------------

await page.evaluate(() => {
  // 展开「属性与设置」抽屉（按钮文案是固定的，按文本点更稳）
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('属性与设置'))
  if (btn) btn.click()
})
await sleep(400)
const taValue = await page.evaluate(() => {
  const ta = document.querySelector('[data-meta-references]')
  return ta ? ta.value : null
})
check(taValue !== null, '[6a] 属性面板里存在 [data-meta-references] 编辑框', taValue === null ? '未找到' : '找到了')
check(
  typeof taValue === 'string' && taValue.includes(REF1) && taValue.split('\n').length === 2,
  '[6b] 编辑框预填了现有两条文献（一行一条）',
  JSON.stringify(taValue),
)

// --- [7] 在面板里改文献 → 失焦保存 → 后端与页面都更新 ----------------------
// ⚠️ 必须先 `focus()` 再 `blur()`：对**没有焦点**的元素调 blur() 不会派发任何事件，
// React 的 onBlur（基于 focusout）也就永远不触发——「改完没保存」的现象与
// 「保存链路坏了」一模一样，很容易误判成实现有 bug（本次实测踩到）。
const commitRefs = async (text) => {
  await page.evaluate((v) => {
    const ta = document.querySelector('[data-meta-references]')
    if (!ta) return
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, v)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    ta.focus()
    ta.blur()
  }, text)
  await sleep(1200)
}
await commitRefs('改后的唯一一条文献')
const afterApi = await api('GET', `/api/knowledge/${idWithRefs}`)
check(
  JSON.stringify(afterApi.data.knowledge.references) === JSON.stringify(['改后的唯一一条文献']),
  '[7a] 面板里改完失焦 → 后端真的只剩一条（不是只在输入框里好看）',
  JSON.stringify(afterApi.data.knowledge.references),
)
const afterDom = await page.evaluate(() => {
  const box = document.querySelector('[data-knowledge-references]')
  return box
    ? { count: box.getAttribute('data-reference-count'), text: box.textContent.trim() }
    : { count: null, text: null }
})
check(
  afterDom.count === '1' && (afterDom.text ?? '').includes('改后的唯一一条文献'),
  '[7b] 页面上的块同步变成 1 条且内容更新（无需刷新）',
  JSON.stringify(afterDom),
)

// --- [8] 清空 → 块消失 ------------------------------------------------------
await commitRefs('')
check(
  JSON.stringify((await api('GET', `/api/knowledge/${idWithRefs}`)).data.knowledge.references) === '[]',
  '[8a] 清空后后端为空数组',
)
check(
  (await page.evaluate(() => !!document.querySelector('[data-knowledge-references]'))) === false,
  '[8b] 清空后页面上整块消失（不留一个空标题）',
)

// --- [9] 无文献的知识点：整块不该存在 ---------------------------------------
await page.goto(`${WEB}?view=tree&node=${idWithoutRefs}`, { waitUntil: 'networkidle2', timeout: 30000 })
await sleep(1500)
const noRefsDom = await page.evaluate(() => ({
  node: document.querySelector('.detail-editor') ? 'detail-rendered' : 'no-detail',
  box: !!document.querySelector('[data-knowledge-references]'),
  // 只看**正文区域**：侧栏/题目面板里的字眼与本特性无关，不该被算进来。
  // （全局 body.textContent 会带上其它区块的文本，断言会因为无关元素误红/误绿。）
  detailText: document.querySelector('.detail')?.textContent ?? '',
}))
check(noRefsDom.box === false, '[9a] 无文献的知识点不渲染这一块')
check(
  noRefsDom.detailText.includes('这个知识点不带任何出处') && !noRefsDom.detailText.includes('参考文献'),
  '[9b] 详情区里连「参考文献」四个字都不出现（不留空标题）',
  `detail=${noRefsDom.node}`,
)

check(errors.length === 0, '[10] 浏览器控制台无 JS 异常', errors.slice(0, 3).join(' | '))

await browser.close()

// ── 清理 ──────────────────────────────────────────────────────────────────
if (idWithRefs) await api('DELETE', `/api/knowledge/${idWithRefs}`)
if (idWithoutRefs) await api('DELETE', `/api/knowledge/${idWithoutRefs}`)
console.log('（已清理测试数据）')

const pass = results.filter((r) => r.ok).length
console.log(`\n总计 ${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)
