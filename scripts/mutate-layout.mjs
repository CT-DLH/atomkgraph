// 变异测试：验证 test-layout.ts 的断言真会红。
//
// 覆盖八处「模型输出再烂也必须由代码守住」的地方：
//   覆盖记账 / 无号 stem 降级 / 带号 cont 升级 / 解答新开题 / 孤立解答套上一题 /
//   答案按题号挂回 / 缺号报告 / 解答不进正文 / 题号去装饰。
//
// 运行：node scripts/mutate-layout.mjs

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const LAYOUT = 'packages/core/src/ingest/layout.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    // 漏标的行不计账：整段正文静默消失，报告看起来一切正常
    name: 'M1 未覆盖行不记账',
    file: LAYOUT,
    from: '    uncovered += line.trim().length',
    to: '    uncovered += 0',
    expect: '1-1',
  },
  {
    // 无号 stem 无条件降级：前面没有题时，那一段就彻底没了
    name: 'M2 无号 stem 无条件降级',
    file: LAYOUT,
    from: "      if (prev && (prev.kind === 'stem' || prev.kind === 'cont')) {",
    to: '      if (prev) {',
    expect: '2-3',
  },
  {
    // 带号 cont 不升级：跨页的第一题会被并进上一题，题数少一道且没人发现
    name: 'M3 带号 cont 不升级',
    file: LAYOUT,
    from: "    if (b.kind === 'cont' && b.no) {",
    to: '    if (false && b.no) {',
    expect: '3-1',
  },
  {
    // 解答当成题：真卷 6 道大题变 12 条，其中一半是解答续文
    name: 'M4 解答新开题',
    file: LAYOUT,
    from: "      if (b.kind === 'stem') {\r\n        cur = newQuestion(b, p.page)",
    to: "      if (b.kind === 'stem' || b.kind === 'solution') {\r\n        cur = newQuestion(b, p.page)",
    expect: '4-1',
  },
  {
    // 答案册题号对不上就顺手套上一题：答案张冠李戴，从数据上完全看不出来
    name: 'M5 孤立解答套上一题',
    file: LAYOUT,
    from: '        if (isAnswerPage && b.no) {',
    to: '        if (false) {',
    expect: '6-1',
  },
  {
    // 答案不按题号挂回：合订卷的答案全部丢掉（或全落到最后一道题上）
    name: 'M6 答案不按题号挂回',
    file: LAYOUT,
    from: '        const target = b.no ? byNo.get(normalizeKey(b.no)) : undefined',
    to: '        const target = undefined as LayoutQuestion | undefined',
    expect: '5-1',
  },
  {
    // 缺号不报：模型漏了一题，题号 1,2,4 看起来照样「正常」
    name: 'M7 缺号不报',
    file: LAYOUT,
    from: '  for (let i = 1; i <= max; i++) if (!have.has(i)) missingNos.push(i)',
    to: '  for (let i = 1; i <= max; i++) if (false) missingNos.push(i)',
    expect: '7-1',
  },
  {
    // 解答不进正文：抽题模型看不到答案，只能全填 missing
    name: 'M8 解答不进正文',
    file: LAYOUT,
    from: '  if (q.solution) parts.push(`【参考解答】\\n${q.solution}`)',
    to: '  if (false) parts.push(`【参考解答】\\n${q.solution}`)',
    expect: '8-5',
  },
  {
    // 不按「大题标题」判、见 (N) 就拆：解答题的两问被拆成两道题，答案各挂一半
    name: 'M10 解答题也按小问拆',
    file: LAYOUT,
    from: '    if (!q.section || !FILL_IN_SECTION.test(q.section)) {',
    to: '    if (false) {',
    expect: '10-4',
  },
  {
    // 不检查编号连续：题目正文里偶然出现的 (1) 被当成小题标号，一题拆成两题
    name: 'M11 小问编号不校验连续性',
    file: LAYOUT,
    from: '    const contiguous = marks.length >= 2 && marks.every((m, i) => m.n === i + 1)',
    to: '    const contiguous = marks.length >= 2',
    expect: '10-6',
  },
  {
    // 重排不做唯一性校验：填空 1–5 + 解答 1–5 被搅乱成 1,1,2,2…
    name: 'M12 重排不校验题号唯一',
    file: LAYOUT,
    from: '    questions.length >= 3 && seqs.length === questions.length && new Set(seqs).size === seqs.length',
    to: '    questions.length >= 3 && seqs.length === questions.length',
    expect: '11-3',
  },
  {
    // 剥页码没有「至少留 6 字」保护：短题干被整行删掉
    name: 'M13 剥页码把正文裁没',
    file: LAYOUT,
    from: '    if (kept.trim().length < 6) return lines.slice(0, i).join(\'\\n\').trim() || text',
    to: '    if (false) return lines.slice(0, i).join(\'\\n\').trim() || text',
    expect: '9-5',
  },
  {
    // 版式缓存按文件 hash 算键：同一份 PDF 换了文本（文本层→视觉）仍命中旧缓存，
    // 乱码时期切出来的行号套到视觉文本上（实测 11 题变 8 题，且不报任何错）
    name: 'M14 版式缓存按文件 hash',
    file: LAYOUT,
    from: '  const path = cachePath(dir, layoutCacheKey(doc), conf.model)',
    to: '  const path = cachePath(dir, doc.content_hash, conf.model)',
    expect: '13-4',
  },
  {
    // 有页失败也报 complete：半份版式交给装配，那一页的题整页消失且不报错
    name: 'M15 缺页也报 complete',
    file: LAYOUT,
    from: "  const complete = pages.every((p) => p.blocks.length > 0 || p.role === 'blank')",
    to: '  const complete = true',
    expect: '13-6',
  },
  {
    // 题号不去装饰：「第 4 题」进库，label 变成「第第 4 题题」
    name: 'M9 题号不去装饰',
    file: LAYOUT,
    from: "    .replace(/^第\\s*/, '')\r\n",
    to: '',
    expect: '0-6',
  },
  {
    // 退回「一页一次调用」：延迟跟输入长度无关，三页要三次调用，实测两次撞超时 → 整份退回
    name: 'M16 退回一页一次调用',
    file: LAYOUT,
    from: '  const chunks = chunkPages(todo, opts)',
    to: '  const chunks = todo.map((p) => [p])',
    expect: '14-1',
  },
  {
    // 分组忽略 pagesPerCall：探针/试点想只发一次也做不到
    name: 'M17 分组不看 pagesPerCall',
    file: LAYOUT,
    from: '  const maxPages = Math.max(1, opts.pagesPerCall ?? 4)',
    to: '  const maxPages = Math.max(1, 4)',
    expect: '14-4',
  },
  {
    // 整组失败就整组作废（不二分）：坏一页让另外三页陪着白跑，几十分钟起
    name: 'M18 整组失败不二分',
    file: LAYOUT,
    from: `      const mid = Math.ceil(pages.length / 2)
      await runChunk(pages.slice(0, mid), depth)
      await runChunk(pages.slice(mid), depth)
      return
    }
    for (const [no, lay] of got) {`,
    to: `      for (const p of pages) failed.set(p.page, msg)
      return
    }
    for (const [no, lay] of got) {`,
    expect: '14-6',
  },
  {
    // 模型漏页时不算失败、也不补要：少一页版式 = 少一整页的题，而 complete 还是 true
    name: 'M19 漏页不判失败',
    file: LAYOUT,
    from: '    const miss = pages.filter((p) => !got.has(p.page))',
    to: '    const miss: Array<{ page: number; text: string }> = []',
    expect: '14-8',
  },
  {
    // 覆盖不全不补跑：漏掉的那几行就是几道题的题干，题少了但没人知道为什么
    name: 'M20 覆盖不全不补跑',
    file: LAYOUT,
    from: '    if (depth === 0) {',
    to: '    if (false) {',
    expect: '15-1',
  },
  {
    // complete 只看「有没有块」不看覆盖：半份版式被当成成功，整页题干静默消失
    name: 'M21 覆盖不全仍算成功',
    file: LAYOUT,
    from: "  const complete = pages.every((p) => p.blocks.length > 0 || p.role === 'blank') && gaps.length === 0",
    to: "  const complete = pages.every((p) => p.blocks.length > 0 || p.role === 'blank')",
    expect: '15-4',
  },
  {
    // 空题不计数：切段时那道题被跳过，「装配 10 题→抽出 9 题」，统计上看不出丢的是哪一题
    name: 'M22 空题不统计',
    file: LAYOUT,
    from: '      empty_text: emptyText.length,',
    to: '      empty_text: 0,',
    expect: '16-1',
  },
  {
    // 填空题小问不补大题号：`(4)` 归一成 4，与解答题「四、」共用对齐键，配图/解答挂错题
    name: 'M23 小问号不补大题号',
    file: LAYOUT,
    from: "    const { seq, clean } = normalizeQuestionNo(qualifySubNo(b.no ?? '', curSection))",
    to: "    const { seq, clean } = normalizeQuestionNo(b.no ?? '')",
    expect: '17-6',
  },
  {
    // 撞号不报：重复号会把「缺号」检查填平，两道不同的题静默共用一条解答/一张图
    name: 'M24 题号重复不报',
    file: LAYOUT,
    from: "  const dup = seqs.filter((s, i) => seqs.indexOf(s) !== i)",
    to: '  const dup: number[] = []',
    expect: '17-8',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-layout.ts'], {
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
    from: crlf ? raw.from.replace(/\r?\n/g, '\r\n') : raw.from.replace(/\r?\n/g, '\n'),
    to: crlf ? raw.to.replace(/\r?\n/g, '\r\n') : raw.to.replace(/\r?\n/g, '\n'),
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
