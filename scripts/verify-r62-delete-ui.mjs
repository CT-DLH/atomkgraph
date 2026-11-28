// R62 知识点删除（网页端）验证 —— 真实浏览器。
//
// 这一层验「**用户看到的样子**」。删除是结构性不可逆操作，所以本脚本的核心不是
// 「按钮点了有反应」，而是三件容易被假实现糊弄过去的事：
//   ① 弹窗出现时**预检真的没落刀**（库里节点还活着）——不是「先删了再弹确认」；
//   ② 影响面**如实展示**（几个子节点会被上提），不是只弹一句「确定删除吗」；
//   ③ 确认后子节点**真的上提到祖父**（本次最核心断言），不是丢孤儿。
//
// 契约：task-1 逐字实现下表 data-testid，本脚本**只用这些选择器**，
// 且不依赖任何文案（文案要 i18n，中英都会变）：
//   knowledge-delete  详情页「删除」按钮（点击 = 触发预检）
//   delete-dialog     弹窗根容器（出现即代表预检已返回）
//   delete-impact     影响面元素（textContent 含子节点数 N 与关系数 M）
//   delete-children   子节点标题列表容器（每项含子节点标题文本）
//   delete-confirm    确认删除按钮（点击 = 真删）
//   delete-cancel     取消按钮（点击 = 关闭弹窗、什么都不改）
//
// 覆盖：
//   [0]  前置：后端可用 + 三層被试结构建好 + 预清理上一轮残留
//   [1]  详情页渲染删除入口（契约的起点）
//   [2]  初始状态没有弹窗（否则后面的「出现弹窗」断言会空转）
//   [3]  点击 → 弹窗出现（= 预检已返回）
//   [4]  **预检不落刀**：弹窗出现时 mid 在库里仍活着、两个 leaf 的 parent 未变
//   [5]  影响面如实展示：子节点数 N 与关系数 M 都能在 delete-impact 里读到，
//       且与后端 dry_run 报的数字**一致**（不是写死的文案）
//   [6]  delete-children 列出两个子节点标题
//   [7]  取消真的取消：弹窗消失、mid 仍在、children 的 parent 未变、关系未变
//   [8]  确认后**子节点上提祖父**（核心）：leaf1/leaf2 的 parent_id 变成 root
//   [9]  树刷新：左侧树里 mid 的节点消失（无需手动刷新）
//   [10] 选中态处理：详情区不再显示 mid，且**不白屏**（树仍在、主区仍有内容）
//   [11] 删除后刷新页面不回到已删节点（selectedId 有没有被清）
//   [12] 边界时序：**编辑后直接删除**不该弹「保存失败」/红色错误（见下方说明）
//   [13] 浏览器控制台无 JS 异常
//   [14] 自己收尾：被试节点全部软删（R61 §8 的教训：不清理会把后面正确实现判成失败）
//
// 运行（需 server:3939 + web dev server 5199）：
//   node scripts/verify-r62-delete-ui.mjs
//   地址可用 AKG_WEB / AKG_API 覆盖。
//
//   ⚠️ 必须用 **5199（vite dev server）**，不要用 3939：3939 托管的是
//   apps/web/dist 里的旧 bundle，对 apps/web/src 的改动在 3939 上**不会生效**，
//   拿 3939 跑会一直红且红得毫无道理。
//
// 变异测试（改完务必确认脚本会变红 —— 证明它真的在测新功能）：
//   · 注掉 App.tsx 里的删除按钮 → [1] 必须红（本轮已实测，见下方 MUTATION 记录）
//   · 把 delete-dialog 的渲染条件改成恒真/恒假 → [2]/[3] 必须红
//   · 预检时先真删再弹窗 → [4] 必须红
//   · delete-impact 改成不含数字的固定文案 → [5] 必须红
//   · delete-cancel 绑到 confirm 的处理函数 → [7] 必须红
//   · 确认删除只调前端 state 不调后端 API → [8]/[9] 必须红
//   · delete-confirm 处理里不刷新树 → [9] 必须红
//   · 删除后不清 selected → [10]/[11] 必须红
//   · 删除时不跳过保存 → [12] 必须红（E2）
import fs from 'node:fs'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
// ⚠️ puppeteer **动态 import**（不是顶部静态 import）：静态 import 会被提升到所有代码
// 之前执行，于是下面的「抢不到锁就退出」发生在 puppeteer 已加载之后，Windows 上
// process.exit() 会撞 libuv 断言（实测 `Assertion failed: !(handle->flags &
// UV_HANDLE_CLOSING)`，退出码变成 0xC0000409），把一个正常的「拒绝并行」保护
// 变成吓人的崩溃。延迟到锁检查通过之后再加载即可干净退出。
let puppeteer = null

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
 * 「**没测到**」——既不是通过也不是失败。
 *
 * 为什么需要这个第三态：有些断言依赖一个**可能不会发生的**前置条件（例如
 * 「编辑后删除时编辑器失焦触发了保存」）。如果实现方选择从设计上避开那条路径，
 * 断言就无事可测。此时若判绿，是把「没测」伪装成「测过了」；若判红，是拿
 * 一个不该由实现负责的前提去罚它。老实报 `⚠️ 未测到` 才对。
 * 未测到**不影响退出码**（它不构成失败证据）。
 */
