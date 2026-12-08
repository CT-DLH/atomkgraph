// 插图重绘的**离线**测试：只验纯函数（截取 / 硬校验 / 取字 / 召回 / 画布换算）。
// 不调模型、不渲染、不写生产库——模型好不好用是动态的，逻辑对不对必须能进 CI。
// 运行：npx tsx scripts/test-figure-redraw.ts
import {
  extractSvg,
  labelRecall,
  pngSize,
  REDRAW_CANVAS_W,
  svgAudit,
  svgTexts,
} from './figure-redraw.js'
import {
  parseFigureScene,
  renderSceneSvg,
  sceneAudit,
  sceneCanvas,
  sceneTexts,
  textOverlaps,
} from '../../packages/core/src/ingest/figure-scene.js'

let pass = 0
let fail = 0
function check(name: string, cond: unknown, detail?: unknown): void {
  if (cond) {
    pass++
    return
  }
  fail++
  console.log(`✗ ${name}${detail !== undefined ? `（实际 ${JSON.stringify(detail)}）` : ''}`)
}
function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    fail++
    console.log(`✗ ${name}（期望 ${e}，实际 ${a}`)
  } else pass++
}

const OK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 387" width="100%">
  <g font-family="'Microsoft YaHei',sans-serif" fill="var(--viz-fg)">
    <rect x="40" y="40" width="120" height="40" fill="var(--viz-panel)" stroke="var(--viz-border-strong)"/>
    <text x="100" y="65" text-anchor="middle">用户线程</text>
    <text x="100" y="200">用户空间</text>
    <text x="100" y="260">内核空间</text>
  </g>
