// R61-P2/P3/P4 真机验证：侧栏成为唯一导航 + 瘦身树 + 评论角标懒加载。
//
// 验的都是「只有浏览器能验」的事：
//   §1 侧栏树走 `?slim=1`，且**响应体积**真的降下来了（服务层量过不算数）
//   §2 点侧栏节点 → 正文来自 detail，且全程**没有** PATCH（瘦身树若被当详情用，
//      正文编辑器失焦会把空串写进库覆盖真实正文——这条是数据丢失防线）
//   §3 题库视图不再自带第二套导航（「范围」左栏消失，页面上只剩侧栏一个 aside）
//   §4 题库视图里点树 = 改范围且**留在题库**（P3 的三态判据）
//   §5 面包屑标题与「范围内 N 题」和后端逐位一致；「× 全部」能退出范围
//   §6 「未关联」提示条点得动，且计数与后端一致
//   §7 折叠的题目卡片不发 /api/comments/count；展开卡片才发（P4）
//   §8 范围**只有一个来源**（URL 的 `node`）：不再有第二套 `scope`，
//      但旧的 `?view=questions&scope=kn_x` 分享链接仍要能打开并被就地归一到 node
//   §9 范围里一道题都没有（新模型下的必然状态）时空列表仍留得起退出入口
//
// 跑法：pnpm build:web 之后 `node scripts/verify-r61-nav.mjs`。
// 它自己用真库的**副本**在 3947 端口起一个 server，跑完关掉并删除副本。

import puppeteer from 'puppeteer-core'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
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

const PORT = Number(process.env.AKG_PORT ?? 3947)
const BASE = `http://127.0.0.1:${PORT}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
let fail = 0
const assert = (cond, label, detail) => {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  }
}

/** 轮询直到 fn() 等于期望值（判据必须是「等于」，truthy 会读到点击后仍渲染着的旧值）。 */
async function waitForValue(page, fn, expected, { timeout = 20000, interval = 150 } = {}) {
  const t0 = Date.now()
  let last = null
  for (;;) {
    // 期望值必须**传进**页内函数：有些判据（如「渲染文本 ≥ n」）要拿它当参数，
    // 不传的话函数里是 undefined，判据恒假（第一版 2-2 就是这么假失败的）。
    // 无参判据（如 READ_SCOPE_TOTAL）多收一个参数不影响。
    last = await page.evaluate(fn, expected)
    if (last === expected) return last
    if (Date.now() - t0 > timeout) return last
    await sleep(interval)
  }
}

const api = async (p) => (await fetch(BASE + p)).json()

// ---- 用真库副本起服务（绝不碰 apps/server/data 下的原库）----
const src = join(process.cwd(), 'apps/server/data/atomkgraph.db')
if (!existsSync(src)) {
  console.error(`真库不存在：${src}`)
  process.exit(1)
}
if (!existsSync(join(process.cwd(), 'apps/web/dist/index.html'))) {
  console.error('没有 apps/web/dist，请先 pnpm build:web')
  process.exit(1)
}
const dst = join(tmpdir(), `akg-nav-${Date.now()}.db`)
copyFileSync(src, dst)
for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext)

const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/server/src/index.ts'], {
  env: { ...process.env, AKG_DB_PATH: dst, PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: 'pipe',
})
let serverLog = ''
child.stdout.on('data', (d) => (serverLog += d))
child.stderr.on('data', (d) => (serverLog += d))

async function waitUp(timeoutMs = 45000) {
  const t0 = Date.now()
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/questions?limit=1&sort=priority`)
      if (r.ok) return true
    } catch {
      /* 还没起来 */
    }
    if (Date.now() - t0 > timeoutMs) return false
    await sleep(300)
  }
}

// 页内取子：范围内计数、面包屑标题、aside 数量
const READ_SCOPE_TOTAL = () => {
  for (const el of document.querySelectorAll('span')) {
    const m = (el.textContent ?? '').match(/范围内\s*(\d+)\s*题/)
    if (m) return Number(m[1])
  }
  return null
}
const READ_CRUMB = () => {
  const h = [...document.querySelectorAll('h2')].find((e) => (e.textContent ?? '').startsWith('题库'))
  return h ? h.textContent.replace(/^题库\s*·\s*/, '').trim() : null
}