const skipped = []
function note(msg, detail = '') {
  skipped.push(msg)
  console.log(`⚠️  ${msg}  -> ${detail}`)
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

/**
 * 提前退出：只设 exitCode，**不调 process.exit()**。
 *
 * ⚠️ 为什么不用 process.exit()：本脚本在检查前已发过 fetch（探活），Node 的
 * undici 会留下 keep-alive 连接；此时 process.exit() 在 Windows 上会撞 libuv 断言
 * `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c`，
 * 进程以 0xC0000409 崩溃——把一句正常的「后端没起 / 拒绝并行」提示变成吓人的崩溃，
 * 退出码也丢了。实测同一场景：process.exit→0xC0000409，process.exitCode→正确的 1/3。
 */
const die = (code, msg) => {
  console.error(msg)
  process.exitCode = code
}

// ── 串行锁：本脚本会大范围增删 `__R62UI*` 节点，两个实例并行会互相踩 ─────────
// 实测踩到：Lead 与我在同一时段各跑一次，两个实例互相删对方的被试节点 +
// 互相污染浏览器页面状态，导致 **10/36 的一片假红**（`[1]` 说按钮不存在，
// 而 `[10-结构]` 同时报 `deleteBtnLeft=true`——自相矛盾，正是并发拆台的特征）。
// 假红比假绿更危险：它会让人去改**本来正确**的产品代码。
//
// 判据用 **PID 存活检测**，不是「锁龄 TTL」：
//   · TTL 太短 → 长跑实例的锁被偷，两个实例又并行了；
//   · TTL 太长 → 崩溃后要白等一整个 TTL 才能再跑。
//   PID 检测两个毛病都没有：持有者还活着就明确拒绝；进程已死 = 崩溃残留，立刻接管。
//   （`process.kill(pid, 0)` 只做权限/存在性探测，不真的发信号；ESRCH = 进程不存在。）
//
// ⚠️ 被拒绝时**退出码是 3**（不是 0、不是 1）：「没测到」必须与「测过且通过」
// 区分开，否则 CI 会把一次被拒绝的运行当成绿灯。
const LOCK = join(tmpdir(), 'r62-delete-ui.lock')
let lockHeld = false
/** 本轮 tag，供块外汇总行打印（`TOK` 只存在于主体块内）。 */
let tagForLog = null

/** 该 pid 是否仍存活。 */
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM = 进程存在但无权限探测 → 视为存活（保守，宁可不抢锁）
    return e?.code === 'EPERM'
  }
}

/** 读出锁里记录的 pid（文件可能为空/损坏 → null）。 */
const readLockPid = () => {
  try {
    const n = Number.parseInt(readFileSync(LOCK, 'utf8').trim(), 10)
    return Number.isInteger(n) ? n : null
  } catch {
    return null
  }
}

const lockRefuse = (why) =>
  die(
    3,
    `⚠️ 另一个 verify-r62-delete-ui.mjs 正在运行（${why}）。\n` +
      `   本脚本会创建/软删 __R62UI* 节点并驱动同一个浏览器页面，\n` +
      `   并行跑会让两个实例互相删对方被试数据、互相污染页面状态，\n` +
      `   产生一片**假红**（会出现自相矛盾的断言），进而误导人去改本来正确的代码。\n` +
      `   → 请串行跑：等它结束后重试。\n` +
      `   锁文件：${LOCK}\n` +
      `   若确认没有实例在跑（例如上次崩了），删掉该锁文件再重试。`,
  )

try {
  if (existsSync(LOCK)) {
    const owner = readLockPid()
    if (owner !== null && pidAlive(owner)) {
      lockRefuse(`持有者 pid=${owner} 仍存活`)
    } else {
      // 持有者已死（或锁文件损坏）= 崩溃残留，直接接管
      console.log(`（检测到崩溃残留的锁：pid=${owner ?? '无法解析'}，已接管）`)
      rmSync(LOCK, { force: true })
      writeFileSync(LOCK, String(process.pid), { flag: 'wx' })
      lockHeld = true
    }
  } else {
    writeFileSync(LOCK, String(process.pid), { flag: 'wx' })
    lockHeld = true
  }
} catch (e) {
  if (e?.code === 'EEXIST') {
    // wx 是原子的：两个实例几乎同时启动时，输的那个在这里落网。
    // 必须给出与上面同样清晰的提示，而不是抛一个裸 EEXIST 栈。
    lockRefuse('另一个实例在同一瞬间抢到了锁')
  } else {
    // 其它错误（无权限等）不该拦住验证本身，只提示
    console.error(`（警告：无法建立串行锁，忽略：${e.message}）`)
  }
}

// 前置检查没过（抢不到锁 / 服务不可用）→ 整段主体跳过。
// 用 `if` 块而不是 process.exit()：既保证不再往下跑，又能让 Node 自然排空连接、
// 干净地以 exitCode 退出（见 die() 的说明）。顶层 await 在块内依然可用。
let abortCode = process.exitCode ?? 0

if (!abortCode) {
  try {
    const ping = await fetch(`${API}/api/knowledge/tree`)
    if (!ping.ok) throw new Error(String(ping.status))
  } catch (e) {
    if (lockHeld) rmSync(LOCK, { force: true })
    die(1, `后端 ${API} 不可用：${e.message}`)
    abortCode = 1
  }
}
if (!abortCode) {
  try {
    const w = await fetch(WEB)
    if (!w.ok) throw new Error(String(w.status))
  } catch (e) {
    if (lockHeld) rmSync(LOCK, { force: true })
    die(1, `Web ${WEB} 不可用：${e.message}（需要 vite dev server，不是 3939）`)
    abortCode = 1
  }
}

