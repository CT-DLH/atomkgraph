// 变异测试：验证 test-figure-inventory.ts 的断言真会红。
// 运行：node scripts/mutate-figure-inventory.mjs
// ⚠ 与其它回归/变异**串行**跑：变异会临时改写源码。
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const FILE = 'scripts/figure-inventory.ts'

/** @type {Array<{name:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    name: 'M1 图注行不解析',
    from: 'const CAPTION_RE = /^⟦\\s*图\\s*([^：:]+?)\\s*[：:]\\s*(.+?)\\s*⟧\\s*$/',
    to: 'const CAPTION_RE = /^⟦X\\s*图\\s*([^：:]+?)\\s*[：:]\\s*(.+?)\\s*⟧\\s*$/',
    expect: '1-7',
  },
  {
    name: 'M2 图片引用不解析',
    from: 'const IMAGE_RE = /^!\\[([^\\]]*)\\]\\(([^)]+)\\)\\s*$/',
    to: 'const IMAGE_RE = /^!X\\[([^\\]]*)\\]\\(([^)]+)\\)\\s*$/',
    expect: '1-4',
  },
  {
    name: 'M3 bbox 占位不算占位',
    from: '        placeholder: true,\n        needsReview: true,\n        problems: [`仍是 bbox 占位（未裁图）：${bbox}`],',
    to: '        placeholder: false,\n        needsReview: true,\n        problems: [`仍是 bbox 占位（未裁图）：${bbox}`],',
    expect: '1-5',
  },
  {
    name: 'M4 没给 assets 也报缺文件',
    from: '  const checkAssets = Boolean(opts.assetsDir)',
    to: '  const checkAssets = true',
    expect: '2-4',
  },
  {
    name: 'M5 不拦路径穿越',
    from: "  if (!/^[\\w-]+\\.(png|jpg|jpeg|webp|svg)$/i.test(name)) return ''",
    to: "  if (false) return ''",
    expect: '2-6',
  },
  {
    name: 'M6 图注后缺图不记账',
    from: "    if (pendingCaption && line && !line.startsWith('<!--')) {",
    to: "    if (false && pendingCaption && line && !line.startsWith('<!--')) {",
    expect: '2-9',
  },
  {
    name: 'M7 自动裁图不标需复核',
    from: '        needsReview: true,\n        problems: [],',
    to: '        needsReview: false,\n        problems: [],',
    expect: '1-11',
  },
]

function runTest() {
  try {
    return execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-figure-inventory.ts'], {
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
  const origRaw = readFileSync(FILE, 'utf8')
  const eol = origRaw.includes('\r\n') ? '\r\n' : '\n'
  const orig = origRaw.replace(/\r\n/g, '\n')
  if (!orig.includes(c.from)) {
    console.log(`✗ ${c.name}：变异点没匹配上（实现改了？）`)
    bad++
    continue
  }
  let res
  try {
    writeFileSync(FILE, orig.replace(c.from, c.to).replace(/\n/g, eol), 'utf8')
    res = runTest()
  } finally {
    writeFileSync(FILE, origRaw, 'utf8')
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
