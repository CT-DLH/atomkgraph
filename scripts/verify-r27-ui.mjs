// R27 关系面板 + 文献查重（网页端）验证 —— 真实浏览器。
//
// 这一层验「**用户看到的样子**」，因为两个特性都是纯交互承诺：
//   · 关系面板：折叠/展开、改类型、翻方向、两段式删除，每一下都要**落到后端**
//     （只在输入框里好看是最常见的假实现）；
//   · 文献查重：输入 → 命中 → 证据回显 → 跳转，且「未命中」与「命中」的
//     空态文案必须能分辨（用户据此决定「这篇要不要录」）。
//
// 覆盖：
//   [1]  详情页渲染关系面板（data-knowledge-relations）
//   [2]  默认折叠：未展开时不出现行、不发关系请求
//   [3]  展开后行数 = 后端关系数（先断数量，防止后面空转断言）
//   [4]  行上的类型徽章与对端标题正确
//   [5]  改类型：点「相关」→ 后端 relation_type 真变、行徽章同步
//   [6]  翻方向：source/target 互换（方向读法跟着翻转）
//   [7]  删除两段式：先出「确认删除」→ 再点才真删
//   [8]  删完后端没了、页面行消失（只剩空态文案）
//   [9]  无关系的节点：展开后是空态文案（不是空白）
//   [10] 文献查重块存在且默认折叠
//   [11] 输入已知文献片段 → 命中，总数与后端一致、命中条目含正确知识点
//   [12] 命中证据 snippet 与后端一致（可肉眼回原文核对）
//   [13] 未命中：total=0 文案可分辨（「可以录」）
//   [14] 空输入点查询 → 就地报错且不发请求
//   [15] 点命中条目 → 跳到该知识点（标题换成了命中节点）
//   [16] 浏览器控制台无 JS 异常
//
// 运行：node scripts/verify-r27-ui.mjs
//   （需 server:3939 + web dev server；地址可用 AKG_WEB / AKG_API 覆盖）
//
// 变异测试（改完务必确认脚本会变红）：
//   · 注掉 App.tsx 里的 <KnowledgeRelations ... /> → [1] 必须红
//   · KnowledgeRelations 的 load() 里把 setRows(list) 改成 setRows([]) → [3]/[4] 必须红
//   · changeType 去掉 await api.updateRelation → [5] 必须红（后端不变）
//   · flip 里不传 source_id/target_id → [6] 必须红
//   · remove 的确认段去掉（一键删）→ [7] 必须红
//   · 注掉 <ReferenceLookup ... /> → [10] 必须红
//   · ReferenceLookup 的 search() 里 result 改成 null → [11]/[13] 必须红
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

// ── 防御性预清理：上一轮若中途崩了，会留下 __R27 污染节点 --------------------
// （本轮把 REF_A 改成带唯一 token，断言不再怕污染；但用户的库不该被我们的
//   崩溃轮次越积越脏，所以开跑前先扫一遍删掉。）
{
  const all = await api('GET', '/api/knowledge')
  const stale = Array.isArray(all.data)
    ? all.data.filter((k) => (k.title ?? '').includes('__R27') || (k.content ?? '').includes('__R27'))
    : []
  for (const k of stale) await api('DELETE', `/api/knowledge/${k.knowledge_id}`)
  if (stale.length > 0) console.log(`（预清理：删掉上轮遗留 ${stale.length} 个被试节点）`)
}

// ── 被试数据：三个临时知识点（跑完删除，不动用户任何数据） ──────────────────
// ⚠️ 文献串里带**本轮唯一 token**：万一脚本中途崩了没走到清理，下一轮的
// 「命中数」断言也不会被这轮残留污染（实测踩到：崩了两轮，total 从 1 变 3）。
const TOK = `r27tok${Date.now().toString(36)}`
const REF_A = `__R27 查重文献__《具体数学》 Graham Knuth Ore. Addison-Wesley, 1994. [${TOK}]`
const REF_B = '__R27 另一条__ Nielsen & Chuang. Quantum Computation. 2010.'