if (!abortCode) {

/** 软删一个节点，并先把它身上（可能已成死边）的关系删掉，避免留下悬空边。 */
const destroy = async (id) => {
  if (!id) return
  const rels = await api('GET', `/api/knowledge/${id}/relations`)
  if (Array.isArray(rels.data)) {
    for (const r of rels.data) await api('DELETE', `/api/relations/${r.relation_id}`)
  }
  await api('DELETE', `/api/knowledge/${id}`)
}

// ── 防御性预清理：只清扫**别人**的过期残留 ───────────────────────────────────
// ⚠️ 绝不无条件删除所有 `__R62UI*`：那会把**正在并行运行**的另一个实例的被试
//    节点一起删掉（实测发生过，是那轮 10/36 假红的直接推手之一）。
// 判据两道，缺一不可：
//   ① 标题里编码的创建时间戳 > 10 分钟（本轮自己的绝不碰，别人的也留足时间）；
//   ② **不是本轮自己的 tag**（下面的 `mine` 检查）——自己的节点由 [14] 收尾处理。
// 清理**只删自己 tag 的**（见 [14]）：即使锁被绕过而并发，两个实例也只会
// 各自干扰页面状态，不会互删数据，失败收敛成少数几条而不是一片红。
// 本轮实例的唯一 tag：编码创建时刻（base36 ms），既保证唯一，又能被上面的
// 「过期」判据解析出来。**所有**被试节点都带它，收尾清理也只删带它的节点。
const TOK = `r62ui${Date.now().toString(36)}`
const T = (s) => `__R62UI ${s} ${TOK}__`
const TOK_RE = new RegExp(`__R62UI .* ${TOK}__`)
tagForLog = TOK

const STALE_MS = 10 * 60 * 1000
{
  const all = await api('GET', '/api/knowledge')
  const now = Date.now()
  const stale = Array.isArray(all.data)
    ? all.data.filter((k) => {
        const title = k.title ?? ''
        if (TOK_RE.test(title)) return false // 本轮自己的，绝不在这里碰
        const m = /__R62UI .* r62ui([0-9a-z]+)__/.exec(title)
        if (!m) return false
        return now - parseInt(m[1], 36) > STALE_MS
      })
    : []
  for (const k of stale) await destroy(k.knowledge_id)
  if (stale.length > 0) console.log(`（预清理：删掉别人遗留的过期残留 ${stale.length} 个被试节点）`)
}

// ── 被试数据 ────────────────────────────────────────────────────────────────
// 主场景：root → mid → (leaf1, leaf2)，另加一个关系对端 peer（peer→mid 一条入边，
// 让「关系数 M」是个**非零且唯一**的数字，避免 0 在文案里到处命中造成假绿）。
// 第二场景（编辑后删除）：eroot → emid → eleaf。

const mk = async (title, parent_id) => {
  const r = await api('POST', '/api/knowledge', {
    title,
    content: `${title} 的正文。`,
    parent_id: parent_id ?? null,
  })
  if (!r.ok || !r.data?.knowledge_id) {
    console.error(`被试节点创建失败：${title} → ${r.status} ${JSON.stringify(r.data)}`)
    // 用 exitCode 而非 process.exit()：此时已发过 fetch，硬退会撞 libuv 断言（见 die()）
    rmSync(LOCK, { force: true })
    process.exitCode = 1
    throw new Error('fixture-create-failed')
  }
  return r.data.knowledge_id
}

const TITLE = { root: T('root'), mid: T('mid'), leaf1: T('leaf1'), leaf2: T('leaf2'), peer: T('peer') }
const root = await mk(TITLE.root, null)
const mid = await mk(TITLE.mid, root)
const leaf1 = await mk(TITLE.leaf1, mid)
const leaf2 = await mk(TITLE.leaf2, mid)
const peer = await mk(TITLE.peer, null)

const E = { root: T('e-root'), mid: T('e-mid'), leaf: T('e-leaf') }
const eroot = await mk(E.root, null)
const emid = await mk(E.mid, eroot)
const eleaf = await mk(E.leaf, emid)

const rel = await api('POST', '/api/relations', {
  source_id: peer,
  target_id: mid,
  relation_type: 'related',
})
const relId = rel.data?.relation_id
if (!relId) {
  console.error('被试关系创建失败：', JSON.stringify(rel))
  rmSync(LOCK, { force: true })
  process.exitCode = 1
  throw new Error('fixture-relation-failed')
}

const created = [root, mid, leaf1, leaf2, peer, eroot, emid, eleaf]
const cleanup = async (ids) => {
  for (const id of ids) await destroy(id)
}

console.log(`被试：root=${root} mid=${mid} leaf1=${leaf1} leaf2=${leaf2} peer=${peer} rel=${relId}`)
console.log(`     编辑场景：eroot=${eroot} emid=${emid} leaf=${eleaf}\n`)

// 主断言前先从后端拿「预期影响面」——UI 显示必须与它一致，而不是写死 2/1。
const dry = await api('DELETE', `/api/knowledge/${mid}?dry_run=true`)
const expChildren = dry.data?.reparented_children?.length ?? -1
const expRels = dry.data?.affected_relations?.length ?? -1
console.log(`后端 dry_run 预期影响面：${expChildren} 个子节点 / ${expRels} 条关系\n`)

const browser = await (async () => {
  // 锁已抢到、前置检查都过了，这时才加载 puppeteer（见文件顶部的说明）
  puppeteer = (await import('puppeteer-core')).default
  return puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
})()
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
    return true
  } catch {
    return false
  }
}

