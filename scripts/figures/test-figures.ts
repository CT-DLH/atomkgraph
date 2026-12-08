// 配图归位的纯函数测试
//
// 只测「图该挂到哪道题」——这是整条配图链路里唯一会**悄悄挂错**的地方
// （图错了比缺图更难发现：题干非空、图也在、看起来一切正常）。
//
// 运行：npx tsx scripts/test-figures.ts

import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  attachFigures,
  collectFiguresByQuestion,
  figureDiagnosticsProblems,
  figureUrlsIn,
  questionNoFromAnchor,
  repairExtractedFigures,
  type FigureRegion,
} from '../../packages/core/src/ingest/figures.js'
import type { LayoutQuestion } from '../../packages/core/src/ingest/layout.js'

function assert(cond: unknown, msg: string): void {
  if (cond) return
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    console.log(`✗ ${msg}（期望 ${e}，实际 ${a}）`)
    throw new Error(`断言失败: ${msg}（期望 ${e}，实际 ${a}）`)
  }
}

function mkQ(no: string, stem: string, pageFrom = 1, pageTo = 1): LayoutQuestion {
  return {
    no,
    seq: Number(no) || null,
    page_from: pageFrom,
    page_to: pageTo,
    text: stem,
    stem,
    options: '',
    solution: '',
    figures: [],
    problems: [],
  }
}

function mkRegion(page: number, png: string, above = '', below = ''): FigureRegion {
  return {
    page,
    bbox: [0, 0, 100, 100],
    png,
    width: 100,
    height: 100,
    bytes: 10,
    area_ratio: 0.05,
    items: 20,
    text_above: above,
    text_below: below,
    kind: 'vector',
  }
}

function tmpPng(dir: string, name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, body, 'utf8')
  return p
}

function caseAnchorNo(): void {
  eq('0-1 阿拉伯题号', questionNoFromAnchor('17. 设三棱锥 P-ABC 的底面是正三角形'), '17')
  eq('0-2 中文题号', questionNoFromAnchor('四、(本题 15 分)已知平面区域 D'), '四')
  eq('0-3 第 N 题', questionNoFromAnchor('第 3 题 求极限'), '3')
  eq('0-4 没有题号', questionNoFromAnchor('（2）由此可得'), null)
  eq('0-5 正文里的数字不算', questionNoFromAnchor('设 2 个向量'), null)
}

async function caseByNo(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'akg-fig-'))
  const assets = join(dir, 'assets')
  const png = tmpPng(dir, 'a.png', 'AAA')
  const q1 = mkQ('1', '1. 求 $1+1$')
  const q2 = mkQ('2', '2. 设三棱锥 P-ABC，求体积。\n（图见右下）')
  const r = await attachFigures([q1, q2], [mkRegion(1, png, '2. 设三棱锥 P-ABC，求体积。')], { assetsDir: assets })
  eq('1-1 挂到第 2 题', q2.stem.includes('![]('), true)
  eq('1-2 第 1 题没被塞图', q1.stem.includes('![]('), false)
  eq('1-3 计入已归位', r.placed, 1)
  // 必须**紧跟**在锚点行后面：追加到题干末尾看起来「也插进去了」，其实位置全错
  const anchorEnd = q2.stem.indexOf('求体积。') + '求体积。'.length
  const between = q2.stem.slice(anchorEnd, q2.stem.indexOf('![]('))
  assert(between.trim() === '', '1-4 图应紧跟锚点行（中间只允许空行）')
  eq('1-5 正文重算后带图', q2.text.includes('![]('), true)

  // 锚点来自文本层、题干来自 OCR（乱码卷的常态）：两套字对不上，图只能落在题干末尾。
  // 「落在末尾」和「插对位置」在库里长得一样，必须留痕。
  const q3 = mkQ('4', '4. 设区域 D 由曲线围成，求其面积。')
  const r3 = await attachFigures([q3], [mkRegion(1, png, '四、(本题15 分)己知平面区域D= {怡，y)')], { assetsDir: assets })
  // 变异：insertMarkdown 不返回 anchored / 调用方不标 problems → 1-6 红
  eq('1-6 锚点没匹配上要标待复核', q3.problems.length, 1)
  eq('1-7 且报告里也要有一条', r3.problems.length, 1)
}

async function caseByText(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'akg-fig-'))
  const assets = join(dir, 'assets')
  const png = tmpPng(dir, 'b.png', 'BBB')
  // 锚点行没有题号（续行），只能靠文字命中
  const q = mkQ('3', '3. 设 $f(x)$ 在闭区间上连续且可导，证明存在中点使等式成立。')
  const r = await attachFigures([q], [mkRegion(1, png, '证明存在中点使等式成立。')], { assetsDir: assets })
  eq('2-1 按锚点文字归位', r.placed, 1)
  assert(q.stem.includes('![]('), '2-2 图插进了题干')
  eq('2-3 没标待复核', q.problems.length, 0)
}

