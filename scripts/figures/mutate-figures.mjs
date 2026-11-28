// 变异测试：验证 test-figures.ts 的断言真会红。
//
// 覆盖五处「图会悄悄挂错」的地方：
//   题号识别 / 多题页兜底 / 缺 PNG 不拦 / 内容寻址去重 / 挂完不重算正文 / 锚点定位。
//
// 运行：node scripts/mutate-figures.mjs

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const FIG = 'packages/core/src/ingest/figures.ts'
const LAYOUT = 'packages/core/src/ingest/layout.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    // 「第 3 题」认不出题号：只能退到文字匹配，锚点行常常匹配不上
    name: 'M1 认不出「第 N 题」',
    file: FIG,
    from: "  const m = text.trim().match(/^(?:第\\s*)?([一二三四五六七八九十百]+|\\d{1,3})\\s*(?:题|[、.．)）])/)",
    to: "  const m = text.trim().match(/^(?:第\\s*)?([一二三四五六七八九十百]+|\\d{1,3})\\s*[、.．)）]/)",
    expect: '0-3',
  },
  {
    // 多题页也走「单题页」分支：悄悄挂到第一题，且没有「需复核」标记
    name: 'M2 多题页当单题页处理',
    file: FIG,
    from: '    if (onPage.length === 1) {',
    to: '    if (onPage.length >= 1) {',
    expect: '4-3',
  },
  {
    // 缺 PNG 不拦：readFile 抛错，整批配图任务崩掉（或者更糟：被上层吞掉）
    name: 'M3 缺 PNG 不拦',
    file: FIG,
    from: '    if (!r.png || !existsSync(r.png)) {',
    to: '    if (false) {',
    expect: '5-1',
  },
  {
    // 文件名不用内容 hash：同一张图每次落一份新文件，图床越跑越大
    name: 'M4 图片文件名不去重',
    file: FIG,
    from: "    const hash = createHash('sha1').update(buf).digest('hex').slice(0, 12)",
    to: '    const hash = String(Date.now()) + String(Math.random()).slice(2, 6)',
    expect: '6-3',
  },
  {
    // 挂完图不重算 text：段里没有图（layoutToSegments 读的是 text）
    name: 'M5 挂完图不重算正文',
    file: FIG,
    from: '  for (const q of questions) if (q.problems.length || q.stem.includes(urlPrefix)) q.text = composeQuestionText(q)',
    to: '  void composeQuestionText',
    expect: '1-5',
  },
  {
    // 锚点定位失效：图一律追加到题干末尾（位置错了但看不出来）
    name: 'M6 图一律追加到末尾',
    file: FIG,
    from: '  const a = anchor.trim()',
    to: "  const a = ''",
    expect: '1-4',
  },
  {
    // 抽题后不核对：模型把 ![](...) 当噪音删了，也没人发现（图静默丢失）
    name: 'M7 抽题后不核对配图',
    file: FIG,
    from: '    const missing = urls.filter((u) => !have.has(u))',
    to: '    const missing: string[] = []',
    expect: '7-7',
  },
  {
    // 不查「已经有这张图」：重跑一次就多插一张（同一张图在题干里出现两遍）
    name: 'M8 补图前不查重',
    file: FIG,
    from: '    const have = new Set(figureUrlsIn(q.content))',
    to: '    const have = new Set<string>()',
    expect: '7-10',
  },
  {
    // 补图位置不看【参考解答】：图被塞到解答后面，读者会以为那是解答的一部分
    name: 'M9 补图不避让解答',
    file: FIG,
    from: "    const at = q.content.indexOf('【参考解答】')",
    to: '    const at = -1',
    expect: '7-12',
  },
  {
    // 对不上号的图悄悄丢掉：题号缺失/计数不一致时，图就没了，而报告一切正常
    name: 'M10 对不上号不记账',
    file: FIG,
    from: '    result.unmapped += urls.length',
    to: '    result.unmapped += 0',
    expect: '7-13',
  },
  {
    // 对齐键不归一全角括号：`一（1）` 与 `一(1)` 变成两个键，跨阶段比对静默失配
    name: 'M11 对齐键不归一括号',
    file: LAYOUT,
    from: "  return `s:${clean.replace(/[（(]/g, '(').replace(/[）)]/g, ')').replace(/[\\s\\u3000]/g, '')}`",
    to: '  return `s:${clean}`',
    expect: '7-3',
  },
  {
    // 锚点没匹配上也当「插对了」：图默默落在题干末尾，没人会去核
    name: 'M12 锚点落空不留痕',
    file: FIG,
    from: '        if (!ins.anchored) {',
    to: '        if (false) {',
    expect: '1-6',
  },
  {
    // 整页位图产出 0 张图又变回静默成功：流水线一路绿灯，用户以为教材没图
    name: 'M13 静默页不报',
    file: FIG,
    from: '  if (!silent.length) return []',
    to: '  if (true) return [] // MUTANT',
    expect: '8-1',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-figures.ts'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out }
  } catch (e) {
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

let good = 0
let bad = 0
for (const raw of CASES) {
  const orig = readFileSync(raw.file, 'utf8')
  const crlf = orig.includes('\r\n')
  const c = {
    ...raw,
    from: crlf ? raw.from.replace(/\r?\n/g, '\r\n') : raw.from,
    to: crlf ? raw.to.replace(/\r?\n/g, '\r\n') : raw.to,
  }
  if (!orig.includes(c.from)) {
    console.log(`✗ ${c.name}：变异点没匹配上（实现改了？）`)
    bad++
    continue
  }
  writeFileSync(c.file, orig.replace(c.from, c.to))
  let res
  try {
    res = runTest()
  } finally {
    writeFileSync(c.file, orig)
  }
  const failedLine = res.out.split('\n').find((l) => l.includes('✗'))
  if (!res.ok && failedLine) {
    const hitExpected = failedLine.includes(c.expect)
    console.log(
      `✓ ${c.name} → 变红（${hitExpected ? '' : `注意：先红的是 ${c.expect} 之外的一条`}）${failedLine.trim().slice(0, 70)}`,
    )
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${res.ok ? '（测试全过）' : ''}`)
    bad++
  }
}

console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