/** 轮询等一个浏览器里的条件成立。args 原样传给 page.evaluate——闭包变量在
 *  浏览器上下文里不存在，必须显式传参（R27 实测踩到：`rel1 is not defined`）。 */
const waitDom = async (fn, ...args) => {
  const t0 = Date.now()
  while (Date.now() - t0 < 8000) {
    if (await page.evaluate(fn, ...args)) return true
    await sleep(150)
  }
  return false
}

/** 等 UI settle：没有转圈 spinner 才认为这一轮渲染完成。 */
const settle = async (timeout = 8000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const spinning = await page.evaluate(() => !!document.querySelector('.animate-spin'))
    if (!spinning) return true
    await sleep(120)
  }
  return false
}

const sel = (t) => `[data-testid="${t}"]`
const nodeOf = (id) => `[data-tree-node="${id}"]`

/**
 * ⚠️ `GET /api/knowledge/:id` 返回的是 `{knowledge, relations, tags, children, md_check}`，
 * parent_id 在 **`data.knowledge.parent_id`**，不在顶层。
 * 我第一版写成 `data.parent_id` → 恒为 undefined → `[4b]/[7c]/[8b]` 恒红，
 * 连**正确实现**也会被判失败（假红）。这类「读错响应形状」的 bug 是验证脚本最阴的一种：
 * 它不报错，只是安静地永远红，很容易被当成「实现没做好」而去改对的代码。
 */
const parentOf = (r) => r?.data?.knowledge?.parent_id

/**
 * 当前页面上的「红色错误提示」文本。
 *
 * 判据是**结构**而不是文案（i18n 无关）：真正的错误横幅是侧栏里那个
 * `div.text-destructive`（Sidebar.tsx:408），它由 App 的 `error` state 驱动。
 *
 * ⚠️ 不能简单地取所有 `.text-destructive`——删除按钮自己就带这个类
 * （`edit-btn text-destructive`，用 Tailwind token 上红色）。那样会把
 * 「删除」/「正在预检影响面…」当成错误文案，污染基线、让 E2 的「新增错误」
 * 比对失真（实测基线里真的扫到过 `["删除"]`）。
 * 所以这里排除**交互控件**（button/a/input）与删除弹窗内部的节点，
 * 只留纯展示型横幅。
 */
const readErrorTexts = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('.text-destructive')]
      .filter((el) => {
        if (el.closest('button, a, input, textarea, select')) return false
        if (el.closest('[data-testid="delete-dialog"]')) return false
        return true
      })
      .map((el) => (el.textContent ?? '').trim())
      .filter(Boolean),
  )

// ⚠️ 必须带 `view=tree`：App.tsx 的 readSession() 在 URL 缺 view 时会回落 localStorage，
// 于是「上次停在设置页」会让 ?node=X 被恢复成设置页、探针全部落空。
await page.goto(`${WEB}?view=tree&node=${mid}`, { waitUntil: 'networkidle2', timeout: 30000 })
await page.waitForSelector(sel('knowledge-delete'), { timeout: 10000 }).catch(() => {})
await sleep(800)

// --- [1] 删除入口渲染 -------------------------------------------------------
const hasEntry = await page.evaluate((s) => !!document.querySelector(s), sel('knowledge-delete'))
check(hasEntry, '[1] 详情页渲染了删除入口 [data-testid="knowledge-delete"]')

// --- [2] 初始无弹窗 ---------------------------------------------------------
const dialogBefore = await page.evaluate((s) => !!document.querySelector(s), sel('delete-dialog'))
check(!dialogBefore, '[2] 前置：未点击时没有弹窗（否则后面「弹窗出现」会空转）')

// --- [3] 点击 → 弹窗出现（= 预检已返回） ------------------------------------
const clicked = await clickSoft(sel('knowledge-delete'))
const dialogShown = clicked && (await waitDom((s) => !!document.querySelector(s), sel('delete-dialog')))
check(dialogShown, '[3] 点删除 → 弹窗出现（弹窗出现即代表预检已返回）')

// --- [4] 预检不落刀 ---------------------------------------------------------
// ⚠️ 这是本特性最容易假实现的地方：先真删再弹「确认」。必须在弹窗**已经出现**
// 之后，直接问后端「mid 还在不在」。
// 下面几条都是「弹窗出现**之后**」才谈得上的性质。若弹窗压根没出现，它们会**空转通过**
// （什么都没发生时，「东西没被改坏」当然是成立的）——那等于把没测到伪装成测过了。
// 所以一律用 `dialogShown &&` 把它们钉在真实前提上：前提没了就该红，而不是白捡一条绿。
{
  const detail = await api('GET', `/api/knowledge/${mid}`)
  check(
    dialogShown && detail.status === 200,
    '[4] ✅预检不落刀：弹窗出现时 mid 在库里**仍然活着**（不是先删了再弹确认）',
    `弹窗出现=${dialogShown} GET /api/knowledge/${mid} → ${detail.status}`,
  )
  const kids = await Promise.all([api('GET', `/api/knowledge/${leaf1}`), api('GET', `/api/knowledge/${leaf2}`)])
  const parents = kids.map(parentOf)
  check(
    dialogShown && parents.every((p) => p === mid),
    '[4b] 预检后两个子节点的 parent 未变（仍挂在 mid 下）',
    JSON.stringify(parents),
  )
  const relsNow = await api('GET', `/api/knowledge/${mid}/relations`)
  check(
    dialogShown && Array.isArray(relsNow.data) && relsNow.data.length === expRels,
    '[4c] 预检后关系数未变（预检一个字节没写库）',
    Array.isArray(relsNow.data) ? relsNow.data.length : relsNow.data,
  )
}