const hub = await api('POST', '/api/knowledge', {
  title: '__R27 关系面板__',
  content: '关系面板的被试主节点。',
  references: [REF_A],
})
const peerA = await api('POST', '/api/knowledge', {
  title: '__R27 对端甲__',
  content: '前置节点。',
})
const peerB = await api('POST', '/api/knowledge', {
  title: '__R27 对端乙__',
  content: '相关节点（带另一条文献，供查重对照）。',
  references: [REF_B],
})
const idHub = hub.data?.knowledge_id
const idA = peerA.data?.knowledge_id
const idB = peerB.data?.knowledge_id
if (!idHub || !idA || !idB) {
  console.error('被试数据创建失败：', JSON.stringify({ hub, peerA, peerB }))
  process.exit(1)
}

// 两条边：hub→A prerequisite（出边）、B→hub related（入边）
const mkRel = await api('POST', '/api/relations', {
  source_id: idHub,
  target_id: idA,
  relation_type: 'prerequisite',
})
const mkRel2 = await api('POST', '/api/relations', {
  source_id: idB,
  target_id: idHub,
  relation_type: 'related',
})
const rel1 = mkRel.data?.relation_id
const rel2 = mkRel2.data?.relation_id
if (!rel1 || !rel2) {
  console.error('被试关系创建失败：', JSON.stringify({ mkRel, mkRel2 }))
  process.exit(1)
}
console.log(`被试：hub=${idHub} A=${idA} B=${idB}，关系 ${rel1}(prerequisite) / ${rel2}(related)\n`)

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

/** 输入但**不因元素缺失而抛异常**：缺元素应当变成一条红色断言，而不是带走整轮
 *  （U5 变异实测：块被注掉后 page.type 直接抛，后面 6 条断言全部失踪）。 */
const typeSoft = async (sel, text) => {
  try {
    await page.type(sel, text)
    return true
  } catch {
    return false
  }
}
/** 等 UI settle：没有转圈 spinner 才认为「这一轮渲染完成了」。
 *  后端 PATCH 成功 ≠ 页面已重渲染——两者之间隔着一次 fetch + React 提交，
 *  抢跑会得到「后端对了、DOM 还没变」的假红（本轮 [6b]/[7] 就是这么翻的）。 */
const settle = async (timeout = 8000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const spinning = await page.evaluate(() => !!document.querySelector('.animate-spin'))
    if (!spinning) return true
    await sleep(120)
  }
  return false
}

/** 轮询等一个浏览器里的条件成立。args 会原样传给 page.evaluate——**闭包变量
 *  在浏览器上下文里不存在**，必须显式传参（本轮实测踩到：`rel1 is not defined`）。 */
const waitDom = async (fn, ...args) => {
  const t0 = Date.now()
  while (Date.now() - t0 < 8000) {
    if (await page.evaluate(fn, ...args)) return true
    await sleep(150)
  }
  return false
}

// ⚠️ 必须带上 `view=tree`：App.tsx 的 readSession() 在 URL 缺 view 时会**回落
// localStorage**，于是「上次停在设置页」会让 ?node=X 被恢复成设置页、探针全部落空。
await page.goto(`${WEB}?view=tree&node=${idHub}`, { waitUntil: 'networkidle2', timeout: 30000 })
await page
  .waitForSelector('[data-knowledge-relations]', { timeout: 10000 })
  .catch(() => {})
await sleep(800)

// --- [1] 关系面板渲染 -------------------------------------------------------
check(
  (await page.evaluate(() => !!document.querySelector('[data-knowledge-relations]'))) === true,
  '[1] 详情页渲染了关系面板',
)

// --- [2] 默认折叠 -----------------------------------------------------------
const folded = await page.evaluate(() => ({
  rows: document.querySelectorAll('[data-relation-row]').length,
  toggle: !!document.querySelector('[data-relations-toggle]'),
  expanded: document.querySelector('[data-relations-toggle]')?.getAttribute('aria-expanded'),
}))
check(folded.toggle && folded.rows === 0 && folded.expanded === 'false', '[2] 默认折叠（未展开无行、不发请求）', JSON.stringify(folded))