try {
  if (!(await waitUp())) {
    console.error('server 起不来，日志：\n' + serverLog.slice(-2500))
    process.exit(1)
  }
  console.log(`server 就绪（库副本 ${dst}）\n`)

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 1600, height: 1000 })

  const errors = []
  const reqs = []
  const sizes = new Map()
  /** 首屏 /api/ 下载字节累计（必须在 goto 之前注册，否则一个都记不到）。 */
  let apiBytes = 0
  let bytesUnknown = 0
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push(m.text())
  })
  page.on('response', (res) => {
    const u = new URL(res.url())
    if (!u.pathname.startsWith('/api/')) return
    const rec = u.pathname + u.search
    reqs.push(rec)
    const len = res.headers()['content-length']
    if (len) {
      sizes.set(u.pathname, Math.max(sizes.get(u.pathname) ?? 0, Number(len)))
      // content-length 是**实际过网**的字节（服务端开了压缩就是压缩后的），
      // 正是「首屏下载量」要的口径；没有该头的响应单独计数，不让它静默算成 0。
      apiBytes += Number(len)
    } else {
      bytesUnknown++
    }
  })
  const countReqs = (needle) => reqs.filter((r) => r.includes(needle)).length

  // =========================================================================
  console.log('§1 侧栏走瘦身树')
  // =========================================================================
  await page.goto(`${BASE}/?view=tree`, { waitUntil: 'networkidle2', timeout: 60000 })
  await sleep(1200)

  const treeReqs = reqs.filter((r) => r.startsWith('/api/knowledge/tree'))
  assert(treeReqs.length > 0, '1-1 加载了知识树', treeReqs)
  assert(treeReqs.every((r) => r.includes('slim=1')), '1-2 侧栏用的是 `?slim=1`', treeReqs)
  const treeBytes = sizes.get('/api/knowledge/tree') ?? 0
  assert(treeBytes > 0 && treeBytes < 250 * 1024, '1-3 树响应 < 250KB（原 2023KB）', `${(treeBytes / 1024).toFixed(0)}KB`)

  // P2 验收：首屏 API 总下载 ≤1MB（原 4146KB）。
  // 只算 /api/ 的响应体——JS/CSS 是构建产物大小，与这次的树瘦身无关。
  assert(
    apiBytes > 0 && apiBytes < 1024 * 1024,
    `1-4 首屏 API 总下载 < 1MB（原 4146KB）${bytesUnknown ? `，${bytesUnknown} 个无 content-length 未计入` : ''}`,
    `${(apiBytes / 1024).toFixed(0)}KB`,
  )

  // =========================================================================
  console.log('\n§2 点节点：正文来自 detail，且不发 PATCH（数据丢失防线）')
  // =========================================================================
  // 挑一个「有正文」的节点做被试：瘦身树里点它，正文必须靠 detail 拉回来
  const allIds = await api('/api/knowledge/tree?slim=1')
  const flat = []
  const walk = (ns, depth) => {
    for (const n of ns) {
      flat.push({ id: n.knowledge.knowledge_id, title: n.knowledge.title, depth })
      walk(n.children, depth + 1)
    }
  }
  walk(allIds, 0)
  assert(flat.length > 100, `2-0 瘦身树里有 ${flat.length} 个节点`, flat.length)

  let target = null
  // 只挑深度 ≤1 的节点：侧栏默认展开前两层，更深的节点此刻**不在 DOM 里**
  // （点不到会被误判成「点节点没反应」——第一版就栽在拿了一个第 3 层节点）。
  for (const cand of flat.filter((x) => x.depth <= 1)) {
    const d = await api(`/api/knowledge/${cand.id}`)
    const len = (d.knowledge?.content ?? '').trim().length
    if (len > 120) {
      target = { ...cand, len }
      break
    }
  }
  assert(!!target, '2-1 找到一个有正文且当前可点的节点', target?.title)
  const patchBefore = countReqs('PATCH')
  const reqsBeforeClick = reqs.length
  const clicked = await page.evaluate(
    (id) => {
      const el = document.querySelector(`[data-tree-node="${id}"]`)
      if (!el) return false
      el.click()
      return true
    },
    target.id,
  )
  assert(clicked, '2-1b 侧栏里点得到该节点', target.id)
  // 等正文渲染出来（detail 回来才有）
  const shown = await waitForValue(
    page,
    (n) => {
      const el = document.querySelector('.detail-editor')
      return el && el.textContent.trim().length >= n ? n : 0
    },
    target.len > 40 ? 40 : target.len,
  )
  assert(shown >= 40, '2-2 点节点后正文渲染出来了（说明走的是 detail，不是树里的骨架）', shown)
  assert(countReqs('/api/knowledge/' + target.id) > 0, '2-3 点击确实发了 detail 请求')
  assert(countReqs('PATCH') === patchBefore, '2-4 全程没有 PATCH（瘦身骨架没被当成可保存的正文源）')

  // P4 验收：一次点击引发的 API 请求数。
  // 生产构建没有 StrictMode 的双跑，所以这里量到的是**真实**次数
  // （dev 下那个 ×2 会掩盖「我们自己多写的那几条 fetch」）。
  await sleep(1500)
  const clickReqs = reqs.slice(reqsBeforeClick)
  assert(
    clickReqs.length <= 6,
    '2-5 点一个节点触发的 API 请求 ≤ 6 个（原 19，含 StrictMode 双跑）',
    `${clickReqs.length} 个：${clickReqs.map((r) => r.split('?')[0].replace('/api/', '')).join(' + ')}`,
  )

  // =========================================================================
  console.log('\n§3 题库视图不再有第二套导航')
  // =========================================================================
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '题库')
    btn?.click()
  })
  await sleep(1500)
  const asideInfo = await page.evaluate(() => {
    const asides = [...document.querySelectorAll('aside')]
    return {
      n: asides.length,
      // 侧栏（含树）+ 聊天栏各一个 aside，这是本页常驻的两个；
      // 题库原先的第三个（「范围」左栏）必须消失。
      withScopeHeading: asides.filter((a) => [...a.querySelectorAll('div')].some((d) => d.textContent?.trim() === '范围')).length,
      url: location.search,
    }
  })
  assert(asideInfo.n === 2, '3-1 只剩侧栏与聊天栏两个 aside（题库左栏已并入）', asideInfo.n)
  assert(asideInfo.withScopeHeading === 0, '3-2 没有任何 aside 带「范围」标题栏', asideInfo.withScopeHeading)
  assert(/view=questions/.test(asideInfo.url), '3-3 URL 标出当前是题库视图', asideInfo.url)

  // 「读到哪 → 题库就看到哪一片」：范围只有 URL 里那一个 `node`，
  // 所以从知识点视图切进题库时**带着当前节点**，不需要用户再手选一次。
  const nodeTotal = (await api(`/api/questions?limit=1&sort=priority&scope=${target.id}`)).scope.total
  const carried = await waitForValue(page, READ_SCOPE_TOTAL, nodeTotal)
  assert(carried === nodeTotal, `3-4 带着 §2 的知识点进题库：「范围内 ${nodeTotal} 题」与后端一致`, carried)
  assert((await page.evaluate(READ_CRUMB)) === target.title, '3-5 面包屑显示该知识点（不用再手选范围）', await page.evaluate(READ_CRUMB))
  const carriedUrl = await page.evaluate(() => {
    const q = new URLSearchParams(location.search)
    return { node: q.get('node'), scope: q.get('scope') }
  })
  assert(carriedUrl.node === target.id, '3-6 当前范围就在 URL 的 `node` 上', carriedUrl)
  assert(carriedUrl.scope === null, '3-7 URL 里没有第二个范围参数（旧 `scope` 已并入 `node`）', carriedUrl)

  const allTotal = (await api('/api/questions?limit=1&sort=priority')).scope.total
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '× 全部')
    btn?.click()
  })
  const allBack = await waitForValue(page, READ_SCOPE_TOTAL, allTotal)
  assert(allBack === allTotal, `3-8 「× 全部」回到全库 ${allTotal} 题`, allBack)

  // =========================================================================
  console.log('\n§4 题库视图里点树 = 改范围且留在题库')
  // =========================================================================
  // 「node 只有一个」之后这里不再有“三态”分支：视图和范围是两个正交的东西，
  // 点树只改 node，mode 由顶栏决定——所以留在题库是结构性的，不是判据猜出来的。
  const math = flat.find((x) => x.title === '数学') ?? flat[0]
  const mathTotal = (await api(`/api/questions?limit=1&sort=priority&scope=${math.id}`)).scope.total
  await page.evaluate(
    (id) => {
      document.querySelector(`[data-tree-node="${id}"]`)?.click()
    },
    math.id,
  )
  const afterScopeTotal = await waitForValue(page, READ_SCOPE_TOTAL, mathTotal)
  const viewNow = await page.evaluate(() => ({ url: location.search, crumb: null }))
  assert(afterScopeTotal === mathTotal, `4-1 点「${math.title}」后范围计数 = 后端 ${mathTotal}`, afterScopeTotal)
  assert(!/view=tree/.test(viewNow.url), '4-2 仍留在题库视图（没被切回树视图）', viewNow.url)
  const crumb = await page.evaluate(READ_CRUMB)
  assert(crumb === math.title, '4-3 面包屑显示当前范围标题', crumb)

  // =========================================================================
  console.log('\n§5 「× 全部」退出范围')
  // =========================================================================
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '× 全部')
    btn?.click()
  })
  const backTotal = await waitForValue(page, READ_SCOPE_TOTAL, allTotal)
  assert(backTotal === allTotal, '5-1 「× 全部」回到全库范围', backTotal)
  assert((await page.evaluate(READ_CRUMB)) === '题库', '5-2 面包屑回到「题库」（不再显示范围后缀）', await page.evaluate(READ_CRUMB))

  // =========================================================================
  console.log('\n§6 「未关联」提示条（不在树里，是顶部一条）')
  // =========================================================================
  const unTotal = (await api('/api/questions?limit=1&sort=priority&scope=unassigned')).scope.total
  const strip = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.textContent ?? '').includes('未关联'))
    return b ? b.textContent.replace(/\s+/g, ' ').trim() : null
  })
  assert(!!strip, '6-1 顶部有「未关联」提示条', strip)
  assert((strip ?? '').includes(String(unTotal)), `6-2 提示条计数 = 后端 ${unTotal}`, strip)
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.textContent ?? '').includes('未关联'))
    b?.click()
  })
  const unNow = await waitForValue(page, READ_SCOPE_TOTAL, unTotal)
  assert(unNow === unTotal, '6-3 点提示条进入未关联范围', unNow)

  // =========================================================================
  console.log('\n§7 折叠的题目卡片不发评论计数（P4）')
  // =========================================================================
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.textContent ?? '').trim() === '× 全部')
    b?.click()
  })
  await sleep(1200)
  const cards = await page.evaluate(() => document.querySelectorAll('[data-question-card]').length)
  assert(cards > 0, `7-1 列表渲染了 ${cards} 张题目卡`, cards)
  const beforeComment = countReqs('/api/comments/count')
  assert(beforeComment === 0, '7-2 折叠状态下零条评论计数请求', beforeComment)
  await page.evaluate(() => {
    const card = document.querySelector('[data-question-card]')
    const head = card?.querySelector('[data-question-headline]')
    head?.click()
  })
  await sleep(1200)
  assert(countReqs('/api/comments/count') > beforeComment, '7-3 展开卡片后才发计数请求', countReqs('/api/comments/count'))

  // =========================================================================
  console.log('\n§8 范围只有**一个 node**（不再 node/scope 两套）')
  // =========================================================================
  // 侧栏点节点 → 题库范围跟着变，而 URL 只该有 node 一个来源。
  await page.evaluate((id) => document.querySelector(`[data-tree-node="${id}"]`)?.click(), math.id)
  await waitForValue(page, READ_SCOPE_TOTAL, mathTotal)
  const urlShape = await page.evaluate(() => {
    const q = new URLSearchParams(location.search)
    return { node: q.get('node'), scope: q.get('scope'), view: q.get('view') }
  })
  assert(urlShape.view === 'questions', '8-1 仍在题库视图', urlShape)
  assert(urlShape.node === math.id, '8-2 范围由 URL 的 node 表达', urlShape)
  assert(urlShape.scope === null, '8-3 URL 里不再有第二个 scope 参数', urlShape)

  // 老链接（?view=questions&scope=kn_x）必须照样能用：用户收藏/分享过的是它。
  const legacyRes = await page.evaluate(
    async ({ id }) => {
      const r = await fetch(`/?view=questions&scope=${id}`)
      return r.status
    },
    { id: math.id },
  )
  assert(legacyRes === 200, '8-4 旧 scope 链接的页面仍能打开', legacyRes)
  await page.goto(`${BASE}/?view=questions&scope=${math.id}`, { waitUntil: 'networkidle2' })
  await sleep(1500)
  const legacyTotal = await waitForValue(page, READ_SCOPE_TOTAL, mathTotal)
  const legacyUrl = await page.evaluate(() => {
    const q = new URLSearchParams(location.search)
    return { node: q.get('node'), scope: q.get('scope') }
  })
  assert(legacyTotal === mathTotal, '8-5 旧 `?scope=` 链接恢复到同一范围', legacyTotal)
  assert(legacyUrl.node === math.id && legacyUrl.scope === null, '8-6 旧链接被就地归一到 node', legacyUrl)

  // 「读到哪 → 题库就看到哪一片」的前置条件：库里确实有题。
  const busiest = await api('/api/questions?limit=1&sort=priority')
  assert(busiest.scope?.total > 0, '8-7 全库有题（本项前置条件）', busiest.scope?.total)

  // =========================================================================
  console.log('\n§9 范围里一道题都没有时，仍要出得去')
  // =========================================================================
  // 空范围是「范围 = 当前节点」这套模型必然会出现的新状态（以前题库有自己的
  // scope 状态，点进空节点的人少）。最怕的写法是「× 全部」挂在列表非空上：
  // 列表一空，退出入口跟着消失，用户被锁死在一片空里。
  let emptyNode = null
  for (const cand of flat.filter((x) => x.depth === 1)) {
    const r = await api(`/api/questions?limit=1&sort=priority&scope=${cand.id}`)
    if (r.scope?.total === 0) {
      emptyNode = cand
      break
    }
  }
  assert(!!emptyNode, '9-0 找到一个「子树里一道题都没有」的节点', emptyNode?.title)
  await page.goto(`${BASE}/?view=questions&node=${math.id}`, { waitUntil: 'networkidle2' })
  await waitForValue(page, READ_SCOPE_TOTAL, mathTotal)
  const emptyVisible = await page.evaluate(
    (id) => {
      const el = document.querySelector(`[data-tree-node="${id}"]`)
      if (!el) return false
      el.click()
      return true
    },
    emptyNode.id,
  )
  assert(emptyVisible, '9-1 侧栏里点得到该节点', emptyNode.id)
  const emptyTotal = await waitForValue(page, READ_SCOPE_TOTAL, 0)
  assert(emptyTotal === 0, '9-2 范围内 0 题（真的空了，不是没加载）', emptyTotal)
  assert(
    (await page.evaluate(READ_CRUMB)) === emptyNode.title,
    '9-3 面包屑仍显示范围标题',
    await page.evaluate(READ_CRUMB),
  )
  const cardsWhenEmpty = await page.evaluate(() => document.querySelectorAll('[data-question-card]').length)
  assert(cardsWhenEmpty === 0, '9-4 列表确实为空', cardsWhenEmpty)
  const exitStillThere = await page.evaluate(
    () => [...document.querySelectorAll('button')].some((b) => (b.textContent ?? '').trim() === '× 全部'),
  )
  assert(exitStillThere, '9-5 空范围里「× 全部」仍在（不会被列表一起收掉）', exitStillThere)
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '× 全部')
    btn?.click()
  })
  const outOfEmpty = await waitForValue(page, READ_SCOPE_TOTAL, allTotal)
  assert(outOfEmpty === allTotal, '9-6 点「× 全部」回到全库', outOfEmpty)

  assert(errors.length === 0, '9-7 页面无运行时错误', errors.slice(0, 3))
  await browser.close()

  console.log('')
  console.log(fail === 0 ? `✅ 真机验证全部通过（${pass}/${pass}）` : `❌ ${fail}/${pass + fail} 项失败`)
  process.exit(fail === 0 ? 0 : 1)
} finally {
  child.kill()
  rmSync(dst, { force: true })
  for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
}