// --- [5] 影响面如实展示 -----------------------------------------------------
{
  const impact = await page.evaluate((s) => {
    const el = document.querySelector(s)
    return el ? el.textContent ?? '' : null
  }, sel('delete-impact'))
  check(impact !== null, '[5] 弹窗里有影响面元素 [data-testid="delete-impact"]', String(impact))

  // 从文案里抽出所有阿拉伯数字，断言**子节点数与关系数都在**。
  // 不能只断言「含 2」——固定文案「确定删除吗（2 秒后生效）」也能骗过它。
  const nums = impact ? (impact.match(/\d+/g) ?? []).map(Number) : []
  check(
    nums.includes(expChildren),
    `[5b] 影响面如实报出**子节点数 ${expChildren}**（不是只弹「确定删除吗」而隐藏影响面）`,
    `数字=${JSON.stringify(nums)} 文案="${String(impact).trim()}"`,
  )
  check(
    nums.includes(expRels),
    `[5c] 影响面如实报出**关系数 ${expRels}**（与后端 dry_run 一致）`,
    `数字=${JSON.stringify(nums)}`,
  )
}

// --- [6] 子节点标题列表 -----------------------------------------------------
{
  const box = await page.evaluate((s) => {
    const el = document.querySelector(s)
    return el ? el.textContent ?? '' : null
  }, sel('delete-children'))
  check(box !== null, '[6] 弹窗里有子节点列表 [data-testid="delete-children"]', String(box))
  check(
    box !== null && box.includes(TITLE.leaf1) && box.includes(TITLE.leaf2),
    '[6b] 列表里能看到两个子节点标题（用户据此判断代价）',
  )
}

// --- [7] 取消真的取消 -------------------------------------------------------
{
  const cancelClicked = await clickSoft(sel('delete-cancel'))
  const gone = await waitDom((s) => !document.querySelector(s), sel('delete-dialog'))
  check(cancelClicked && gone, '[7] 点取消 → 弹窗消失')

  const still = await api('GET', `/api/knowledge/${mid}`)
  check(
    dialogShown && still.status === 200,
    '[7b] 取消后 mid 仍在（取消是真取消，什么都没删）',
    `弹窗出现=${dialogShown} ${still.status}`,
  )

  const kids = await Promise.all([api('GET', `/api/knowledge/${leaf1}`), api('GET', `/api/knowledge/${leaf2}`)])
  check(
    dialogShown && kids.every((k) => parentOf(k) === mid),
    '[7c] 取消后两个子节点的 parent 未变（没被偷偷上提）',
    JSON.stringify(kids.map(parentOf)),
  )
  const relsNow = await api('GET', `/api/knowledge/${mid}/relations`)
  check(
    dialogShown && Array.isArray(relsNow.data) && relsNow.data.length === expRels,
    '[7d] 取消后关系未变',
    Array.isArray(relsNow.data) ? relsNow.data.length : relsNow.data,
  )
}