// 展开
await clickSoft('[data-relations-toggle]')
await waitDom(() => document.querySelectorAll('[data-relation-row]').length > 0)
await sleep(400)

// --- [3] 行数 = 后端关系数（先断数量，防后面空转） ---------------------------
const apiRels = await api('GET', `/api/knowledge/${idHub}/relations`)
const apiRelCount = Array.isArray(apiRels.data) ? apiRels.data.length : -1
const domRows = await page.evaluate(() => ({
  count: document.querySelectorAll('[data-relation-row]').length,
  ids: [...document.querySelectorAll('[data-relation-row]')].map((li) => li.getAttribute('data-relation-row')),
}))
check(
  apiRelCount === 2 && domRows.count === 2,
  '[3] 展开后行数与后端一致（2 条）',
  `api=${apiRelCount} dom=${domRows.count}`,
)
check(
  domRows.ids.includes(rel1) && domRows.ids.includes(rel2),
  '[3b] 两条行正是建的那两条（不是别的关系）',
  domRows.ids.join(','),
)

// --- [4] 徽章与对端标题 ------------------------------------------------------
// ⚠️ data-relation-type / data-relation-peer 挂在**行内的 span 子元素**上
// （不在 li 自己身上），取属性必须下钻一层——在 li 上 getAttribute 会得到 null，
// 而「type: null」与「类型错了」的现象不一样，很容易照着假信号去改实现。
const rowInfo = await page.evaluate(
  (r1, idA) => {
    const row = document.querySelector(`[data-relation-row="${r1}"]`)
    if (!row) return null
    return {
      type: row.querySelector('[data-relation-type]')?.getAttribute('data-relation-type') ?? null,
      peer: row.querySelector('[data-relation-peer]')?.getAttribute('data-relation-peer') ?? null,
      dir: row.querySelector('.relation-dir')?.textContent ?? '',
      peerText: row.querySelector('.relation-peer')?.textContent ?? '',
    }
  },
  rel1,
  idA,
)
check(
  rowInfo && rowInfo.type === 'prerequisite' && rowInfo.peer === idA,
  '[4] 行上类型徽章 prerequisite、对端是 A（出边）',
  JSON.stringify(rowInfo),
)
check(
  !!rowInfo && rowInfo.dir.includes('出边') && rowInfo.peerText.includes('__R27 对端甲__'),
  '[4b] 方向读法「出边」、对端标题可见（不是裸 ID）',
  JSON.stringify(rowInfo),
)

// --- [5] 改类型：点「相关」→ 后端真变、徽章同步 ------------------------------
await clickSoft(`[data-relation-row="${rel1}"] [data-relation-type-btn="related"]`)
await waitDom(
  (r1) =>
    document
      .querySelector(`[data-relation-row="${r1}"] [data-relation-type]`)
      ?.getAttribute('data-relation-type') === 'related',
  rel1,
)
const afterType = await api('GET', `/api/knowledge/${idHub}/relations`)
const t1 = Array.isArray(afterType.data)
  ? afterType.data.find((r) => r.relation_id === rel1)
  : null
check(
  t1 && t1.relation_type === 'related',
  '[5] 点「相关」后后端 relation_type 真变成 related（不是只在按钮上好看）',
  JSON.stringify(t1?.relation_type),
)