async function caseSingleQuestionPage(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'akg-fig-'))
  const assets = join(dir, 'assets')
  const png = tmpPng(dir, 'c.png', 'CCC')
  const q = mkQ('5', '5. 计算曲面积分。', 2, 2)
  const r = await attachFigures([q], [mkRegion(2, png)], { assetsDir: assets })
  eq('3-1 单题页兜底挂上', r.placed, 1)
  // 兜底必须留痕：位置可能不准
  assert(q.problems.some((p) => p.includes('位置可能不准')), '3-2 兜底要标待复核')
}

async function caseMultiQuestionPage(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'akg-fig-'))
  const assets = join(dir, 'assets')
  const png = tmpPng(dir, 'd.png', 'DDD')
  const q1 = mkQ('6', '6. 第一题。', 2, 2)
  const q2 = mkQ('7', '7. 第二题。', 2, 2)
  const r = await attachFigures([q1, q2], [mkRegion(2, png)], { assetsDir: assets })
  eq('4-1 多题页也挂（带标记）', r.placed, 1)
  assert(r.problems.some((p) => p.includes('无法确定属于哪道题')), '4-2 必须报出来')
  const attached = [q1, q2].find((q) => q.stem.includes('![]('))
  assert(attached && attached.problems.some((p) => p.includes('需复核')), '4-3 被挂的那题要留痕')

  // 图在页面上半 → 该页第一题；下半 → 最后一题（唯一的确定性依据是纵向位置）
  const top = { ...mkRegion(2, png), bbox: [0, 60, 100, 160] as [number, number, number, number], page_height: 800 }
  const bottom = { ...mkRegion(2, png), bbox: [0, 600, 100, 700] as [number, number, number, number], page_height: 800 }
  const a1 = mkQ('6', '6. 第一题。', 2, 2)
  const a2 = mkQ('7', '7. 第二题。', 2, 2)
  await attachFigures([a1, a2], [top], { assetsDir: assets })
  eq('4-4 上半页挂第一题', a1.stem.includes('![]('), true)
  const b1 = mkQ('6', '6. 第一题。', 2, 2)
  const b2 = mkQ('7', '7. 第二题。', 2, 2)
  await attachFigures([b1, b2], [bottom], { assetsDir: assets })
  eq('4-5 下半页挂最后一题', b2.stem.includes('![]('), true)
}

async function caseMissingPng(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'akg-fig-'))
  const q = mkQ('1', '1. 甲')
  const r = await attachFigures([q], [mkRegion(1, join(dir, 'nope.png'), '1. 甲')], {
    assetsDir: join(dir, 'assets'),
  })
  eq('5-1 没 PNG 不算挂上', r.placed, 0)
  eq('5-2 计入未挂', r.unplaced, 1)
  assert(r.problems.some((p) => p.includes('没有 PNG')), '5-3 要说清原因')
}

async function caseContentAddressed(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'akg-fig-'))
  const assets = join(dir, 'assets')
  const a1 = tmpPng(dir, 'x1.png', 'SAME')
  const a2 = tmpPng(dir, 'x2.png', 'SAME')
  const q1 = mkQ('1', '1. 甲，见下图。')
  const q2 = mkQ('2', '2. 乙，见下图。')
  const r = await attachFigures(
    [q1, q2],
    [mkRegion(1, a1, '1. 甲，见下图。'), mkRegion(1, a2, '2. 乙，见下图。')],
    { assetsDir: assets },
  )
  eq('6-1 两张都挂上', r.placed, 2)
  // 内容相同的图只落一份文件
  eq('6-2 内容寻址去重', readdirSync(assets).length, 1)
  eq('6-3 两个 URL 相同', r.assets[0]?.url, r.assets[1]?.url)
}

// ---- 7. 抽题后的「图有没有被模型丢掉」核对 ----

function caseCollectByQuestion(): void {
  const u1 = '/api/assets/fig-aaaaaaaaaaaa.png'
  const u2 = '/api/assets/fig-bbbbbbbbbbbb.png'
  const q1 = mkQ('一(1)', `设问如下。\n\n![](${u1})\n\n求值。`)
  const q2 = mkQ('一（2）', `另一问。\n\n![](${u2})\n\n求值。`) // 全角括号
  const q3 = mkQ('二', '没有图的题。')
  const m = collectFiguresByQuestion([q1, q2, q3])
  eq('7-1 图按对齐键归堆', [...m.keys()], ['s:一(1)', 's:一(2)'])
  eq('7-2 每题各一张', [m.get('s:一(1)'), m.get('s:一(2)')], [[u1], [u2]])
  // 变异：不归一（直接用 raw no 当键）→ 一（2）与一(2) 两种写法在跨阶段比对时对不上
  eq('7-3 全角/半角括号归一后同一个键', m.has('s:一(2)'), true)
  eq('7-4 没有图的题不进表', m.has('s:二'), false)
  eq('7-5 只认图片后缀', figureUrlsIn(`/api/assets/a.png /api/assets/b.pdf /api/assets/c.JPG`), ['/api/assets/a.png'])
  // 变异：不去重 → 同一张图出现两次会算成两张
  eq('7-6 同一 URL 只算一次', figureUrlsIn(`![](${u1}) 又见 ![](${u1})`), [u1])
}