// --- [8]/[9]/[10] 确认删除 --------------------------------------------------
{
  await settle()
  await clickSoft(sel('knowledge-delete'))
  const dlgAgain = await waitDom((s) => !!document.querySelector(s), sel('delete-dialog'))
  check(dlgAgain, '[8-pre] 取消后能再次打开弹窗（不是一次性用坏）')
  await clickSoft(sel('delete-confirm'))

  // 等后端真的删掉（软删 → detail 变 404）
  let deleted = false
  {
    const t0 = Date.now()
    while (Date.now() - t0 < 10000) {
      const d = await api('GET', `/api/knowledge/${mid}`)
      if (d.status === 404) {
        deleted = true
        break
      }
      await sleep(150)
    }
  }
  check(deleted, '[8] 点确认 → 后端 mid 真的删掉了（不是只在页面上隐藏）')

  // ⚠️ 本次最核心断言：子节点上提到**祖父 root**。
  const kids = await Promise.all([api('GET', `/api/knowledge/${leaf1}`), api('GET', `/api/knowledge/${leaf2}`)])
  const parents = kids.map(parentOf)
  check(
    kids.every((k) => k.status === 200) && parents.every((p) => p === root),
    '[8b] ✅核心：确认删除后 leaf1/leaf2 的 parent_id 已上提到**祖父 root**（删除不留孤儿）',
    `parents=${JSON.stringify(parents)} 期望 root=${root}`,
  )
  check(
    deleted &&
      (await api('GET', `/api/knowledge/${leaf1}`)).status === 200 &&
      (await api('GET', `/api/knowledge/${leaf2}`)).status === 200,
    '[8c] 子节点自身没被连坐删除（只是换了父）',
  )

  // 弹窗应收起
  const dlgGone = await waitDom((s) => !document.querySelector(s), sel('delete-dialog'))
  check(dlgAgain && dlgGone, '[8d] 删除完成后弹窗收起')

  // --- [9] 树刷新 -----------------------------------------------------------
  const nodeGone = await waitDom((s) => !document.querySelector(s), nodeOf(mid))
  check(deleted && nodeGone, '[9] 左侧树里 mid 的节点已消失（无需手动刷新）')
  const rootStill = await page.evaluate((s) => !!document.querySelector(s), nodeOf(root))
  check(deleted && rootStill, '[9b] 树整体仍在正常渲染（不是整棵树被刷没了）')

  // --- [10] 选中态处理 ------------------------------------------------------
  // 「删除的是当前选中节点」——不能白屏、不能留残留。
  //
  // ⚠️ 这条判据踩过一个**假阳性**陷阱（Lead 独立复跑时抓到，判断完全正确）：
  // 删除成功的反馈文案是「已删除「<mid 标题>」，N 个子节点已上提…」——**它本身
  // 含 mid 的标题**，而这条反馈恰好渲染在 `!selected` 那个分支里（正是为了
  // 让用户看得见，是正确设计）。于是用 `document.body.innerText.includes(midTitle)`
  // 判断「详情区还在显示 mid」时，命中的是**反馈文案里的标题**，不是残留的详情页。
  //
  // 而且它是间歇性的：`setFeedback()` 与 `await reload()` 之间有一段窗口，
  // 抢在反馈渲染之前判就绿、之后判就红——同一份代码一次绿一次红。
  // 间歇性假阳性比稳定假红更危险：很容易被当成 flaky 而放过。
  //
  // 正确判据两条一起用：
  //   ① 文本判据**限定 `main.detail`**（不用 body：侧栏树、聊天面板也可能含该标题），
  //      并**克隆后移除 `.feedback`**，把反馈文案排除在判据之外；
  //   ② **结构判据**（更硬）：删除按钮 `knowledge-delete` 只存在于「有选中节点」
  //      那一支，它消失了就说明详情区确实切走了——完全不依赖任何文案。
  await settle()
  const detailState = await page.evaluate(
    ({ midTitle, fbSel }) => {
      const main = document.querySelector('main.detail')
      const clone = main ? main.cloneNode(true) : null
      if (clone) clone.querySelectorAll(fbSel).forEach((n) => n.remove())
      const text = (clone?.innerText ?? '').trim()
      return {
        titleStillShown: text.includes(midTitle),
        mainExists: !!main,
        mainTextLen: text.length,
        dialogLeft: !!document.querySelector('[data-testid="delete-dialog"]'),
        deleteBtnLeft: !!document.querySelector('[data-testid="knowledge-delete"]'),
        placeholder: !!document.querySelector('main.detail .placeholder'),
      }
    },
    { midTitle: TITLE.mid, fbSel: '.feedback' },
  )
  check(
    !detailState.titleStillShown,
    '[10] 删除的是当前选中节点 → 详情区不再显示 mid（剔除反馈文案后判定）',
    `titleStillShown=${detailState.titleStillShown}`,
  )
  check(
    !detailState.deleteBtnLeft && detailState.placeholder,
    '[10-结构] 详情区确实切到了「未选中」态（删除按钮消失 + 占位文案出现，纯结构判据不依赖文案）',
    `deleteBtnLeft=${detailState.deleteBtnLeft} placeholder=${detailState.placeholder}`,
  )
  check(
    detailState.mainExists && detailState.mainTextLen > 0,
    '[10b] 不白屏：主区仍在且**有内容**（不是空白一片）',
    `mainTextLen=${detailState.mainTextLen}`,
  )
  check(!detailState.dialogLeft, '[10c] 没有残留的弹窗')

  // --- [10d] 删除成功要有**可见的正向反馈** --------------------------------
  // 这条是 frontend-delete 指出我的盲区后补的，补得对：我原先只断言「无 error」，
  // 没断言「有正向反馈」。实测到的真实 bug 是——反馈元素原本只渲染在 `selected`
  // 非空的分支里，而删除成功恰好会 `setSelected(null)` 切到另一分支，
  // 于是「已删除 X，N 个子节点已上提」这句**唯一的结果说明永远看不到**。
  // 「删除成功了但界面什么都不说」是用户会真实踩到的路径，必须钉住。
  //
  // ⚠️ 只断言「存在且非空」，**不比字符串**：文案要 i18n，中英都会变，
  // 比字符串会让断言在切语言时假红。选择器用既有的 `.feedback` 类（styles.css
  // 里已有，不是为测试新造的），不引入新的 testid 契约。
  const feedbackText = await page.evaluate(() => {
    const el = document.querySelector('.feedback')
    return el ? (el.textContent ?? '').trim() : null
  })
  check(
    feedbackText !== null && feedbackText.length > 0,
    '[10d] 删除成功后给了**可见的正向反馈**（不是静默消失；只断言非空，不依赖文案）',
    `feedback=${JSON.stringify(feedbackText)}`,
  )

  // --- [11] 刷新不回到已删节点 ---------------------------------------------
  // 不带 node 参数 → App 只能从 localStorage 的 `akg-ui-state`.selectedId 恢复。
  // 若删除后没清 selectedId，这里就会去恢复一个已删节点。
  //
  // ⚠️ 只断言「页面上没显示 mid」是**不够**的：detail 拿不到会 404，App 的
  // 恢复逻辑（App.tsx:322-326）本来就会兜底把 selectedId 清掉——于是**即使实现
  // 根本没清**，页面看起来也是对的一帧，断言会假绿。所以这里直接读
  // localStorage 里的原始值：那才是「有没有清」的唯一可靠证据。
  const persistedBeforeReload = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem('akg-ui-state') || '{}').selectedId ?? null
    } catch {
      return 'PARSE_ERROR'
    }
  })
  check(
    persistedBeforeReload !== mid,
    '[11] 删除后 localStorage.selectedId 已不指向已删的 mid（实现真的清了，不是靠 404 兜底）',
    `selectedId=${JSON.stringify(persistedBeforeReload)} mid=${mid}`,
  )

  await page.goto(`${WEB}?view=tree`, { waitUntil: 'networkidle2', timeout: 30000 })
  await sleep(1500)
  // ⚠️ 与 [10] 同款假阳性：这里原来也用 `document.body.innerText`。刷新后
  // `feedback` state 已随页面重置，所以本条实际不会命中反馈文案，但判据本身
  // 是错的（依赖「页面上没有别处出现该标题」这个未经保证的前提）。
  // 统一改成：限定 main.detail + 剔除 .feedback + 结构判据。
  const afterReload = await page.evaluate(
    ({ midTitle, fbSel }) => {
      const main = document.querySelector('main.detail')
      const clone = main ? main.cloneNode(true) : null
      if (clone) clone.querySelectorAll(fbSel).forEach((n) => n.remove())
      const text = (clone?.innerText ?? '').trim()
      return {
        titleStillShown: text.includes(midTitle),
        mainTextLen: text.length,
        deleteBtnLeft: !!document.querySelector('[data-testid="knowledge-delete"]'),
      }
    },
    { midTitle: TITLE.mid, fbSel: '.feedback' },
  )
  check(
    !afterReload.titleStillShown && !afterReload.deleteBtnLeft,
    '[11b] 刷新页面后不会回到已删节点（详情区不显示 mid，且未挂载删除入口）',
    JSON.stringify(afterReload),
  )
  check(
    afterReload.mainTextLen > 0,
    '[11c] 刷新后主区仍有内容（不是白屏）',
    `mainTextLen=${afterReload.mainTextLen}`,
  )
}