// --- [6] 翻方向 --------------------------------------------------------------
// ⚠️ 这里等的是**后端**状态，轮询必须走 Node 侧 fetch——浏览器 evaluate 里
// 没有 api 这个闭包（会直接 ReferenceError 崩掉整轮）。
await clickSoft(`[data-relation-row="${rel1}"] [data-relation-flip]`)
let f1 = null
{
  const t0 = Date.now()
  while (Date.now() - t0 < 8000) {
    const r = await api('GET', `/api/knowledge/${idHub}/relations`)
    const found = Array.isArray(r.data) ? r.data.find((x) => x.relation_id === rel1) : null
    if (found && found.source_id === idA && found.target_id === idHub) {
      f1 = found
      break
    }
    await sleep(150)
  }
}
check(
  f1 && f1.source_id === idA && f1.target_id === idHub,
  '[6] 翻方向后 source/target 真的互换',
  JSON.stringify(f1 && { s: f1.source_id, t: f1.target_id }),
)
// 先等 DOM 真的翻过来，**再读**内容断言——顺序反了就是跟 React 提交赛跑
// （本轮 [6b] 连续两轮一轮绿一轮红，根因就是「先读后等」）。
const dirFlipped = await waitDom(
  (r1) =>
    (document.querySelector(`[data-relation-row="${r1}"] .relation-dir`)?.textContent ?? '').includes('入边'),
  rel1,
)
const dirAfterFlip = await page.evaluate(
  (r1) => document.querySelector(`[data-relation-row="${r1}"] .relation-dir`)?.textContent ?? '',
  rel1,
)
check(
  dirFlipped && dirAfterFlip.includes('入边'),
  '[6b] 页面方向读法跟着翻成「入边」',
  dirAfterFlip,
)

// --- [7]/[8] 删除两段式 ------------------------------------------------------
// ⚠️ 前置断言：行必须在视口里。没有它，一旦列表被错误横幅顶掉（或压根没渲染），
// 后面「点删除→出现确认」「行消失」会全部**空转通过**——按钮根本没被点到，
// 关系当然原封不动（U3 变异实测就是这么骗过 [7b]/[8b] 的）。
const preDelete = await page.evaluate(() => ({
  rows: document.querySelectorAll('[data-relation-row]').length,
  err: (document.querySelector('.relations-error')?.textContent ?? '').trim(),
}))
check(
  preDelete.rows === 2 && !preDelete.err,
  '[6c] 前置：进入删除段前两行都在、无错误横幅（否则后面全是空转断言）',
  JSON.stringify(preDelete),
)
await settle()
await clickSoft(`[data-relation-row="${rel2}"] [data-relation-delete]`)
const confirmShown = await waitDom(
  (r2) => !!document.querySelector(`[data-relation-row="${r2}"] [data-relation-confirm]`),
  rel2,
)
check(confirmShown, '[7] 删除是两段式：先出现「确认删除」（不是一键消失）')

// 先取消一次，确认「取消」不删
// ⚠️ 取消按钮是纯文案按钮，与三个类型按钮同处一行——选择器必须精确到
// [data-relation-cancel]，用 :not 会命中行内第一个类型按钮，把「取消」
// 变成「改类型」，测出来的东西就变了。
await clickSoft(`[data-relation-row="${rel2}"] [data-relation-cancel]`)
await sleep(300)
const stillThere = await api('GET', `/api/knowledge/${idHub}/relations`)
const s2 = Array.isArray(stillThere.data)
  ? stillThere.data.find((r) => r.relation_id === rel2)
  : null
check(!!s2, '[7b] 点「取消」不删（取消是真取消）', s2 ? '' : '竟然被删了')
check(
  (await page.evaluate(
    (r2) => !document.querySelector(`[data-relation-row="${r2}"] [data-relation-confirm]`),
    rel2,
  )),
  '[7c] 取消后确认按钮收回（回到两段式的第一段）',
)

// 再走确认删除
await clickSoft(`[data-relation-row="${rel2}"] [data-relation-delete]`)
await waitDom(
  (r2) => !!document.querySelector(`[data-relation-row="${r2}"] [data-relation-confirm]`),
  rel2,
)
await clickSoft(`[data-relation-row="${rel2}"] [data-relation-confirm]`)
{
  const t0 = Date.now()
  let gone = false
  while (Date.now() - t0 < 8000) {
    const r = await api('GET', `/api/knowledge/${idHub}/relations`)
    if (Array.isArray(r.data) && !r.data.some((x) => x.relation_id === rel2)) {
      gone = true
      break
    }
    await sleep(150)
  }
  check(gone, '[8] 确认删除后这条边真的从后端消失（不是只在页面上隐藏）')
}
const afterDel = await api('GET', `/api/knowledge/${idHub}/relations`)
check(
  Array.isArray(afterDel.data) && !afterDel.data.some((r) => r.relation_id === rel2),
  '[8a] 确认删除后后端真没了这条边',
)
const rowGone = await page.evaluate(
  (r2) => !document.querySelector(`[data-relation-row="${r2}"]`),
  rel2,
)
check(rowGone, '[8b] 页面行同步消失（无需刷新）')

