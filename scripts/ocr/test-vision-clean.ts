// 视觉清洗链路测试（假渲染 + 假清洗器，不调 LLM、不写生产库）
// 运行：npx tsx scripts/test-vision-clean.ts
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  assembleMarkdown,
  CLEAN_VERSION,
  CLEAN_SYSTEM_PROMPT,
  cleanPdfToMarkdown,
  countCleanCache,
  insertFigureImages,
  normalizeCleanOutput,
  parseFigureBoxes,
  writeCleanMarkdown,
  type CleanPageFn,
} from '../../packages/core/src/ingest/vision-clean.js'
import { splitMarkdownPages } from '../../packages/core/src/ingest/parse.js'

let pass = 0
let fail = 0
function check(name: string, cond: unknown, detail?: unknown): void {
  if (cond) { pass++; return }
  fail++
  console.log(`✗ ${name}${detail !== undefined ? `（实际 ${JSON.stringify(detail)}）` : ''}`)
}
function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) { fail++; console.log(`✗ ${name}（期望 ${e}，实际 ${a}`) } else pass++
}

// ---------------------------------------------------------------------------
// 1. 清洗输出归一
// ---------------------------------------------------------------------------
eq('1-1 剥 markdown 围栏', normalizeCleanOutput('```markdown\n## 标题\n正文\n```'), '## 标题\n正文')
eq('1-2 JSON 兜底取 markdown', normalizeCleanOutput('{"markdown":"正文内容"}'), '正文内容')
eq('1-3 JSON 兜底取 text', normalizeCleanOutput('{"text":"另一份"}'), '另一份')
eq('1-4 普通正文不动', normalizeCleanOutput('## 标题\n\n正文段落'), '## 标题\n\n正文段落')
eq('1-5 空串保持空', normalizeCleanOutput(''), '')

// ---------------------------------------------------------------------------
// 2. 拼装：页序、元信息、失败页占位
// ---------------------------------------------------------------------------
const assembled = assembleMarkdown(
  [
    { page: 1, markdown: '第一页正文' },
    { page: 2, failed: '模拟视觉超时' },
    { page: 3, markdown: '第三页正文' },
  ],
  { source: 'book.pdf', model: 'glm-vision', dpi: 200 },
)
check('2-1 头部带版本与来源', assembled.includes(`v${CLEAN_VERSION}`) && assembled.includes('book.pdf'), assembled.slice(0, 120))
eq('2-2 三个页标记', (assembled.match(/<!-- page \d+ -->/g) ?? []).length, 3)
check('2-3 失败页留可见占位', assembled.includes('第 2 页清洗失败：模拟视觉超时'), assembled)
check('2-4 页序正确', assembled.indexOf('<!-- page 1 -->') < assembled.indexOf('<!-- page 2 -->'), assembled)
check('2-5 成功页正文在', assembled.includes('第一页正文') && assembled.includes('第三页正文'))
check(
  '2-6 low 档写进头部、默认档不写',
  assembleMarkdown([{ page: 1, markdown: '正文' }], { source: 'b.pdf', model: 'm', dpi: 200, effort: 'low' }).includes('reasoning=low') &&
    !assembled.includes('reasoning='),
)

// ---------------------------------------------------------------------------
// 3. md 拆页：视觉产物必须能还原页码
// ---------------------------------------------------------------------------
const md =
  '<!-- 视觉清洗产物 v1 -->\n<!-- 下游提示 -->\n\n' +
  '<!-- page 1 -->\n第一页\n\n<!-- page 3 -->\n第三页\n\n<!-- page 7 -->\n第七页\n'
const split = splitMarkdownPages(md)
eq('3-1 三页', split.length, 3)
eq('3-2 页码不连续也保留', split.map((p) => p.page), [1, 3, 7])
eq('3-3 头部元信息不进正文', split[0]?.text, '第一页')
eq('3-4 无标记时仍是一页', splitMarkdownPages('普通 md\n第二行').length, 1)
eq('3-5 无标记时全文不丢', splitMarkdownPages('普通 md\n第二行')[0]?.text, '普通 md\n第二行')

// ---------------------------------------------------------------------------
// 4. 编排：缓存 / 断点续跑 / 失败可见 / 换模型失效
// ---------------------------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), 'akg-vision-clean-'))
const fakePdf = join(tmp, 'book.pdf')
writeFileSync(fakePdf, 'fake pdf bytes')
const cfg = { provider: 'nvidia' as const, model: 'clean-model', apiKey: 'test-key' }
const renderOverride = {
  engine: 'mock',
  pages: [1, 2, 3].map((n) => ({ page: n, path: join(tmp, `p${n}.png`) })),
  ms: 0,
}
const good: CleanPageFn = async (_p, n) => ({ markdown: `第${n}页清洗后的正文。`, warnings: [], ms: 1 })
const bad: CleanPageFn = async (_p, n) => {
  if (n === 2) throw new Error('模拟视觉超时')
  return { markdown: `第${n}页清洗后的正文。`, warnings: [], ms: 1 }
}

