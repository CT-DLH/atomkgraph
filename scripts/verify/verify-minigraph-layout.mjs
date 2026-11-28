// 小图谱布局 + 新增子节点 验证（真实浏览器）。
// 检测：
//   [1] 全部节点在画布内（父节点未被裁掉）
//   [2] 无节点两两重叠（布局 bug 回归）
//   [3] 祖先节点确实渲染
//   [4] 「+ 新建子节点」块已渲染
//   [5] 点击 → 输入 → 创建 → 子节点数 +1
//   [6] 新节点 parent_id 正确
//   [7] 创建后自动跳转到新节点
//   [8] R15：新节点正文**直接可编辑**（无独立编辑态、无「保存」按钮）
//   [9] 标题与正文都属于新节点（无串台残留）
// 运行：node scripts/verify-minigraph-layout.mjs （需 server:3939 + vite 在跑）
//      可用 AKG_WEB 覆盖前端地址，例如 AKG_WEB=http://127.0.0.1:5199/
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

const WEB = process.env.AKG_WEB ?? 'http://localhost:5173/'
const API = process.env.AKG_API ?? 'http://127.0.0.1:3939'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
function check(cond, msg, detail = '') {
  results.push({ ok: !!cond, msg })
  console.log(`${cond ? '✅' : '❌'} ${msg}${detail ? '  -> ' + detail : ''}`)
}