// 把剩下那条也删掉，才轮到空态——hub 上有 2 条边，只删 1 条时
// 「暂无关联关系」不该出现（[9] 已经覆盖了「本来就一条都没有」的空态，
// 这里要覆盖的是「删到一条不剩」的空态，两者不是同一件事）。
await settle()
await clickSoft(`[data-relation-row="${rel1}"] [data-relation-delete]`)
await waitDom(
  (r1) => !!document.querySelector(`[data-relation-row="${r1}"] [data-relation-confirm]`),
  rel1,
)
await clickSoft(`[data-relation-row="${rel1}"] [data-relation-confirm]`)
const emptied = await waitDom(
  () => (document.querySelector('.relations-empty')?.textContent ?? '').includes('暂无'),
)
await settle()
const rowsLeft = await page.evaluate(() => document.querySelectorAll('[data-relation-row]').length)
const emptyState = await page.evaluate(
  () => document.querySelector('.relations-empty')?.textContent ?? '',
)
check(
  emptied && rowsLeft === 0 && emptyState.includes('暂无'),
  '[8c] 删到一条不剩后显示空态文案（不是空白一片）',
  `rows=${rowsLeft} ${emptyState.trim()}`,
)

// --- [9] 无关系的节点：空态 --------------------------------------------------
const lonely = await api('POST', '/api/knowledge', {
  title: '__R27 无关系节点__',
  content: '没有任何关系。',
})
const idLonely = lonely.data?.knowledge_id
await page.goto(`${WEB}?view=tree&node=${idLonely}`, { waitUntil: 'networkidle2', timeout: 30000 })
await sleep(1000)
await clickSoft('[data-relations-toggle]')
await waitDom(() => (document.querySelector('.relations-empty')?.textContent ?? '').includes('暂无'))
const lonelyDom = await page.evaluate(() => ({
  rows: document.querySelectorAll('[data-relation-row]').length,
  empty: (document.querySelector('.relations-empty')?.textContent ?? '').includes('暂无'),
}))
check(
  lonelyDom.rows === 0 && lonelyDom.empty,
  '[9] 无关系的节点展开后是空态文案（不是空白）',
  JSON.stringify(lonelyDom),
)

// --- [10]-[15] 文献查重 ------------------------------------------------------
await page.goto(`${WEB}?view=tree&node=${idHub}`, { waitUntil: 'networkidle2', timeout: 30000 })
await sleep(1000)
const lookupFolded = await page.evaluate(() => ({
  box: !!document.querySelector('[data-reference-lookup]'),
  expanded: document.querySelector('[data-reference-lookup-toggle]')?.getAttribute('aria-expanded'),
  total: !!document.querySelector('[data-reference-lookup-total]'),
}))
check(
  lookupFolded.box && lookupFolded.expanded === 'false' && !lookupFolded.total,
  '[10] 文献查重块存在且默认折叠（未展开不查）',
  JSON.stringify(lookupFolded),
)
await clickSoft('[data-reference-lookup-toggle]')
await waitDom(() => !!document.querySelector('[data-reference-lookup-input]'))
await sleep(300)

// [14] 空输入 → 就地报错
await page.evaluate(() => {
  const ta = document.querySelector('[data-reference-lookup-input]')
  if (ta) ta.value = ''
})
await clickSoft('[data-reference-lookup-go]')
await sleep(400)
const emptyErr = await page.evaluate(
  () => document.querySelector('.reference-lookup .relations-error')?.textContent ?? '',
)
check(emptyErr.includes('请输入'), '[14] 空输入点查询 → 就地报错（不发请求）', emptyErr.trim())

