// 变异测试：验证 test-corpus.ts 的断言真会红。
//
// 覆盖六处「模型输出再烂也必须由代码守住」的地方：
//   合订卷判成答案册 / 重复认领 / pair 结构 / 文本层不可读被当残缺跳过 / needs_vision 信模型 / 漏项不报。
//
// 运行：node scripts/mutate-corpus.mjs

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const CORPUS = 'packages/core/src/ingest/corpus.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    // 先判 answers 再判 combined：`试题及参考答案` 会被当成纯答案册，第 15–17 届题目全丢
    name: 'M1 合订卷误判成答案册（判断顺序颠倒）',
    file: CORPUS,
    from: `  if (/试题及答案|试题及参考答案|试题及答案解析|试题及解答/.test(basename)) hints.role = 'combined'
  else if (/答案解析|参考答案|答案/.test(basename)) hints.role = 'answers'`,
    to: `  if (/答案解析|参考答案|答案/.test(basename)) hints.role = 'answers'
  else if (/试题及答案|试题及参考答案|试题及答案解析|试题及解答/.test(basename)) hints.role = 'combined'`,
    expect: '1-1c',
  },
  {
    // 同一份文件被两个组认领时不拦：后一组会以为自己也覆盖了它
    name: 'M2 重复认领不拦',
    file: CORPUS,
    from: `      const prev = seen.get(id)
      if (prev) {
        problems.push(\`\${title}：\${id} 已被「\${prev}」认领，同一份文件不能进两个组\`)
        continue
      }`,
    to: `      const prev = seen.get(id)
      if (false) {
        problems.push(\`\${title}：\${id} 已被「\${prev}」认领，同一份文件不能进两个组\`)
        continue
      }`,
    expect: '2-3',
  },
  {
    // pair 组结构不校验：两份题配成「配对组」，答案永远缺席
    name: 'M3 pair 组结构不校验',
    file: CORPUS,
    from: '      if (q !== 1 || a !== 1) problems.push(',
    to: '      if (false) problems.push(',
    expect: '2-2b',
  },
  {
    // 不救援：模型把「无文本层」当残缺判 skip，这两份就永远进不了库
    name: 'M4 文本层不可读不救援',
    file: CORPUS,
    from: '    if (!lift.length) continue',
    to: '    if (true) continue',
    expect: '2-7',
  },
  {
    // needs_vision 改成常量（等价于信模型）：乱码文件不会被送去视觉
    name: 'M5 needs_vision 不信代码计算',
    file: CORPUS,
    from: `    const needsVision = planned.some((p) => {
      const f = byId.get(p.file_id)
      return !!f && f.layer !== 'usable'
    })`,
    to: '    const needsVision = false',
    expect: '2-8',
  },
  {
    // 漏项不报：少一份文件没有任何提示，只表现为「这届的答案册没进流水线」
    name: 'M6 漏项不报',
    file: CORPUS,
    from: '  if (ungrouped.length) {',
    to: '  if (false) {',
    expect: '2-2c',
  },
  {
    // 教辅材料的「题干/压轴题」认不出题目卷：整份卷子在清单里显示「没有线索」，
    // 规划模型就会把它当成讲义 skip 掉
    name: 'M7 教辅题干不认题目卷',
    file: CORPUS,
    from: '  else if (/试题|试卷|题干|练习|压轴题|作业/.test(basename)) hints.role = \'questions\'',
    to: '  else if (/试题|试卷/.test(basename)) hints.role = \'questions\'',
    expect: '1-6',
  },
  {
    // 救援不排除讲解材料：课堂笔记/课件被强行改判成视觉试卷，覆盖模型「应走知识点链路」的判断
    name: 'M8 救援把讲义也塞进题库',
    file: CORPUS,
    from: '      if (f && isExplanatory(f) && f.layer !== \'usable\') {',
    to: '      if (false) {',
    expect: '2-12',
  },
  {
    // 编目只认 PDF：docx/pptx 与转写件全被静默丢掉，全局视图缺一块
    name: 'M9 编目只认 PDF',
    file: CORPUS,
    from: "const SOURCE_EXTS = new Set(['.pdf', '.md', '.markdown', '.txt'])",
    to: "const SOURCE_EXTS = new Set(['.pdf'])",
    expect: '3-5',
  },
  {
    // 同内容副本不标重复：模型会把两份都规划进去，后面抽题整批重复
    name: 'M10 副本不查重',
    file: CORPUS,
    from: '      const owner = hashOwner.get(doc.content_hash)',
    to: '      const owner = undefined',
    expect: '3-7',
  },
  {
    // --skip-pdf 不生效：清洗产物和脏 PDF 一起编目，又回到脏文本层
    name: 'M11 skipPdf 不生效',
    file: CORPUS,
    from: '          if (SOURCE_EXTS.has(ext) && !(skipPdf && ext === \'.pdf\') && !seen.has(p)) {',
    to: '          if (SOURCE_EXTS.has(ext) && !seen.has(p)) {',
    expect: '3-9',
  },
  {
    // 递归不跳过依赖/缓存目录 → 400 个 node_modules README 吃光 MAX_FILES
    name: 'M12 递归不跳过噪音目录',
    file: CORPUS,
    from: '        if (e.isDirectory() && SKIP_WALK_DIRS.has(e.name)) continue',
    to: '        // MUTANT: 不跳过',
    expect: '3-11',
  },
  {
    // 先 resolve 再 filter：resolve('') = cwd，空参数变成把整个项目根当语料目录
    name: 'M13 空 text-dir 变成项目根目录',
    file: CORPUS,
    from: `    .filter(Boolean)
    .map((s) => resolve(s))`,
    to: `    .map((s) => resolve(s))`,
    expect: '3-12',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-corpus.ts'], {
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
  // 仓库文件是 CRLF，js 里写的多行片段是 LF —— 不按实际换行符改写就永远匹配不上
  const crlf = orig.includes('\r\n')
  const c = {
    ...raw,
    from: crlf ? raw.from.replace(/\n/g, '\r\n') : raw.from,
    to: crlf ? raw.to.replace(/\n/g, '\r\n') : raw.to,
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
    writeFileSync(c.file, orig) // 无论如何先还原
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