// --- [12] 边界时序：编辑后直接删除，不该弹「保存失败」 ----------------------
// 真实用户路径：改两笔正文 → 直接点删除。点删除让编辑器失焦 → 触发 saveContent
// → 对**已被软删**的节点发 PATCH → 后端 404（数据安全，没被覆盖）。
// 但前端 persist 的 catch 会 setSaveState('error') + setError(...) → 删除成功了
// 却弹红色「保存失败」，是「正确操作报错」的假失败。
//
// ⚠️ 自然流程下 PATCH 通常**先于**删除到达后端，这个竞态根本不会发生——所以本段
// 用请求拦截**把 PATCH 压后 4 秒**，强行让它落在删除之后，才能真测到这条路。
// E1 断言「确实拦到了 PATCH」，否则 E2 是空转（会在报告里如实说明）。
{
  let patchSeen = false
  await page.setRequestInterception(true)
  page.on('request', (req) => {
    const u = req.url()
    if (req.method() === 'PATCH' && u.includes(`/api/knowledge/${emid}`)) {
      patchSeen = true
      setTimeout(() => req.continue().catch(() => {}), 4000)
      return
    }
    req.continue().catch(() => {})
  })

  await page.goto(`${WEB}?view=tree&node=${emid}`, { waitUntil: 'networkidle2', timeout: 30000 })
  await page.waitForSelector(sel('knowledge-delete'), { timeout: 10000 }).catch(() => {})
  await sleep(1200)

  // ⚠️ 记录**开跑前**就存在的错误提示作为基线。这个库里可能本来就有与删除无关的
  // 常驻横幅（实测：首页带着 `akg_question写操作` 这类后端告警），若不减基线就会
  // 把「删除流程是否新增错误」测成「页面上有没有任何错误」——那是两回事，会假红。
  const bannerBaseline = await readErrorTexts()

  // 改正文（触发 dirty，但**不失焦**——失焦交给「点删除」那一下）。
  //
  // ⚠️ 焦点必须落进 **`.ProseMirror`（真正的 contenteditable）**，而不是外层
  // `.akg-editor-content` 容器：tiptap 的文档在 ProseMirror 里，只 focus 外层
  // 容器不会把光标放进文档，键盘输入落不到正文 → onUpdate 不触发 → 保存路径
  // 压根不会被走到，E1/E2 就空转了（第一版正是这么写的）。
  await page.waitForSelector('.akg-editor-content .ProseMirror', { timeout: 8000 }).catch(() => {})
  const editorTouched = await page.evaluate(() => {
    const ed = document.querySelector('.akg-editor-content .ProseMirror')
    if (!ed) return false
    ed.focus()
    return true
  })
  const textBefore = await page.evaluate(
    () => document.querySelector('.akg-editor-content .ProseMirror')?.innerText ?? '',
  )
  if (editorTouched) {
    await page.keyboard.type(' R62 编辑痕迹')
    await sleep(400)
  }
  const textAfter = await page.evaluate(
    () => document.querySelector('.akg-editor-content .ProseMirror')?.innerText ?? '',
  )
  const docChanged = textAfter !== textBefore

  await clickSoft(sel('knowledge-delete')) // 失焦 → PATCH 被压后
  await waitDom((s) => !!document.querySelector(s), sel('delete-dialog'))
  await clickSoft(sel('delete-confirm'))

  // 等删除真的完成
  {
    const t0 = Date.now()
    while (Date.now() - t0 < 10000) {
      if ((await api('GET', `/api/knowledge/${emid}`)).status === 404) break
      await sleep(150)
    }
  }
  // 再等被压后的 PATCH 落地（4s 延迟 + 余量），让任何错误 UI 有机会出现
  await sleep(5500)
  await settle()

  const emidGone = (await api('GET', `/api/knowledge/${emid}`)).status === 404
  const kidsUp = parentOf(await api('GET', `/api/knowledge/${eleaf}`)) === eroot
  check(emidGone && kidsUp, '[12-pre] 编辑场景的删除本身成功（子节点已上提 eroot）')

  // E1 是 E2 的**前提**：没拦到 PATCH，E2 就没有被测对象。
  //   · 删除本身没成功 → 真失败（功能没实现），报红；
  //   · 删除成功但没产生 PATCH → 竞态本次没发生（文档未 dirty，或实现从设计上
  //     跳过了保存）→ 老实报「未测到」，不报绿也不罚实现。
  // ⚠️ 判据用 `emidGone`（删除是否成功）而不是事后去查弹窗——弹窗此刻早已收起，
  // 那个查询只会恒为 false，把「竞态没发生」误判成「功能没实现」。
  if (!patchSeen) {
    if (!emidGone) {
      check(false, '[E1] 编辑后点删除没有完成删除流程（功能未生效，E2 无法测）')
    } else {
      note(
        '[E1] 未测到「编辑后直接删除」的保存竞态：删除成功，但没有观察到对已删节点的正文 PATCH',
        `editorTouched=${editorTouched} docChanged=${docChanged} patchSeen=${patchSeen}`,
      )
    }
  } else {
    check(true, '[E1] 编辑后点删除确实触发了一次正文保存 PATCH（E2 有被测对象）')
  }

  if (patchSeen) {
    // 只算**新增**的错误提示（去掉基线），避免把库里原有的无关告警算成失败。
    const bannerNow = await readErrorTexts()
    const newBanners = bannerNow.filter((t) => !bannerBaseline.includes(t))
    const saveFailShown = await page.evaluate(() => (document.body.innerText ?? '').includes('保存失败'))
    const relevantSaveErr = newBanners.filter((t) => /保存|save/i.test(t))
    check(
      relevantSaveErr.length === 0 && !saveFailShown,
      '[E2] ✅对已软删节点的保存请求没有弹出「保存失败」（正确操作不该报错）',
      `基线=${JSON.stringify(bannerBaseline)} 新增=${JSON.stringify(newBanners)} saveFail=${saveFailShown}`,
    )
    check(
      newBanners.length === 0,
      '[E2b] 编辑后删除的整个流程结束后没有新增任何红色错误提示',
      `新增=${JSON.stringify(newBanners)}`,
    )
  } else {
    note('[E2] 未测到：没有产生「对已删节点的保存请求」，因此无法断言它是否报错')
  }

  await page.setRequestInterception(false)
}