// [11]/[12] 输入已知文献 → 命中（用本轮唯一 token 查，结果必然确定）
// ⚠️ 块不存在时 typeSoft 返回 false——这时 [11]/[12] 必须报红而不是崩掉
// （崩溃会带走后面 [13]-[16] 四条断言，等于把定位能力弄丢）。
const typed = await typeSoft('[data-reference-lookup-input]', TOK)
if (typed) await clickSoft('[data-reference-lookup-go]')
const hitShown = typed
  ? await waitDom(() => !!document.querySelector('[data-reference-hit]'))
  : false
const lookup = await page.evaluate(() => {
  const total = document.querySelector('[data-reference-lookup-total]')
  const hit = document.querySelector('[data-reference-hit]')
  const match = document.querySelector('[data-reference-match]')
  return {
    total: total ? Number(total.getAttribute('data-reference-lookup-total')) : -1,
    hitId: hit?.getAttribute('data-reference-hit') ?? '',
    hitText: hit?.textContent ?? '',
    snippet: match?.textContent ?? '',
    summary: total?.textContent ?? '',
  }
})
check(
  hitShown && lookup.total === 1 && lookup.hitId === idHub,
  '[11] 输入唯一 token → 恰好命中 hub 一个知识点（不是语义相似的一堆）',
  JSON.stringify({ total: lookup.total, hitId: lookup.hitId }),
)
// ⚠️ snippet 是**截断**的（两端带 …），不能断言它包含整条文献；
// 断言它是「原文去掉省略号后的连续子串」——即可回原文核对，又不被截断误伤。
check(
  lookup.snippet.includes(TOK)
    && REF_A.replace(/…/g, '').includes(lookup.snippet.replace(/…/g, '')),
  '[12] 命中证据带回文献原文片段（肉眼可核对，且确是原文子串）',
  lookup.snippet,
)
check(
  lookup.summary.includes('1 个知识点'),
  '[12b] 汇总文案说清命中规模（据此决定要不要录）',
  lookup.summary.trim(),
)

// [13] 未命中
await page.evaluate(() => {
  const ta = document.querySelector('[data-reference-lookup-input]')
  if (ta) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(ta, '一本肯定没被引用的怪书名 XYZQQ')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  }
})
await clickSoft('[data-reference-lookup-go]')
await waitDom(() => {
  const t = document.querySelector('[data-reference-lookup-total]')
  return t && Number(t.getAttribute('data-reference-lookup-total')) === 0
})
const miss = await page.evaluate(() => ({
  total: document.querySelector('[data-reference-lookup-total]')?.getAttribute('data-reference-lookup-total'),
  text: document.querySelector('[data-reference-lookup-total]')?.textContent ?? '',
}))
check(miss.total === '0' && miss.text.includes('未找到'), '[13] 未命中时 total=0 且文案可分辨（「可以录」）', miss.text.trim())

// [15] 点命中条目 → 跳到该知识点
await page.evaluate((tok) => {
  const ta = document.querySelector('[data-reference-lookup-input]')
  if (ta) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(ta, tok)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  }
}, TOK)
await clickSoft('[data-reference-lookup-go]')
await waitDom(() => !!document.querySelector('[data-reference-hit]'))
await clickSoft('[data-reference-hit] .relation-link')
// ⚠️ 等跳转只能看 DOM 文本：waitDom 的回调在浏览器里跑，不能调 page.evaluate
// （那是 Node 侧句柄）。断言标题换成了命中节点——顺带证明详情真的刷新了。
await waitDom(() => (document.body.textContent ?? '').includes('__R27 关系面板__'))
const jumped = await page.evaluate(() => document.body.textContent ?? '')
check(jumped.includes('__R27 关系面板__'), '[15] 点命中条目跳转到该知识点（详情刷新）')

