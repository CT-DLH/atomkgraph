// 变异测试：验证 test-figure-redraw.ts 的断言真会红。
// 运行：node scripts/mutate-figure-scene.mjs
//
// ⚠ 与回归**串行**跑：变异会临时改写源码，并行跑回归会读到被改过的文件（R59 踩过）。
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const SCENE = 'packages/core/src/ingest/figure-scene.ts'
const CLI = 'scripts/figure-redraw.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    // 允许 <image> = 允许把参考图 base64 塞回来，「重绘」退化成「截图转存」
    name: 'M1 不拦 <image>',
    file: CLI,
    from: '  if (/<image\\b/i.test(noXmlns)) problems.push',
    to: '  if (/<imageX\\b/i.test(noXmlns)) problems.push',
    expect: '2-5',
  },
  {
    // 不摘命名空间里的 xmlns，任何一份正常 SVG 都会被判成外链
    name: 'M2 不摘 xmlns 就判外链',
    file: CLI,
    from: '  const noXmlns = raw.replace(/xmlns(:\\w+)?="[^"]*"/gi, \'xmlns=""\')',
    to: '  const noXmlns = raw',
    expect: '2-1',
  },
  {
    // 一条文字都没有也算通过：标注全丢的图会被当成「画好了」
    name: 'M3 不查有无文字',
    file: CLI,
    from: '  if (texts.length === 0) problems.push',
    to: '  if (false) problems.push',
    expect: '2-10',
  },
  {
    // 标签不做去空白：模型把「多对一 模型」写成带空格就判漏字
    name: 'M4 标签不去空白',
    file: CLI,
    from: "  const missing = list.filter((l) => !containsAcrossTexts(l.replace(/\\s+/g, ''), texts))",
    to: '  const missing = list.filter((l) => !containsAcrossTexts(l, texts))',
    expect: '4-3',
  },
  {
    // 只比单个 text、不跨相邻 text 拼：拆成两段 tspan 的标注全判漏
    name: 'M5 不跨相邻 text 拼接',
    file: CLI,
    from: "      acc += (texts[j] ?? '').replace(/\\s+/g, '')\n      if (acc.includes(target)) return true",
    to: "      if ((texts[j] ?? '').replace(/\\s+/g, '').includes(target)) return true",
    expect: '4-5',
  },
  {
    // 不查文字重叠：p60 那种「内核空间」压在「核心线程」上的图会静默通过
    name: 'M6 不查文字重叠',
    file: SCENE,
    from: '  const overlaps = textOverlaps(scene)\n  if (overlaps.length) {',
    to: '  const overlaps: Array<[string, string]> = []\n  if (overlaps.length) {',
    expect: '7-21',
  },
  {
    // 文字不转义：带 < & 的标注会把 SVG 结构写坏
    name: 'M7 文字不转义',
    file: SCENE,
    from: 'font-size="${fs}" fill="var(--viz-fg)">${esc(it.s)}</text>',
    to: 'font-size="${fs}" fill="var(--viz-fg)">${it.s}</text>',
    expect: '7-16',
  },
  {
    // 根元素写死像素宽：塞进正文列会溢出
    name: 'M8 宽度不写 100%',
    file: SCENE,
    from: 'viewBox="0 0 ${w} ${h}" width="100%" ',
    to: 'viewBox="0 0 ${w} ${h}" width="1000" ',
    expect: '7-10',
  },
  {
    // 估算文字宽度时不区分中英文：CJK 只按 0.55em 算，重叠就查不出来
    name: 'M9 中英文同宽',
    file: SCENE,
    from: 'n + (ch.charCodeAt(0) > 0x2e80 ? t.fs : t.fs * 0.55)',
    to: 'n + t.fs * 0.55',
    expect: '7-20',
  },
  {
    // 坏图元补默认值而不是丢弃：一个坐标 NaN 的框会画成横穿全图的线
    name: 'M10 坏图元不丢弃',
    file: SCENE,
    from: '      if (x === null || y === null || rw === null || rh === null || rw <= 0 || rh <= 0) {',
    to: '      if (false) {',
    expect: '7-6',
  },
]

function runTest() {
  try {
    return execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-figure-redraw.ts'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    return `${e.stdout ?? ''}\n${e.stderr ?? ''}`
  }
}

let good = 0
let bad = 0
for (const c of CASES) {
  // 行尾统一成 \n 再匹配：仓库开了 core.autocrlf，工作区可能是 CRLF，
  // 而带换行的变异点（本文件里有一条）按 \n 写的，CRLF 下会「匹配不上」被误判成 not-caught。
  const origRaw = readFileSync(c.file, 'utf8')
  const eol = origRaw.includes('\r\n') ? '\r\n' : '\n'
  const orig = origRaw.replace(/\r\n/g, '\n')
  if (!orig.includes(c.from)) {
    console.log(`✗ ${c.name}：变异点没匹配上（实现改了？）`)
    bad++
    continue
  }
  let res
  try {
    writeFileSync(c.file, orig.replace(c.from, c.to).replace(/\n/g, eol), 'utf8')
    res = runTest()
  } finally {
    // 还原**原始字节**：还原成归一化后的内容会把工作区的行尾永久改掉
    writeFileSync(c.file, origRaw, 'utf8')
  }
  const line = res.split('\n').find((l) => l.includes('✗'))
  if (line && line.includes(c.expect)) {
    console.log(`✓ ${c.name} → 变红（${line.trim().slice(0, 70)}）`)
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${line ? `（先红的是 ${line.trim().slice(0, 60)}）` : '（测试全过或崩了）'}`)
    bad++
  }
}
console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