try {
  const dirA = join(tmp, 'cacheA')
  const r1 = await cleanPdfToMarkdown(fakePdf, { cfg, cacheDir: dirA, renderOverride, cleanPage: good, concurrency: 2 })
  eq('4-1 三页都在', r1.pages.length, 3)
  eq('4-2 真跑了三次', r1.llm_calls, 3)
  eq('4-3 产物有页标记', (r1.markdown.match(/<!-- page \d+ -->/g) ?? []).length, 3)
  eq('4-4 无失败页', r1.failed_pages, 0)
  eq('4-5 缓存落盘三页', countCleanCache(dirA), 3)

  const r2 = await cleanPdfToMarkdown(fakePdf, { cfg, cacheDir: dirA, renderOverride, cleanPage: good, concurrency: 2 })
  // 变异：不写页缓存 → 4-6 红
  eq('4-6 重跑全命中缓存', r2.llm_calls, 0)
  eq('4-7 缓存页数', r2.cached_pages, 3)

  const cfg2 = { ...cfg, model: 'another-model' }
  const r3 = await cleanPdfToMarkdown(fakePdf, { cfg: cfg2, cacheDir: dirA, renderOverride, cleanPage: good, concurrency: 1 })
  // 变异：缓存不校验 model → 4-8 红
  eq('4-8 换模型旧缓存作废', r3.cached_pages, 0)

  const dirB = join(tmp, 'cacheB')
  const r4 = await cleanPdfToMarkdown(fakePdf, { cfg, cacheDir: dirB, renderOverride, cleanPage: bad, concurrency: 1 })
  // 变异：单页失败不记账 → 4-9 / 4-10 红
  eq('4-9 失败页要计数', r4.failed_pages, 1)
  check('4-10 失败页在 md 里可见', r4.markdown.includes('清洗失败'), r4.markdown.slice(-200))
  check('4-11 其余页照常清洗', r4.markdown.includes('第1页清洗后的正文') && r4.markdown.includes('第3页清洗后的正文'))

  const r5 = await cleanPdfToMarkdown(fakePdf, { cfg, cacheDir: dirB, renderOverride, cleanPage: good, concurrency: 1 })
  // 变异：断点续跑不保留已成功页 → 4-12 红
  eq('4-12 续跑只补失败那页', r5.llm_calls, 1)
  eq('4-13 续跑后无失败', r5.failed_pages, 0)
  eq('4-14 续跑命中两页', r5.cached_pages, 2)

  // 渲染失败也要可见
  const brokenRender = { engine: 'mock', pages: [{ page: 9, path: '', error: 'JPX 解码失败' }], ms: 0 }
  const r6 = await cleanPdfToMarkdown(fakePdf, { cfg, cacheDir: join(tmp, 'cacheC'), renderOverride: brokenRender, cleanPage: good })
  eq('4-15 渲染失败计数', r6.failed_pages, 1)
  check('4-16 渲染失败留痕', r6.markdown.includes('JPX 解码失败'), r6.markdown)

  const outPath = join(tmp, 'nested', 'deep', 'book.clean.md')
  const written = await writeCleanMarkdown(r1.markdown, outPath)
  check('4-17 写盘建目录', existsSync(written), written)
  check('4-18 写盘内容一致', readFileSync(written, 'utf8') === r1.markdown)

  // 换思维链档位 = 换了清洗行为，low 的结果不能被默认档复用（反过来也一样）
  const dirD = join(tmp, 'cacheD')
  await cleanPdfToMarkdown(fakePdf, { cfg, cacheDir: dirD, renderOverride, cleanPage: good })
  const d2 = await cleanPdfToMarkdown(fakePdf, {
    cfg,
    cacheDir: dirD,
    renderOverride,
    cleanPage: good,
    reasoningEffort: 'low',
  })
  eq('4-19 换 reasoning 档位旧缓存作废', d2.cached_pages, 0)
  check('4-20 头部标出 low 档', d2.markdown.includes('reasoning=low'))
  const d3 = await cleanPdfToMarkdown(fakePdf, {
    cfg,
    cacheDir: dirD,
    renderOverride,
    cleanPage: good,
    reasoningEffort: 'low',
  })
  eq('4-21 同档位能复用缓存', d3.cached_pages, 3)

  // 逐页进度：长跑时没有它就只能对着空白终端猜「是卡住了还是在跑」
  const progress: Array<{ page: number; done: number; total: number; ok: boolean; cached?: boolean }> = []
  await cleanPdfToMarkdown(fakePdf, {
    cfg,
    cacheDir: join(tmp, 'cacheE'),
    renderOverride,
    cleanPage: good,
    onProgress: (i) => progress.push(i),
  })
  eq('4-22 每页都回报一次', progress.length, 3)
  eq('4-23 总数正确', progress.map((p) => p.total), [3, 3, 3])
  eq('4-24 序号递增', progress.map((p) => p.done), [1, 2, 3])
  check('4-25 都判成功', progress.every((p) => p.ok), progress)
  const hits: typeof progress = []
  await cleanPdfToMarkdown(fakePdf, {
    cfg,
    cacheDir: join(tmp, 'cacheE'),
    renderOverride,
    cleanPage: good,
    onProgress: (i) => hits.push(i),
  })
  check('4-26 缓存命中的页也回报', hits.every((p) => p.cached === true), hits)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// 5. B 方案：图注 bbox 解析 / 图片链接插入 / 版本与提示词
// ---------------------------------------------------------------------------
const figMd = [
  '<!-- page 60 -->',
  '⟦图2.7：多线程模型⟧',
  '<!-- fig:2.7|bbox=150,412,845,605 -->',
  '正文一段。',
  '<!-- page 61 -->',
  '⟦图2.8：管道通信⟧',
  '',
  '<!-- fig:2.8|bbox=200,500,700,650 -->',
  '⟦图2.9：越界示例⟧',
  '<!-- fig:2.9|bbox=0,0,1200,650 -->',
].join('\n')
const parsedFigs = parseFigureBoxes(figMd)
eq('5-1 解析出两张合法图', parsedFigs.boxes.length, 2)
eq('5-2 页码从 page 标记归属', parsedFigs.boxes.map((b) => b.page), [60, 61])
eq('5-3 图注往前容忍空行', parsedFigs.boxes[1]?.caption, '图2.8 管道通信')
eq('5-4 bbox 原样保留', parsedFigs.boxes[0]?.bbox, [150, 412, 845, 605])
eq('5-5 越界 bbox 记 problems', parsedFigs.problems.length, 1)
check('5-6 问题点名是哪一页', parsedFigs.problems[0]?.includes('61'), parsedFigs.problems)
const inserted = insertFigureImages(figMd, parsedFigs.boxes, (b) =>
  b.page === 60 ? '/api/assets/fig-a.png' : undefined,
)
check('5-7 有 url 的注释行换成图片', inserted.includes('![图2.7 多线程模型](/api/assets/fig-a.png)'), inserted)
check('5-8 没 url 的注释行原样保留', inserted.includes('<!-- fig:2.8|bbox=200,500,700,650 -->'), inserted)
check('5-9 有 url 时 bbox 注释不残留', !inserted.includes('<!-- fig:2.7|bbox='), inserted)
// 变异：改回 1 → 5-10 红（提示词变了，旧页缓存必须作废）
// 不要写死具体数字：CLEAN_VERSION 会随 prompt 迭代一路涨（已到 8），
// 写死「期望 4」等于每次 bump 都要改测试，最后没人改、这条断言变成长期红。
// 真正要守的是「缓存 key 里带版本号」——那由 clean-cache 的 v=CLEAN_VERSION 保证，
// 这里只兜住「版本号还在、且不比 v1 旧」。
eq('5-10 提示词改了必须升缓存版本（≥4）', CLEAN_VERSION >= 4, true)
check(
  '5-11 提示词含归一化 bbox 约定',
  CLEAN_SYSTEM_PROMPT.includes('0–1000') && CLEAN_SYSTEM_PROMPT.includes('fig:N|bbox='),
  CLEAN_SYSTEM_PROMPT.slice(0, 80),
)
// 表格能写进 md，就不该再占一张图：否则「表格也裁图」既搜不到也改不了
check(
  '5-12 表格型编号图明确不留图（排成 md 表格 + 保住编号）',
  CLEAN_SYSTEM_PROMPT.includes('表格式编号图') &&
    CLEAN_SYSTEM_PROMPT.includes('不要留图') &&
    CLEAN_SYSTEM_PROMPT.includes('只有 Markdown 表达不出来的内容才留图'),
  CLEAN_SYSTEM_PROMPT.slice(0, 120),
)
// 实测：只说「表格不留图」时，glm 把 HDLC 帧转成了表，却把 MAC/802.11/802.1Q/PPP 帧留着图。
// 帧格式必须被点名，否则「表格式编号图」这条规则在模型眼里不包括带方框和位域的帧图。
check(
  '5-13 帧格式被点名要排表（否则模型继续当图）',
  CLEAN_SYSTEM_PROMPT.includes('帧格式 / 报文格式') &&
    CLEAN_SYSTEM_PROMPT.includes('字段＋字节数') &&
    CLEAN_SYSTEM_PROMPT.includes('帧格式、字段布局、位域展开'),
  CLEAN_SYSTEM_PROMPT.length,
)

// ---------------------------------------------------------------------------
// 6. 只重洗几页：其余页从旧产物搬过来（否则 --pages 会把整章覆盖成几页）
// ---------------------------------------------------------------------------
const tmp2 = mkdtempSync(join(tmpdir(), 'akg-vision-merge-'))
try {
  const fakePdf2 = join(tmp2, 'book.pdf')
  writeFileSync(fakePdf2, 'fake pdf bytes 2')
  const prevPath = join(tmp2, 'chapter.clean.md')
  writeFileSync(
    prevPath,
    [
      '<!-- 视觉清洗产物 v2 · source=book.pdf -->',
      '',
      '<!-- page 1 -->',
      '旧第一页正文',
      '<!-- page 2 -->',
      '旧第二页正文（这次要重洗）',
      '<!-- page 3 -->',
      '旧第三页正文',
    ].join('\n'),
    'utf8',
  )
  const cfg2 = { provider: 'nvidia' as const, model: 'clean-model', apiKey: 'test-key' }
  const renderOne = (page: number) => ({ engine: 'mock', pages: [{ page, path: join(tmp2, `p${page}.png`) }], ms: 0 })
  const good2: CleanPageFn = async (_p, n) => ({ markdown: `第${n}页重洗后的正文。`, warnings: [], ms: 1 })

  const m1 = await cleanPdfToMarkdown(fakePdf2, {
    cfg: cfg2,
    cacheDir: join(tmp2, 'cache1'),
    renderOverride: renderOne(2),
    cleanPage: good2,
    pages: [2],
    mergeInto: prevPath,
  })
  eq('6-1 合并后仍是整份（3 页）', m1.pages.map((p) => p.page), [1, 2, 3])
  eq('6-2 重洗的那页换了新内容', splitMarkdownPages(m1.markdown).find((p) => p.page === 2)?.text, '第2页重洗后的正文。')
  eq('6-3 没重洗的页原样保留', splitMarkdownPages(m1.markdown).find((p) => p.page === 1)?.text, '旧第一页正文')
  eq('6-4 沿用的页数可核对', m1.reused_pages, 2)
  eq('6-5 沿用不算缓存命中', m1.cached_pages, 0)

  // 重洗失败：旧正文要留住（不然一次失败把整页内容抹掉），但失败必须可见
  const bad2: CleanPageFn = async (_p, n) => {
    if (n === 3) throw new Error('模拟视觉超时')
    return { markdown: `第${n}页重洗后的正文。`, warnings: [], ms: 1 }
  }
  const m2 = await cleanPdfToMarkdown(fakePdf2, {
    cfg: cfg2,
    cacheDir: join(tmp2, 'cache2'),
    renderOverride: renderOne(3),
    cleanPage: bad2,
    pages: [3],
    mergeInto: prevPath,
  })
  eq('6-6 失败页沿用旧正文', splitMarkdownPages(m2.markdown).find((p) => p.page === 3)?.text, '旧第三页正文')
  eq('6-7 但失败仍然计数（退出码会红）', m2.failed_pages, 1)
  check('6-8 警告点名是哪一页失败', m2.merge_warnings.some((w) => w.includes('第 3 页')), m2.merge_warnings)

  // 没有 page 标记的文件不能合并：它会被当成「第 1 页」，静默吞掉其它页
  const plainPath = join(tmp2, 'plain.md')
  writeFileSync(plainPath, '一整篇没有页标记的 md', 'utf8')
  let threw = false
  try {
    await cleanPdfToMarkdown(fakePdf2, {
      cfg: cfg2,
      cacheDir: join(tmp2, 'cache3'),
      renderOverride: renderOne(2),
      cleanPage: good2,
      pages: [2],
      mergeInto: plainPath,
    })
  } catch (e) {
    threw = /page N/.test((e as Error).message)
  }
  check('6-9 无页标记的旧产物直接拒绝（不静默当第 1 页）', threw)
} finally {
  rmSync(tmp2, { recursive: true, force: true })
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