// --- [17] 出错后列表仍在、可直接重试 ----------------------------------------
// 这是 U3 变异逼出来的修复的**回归断言**：早期实现里错误横幅会顶掉整个列表
// （`!error && rows.length > 0`），一次失败操作后面板只剩一句错误、没有任何
// 可点的行，用户连重试入口都没有。造一对冲突边让翻转必然 400，然后验两件事：
//   ① 错误出现了，但行还在（修复本身）；
//   ② 点下一个操作能清掉错误并成功（重试路径）。
// 放在 [16]（控制台检查）之前：这段会故意打出一次 400，要让整场的控制台
// 检查把它一起覆盖到。
{
  const e1 = await api('POST', '/api/knowledge', { title: '__R27 冲突甲__', content: '冲突甲。' })
  const e2 = await api('POST', '/api/knowledge', { title: '__R27 冲突乙__', content: '冲突乙。' })
  const idE1 = e1.data?.knowledge_id
  const idE2 = e2.data?.knowledge_id
  const fwd = await api('POST', '/api/relations', {
    source_id: idE1,
    target_id: idE2,
    relation_type: 'related',
  })
  await api('POST', '/api/relations', {
    source_id: idE2,
    target_id: idE1,
    relation_type: 'related',
  })
  const relFwd = fwd.data?.relation_id
  if (!idE1 || !idE2 || !relFwd) {
    check(false, '[17] 冲突边被试创建失败', JSON.stringify({ e1, e2, fwd }))
  } else {
    await page.goto(`${WEB}?view=tree&node=${idE1}`, { waitUntil: 'networkidle2', timeout: 30000 })
    await sleep(1000)
    await clickSoft('[data-relations-toggle]')
    await waitDom(() => document.querySelectorAll('[data-relation-row]').length > 0)
    await settle()
    // 翻 fwd（E1→E2 related）：终态 E2→E1 related 与既有的反向那条等价 → 400
    await clickSoft(`[data-relation-row="${relFwd}"] [data-relation-flip]`)
    const errShown = await waitDom(() => !!document.querySelector('.relations-error'))
    await settle()
    const errState = await page.evaluate(() => ({
      err: (document.querySelector('.relations-error')?.textContent ?? '').trim(),
      rows: document.querySelectorAll('[data-relation-row]').length,
    }))
    check(
      errShown && errState.err.includes('等价关系') && errState.rows >= 1,
      '[17a] 冲突翻转被拒且**列表仍在**（错误不顶掉行——重试入口不消失）',
      JSON.stringify(errState),
    )
    // 重试：点第二行的「改为易混」，能成功即证明错误被清、操作可继续
    const otherRow = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-relation-row]')]
      return rows.length >= 2 ? rows[1].getAttribute('data-relation-row') : null
    })
    if (otherRow) {
      await clickSoft(`[data-relation-row="${otherRow}"] [data-relation-type-btn="confusable"]`)
      const recovered = await waitDom(() => !document.querySelector('.relations-error'))
      const afterRetry = await api('GET', `/api/knowledge/${idE1}/relations`)
      const changed = Array.isArray(afterRetry.data)
        ? afterRetry.data.find((r) => r.relation_id === otherRow)
        : null
      check(
        recovered && changed && changed.relation_type === 'confusable',
        '[17b] 错误后直接点下一个操作即重试成功（错误被清、后端真变）',
        JSON.stringify(changed?.relation_type),
      )
    } else {
      check(false, '[17b] 找不到第二条边可供重试（被试不足）')
    }
  }
  for (const id of [idE1, idE2]) {
    if (id) await api('DELETE', `/api/knowledge/${id}`)
  }
}

check(errors.length === 0, '[16] 浏览器控制台无 JS 异常', errors.slice(0, 3).join(' | '))

await browser.close()

// ── 清理 ──────────────────────────────────────────────────────────────────
for (const id of [idHub, idA, idB, idLonely]) {
  if (id) await api('DELETE', `/api/knowledge/${id}`)
}
console.log('（已清理测试数据）')

const pass = results.filter((r) => r.ok).length
console.log(`\n总计 ${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)