// 选一个子节点多的知识点当被试（重叠 bug 只在子节点多时暴露）
const all = await (await fetch(`${API}/api/knowledge/brief`)).json()
let target = null
let best = -1
for (const k of all) {
  const nb = await (await fetch(`${API}/api/knowledge/${k.id}/neighborhood`)).json()
  const score = nb.children.length + (nb.ancestors.length > 0 ? 3 : 0)
  if (score > best) {
    best = score
    target = { id: k.id, title: k.title, nb }
  }
}
if (!target || target.nb.children.length < 3) {
  console.log(`⚠️ 无子节点 ≥3 的知识点，重叠验证无意义。最佳：「${target?.title}」${target?.nb.children.length} 个`)
  process.exit(2)
}
console.log(`[被试] 「${target.title}」 祖先 ${target.nb.ancestors.length} / 子节点 ${target.nb.children.length}`)
console.log(`       祖先: ${target.nb.ancestors.map((a) => a.title).join(' → ') || '（无）'}`)

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox'],
})
try {
  const page = await browser.newPage()
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message))
  await page.setViewport({ width: 1280, height: 900 })
  await page.goto(`${WEB}?node=${encodeURIComponent(target.id)}&view=tree`, { waitUntil: 'networkidle2' })
  await sleep(800)

  // 展开「关系图谱」
  const clicked = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent.includes('关系图谱'),
    )
    if (!btn) return false
    btn.click()
    return true
  })
  if (!clicked) {
    console.log('❌ 未找到「关系图谱」入口')
    process.exit(1)
  }
  await sleep(900)

  // 抓取节点几何：只认带 viewBox 宽度 > 100 的那个 svg（画布），
  // 避免抓到侧栏图标（24x24）。
  const geo = await page.evaluate(() => {
    const section = [...document.querySelectorAll('section')].find((s) =>
      s.textContent.includes('关系图谱'),
    )
    if (!section) return null
    const svg = [...section.querySelectorAll('svg')].find(
      (s) => s.viewBox.baseVal.width > 100,
    )
    if (!svg) return null
    const vb = svg.viewBox.baseVal
    const boxes = [...svg.querySelectorAll('g')].map((g) => {
      const rect = g.querySelector('rect')
      const text = g.querySelector('text')
      if (!rect || !text) return null
      const m = (g.getAttribute('transform') || '').match(/translate\(([-\d.]+),\s*([-\d.]+)\)/)
      if (!m) return null
      const w = Number(rect.getAttribute('width'))
      const h = Number(rect.getAttribute('height'))
      return {
        x: Number(m[1]) - w / 2,
        y: Number(m[2]),
        w,
        h,
        label: text.textContent,
      }
    }).filter(Boolean)
    return { vbW: vb.width, vbH: vb.height, boxes }
  })

  if (!geo) {
    console.log('❌ 未渲染图谱 svg')
    process.exit(1)
  }
  console.log(`[画布] viewBox ${geo.vbW.toFixed(0)} x ${geo.vbH.toFixed(0)}，块 ${geo.boxes.length} 个`)

  // [1] 越界检测
  const oob = geo.boxes.filter(
    (b) => b.x < -0.5 || b.y < -0.5 || b.x + b.w > geo.vbW + 0.5 || b.y + b.h > geo.vbH + 0.5,
  )
  check(oob.length === 0, '[1] 全部节点在画布内（父节点未被裁掉）',
    oob.length ? `越界: ${oob.map((b) => b.label).join(', ')}` : `${geo.boxes.length} 个块`)

  // [2] 两两重叠
  const overlaps = []
  for (let i = 0; i < geo.boxes.length; i++) {
    for (let j = i + 1; j < geo.boxes.length; j++) {
      const a = geo.boxes[i]
      const b = geo.boxes[j]
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (ox > 0.5 && oy > 0.5) overlaps.push(`${a.label} ⨯ ${b.label}`)
    }
  }
  check(overlaps.length === 0, '[2] 无节点两两重叠（遮挡已修复）',
    overlaps.length ? overlaps.slice(0, 4).join(' | ') : `${geo.boxes.length} 个块两两不相交`)

  // [3] 祖先渲染
  const labels = geo.boxes.map((b) => b.label)
  const miss = target.nb.ancestors.filter(
    (a) => !labels.some((l) => l && l.startsWith([...a.title].slice(0, 2).join(''))),
  )
  check(miss.length === 0, '[3] 祖先节点全部渲染',
    `期望 ${target.nb.ancestors.length}，缺失 ${miss.length}${miss.length ? '：' + miss.map((m) => m.title).join(',') : ''}`)

  // [4] 「+ 新建子节点」块
  check(labels.some((l) => l && l.includes('新建子节点')), '[4] 「+ 新建子节点」块已渲染')

  await page.screenshot({ path: 'scripts/_shot-minigraph.png' })
  console.log('📸 截图 scripts/_shot-minigraph.png')

  // [5] 新增链路：点块 → 输入 → 创建 → 校验落库 + 是否进入编辑态
  const before = await (await fetch(`${API}/api/knowledge/${target.id}/neighborhood`)).json()
  const newTitle = `自动验证节点_${Date.now().toString().slice(-6)}`

  await page.evaluate(() => {
    const section = [...document.querySelectorAll('section')].find((s) =>
      s.textContent.includes('关系图谱'),
    )
    const g = [...section.querySelectorAll('g')].find((x) =>
      x.querySelector('text')?.textContent?.includes('新建子节点'),
    )
    g?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await sleep(400)

  await page.waitForSelector('input[placeholder*="新子节点标题"]', { timeout: 4000 })
  await page.click('input[placeholder*="新子节点标题"]')
  await page.type('input[placeholder*="新子节点标题"]', newTitle)
  await sleep(150)
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '创建')
    btn?.click()
  })
  await sleep(1400)

  const after = await (await fetch(`${API}/api/knowledge/${target.id}/neighborhood`)).json()
  const created = after.children.find((c) => c.title === newTitle)
  check(
    after.child_total === before.child_total + 1 && !!created,
    '[5] 新建子节点已落库并挂到当前节点下',
    `${before.child_total} → ${after.child_total}${created ? `，id=${created.id}` : '，但未找到新节点'}`,
  )

  // 新节点应已写入正确的 parent_id
  if (created) {
    const detail = await (await fetch(`${API}/api/knowledge/${created.id}`)).json()
    check(
      detail.knowledge.parent_id === target.id,
      '[6] 新节点的 parent_id 正确',
      `parent_id=${detail.knowledge.parent_id}`,
    )
    // 清理：删掉验证产生的节点，避免污染库
    await fetch(`${API}/api/knowledge/${created.id}`, { method: 'DELETE' })
    console.log('🧹 已清理验证节点')
  }

  // [7] 跳转到新节点（页面标题应变成新节点名）
  const title = await page.evaluate(() => {
    const h = document.querySelector('.detail-header h2')
    return h?.textContent ?? ''
  })
  check(title === newTitle, '[7] 创建后自动跳转到新节点', `详情页标题=「${title}」`)

  // [8] R15 之后不再有「编辑态」这个概念——正文本身就是编辑器。
  //     所以这里断言：跳到新节点后，正文编辑器已就位且**可写**（contenteditable）。
  const editableNow = await page.evaluate(() => {
    const prose = document.querySelector('.detail-editor .akg-prose')
    return {
      present: !!prose,
      editable: prose?.getAttribute('contenteditable') === 'true',
      // 旧模型的特征（保存/取消按钮）应该已经不存在了
      hasSaveCancel: [...document.querySelectorAll('button')].some(
        (b) => b.textContent.trim() === '保存',
      ),
    }
  })
  check(
    editableNow.present && editableNow.editable,
    '[8] 创建后新节点正文直接可编辑（R15：无独立编辑态）',
    `编辑器就位=${editableNow.present} 可写=${editableNow.editable}`,
  )
  check(!editableNow.hasSaveCancel, '[8b] 已无独立「保存」按钮（改为失焦自动保存）')

  // [9] 标题不能串台：详情页标题与编辑器内容都必须属于**刚创建的那个节点**。
  //     现在标题是行内 h2，直接读它即可；编辑器内容应为空（新建节点没正文）。
  const editorTitle = await page.evaluate(() => {
    const h = document.querySelector('.detail-header h2')
    const prose = document.querySelector('.detail-editor .akg-prose')
    return { header: h?.textContent?.trim() ?? '', body: prose?.textContent?.trim() ?? '' }
  })
  check(
    editorTitle.header === newTitle,
    '[9] 详情页标题与新节点一致（无串台）',
    `标题栏=「${editorTitle.header}」 期望「${newTitle}」`,
  )
  check(
    editorTitle.body === '',
    '[9b] 新建节点正文为空——证明编辑器确实换成了新节点（未残留上一个）',
    `正文=「${editorTitle.body.slice(0, 40)}」`,
  )

  await page.screenshot({ path: 'scripts/_shot-minigraph-created.png' })
  console.log('📸 截图 scripts/_shot-minigraph-created.png')
} finally {
  await browser.close()
}

const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed ? 1 : 0)