</svg>`

// ---------------------------------------------------------------------------
// 1. 从模型输出里截 SVG
// ---------------------------------------------------------------------------
eq('1-1 剥掉 markdown 围栏', extractSvg('```svg\n' + OK_SVG + '\n```'), OK_SVG)
eq('1-2 丢掉前言与后记', extractSvg('好的，这是重绘结果：\n' + OK_SVG + '\n希望符合要求。'), OK_SVG)
check('1-3 只有前半截时原样返回', extractSvg('<svg viewBox="0 0 1 1"><text>x</text>').startsWith('<svg'))
check('1-4 完全没有 svg 时返回原文', extractSvg('抱歉，我无法重绘').includes('无法重绘'))
eq('1-5 BOM 不影响定位', extractSvg('\uFEFF' + OK_SVG), OK_SVG)

// ---------------------------------------------------------------------------
// 2. 硬校验（这是「重绘」与「截图转存」的分界线）
// ---------------------------------------------------------------------------
const okAudit = svgAudit(OK_SVG)
check('2-1 正常 SVG 通过', okAudit.ok, okAudit.problems)
eq('2-2 认出 viewBox', okAudit.viewBox, '0 0 1000 387')
eq('2-3 抽出 3 段文字', okAudit.texts.length, 3)
eq('2-4 文本按顺序', okAudit.texts, ['用户线程', '用户空间', '内核空间'])

const imgAudit = svgAudit(OK_SVG.replace('</svg>', '<image href="x.png"/></svg>'))
check('2-5 拒绝 <image>（嵌图不算重绘）', !imgAudit.ok && imgAudit.problems.some((p) => p.includes('<image')), imgAudit.problems)

const dataAudit = svgAudit(
  `<svg viewBox="0 0 10 10"><image xlink:href="data:image/png;base64,AAA"/><text>a</text></svg>`,
)
check('2-6 拒绝 data: 内联资源', !dataAudit.ok && dataAudit.problems.some((p) => p.includes('data:')), dataAudit.problems)

const httpAudit = svgAudit(`<svg viewBox="0 0 10 10"><image href="https://a/b.png"/><text>a</text></svg>`)
check('2-7 拒绝外链', !httpAudit.ok && httpAudit.problems.some((p) => p.includes('http')), httpAudit.problems)

const scriptAudit = svgAudit(OK_SVG.replace('</svg>', '<script>1</script></svg>'))
check('2-8 拒绝 <script>', !scriptAudit.ok && scriptAudit.problems.some((p) => p.includes('<script')), scriptAudit.problems)

const foAudit = svgAudit(OK_SVG.replace('</svg>', '<foreignObject/></svg>'))
check('2-9 拒绝 foreignObject', !foAudit.ok && foAudit.problems.some((p) => p.includes('foreignObject')), foAudit.problems)

const noText = svgAudit('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>')
check('2-10 没有 <text> 判失败', !noText.ok && noText.problems.some((p) => p.includes('<text>')), noText.problems)

const noViewBox = svgAudit('<svg><text>x</text></svg>')
check('2-11 缺 viewBox 判失败', !noViewBox.ok && noViewBox.problems.some((p) => p.includes('viewBox')), noViewBox.problems)

const badViewBox = svgAudit('<svg viewBox="0 0 10"><text>x</text></svg>')
check('2-12 viewBox 不是四个数判失败', !badViewBox.ok, badViewBox.problems)

const fenceAudit = svgAudit('```svg\n' + OK_SVG + '\n```')
check('2-13 未截取的围栏会让首行校验失败', !fenceAudit.ok, fenceAudit.problems)

// 命名空间里的 http:// 是唯一允许的 http，不能因为 xmlns 就判外链——它会误伤每一份正常输出
check('2-14 xmlns 不算外链', !okAudit.problems.some((p) => p.includes('http')), okAudit.problems)

// ---------------------------------------------------------------------------
// 3. 文字抽取
// ---------------------------------------------------------------------------
eq(
  '3-1 tspan 拼成一行',
  svgTexts('<text><tspan>用</tspan><tspan>户</tspan></text>'),
  ['用户'],
)
eq('3-2 解 HTML 实体', svgTexts('<text>a&amp;b&lt;c</text>'), ['a&b<c'])
eq('3-3 忽略内部标签', svgTexts('<text>图 <tspan font-size="10">2.7</tspan> 模型</text>'), ['图2.7模型'])
eq('3-4 空白文字丢弃', svgTexts('<text>   </text><text>x</text>'), ['x'])
eq('3-5 不把属性当文字', svgTexts('<text x="1" y="2">真文字</text>'), ['真文字'])
eq('3-6 数字实体', svgTexts('<text>&#29992;&#25143;</text>'), ['用户'])

// ---------------------------------------------------------------------------
// 4. 标签召回
// ---------------------------------------------------------------------------
const texts = ['用户线程', '用户空间', '内核空间', '(a)多对一模型']
eq('4-1 全部召回', labelRecall(['用户线程', '用户空间'], texts), { total: 2, matched: 2, missing: [] })
eq('4-2 列出漏字', labelRecall(['用户线程', '核心线程'], texts), { total: 2, matched: 1, missing: ['核心线程'] })
eq('4-3 去掉标签里的空格再比', labelRecall(['多对一 模型'], texts), { total: 1, matched: 1, missing: [] })
eq('4-4 空标签不计入', labelRecall(['', '  '], texts), { total: 0, matched: 0, missing: [] })
// 模型常把「(a) 多对一模型」拆成两段 tspan：包含匹配必须仍算召回，等值匹配会误判
eq('4-5 拆分到两个 text 也能召回', labelRecall(['(a) 多对一模型'], ['(a)', '多对一模型']), {
  total: 1,
  matched: 1,
  missing: [],
})

// ---------------------------------------------------------------------------
// 5. 画布换算（宽固定，高按原图比例）
// ---------------------------------------------------------------------------
eq('5-1 按原图比例算高', sceneCanvas(1150, 445), { w: REDRAW_CANVAS_W, h: Math.round((REDRAW_CANVAS_W * 445) / 1150) })
eq('5-2 非法尺寸回落到 600', sceneCanvas(0, 445), { w: REDRAW_CANVAS_W, h: 600 })
eq('5-3 极扁的图仍有最小高度', sceneCanvas(10000, 10).h >= 80, true)
eq('5-4 自定义宽度', sceneCanvas(1000, 500, 800), { w: 800, h: 400 })

// ---------------------------------------------------------------------------
// 6. PNG 尺寸（只读 IHDR，不引图像库）
// ---------------------------------------------------------------------------
const png = Buffer.alloc(24)
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
png.writeUInt32BE(1150, 16)
png.writeUInt32BE(445, 20)
eq('6-1 读出宽高', pngSize(png), { width: 1150, height: 445 })
eq('6-2 非 PNG 返回 null', pngSize(Buffer.from('not a png at all, really')), null)
eq('6-3 太短的 buffer 返回 null', pngSize(Buffer.alloc(8)), null)

// ---------------------------------------------------------------------------
// 7. 场景图：解析 → 渲染 → 体检
// ---------------------------------------------------------------------------
const SCENE_JSON = JSON.stringify({
  w: 1000,
  h: 385,
  items: [
    { t: 'text', x: 130, y: 18, s: '用户线程', anchor: 'middle' },
    { t: 'rect', x: 40, y: 55, w: 16, h: 60 },
    { t: 'line', x1: 120, y1: 25, x2: 50, y2: 52, arrow: true },
    { t: 'bracket', x: 160, y: 50, h: 110, label: '用户空间' },
    { t: 'text', x: 110, y: 300, s: '(a) 多对一模型', anchor: 'middle' },
  ],
})

const parsed = parseFigureScene(SCENE_JSON, { w: 1000, h: 385 })
eq('7-1 解析出五个图元', parsed.scene.items.length, 5)
eq('7-2 保留画布尺寸', [parsed.scene.w, parsed.scene.h], [1000, 385])
eq('7-3 没有丢图元的报错', parsed.problems, [])
eq('7-4 剥掉 json 围栏', parseFigureScene('```json\n' + SCENE_JSON + '\n```', { w: 1, h: 1 }).scene.items.length, 5)

// 字符串数字要能吃下（模型偶尔把坐标写成 "130"）
eq(
  '7-5 字符串坐标转成数字',
  parseFigureScene('{"items":[{"t":"text","x":"12","y":"34","s":"甲"}]}', { w: 100, h: 100 }).scene.items[0],
  { t: 'text', x: 12, y: 34, s: '甲', anchor: 'start' },
)
const badScene = parseFigureScene(
  '{"items":[{"t":"rect","x":1,"y":2},{"t":"widget"},{"t":"text","x":5,"y":6,"s":"乙"}]}',
  { w: 100, h: 100 },
)
eq('7-6 坏图元整条丢弃但保留好的', badScene.scene.items.length, 1)
eq('7-7 坏图元各记一条 problem', badScene.problems.map((p) => p.index), [0, 1])
check('7-8 不是 JSON 时抛错', (() => {
  try {
    parseFigureScene('我看不清这张图', { w: 10, h: 10 })
    return false
  } catch {
    return true
  }
})())

const svg = renderSceneSvg(parsed.scene)
check('7-9 渲染出 viewBox', svg.includes('viewBox="0 0 1000 385"'), svg.slice(0, 120))
check('7-10 宽度自适应', svg.includes('width="100%"') && !/<svg[^>]*\sheight=/.test(svg))
check('7-11 自带箭头 marker', svg.includes('id="akg-fig-arrow"') && svg.includes('marker-end="url(#akg-fig-arrow)"'))
check('7-12 配色走主题变量', svg.includes('var(--viz-panel)') && svg.includes('var(--viz-fg)'))
check('7-13 不含位图/脚本', !/<image|<script|data:/.test(svg))
check('7-14 渲染结果能过 SVG 硬校验', svgAudit(svg).ok, svgAudit(svg).problems)
eq('7-15 文字抽取含框内与括号标签', sceneTexts(parsed.scene), ['用户线程', '用户空间', '(a)多对一模型'])
eq('7-16 文字里的 & < 被转义', renderSceneSvg({ w: 10, h: 10, items: [{ t: 'text', x: 1, y: 1, s: 'a<b&c' }] }).includes('a&lt;b&amp;c'), true)

eq('7-17 正常场景无体检问题', sceneAudit(parsed.scene), [])
eq('7-18 空场景报错', sceneAudit({ w: 100, h: 100, items: [] })[0], '一个图元都没有')
check(
  '7-19 越界报错',
  sceneAudit({ w: 100, h: 100, items: [{ t: 'rect', x: 90, y: 90, w: 60, h: 60 }] }).some((p) => p.includes('超出画布')),
)
// p60 实测踩到的那一处：(a) 里括号标签「内核空间」和独立文字「核心线程」落在同一 y
const overlapScene = {
  w: 1000,
  h: 385,
  items: [
    { t: 'bracket' as const, x: 160, y: 180, h: 110, label: '内核空间' },
    { t: 'text' as const, x: 200, y: 230, s: '核心线程' },
  ],
}
eq('7-20 认出文字重叠', textOverlaps(overlapScene), [['内核空间', '核心线程']])
check('7-21 重叠进体检结论', sceneAudit(overlapScene).some((p) => p.includes('文字重叠')))
check(
  '7-22 竖排相距够远不算重叠',
  textOverlaps({
    w: 1000,
    h: 385,
    items: [
      { t: 'text', x: 100, y: 100, s: '用户线程' },
      { t: 'text', x: 100, y: 160, s: '核心线程' },
    ],
  }).length === 0,
)

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