function caseRepairDropped(): void {
  const u = '/api/assets/fig-111111111111.png'
  const byQ = new Map([['#3', [u]]])
  const q = { question_no: '3', content: '3. 如图所示，求三棱锥体积。', source_detail: '第3题 #1（p2）', issues: [] as string[], needs_review: false }
  const r = repairExtractedFigures([q], byQ)
  // 变异：不核对（直接 return）→ 7-7/7-8 红
  eq('7-7 模型丢了的图补回 1 张', r.repaired, 1)
  eq('7-8 补回的图进 content', figureUrlsIn(q.content), [u])
  eq('7-9 补回后标待复核', q.needs_review, true)
}

function caseRepairKept(): void {
  const u = '/api/assets/fig-222222222222.png'
  const byQ = new Map([['#3', [u]]])
  const q = { question_no: '3', content: `3. 如图。\n\n![](${u})\n\n【参考解答】\n由体积公式得…`, source_detail: '第3题 #1（p2）' }
  const r = repairExtractedFigures([q], byQ)
  eq('7-10 模型自己带出来了就不补', r.repaired, 0)
  eq('7-11 不重复插同一张图', figureUrlsIn(q.content).length, 1)
  // 补图位置：有【参考解答】时必须插在它前面，插到解答后面 = 把图算进解答
  const q2 = { question_no: '4', content: '4. 如图。\n\n【参考解答】\n设边长为 a。', source_detail: '第4题 #1（p2）' }
  repairExtractedFigures([q2], new Map([['#4', [u]]]))
  eq('7-12 补在【参考解答】之前', q2.content.indexOf('![](') < q2.content.indexOf('【参考解答】'), true)
}

function caseRepairUnmapped(): void {
  const u = '/api/assets/fig-333333333333.png'
  const byQ = new Map([['#5', [u]]])
  // 抽题结果里没有第 5 题（喂/回题数不一致，或模型把两题合成了一题）
  const q = { question_no: '3', content: '3. 别的题。', source_detail: '第3题 #1（p2）' }
  const r = repairExtractedFigures([q], byQ)
  // 变异：把对不上号的图悄悄丢掉（不加 problems / unmapped）→ 7-13/7-14 红
  eq('7-13 对不上号的图计数', r.unmapped, 1)
  eq('7-14 对不上号要留痕', r.problems.length, 1)
  // 没题号的题（退回整批标签的批次）：不能瞎猜
  const q2 = { content: '某题。', source_detail: '第1题 #1（p1）' }
  eq('7-15 没有题号时不猜', repairExtractedFigures([q2], byQ).repaired, 0)
}

function caseRepairIdempotent(): void {
  const u = '/api/assets/fig-444444444444.png'
  const byQ = new Map([['#6', [u]]])
  const q = { question_no: '6', content: '6. 如图。', source_detail: '第6题 #1（p3）' }
  repairExtractedFigures([q], byQ)
  // 变异：插入前不查「已经有了」→ 第二次会再插一遍
  eq('7-16 重跑不再插一遍', repairExtractedFigures([q], byQ).repaired, 0)
  eq('7-17 重跑后仍只有一张图', figureUrlsIn(q.content).length, 1)
}

/** 整页位图页产出 0 张图时，必须报出来（过去是完全静默的成功）。 */
function caseDiagnostics(): void {
  // 变异：figureDiagnosticsProblems 恒返回 [] → 8-1 红
  const p = figureDiagnosticsProblems({ silent_pages: [14, 15, 18] }, false)
  eq('8-1 静默页要报出来', p.length, 1)
  assert(p[0]!.includes('14, 15, 18'), '8-2 点名是哪几页')
  assert(p[0]!.includes('rasterRegions'), '8-3 要告诉用户怎么才能拿到图')
  eq('8-4 没有诊断不误报', figureDiagnosticsProblems(undefined, false).length, 0)
  eq('8-5 空列表不误报', figureDiagnosticsProblems({ silent_pages: [] }, true).length, 0)
  assert(
    figureDiagnosticsProblems({ silent_pages: [60] }, true)[0]!.includes('本来就没有插图'),
    '8-6 已开 raster 时换一种说法',
  )
}

async function main(): Promise<void> {
  caseAnchorNo()
  await caseByNo()
  await caseByText()
  await caseSingleQuestionPage()
  await caseMultiQuestionPage()
  await caseMissingPng()
  await caseContentAddressed()
  await caseCollectByQuestion()
  caseRepairDropped()
  caseRepairKept()
  caseRepairUnmapped()
  caseRepairIdempotent()
  caseDiagnostics()
  console.log('✅ 配图测试全部通过')
}

main().catch((e) => {
  console.log(`✗ ${(e as Error).message}`)
  process.exit(1)
})