// --- [13] 控制台零异常 -----------------------------------------------------
// 注：上面 [12] 故意打出了一次 PATCH 404，但那是网络层 404，被 'Failed to load resource'
// 过滤器挡掉（R27 同款过滤），不会污染这条断言。
check(errors.length === 0, '[13] 浏览器控制台无 JS 异常', errors.slice(0, 3).join(' | '))

await browser.close()

// --- [14] 收尾 --------------------------------------------------------------
// 先按 id 精确删自己造的（created 全是本轮 tag），再兜底扫一遍**只带本轮 tag**
// 的残留（覆盖「某个 mk 中途失败、id 没进 created」的情况）。
// ⚠️ 兜底扫描严格限定 `TOK_RE`：绝不误删并行实例的数据。
await cleanup(created)
{
  const all = await api('GET', '/api/knowledge')
  const mineLeft = Array.isArray(all.data) ? all.data.filter((k) => TOK_RE.test(k.title ?? '')) : []
  for (const k of mineLeft) await destroy(k.knowledge_id)
  if (mineLeft.length > 0) console.log(`（兜底清理：又删掉本轮残留 ${mineLeft.length} 个）`)
}
const leftover = []
for (const id of created) {
  const d = await api('GET', `/api/knowledge/${id}`)
  if (d.status === 200) leftover.push(id)
}
check(leftover.length === 0, '[14] 被试节点全部已软删（不给用户的库留脏数据）', JSON.stringify(leftover))
console.log('（已清理测试数据）')

} // ← 关闭 `if (!abortCode)` 主体块

// 释放串行锁：**只有自己抢到了锁才释放**。
// ⚠️ 不能无条件 rmSync：抢不到锁的那一方（exitCode=3）会因此把**正在运行的
// 那个实例的锁删掉**——实测发生过，后果是第三个实例能趁虚而入，锁形同虚设。
if (lockHeld) {
  try {
    rmSync(LOCK, { force: true })
  } catch {
    /* ignore */
  }
}

// 前置检查失败时就已经设过 exitCode（3=拒绝并行 / 1=服务不可用），不能覆盖掉。
if (!process.exitCode) {
  const pass = results.filter((r) => r.ok).length
  const fail = results.length - pass
  console.log(`\n总计 ${pass}/${results.length} 通过`)
  if (skipped.length > 0) {
    console.log(`⚠️  另有 ${skipped.length} 条**未测到**（不计入通过/失败，见上方 ⚠️ 行）：`)
    for (const s of skipped) console.log(`    · ${s}`)
  }
  // 把锁路径显式打出来：万一出现假红（或怀疑并发），人能一眼知道去哪查有没有别的实例。
  // ⚠️ `TOK` 声明在上面的主体块内，这里用块外的 `tagForLog`（见其定义处），
  // 否则会 ReferenceError —— 实测踩到：36/36 全绿却 exit 1，因为汇总行抛了异常。
  console.log(`（串行锁：${LOCK}${existsSync(LOCK) ? ' ← 仍在' : ' ← 已释放'}；本轮 tag=${tagForLog ?? '未创建'}）`)
  // 与文件开头同理：用 exitCode 让 Node 自然退出，避免 process.exit() 撞 libuv 断言
  process.exitCode = fail > 0 ? 1 : 0
}
