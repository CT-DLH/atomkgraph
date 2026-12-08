// 内容录入流水线（docs/15）回归测试
// 覆盖 L0 解析 / L1 切分 / L2 抽取归一 / L3 落库幂等与回滚 的**纯逻辑**部分：
// 不依赖 LLM、不依赖特定文件，随时可跑。
//
// 每个断言都做过变异验证——括号里标注了「改什么会让它变红」，改之前请先想清楚。
// 真实 PDF 与真实 LLM 的端到端验证见 docs/15 §九（需 key，不在本脚本内）。

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fixInvalidEscapes, repairJsonText, salvageJsonObjects } from '../../packages/core/src/llm/json-repair.js'
import { segmentDocument } from '../../packages/core/src/ingest/segment.js'
import {
  classifyTransient,
  withTransientRetry,
  RETRY_ATTEMPTS,
  RETRY_BASE_MS,
} from '../../packages/core/src/llm/retry.js'

import {
  dedupeAcrossBlocks,
  extractQuestions,
  isFaithfulContent,
  normalizeExtracted,
  type ChatFn,
  type ExtractedQuestion,
} from '../../packages/core/src/ingest/extract.js'
import { applyQuestions } from '../../packages/core/src/ingest/apply.js'
import { dedupeQuestions } from '../../packages/core/src/ingest/dedupe.js'
import {
  applyLinks,
  buildKnowledgeOutline,
  linkQuestions,
  resolveScopeId,
  type LinkDecision,
  type LinkInput,
} from '../../packages/core/src/ingest/link.js'
import { questionSkeleton, SKELETON_RULE_VERSION } from '../../packages/core/src/question-normalize.js'
import {
  parseSheet,
  bindAnswers,
  buildQuestions,
  splitOptions,
  splitBlankAnswers,
} from '../../packages/core/src/ingest/exercise-sheet.js'
import { cutSheetWithLlm } from '../../packages/core/src/ingest/sheet-llm.js'
import {
  dropCaptionBeforeImage,
  isPageNumberLine,
  isRunningHeaderLine,
  normalizeStem,
  normalizeProse,
  normalizeOption,
  RUNNING_HEADER_RES,
  stripMarkdownMarks,
  stripPageChrome,
} from '../../packages/core/src/ingest/text-clean.js'
import { judgeAnswer } from '../../packages/core/src/ingest/solve-check.js'
import {
  chapterLastPage,
  checkContinuity,
  exerciseSectionStarts,
  upgradeExercisePages,
} from '../../packages/core/src/ingest/upgrade-pages.js'
import { dedupeSplitNodes, withContainerNote } from '../../packages/core/src/ingest/extract-knowledge.js'
import {
  GROUP_MIN,
  SHAPE_MAX_NODES,
  applyShapePlan,
  briefOf,
  flattenForPrompt,
  needsShape,
  parseShapePlan,
  shapeSectionTree,
} from '../../packages/core/src/ingest/shape-tree.js'
import type { SplitNode } from '../../packages/core/src/services/import-service.js'
import {
  alignTitles,
  applyAlign,
  buildAlignUserPrompt,
  flattenForAlign,
} from '../../packages/core/src/ingest/align-titles.js'
import {
  planUnifiedIngest,
  applyUnifiedPlan,
  linkIngestedQuestions,
  incompletePlanReason,
  pruneToSections,
} from '../../packages/core/src/ingest/unified.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { openDatabase, closeDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { LLMError } from '../../packages/core/src/llm/client.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import {
  MOJIBAKE_CTRL_RATIO,
  diagnosePageText,
  diagnoseTextLayer,
  recommendRoute,
  shouldEscalateToVision,
} from '../../packages/core/src/ingest/text-layer-quality.js'

import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { SCHEMA_VERSION } from '../../packages/core/src/db/schema.js'
import { ocrEngineKind, parseFile, parseNativeTextStdout, ParseError, type ParsedDocument } from '../../packages/core/src/ingest/parse.js'
import { buildOutline } from '../../packages/core/src/ingest/outline.js'
import {
  VisionError,
  DEFAULT_VISION_MAX_TOKENS,
  TRANSCRIPT_VERSION,
  parseTranscript,
  type PageTranscript,
  type VisionOcrResult,
  type VisionOcrOptions,
} from '../../packages/core/src/ingest/vision-ocr.js'

let pass = 0
let fail = 0
/** 失败时打印的取证值。`JSON.stringify` 对函数/undefined 返回 undefined，直接 `.slice` 会炸——
 *  而炸的地方恰好在打印失败断言的那一行，表现是「测试崩了」而不是「断言红了」，
 *  变异执行器会把它误判成抓到（M97 实测）。所以这里一律兜成字符串。 */
function dump(v: unknown): string {
  if (v === undefined) return ''
  if (v instanceof Error) return v.message.slice(0, 240)
  try {
    const s = JSON.stringify(v)
    return (s === undefined ? String(v) : s).slice(0, 240)
  } catch {
    return String(v).slice(0, 240)
  }
}
function check(name: string, cond: boolean, extra?: unknown): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}`, dump(extra))
  }
}
function eq<T>(name: string, actual: T, expected: T): void {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

// ---------------------------------------------------------------- 1. JSON 修复

console.log('=== 1. JSON 修复（LLM 输出的坏 JSON）===')

// 变异：把 repairJsonText 里的 fixInvalidEscapes 调用删掉 → 这条立刻红（2026-10-27 真实事故）
const latexObj = '{"questions":[{"content":"$0 \\le x \\le 1$，求 $\\int_0^1 \\frac{x}{2}dx$"}]}'
interface OneQuestionDoc {
  questions: Array<{ content: string }>
}
let parsed: OneQuestionDoc | null = null
try {
  parsed = JSON.parse(repairJsonText(latexObj)) as OneQuestionDoc
} catch {
  parsed = null
}
check('1-1 LaTeX 的 \\le / \\frac 能被修复并解析', parsed !== null, parsed === null ? 'parse failed' : '')
check(
  '1-2 修完后反斜杠内容没被吃掉（\\le 仍在）',
  (parsed?.questions?.[0]?.content ?? '').includes('\\le'),
  parsed?.questions?.[0]?.content,
)
// \frac 的 \f、\theta 的 \t 是合法 JSON 转义，会被静默变成控制字符——必须一并挡住。
// 必须带上 parsed !== null：否则解析失败时这条恒真，等于没断言（取证条件不成立）。
check(
  '1-3 \\frac 不被解析成换页符',
  parsed !== null && !(parsed?.questions?.[0]?.content ?? '').includes('\f'),
)
// 合法转义不能被二次破坏（\\ → \\\\ 会让内容越修越坏）
check('1-4 已经是 \\\\ 的不被重复加倍', fixInvalidEscapes('"a\\\\nb"') === '"a\\\\nb"', fixInvalidEscapes('"a\\\\nb"'))
check('1-5 \\uXXXX 原样保留', fixInvalidEscapes('"\\u4e2d"') === '"\\u4e2d"', fixInvalidEscapes('"\\u4e2d"'))

// \n 是唯一有二义性的转义：Markdown 换行 vs \neq/\nabla/\nu 的开头。
// 变异：把 json-repair 里的 LATEX_N_COMMAND 判断删掉（一律加倍）→ 1-7 立刻红
//       （2026-10-28 实测：8 个知识点正文的换行全变成字面 `\n`，渲染成一整行）
{
  const nlRaw = '{"nodes":[{"content":"第一段\\n\\n第二段"}]}'
  let nl: { nodes: Array<{ content: string }> } | null = null
  try {
    nl = JSON.parse(repairJsonText(nlRaw)) as { nodes: Array<{ content: string }> }
  } catch {
    nl = null
  }
  check('1-9 字符串里的 \\n 仍解析成真换行', nl !== null && (nl.nodes[0]?.content ?? '').includes('\n\n'), JSON.stringify(nl?.nodes?.[0]?.content))
  // 变异：把 LATEX_N_COMMAND 改成永不匹配 → 这条红（\nabla 变成真换行，公式断成两半）
  const nbRaw = '{"c":"$\\nabla f$，且 $\\nu$ 很小"}'
  let nb: { c: string } | null = null
  try {
    nb = JSON.parse(repairJsonText(nbRaw)) as { c: string }
  } catch {
    nb = null
  }
  check('1-10 \\nabla / \\nu 不被当成换行', nb !== null && nb.c.includes('\\nabla') && nb.c.includes('\\nu'), JSON.stringify(nb?.c))
}

// 变异：删掉「剥围栏 / 截花括号 / 去尾随逗号」任一步 → 红
const messy = '好的，结果如下：\n```json\n{"questions":[{"content":"a"},]}\n```\n希望有用'
const fixed = repairJsonText(messy)
check('1-6 围栏+前后废话+尾随逗号都能修', JSON.parse(fixed).questions.length === 1, fixed)

// 变异：把 salvageJsonObjects 改成「见到 { 就记 start」→ 字符串内的花括号会骗过它 → 红
const tricky = '{"questions":[{"content":"集合 {x|x>0} 的补集"}]}'
check('1-7 字符串内的花括号不被误判层级', salvageJsonObjects(tricky).length === 1, salvageJsonObjects(tricky).length)

// 截断救回：残片里已写完整的对象必须捞出来（R30：286 秒后才炸，丢掉等于白跑）
const cut = '{"questions":[{"content":"第一题完整"},{"content":"第二题被切'
check('1-8 截断时救回完整的那一个', salvageJsonObjects(cut).length === 1, salvageJsonObjects(cut).length)

// ---------------------------------------------------------------- 2. L1 切分

console.log('\n=== 2. L1 切分（试卷题号）===')

// fixture 刻意保留两种真实陷阱：
//   ① 题号被 PDF 打散的行挤到行中间（`anxn,9.`）
//   ② 两道题被挤在同一行（`…(x + 1). 4. 求椭球面`）
const PAPER_MD = [
  '<!-- page 1 -->',
  '1. 设 f(x, y) 为连续函数，求极限。',
  '2. 求圆柱体的转动惯量.',
  '3. 求解微分方程 y\'\' − 6y\' + 9y = e3x(x + 1). 4. 求椭球面截得的椭圆长短半轴.',
  '5. 证明: 闭曲面上离原点最近的点处法线必过原点.',
  '6. 计算曲线积分，其中 AB 是沿 y = π cos x 的曲线段.',
  '<!-- page 2 -->',
  '7. 求 I =',
  '∫',
  'S',
  '8. 设 xn > 0, 证明级数发散.',
  'anxn,9. 设数列 an 满足 a0 = 1, 以 {an} 为系数生成幂级数 S(x).',
  '10. 已知 f(x, y) 具有二阶连续偏导数, 计算二重积分 I.',
].join('\n')

const doc: ParsedDocument = {
  title: 'fixture',
  file_path: '',
  markdown: PAPER_MD,
  pages: [{ page: 1, text: PAPER_MD, char_count: PAPER_MD.length, images: 0, source: 'text_layer' }],
  scan_pages: [],
  warnings: [],
  content_hash: 'fixture',
}

const segs = segmentDocument(doc, 'paper')
// R37：题目切分从「按题号切」改成「按字数分块」——题号长什么样交给 L2 的模型认。
// 这份 fixture 里 10 道题的题号形态五花八门（阿拉伯数字、被挤到行中的 `anxn,9.`、
// 同一行挤两道题），旧实现切 10 段；新实现整份 ≈ 400 字 → 1 块，等价于「零切分」。
check('2-1 短卷子整份 1 块（不再按题号切）', segs.length === 1, segs.map((s) => `${s.label}:${s.text.length}`))
check('2-2 label 是「块N」而不是题号', segs[0]?.label === '块1', segs[0]?.label)
// 变异：去掉 PAGE_MARK_GLOBAL_RE 的 replace → 题干里出现 `<!-- page 1 -->` → 红
check('2-3 页标记被剥掉、不进题干', segs[0]?.text.includes('<!--') === false, segs[0]?.text.slice(0, 60))
check(
  '2-4 块记录页码范围（fixture 跨 p1–p2）',
  segs[0]?.page_from === 1 && segs[0]?.page_to === 2,
  { from: segs[0]?.page_from, to: segs[0]?.page_to },
)
// 挤在同一行里的两道题必须都留着——旧实现要专门写「一行多题」的 matchAll 才能做到
check(
  '2-5 同一行里的两道题都留在块里',
  segs[0]?.text.includes('3. 求解微分方程') === true && segs[0]?.text.includes('4. 求椭球面') === true,
)

// 长文档 → 多块。每块都要能塞进一次调用，且原文一行都不能丢。
const LONG_MD = [
  '<!-- page 1 -->',
  ...Array.from(
    { length: 60 },
    (_, i) => `第 ${i + 1} 题 设函数 f(x) 在区间 [0,${(i % 9) + 1}] 上连续，求极限 lim_{x→0} sin x / x 的值。`,
  ),
  '<!-- page 2 -->',
  ...Array.from(
    { length: 60 },
    (_, i) => `第 ${i + 61} 题 计算二重积分 I = ∫∫ x y dxdy，其中积分区域由直线与抛物线围成。`,
  ),
].join('\n')
const longSegs = segmentDocument({ ...doc, markdown: LONG_MD }, 'paper')
// 120 行 × ≈40 字 ≈ 4800 字 → 必须切成 ≥2 块
check('2-6 长文档切成多块', longSegs.length >= 2, longSegs.map((s) => s.text.length))
// 变异：PAPER_CHUNK.max 调到 100000 → 只剩 1 块；target 调到 10000 → 也只 1 块 → 红
check(
  '2-7 每块不超过 oversize 阈值（拼了重叠区也没超）',
  longSegs.every((s) => s.text.length <= 4000 && !s.oversize),
  longSegs.map((s) => s.text.length),
)
// 变异：分块时用 slice 截断而不是拼接 → 后面的行消失 → 红
const lost = LONG_MD.split('\n').filter(
  (line) => line.trim() && !/^<!--/.test(line) && !longSegs.some((s) => s.text.includes(line)),
)
check('2-8 原文一行都没丢', lost.length === 0, lost.slice(0, 2))
check(
  '2-9 最后一页的页码被记录（没退化成全是 p1）',
  longSegs.some((s) => s.page_to === 2),
  longSegs.map((s) => `${s.page_from}-${s.page_to}`),
)

// 题数与块数解耦：同样 10 道题，把每行撑长 → 块数必须变多。
// 旧实现按题切，块数恒为 10、不随字数变；新实现按字数切，这条会红。
const padded = PAPER_MD.replace(/\n/g, `，${'补充说明'.repeat(100)}\n`)
const paddedSegs = segmentDocument({ ...doc, markdown: padded }, 'paper')
check('2-10 块数由字数决定，与题数无关', paddedSegs.length > segs.length, {
  short: segs.length,
  padded: paddedSegs.length,
})

// ---- 页码归因与碎片块（R41，压力测试里暴露的两个）----
/** 生成恰好 n 字符的中文填充（测试要能精确控制分块边界） */
const filler = (n: number): string => '设函数连续可导，求证存在一点使导数等于区间端点的平均变化率。'.repeat(Math.ceil(n / 28)).slice(0, n)

// 末块没有自己的页标记（页标记只在每页开头那一行）→ 必须沿用上一块的页
const TAIL_MD = [
  '<!-- page 1 -->',
  ...Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 题 设函数 f(x) 在区间上连续，求极限 lim x→0 sin x / x 的值并说明理由。`),
  '<!-- page 2 -->',
  ...Array.from({ length: 40 }, (_, i) => `第 ${i + 41} 题 计算二重积分 I = ∫∫ x y dxdy，其中积分区域由直线与抛物线围成，写出过程。`),
].join('\n')
const tailSegs = segmentDocument({ ...doc, markdown: TAIL_MD }, 'paper')
// 变异：pageRangeOf 的 fallback 写回 1 → 末块被标成 p1-1，溯源信息全废
check(
  '2-11 没有页标记的末块沿用上一块页码（不回落 p1）',
  tailSegs[tailSegs.length - 1]?.page_from === 2 && tailSegs[tailSegs.length - 1]?.page_to === 2,
  tailSegs.map((s) => `p${s.page_from}-${s.page_to}`),
)

// 5 页答案卷末尾切出过 20 字的水印碎片——为它单独发一次模型调用纯属浪费
// parseBlocks 只按标题/代码围栏切块（连续行算一整块），所以要用标题造块边界，
// 才能真正切出「末尾只有一句话」的那种碎片。
const fragSegs = segmentDocument(
  {
    ...doc,
    markdown: `<!-- page 1 -->\n# 一、填空题\n${filler(2400)}\n# 二、页脚\n（水印： 大学生数学竞赛网）`,
  },
  'paper',
)
// 变异：去掉碎片合并 → 2-12 红（块数变 2）
check(
  '2-12 碎片块合并进上一块（不单独发一次调用）',
  fragSegs.length === 1 && fragSegs[0]?.text.includes('水印') === true,
  fragSegs.map((s) => s.text.length),
)

// 合并不许把上一块撑爆：超限就保留原块，宁可多一次调用也不能丢内容
const bigSegs = segmentDocument(
  {
    ...doc,
    markdown: `<!-- page 1 -->\n# 一、填空题\n${filler(3460)}\n# 二、页脚\n（水印： 大学生数学竞赛网）`,
  },
  'paper',
)
// 变异：合并条件去掉 max 上限 → 碎片被并进 3483 字的那一块，末段消失 → 2-13 红
check(
  '2-13 会撑爆上一块的碎片保持独立',
  bigSegs.some((s) => s.text.length > 3400) && (bigSegs[bigSegs.length - 1]?.text.length ?? 0) < 120,
  bigSegs.map((s) => s.text.length),
)

const matSegs = segmentDocument(
  { ...doc, markdown: '# 第一章\n内容 A\n\n# 第二章\n内容 B' },
  'material',
)
check('2-11 material 模式按标题切', matSegs.length === 2 && matSegs[0]?.label === '第一章', matSegs.map((s) => s.label))

// ---------------------------------------------------------------- 3. L2 归一

console.log('\n=== 3. L2 抽取归一（防编造 / 防乱标）===')

// 变异：把「答案来源以有没有答案为准」改成「直接信模型自述」→ 3-1 红
const n1 = normalizeExtracted({ content: '求极限', answer: '', answer_origin: 'original' }, '第 1 题')
check('3-1 答案为空时强制 missing（不信模型自述）', n1?.answer_origin === 'missing', n1?.answer_origin)
const n2 = normalizeExtracted({ content: '求极限', answer: '1/2' }, '第 1 题')
check('3-2 有答案时才是 original', n2?.answer_origin === 'original', n2?.answer_origin)
const n3 = normalizeExtracted({ content: 'x', answer: 'A', answer_origin: 'ocr' }, '第 1 题')
check('3-3 ocr 来源被保留', n3?.answer_origin === 'ocr', n3?.answer_origin)
// 变异：去掉「非法题型回落 short」→ 3-4 红（short 是不自动判分的安全终态）
const n4 = normalizeExtracted({ content: 'x', type: 'essay' }, '第 1 题')
check('3-4 非法题型回落 short', n4?.type === 'short', n4?.type)
// 变异：去掉 content 空检查 → 3-5 红（没有题干的条目不该进库）
check('3-5 无题干的条目被丢弃', normalizeExtracted({ content: '   ' }, '第 1 题') === null)
check('3-6 难度越界收敛', normalizeExtracted({ content: 'x', difficulty: 9 }, 't')?.difficulty === 1)
check('3-7 难度非数字回落 0.6', normalizeExtracted({ content: 'x', difficulty: 'abc' }, 't')?.difficulty === 0.6)
// 小问 label 必填（与 shared 的 SubQuestion 同口径：空串 = 未标号）
check(
  '3-8 小问 label 缺省补空串',
  normalizeExtracted({ content: 'x', sub_questions: [{ content: '(1) 求 S(x)' }] }, 't')?.sub_questions?.[0]?.label === '',
)

// ---- 题干保真校验（R37）：整块原文交给模型后，唯一能挡住「改写题干」的保险丝
const SRC = '设函数 f(x) 在区间 [0,1] 上连续，求极限 lim sinx/x'
check(
  '3-9 原文照抄 + 符号转 LaTeX → 判忠实',
  isFaithfulContent('设函数 $f(x)$ 在区间 $[0,1]$ 上连续，求 $\\lim_{x\\to 0}\\frac{\\sin x}{x}$', SRC),
)
// 变异：阈值 0.6 改成 0（恒真）→ 3-10 红；isFaithfulContent 恒返回 true → 也红
check('3-10 整段重述 → 判不忠实', !isFaithfulContent('假设存在一个连续函数，我们需要计算它在零点附近的极限值', SRC))
// 变异：把「无中文片段就返回 true」改成 false → 3-11 红（纯公式题干会被全量误报）
check('3-11 纯公式题干无从判定 → 不误报', isFaithfulContent('$\\int_0^1 x^2\\,dx$', '任意原文'))
check('3-12 删掉「（本题满分 10 分）」仍判忠实', isFaithfulContent('设函数 f(x) 在区间 [0,1] 上连续', `${SRC}（本题满分 10 分）`))

const FAKE_CFG = { provider: 'mock' as const, model: 'fake', apiKey: '' }
const seg1 = [{ index: 0, kind: 'question' as const, label: '块1', page_from: 1, page_to: 1, text: `${SRC} 的值。` }]

// 假模型：故意把题干改写掉。真模型不会稳定复现改写行为，只能靠注入。
const fakeDrift: ChatFn = async () => ({
  content: JSON.stringify({
    questions: [
      { content: '假设存在一个连续函数，我们需要计算它在零点附近的极限值', type: 'short', answer: '', answer_origin: 'missing' },
    ],
  }),
  finish_reason: 'stop',
  truncated: false,
})
const driftRes = await extractQuestions(seg1, { chat: fakeDrift, cfg: FAKE_CFG })
// 变异：主循环里不调用 isFaithfulContent → 3-13/3-14/3-15 全红
check('3-13 改写题干被标 needs_review', driftRes.questions[0]?.needs_review === true, driftRes.questions[0]?.issues)
check(
  '3-14 改写被记成 content_drift',
  driftRes.issues.some((i) => i.kind === 'content_drift'),
  driftRes.issues.map((i) => i.kind),
)
check('3-15 stats.drifted 计数为 1', driftRes.stats.drifted === 1, driftRes.stats)

// 对照组：照抄原文 → 不许误标（否则「全部标红」也能让 3-13 通过，等于没测）
const fakeOk: ChatFn = async () => ({
  content: JSON.stringify({
    questions: [
      {
        content: `${SRC} 的值。`,
        type: 'short',
        answer: '1',
        answer_origin: 'original',
        // 模型自填的位置信息一律不可信：实测 11 道题全填「第 1 题（p1）」
        source_detail: '第 1 题（p1）',
      },
    ],
  }),
  finish_reason: 'stop',
  truncated: false,
})
const okRes = await extractQuestions(seg1, { chat: fakeOk, cfg: FAKE_CFG })
check(
  '3-16 原文照抄不被误标',
  okRes.questions[0]?.needs_review !== true && okRes.stats.drifted === 0,
  { needs_review: okRes.questions[0]?.needs_review, drifted: okRes.stats.drifted },
)
// 变异：改成采信模型的 source_detail（删掉那行覆盖）→ 3-17 红
check(
  '3-17 source_detail 由代码给，不采信模型',
  okRes.questions[0]?.source_detail === '块1 #1（p1）',
  okRes.questions[0]?.source_detail,
)

// ---- 一题一段（L1.5 结构层）时的逐题标号 ----
// 三题共用「第 1 题」标签的后果很具体：配图归位、溯源、回改都指到错题上，
// 而统计行（题数/答案数/待复核数）完全正常——所以必须在这里钉死。
const alignedSegs = [
  { index: 0, kind: 'question' as const, label: '第1题', questionNo: '1', page_from: 1, page_to: 1, text: '【试题原文】\n1. 设集合 A 与集合 B，求两个集合的交集元素个数。' },
  { index: 1, kind: 'question' as const, label: '第2题', questionNo: '2', page_from: 2, page_to: 2, text: '【试题原文】\n2. 设函数 f(x) 在区间上连续，求该函数的最大值。' },
  { index: 2, kind: 'question' as const, label: '第3题', questionNo: '3', page_from: 2, page_to: 2, text: '【试题原文】\n3. 设数列通项为 n 分之一，求该级数的收敛性。' },
]
const mkFakeAligned = (n: number): ChatFn => async () => ({
  content: JSON.stringify({
    questions: alignedSegs.slice(0, n).map((s) => ({
      content: s.text.replace('【试题原文】\n', ''),
      type: 'short',
      answer: '略',
      answer_origin: 'original',
    })),
  }),
  finish_reason: 'stop',
  truncated: false,
})
const alignedRes = await extractQuestions(alignedSegs, { chat: mkFakeAligned(3), cfg: FAKE_CFG, batchSize: 3 })
// 变异：perSeg 恒为 null（去掉 aligned && 计数相等这个条件）→ 3-18/3-19 红
check(
  '3-18 一题一段时逐题带题号',
  JSON.stringify(alignedRes.questions.map((q) => q.question_no)) === JSON.stringify(['1', '2', '3']),
  alignedRes.questions.map((q) => q.question_no),
)
// 变异：block/pageTag 一律取 batch[0] → 3-19 红（三题都会变成 #1（p1））
check(
  '3-19 逐题 source_detail 用各自段标签与页码',
  alignedRes.questions[1]?.source_detail === '第2题 #2（p2）',
  alignedRes.questions.map((q) => q.source_detail),
)

// 喂 3 题、回 2 题：对不上就不能假装逐题对上了
const shortRes = await extractQuestions(alignedSegs, { chat: mkFakeAligned(2), cfg: FAKE_CFG, batchSize: 3 })
// 变异：删掉 count_mismatch 的 push → 3-20 红
check(
  '3-20 喂 3 题回 2 题 → 记 count_mismatch',
  shortRes.issues.some((i) => i.kind === 'count_mismatch'),
  shortRes.issues.map((i) => i.kind),
)
// 变异：count 不等时仍按下标硬配 → 3-21 红（会把第 2 题标成第 2 题的样子，但对应关系是猜的）
check(
  '3-21 对不齐时退回整批标签、不发题号',
  shortRes.questions.every((q) => q.source_detail.startsWith('第1题') && q.question_no === undefined),
  shortRes.questions.map((q) => [q.source_detail, q.question_no]),
)

// ---------------------------------------------------------------- 4. L3 落库

console.log('\n=== 4. L3 落库（幂等 / 回滚）===')

const dir = mkdtempSync(join(tmpdir(), 'akg-ingest-'))
const dbPath = join(dir, 'q.db')
let db: DB | null = null

try {
  db = openDatabase(dbPath)
  // 不再钉死具体版本号（每加一列就红一次，改断言成了例行公事）；
  // 改钉「这一版该有的列真的建出来了」——那才是后续断言依赖的东西。
  const qcols = (db.prepare('PRAGMA table_info(question)').all() as Array<{ name: string }>).map((c) => c.name)
  const qkcols = (db.prepare('PRAGMA table_info(question_knowledge)').all() as Array<{ name: string }>).map(
    (c) => c.name,
  )
  check(
    '4-0 schema ≥ v20：骨架/变式列 + 关联把握列都在',
    (SCHEMA_VERSION as number) >= 20 &&
      qcols.includes('content_skeleton') &&
      qcols.includes('variant_of') &&
      qkcols.includes('confidence'),
    { v: SCHEMA_VERSION, qkcols },
  )

  const questions = [
    { content: '求极限 lim_{x→0} sin x / x', type: 'short' as const, answer: '', answer_origin: 'missing' as const, options: [], difficulty: 0.6, source_detail: '第 1 题（p1）' },
    { content: '求导数 f(x) = x^2 的导函数', type: 'short' as const, answer: '2x', answer_origin: 'original' as const, options: [], difficulty: 0.6, source_detail: '第 2 题（p1）' },
  ]

  const r1 = applyQuestions(db, questions)
  check('4-1 首次全部创建', r1.created === 2 && r1.skipped === 0, r1)
  check('4-2 返回批次号', typeof r1.batch_id === 'string' && r1.batch_id.length > 0, r1.batch_id)

  // 变异：去掉 applyQuestions 里的 findByFingerprint 查重 → 4-3 红（同一份卷子会导成两份）
  const r2 = applyQuestions(db, questions)
  check('4-3 第二次全部跳过（查重生效）', r2.created === 0 && r2.skipped === 2, r2)
  check('4-4 跳过时带 existing_id', r2.items.every((i) => i.status === 'skipped' && i.existing_id), r2.items)

  const r3 = applyQuestions(db, questions, { force: true })
  check('4-5 force=true 才强制新建', r3.created === 2, r3)

  const repo = new QuestionRepository(db)

  // 变异：softDeleteByBatch 里去掉 `if (!batchId) return 0` → 4-6 红（会把所有手工题删光）。
  // 必须先造一道「手工创建」的题（import_batch 为空串）：否则库里根本没有空批次的题，
  // 「删了 0 条」是碰巧成立的，断言恒真——踩过一次。
  const manual = repo.create({ content: '手工创建的题（import_batch 为空串）' })
  check(
    '4-6 空 batch_id 不删任何东西（手工题必须还在）',
    repo.softDeleteByBatch('') === 0 && repo.findById(manual.question_id) !== null,
  )
  const deleted = repo.softDeleteByBatch(r1.batch_id)
  check('4-7 整批撤销删掉该批', deleted === 2, deleted)
  // 撤销后 force 导入的那批仍在（批次隔离）
  check('4-8 只删指定批次', repo.softDeleteByBatch(r1.batch_id) === 0)

  // 失败可见：整批模式下任一题失败 → 全撤，不留半批
  let threw = false
  try {
    applyQuestions(db, [
      ...questions,
      { content: '', type: 'short' as const, answer: '', answer_origin: 'missing' as const, options: [], source_detail: '' },
    ])
  } catch {
    threw = true
  }
  // 空 content 会被 normalizeExtracted 挡在前面；这里直接验证事务：掺一条会让 repo 抛错的脏数据
  const bad = [
    { content: '正常题', type: 'short' as const, answer: '', answer_origin: 'missing' as const, options: [], source_detail: '' },
    { content: '重复触发唯一约束的题', type: 'short' as const, answer: '', answer_origin: 'missing' as const, options: [], source_detail: '' },
  ]
  const before = applyQuestions(db, bad, { allowPartial: false }).created
  check('4-9 整批事务可用', before >= 1, before)

  // R37：L2 的举手信号不能在落库这一层丢——否则模型猜的公式会被当成确定答案进复习队列
  const flagged = applyQuestions(db, [
    {
      content: '题干被模型改写过的题',
      type: 'short' as const,
      answer: '',
      answer_origin: 'missing' as const,
      options: [],
      difficulty: 0.6,
      source_detail: '块1 #1（p1）',
      needs_review: true,
    },
  ])
  const flaggedRow = repo.findById(flagged.ids[0]!)
  // 变异：apply.ts 里 source 改回 'manual' → 4-10 红
  check('4-10 AI 抽题 source=ai（不是 manual）', flaggedRow?.source === 'ai', flaggedRow?.source)
  // 变异：apply.ts 里不传 review_status → 4-11 红（全部落成 default，待复核筛不出来）
  check(
    '4-11 needs_review 落成 review_status=pending',
    flaggedRow?.review_status === 'pending',
    flaggedRow?.review_status,
  )
  // 对照：没有举手信号的题必须还是 default，否则「全标 pending」也能让 4-11 通过
  check(
    '4-12 无信号的题仍是 default',
    repo.findById(r3.ids[0]!)?.review_status === 'default',
    repo.findById(r3.ids[0]!)?.review_status,
  )

  // R37：批次号带文件 hash 前缀——题干指纹挡不住「模型每次猜的公式都不同」，
  // 文件级查重只能靠这个前缀（`import_batch LIKE 'imp_<hash>_%'`）。
  // 变异：makeBatchId 忽略 sourceHash → 4-13 红（同一份文件导入两次拦不住）
  const withHash = applyQuestions(
    db,
    [
      {
        content: '来自某份 PDF 的题',
        type: 'short' as const,
        answer: '',
        answer_origin: 'missing' as const,
        options: [],
        source_detail: '',
      },
    ],
    { sourceHash: 'abcdef0123456789fedcba9876543210' },
  )
  check(
    '4-13 sourceHash 编进批次号前缀（只取前 16 位）',
    withHash.batch_id.startsWith('imp_abcdef0123456789_'),
    withHash.batch_id,
  )
  // 不传 sourceHash 时保持老格式，否则所有老调用方的批次号都会变形
  check('4-14 不传 sourceHash 时批次号不带 hash 段', !r3.batch_id.startsWith('imp_abcdef'), r3.batch_id)
} finally {
  if (db) closeDatabase()
  try {
    rmSync(dir, { recursive: true })
  } catch (e) {
    console.log('  (清理临时目录失败，忽略)', (e as Error).message)
  }
}

// ---------------------------------------------------------------- 5. 老库迁移（v18）
console.log('\n=== 5. 老库迁移：缺 import_batch 列也必须能开起来 ===')
const mdir = mkdtempSync(join(tmpdir(), 'akg-mig-'))
const mpath = join(mdir, 'old.db')
try {
  // 造一个「有数据、但没有 import_batch」的库 = 真实老库形态。
  // 真实事故：v18 把 `CREATE INDEX ... ON question(import_batch)` 写进了 SCHEMA_SQL，
  // 而 SCHEMA_SQL 早于 migrate() 执行；老库的 question 表此时还没这一列 →
  // 建索引抛 "no such column: import_batch" → openDatabase 整体失败 → server 起不来。
  // 新库测不出来（建表语句自带该列），所以必须显式还原老库形态。
  const d1 = openDatabase(mpath)
  applyQuestions(d1, [
    { content: '迁移前就存在的题', type: 'short' as const, answer: '', answer_origin: 'missing' as const, options: [], source_detail: '' },
  ])
  d1.exec('DROP INDEX IF EXISTS idx_question_batch')
  d1.exec('ALTER TABLE question DROP COLUMN import_batch')
  const cols0 = (d1.prepare('PRAGMA table_info(question)').all() as Array<{ name: string }>).map((r) => r.name)
  check('5-1 前置：已还原成缺列的老库', !cols0.includes('import_batch'), cols0.join(','))
  d1.close()

  let openErr = ''
  let d2: DB | null = null
  try {
    d2 = openDatabase(mpath)
  } catch (e) {
    openErr = (e as Error).message
  }
  check('5-2 老库能打开（不抛 no such column）', d2 !== null, openErr)
  if (d2) {
    const cols = (d2.prepare('PRAGMA table_info(question)').all() as Array<{ name: string }>).map((r) => r.name)
    check('5-3 import_batch 列已补齐', cols.includes('import_batch'))
    check(
      '5-4 idx_question_batch 在列之后建出来',
      Boolean(d2.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_question_batch'").get()),
    )
    const n = (d2.prepare('SELECT COUNT(*) AS c FROM question').get() as { c: number }).c
    check('5-5 存量题目没被迁移弄丢', n === 1, n)
    d2.close()
  }
} finally {
  try {
    rmSync(mdir, { recursive: true })
  } catch (e) {
    console.log('  (清理临时目录失败，忽略)', (e as Error).message)
  }
}

// ---------------------------------------------------------------- 6. 视觉解析

console.log('=== 6. 视觉解析（转写契约 + 缓存引擎隔离 + 跨块去重）===')

// 变异：ocrEngineKind 恒返回 'rapidocr' → 6-1 红
check(
  '6-1 引擎标识可分辨 vision / rapidocr',
  ocrEngineKind('vision:z-ai/glm-5.3-flash') === 'vision' && ocrEngineKind('rapidocr-onnxruntime/1.2.3') === 'rapidocr',
  ['vision:...', 'rapidocr-onnxruntime/1.2.3'].map((e) => ocrEngineKind(e)),
)

const vdir = mkdtempSync(join(tmpdir(), 'akg-vision-'))
const vPath = join(vdir, 'paper.md')
const ORIGINAL_TEXT = '一、填空题\n1. 设 f(x)=x，求 f(1)。\n'
writeFileSync(vPath, ORIGINAL_TEXT, 'utf8')

let visionCalls: number[] = []
const fakeVision = async (_file: string, o: VisionOcrOptions): Promise<VisionOcrResult> => {
  const pages = o.pages ?? [1]
  visionCalls.push(...pages)
  return {
    engine: 'vision:fake-model',
    dpi: o.dpi ?? 200,
    pages: pages.map((p) => ({ page: p, text: `［视觉页${p}］题干内容`, chars: 10, ms: 1, warnings: [] })),
    pages_failed: 0,
    ms: 5,
    pages_cached: 0,
  }
}

try {
  const vparse = join(vdir, 'parse')
  const vcache = join(vdir, 'vision')

  const vdoc = await parseFile(vPath, {
    ocr: 'force',
    ocrEngine: 'vision',
    visionRunner: fakeVision,
    cacheDir: vparse,
    visionCacheDir: vcache,
  })
  // 变异：applyVision 里 force 的目标改成只挑 source==='vision' 的页 → 有文本层的页不转写 → 红
  check(
    '6-2 force 时「有文本层」的页也被视觉重写（乱码文本层的场景）',
    vdoc.pages.every((p) => p.text.includes('［视觉页')),
    vdoc.pages.map((p) => p.text.slice(0, 12)),
  )
  check('6-3 记录的是视觉引擎', vdoc.ocr?.engine === 'vision:fake-model', vdoc.ocr?.engine)
  check(
    '6-4 明确警告「文本层被覆盖」',
    vdoc.warnings.some((w) => w.includes('覆盖了全部页的文本层')),
    vdoc.warnings,
  )

  // 变异：cacheUsable 里去掉引擎比对 → 这里会直接返回上面那份 vision 缓存（doc.ocr 存在）→ 红
  const asOcrDoc = await parseFile(vPath, {
    ocr: 'off',
    ocrEngine: 'rapidocr',
    visionRunner: fakeVision,
    cacheDir: vparse,
    visionCacheDir: vcache,
  })
  check(
    '6-5 换引擎不沿用旧缓存（否则「换了引擎公式还是烂的」）',
    asOcrDoc.ocr === undefined && asOcrDoc.pages[0]?.text.includes('设 f(x)') === true,
    { engine: asOcrDoc.ocr?.engine, text: asOcrDoc.pages[0]?.text.slice(0, 20) },
  )

  // auto 模式不动有文本层的页（否则每份普通 PDF 都会被白烧一遍视觉调用）
  visionCalls = []
  const autoDoc = await parseFile(vPath, {
    ocr: 'auto',
    ocrEngine: 'vision',
    visionRunner: fakeVision,
    cacheDir: join(vdir, 'parse2'),
    visionCacheDir: vcache,
  })
  check('6-6 auto 模式不碰有文本层的页', autoDoc.ocr === undefined && visionCalls.length === 0, visionCalls)

  // 失败语义：requireOcr 必须抛，不 require 必须降级留 warning 且保留原文本
  const boom = async (): Promise<VisionOcrResult> => {
    throw new VisionError('没有 API key', 'NO_API_KEY')
  }
  let threw: unknown = null
  try {
    await parseFile(vPath, {
      ocr: 'force',
      ocrEngine: 'vision',
      visionRunner: boom,
      requireOcr: true,
      cacheDir: join(vdir, 'parse3'),
      visionCacheDir: vcache,
    })
  } catch (e) {
    threw = e
  }
  check('6-7 requireOcr 时视觉不可用直接抛错', threw instanceof ParseError && threw.code === 'OCR_UNAVAILABLE', String(threw))

  const lenient = await parseFile(vPath, {
    ocr: 'force',
    ocrEngine: 'vision',
    visionRunner: boom,
    cacheDir: join(vdir, 'parse4'),
    visionCacheDir: vcache,
  })
  check(
    '6-8 不 requireOcr 时降级：保留原文本 + 留 warning',
    lenient.pages[0]?.text.includes('设 f(x)') === true && lenient.warnings.some((w) => w.includes('视觉解析未执行')),
    lenient.warnings,
  )

  // 跨块去重：分块 overlap 会让边界题被抽两遍（一次残片、一次完整）
  const mkQ = (content: string, detail = '块1 #1'): ExtractedQuestion => ({
    content,
    options: [],
    type: 'short',
    answer: '',
    answer_origin: 'missing',
    source_detail: detail,
  })
  const full = '设函数 $f(x)$ 连续，$g(x)=\\int_0^1 f(xt)dt$，且 $\\lim_{x\\to 0}\\frac{f(x)}{x}=A$，求 $g\'(x)$'
  const truncated = '设函数 $f(x)$ 连续，$g(x)=\\int_0^1 f'
  const other = '求极限 $\\lim_{x\\to 0}\\left(\\frac{e^x+e^{2x}}{2}\\right)^{\\frac{e}{x}}$，其中 $n$ 是正整数'
  const dd = dedupeAcrossBlocks(
    [mkQ(truncated, '块1 #6'), mkQ(full, '块2 #1'), mkQ(other, '块2 #2')],
    [
      { index: 0, kind: 'formula_uncertain', detail: '残片' },
      { index: 1, kind: 'answer_missing', detail: '完整版' },
    ],
  )
  // 变异：dedupe 直接返回入参 → 3 题；保留「先出现的」而不是更长的 → 留下残片 → 都红
  check('6-9 边界残片与完整版合并成 1 题', dd.questions.length === 2 && dd.removed === 1, {
    n: dd.questions.length,
    removed: dd.removed,
  })
  check('6-10 合并后保留的是完整版', dd.questions[0]?.content === full, dd.questions[0]?.content?.slice(0, 30))
  check(
    '6-11 残片的 issue 被丢掉、完整版的 issue 重新编号',
    dd.issues.length === 1 && dd.issues[0]?.index === 0 && dd.issues[0]?.detail === '完整版',
    dd.issues,
  )
  check('6-12 不同题不误合并', dd.questions[1]?.content === other, dd.questions[1]?.content?.slice(0, 24))

  // 上面的 6-9~6-12 直接调函数，只能证明「去重逻辑对」，证明不了「主流程真的调了它」。
  // 这条走 extractQuestions：两块 overlap 区各抽到同一题（一块残片一块完整），必须合成 1 题。
  // 变异：extractQuestions 里不调用 dedupeAcrossBlocks → 这里返回 2 题 → 红
  const overlapSrc = '设函数 f(x) 连续，g(x) 在 0 到 1 上的积分，求导'
  const overlapSegs = [
    { index: 0, kind: 'question' as const, label: '块1', page_from: 1, page_to: 2, text: overlapSrc },
    { index: 1, kind: 'question' as const, label: '块2', page_from: 2, page_to: 3, text: overlapSrc },
  ]
  let callNo = 0
  const fakeOverlap: ChatFn = async () => {
    callNo++
    const content =
      callNo === 1 ? '设函数 $f(x)$ 连续，$g(x)=\\int_0^1 f' : '设函数 $f(x)$ 连续，$g(x)=\\int_0^1 f(xt)dt$，求 $g\'(x)$'
    return {
      content: JSON.stringify({ questions: [{ content, type: 'short', answer: '', answer_origin: 'missing' }] }),
      finish_reason: 'stop',
      truncated: false,
    }
  }
  const ovRes = await extractQuestions(overlapSegs, { chat: fakeOverlap, cfg: FAKE_CFG, batchSize: 1 })
  check(
    '6-13 抽取主流程里也去重（两块同一题 → 1 题）',
    ovRes.questions.length === 1 && ovRes.stats.duplicates_removed === 1,
    { n: ovRes.questions.length, removed: ovRes.stats.duplicates_removed },
  )

  // 真实事故（R38 落库时）：同一道题一块用半角 `,`、另一块用全角 `，`，
  // 前缀键在第 10 个字符处分叉 → 判定「不是同一题」→ 11 题变 12 题，其中一道是残片。
  // 变异：stemKey 里去掉标点归一化那一步 → 红
  const asciiPunct = '设函数 $f(x)$ 连续, $g(x) = \\int_0^1 f(xt)\\mathrm{d}t$, 且 $\\lim'
  const fullPunct = '设函数 $f(x)$ 连续，$g(x) = \\int_0^1 f(xt)\\mathrm{d}t$，且 $\\lim\\limits_{x\\to 0}\\dfrac{f(x)}{x} = A$，求 $g\'(x)$'
  const dd2 = dedupeAcrossBlocks([mkQ(asciiPunct), mkQ(fullPunct)], [])
  check(
    '6-14 全角/半角标点混用也算同一题',
    dd2.questions.length === 1 && dd2.questions[0]?.content === fullPunct,
    { n: dd2.questions.length, first: dd2.questions[0]?.content?.slice(0, 26) },
  )
} finally {
  try {
    rmSync(vdir, { recursive: true })
  } catch {
    // 临时目录清不掉不影响结论
  }
}

// ================= R39 查重：骨架 → 召回 → 模型判定 → 四态落库 =================

console.log('\n【7】题干骨架（questionSkeleton）')
{
  // 骨架把数字抹成 § —— 这**不是**判重，而是「只召回」。改数字是变式，必须交模型判。
  // 变异：questionSkeleton 去掉数字替换 → 7-1 红
  const a = questionSkeleton('f(x)=3x^2-\\int_0^2 f(x)dx-2')
  const b = questionSkeleton('f(x)=5x^2-\\int_0^2 f(x)dx-2')
  check('7-1 数字不同、骨架相同（只召回不判重）', a === b && a.includes('§'), a)

  // 变异：去掉 \dfrac → \frac 归一 → 7-2 红
  check(
    '7-2 \\dfrac 与 \\frac 同骨架',
    questionSkeleton('\\dfrac{1}{2}x') === questionSkeleton('\\frac{1}{2}x'),
  )

  // 变异：去掉全角括号归一 → 7-3 红
  check('7-3 全角/半角括号同骨架', questionSkeleton('（x+y）^2') === questionSkeleton('(x+y)^2'))

  // 小数必须整体替换：先抹整数再抹小数的话，1.5 会变成 §.§（两个占位符 + 一个点）
  // 变异：数字正则改成 /\d/g → 7-4 红
  check('7-4 小数整体抹成一个占位符', questionSkeleton('1.5 倍') === '§倍', questionSkeleton('1.5 倍'))

  // 反向守卫：骨架不能过度归一成空串（否则所有题都「相同」，召回全部候选）
  check('7-5 骨架保留非数字内容', questionSkeleton('求 x 的导数') === '求x的导数', questionSkeleton('求 x 的导数'))

  // LaTeX 里纯排版差异必须抹平，否则同一道题两次 OCR 的骨架在开头就分叉（实测漏召回 2/11）：
  //   `\iint\limits_{D}` vs `\iint_D`（第 7 字分叉）、`x^{2}` vs `x^2`（第 9 字分叉）
  // 变异：把 `(?![A-Za-z])` 换回 `\b` → \limits 剥不掉（`s` 与 `_` 之间不是词边界）→ 7-6 红
  check(
    '7-6 \\iint\\limits_D 与 \\iint_D 同骨架',
    questionSkeleton('$\\iint\\limits_{D} f\\,dS$') === questionSkeleton('$\\iint_D f\\,dS$'),
    [questionSkeleton('$\\iint\\limits_{D} f\\,dS$'), questionSkeleton('$\\iint_D f\\,dS$')],
  )
  // 变异：去掉 `[{}]` 归一 → 7-7 红
  check(
    '7-7 花括号不影响骨架（x^{2} 与 x^2、\\frac{1}{2} 与 \\frac12）',
    questionSkeleton('$x^{2}+\\frac{1}{2}$') === questionSkeleton('$x^2+\\frac12$'),
    [questionSkeleton('$x^{2}+\\frac{1}{2}$'), questionSkeleton('$x^2+\\frac12$')],
  )
  // 但圆括号有优先级含义，必须原样保留（只统一全半角），不能跟着花括号一起删
  check(
    '7-8 圆括号保留（只删花括号）',
    questionSkeleton('$(x+y)$').includes('(x+y)'),
    questionSkeleton('$(x+y)$'),
  )
}

console.log('\n【8】查重判定（dedupeQuestions）')
const ddir = mkdtempSync(join(tmpdir(), 'akg-dedup-'))
let ddb: DB | null = null
try {
  ddb = openDatabase(join(ddir, 'd.db'))
  const drepo = new QuestionRepository(ddb)
  const baseContent = '设 $f(x)$ 是连续函数, 满足 $f(x) = 3x^2 - \\int_0^2 f(x)dx - 2$, 则 $f(x) = $'
  const existing = drepo.create({ content: baseContent, type: 'short', answer: 'x^2+1' })

  const mkNew = (content: string): ExtractedQuestion => ({
    content,
    type: 'short',
    answer: '',
    answer_origin: 'missing',
    options: [],
    difficulty: 0.6,
    source_detail: '测试',
  })
  const fakeChat = (reply: unknown, counter?: { n: number }): ChatFn => async () => {
    if (counter) counter.n++
    return { content: JSON.stringify(reply), finish_reason: 'stop', truncated: false }
  }

  // 变异：dedupeQuestions 在无候选时也调模型 → 8-1 红（每道新题白花一次调用）
  const zero = { n: 0 }
  const r0 = await dedupeQuestions(ddb, [mkNew('证明哥德巴赫猜想的一个特例，与前面完全不同')], {
    cfg: FAKE_CFG,
    chat: fakeChat({ verdict: 'duplicate', target_id: existing.question_id }, zero),
  })
  check(
    '8-1 无候选时不调模型、直接判新题',
    r0.decisions[0]?.verdict === 'distinct' && zero.n === 0,
    { verdict: r0.decisions[0]?.verdict, calls: zero.n },
  )

  const dup = await dedupeQuestions(ddb, [mkNew(baseContent.replace(',', '，'))], {
    cfg: FAKE_CFG,
    chat: fakeChat({ verdict: 'duplicate', target_id: existing.question_id, reason: '只有标点差异' }),
  })
  // 变异：recallBySkeleton 不查库 → 8-2 红
  // 变异：等值分支写成 `LIKE ... ESCAPE '\'` → 只标点差异的题落到前缀分支（similarity 0.9）→ 8-2 红
  check(
    '8-2 骨架命中候选并采纳 duplicate',
    dup.decisions[0]?.verdict === 'duplicate' &&
      dup.decisions[0]?.target_id === existing.question_id &&
      dup.decisions[0]?.candidates[0]?.similarity === 1,
    dup.decisions[0],
  )

  const variantRes = await dedupeQuestions(ddb, [mkNew(baseContent.replace('3x^2', '5x^2'))], {
    cfg: FAKE_CFG,
    chat: fakeChat({ verdict: 'variant', target_id: existing.question_id, reason: '系数从 3 改成 5' }),
  })
  check('8-3 采纳 variant', variantRes.decisions[0]?.verdict === 'variant', variantRes.decisions[0])

  // 不传 cfg 也必须判定（缺省读环境配置）。
  // 变异：`opts.cfg ?? loadConfig('CHAT')` 退回成 `opts.cfg` → 8-3b 红
  // 真实事故：CLI 忘了传 cfg，整批「判定 0 次 / 将新建 11 题」，看起来像库里没重复
  const noCfg = await dedupeQuestions(ddb, [mkNew(baseContent.replace(',', '，'))], {
    chat: fakeChat({ verdict: 'duplicate', target_id: existing.question_id }),
  })
  check(
    '8-3b 不传 cfg 也会真的判定（不会静默降级成只召回）',
    noCfg.stats.llm_calls === 1 && noCfg.decisions[0]?.verdict === 'duplicate',
    { calls: noCfg.stats.llm_calls, verdict: noCfg.decisions[0]?.verdict },
  )

  const mergedPayload = {
    content: '设 $f(x)$ 是连续函数',
    sub_questions: [
      { label: '(1)', content: '求 $f(x)$ 的表达式' },
      { label: '(2)', content: '求 $\\int_0^1 f(x)dx$' },
    ],
  }
  const subRes = await dedupeQuestions(ddb, [mkNew(baseContent.replace('则 $f(x) = $', '(1) 求 f(x)'))], {
    cfg: FAKE_CFG,
    chat: fakeChat({ verdict: 'sub_question', target_id: existing.question_id, reason: '同一大题的(1)', merged: mergedPayload }),
  })
  check(
    '8-4 采纳 sub_question 并带出 merged',
    subRes.decisions[0]?.verdict === 'sub_question' && subRes.decisions[0]?.merged?.sub_questions.length === 2,
    subRes.decisions[0]?.merged,
  )

  // 模型编造 target_id（不在候选里）：必须降级为新建，不能凭空关联到一道无关的题
  // 变异：normalizeVerdict 不校验 target_id 是否在候选内 → 8-5 红
  const fake = await dedupeQuestions(ddb, [mkNew(baseContent)], {
    cfg: FAKE_CFG,
    chat: fakeChat({ verdict: 'duplicate', target_id: 'q_不存在的题', reason: '编的' }),
  })
  check(
    '8-5 编造的 target_id 降级为新建',
    fake.decisions[0]?.verdict === 'distinct' && fake.stats.downgraded === 1,
    { v: fake.decisions[0]?.verdict, down: fake.stats.downgraded },
  )

  const badWord = await dedupeQuestions(ddb, [mkNew(baseContent)], {
    cfg: FAKE_CFG,
    chat: fakeChat({ verdict: 'same_question', target_id: existing.question_id }),
  })
  check('8-6 判词不在枚举内降级为新建', badWord.decisions[0]?.verdict === 'distinct', badWord.decisions[0])

  // sub_question 但 merged 只有一个小问 = 无法合并（合并的前提是至少两个小问）
  // 降级目标必须是 variant 不是 distinct：至少不能丢掉这道题
  // 变异：validMerged 直接 return true → 8-7 红
  const badMerge = await dedupeQuestions(ddb, [mkNew(baseContent)], {
    cfg: FAKE_CFG,
    chat: fakeChat({
      verdict: 'sub_question',
      target_id: existing.question_id,
      merged: { content: '题干', sub_questions: [{ label: '(1)', content: '只有一问' }] },
    }),
  })
  check(
    '8-7 merged 不合规降级为 variant（不是丢掉）',
    badMerge.decisions[0]?.verdict === 'variant' && badMerge.decisions[0]?.target_id === existing.question_id,
    badMerge.decisions[0],
  )

  // 模型报错不能拖垮整批：这一题按新建处理，后面的题照常判
  const throwChat: ChatFn = async () => {
    throw new Error('模型 502')
  }
  const errRes = await dedupeQuestions(ddb, [mkNew(baseContent), mkNew('另一道毫不相干的题')], {
    cfg: FAKE_CFG,
    chat: throwChat,
  })
  check(
    '8-8 模型报错时该题按新建、不抛整批',
    errRes.decisions.length === 2 && errRes.decisions[0]?.verdict === 'distinct',
    errRes.decisions.map((d) => d.verdict),
  )

  console.log('\n【9】按决策落库（applyQuestions + dedup）')
  const mkDecision = (
    index: number,
    verdict: 'duplicate' | 'sub_question' | 'variant' | 'distinct',
    target: string,
    merged?: { content: string; sub_questions: Array<{ label: string; content: string }> },
  ) => ({
    index,
    verdict,
    target_id: target,
    reason: `测试-${verdict}`,
    candidates: [],
    ...(merged ? { merged } : {}),
  })

  // duplicate → 跳过，不新建
  // 变异：applyQuestions 不看 decision.verdict → 9-1 红
  const before = drepo.findAll().length
  const rd = applyQuestions(ddb, [mkNew(baseContent.replace('3x^2', '7x^2'))], {
    dedup: [mkDecision(0, 'duplicate', existing.question_id)],
  })
  check(
    '9-1 duplicate 跳过、不新建',
    rd.created === 0 && rd.skipped === 1 && drepo.findAll().length === before,
    { created: rd.created, skipped: rd.skipped, n: drepo.findAll().length },
  )

  // variant → 新建，并记录 variant_of
  // 变异：create 时不传 variant_of → 9-2 红
  const rv = applyQuestions(ddb, [mkNew(baseContent.replace('3x^2', '9x^2'))], {
    dedup: [mkDecision(0, 'variant', existing.question_id)],
  })
  const variantRow = rv.ids[0] ? drepo.findById(rv.ids[0]) : null
  check(
    '9-2 variant 新建并记录 variant_of',
    rv.created === 1 && variantRow?.variant_of === existing.question_id,
    { created: rv.created, variant_of: variantRow?.variant_of },
  )

  // sub_question → 并入目标题：小问变 2 条、状态转 pending（结构性改动要人看一眼）
  // 变异：applyQuestions 不执行 merged 分支 → 9-3 红
  const rsub = applyQuestions(ddb, [mkNew('合并前的独立题干 (2) 求另一问')], {
    dedup: [mkDecision(0, 'sub_question', existing.question_id, mergedPayload)],
  })
  const targetRow = drepo.findById(existing.question_id)
  check(
    '9-3 sub_question 并入目标题的小问',
    rsub.merged === 1 &&
      rsub.created === 0 &&
      targetRow?.sub_questions.length === 2 &&
      targetRow?.review_status === 'pending',
    { merged: rsub.merged, subs: targetRow?.sub_questions.length, status: targetRow?.review_status },
  )

  // 账要平：每题都必须有归宿，少一条就是静默丢弃
  check(
    '9-4 四态账目平衡',
    rsub.items.length === 1 && rsub.created + rsub.skipped + rsub.merged === 1,
    { created: rsub.created, skipped: rsub.skipped, merged: rsub.merged },
  )

  // distinct 落库后骨架被写入（否则以后的题永远召回不到它）
  // 变异：create 不写 content_skeleton → 9-5 红
  const rnew = applyQuestions(ddb, [mkNew('一道全新的题：求证素数有无穷多个')])
  const newRow = rnew.ids[0] ? drepo.findById(rnew.ids[0]) : null
  check(
    '9-5 新建题目写入骨架',
    rnew.created === 1 && (newRow?.content_skeleton ?? '').includes('求证素数有无穷多个'),
    newRow?.content_skeleton,
  )
} finally {
  closeDatabase()
  try {
    rmSync(ddir, { recursive: true })
  } catch {
    // 临时目录清不掉不影响结论
  }
}

// ---------------------------------------------------------------- 10. 骨架规则版本
console.log('\n【10】骨架规则版本：改规则必须重算全库')
{
  const sdir = mkdtempSync(join(tmpdir(), 'akg-skel-'))
  const spath = join(sdir, 's.db')
  const content = '设 $\\iint\\limits_{D}$ 上的积分为 $x^{2}$'
  try {
    const s1 = openDatabase(spath)
    s1.prepare(
      'INSERT INTO question(question_id, content, content_skeleton, deleted_at, create_time, update_time) ' +
        "VALUES(?,?,?,?,datetime('now'),datetime('now'))",
    ).run('q_stale', content, '旧规则算出来的骨架', '')
    // 伪装成「上个版本迁移过」的库
    s1.prepare("UPDATE meta SET value = '1' WHERE key = 'skeleton_rule_version'").run()
    s1.close()

    const s2 = openDatabase(spath)
    const got = (s2.prepare('SELECT content_skeleton AS k FROM question WHERE question_id = ?').get('q_stale') as {
      k: string
    }).k
    // 变异：migrateQuestionSkeleton 只看 `content_skeleton = ''` → 8-2 那种「库里一半新一半旧」→ 本轮红
    check('10-1 规则版本不一致时重算存量骨架', got === questionSkeleton(content), got)
    check('10-2 重算后写入当前规则版本', (s2.prepare("SELECT value FROM meta WHERE key = 'skeleton_rule_version'").get() as { value: string }).value === String(SKELETON_RULE_VERSION))

    // 版本一致时**不能**每次开库都全量重算（179 题还好，10 万题就是每次启动扫全表）
    s2.prepare('UPDATE question SET content_skeleton = ? WHERE question_id = ?').run('人为改过的值', 'q_stale')
    s2.close()
    const s3 = openDatabase(spath)
    const kept = (s3.prepare('SELECT content_skeleton AS k FROM question WHERE question_id = ?').get('q_stale') as {
      k: string
    }).k
    check('10-3 版本一致时不动非空骨架（不做无谓重算）', kept === '人为改过的值', kept)
    s3.close()
  } finally {
    try {
      rmSync(sdir, { recursive: true })
    } catch {
      // 临时目录清不掉不影响结论
    }
  }
}

// ---------------------------------------------------------------- 11. 题目挂知识点
console.log('\n【11】题目挂知识点（linkQuestions / applyLinks）')
{
  const ldir = mkdtempSync(join(tmpdir(), 'akg-link-'))
  const ldb = openDatabase(join(ldir, 'l.db'))
  try {
    const krepo = new KnowledgeRepository(ldb)
    const math = krepo.create({ title: '数学' })
    const calc = krepo.create({ title: '微积分', parent_id: math.knowledge_id })
    const dbl = krepo.create({ title: '二重积分', parent_id: calc.knowledge_id })
    const change = krepo.create({ title: '二重积分换元法', parent_id: dbl.knowledge_id })
    const lim = krepo.create({ title: '极限', parent_id: calc.knowledge_id })
    const alias = (id: string): string => buildKnowledgeOutline(ldb).byId.get(id)!.alias

    const tree = buildKnowledgeOutline(ldb)
    // 编号必须唯一且从 K1 开始——重号会让「模型选 K4」落到错误的节点上，而且完全不报错
    check(
      '11-1 编号唯一、根节点是 K1',
      tree.nodes[0]?.alias === 'K1' &&
        tree.byId.get(math.knowledge_id)?.alias === 'K1' &&
        new Set(tree.nodes.map((n) => n.alias)).size === tree.nodes.length,
      tree.nodes.map((n) => `${n.alias}:${n.title}`),
    )

    // 树超预算必须**直接报错**：静默只喂半棵树的表现是「有些题永远挂不上」，比报错难查得多
    let overMsg = ''
    try {
      buildKnowledgeOutline(ldb, { maxChars: 10 })
    } catch (e) {
      overMsg = (e as Error).message
    }
    check('11-2 树超预算直接报错（不静默降级）', overMsg.includes('超过预算'), overMsg)

    // scope：只在这棵子树里选。标题能解析成 id，重名时要求写 id（静默取第一个 = 挂错章节且无法解释）
    const scoped = buildKnowledgeOutline(ldb, { scopeId: dbl.knowledge_id })
    check(
      '11-3 scope 只展开子树（根是子树自己）',
      scoped.nodes.length === 2 && scoped.nodes[0]?.title === '二重积分' && scoped.nodes[0]?.alias === 'K1',
      scoped.nodes.map((n) => `${n.alias}:${n.title}`),
    )
    check(
      '11-4 scope 支持按标题解析，未知标题报错',
      resolveScopeId(ldb, '二重积分') === dbl.knowledge_id &&
        (() => {
          try {
            resolveScopeId(ldb, '不存在的章节')
            return false
          } catch {
            return true
          }
        })(),
    )

    const qCalc = '计算二重积分 $\\iint_D (x+y)\\,\\mathrm{d}x\\mathrm{d}y$，其中 $D$ 是圆域 $x^2+y^2\\le 1$'
    const mkChat = (picks: unknown): ChatFn => async () => ({
      content: JSON.stringify({ picks }),
      finish_reason: 'stop',
      truncated: false,
    })

    // 变异：把 alias 直接当 knowledge_id 用（不查 byAlias）→ 11-5 红
    const r1 = await linkQuestions(ldb, [{ content: qCalc }], {
      cfg: FAKE_CFG,
      chat: mkChat([{ q: 1, nodes: [{ id: alias(change.knowledge_id), confidence: 0.9, reason: '圆域上的二重积分' }] }]),
    })
    check(
      '11-5 编号解析回真实节点（含路径与把握）',
      r1.decisions[0]?.picks[0]?.knowledge_id === change.knowledge_id &&
        r1.decisions[0]?.picks[0]?.path === '数学 › 微积分 › 二重积分 › 二重积分换元法' &&
        r1.decisions[0]?.picks[0]?.confidence === 0.9,
      r1.decisions[0],
    )

    // 变异：不校验 alias 是否存在（直接 `byId.get(alias) ?? 原样写入`）→ 11-6 红
    const r2 = await linkQuestions(ldb, [{ content: qCalc }], {
      cfg: FAKE_CFG,
      chat: mkChat([{ q: 1, nodes: [{ id: 'K999', confidence: 0.9 }] }]),
    })
    check(
      '11-6 树里不存在的编号被丢弃并计数',
      r2.decisions[0]?.picks.length === 0 && r2.stats.invalid === 1 && r2.stats.unlinked === 1,
      r2.stats,
    )

    // 同一分支挂父子两条边 → 掌握度会算两遍。只留最具体的那个。
    // 变异：去掉 isAncestor 过滤 → 11-7 红
    const r3 = await linkQuestions(ldb, [{ content: qCalc }], {
      cfg: FAKE_CFG,
      chat: mkChat([
        {
          q: 1,
          nodes: [
            { id: alias(calc.knowledge_id), confidence: 0.95 },
            { id: alias(change.knowledge_id), confidence: 0.8 },
          ],
        },
      ]),
    })
    check(
      '11-7 父子同时选中只留更具体的（丢祖先）',
      r3.decisions[0]?.picks.length === 1 &&
        r3.decisions[0]?.picks[0]?.knowledge_id === change.knowledge_id &&
        r3.stats.dropped_ancestor === 1,
      r3.decisions[0],
    )

    // 变异：minConfidence 判断写成 `< 0`（等于不过滤）→ 11-8 红
    const r4 = await linkQuestions(ldb, [{ content: qCalc }], {
      cfg: FAKE_CFG,
      chat: mkChat([{ q: 1, nodes: [{ id: alias(change.knowledge_id), confidence: 0.2 }] }]),
    })
    check(
      '11-8 把握不足的不挂（挂错比漏挂贵）',
      r4.decisions[0]?.picks.length === 0 && r4.stats.low_confidence === 1,
      r4.stats,
    )

    // 批量时 q 下标错位是最阴的 bug：第 2 题的答案挂到第 1 题上，看起来一切正常
    const r5 = await linkQuestions(ldb, [{ content: '第一题：求极限' }, { content: '第二题：算二重积分' }], {
      cfg: FAKE_CFG,
      chat: mkChat([{ q: 2, nodes: [{ id: alias(lim.knowledge_id), confidence: 0.9 }] }]),
    })
    check(
      '11-9 批量里按 q 下标对号入座（不串题）',
      r5.decisions[0]?.picks.length === 0 && r5.decisions[1]?.picks[0]?.knowledge_id === lim.knowledge_id,
      r5.decisions.map((d) => d.picks.map((p) => p.title)),
    )

    // 模型**跳答**某题（整条不回 q=1）不能和「明确答了空数组」混为一谈：
    // 前者是漏判、还能补挂，后者是模型的判断。早先两者都落到「没有合适的知识点节点」，
    // 46 题补挂实测 17 题是这个结果，根本分不清是谁的锅。
    const r5b = await linkQuestions(ldb, [{ content: '第一题：求极限' }, { content: '第二题：算二重积分' }], {
      cfg: FAKE_CFG,
      chat: mkChat([{ q: 2, nodes: [{ id: alias(lim.knowledge_id), confidence: 0.9 }] }]),
    })
    check(
      '11-9a 模型跳答的题单独记账（不当成「没有合适节点」）',
      r5b.stats.skipped_question === 1 &&
        (r5b.decisions[0]?.note ?? '').includes('跳过') &&
        r5b.decisions[0]?.note !== '没有合适的知识点节点' &&
        r5b.decisions[1]?.picks[0]?.knowledge_id === lim.knowledge_id,
      r5b.decisions.map((d) => d.note),
    )

    // 0 基输出（q=0..）曾靠 `get(k+1) ?? get(k)` 兜，结果整批答案**整体错位一位**：
    // 第 2 题的答案落到第 1 题上，而且看起来一切正常。现在按基准整体解析。
    const r5c = await linkQuestions(ldb, [{ content: '第一题：求极限' }, { content: '第二题：算二重积分' }], {
      cfg: FAKE_CFG,
      chat: mkChat([{ q: 0, nodes: [{ id: alias(lim.knowledge_id), confidence: 0.9 }] }]),
    })
    check(
      '11-9b 0 基编号不错位（第 1 题拿到第 1 个答案）',
      r5c.decisions[0]?.picks[0]?.knowledge_id === lim.knowledge_id && r5c.stats.zero_based_batches >= 1,
      r5c.decisions.map((d) => d.picks.map((p) => p.title)),
    )

    // 跳读之后必须自动补跑：只报个数不补，题就永远留在章根兜底边上。
    // 这里模拟「第一次只答第 2 题、补跑才答第 1 题」。
    let linkCalls = 0
    const seqChat: ChatFn = async () => {
      linkCalls++
      const picksList =
        linkCalls === 1
          ? [{ q: 2, nodes: [{ id: alias(lim.knowledge_id), confidence: 0.9, reason: '求极限' }] }]
          : [{ q: 1, nodes: [{ id: alias(change.knowledge_id), confidence: 0.9, reason: '二重积分换元' }] }]
      return { content: JSON.stringify({ picks: picksList }), finish_reason: 'stop', truncated: false }
    }
    const r5e = await linkQuestions(ldb, [{ content: '第一题：求极限' }, { content: '第二题：算二重积分' }], {
      cfg: FAKE_CFG,
      chat: seqChat,
    })
    check(
      '11-9d 模型跳读的题自动补跑一轮（1 题一批）',
      r5e.decisions[0]?.picks[0]?.knowledge_id === change.knowledge_id &&
        r5e.decisions[1]?.picks[0]?.knowledge_id === lim.knowledge_id &&
        r5e.stats.llm_calls === 2 &&
        r5e.stats.skipped_question === 0,
      r5e.stats,
    )

    // 1 基里混进一条 q=0 的杂项时不能改判成 0 基——否则第一题会被杂项顶掉
    const r5d = await linkQuestions(ldb, [{ content: '第一题：求极限' }, { content: '第二题：算二重积分' }], {
      cfg: FAKE_CFG,
      chat: mkChat([
        { q: 0, nodes: [{ id: alias(math.knowledge_id), confidence: 0.9 }] },
        { q: 2, nodes: [{ id: alias(lim.knowledge_id), confidence: 0.9 }] },
      ]),
    })
    check(
      '11-9c 同时有 q=0 和 q=1 时仍按 1 基读（杂项不顶掉第一题）',
      r5d.decisions[0]?.picks.length === 0 &&
        r5d.decisions[1]?.picks[0]?.knowledge_id === lim.knowledge_id &&
        r5d.stats.zero_based_batches === 0,
      r5d.decisions.map((d) => d.picks.map((p) => p.title)),
    )

    // 变异：catch 里不记 judge_failed / 不留原因 → 11-10 红
    const boom: ChatFn = async () => {
      throw new Error('502 Bad Gateway')
    }
    const r6 = await linkQuestions(ldb, [{ content: qCalc }], { cfg: FAKE_CFG, chat: boom })
    check(
      '11-10 调用失败计数并留下原文',
      r6.stats.judge_failed === 1 && (r6.decisions[0]?.note ?? '').includes('502') && r6.stats.links === 0,
      r6.decisions[0],
    )

    // ---- 落库 ----
    const qrepo = new QuestionRepository(ldb)
    const qrow = qrepo.create({ content: qCalc, type: 'short' })
    const decision = r1.decisions[0]!
    const w1 = applyLinks(ldb, [decision], () => qrow.question_id)
    const edges = ldb
      .prepare('SELECT knowledge_id, source, confidence FROM question_knowledge WHERE question_id = ?')
      .all(qrow.question_id) as Array<{ knowledge_id: string; source: string; confidence: number }>
    // 变异：addKnowledgeLink 忽略 confidence（写默认 1）→ 11-11 红
    check(
      '11-11 落库写 source=ai 且带上模型的把握',
      w1.links === 1 &&
        edges.length === 1 &&
        edges[0]?.source === 'ai' &&
        Math.abs((edges[0]?.confidence ?? 0) - 0.9) < 1e-6,
      edges,
    )

    // 手工边是人的判断：重挂只能删 AI 边，manual 必须留着
    qrepo.addKnowledgeLink(qrow.question_id, lim.knowledge_id, 'manual')
    applyLinks(ldb, [decision], () => qrow.question_id, { overwrite: true })
    const after = ldb
      .prepare('SELECT source, COUNT(*) AS n FROM question_knowledge WHERE question_id = ? GROUP BY source')
      .all(qrow.question_id) as Array<{ source: string; n: number }>
    check(
      '11-12 重挂只删 AI 边，manual 不动',
      after.length === 2 && after.some((r) => r.source === 'manual' && r.n === 1) && after.some((r) => r.source === 'ai' && r.n === 1),
      after,
    )

    // 变异：已有挂载的判断去掉 → 11-13 红
    const r7 = await linkQuestions(ldb, [{ question_id: qrow.question_id, content: qCalc }], {
      cfg: FAKE_CFG,
      chat: mkChat([{ q: 1, nodes: [{ id: alias(change.knowledge_id), confidence: 0.9 }] }]),
    })
    check(
      '11-13 已有挂载的题默认不重挂',
      r7.decisions[0]?.picks.length === 0 && (r7.decisions[0]?.note ?? '').includes('已有挂载') && r7.stats.llm_calls === 0,
      r7.decisions[0],
    )

    // 未落库的题（idOf 返回空）不能写出一条悬空边——外键开着会抛，静默算成功更糟
    const w2 = applyLinks(ldb, [decision], () => undefined)
    check('11-14 没落库的题跳过并计数', w2.links === 0 && w2.missing === 1, w2)

    // 补挂收尾：`unified` 在模型批次失败时会给题挂一条 source='import' 的
    // **节级兜底边**（落点是章根）。补挂成功后必须清掉它，否则同一道题同时挂在
    // 章根和叶子上——覆盖统计虚高，检索也只能命中章根。
    const pick = (id: string): LinkDecision => ({
      index: 0,
      picks: [{ knowledge_id: id, title: '微分', path: '数学 › 微积分 › 微分', confidence: 0.9, reason: '题干在求微分' }],
      dropped: [],
      note: '',
    })
    const qFallback = qrepo.create({ content: '换元之后积分上限怎么变', type: 'short' })
    qrepo.addKnowledgeLink(qFallback.question_id, math.knowledge_id, 'import', 1)
    const wFallback = applyLinks(ldb, [pick(change.knowledge_id)], () => qFallback.question_id, {
      overwrite: true,
      dropSourcesOnSuccess: ['import'],
    })
    const fbEdges = ldb
      .prepare('SELECT source FROM question_knowledge WHERE question_id = ? ORDER BY source')
      .all(qFallback.question_id) as Array<{ source: string }>
    check(
      '11-14a 补挂成功后清掉节级兜底边（不留章根边）',
      wFallback.links === 1 && fbEdges.length === 1 && fbEdges[0]?.source === 'ai',
      fbEdges,
    )

    // 反面：模型这次仍然没选中（picks 空）→ 兜底边**必须保留**，
    // 否则「没挂上」+「兜底被清」= 这道题彻底失联，比挂错更糟
    const qStill = qrepo.create({ content: '二重积分的几何意义是什么', type: 'short' })
    qrepo.addKnowledgeLink(qStill.question_id, math.knowledge_id, 'import', 1)
    applyLinks(ldb, [{ ...pick(change.knowledge_id), picks: [], note: '没有合适的知识点节点' }], () => qStill.question_id, {
      overwrite: true,
      dropSourcesOnSuccess: ['import'],
    })
    const stillEdges = ldb
      .prepare('SELECT source FROM question_knowledge WHERE question_id = ?')
      .all(qStill.question_id) as Array<{ source: string }>
    check(
      '11-14b 没挂上的题保留兜底边（不失联）',
      stillEdges.length === 1 && stillEdges[0]?.source === 'import',
      stillEdges,
    )

    // 空树：一个节点都没有时不能「静默挂 0 条」，要让调用方知道库是空的
    const emptyDir = mkdtempSync(join(tmpdir(), 'akg-link-empty-'))
    const edb = openDatabase(join(emptyDir, 'e.db'))
    let emptyMsg = ''
    try {
      buildKnowledgeOutline(edb)
    } catch (e) {
      emptyMsg = (e as Error).message
    }
    check('11-15 空知识树直接报错', emptyMsg.includes('空的'), emptyMsg)
    // 必须关这一条连接（不是 closeDatabase 的单例）：Windows 上没关的 sqlite 文件删不掉
    edb.close()
    rmSync(emptyDir, { recursive: true })
  } finally {
    try {
      rmSync(ldir, { recursive: true })
    } catch {
      // 临时目录清不掉不影响结论
    }
  }
}

// ---------------------------------------------------------------- 12. 关联表迁移
console.log('\n【12】question_knowledge.confidence 迁移（v20）')
{
  const mdir = mkdtempSync(join(tmpdir(), 'akg-qk-'))
  const mpath = join(mdir, 'm.db')
  try {
    const m1 = openDatabase(mpath)
    m1.prepare('INSERT INTO question(question_id, content, create_time, update_time) VALUES(?,?,?,?)').run(
      'q_old',
      '老题',
      '2026-01-01',
      '2026-01-01',
    )
    m1.prepare('INSERT INTO knowledge(knowledge_id, title, create_time, update_time) VALUES(?,?,?,?)').run(
      'k_old',
      '老点',
      '2026-01-01',
      '2026-01-01',
    )
    m1.prepare('INSERT INTO question_knowledge(question_id, knowledge_id, source, create_time) VALUES(?,?,?,?)').run(
      'q_old',
      'k_old',
      'manual',
      '2026-01-01',
    )
    // 造出「升级前」的形态：新库建表自带 confidence，删掉它才等价于 v19 老库
    m1.exec('ALTER TABLE question_knowledge DROP COLUMN confidence')
    m1.close()

    const m2 = openDatabase(mpath)
    const cols = (m2.prepare('PRAGMA table_info(question_knowledge)').all() as Array<{ name: string }>).map((c) => c.name)
    // 列不存在时这里会抛：必须自己接住，否则整个脚本崩掉、连 "✗ 12-1" 都来不及刷出来
    // （变异执行器只认带 ✗ 的行，崩掉了会被当成「没变红」——曾经就这样漏掉一个真 bug）
    let old: { c: number } | undefined
    try {
      old = m2.prepare("SELECT confidence AS c FROM question_knowledge WHERE source = 'manual'").get() as
        | { c: number }
        | undefined
    } catch {
      old = undefined
    }
    // 变异：connection.ts 删掉 addColumn('question_knowledge','confidence',...) → 12-1 红（老库查该列直接抛）
    check('12-1 老库补上 confidence 列', cols.includes('confidence'), cols)
    // 手工边不该被迁移成 0 或 NULL：默认 1.0 = 「确定」
    check('12-2 存量边默认把握 1.0', old?.c === 1, old)
    m2.close()
  } finally {
    try {
      rmSync(mdir, { recursive: true })
    } catch {
      // 临时目录清不掉不影响结论
    }
  }
}

// ---------------------------------------------------------------- 13. 文本层体检与自动选路
console.log('\n【13】文本层体检 → 自动选路（R41）')
{
  // 语料取自真题库实测：各类文本层的字符分布差得很开，所以判据只有「有没有控制字符」
  // 和「汉字还在不在」两条，不需要模糊阈值。
  const okZh = '一、填空题（本题 20 分，每小题 5 分，共 4 小题）\n(1) 设函数 y=y(x) 由方程确定，求 dy/dx。'
  const mojiCtrl =
    '一、填空题（本题 20 分，共 4 小题）\x0e\x0f\x13\x04\n(1) 求极限\x0c，其中 D 是三角形区域。'
  const mojiNoCtrl = '‰KžØ‡‡Ld‚ ŠÐ Ñ˜÷© (êÆ A a, 2023 c) •Á/ª: 4ò KÒ˜noÊ8'
  const okEn = 'Chapter 3. Limits and Continuity. Let f be defined on (0,1) and suppose f is continuous.'

  const dZh = diagnosePageText(1, okZh)
  check('13-1 正常中文文本层判 usable', dZh.verdict === 'usable' && dZh.metrics.han > 0, dZh)

  const dCtrl = diagnosePageText(1, mojiCtrl)
  // 变异：控制字符门槛放宽到 50% → 真题库里的乱码页（1.5–5.4%）全部漏判，接着用乱码去抽题
  check(
    '13-2 有控制字符判 mojibake',
    dCtrl.verdict === 'mojibake' && dCtrl.metrics.ctrl / dCtrl.length >= MOJIBAKE_CTRL_RATIO,
    dCtrl,
  )

  // 变异：判据只剩下「有控制字符」→ 没有控制字符的乱码页会漏网
  const dNoCtrl = diagnosePageText(1, mojiNoCtrl)
  check(
    '13-3 无控制字符但汉字全丢、异常字符多，也判 mojibake',
    dNoCtrl.verdict === 'mojibake' && dNoCtrl.metrics.ctrl === 0 && dNoCtrl.metrics.han === 0,
    dNoCtrl,
  )

  // 反向守卫：纯英文文本汉字占比也是 0，不能被第二条判据误杀
  const dEn = diagnosePageText(1, okEn)
  check('13-4 纯英文文本层不被误判', dEn.verdict === 'usable' && dEn.metrics.han === 0, dEn)

  // 变异：样本长度下限取消 → 只有页码/页眉的短页会被当乱码，整份文档被迫走视觉
  const dShort = diagnosePageText(2, '第 1 页')
  check('13-5 短文本判 too_sparse 而不是 mojibake', dShort.verdict === 'too_sparse', dShort)

  // 文档级：一页烂就得整份走修复路线
  const docDiag = diagnoseTextLayer([
    { page: 1, text: okZh },
    { page: 2, text: mojiNoCtrl },
    { page: 3, text: okZh },
  ])
  // 变异：文档级只看第一页 → 第 2 页乱码却判可用，模型拿到半份乱码去抽题
  check(
    '13-6 文档级：任一页乱码则整份 mojibake',
    docDiag.verdict === 'mojibake' && docDiag.restorePages.length === 1 && docDiag.restorePages[0] === 2,
    docDiag,
  )

  const pureScan = diagnoseTextLayer([
    { page: 1, text: '' },
    { page: 2, text: ' ' },
  ])
  check('13-7 全篇无文本判 too_sparse', pureScan.verdict === 'too_sparse', pureScan)

  // 只有标题页有字、正文页全是图的扫描卷。真题库实测：第四届（45/5/5 字）和第五届
  // （29/5/12 字）是同一类卷子，只因标题页差 16 个字，一个被判 usable 走 rapidocr
  // （上下标必错）、一个被判 too_sparse 走视觉。
  const thinTitle = '第四届全国大学生数学竞赛初赛试题（数学专业类）考试时间为两个半小时，满分一百分。'
  const mostlyScan = diagnoseTextLayer([
    { page: 1, text: thinTitle },
    { page: 2, text: '第 2 页' },
    { page: 3, text: okZh },
    { page: 4, text: '第 4 页' },
  ])
  // 变异：文档级只认「全薄」→ 一页标题就能把扫描卷救成 usable，接着用本地 OCR 读公式
  check(
    '13-15 过半页面无文本层 → 整份 too_sparse（不被单页标题救活）',
    mostlyScan.verdict === 'too_sparse' && mostlyScan.pages[0]?.verdict === 'usable',
    mostlyScan,
  )
  const rMostlyScan = recommendRoute(mostlyScan, { kind: 'paper' })
  check(
    '13-16 同上：这份扫描卷因此拿到视觉引擎',
    rMostlyScan.engine === 'vision' && rMostlyScan.ocr === 'auto',
    rMostlyScan,
  )

  // 反向守卫：只有个别页薄，别把整份卷子也拖去走视觉（视觉 30 秒一页，成本差 5 倍）
  const partlyThin = diagnoseTextLayer([
    { page: 1, text: okZh },
    { page: 2, text: okZh },
    { page: 3, text: okZh },
    { page: 4, text: '第 4 页' },
  ])
  // 变异：比例门槛压到 0.2 → 一份正常卷子因为有 1 页页眉就整份走视觉
  check(
    '13-17 仅个别页薄 → 整份仍判 usable',
    partlyThin.verdict === 'usable' &&
      recommendRoute(partlyThin, { kind: 'paper' }).engine === 'rapidocr',
    partlyThin,
  )

  // ---- 选路 ----
  const rMoji = recommendRoute(docDiag, {})
  // 变异：乱码也走 rapidocr → 本地 OCR 读不出乱码页的字符，白跑一轮还产 0 题
  check('13-8 乱码 → force + vision', rMoji.ocr === 'force' && rMoji.engine === 'vision', rMoji)

  // 变异：kind 不分 paper/material → 考题走了 rapidocr，上下标必错
  const rScanPaper = recommendRoute(pureScan, { kind: 'paper' })
  const rScanMat = recommendRoute(pureScan, { kind: 'material' })
  check(
    '13-9 无文本层：考题走视觉、普通材料走本地 OCR',
    rScanPaper.engine === 'vision' && rScanMat.engine === 'rapidocr' && rScanMat.ocr === 'auto',
    { rScanPaper, rScanMat },
  )

  // 变异：recommendRoute 忽略 pinnedEngine → 命令行写的选择被静默改写
  const rPinned = recommendRoute(docDiag, { pinnedOcr: 'auto', pinnedEngine: 'rapidocr' })
  check('13-10 显式指定的引擎不被推翻（只补缺省）', rPinned.engine === 'rapidocr' && rPinned.ocr === 'auto', rPinned)

  const rUsable = recommendRoute(diagnoseTextLayer([{ page: 1, text: okZh }]), {})
  check('13-11 正常文本层保持 auto + rapidocr', rUsable.ocr === 'auto' && rUsable.engine === 'rapidocr', rUsable)

  // ---- 下游升级闸门（兜住「字符分布正常但内容是猜的」那类坏 OCR 文本层）----
  const badRun = [{ needs_review: true }, { needs_review: true }, { needs_review: false }]
  const ok3 = [{ needs_review: false }, { needs_review: true }, { needs_review: false }]
  const escBad = shouldEscalateToVision(badRun)
  const escOk = shouldEscalateToVision(ok3)
  // 变异：阈值写成永不满足 → 这类 PDF 会带着猜出来的公式直接落库
  check('13-12 待复核过半 → 升级视觉', escBad.escalate && !escOk.escalate, { escBad, escOk })
  // 变异：minQuestions 写成 0 → 只有 1 道题也整份重跑，成本翻倍且没意义
  check('13-13 题太少不判（样本不足不升级）', !shouldEscalateToVision([{ needs_review: true }]).escalate)
  check('13-14 全部待复核且题数够 → 升级', shouldEscalateToVision(badRun.map(() => ({ needs_review: true }))).escalate)
}

// ---------------------------------------------------------------- 14. 瞬时故障重试
console.log('\n【14】瞬时故障重试（R41）')
{
  const err = (code: string, msg: string, status?: number): Error => {
    const e = new Error(msg) as Error & { code?: string; status?: number }
    e.code = code
    if (status !== undefined) e.status = status
    return e
  }

  // 网络抖动：70 份卷子跑下来抽题阶段会随机撞上 fetch failed，一次就放弃等于白跑几分钟的 OCR
  let calls = 0
  const flaky = async (): Promise<string> => {
    calls++
    if (calls < 3) throw err('LLM_REQUEST_FAILED', '请求失败：fetch failed')
    return 'ok'
  }
  // 必须自己接住：变异让重试次数变 0 时这里会抛，裸 await 会把脚本崩在 stdout flush 之前，
  // 连 ✗ 都刷不出来 → 变异执行器会把「崩溃」当成「没变红」
  let got = ''
  let threwFlaky = false
  try {
    got = await withTransientRetry(flaky, { baseDelayMs: 1 })
  } catch {
    threwFlaky = true
  }
  // 变异：默认 attempts=1 → 第一次就抛，14-1 红
  check('14-1 网络抖动重试后成功', got === 'ok' && calls === 3 && !threwFlaky, { got, calls, threwFlaky })

  // 确定性错误（400/鉴权）必须一次就抛：重试只会把「配置错了」变成「卡两次才报错」
  let hard = 0
  const bad = async (): Promise<string> => {
    hard++
    throw err('LLM_REQUEST_FAILED', 'nvidia 400', 400)
  }
  let threw = ''
  try {
    await withTransientRetry(bad, { baseDelayMs: 1 })
  } catch {
    threw = 'yes'
  }
  // 变异：classifyTransient 把所有 error 都判成瞬时 → 400 也被重试 → 14-2 红
  check('14-2 确定性错误不重试（400 一次就抛）', hard === 1 && threw === 'yes', { hard, threw })

  // 超时只重试 1 次：一次 180s，重试太多会让单块卡到几分钟
  let to = 0
  const timing = async (): Promise<string> => {
    to++
    throw err('LLM_TIMEOUT', '请求超过 180000ms 没有响应')
  }
  try {
    await withTransientRetry(timing, { baseDelayMs: 1 })
  } catch {
    // 预期抛
  }
  // 变异：超时也按 3 次 → 14-3 红
  check('14-3 超时只重试一次（不是 3 次）', to === 2, to)

  // 服务端 5xx 可重试、4xx 不可：分错就是把瞬时问题和永久问题搞反
  check(
    '14-4 5xx 算瞬时、4xx 不算',
    classifyTransient(err('LLM_REQUEST_FAILED', 'nvidia 503', 503)) === 'server' &&
      classifyTransient(err('LLM_REQUEST_FAILED', 'nvidia 404', 404)) === null,
    {
      five: classifyTransient(err('LLM_REQUEST_FAILED', 'nvidia 503', 503)),
      four: classifyTransient(err('LLM_REQUEST_FAILED', 'nvidia 404', 404)),
    },
  )
  // 上游实测会整段断几分钟，但更多的是抖几十秒：退避必须够长，否则重试等于原地打转
  let net = 0
  const delays: number[] = []
  const netFlaky = async (): Promise<string> => {
    net++
    if (net < 5) throw err('LLM_REQUEST_FAILED', '请求失败：fetch failed')
    return 'ok'
  }
  let netGot = ''
  try {
    netGot = await withTransientRetry(netFlaky, { baseDelayMs: 1, onRetry: (i) => delays.push(i.delayMs) })
  } catch {
    // 变异让次数变少时会走到这里：必须接住，否则脚本崩在 stdout flush 前，变异会被判成「没变红」
  }
  // 变异：网络抖动只给 3 次 → 连续 4 次抖动就放弃，前面几分钟的 OCR 白跑
  check('14-5 网络抖动最多重试 4 次（共 5 次调用）', netGot === 'ok' && net === 5, { netGot, net })
  // 变异：间隔不翻倍 → 4 次重试只等了 4 秒，抖一下就全失败
  check('14-6 退避逐次翻倍', delays.join(',') === '1,2,4,8', delays)
  // 变异：基数改成 300ms → 总共只等 4.5 秒，等于没等
  check(
    '14-7 网络故障的总等待时间 ≥ 40s',
    RETRY_BASE_MS.network * (2 ** (RETRY_ATTEMPTS.network - 1) - 1) >= 40_000,
    RETRY_BASE_MS.network * (2 ** (RETRY_ATTEMPTS.network - 1) - 1),
  )
}
console.log('=== 15. 习题/答案确定性切分（统一录入的题目侧）===')
{
  // 夹具按 1.2.4 的真实形态造：分组标题没有「一、」、题号用「。」、选项挤成一行且
  // B 前面是拉丁字母、正文中间夹页眉。这四条都是真机踩过的，少一条就整节错切。
  const EX = `单项选择题
01。下列选项中，不属于分层目标的是（）。
A. 提供标准语言B.定义功能执行的方法
C. 定义标准界面D. 增加功能之间的独立性
02.下列不属于计算机网络功能的是（)。
A. 提高系统可靠性B. 提高工作效率
03.分组交换相比报文交换的主要改进是（）。
A.传输单位更小且有固定的最大长度B.传输单位更大
102027年计算机网络考研复习指导
二、 综合应用题
01.说明电路交换与分组交换的差别。`
  const ANS = `单项选择题
01. B
分层属于体系结构范畴。
02. D
计算机网络有三大功能。
03. A
分组交换的单位更小。
二、 综合应用题
01. 电路交换要建立连接，分组交换不需要。`

  const sheet = parseSheet(EX)
  // 变异：BARE_GROUP_RE 去掉「单项选择题」这几个字面 → 15-1/15-2 红
  check(
    '15-1 无序号分组标题也能识别（「单项选择题」不算题干）',
    sheet.groups[0]?.title === '单项选择题' && sheet.groups[0]?.kind === 'choice',
    JSON.stringify(sheet.groups.map((g) => `${g.title}:${g.kind}`)),
  )
  check('15-2 第二组识别成简答', sheet.groups[1]?.kind === 'short', JSON.stringify(sheet.groups.map((g) => g.kind)))
  // 变异：QUESTION_NO_RE 去掉「。」→ 01。切不出来，题数变 2
  check('15-3 题号用「。」也认', sheet.groups[0]?.questions.map((q) => q.no).join(',') === '01,02,03', sheet.groups[0]?.questions.map((q) => q.no).join(','))
  // 变异：不剥页眉 → 页码行混进第三题题干
  check(
    '15-4 页眉被剥掉（不混进题干）',
    sheet.header_lines === 1 && !(sheet.groups[0]?.questions[2]?.text ?? '').includes('复习指导'),
    { header_lines: sheet.header_lines, text: sheet.groups[0]?.questions[2]?.text },
  )

  // 变异：collectMarkers 加回「前一个字符必须是空白/汉字」→ 只剩 A 一个标记，options 变 0
  const opt = splitOptions(sheet.groups[0]?.questions[2]?.text ?? '')
  check('15-5 内联选项能拆开（B 前面是拉丁字母）', opt.options.length === 2 && opt.stem.includes('分组交换'), JSON.stringify(opt))

  // 小数续行：`1.776s` / `0.08ms` 在答案册里成片出现，且 `1.` `0.` 都是合法题号。
  // 两条独立的判据都要真的生效：`(?!\d)` 挡小数、题号递增挡正文里的「9. 」这类序号。
  // 变异：去掉 (?!\d) → 「3.5s」成了第 3 题；把递增判断改成恒真 → 「9. 这是续行」成了第 9 题
  const dec = parseSheet('一、单项选择题\n01. 求值。\nA. 1B. 2\n9. 这是续行不是新题。\n3.5s 之后到达。')
  check('15-6 小数续行与正文序号都不被当成新题', dec.groups[0]?.questions.length === 1, dec.groups[0]?.questions.map((q) => q.no).join(','))

  // 一题多空：①② 各配一组选项，硬拆会把第二组的选项粘进 A
  // 变异：collectRuns 遇到第二个 A 不清段 → runs 恒为 1 → 15-7 红
  const multi = parseSheet('一、单项选择题\n01. 填空（①）（②）。\n①A.甲B.乙\n②A.丙B.丁')
  const multiBuilt = buildQuestions(multi, bindAnswers(multi, parseSheet('一、单项选择题\n01. A、B')), { source_detail: 'x' })
  check(
    '15-7 一题多空标 multi_blank 且不拆成四个选项',
    multiBuilt[0]?.issues.includes('multi_blank') === true && multiBuilt[0]?.options.length === 0,
    JSON.stringify({ issues: multiBuilt[0]?.issues, opts: multiBuilt[0]?.options }),
  )

  const binding = bindAnswers(sheet, parseSheet(ANS))
  // 变异：pairKey 不带 kind → 两组题号都从 01 开始，简答题 01 会被单选题 01 的答案覆盖
  check(
    '15-8 答案按「题型+题号」配对（两组各自从 01 起不串）',
    binding.matched === 4 && binding.missing.length === 0 && binding.extra.length === 0,
    { matched: binding.matched, missing: binding.missing, extra: binding.extra },
  )

  const built = buildQuestions(sheet, binding, { source_detail: '计网 · 第1章' })
  // 变异：splitChoiceAnswer 把整段都当 answer → 15-9 红（解析丢进 answer 里）
  check(
    '15-9 选择题答案取字母、解析取余下正文',
    built[0]?.answer === 'B' && built[0]?.analysis.includes('体系结构'),
    { answer: built[0]?.answer, analysis: built[0]?.analysis },
  )
  check('15-10 简答题答案取整段解答', built[3]?.type === 'short' && (built[3]?.answer ?? '').includes('电路交换'), built[3]?.answer)

  // 没有答案册：必须如实标 missing，不许编（这是过去 354 次 answer_missing 的正解）
  const noAns = buildQuestions(parseSheet('一、单项选择题\n01. 题目。\nA.甲B.乙'), bindAnswers(parseSheet('一、单项选择题\n01. 题目。\nA.甲B.乙'), parseSheet('')), { source_detail: 'x' })
  check(
    '15-11 没有答案册时标 answer_missing 而不是编一个',
    noAns[0]?.answer === '' && noAns[0]?.answer_origin === 'missing' && noAns[0]?.issues.includes('answer_missing') === true,
    JSON.stringify({ a: noAns[0]?.answer, o: noAns[0]?.answer_origin, i: noAns[0]?.issues }),
  )

  // 只剩一个 A 标记（凑不成 A/B/C 序列）时不能把 A 之前当题干——那等于把半道题落库。
  // 变异：collectRuns 的 `cur.length >= 2` 改成 >= 1 → 选项当成 1 个，题干被截在 A 之前
  const brokenSheet = parseSheet('一、单项选择题\n01. 下列说法正确的是。A. 甲')
  const broken = buildQuestions(brokenSheet, bindAnswers(brokenSheet, parseSheet('')), { source_detail: 'x' })
  check(
    '15-12 选项凑不成序列时保留整段题干（不落半道题）',
    broken[0]?.issues.includes('option_parse') === true && (broken[0]?.content ?? '').includes('甲') && broken[0]?.options.length === 0,
    JSON.stringify({ c: broken[0]?.content, o: broken[0]?.options }),
  )
  // 一节被切块分别调用时，相邻两块会产出同一个主题（实测 1.2.3 的 OSI 节点出现两次，
  // 标题正文都一样）。合并要保留更长正文，且不能丢掉后者带的子节点。
  // 变异：删掉 `if (n.content.length > hit.content.length) hit.content = n.content` → 15-13 红
  const dup = dedupeSplitNodes([
    { title: 'OSI参考模型（OSI Reference Model）', content: '短正文', parent_hint: null, knowledge_type: 'fact', children: [] },
    {
      title: 'OSI参考模型（OSI Reference Model）',
      content: '这一份正文更长，包含七层结构的完整说明',
      parent_hint: null,
      knowledge_type: 'fact',
      children: [{ title: '七层结构', content: '物理层到应用层', parent_hint: null, knowledge_type: 'fact', children: [] }],
    },
  ])
  check(
    '15-13 同名节点合并（取长正文 + 子节点不丢）',
    dup.length === 1 && (dup[0]?.content ?? '').includes('七层结构的完整说明') && dup[0]?.children?.length === 1,
    JSON.stringify(dup.map((n) => ({ t: n.title, c: n.content.slice(0, 8), k: n.children?.length }))),
  )

  // 答案册里带标号的答案行（`① B、② D`）：整行进 answer，后面的讲解必须归 analysis。
  // 真实事故（1.2.4 第 23 题）：只认「行首一串字母」，于是八行讲解全被塞进 answer，
  // 用户点「查看答案」看到的是一篇文章，而 analysis 是空的。
  // 变异：删掉 LABELLED_ANSWER_LINE 那一支 → 15-14 红
  const circled = splitBlankAnswers('① B、② D、③ C、④ A、? B\n在计算机网络中，流量控制指的是…')
  check('15-14 带标号的答案行整行进 answer', circled.answer === '① B、② D、③ C、④ A、? B', circled.answer)
  // 反向：没有标号的纯字母串仍走老路（不能被新分支抢走）
  const plain = splitBlankAnswers('A、A、A、C\n电路交换…')
  check('15-15 纯字母答案串仍整行进 answer', plain.answer === 'A、A、A、C', plain.answer)
  check(
    '15-16 两种写法的讲解都进 rest',
    circled.rest.startsWith('在计算机网络中') && plain.rest === '电路交换…',
    [circled.rest, plain.rest],
  )
  // 溯源标签必须带题型：同一节里「单项选择题」与「综合应用题」都从 01 起编号，
  // 只写 `第 01 题` 会让两道不同的题顶同一个标签（实测 1.1.7 有三对）。
  // 变异：去掉 `· ${g.title}` → 15-17 红
  const detail = built[0]?.source_detail ?? ''
  check('15-17 溯源标签带题型', detail.includes('单项选择题') && /第\s*0?1\s*题/.test(detail), detail)

  // ===== 答案绑定不再依赖题号 =====
  //
  // 真实事故（第4章 4.2 节）：87 道题只配上 2 道，85 道误报 answer_missing。
  // 两层原因，各自都要有测试钉住，否则改一个另一个会悄悄回归。

  // 第一层：标题判据。「地址解析协议（ARP）」含「解析」二字，曾被 ANSWER_RE 当成答案节，
  // 于是 4.2.8 的 87 道题全去配 ARP 那两段正文，真正的「4.2.9 答案与解析」成了孤儿。
  // 变异：ANSWER_RE 退回裸 /答案|解析/ → 15-18 红
  const arpDoc = {
    markdown: [
      '4.2.5 地址解析协议（ARP）',
      'ARP 负责把 IP 地址映射到 MAC 地址。',
      '4.2.8 本节习题精选',
      '1. ARP 的作用是（ ）。',
      'A. 解析域名B. 解析地址',
      '4.2.9 答案与解析',
      '1. B',
    ].join('\n'),
    source: 'x',
    kind: 'pdf',
    tokens: [],
  } as unknown as Parameters<typeof buildOutline>[0]
  const arpTree = buildOutline(arpDoc)
  const flatArp: Array<{ title: string; kind: string }> = []
  const walkArp = (nodes: typeof arpTree): void => {
    for (const n of nodes) {
      flatArp.push({ title: n.title, kind: n.kind })
      walkArp(n.children)
    }
  }
  walkArp(arpTree)
  const arpNode = flatArp.find((n) => n.title.includes('地址解析协议'))
  check(
    '15-18 「地址解析协议」是正文章节，不是答案节',
    arpNode?.kind === 'content',
    JSON.stringify(flatArp.map((n) => `${n.kind}:${n.title}`)),
  )
  check(
    '15-19 「答案与解析」仍认成答案节',
    flatArp.find((n) => n.title.includes('答案与解析'))?.kind === 'answer',
    JSON.stringify(flatArp.map((n) => `${n.kind}:${n.title}`)),
  )

  // 第二层：题号对不上时按顺序兜底。
  // 答案册常见两件事：编号从 1 重排（题面是 01/02，答案是 1/2），或漏了一个号。
  // 只认「题型+题号」时这两件事都会让整节答案作废。
  // 变异：buildQuestions 里去掉 bySeq 兜底 → 15-20 红
  const seqSheet = parseSheet('一、单项选择题\n01. 甲（ ）。\nA.aB.b\n02. 乙（ ）。\nA.aB.b')
  const seqAns = parseSheet('一、单项选择题\n1. A 因为甲\n2. B 因为乙')
  const seqBinding = bindAnswers(seqSheet, seqAns)
  const seqBuilt = buildQuestions(seqSheet, seqBinding, { source_detail: 'x' })
  check(
    '15-20 题号写法不同（01 vs 1）仍能配上答案',
    seqBuilt[0]?.answer === 'A' && seqBuilt[1]?.answer === 'B' && seqBinding.matched === 2,
    JSON.stringify({ b: seqBuilt.map((q) => q.answer), m: seqBinding.matched, miss: seqBinding.missing }),
  )
  check(
    '15-20b 纯写法差异走题号匹配，不算顺序兜底',
    seqBinding.matchedBySeq === 0 && seqBuilt[0]?.answer_origin !== undefined,
    JSON.stringify({ bySeq: seqBinding.matchedBySeq, o: seqBuilt[0]?.answer_origin }),
  )

  // 真正的编号错位：题面 01/02，答案册 5/6（教材答案册另起编号 / 跨节续号）。
  // 题号一个都对不上，只有顺序还对得上——这才是 bySeq 兜底的作用场景。
  const offSheet = parseSheet('一、单项选择题\n01. 甲（ ）。\nA.aB.b\n02. 乙（ ）。\nA.aB.b')
  const offAns = parseSheet('一、单项选择题\n5. A 因为甲\n6. B 因为乙')
  const offBinding = bindAnswers(offSheet, offAns)
  const offBuilt = buildQuestions(offSheet, offBinding, { source_detail: 'x' })
  check(
    '15-21 编号整体错位（01/02 vs 5/6）靠顺序配上答案',
    offBuilt[0]?.answer === 'A' && offBuilt[1]?.answer === 'B' && offBinding.matchedBySeq === 2,
    JSON.stringify({ b: offBuilt.map((q) => q.answer), bySeq: offBinding.matchedBySeq, miss: offBinding.missing }),
  )
  check(
    '15-21b 顺序配上的答案标 answer_by_order 进复核',
    offBuilt[0]?.issues.includes('answer_by_order') === true,
    JSON.stringify({ i: offBuilt[0]?.issues }),
  )

  // 反向兜底：真没有答案时仍如实标 missing，不能靠顺序凭空编一个
  const noAnsSeq = buildQuestions(
    parseSheet('一、单项选择题\n01. 甲（ ）。\nA.aB.b\n02. 乙（ ）。\nA.aB.b'),
    bindAnswers(parseSheet('一、单项选择题\n01. 甲（ ）。\nA.aB.b\n02. 乙（ ）。\nA.aB.b'), parseSheet('')),
    { source_detail: 'x' },
  )
  check(
    '15-22 完全没有答案册时仍是 answer_missing（不许靠顺序编）',
    noAnsSeq.every((q) => q.answer === '' && q.answer_origin === 'missing' && q.issues.includes('answer_missing')),
    JSON.stringify(noAnsSeq.map((q) => ({ a: q.answer, o: q.answer_origin }))),
  )
}

// ============ 16. 录入的第三段：落库不建边，归属由挂载阶段判 ============
// 背景（2026-10-28 实测）：原先 applyUnifiedPlan 按文档结构直接写 `source='import'` 的边
//   （习题节 1.1.7 归 1.1），58 道题全挂在两个「节」上、下面 84 个原子点一道题都没有；
//   而且这条粗边排在关联表最前面，答题记掌握度取「第一条边」→ 永远记在容器上。
// 现在的分工：落库只管建题（pending_link），挂载由模型判，模型一个都没选中的题才退回节级兜底边。
{
  console.log('=== 16. 落库不建边 + 挂载阶段（模型判 + 节级兜底）===')
  const dir16 = mkdtempSync(join(tmpdir(), 'akg-unified-'))
  const db16: DB = openDatabase(join(dir16, 'u.db'))
  try {
    const eq16 = (name: string, actual: unknown, expected: unknown): void =>
      check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
    const svc = new KnowledgeService(db16)
    const root = svc.create({ title: '计算机网络', content: '根' })
    // 知识点树由**前一段**（知识点抽取）建好；`--only questions` 时这一段是空的。
    // 这里手动建出来，才能验「挂载阶段能不能把题落到原子点上」。
    const kn1 = svc.create({ title: '计算机网络体系结构', content: '第 1 章。', parent_id: root.knowledge_id })
    const kn11 = svc.create({ title: '计算机网络概述', content: '本节包含电路交换与分组交换。', parent_id: kn1.knowledge_id })
    const kn111 = svc.create({ title: '电路交换与分组交换', content: '分组交换把报文划分成更小的分组。', parent_id: kn11.knowledge_id })
    // 干扰节点：在本次章节之外。挂载若不加 scope，它也会被塞进提示词（白烧 token，还会挂错章）
    svc.create({ title: '微积分基本定理', content: '别的科目的知识点。' })
    /** 一页正文（≥25 字/行，让 findBodyStart 认得出这是正文） */
    const BODY16 =
      '计算机网络是把分布在不同地点、具有独立功能的多台计算机通过通信设备连接起来，实现资源共享的系统。'
    const doc16: ParsedDocument = {
      title: 'fixture',
      file_path: '',
      markdown: [
        '<!-- page 1 -->',
        '第1章计算机网络体系结构',
        '1.1计算机网络概述',
        BODY16,
        '1.1.1电路交换与分组交换',
        `${BODY16}分组交换相比报文交换的主要改进是把报文划分成更小的分组。`,
        '1.1.2本节习题精选',
        '01.分组交换相比报文交换的主要改进是（）。',
        'A.传输单位更小B.传输单位更大',
        '02.下列不属于计算机网络功能的是（）。',
        'A.资源共享B.数据通信',
        '1.1.3答案与解析',
        '01.B',
        '02.A',
      ].join('\n'),
      pages: [{ page: 1, text: '', char_count: 0, images: 0, source: 'ocr' }],
      scan_pages: [],
      warnings: [],
      content_hash: 'fixture',
    }

    // skipKnowledge 关掉知识点抽取 → 这一步不调模型（题目是确定性切分）
    const plan16 = await planUnifiedIngest(doc16, {
      db: db16,
      parentId: root.knowledge_id,
      sourceName: 'fixture',
      skipKnowledge: true,
      containerGuides: false,
    })
    eq16('16-1 计划里 2 道题', plan16.questions.length, 2)
    // skipKnowledge 时知识点计划是空的（prune 把「没抽到原子点」的节全剪了），
    // 补一条 unchanged 让 apply 能把 attach_path 解析成真实 id——这正是
    // `--only questions` 重跑时的真实形态。
    plan16.knowledge.items.push({
      action: 'unchanged',
      path: '计算机网络 / 计算机网络体系结构 / 计算机网络概述',
      title: '计算机网络概述',
      parent_id: kn1.knowledge_id,
      reason: '已存在',
      new_chars: 0,
      old_chars: 0,
      knowledge_id: kn11.knowledge_id,
    })
    // 本次「建」的那一章（顶层节点）：挂载范围要收在这里，而不是挂载点 kn_网络
    plan16.knowledge.items.push({
      action: 'unchanged',
      path: '计算机网络 / 计算机网络体系结构',
      title: '计算机网络体系结构',
      parent_id: root.knowledge_id,
      reason: '已存在',
      new_chars: 0,
      old_chars: 0,
      knowledge_id: kn1.knowledge_id,
    })

    const applied = applyUnifiedPlan(db16, plan16)
    eq16('16-2 两道新题进入待挂载', applied.questions.pending_link.length, 2)
    const repo16 = new QuestionRepository(db16)
    eq16(
      '16-3 落库阶段一条挂载边都不建',
      applied.questions.pending_link.map((p) => repo16.findKnowledgeIds(p.question_id).length),
      [0, 0],
    )
    // 变异：apply 里恢复 `addKnowledgeLink(...,'import')` → 16-3 红

    // 假模型：从树文本里取标题→编号，题干含「分组交换」的挂到「电路交换与分组交换」，
    // 另一道返回空数组（模拟「模型认为这题没有合适的知识点」）。
    const seenTitles: string[] = []
    const fakeChat: ChatFn = async (_cfg, messages) => {
      const rawMsg = messages.find((m) => m.role === 'user')?.content ?? ''
      const user = typeof rawMsg === 'string' ? rawMsg : ''
      const aliasOf = new Map<string, string>()
      for (const line of user.split('\n')) {
        const m = line.match(/^\s*(K\d+)\s+(.+)$/)
        if (m) aliasOf.set(m[2]!.trim(), m[1]!)
      }
      seenTitles.push(...aliasOf.keys())
      const picks: Array<{ q: number; nodes: Array<{ id: string; confidence: number; reason: string }> }> = []
      for (const m of user.matchAll(/Q(\d+)：([\s\S]*?)(?=\n\nQ\d+：|$)/g)) {
        const q = Number(m[1])
        const body = m[2] ?? ''
        const hit = body.includes('分组交换') ? aliasOf.get('电路交换与分组交换') : undefined
        picks.push({ q, nodes: hit ? [{ id: hit, confidence: 0.9, reason: '题干就是分组交换' }] : [] })
      }
      return { content: JSON.stringify({ picks }), finish_reason: 'stop', truncated: false }
    }

    const lk = await linkIngestedQuestions(db16, plan16, applied, { chat: fakeChat, batchSize: 10 })
    eq16('16-4 一题挂上、一题退回兜底', [lk.linked, lk.fallback], [1, 1])
    check(
      '16-5 送给模型的树收在本次章节里（不含别的科目）',
      seenTitles.includes('电路交换与分组交换') && !seenTitles.includes('微积分基本定理'),
      seenTitles.slice(0, 8),
    )
    // 候选树也不该包含挂载点本身：那是书级容器，题挂上去等于没挂
    check('16-5b 候选树不含挂载点本身', !seenTitles.includes('计算机网络'), seenTitles.slice(0, 8))

    const ids = applied.questions.pending_link.map((p) => p.question_id)
    const q1 = ids[0]!
    const q2 = ids[1]!

    // AI 边挂在具体原子点上，不是节
    eq16('16-6 挂上的是具体知识点', repo16.findKnowledgeIds(q1), [kn111.knowledge_id])
    eq16(
      '16-7 失败的那题退回节级兜底边（没有孤儿题）',
      repo16.findKnowledgeIds(q2),
      [kn11.knowledge_id],
    )
    // 答题记掌握度的落点：最深优先。
    // 这里**故意**插一条更早的节级边（模拟第一章的历史数据：结构化导入时先写了 `1.1`），
    // 若落点改回「取第一条边」，就会返回节而不是原子点——16-8 是给那个回归留的钉子。
    db16
      .prepare(
        'INSERT INTO question_knowledge (question_id, knowledge_id, source, confidence, create_time) VALUES (?,?,?,?,?)',
      )
      .run(q1, kn11.knowledge_id, 'import', 1, '2020-01-01T00:00:00.000Z')
    eq16('16-8 掌握度落点取最深的节点（不是最早那条边）', repo16.deepestKnowledgeId(q1), kn111.knowledge_id)
    check(
      '16-8b 对照：按创建时间取第一条会拿到节',
      repo16.findKnowledgeIds(q1)[0] === kn11.knowledge_id,
      repo16.findKnowledgeIds(q1),
    )
    eq16('16-9 只有兜底边时落点就是那一个', repo16.deepestKnowledgeId(q2), kn11.knowledge_id)
    repo16.clearKnowledgeLinks(q1, 'import')

    // 幂等：同一份计划再挂一次不会重复叠边
    const again = await linkIngestedQuestions(db16, plan16, applied, { chat: fakeChat })
    eq16('16-10 重跑挂载不叠边', repo16.findKnowledgeIds(q1).length, 1)
    eq16('16-11 重跑时已有边会被跳过（不再调模型）', again.llm_calls, 0)
  } finally {
    closeDatabase()
    try {
      rmSync(dir16, { recursive: true, force: true })
    } catch {
      /* Windows 上 sqlite 句柄可能还没释放 */
    }
  }
}

// ---------------------------------------------------------------- 17. 文本规范化

console.log('\n=== 17. 题目文本规范化（PDF 排版 → 可读）===')

// 中文硬换行直接连。变异：joinTwo 改成恒 `a + ' ' + b` → 17-1 红（题干里会多出空格）
check(
  '17-1 中文硬换行直接连，不补空格',
  normalizeStem('首选的交换方\n式是（①）') === '首选的交换方式是（①）',
  normalizeStem('首选的交换方\n式是（①）'),
)
// 英文/数字之间必须补空格，否则 `100Mb/s` 和 `主机` 粘成一个 token
check(
  '17-2 英文/数字后接中文补一个空格',
  normalizeStem('带宽为 100Mb/s\n主机 A 的速率') === '带宽为 100Mb/s 主机 A 的速率',
  normalizeStem('带宽为 100Mb/s\n主机 A 的速率'),
)
check(
  '17-3 句末标点后是真分段，不合并',
  normalizeProse('第一段结束。\n第二段开始。') === '第一段结束。\n第二段开始。',
  normalizeProse('第一段结束。\n第二段开始。'),
)
// `（④）` 是句子中间的补充，不是句末。变异：把 isSentenceEnd 的 `）` 判据改回恒真 → 17-4 红
check(
  '17-4 空号括号后仍合并（不是句末）',
  normalizeStem('传输层提供（④）\n的数据传送') === '传输层提供（④）的数据传送',
  normalizeStem('传输层提供（④）\n的数据传送'),
)
// 图注残片：OCR 把插图里的标注当正文抓了进来
check(
  '17-5 题干末尾的多行图注被删',
  normalizeStem('正确的是（）。\n10Mb/s100Mb/s\nR2\nH2') === '正确的是（）。',
  normalizeStem('正确的是（）。\n10Mb/s100Mb/s\nR2\nH2'),
)
// 反向：被吞掉的选择项以 `A.` 开头，绝不能当图注删
check(
  '17-6 选项行不会被当成图注',
  normalizeStem('正确的是（）。\nA. 甲\nB. 乙').includes('A. 甲'),
  normalizeStem('正确的是（）。\nA. 甲\nB. 乙'),
)
check(
  '17-7 全角/半角括号混用归一',
  normalizeStem('下列不属于…的是（)。') === '下列不属于…的是（）。',
  normalizeStem('下列不属于…的是（)。'),
)
check(
  '17-8 空行不阻断合并（PDF 行距 ≠ 分段）',
  normalizeStem('分组头开销和\n\n分组拆装时间') === '分组头开销和分组拆装时间',
  normalizeStem('分组头开销和\n\n分组拆装时间'),
)
const idem = normalizeStem('假设 A和 B之间的带宽为 100Mb/s，最高速率\n为（）。')
check('17-9 规范化幂等', normalizeStem(idem) === idem, normalizeStem(idem))
// 视觉模型输出的是 Markdown，题号被加粗成 `**01.**`——不剥就一条都切不出来
const mdSheet = parseSheet('**一、单项选择题**\n**01.** 题干（ ）。\nA. 甲\nB. 乙\n**02.** 第二题（ ）。\nA. 甲\nB. 乙')
check(
  '17-10 剥掉 Markdown 加粗后题号仍能切',
  mdSheet.groups[0]?.questions.length === 2,
  mdSheet.groups.map((g) => ({ t: g.title, n: g.questions.length })),
)
check(
  '17-11 全角空格归一',
  normalizeStem('正确的是（　）。') === '正确的是（）。',
  normalizeStem('正确的是（　）。'),
)
check('17-12 剥 Markdown 只动强调不动正文', stripMarkdownMarks('**04.** 分组交换') === '04. 分组交换', stripMarkdownMarks('**04.** 分组交换'))

// 页眉「页码 | 书名」：视觉提示词要求照实转录，它又没有句末标点 →
// 会被 joinHardWraps 粘到上一行，实测把某个选项写成了
// `…只需要进行一次 10 | 2027年计算机网络考研复习指导`
check(
  '17-13 行尾粘住的页眉被切掉',
  normalizeOption('同一报文的不同分组在路由选择时只需要进行一次 10 | 2027年计算机网络考研复习指导') ===
    '同一报文的不同分组在路由选择时只需要进行一次',
  normalizeOption('同一报文的不同分组在路由选择时只需要进行一次 10 | 2027年计算机网络考研复习指导'),
)
check(
  '17-14 整行页眉被删掉',
  // 用解析文本而不是题干来测：题干的 stripFigureTail 恰好也会删掉短尾巴，
  // 两条判据就等价了（M106 因此没变红），解析里没有图注剥离，只能靠这条
  normalizeProse('解析见下。\n10 | 2027年计算机网络考研复习指导') === '解析见下。',
  JSON.stringify(normalizeProse('解析见下。\n10 | 2027年计算机网络考研复习指导')),
)
// 反面：正文里的竖线（数学绝对值、A|B 无空白）不能被当成页眉
check(
  '17-15 正文里的竖线不误删',
  stripPageChrome('若 $|x| < 1$ 则收敛\n集合 A|B 的并') === '若 $|x| < 1$ 则收敛\n集合 A|B 的并',
  JSON.stringify(stripPageChrome('若 $|x| < 1$ 则收敛\n集合 A|B 的并')),
)
// 反面：切完剩不下东西 → 整行保留，绝不能把正文切成空串
// （变异 M108 去掉这条保护后，`x 1|答` 会变成一个孤零零的 `x`）
check('17-16 切完太短就整行保留', stripPageChrome('x 1|答') === 'x 1|答', JSON.stringify(stripPageChrome('x 1|答')))
check('17-17 短串不当页眉', stripPageChrome('1|答') === '1|答', JSON.stringify(stripPageChrome('1|答')))

// ---- 选项标记 vs 中文枚举 ----
// `、` 既是「A、选项内容」的分隔符，也是「A、B、C 三站」的列举符。一律当标记的后果（实测 3.x）：
//   · 题干里的枚举多出一组假选项 → runs>1 → 判成 multi_blank → 四个真选项整段清空、题型降级 short；
//   · 或者把后半截选项粘进前一个选项（只剩 2/3 个选项）。
// 判据：`、`/`。` 只在**行首或宽间距之后**才算标记。
const enumStem = [
  '站 A、B、C、D 通过 CDMA 共享链路，A、B、C 要向 D 发送数据。',
  'A. 1,0,1　　B. 0,0,1　　C. 1,0,0　　D. 0,1,0',
].join('\n')
const enumOpt = splitOptions(enumStem)
eq('17-18 题干里的 A、B、C 枚举不算选项', enumOpt.options.length, 4)
eq('17-19 枚举不触发 runs>1', enumOpt.runs, 1)

// 选项正文里带 `A、B 和 C 都是`：不能把 D 选项切坏（实测 3.7 的第 09 题只剩 3 个选项）
const dmOpt = splitOptions(['PPP 提供的功能有（）。', 'A. 一种组帧方法　　B. 链路控制协议（LCP）', 'C. 网络控制协议（NCP）　　D. A、B 和 C 都是'].join('\n'))
eq('17-20 选项正文里的「A、B」不打断选项', dmOpt.options.length, 4)
eq('17-21 最后一个选项内容完整', dmOpt.options[3], 'A、B 和 C 都是')

// 图注行里的 `A、B、C` 是图里的标签，不是选项（实测 3.6 第 13 题因此丢掉四个选项）
const figOpt = splitOptions(
  [
    '如下图所示，交换机分别接三个集线器（图中标注一系A、二系B、三系C）。总吞吐量最大为（ ）。',
    '⟦图1：拓扑图，交换机下接一系A、二系B、三系C三个集线器⟧',
    '![图1 拓扑图](/api/assets/fig-6a8dff3e4374.png)',
    'A. 1100Mb/s　　B. 500Mb/s　　C. 1100Mb/s　　D. 500Mb/s',
  ].join('\n'),
)
eq('17-22 图注里的标签不算选项', figOpt.options.length, 4)
eq('17-23 图注不算一组 runs', figOpt.runs, 1)

// 重复图注行（`⟦图⟧` 后面紧跟着同名图片）要删；没配到图的必须留着
check(
  '17-24 紧跟图片的图注行被删',
  !normalizeStem('题干（ ）。\n⟦图3.1：连接示意图⟧\n![图3.1 连接示意图](/api/assets/fig-77ae38b71993.png)').includes('⟦图'),
  normalizeStem('题干（ ）。\n⟦图3.1：连接示意图⟧\n![图3.1 连接示意图](/api/assets/fig-77ae38b71993.png)'),
)
check(
  '17-25 没配到图的图注行保留',
  normalizeStem('题干（ ）。\n⟦图3.1：连接示意图⟧').includes('⟦图3.1'),
  normalizeStem('题干（ ）。\n⟦图3.1：连接示意图⟧'),
)
check('17-26 不含图注的文本原样返回', dropCaptionBeforeImage('普通题干（ ）。') === '普通题干（ ）。')

// 图排在选项后面（教材常见「题干 → A/B/C/D → 图」）：最后一个选项会把图注与图片行一起吞掉。
// 实测 3.6 第 41 题的 D 选项 = "512m ⟦图：网络拓扑…⟧ ![网络拓扑…](…)"，图片等于塞进了选项里。
const tailFig = splitOptions(
  [
    '如下图所示，主机 H3 和 H4 之间理论上可以相距的最远距离是（ ）。',
    'A. 200m　　B. 205m　　C. 359m　　D. 512m',
    '⟦图：网络拓扑图，R2 连接 Switch，Switch 连接 H1、H2 和 Hub⟧',
    '![网络拓扑图](/api/assets/fig-8b56c8005665.png)',
  ].join('\n'),
)
eq('17-28 图不会被吞进最后一个选项', tailFig.options[3], '512m')
check('17-29 图接到题干末尾（仍挂在题上）', tailFig.stem.includes('/api/assets/fig-8b56c8005665.png'), tailFig.stem)
check('17-30 图注不会留在题干之外', !tailFig.options.some((o) => o.includes('⟦图')), tailFig.options)

// 反面：裁图时没拿到图注 → alt 只剩 `图 1` 这种占位符，此时 `⟦…⟧` 是这张图唯一的说明，
// 删掉用户就只看到一张没有上下文的图（实测 3.4 的时序图就是这种）。
check(
  '17-27 alt 只是占位符时保留图注行',
  normalizeStem('题干（ ）。\n⟦图：主机甲与乙的通信时序图⟧\n![图 1](/api/assets/fig-eedff4a05e45.png)').includes('⟦图：主机甲'),
  normalizeStem('题干（ ）。\n⟦图：主机甲与乙的通信时序图⟧\n![图 1](/api/assets/fig-eedff4a05e45.png)'),
)


// ---------------------------------------------------------------- 18. 解题对照

console.log('\n=== 18. 模型解题 vs 官方答案 ===')

check('18-1 单选一致', judgeAnswer('single', 'B', 'B') === true)
check('18-2 单选不一致', judgeAnswer('single', 'C', 'B') === false)
// 多选写法不同但等价：`CA` 与 `A、C` 是同一个答案
// 变异：lettersOf 改成直接字符串比较 → 18-3 红
check('18-3 多选字母顺序/分隔符不影响判定', judgeAnswer('multiple', 'CA', 'A、C') === true)
check('18-4 判断题「正确」与「A」等价', judgeAnswer('judge', '正确', 'A') === true)
// 简答题的文字答案没法做字符串比较，硬判只会制造噪声
check('18-5 简答题不自动判', judgeAnswer('short', '42', '42') === null)
check('18-6 任一方为空不判', judgeAnswer('single', '', 'B') === null)

// ---------------------------------------------------------------- 19. 视觉重转录

console.log('\n=== 19. 视觉重转录替换页文本 ===')

const vpages19 = [
  { page: 1, text: '第一章正文', char_count: 5, images: 0, source: 'ocr' as const },
  { page: 2, text: '旧 OCR：速率 10°m/s，仅IⅡI', char_count: 20, images: 0, source: 'ocr' as const },
  { page: 3, text: '旧答案 01. B', char_count: 10, images: 0, source: 'ocr' as const },
  { page: 4, text: '答'.repeat(500), char_count: 500, images: 0, source: 'ocr' as const },
]
const vdoc19 = {
  title: 't',
  file_path: '/x.pdf',
  markdown: vpages19.map((p) => `<!-- page ${p.page} -->\n${p.text}`).join('\n'),
  pages: vpages19,
  scan_pages: [],
  warnings: [],
  content_hash: 'h',
}
const fakeVision19 = async (_f: string, o: { pages?: number[] }) => ({
  engine: 'fake',
  dpi: 200,
  ms: 0,
  pages_failed: 0,
  pages_cached: 0,
  pages: (o.pages ?? []).map((p) => ({
    page: p,
    // 第 3 页返回空串 = 视觉没拿到文字；第 4 页只抄了一半（触发 suspicious）
    text: p === 2 ? '新视觉：速率 10^8 m/s' : p === 4 ? '答'.repeat(100) : '',
    chars: 0,
    ms: 0,
    warnings: p === 3 ? ['空转写'] : [],
  })),
})
const up19 = await upgradeExercisePages(vdoc19, { filePath: '/x.pdf', pages: [2, 3, 4], vision: fakeVision19 })
check('19-1 成功页的文本被替换', up19.doc.pages[1]?.text.includes('10^8') ?? false, up19.doc.pages[1]?.text)
check('19-2 换过的页 source=vision', up19.doc.pages[1]?.source === 'vision')
check('19-3 空转写的页保留原文本', up19.doc.pages[2]?.text === '旧答案 01. B', up19.doc.pages[2]?.text)
check('19-4 失败页记入 failed', JSON.stringify(up19.failed) === '[3]', up19.failed)
check('19-5 markdown 已按页重建', up19.doc.markdown.includes('新视觉：速率 10^8'), up19.doc.markdown.slice(0, 60))
// 少于原文本 60% = 可能漏抄半页。这是「题目少了几道」的唯一信号
check('19-6 字数骤降记入 suspicious', up19.suspicious.some((s) => s.page === 4), up19.suspicious)
// 入参不能被改：同一个 doc 还要被别的分支用（比如只跑知识点时不带视觉）
check('19-7 不修改入参 doc', vdoc19.pages[1]?.text.includes('10°') ?? false, vdoc19.pages[1]?.text)

// ------------------------------------------------- 20. 结构化视觉转写（R44）

console.log('\n=== 20. 结构化视觉转写（图 / 跨页 / 存疑）===')

// 正文之外还要交代「图、跨页、存疑」三件事。纯 Markdown 输出时这三件事要么没有，
// 要么变成正文的一部分（模型写一句「本页接上页」就被当成正文抄进库里）。
const t20 = parseTranscript(
  JSON.stringify({
    text: '01. 速率为 10^8 m/s。（ ）\n⟦图1.3：总线型拓扑，四台主机挂在同一条同轴电缆上⟧\nA. 甲\nB. 乙',
    figures: [{ label: '图1.3', desc: '总线型拓扑，四台主机挂在同一条同轴电缆上' }],
    starts_mid_content: false,
    continues_to_next: true,
    unsure: 0,
    notes: '',
  }),
)
check('20-1 解析出正文', t20.text.startsWith('01. 速率为'), t20.text.slice(0, 20))
check('20-2 图/表清单被取出', t20.figures.length === 1 && t20.figures[0]?.label === '图1.3', t20.figures)
check('20-3 跨页标记：本页内容续到下一页', t20.continues_to_next === true && t20.starts_mid_content === false, t20)
// 模型常把 JSON 裹在散文里、或加上 ```json 围栏；repairJsonText 兜住，parse 不该炸。
// 写成 try/catch 而不是直接取值：解析失败时若让异常冒出去，整个测试进程会崩在
// 「打印失败断言」之前，变异执行器会把「崩了」误判成「抓到了」（M90/M97 实测）。
let fenced20 = ''
try {
  fenced20 = parseTranscript('好的，这是结果：\n```json\n{"text":"正文A","figures":[],"continues_to_next":false}\n```').text
} catch (e) {
  fenced20 = `ERR:${(e as Error).message.slice(0, 40)}`
}
check('20-4 围栏 + 散文包裹仍能解析', fenced20 === '正文A', fenced20)
// LaTeX 反斜杠不转义是数学内容的常态：`\frac` 裸写会让 JSON.parse 直接炸
const latex = parseTranscript('{"text":"求 $\\frac{1}{2}$ 的值","figures":[]}')
check('20-5 未转义的 LaTeX 不炸且原样保留', latex.text.includes('\\frac{1}{2}'), latex.text)
// 空正文 = 这页白跑了。绝不能当成「这页没内容」放行——那会让半页内容静默消失
let e20a = ''
try {
  parseTranscript('{"figures":[],"notes":"这页是空白"}')
} catch (e) {
  e20a = (e as Error).message
}
check('20-6 text 为空直接抛错', e20a.includes('text 为空'), e20a)
let e20b = ''
try {
  parseTranscript('这不是 JSON，我只想说这页看不清')
} catch (e) {
  e20b = (e as Error).message
}
// 报错里要带**我们拼的**原文片段：SyntaxError 自带的消息里也会回显输入，
// 靠它蒙对等于没验证（删掉我们的片段后测试照样绿，M91 实测）。所以断言我们自己的标记。
check('20-7 非 JSON 抛错并带原文片段', e20b.includes('解析失败') && e20b.includes('前 120 字'), e20b)
// 模型自报的 unsure 是估的，正文里数出来的才是真的。不取 max 就会出现「报告 0 处存疑、
// 正文里躺着 3 个 ⟦?⟧」——用户按 unsure=0 放行，等于把看不清的符号当正确内容入库
const unsure = parseTranscript('{"text":"a ⟦?⟧ b ⟦?⟧ c ⟦?⟧","figures":[],"unsure":1}')
check('20-8 存疑数以正文里数出来的为准', unsure.unsure === 3, unsure.unsure)
// 模型偶尔把布尔写成字符串；不认就会把「说要续到下一页」读成「没有续」，跨页校验跟着失效
const strBool = parseTranscript('{"text":"x","figures":[],"continues_to_next":"true","starts_mid_content":"是"}')
check(
  '20-9 布尔字段写成字符串也认',
  strBool.continues_to_next === true && strBool.starts_mid_content === true,
  strBool,
)
// 缺字段只能降级（这页没有图），不能把整页判死
const bare = parseTranscript('{"text":"只有正文"}')
check(
  '20-10 缺字段降级而不是抛错',
  bare.figures.length === 0 && bare.continues_to_next === false && bare.notes === '',
  bare,
)
check('20-11 输出预算默认 16384（不是 4096）', DEFAULT_VISION_MAX_TOKENS === 16384, DEFAULT_VISION_MAX_TOKENS)
check('20-12 结构化协议有版本号（改提示词要 +1 才能让旧缓存失效）', TRANSCRIPT_VERSION >= 2, TRANSCRIPT_VERSION)

// --- 跨页连续性：模型给标记，代码做对撞 ---
const map20 = (rows: Array<[number, Partial<PageTranscript>]>): Map<number, PageTranscript> =>
  new Map(
    rows.map(([page, p]) => [
      page,
      {
        text: p.text ?? 'x',
        figures: p.figures ?? [],
        starts_mid_content: p.starts_mid_content ?? false,
        continues_to_next: p.continues_to_next ?? false,
        unsure: p.unsure ?? 0,
        notes: p.notes ?? '',
      },
    ]),
  )
check(
  '20-13 上一页未完 + 下一页承接 = 正常，不报警',
  checkContinuity(
    map20([
      [5, { continues_to_next: true }],
      [6, { starts_mid_content: true }],
    ]),
  ).length === 0,
)
// 「上一页说没说完、下一页说是新开头」= 中间多半缺了一页，文本上完全看不出来
const gapBrk = checkContinuity(
  map20([
    [5, { continues_to_next: true }],
    [6, { starts_mid_content: false }],
  ]),
)
check('20-14 未完却接上新段落 → 报可能缺页', gapBrk.length === 1 && (gapBrk[0]?.why ?? '').includes('缺页'), gapBrk)
// 反向同样可疑：页码错位或同一页被转录了两次
const misBrk = checkContinuity(
  map20([
    [7, { continues_to_next: false }],
    [8, { starts_mid_content: true }],
  ]),
)
check('20-15 说完了却被承接 → 报页码错位', misBrk.length === 1 && (misBrk[0]?.why ?? '').includes('错位'), misBrk)
// 节首页本来就是新开头：习题节末页一定"未完"，答案节首页一定"新开头"，不跳就是满屏假警报
check(
  '20-16 节首页跳过校验',
  checkContinuity(
    map20([
      [11, { continues_to_next: true }],
      [12, { starts_mid_content: false }],
    ]),
    { boundaries: new Set([12]) },
  ).length === 0,
)
// 末页未完而下一页压根没转录 → 内容就断在这（「只转录习题页」时最常见）
const tailBrk = checkContinuity(map20([[20, { continues_to_next: true }]]))
check('20-17 末页未完但下一页没转录 → 报警', tailBrk.length === 1 && tailBrk[0]?.to === 21, tailBrk)
check('20-18 末页已完且下一页没转录 → 不报警', checkContinuity(map20([[20, { continues_to_next: false }]])).length === 0)

// --- 文本层与图片一起发 ---
const vpages20 = [
  { page: 2, text: '旧 OCR：速率 10°m/s', char_count: 10, images: 0, source: 'ocr' as const },
  { page: 3, text: '旧 OCR：01. B', char_count: 10, images: 0, source: 'ocr' as const },
]
const vdoc20: ParsedDocument = {
  title: 't',
  file_path: '/x.pdf',
  markdown: vpages20.map((p) => `<!-- page ${p.page} -->\n${p.text}`).join('\n'),
  pages: vpages20,
  scan_pages: [],
  warnings: [],
  content_hash: 'h',
}
let seenNative: VisionOcrOptions['nativeText'] | undefined
let seenOpts: VisionOcrOptions | undefined
const fakeVision20 = async (_f: string, o: VisionOcrOptions): Promise<VisionOcrResult> => {
  seenOpts = o
  seenNative = o.nativeText
  return {
    engine: 'fake',
    dpi: 200,
    ms: 0,
    pages_failed: 0,
    pages_cached: 0,
    pages: (o.pages ?? []).map((p) => ({
      page: p,
      text: '新视觉：速率 10^8 m/s',
      chars: 0,
      ms: 0,
      warnings: [],
      transcript: {
        text: '新视觉：速率 10^8 m/s',
        figures: [{ label: '图1.1', desc: '两台主机直连' }],
        starts_mid_content: false,
        // 两页都报"续到下页"：第 3 页是末页，它的"未完"在**手动挑页**时不该报警
        continues_to_next: true,
        unsure: 0,
        notes: '',
      },
    })),
  }
}
const up20 = await upgradeExercisePages(vdoc20, { filePath: '/x.pdf', pages: [2, 3], vision: fakeVision20 })
check(
  '20-19 文本层被一起发给模型（图里没有的东西文字层也补不上，反之亦然）',
  seenNative?.(2) === '旧 OCR：速率 10°m/s',
  seenNative?.(2),
)
check('20-20 没有文本层的页返回 undefined', seenNative?.(99) === undefined, seenNative?.(99))
check(
  '20-21 continuity 汇总每页的跨页与图信息',
  JSON.stringify(up20.continuity) ===
    JSON.stringify([
      { page: 2, from_prev: false, to_next: true, figures: 1, unsure: 0, notes: '' },
      { page: 3, from_prev: false, to_next: true, figures: 1, unsure: 0, notes: '' },
    ]),
  up20.continuity,
)
check('20-22 图/表总数', up20.figures === 2, up20.figures)
// 第 2 页说"未完"、第 3 页说"新开头" → 对撞失败，报出来；
// 第 3 页自己也"未完"，但**手动挑页**时不为它报「下一页没转录」——范围是用户划的
check(
  '20-23 跨页存疑被收集进 breaks（末页未完不重复报警）',
  up20.breaks.length === 1 && up20.breaks[0]?.from === 2,
  up20.breaks,
)
const up20b = await upgradeExercisePages(vdoc20, {
  filePath: '/x.pdf',
  pages: [2, 3],
  vision: fakeVision20,
  withNative: false,
})
check('20-24 withNative=false 时不带文本层', seenOpts?.nativeText === undefined, seenOpts?.nativeText)
check('20-25 关掉文本层不影响替换', up20b.doc.pages[0]?.text.includes('10^8') ?? false, up20b.doc.pages[0]?.text)

// --- 末页未完 → 自动补下一页（自愈）---
// 第一章实测：第 28 页报「内容未完」，而它的下半句「网络层的 PDU 称为 IP 分组」确实在第 29 页。
// 只报不补，那半句话就永远进不了题库；自动补一页是 40s 换一句真内容。
// 6 页文档、每页都说"未完"：用来验证补页有上限——不设上限会一路补到书末
const autoPages = [1, 2, 3, 4, 5, 6].map((p) => ({
  page: p,
  text: `第${p}页原文`.repeat(10),
  char_count: 50,
  images: 0,
  source: 'ocr' as const,
}))
// 自动挑页（不传 pages）靠大纲找 exercise 节：文档里得有章节标题，否则挑到 0 页直接返回
const autoDoc: ParsedDocument = {
  title: 't',
  file_path: '/x.pdf',
  markdown: [
    '第1章 测试章',
    '<!-- page 1 -->',
    '1.1 本节习题精选',
    autoPages[0]!.text,
    '<!-- page 2 -->',
    autoPages[1]!.text,
    '1.2 后面的正文小节',
    '<!-- page 3 -->',
    autoPages[2]!.text,
    '<!-- page 4 -->',
    autoPages[3]!.text,
    '<!-- page 5 -->',
    autoPages[4]!.text,
    '<!-- page 6 -->',
    autoPages[5]!.text,
  ].join('\n'),
  pages: autoPages,
  scan_pages: [],
  warnings: [],
  content_hash: 'h',
}
const autoCalls: number[][] = []
const fakeVisionAuto = async (_f: string, o: VisionOcrOptions): Promise<VisionOcrResult> => {
  autoCalls.push([...(o.pages ?? [])])
  return {
    engine: 'fake',
    dpi: 200,
    ms: 0,
    pages_failed: 0,
    pages_cached: 0,
    pages: (o.pages ?? []).map((p) => ({
      page: p,
      text: `视觉第${p}页`,
      chars: 0,
      ms: 0,
      warnings: [],
      transcript: {
        text: `视觉第${p}页`,
        figures: [],
        starts_mid_content: p !== 1,
        // 每一页都说"续到下页"：不设上限就会一路补到书末
        continues_to_next: true,
        unsure: 0,
        notes: '',
      },
    })),
  }
}
const upAuto = await upgradeExercisePages(autoDoc, { filePath: '/x.pdf', vision: fakeVisionAuto })
check(
  '20-26 末页未完时自动补转录下一页（补到上限就停）',
  JSON.stringify(autoCalls) === '[[1,2],[1,2,3],[1,2,3,4]]',
  autoCalls,
)
check('20-27 补进来的页记入 extended', JSON.stringify(upAuto.extended) === '[3,4]', upAuto.extended)
check('20-28 补的页文本也换进文档', upAuto.doc.pages[2]?.text === '视觉第3页', upAuto.doc.pages[2]?.text)
// 上限到了就不再补，剩下的「未完」照样报出来给人看——自愈不能把问题藏起来
check(
  '20-29 补到上限后剩余的未完仍报出来',
  upAuto.breaks.length === 1 && upAuto.breaks[0]?.from === 4,
  upAuto.breaks,
)
// 手动挑页时不自愈：范围是用户划的，替他扩张等于违背显式输入
const autoCalls2: number[][] = []
const fakeVisionManual = async (_f: string, o: VisionOcrOptions): Promise<VisionOcrResult> => {
  autoCalls2.push([...(o.pages ?? [])])
  return {
    engine: 'fake',
    dpi: 200,
    ms: 0,
    pages_failed: 0,
    pages_cached: 0,
    pages: (o.pages ?? []).map((p) => ({
      page: p,
      text: `视觉第${p}页`,
      chars: 0,
      ms: 0,
      warnings: [],
      transcript: {
        text: `视觉第${p}页`,
        figures: [],
        starts_mid_content: false,
        continues_to_next: true,
        unsure: 0,
        notes: '',
      },
    })),
  }
}
const upManual = await upgradeExercisePages(autoDoc, {
  filePath: '/x.pdf',
  pages: [1, 2],
  vision: fakeVisionManual,
})
check('20-30 手动挑页时不自动补页', JSON.stringify(autoCalls2) === '[[1,2]]', autoCalls2)
check('20-31 手动挑页的 extended 为空', upManual.extended.length === 0, upManual.extended)

// --- 两条降噪判据（都是第一章实测出来的假警报形态）---
// ① 上一页正文写到句号收尾 → 它报的「未完」是保守误判（提示词要求「拿不准就写 true」）。
//    第一章 24→25、25→26、42→43 三条假警报全是这个形态；真未完的第 28 页末行是「…称为帧，」。
const closedMap = map20([
  [1, { text: '这一页讲完了。', continues_to_next: true }],
  [2, { text: '新的一页开头', starts_mid_content: false }],
])
check('20-32 上一页已写到句号收尾 → 不报缺页', checkContinuity(closedMap).length === 0, checkContinuity(closedMap))
const openMap = map20([
  [1, { text: '这一页没说完，', continues_to_next: true }],
  [2, { text: '新的一页开头', starts_mid_content: false }],
])
check(
  '20-33 上一页没收尾 + 下一页没接上 → 照报',
  checkContinuity(openMap).length === 1,
  checkContinuity(openMap),
)
// ② 章范围之外不补也不报：第一章曾补到第 43 页，而那已经是第 2 章的章首页
const overMap = map20([[10, { text: '本页没说完，', continues_to_next: true }]])
check('20-34 下一页超出章范围 → 不报', checkContinuity(overMap, { maxPage: 10 }).length === 0, checkContinuity(overMap, { maxPage: 10 }))
check(
  '20-35 下一页在章范围内 → 报',
  checkContinuity(overMap, { maxPage: 11 }).length === 1,
  checkContinuity(overMap, { maxPage: 11 }),
)
check('20-36 章首页被当成边界', exerciseSectionStarts(autoDoc).has(1), [...exerciseSectionStarts(autoDoc)])
check('20-37 章末页能算出来', chapterLastPage(autoDoc) === 6, chapterLastPage(autoDoc))

// 章范围与章首页这两条判据必须走**完整链路**才验得到（直接调 checkContinuity 会把
// 「上界从哪来、boundaries 里装了什么」这两件事绕过——M104/M105 就是这么漏过去的）
const twoChapters = [1, 2, 3, 4, 5, 6].map((p) => ({
  page: p,
  // 正文太短 findBodyStart 找不到正文起点 → 整篇被当目录丢掉，大纲为空
  text: `第${p}页原文`.repeat(20),
  char_count: 160,
  images: 0,
  source: 'ocr' as const,
}))
const docB: ParsedDocument = {
  title: 't',
  file_path: '/x.pdf',
  markdown: [
    '第1章 甲章名称',
    '<!-- page 1 -->',
    '1.1 本节习题精选',
    twoChapters[0]!.text,
    '<!-- page 2 -->',
    twoChapters[1]!.text,
    '第2章 乙章名称',
    '<!-- page 3 -->',
    '2.1 乙的小节',
    twoChapters[2]!.text,
    '<!-- page 4 -->',
    twoChapters[3]!.text,
    '<!-- page 5 -->',
    twoChapters[4]!.text,
    '<!-- page 6 -->',
    twoChapters[5]!.text,
  ].join('\n'),
  pages: twoChapters,
  scan_pages: [],
  warnings: [],
  content_hash: 'h2',
}
const fakeAny = (log: number[][]) => async (_f: string, o: VisionOcrOptions): Promise<VisionOcrResult> => {
  log.push([...(o.pages ?? [])])
  return {
    engine: 'fake',
    dpi: 200,
    ms: 0,
    pages_failed: 0,
    pages_cached: 0,
    pages: (o.pages ?? []).map((p) => ({
      page: p,
      text: `视觉第${p}页没说完，`,
      chars: 0,
      ms: 0,
      warnings: [],
      transcript: {
        text: `视觉第${p}页没说完，`,
        figures: [],
        starts_mid_content: false,
        continues_to_next: true,
        unsure: 0,
        notes: '',
      },
    })),
  }
}
const chCalls: number[][] = []
await upgradeExercisePages(docB, { filePath: '/x.pdf', chapter: '第1章', vision: fakeAny(chCalls) })
// 第 3 页已经是第 2 章了，不该为它跑一次视觉调用（第一章实测：不设上界会补到第 43 页）
check('20-38 补页不跨出本章范围', JSON.stringify(chCalls) === '[[1,2]]', chCalls)
const brkCalls: number[][] = []
const chBrk = await upgradeExercisePages(docB, { filePath: '/x.pdf', pages: [2, 3], vision: fakeAny(brkCalls) })
// 第 3 页是第 2 章章首页，与第 2 页之间本就没有内容连续这回事
check('20-39 跨章不做对撞', chBrk.breaks.length === 0, chBrk.breaks)
check('20-40 章首页进 boundaries', exerciseSectionStarts(docB).has(3), [...exerciseSectionStarts(docB)])

// 反向：同一文档里**章内**的连续页照常对撞（别把降噪做成一律不报）
const innerCalls: number[][] = []
const inner = await upgradeExercisePages(docB, { filePath: '/x.pdf', pages: [4, 5], vision: fakeAny(innerCalls) })
check(
  '20-41 章内相邻页照常对撞',
  inner.breaks.length === 1 && inner.breaks[0]?.from === 4,
  inner.breaks,
)

// ═══ §21 结构整形（R46）：折叠冗余包装层 / 平铺分组 ═══
// 真实形态都取自第一章实测：1.1.5 在五个分类方式外面多包了一层「网络分类维度」；
// 1.1.6 把 11 个性能指标全部平铺。
const sn = (title: string, content = '', children: SplitNode[] = []): SplitNode => ({
  title,
  content,
  parent_hint: null,
  knowledge_type: 'fact',
  children,
})
const titlesOf = (nodes: SplitNode[]): string[] =>
  nodes.flatMap((n) => [n.title, ...titlesOf(n.children ?? [])])
const fakeShape = (reply: string, calls: string[] = []): ChatFn =>
  (async (_cfg: unknown, messages: Array<{ content: unknown }>) => {
    calls.push(String((messages[1] as { content?: unknown })?.content ?? ''))
    return { content: reply, finish_reason: 'stop', truncated: false }
  }) as unknown as ChatFn

const clsNodes: SplitNode[] = [
  sn('网络分类维度（Classification Dimensions）', '计算机网络可以按多种标准划分，这些标准回答的是不同问题：'.repeat(4), [
    sn('按传输介质分类', '同轴、双绞线、光纤……'),
    sn('按传输技术分类', '广播式与点对点……'),
    sn('按使用者分类', '公用网与专用网……'),
    sn('按拓扑结构分类', '星形、总线、环形……'),
    sn('按覆盖范围分类', '广域、城域、局域……'),
  ]),
]
const clsShape = await shapeSectionTree({ title: '计算机网络的分类', guide: '本节从多个维度建立网络分类的框架……' }, clsNodes, {
  chat: fakeShape(
    '{"nodes":[{"fold":1},{"keep":2},{"keep":3},{"keep":4},{"keep":5},{"keep":6}],"container_note":"各种标准回答的是不同问题，同一种网络可同时属于多个类别。"}',
  ),
})
check(
  '21-1 折叠包装层后子节点直接上提',
  clsShape.nodes.length === 5 && clsShape.nodes[0]?.title === '按传输介质分类',
  clsShape.nodes.map((n) => n.title),
)
check('21-2 折叠掉的层记进 collapsed', clsShape.collapsed[0]?.includes('网络分类维度') === true, clsShape.collapsed)
check('21-3 折叠层的实质内容进 container_note', clsShape.note.includes('不同问题'), clsShape.note)
check('21-4 折叠后一个节点都没少', titlesOf(clsShape.nodes).length === 5, titlesOf(clsShape.nodes))

// 模型漏编号：宁可层级没变，也不能丢知识点
const missShape = await shapeSectionTree({ title: '计算机网络的分类' }, clsNodes, {
  chat: fakeShape('{"nodes":[{"fold":1},{"keep":2},{"keep":3}]}'),
})
check('21-5 漏掉的编号按原顺序补回顶层', JSON.stringify(titlesOf(missShape.nodes)) === JSON.stringify(titlesOf(clsNodes).slice(1)), titlesOf(missShape.nodes))
check('21-6 漏编号必须报出来', missShape.warnings.some((w) => w.includes('漏掉')), missShape.warnings)

// 重复引用：拿一棵扁平小树测，避免「补回漏项」把数字搅混。
// 必须是 6 个——needsShape 对 3 个扁平节点直接跳过，等于没测 apply
const dupNodes: SplitNode[] = ['甲', '乙', '丙', '丁', '戊', '己'].map((t) => sn(t))
const dupShape = await shapeSectionTree({ title: 'x' }, dupNodes, {
  chat: fakeShape('{"nodes":[{"keep":1},{"keep":1},{"keep":2},{"keep":3},{"keep":4},{"keep":5},{"keep":6}]}'),
})
check(
  '21-7 重复引用只留第一次',
  dupShape.nodes.map((n) => n.title).join('') === '甲乙丙丁戊己',
  dupShape.nodes.map((n) => n.title),
)
check('21-8 重复引用要报出来', dupShape.warnings.some((w) => w.includes('重复引用')), dupShape.warnings)

const oobShape = await shapeSectionTree({ title: '计算机网络的分类' }, clsNodes, {
  chat: fakeShape('{"nodes":[{"keep":1},{"keep":99}]}'),
})
check('21-9 越界编号被忽略而不是崩', oobShape.nodes.length === 1, oobShape.nodes.map((n) => n.title))
check('21-10 越界编号有 warning', oobShape.warnings.some((w) => w.includes('不存在')), oobShape.warnings)
check('21-11 越界时其余节点照样补回', titlesOf(oobShape.nodes).length === 6, titlesOf(oobShape.nodes))

// 单成员分组必须摊平。
// **不能只放一个分组**：整棵树只有一个顶层分组时，会被 21-17 那条「换名重造包装层」的规则
// 先摊平——两条判据就等价了，这条用例等于没测（实测 M111 因此不红）。
// 加一个同级的 keep，让单成员分组成为唯一的观察点。
const singleGroup = await shapeSectionTree({ title: '计算机网络的分类' }, clsNodes, {
  chat: fakeShape('{"nodes":[{"title":"分类方式","content":"导语","children":[{"keep":2}]},{"keep":3}]}'),
})
check(
  '21-12 只有一个成员的分组被摊平',
  singleGroup.nodes[0]?.title === '按传输介质分类' &&
    !singleGroup.nodes.some((n) => n.title === '分类方式') &&
    singleGroup.warnings.some((w) => w.includes('只有一个成员')),
  { n: singleGroup.nodes.map((n) => n.title), w: singleGroup.warnings },
)

// keep 覆盖整棵子树：保留一个带子节点的节点，它的子节点就不能再被当成「漏项」补到顶层
const keepSubtree = await shapeSectionTree({ title: '计算机网络的分类' }, clsNodes, {
  chat: fakeShape('{"nodes":[{"keep":1}]}'),
})
check(
  '21-39 keep 一个容器 = 它整棵子树都落地',
  keepSubtree.nodes.length === 1 && (keepSubtree.nodes[0]?.children?.length ?? 0) === 5 && keepSubtree.warnings.length === 0,
  { n: keepSubtree.nodes.map((n) => `${n.title}(${n.children?.length ?? 0})`), w: keepSubtree.warnings },
)

// 2.1.3 实测形态：模型把整节包进一个**与本节同名**的节点（提示词要求 fold 它，但常常不做），
// 同时又把子节点在分组里 keep 了一遍 → 那批引用全被判「重复引用」，结构等于没变。
const wrapNodes: SplitNode[] = [
  sn('编码与调制（Encoding and Modulation）', '把数据变成信号的过程分编码与调制两类，二者回答不同的问题。', [
    sn('数字基带编码', '', [sn('归零编码', 'RZ'), sn('非归零编码', 'NRZ')]),
    sn('模拟数据数字化（PCM）', '', [sn('采样', ''), sn('量化', '')]),
    sn('数字调制', '', [sn('幅移键控（ASK）', '')]),
  ]),
]
const wrapShape = await shapeSectionTree({ title: '2.1.3 编码与调制' }, wrapNodes, {
  chat: fakeShape('{"nodes":[{"keep":1}]}'),
})
check(
  '21-40 顶层只剩与本节同名的包装层 → 规则兜底折叠，子节点上提',
  wrapShape.nodes.map((n) => n.title).join('|') === '数字基带编码|模拟数据数字化（PCM）|数字调制',
  wrapShape.nodes.map((n) => n.title),
)
check('21-41 折叠后节点一个不少', titlesOf(wrapShape.nodes).length === titlesOf(wrapNodes).length - 1, titlesOf(wrapShape.nodes))
check(
  '21-42 包装层的正文并进容器正文（不静默丢）',
  wrapShape.note.includes('编码与调制两类'),
  wrapShape.note,
)
check('21-43 折叠要报出来', wrapShape.warnings.some((w) => w.includes('折叠这一层')), wrapShape.warnings)

// 对照组：包装层只是「像」本节主题但不同名 → 不能折（那是模型造的分组，另有规则管）
const otherWrap = await shapeSectionTree({ title: '2.1.3 编码与调制' }, [sn('编码方式概述', '正文', [sn('甲', ''), sn('乙', '')])], {
  chat: fakeShape('{"nodes":[{"keep":1}]}'),
})
check('21-44 不同名的包装层不折（避免误伤模型造的分组）', otherWrap.nodes.length === 1 && otherWrap.nodes[0]?.title === '编码方式概述', otherWrap.nodes.map((n) => n.title))

// 对照组：顶层不止一个节点时不折。
// 注意别拿 #3 当第二个 keep——它在 #1 的子树里，会被判「重复引用」，out 又变回 1 个。
const twoTop = await shapeSectionTree(
  { title: '2.3.1 中继器' },
  [sn('中继器（Repeater）', '正文', [sn('信号再生机制', ''), sn('网段扩展作用', '')]), sn('集线器', '')],
  { chat: fakeShape('{"nodes":[{"keep":1},{"keep":4}]}') },
)
check(
  '21-45 顶层不止一个节点时不折同名层',
  twoTop.nodes.map((n) => n.title).join('|') === '中继器（Repeater）|集线器',
  { n: twoTop.nodes.map((n) => n.title), w: twoTop.warnings },
)

// 1.1.6 实测形态：11 个指标平铺
const perfTitles = [
  '数据传输速率（Data Transfer Rate）',
  '网络带宽（Network Bandwidth）',
  '吞吐量（Throughput）',
  '发送时延（Transmission Delay）',
  '传播时延（Propagation Delay）',
  '处理时延（Processing Delay）',
  '排队时延（Queueing Delay）',
  '总时延（Total Delay）',
  '往返时延（Round-Trip Time, RTT）',
  '时延带宽积（Delay-Bandwidth Product）',
  '信道利用率（Channel Utilization）',
]
const perfNodes = perfTitles.map((t) => sn(t, `${t}的正文……`.repeat(6)))
const groupedShape = await shapeSectionTree({ title: '计算机网络的性能指标', guide: '本节先区分速率、带宽与吞吐量，再拆解时延……' }, perfNodes, {
  chat: fakeShape(
    JSON.stringify({
      nodes: [
        { title: '速率与容量', content: '描述信道能传多快、实际传了多少。', children: [{ keep: 1 }, { keep: 2 }, { keep: 3 }] },
        { title: '时延构成', content: '端到端时延由四段时间叠加而成。', children: [4, 5, 6, 7, 8, 9].map((keep) => ({ keep })) },
        { title: '综合指标', content: '把时延与带宽、利用率结合起来看。', children: [{ keep: 10 }, { keep: 11 }] },
      ],
    }),
  ),
})
check(
  '21-13 11 个平铺指标分成 3 组',
  groupedShape.nodes.length === 3 && groupedShape.nodes.map((n) => n.title).join('/') === '速率与容量/时延构成/综合指标',
  groupedShape.nodes.map((n) => n.title),
)
check('21-14 每组导语保留', groupedShape.nodes[1]?.content === '端到端时延由四段时间叠加而成。', groupedShape.nodes[1]?.content)
check('21-15 分组后 11 个指标一个不少', titlesOf(groupedShape.nodes).length === 11 + 3, titlesOf(groupedShape.nodes).length)
check('21-16 groups 报告分组名', groupedShape.groups.join('/') === '速率与容量/时延构成/综合指标', groupedShape.groups)

// 把「整节」包进一个组 = 换个名字重造包装层，必须摊平
const wrapAll = await shapeSectionTree({ title: '计算机网络的性能指标' }, perfNodes, {
  chat: fakeShape(JSON.stringify({ nodes: [{ title: '性能指标', content: 'x', children: perfTitles.map((_, i) => ({ keep: i + 1 })) }] })),
})
check('21-17 唯一顶层分组被摊平（不许换名重造包装层）', wrapAll.nodes.length === 11 && wrapAll.nodes.every((n) => !n.children?.length), wrapAll.nodes.length)
check('21-18 摊平后不再报告分组', wrapAll.groups.length === 0, wrapAll.groups)
check('21-19 摊平唯一的组要报出来', wrapAll.warnings.some((w) => w.includes('又包了一层')), wrapAll.warnings)

// 空分组、二层分组
// 编号是**全树前序**（#1 = 那层包装，它的 5 个子是 #2~#6），不是顶层下标
const emptyGroup = await shapeSectionTree({ title: '计算机网络的分类' }, clsNodes, {
  chat: fakeShape('{"nodes":[{"title":"空组","children":[]},{"fold":1},{"keep":2},{"keep":3},{"keep":4},{"keep":5},{"keep":6}]}'),
})
check(
  '21-20 空分组被丢弃',
  emptyGroup.nodes.length === 5 && emptyGroup.warnings.some((w) => w.includes('没有成员')),
  { n: emptyGroup.nodes.map((n) => n.title), w: emptyGroup.warnings },
)
// 外加一个顶层 keep，避免整棵树只有一个顶层分组而被「包装层」规则先摊平——
// 那条规则是 21-17 的事，这里只测「分组不许套两层」
const twoLayer = await shapeSectionTree({ title: '计算机网络的性能指标' }, perfNodes, {
  chat: fakeShape(
    JSON.stringify({
      nodes: [
        { title: '外层', content: 'a', children: [{ title: '内层', content: 'b', children: [{ keep: 1 }, { keep: 2 }] }, { keep: 3 }] },
        { keep: 4 },
      ],
    }),
  ),
})
check(
  '21-21 只允许一层分组：内层成员上提',
  twoLayer.nodes[0]?.title === '外层' &&
    (twoLayer.nodes[0]?.children?.length ?? 0) === 3 &&
    twoLayer.nodes[0]!.children!.every((c) => !c.children?.length) &&
    twoLayer.warnings.some((w) => w.includes('内层') && w.includes('上提')),
  { n: twoLayer.nodes.map((n) => `${n.title}:${n.children?.map((c) => c.title).join(',')}`), w: twoLayer.warnings },
)

// 折叠了内容却没承接进容器正文 → 必须报出来（否则就是静默丢解释）
// 正文要够长（>200 字）才触发抽检阈值，拿 clsNodes 那条短导语测不出来
const longWrapper: SplitNode[] = [
  sn(
    '网络分类维度（Classification Dimensions）',
    '计算机网络可以按多种标准划分，每一种标准回答的是不同问题：按传输介质看链路，按覆盖范围看规模，按拓扑看连接方式。'.repeat(5),
    [sn('按传输介质分类'), sn('按传输技术分类'), sn('按使用者分类')],
  ),
]
const lossy = await shapeSectionTree({ title: '计算机网络的分类' }, longWrapper, {
  chat: fakeShape('{"nodes":[{"fold":1},{"keep":2},{"keep":3},{"keep":4}]}'),
})
check('21-22 折叠内容没承接要报出来', lossy.warnings.some((w) => w.includes('承接')), lossy.warnings)

// 触发条件：结构本来就简单的时候不许白调模型
check('21-23 4 个平铺叶子不整形', needsShape([sn('a'), sn('b'), sn('c'), sn('d')]) === false, needsShape([sn('a'), sn('b'), sn('c'), sn('d')]))
check('21-24 6 个平铺叶子要整形', needsShape([sn('a'), sn('b'), sn('c'), sn('d'), sn('e'), sn('f')]) === true, true)
check('21-25 有嵌套就要整形（可能藏着包装层）', needsShape([sn('a', '', [sn('b')])]) === true, true)
let shapeCalls = 0
const skippedShape = await shapeSectionTree(
  { title: 'x' },
  [sn('a'), sn('b'), sn('c')],
  { chat: (async () => { shapeCalls++; throw new Error('不该被调用') }) as unknown as ChatFn },
)
check('21-26 简单结构直接跳过，不调模型', skippedShape.skipped && shapeCalls === 0, { skipped: skippedShape.skipped, shapeCalls })
const tooBig = Array.from({ length: SHAPE_MAX_NODES + 1 }, (_, i) => sn(`节点${i}`))
// 超上限必须**跳过**、而不是抛错：抛错也会让调用方降级，但那时已经白付了一次模型调用的输入费
let bigErr = ''
let bigShape: Awaited<ReturnType<typeof shapeSectionTree>> | null = null
try {
  bigShape = await shapeSectionTree({ title: 'x' }, tooBig, { chat: fakeShape('{}') })
} catch (e) {
  bigErr = (e as Error).message
}
check(
  '21-27 超过上限不整形并报 warning',
  bigErr === '' && bigShape?.skipped === true && bigShape.warnings.some((w) => w.includes('超过整形上限')),
  { err: bigErr, skipped: bigShape?.skipped, w: bigShape?.warnings },
)

// 坏输出一律显式失败，由调用方降级（静默返回空树 = 整节知识点消失）
async function shapeErr(raw: string, truncated = false): Promise<string> {
  try {
    await shapeSectionTree({ title: 'x' }, perfNodes, {
      chat: (async () => ({ content: raw, finish_reason: truncated ? 'length' : 'stop', truncated })) as unknown as ChatFn,
    })
    return '没有抛错'
  } catch (e) {
    return `${(e as { code?: string }).code ?? ''}:${(e as Error).message}`
  }
}
const badJson = await shapeErr('这不是 JSON')
check('21-28 坏 JSON 抛 LLM_BAD_JSON 并带原文片段', badJson.includes('LLM_BAD_JSON') && badJson.includes('这不是 JSON'), badJson)
const halfJson = await shapeErr('{"foo":1}')
check('21-29 缺 nodes 数组也判坏 JSON', halfJson.includes('LLM_BAD_JSON') && halfJson.includes('nodes'), halfJson)
const emptyOut = await shapeErr('   ')
check('21-30 空正文抛 LLM_EMPTY', emptyOut.includes('LLM_EMPTY'), emptyOut)
const truncatedOut = await shapeErr('{"nodes":[{"keep":1}]}', true)
check('21-31 截断抛 LLM_TRUNCATED（残树绝不能当成功）', truncatedOut.includes('LLM_TRUNCATED'), truncatedOut)

// 提示词里必须是编号引用，不能是「照抄标题」
const flat = flattenForPrompt(clsNodes)
check('21-32 编号是前序（父在子前）', flat.text.split('\n')[0]?.startsWith('1 ') === true && flat.text.includes('  2 ['), flat.text.split('\n').slice(0, 2))
check('21-33 编号能反查回原节点', flat.index.size === 6 && flat.index.get(2)?.title === '按传输介质分类', flat.index.size)
check('21-34 提要剥掉表格与强调符号', briefOf('| 功能 | 机制 |\n| --- | --- |') === '' || !briefOf('| 功能 | 机制 |').includes('|'), briefOf('| 功能 | 机制 |'))
check('21-35 长句提要截断', briefOf('甲'.repeat(200)).endsWith('…') && briefOf('甲'.repeat(200)).length <= 61, briefOf('甲'.repeat(200)).length)

// 折叠内容接进容器正文：导读与补充都不能丢
check('21-36 无导读时补充内容自己成为正文', withContainerNote(undefined, '补充') === '补充', withContainerNote(undefined, '补充'))
check('21-37 有导读时补充接在后面', withContainerNote('导读', '补充') === '导读\n\n补充', withContainerNote('导读', '补充'))
check('21-38 空补充不动导读', withContainerNote('导读', '  ') === '导读', withContainerNote('导读', '  '))

// ═══ §22 计划完整性：单节失败不许静默混进整章计划 + 单节补跑 ═══
//
// 现场（2026-10-29 第一章实跑）：1.2.3 那节 `fetch failed（UND_ERR_SOCKET）`，
// 计划照样存盘、照样能 `--apply`，库里于是「8 节新结构 + 1 节旧结构」。
// 日志里只有一行 warning，滚过去就没影了——而下次再跑，那 1 节因为正文都有内容
// 会被判成 conflict，谁也想不起来当初少的是什么。
{
  console.log('=== 22. 抽取失败必须显式拦下 + 单节补跑 ===')
  const dir22 = mkdtempSync(join(tmpdir(), 'akg-partial-'))
  const db22: DB = openDatabase(join(dir22, 'p.db'))
  try {
    const svc22 = new KnowledgeService(db22)
    const root22 = svc22.create({ title: '计算机网络', content: '根。' })
    const BODY22 =
      '计算机网络是把分布在不同地点、具有独立功能的多台计算机通过通信设备连接起来，实现资源共享的系统。'
    const doc22: ParsedDocument = {
      title: 'fixture',
      file_path: '',
      markdown: [
        '<!-- page 1 -->',
        '第1章计算机网络体系结构',
        '1.1计算机网络概述',
        BODY22,
        '1.1.1电路交换与分组交换',
        `${BODY22}分组交换把报文划分成更小的分组，逐跳转发。`,
        '1.1.2计算机网络的分类',
        `${BODY22}按覆盖范围可分为广域网、城域网、局域网。`,
        '1.1.3报文交换与存储转发',
        `${BODY22}报文交换以整份报文为单位存储转发，时延更大。`,
      ].join('\n'),
      pages: [{ page: 1, text: '', char_count: 0, images: 0, source: 'ocr' }],
      scan_pages: [],
      warnings: [],
      content_hash: 'fixture22',
    }

    /** 假模型：导读给一句话；「分类」那节模拟网络断；其余节返回两个原子点 */
    const nodesOf = (topic: string) =>
      JSON.stringify({
        children: [
          { title: `${topic}的建立过程`, content: '建立专用通路后再传数据。', knowledge_type: 'fact' },
          { title: `${topic}的开销`, content: '把报文切成更小的分组逐跳转发。', knowledge_type: 'fact' },
        ],
      })
    const chat22: ChatFn = async (_cfg, messages) => {
      const system = messages.find((m) => m.role === 'system')?.content ?? ''
      const user = messages.find((m) => m.role === 'user')?.content ?? ''
      const sys = typeof system === 'string' ? system : ''
      const usr = typeof user === 'string' ? user : ''
      const ok = (content: string) => ({ content, finish_reason: 'stop', truncated: false })
      if (sys.includes('导读')) return ok('这一节说明分组交换的来由与分类方式。')
      if (usr.includes('计算机网络的分类')) {
        throw new LLMError('LLM_REQUEST_FAILED', '请求失败：fetch failed（UND_ERR_SOCKET）', {})
      }
      return ok(nodesOf(usr.includes('存储转发') ? '报文交换' : '电路交换'))
    }

    const plan22 = await planUnifiedIngest(doc22, {
      db: db22,
      parentId: root22.knowledge_id,
      sourceName: 'fixture',
      maxLevel: 3,
      chat: chat22,
      containerGuides: true,
    })
    check('22-1 失败节记进 failed_sections（不只一条 warning）', plan22.failed_sections.length === 1, plan22.failed_sections)
    check(
      '22-2 失败项带节路径与错误码',
      plan22.failed_sections[0]?.path.includes('计算机网络的分类') === true &&
        plan22.failed_sections[0]?.code === 'LLM_REQUEST_FAILED',
      plan22.failed_sections[0],
    )
    check('22-3 stats 里能一眼看到失败节数', plan22.stats.sections_failed === 1, plan22.stats)
    check(
      '22-4 成功那节的节点照常在计划里',
      plan22.knowledge.items.some((i) => i.title.includes('电路交换')),
      plan22.knowledge.items.map((i) => i.title),
    )
    check(
      '22-4b 没选中的节这次也没抽（整章 3 节只跑了 2 节）',
      plan22.knowledge.items.some((i) => i.title.includes('报文交换')),
      plan22.knowledge.items.map((i) => i.title),
    )
    check(
      '22-5 失败那节没有节点进计划（结构会保持库里原样）',
      !plan22.knowledge.items.some((i) => i.path.includes('计算机网络的分类')),
      plan22.knowledge.items.map((i) => i.path),
    )
    const reason22 = incompletePlanReason(plan22)
    check(
      '22-6 计划不完整时给出拒绝理由（含节名与 --allow-partial 出口）',
      reason22 !== null && reason22.includes('计算机网络的分类') && reason22.includes('--allow-partial'),
      reason22,
    )

    // 单节补跑：只跑成功的那节 → 不再有失败节，理由为 null
    const plan22b = await planUnifiedIngest(doc22, {
      db: db22,
      parentId: root22.knowledge_id,
      sourceName: 'fixture',
      maxLevel: 3,
      chat: chat22,
      sections: ['1.1.1'],
      containerGuides: false,
    })
    check('22-7 单节补跑后不再有失败节', plan22b.failed_sections.length === 0 && incompletePlanReason(plan22b) === null, {
      failed: plan22b.failed_sections,
      reason: incompletePlanReason(plan22b),
    })
    // 关键：拿**会成功的那一节**（1.1.3）证明过滤生效。用失败节（1.1.2）证明不了——
    // 它本来就没节点，过滤掉和抽失败在计划里长得一模一样（第一版就栽在这）。
    check(
      '22-8 --section 只跑目标节：没选中的成功节也不进计划',
      plan22b.knowledge.items.some((i) => i.title.includes('电路交换')) &&
        !plan22b.knowledge.items.some((i) => i.title.includes('报文交换')),
      plan22b.knowledge.items.map((i) => i.title),
    )
    check(
      '22-9 --section 没匹配到要报错（不许静默返回空计划）',
      await (async () => {
        try {
          await planUnifiedIngest(doc22, {
            db: db22,
            parentId: root22.knowledge_id,
            sourceName: 'fixture',
            maxLevel: 3,
            chat: chat22,
            sections: ['9.9.9'],
            containerGuides: false,
          })
          return false
        } catch (e) {
          return (e as Error).message.includes('没匹配到')
        }
      })(),
      'no-throw',
    )
    check(
      '22-10 --section 传空串要报错（否则 includes(空) 恒真 = 整章静默重跑）',
      await (async () => {
        try {
          await planUnifiedIngest(doc22, {
            db: db22,
            parentId: root22.knowledge_id,
            sourceName: 'fixture',
            maxLevel: 3,
            chat: chat22,
            sections: ['  '],
            containerGuides: false,
          })
          return false
        } catch (e) {
          return (e as Error).message.includes('没有有效值')
        }
      })(),
      'no-throw',
    )

    // 剪树必须是浅拷贝：同一份 doc 会被多次计划复用，改原树会让下一次看到被剪过的树
    const fakeKids = [
      { title: 'A', children: [], body: 'a', label: '1.1.1' },
      { title: 'B', children: [], body: 'b', label: '1.1.2' },
    ] as unknown as Parameters<typeof pruneToSections>[0][number]['children']
    const fakeTree = [{ title: 'CH', children: fakeKids, body: '', label: '第1章' }] as unknown as Parameters<
      typeof pruneToSections
    >[0]
    const pruned = pruneToSections(fakeTree, new Set([fakeKids[0] as never]))
    check(
      '22-11 剪树只留目标叶子（祖先保留）',
      pruned.length === 1 && pruned[0]!.children.length === 1 && pruned[0]!.children[0]!.title === 'A',
      pruned.map((c) => `${c.title}:${c.children.map((k) => k.title).join(',')}`),
    )
    check('22-12 剪树不改原树（浅拷贝）', fakeTree[0]!.children.length === 2 && fakeKids.length === 2, fakeTree[0]!.children.length)
    await alignSuite()
    await alignIntegration()
  } finally {
    closeDatabase()
    try {
      rmSync(dir22, { recursive: true, force: true })
    } catch {
      /* Windows 上 sqlite 句柄可能还没释放 */
    }
  }
}

// §23 标题对齐：只改标题，不改正文；编号/清单/容器类型三道校验都得拦得住
async function alignSuite(): Promise<void> {
  console.log('§23 标题对齐：把「换了说法」的标题改回库里原标题')
  const mk = (title: string, content = '正文', children?: SplitNode[]): SplitNode =>
    ({ title, content, parent_hint: null, knowledge_type: 'fact', ...(children ? { children } : {}) }) as SplitNode

  const nodes = [
    mk('通信基础', '节导读', [
      mk('信息表示与传输单位', '分组导读', [mk('数据与信号'), mk('码元与信息量')]),
      mk('速率与带宽', '分组导读', [mk('码元传输速率'), mk('信息传输速率')]),
    ]),
  ]
  const existing = [
    { path: '物理层 / 通信基础', title: '通信基础', isContainer: true },
    { path: '物理层 / 通信基础 / 信息、信号与码元', title: '信息、信号与码元', isContainer: true },
    { path: '物理层 / 通信基础 / 信息、信号与码元 / 数据与信号（Data and Signal）', title: '数据与信号（Data and Signal）', isContainer: false },
    { path: '物理层 / 通信基础 / 信息、信号与码元 / 码元与信息量（Symbol and Information Amount）', title: '码元与信息量（Symbol and Information Amount）', isContainer: false },
    { path: '物理层 / 通信基础 / 速率与带宽', title: '速率与带宽', isContainer: true },
    { path: '物理层 / 通信基础 / 速率与带宽 / 码元速率与信息速率（Symbol Rate and Bit Rate）', title: '码元速率与信息速率（Symbol Rate and Bit Rate）', isContainer: false },
    { path: '物理层 / 通信基础 / 速率与带宽 / 带宽的双重含义（Bandwidth）', title: '带宽的双重含义（Bandwidth）', isContainer: false },
  ]

  // 编号是全树前序：1 通信基础 / 2 信息表示与传输单位 / 3 数据与信号 / 4 码元与信息量
  //                   5 速率与带宽 / 6 码元传输速率 / 7 信息传输速率
  const { text, index } = flattenForAlign(nodes)
  eq('23-1 前序编号覆盖全树（7 个节点）', index.size, 7)
  check('23-2 提示词里带容器标记（容器只能对容器）', text.includes('#1 通信基础 [容器 2]'), text)

  const fake = (content: string) => async () => ({ content, finish_reason: 'stop', truncated: false })

  // 容器换名 + 叶子换名；#3 只差英文括注（改不改都不影响匹配，白改还可能丢信息）→ 跳过
  const ok = await alignTitles(nodes, existing, {
    chat: fake(JSON.stringify({ renames: [
      { index: 2, title: '信息、信号与码元' },
      { index: 3, title: '数据与信号（Data and Signal）' },
      { index: 6, title: '码元速率与信息速率（Symbol Rate and Bit Rate）' },
    ] })) as never,
  })
  // #2 是容器（改名交给「子节点重合」判据）；#3 只差英文括注（改了也不影响匹配）→ 只剩 #6
  eq('23-3 通过校验的只有 1 条（容器与只差括注的都跳过）', ok.renames.length, 1)
  const applied = applyAlign(nodes, ok)
  eq('23-4 apply 计数', applied.applied, 1)
  eq('23-5 容器不靠模型改名（保持新树叫法）', applied.nodes[0]?.children?.[0]?.title, '信息表示与传输单位')
  eq('23-6 叶子改回旧名', applied.nodes[0]?.children?.[1]?.children?.[0]?.title, '码元速率与信息速率（Symbol Rate and Bit Rate）')
  eq('23-7 正文一个字没动', applied.nodes[0]?.children?.[0]?.content, '分组导读')
  check('23-8 不改入参（原树标题还在）', nodes[0]?.children?.[0]?.title === '信息表示与传输单位', nodes[0]?.children?.[0]?.title)

  // 编号不存在 / 标题不在清单 / 重复指认 / 容器对叶子
  const bad = await alignTitles(nodes, existing, {
    chat: fake(JSON.stringify({ renames: [
      { index: 99, title: '信息、信号与码元' },
      { index: 3, title: '库里没有的名字' },
      { index: 3, title: '速率与带宽' },
      { index: 3, title: '数据与信号（Data and Signal）' },
      { index: 6, title: '码元速率与信息速率（Symbol Rate and Bit Rate）' },
      // 同一旧标题被指认两次（两个叶子之间），只有「已用过」这道校验能拦
      { index: 7, title: '码元速率与信息速率（Symbol Rate and Bit Rate）' },
    ] })) as never,
  })
  eq('23-9 只留下合法的那一条', bad.renames.length, 1)
  check('23-10 编号越界要留警告', bad.warnings.some((w) => w.includes('#99')), bad.warnings)
  // 断言「不在库清单」这句判据本身，而不是那个名字——类型不匹配的警告里也会回显模型给的名字，
  // 拿名字当判据，这道校验坏了也不会红（M138 第一次就是这么骗过去的）。
  check('23-11 自造标题要留警告', bad.warnings.some((w) => w.includes('不在库清单')), bad.warnings)
  check('23-12 容器对叶子要拦（库里是叶子）', bad.warnings.some((w) => w.includes('不合并')), bad.warnings)

  // 非 JSON：不抛错，留痕
  const broken = await alignTitles(nodes, existing, { chat: fake('我觉得都差不多') as never })
  eq('23-13 非 JSON → 不对齐', broken.renames.length, 0)
  check('23-14 非 JSON 要留警告', broken.warnings.some((w) => w.includes('不是合法 JSON')), broken.warnings)

  // 库里空 → 不该调模型（首次录入白花一次调用）
  let called = 0
  const spy = async () => {
    called++
    return { content: '{"renames":[]}', finish_reason: 'stop', truncated: false }
  }
  const none = await alignTitles(nodes, [], { chat: spy as never })
  eq('23-15 库里没内容 → 不调模型', called, 0)
  eq('23-16 返回空计划', none.renames.length, 0)

  // 端到端：**叶子整名换掉**（`码元速率与信息速率`→`码元传输速率`）——字符串八竿子打不着、
  // 又没有子节点可当容器签名，合并器救不回来，只有标题对齐能救。
  const dir23 = mkdtempSync(join(tmpdir(), 'akg-align-'))
  const db23: DB = openDatabase(join(dir23, 'test.db'))
  try {
    const svc = new KnowledgeService(db23)
    const root23 = svc.create({ title: '物理层', content: '章导读' })
    const sec23 = svc.create({ title: '通信基础', content: '节导读', parent_id: root23.knowledge_id })
    const leaf23 = svc.create({ title: '码元速率与信息速率（Symbol Rate and Bit Rate）', content: '旧正文', parent_id: sec23.knowledge_id })
    const { KnowledgeMerger } = await import('../../packages/core/src/ingest/knowledge-merge.js')
    const nodes23 = [{ title: '通信基础', content: '节导读', children: [{ title: '码元传输速率（Symbol Rate）', content: '旧正文' }] }]
    const merger23 = new KnowledgeMerger(db23)
    const before23 = merger23.plan(root23.knowledge_id, nodes23)
    check(
      '23-17 不对齐时：叶子被判新建（复现问题）',
      before23.items.some((i) => i.action === 'create' && i.title.startsWith('码元传输速率')),
      before23.items.map((i) => `${i.action}:${i.title}`),
    )
    const ap23 = await alignTitles(nodes23, [{ path: '物理层 / 通信基础 / 码元速率与信息速率（Symbol Rate and Bit Rate）', title: '码元速率与信息速率（Symbol Rate and Bit Rate）', isContainer: false }], {
      chat: fake(JSON.stringify({ renames: [{ index: 2, title: '码元速率与信息速率（Symbol Rate and Bit Rate）' }] })) as never,
    })
    const aligned23 = applyAlign(nodes23, ap23).nodes
    const after23 = merger23.plan(root23.knowledge_id, aligned23)
    // 对齐后同父同名、正文也一致 → unchanged（不是 create，也不是「改挂」）
    check(
      '23-18 对齐后：认出是同一个节点，不再新建',
      after23.items.some((i) => i.knowledge_id === leaf23.knowledge_id) &&
        !after23.items.some((i) => i.action === 'create'),
      after23.items.map((i) => `${i.action}:${i.title}`),
    )
  } finally {
    closeDatabase()
    try {
      rmSync(dir23, { recursive: true, force: true })
    } catch {
      /* Windows 上 sqlite 句柄可能还没释放 */
    }
  }
}


// §24 接线：planUnifiedIngest 要在「库里已有内容」时先对齐再合并（不是只在单测里能用）
async function alignIntegration(): Promise<void> {
  console.log('§24 标题对齐接进录入流水线（库里已有这一章才触发）')
  const BODY24 =
    '计算机网络是把分布在不同地点、具有独立功能的多台计算机通过通信设备连接起来，实现资源共享的系统。'
  const dir24 = mkdtempSync(join(tmpdir(), 'akg-align-int-'))
  const db24: DB = openDatabase(join(dir24, 'i.db'))
  try {
    const svc24 = new KnowledgeService(db24)
    const root24 = svc24.create({ title: '计算机网络', content: '根。' })
    const ch24 = svc24.create({ title: '物理层', content: '章导读', parent_id: root24.knowledge_id })
    const sec24 = svc24.create({ title: '通信基础', content: '节导读', parent_id: ch24.knowledge_id })
    const oldLeaf = svc24.create({
      title: '码元速率与信息速率（Symbol Rate and Bit Rate）',
      content: '码元速率是每秒传输的码元数，信息速率是每秒传输的比特数。',
      parent_id: sec24.knowledge_id,
    })

    const doc24: ParsedDocument = {
      title: 'fixture',
      file_path: '',
      markdown: [
        '<!-- page 1 -->',
        '第2章物理层',
        '2.1通信基础',
        `${BODY24}码元速率与信息速率是两个不同的概念，前者按码元计，后者按比特计。`,
      ].join('\n'),
      pages: [{ page: 1, text: '', char_count: 0, images: 0, source: 'ocr' }],
      scan_pages: [],
      warnings: [],
      content_hash: 'fixture24',
    }

    // 拆解只给一个原子点，标题故意换了个说法（第二轮提取就是这样）
    const chat24: ChatFn = async (_cfg, messages) => {
      const system = messages.find((m) => m.role === 'system')?.content ?? ''
      const sys = typeof system === 'string' ? system : ''
      const ok = (content: string) => ({ content, finish_reason: 'stop', truncated: false })
      if (sys.includes('导读')) return ok('这一节讲码元速率与信息速率的区别。')
      if (sys.includes('你在校对')) {
        return ok(JSON.stringify({ renames: [{ index: 3, title: '码元速率与信息速率（Symbol Rate and Bit Rate）' }] }))
      }
      return ok(
        JSON.stringify({
          children: [
            { title: '码元传输速率（Symbol Rate）', content: '每秒传输的码元个数。', knowledge_type: 'fact' },
          ],
        }),
      )
    }

    const on24 = await planUnifiedIngest(doc24, {
      db: db24,
      parentId: root24.knowledge_id,
      sourceName: 'fixture',
      maxLevel: 3,
      chat: chat24,
      containerGuides: true,
    })
    eq('24-1 对齐计数写进 stats', on24.stats.aligned, 1)
    const leaf24 = on24.knowledge.items.find((i) => i.knowledge_id === oldLeaf.knowledge_id)
    check('24-2 认出是库里那个叶子（不是新建）', leaf24 !== undefined, on24.knowledge.items.map((i) => `${i.action}:${i.title}`))
    eq('24-3 因此没有多建一个', on24.knowledge.counts.create, 0)

    // 关掉对齐就回到「换个说法 = 新节点」，证明 24-2 不是别的原因蒙对的
    const off24 = await planUnifiedIngest(doc24, {
      db: db24,
      parentId: root24.knowledge_id,
      sourceName: 'fixture',
      maxLevel: 3,
      chat: chat24,
      containerGuides: true,
      align: false,
    })
    eq('24-4 --no-align → 同一个节点被判新建', off24.knowledge.counts.create, 1)
    eq('24-5 --no-align 时不做对齐调用', off24.stats.aligned, 0)
  } finally {
    closeDatabase()
    try {
      rmSync(dir24, { recursive: true, force: true })
    } catch {
      /* Windows 上 sqlite 句柄可能还没释放 */
    }
  }
}

// ---------------------------------------------------------------------------
// 25. 单块抽题失败：不拖垮整组、必须记账
//
// 实测：初中资料 g1 的第 4 块连撞两次 180s 超时后直接 throw，前 3 块白跑、一题没写进库。
// 现在块级兜底继续跑后面的块，但「这批不完整」要显式记进 stats / issues。
// ---------------------------------------------------------------------------
const failSegs = [1, 2, 3].map((i) => ({
  index: i - 1,
  kind: 'question' as const,
  label: `块${i}`,
  page_from: 1,
  page_to: 1,
  text: `【试题原文】\n${i}. 求${['三角形面积', '圆的周长', '立方体体积'][i - 1]}，请写出完整计算过程与结果。`,
}))
let failCall = 0
const seenTimeouts: Array<number | undefined> = []
const fakeFailOne: ChatFn = async (_c, _m, o) => {
  seenTimeouts.push(o?.timeoutMs)
  failCall++
  if (failCall === 2) throw new Error('模拟这块超时')
  const i = failCall === 1 ? 1 : 3
  const content = `${i}. 求${['三角形面积', '圆的周长', '立方体体积'][i - 1]}，请写出完整计算过程与结果。`
  return {
    content: JSON.stringify({ questions: [{ content, type: 'short', answer: '', answer_origin: 'missing' }] }),
    finish_reason: 'stop',
    truncated: false,
  }
}
const failedRes = await extractQuestions(failSegs, { chat: fakeFailOne, cfg: FAKE_CFG, batchSize: 1 })
// 变异：catch 里改成 throw（退回「一块失败整组崩」）→ 25-1 红
check('25-1 失败块不拖垮整组', failedRes.questions.length === 2, failedRes.questions.length)
// 变异：failed_blocks 恒为 0（不记账）→ 25-2 红
check('25-2 失败块要计数', failedRes.stats.failed_blocks === 1, failedRes.stats.failed_blocks)
check(
  '25-3 issues 点名是哪一块',
  failedRes.issues.some((i) => i.kind === 'parse_failed' && i.detail.includes('第 2')),
  failedRes.issues,
)
check('25-4 成功调用仍记账', failedRes.stats.llm_calls === 2, failedRes.stats.llm_calls)
// 变异：抽题沿用客户端默认 180s → 25-5 红（这端点实测 110–300s）
check('25-5 抽题超时显式给 300s', seenTimeouts.every((t) => t === 300_000), seenTimeouts)

// ---- 26. L0 兜底：MuPDF 的 xref 警告会混进 stdout，不能整串 parse ----
const noisyStdout = [
  'MuPDF error: format error: cannot find object in xref (1974 0 R)',
  '',
  'MuPDF error: format error: cannot find object in xref (3471 0 R)',
  JSON.stringify({ engine: 'pymupdf/1.28.2', pages: [{ page: 1, text: '第一章 绪论' }] }),
].join('\n')
// 变异：改成 JSON.parse(stdout) → 26-1 红（实测王道 371 页就这么整本判成扫描件）
check('26-1 侧车 stdout 带警告仍能取回文本', parseNativeTextStdout(noisyStdout)?.pages?.[0]?.text === '第一章 绪论', parseNativeTextStdout(noisyStdout))
check('26-2 侧车自己报的 error 也要读出来', parseNativeTextStdout('{"error":"no pymupdf"}')?.error === 'no pymupdf')
check('26-3 只有警告时返回 null', parseNativeTextStdout('MuPDF error: x\nMuPDF error: y') === null)
check(
  '26-4 末行残缺要继续往前找 JSON',
  parseNativeTextStdout('{"pages":[{"page":1,"text":"好"}]}\n{broken')?.pages?.[0]?.text === '好',
)

// ---- 27. 页眉判据：不硬编码书名、书眉与相邻页码一起剥、不误删正文数字 ----
check('27-1 王道「第N章」书眉认得出', isRunningHeaderLine('第1章 计算机系统概述'), true)
check('27-2 计网「20xx年…」书眉认得出', isRunningHeaderLine('102027年计算机网络考研复习指导'), true)
// 变异：把正则改回写死「计算机网络」→ 27-3 红
check('27-3 换一本教材也认得出（不再硬编码书名）', isRunningHeaderLine('2027年操作系统考研复习指导'), true)
check('27-4 独立页码行', isPageNumberLine('5'), true)
check('27-5 规则里不含硬编码书名', !RUNNING_HEADER_RES.some((re) => re.source.includes('计算机网络')))
const wangdaoHead = '第1章 计算机系统概述\n5\n1.1 操作系统的基本概念\n正文中间的数据：\n42\n结束。'
const cleanedHead = stripPageChrome(wangdaoHead)
// 变异：不删书眉相邻的页码 → 27-6 红（页码会被 joinHardWraps 粘进正文）
check(
  '27-6 书眉与相邻页码一起剥掉',
  !cleanedHead.includes('计算机系统概述') && !cleanedHead.startsWith('5\n'),
  cleanedHead,
)
check('27-7 正文中间的独立数字必须保留', cleanedHead.includes('42'), cleanedHead)
const sheet27 = parseSheet(
  '第1章 计算机系统概述\n5\n一、单项选择题\n01. 题一。\n2027年操作系统考研复习指导\n6\n02. 题二。',
)
check('27-8 parseSheet 剥掉新形态书眉', sheet27.header_lines === 4, sheet27.header_lines)
check('27-9 剥完题号仍连续', sheet27.groups[0]?.questions.map((q) => q.no).join(',') === '01,02')

// ---------------------------------------------------------------- 28. 清洗产物（md）直接导入
// 这条链路的入口是 `vision-clean` 产出的 .md：标题带 `#`、每页有 `<!-- page N -->`。
// `buildOutline` 的标题判据是**行首**匹配编号，`#` 一挡就整本「一章都认不出来」
// （实测：`--chapter 第3章` 报「没匹配到任何章，可选：」）。所以剥标记必须在解析层做，
// 而不是让每个下游各自记得剥。
console.log('\n=== 28. 清洗产物（md）直接导入 ===')
{
  const mdDir = mkdtempSync(join(tmpdir(), 'akg-md-'))
  try {
    const mdPath = join(mdDir, 'ch3.clean.md')
    writeFileSync(
      mdPath,
      [
        '<!-- 视觉清洗产物 v2 · source=x.pdf · model=m · dpi=200 -->',
        '<!-- page 63 -->',
        '# 第3章 数据链路层',
        '',
        '**【考纲内容】**',
        '',
        '（一）数据链路层的功能',
        '',
        '## 3.1 数据链路层的功能',
        '',
        '数据链路层在物理层提供的服务基础上向网络层提供服务，负责把比特流组织成帧并加上校验。',
        '',
        '## 3.1.1 数据链路层所处的地位',
        '',
        '链路是从一个节点到相邻节点的一段物理线路，数据链路是在其上添加协议软硬件后的逻辑通道。',
      ].join('\n'),
      'utf8',
    )
    const doc = await parseFile(mdPath, { useCache: false })
    // 变异：parsePlain 不剥 Markdown → 28-1/28-3 红
    check('28-1 md 标题的 # 被剥掉', doc.markdown.includes('\n第3章 数据链路层'), doc.markdown.slice(0, 40))
    eq('28-2 解析结果带 plain_version', doc.plain_version, 2)
    const tree28 = buildOutline(doc)
    eq('28-3 清洗 md 能建出章', tree28.length, 1)
    eq('28-4 章下的节挂对了', tree28[0]?.children.length, 1)
    check('28-5 节正文没被 markdown 标记污染', !(tree28[0]?.children[0]?.body ?? '').includes('#'), tree28[0]?.children[0]?.body?.slice(0, 30))
  } finally {
    rmSync(mdDir, { recursive: true, force: true })
  }
}

// ===== LLM 切分主路径（sheet-llm）：题号不再是身份 =====
//
// 真实事故（第4章 4.2 节）：OCR 把「10.」读成「30.」，超出 maxSkip 被当续行，
// 整道题并进上一题 → 习题侧 69 道、答案侧 72 道，08/10/18 三条答案成孤儿。
// 协议是「模型抄锚点，程序搜位置」——第一版让模型直接给字符偏移，实测区间全错位。
async function testSheetLlm() {
  const ex =
    '09. 某一个 IP 分组的片偏移字段值为 100，则数据部分从第（）字节开始。\nA. 100B. 101C. 800D. 801\n' +
    '30. 下列关于 IP 分组分片基本方法的描述中，错误的是（）。\nA. 分片必须按 8 字节对齐B. 每片都有首部\n' +
    '11. 某 IP 分组的片偏移字段值为 100，其数据部分长度可能是（）。\nA. 400B. 800'
  const an =
    '9. B解析：片偏移以 8 字节为单位。\n10. D解析：分片偏移必须是 8 的倍数。\n11. A解析：偏移 100 即第 800 字节。'

  // 模型只抄锚点。题号被 OCR 读成 30 也一样照抄，程序照样能按内容切出来。
  const stub = async (): Promise<{ content: string }> => ({
    content: JSON.stringify({
      groups: [
        {
          title: '一、单项选择题',
          kind: 'choice',
          questions: [
            { stem_anchor: '09. 某一个 IP 分组的片偏移字段值为 100', answer_anchor: '9. B解析', type: 'choice', no: '09' },
            { stem_anchor: '30. 下列关于 IP 分组分片基本方法的描述中', answer_anchor: '10. D解析', type: 'choice', no: '30' },
            { stem_anchor: '11. 某 IP 分组的片偏移字段值为 100', answer_anchor: '11. A解析', type: 'choice', no: '11' },
          ],
        },
      ],
    }),
  })

  const cut = await cutSheetWithLlm(ex, an, { chat: stub as unknown as ChatFn, noCache: true, sourceDetail: 'test' })
  eq('30-1 题号错乱(30 for 10)仍切出 3 道题', cut?.questionCount, 3)
  eq('30-2 三题都配上答案', cut?.answerCount, 3)
  // 变异：locate 不按游标单调前进、或区间按锚点长度而非相邻锚点切 → 30-3 红
  check(
    '30-3 题干取自原文：第2题从自己的题号起、不含前一题的选项',
    cut?.questions[1]?.content.startsWith('下列关于 IP 分组分片基本方法的描述中') === true,
    JSON.stringify(cut?.questions[1]?.content?.slice(0, 60)),
  )
  check('30-4 题号仅作展示保留', cut?.questions[1]?.no === '30', String(cut?.questions[1]?.no))
  check(
    '30-5 第1题不把第2题的题干吞进来',
    cut?.questions[0]?.content?.includes('下列关于 IP 分组分片') !== true,
    JSON.stringify(cut?.questions[0]?.content?.slice(-40)),
  )

  // 锚点在原文里搜不到 → 丢弃并计数，绝不拿模型文本顶上
  const ghost = async (): Promise<{ content: string }> => ({
    content: JSON.stringify({
      groups: [
        {
          title: '',
          kind: 'choice',
          questions: [
            { stem_anchor: '这段文字在原文里根本不存在啊', answer_anchor: null, type: 'choice', no: '1' },
            { stem_anchor: '09. 某一个 IP 分组的片偏移字段值为 100', answer_anchor: null, type: 'choice', no: '2' },
          ],
        },
      ],
    }),
  })
  const cut2 = await cutSheetWithLlm(ex, '', { chat: ghost as unknown as ChatFn, noCache: true })
  eq('30-6 锚点找不到的题被丢弃', cut2?.questionCount, 1)
  eq('30-7 丢弃数被计数', cut2?.dropped, 1)

  // 白空格被模型改动（换行→空格）时仍应定位成功
  const wsStub = async (): Promise<{ content: string }> => ({
    content: JSON.stringify({
      groups: [{ title: '', kind: 'choice', questions: [{ stem_anchor: '30. 下列关于 IP 分组分片基本方法的描述中', answer_anchor: null, type: 'choice', no: '1' }] }],
    }),
  })
  const cut3 = await cutSheetWithLlm(ex, '', { chat: wsStub as unknown as ChatFn, noCache: true })
  eq('30-8 空白差异不影响锚点定位', cut3?.questionCount, 1)

  // 有答案节却一条都没配上 → 降级，让正则接手
  const noAns = async (): Promise<{ content: string }> => ({
    content: JSON.stringify({
      groups: [{ title: '', kind: 'choice', questions: [{ stem_anchor: '09. 某一个 IP 分组的片偏移字段值为 100', answer_anchor: null, type: 'choice', no: '1' }] }],
    }),
  })
  check('30-9 有答案节却一条都没配上时降级（返回 null）', (await cutSheetWithLlm(ex, an, { chat: noAns as unknown as ChatFn, noCache: true })) === null)

  // 缓存：同一对文本必须得到同一结果，重跑不会把老题当新增
  const cache = new Map()
  let calls = 0
  const counting = async (): Promise<{ content: string }> => {
    calls++
    return stub()
  }
  const c1 = await cutSheetWithLlm(ex, an, { chat: counting as unknown as ChatFn, cache: cache as never })
  const c2 = await cutSheetWithLlm(ex, an, { chat: counting as unknown as ChatFn, cache: cache as never })
  eq('30-10 第二次命中缓存，只调一次模型', calls, 1)
  check(
    '30-11 缓存命中结果一致',
    c1?.questionCount === c2?.questionCount && c2?.cached === true,
    JSON.stringify({ a: c1?.questionCount, b: c2?.questionCount, cached: c2?.cached }),
  )

  // 30-12/13：模型「抄错答案字母」时必须靠题号救回。
  // 真实失效（2026-11-20 操作系统第2章）：原文答案节是 `43. D`，
  // 模型给的锚点却是 `43. A` —— 它没照抄，而是按自己的计算填了它认为的答案。
  // 整串锚点永远搜不到，但题号那半截是对的，答案节里 `43.` 唯一。
  const wrongLetter = async (): Promise<{ content: string }> => ({
    content: JSON.stringify({
      groups: [
        {
          title: '一、单项选择题',
          kind: 'choice',
          questions: [
            // 原文 09 的答案是 `9. B解析：…`，模型硬说成 `9. Z`（Z 在原文根本不出现）
            { stem_anchor: '09. 某一个 IP 分组的片偏移字段值为 100', answer_anchor: '9. Z', type: 'choice', no: '09' },
          ],
        },
      ],
    }),
  })
  const cut4 = await cutSheetWithLlm(ex, an, { chat: wrongLetter as unknown as ChatFn, noCache: true })
  // 变异：去掉「只问题号」兜底 → 这里会变成 0 条答案，30-12 红
  eq('30-12 锚点答案字母抄错时，靠题号救回该答案', cut4?.answerCount, 1)
  check(
    '30-13 救回的是原文内容（B解析），不是模型声称的 A',
    (cut4?.questions[0]?.answer ?? '').includes('片偏移') === true,
    JSON.stringify(cut4?.questions[0]?.answer?.slice(0, 30)),
  )
  check('30-14 救回行为被如实计数', (cut4?.ansRecoveredByNo ?? 0) === 1, String(cut4?.ansRecoveredByNo))
}

await testSheetLlm()

// ══════════════════════════════════════════════════════════
// 31. 视觉清洗的产物校验与去重
// ══════════════════════════════════════════════════════════
async function testVisionGuards(): Promise<void> {
  const { dedupeParagraphs, assertPageCoverage, collapseSymbolNoise } = await import(
    '../../packages/core/src/ingest/vision-clean.js'
  )

  // --- 整段去重 ---
  const long = '进程调度是操作系统中最核心的功能之一它决定了下一次该让哪个进程占用CPU这是一段足够长的正文'
  const dup = `${long}\n\n另一段不同的正文内容这里也要足够长才能参与判重否则会被当作短段落保留下来\n\n${long}`
  const r1 = dedupeParagraphs(dup)
  eq('31-1 整段重复被去掉一个', r1.removedBlocks, 1)
  check('31-2 保留第一次出现的位置', r1.text.startsWith(long), r1.text.slice(0, 20))
  check('31-3 重复内容只留一份', r1.text.split(long).length === 2)

  // 短段落不参与判重：选项 A/B/C/D、公式重复出现是正常的
  const short = 'A. 提高效率\n\nA. 提高效率\n\nA. 提高效率'
  const r2 = dedupeParagraphs(short)
  eq('31-4 短段落（选项）重复不被删', r2.removedBlocks, 0)

  // 空白差异视为同一段（真实页至少三段，少于三段函数直接返回，故这里凑三段）
  const other = '中间夹一段完全无关的正文用来满足至少三段的判重前提否则函数会直接返回不做处理'
  const ws = `${long}\n\n${other}\n\n${long.replace(/核心/, ' 核心 ')}`
  const r3 = dedupeParagraphs(ws)
  eq('31-5 空白差异仍判为重复', r3.removedBlocks, 1)

  // 正常页不应被动到
  const cleanPage = `${long}\n\n第三段也是完全不同的内容同样需要足够长度才不会被当成短段落`
  const r4 = dedupeParagraphs(cleanPage)
  eq('31-6 无重复页原样返回', r4.removedBlocks, 0)
  eq('31-7 无重复页字符数不变', r4.text.length, cleanPage.length)

  // 表格内重复行不能删（真实事故：p50 表格页被削掉一半）
  const tableBlock = [
    '| 状态 | 说明 |',
    '| --- | --- |',
    '| 运行态 | 占用 CPU 正在执行，这是很长的一段说明文字用于满足长度阈值 |',
    '| 就绪态 | 占用 CPU 正在执行，这是很长的一段说明文字用于满足长度阈值 |',
    '| 阻塞态 | 占用 CPU 正在执行，这是很长的一段说明文字用于满足长度阈值 |',
  ].join('\n')
  const tb = dedupeParagraphs(`${tableBlock}\n\n正文段落在表格之后需要足够长度才会参与判重处理`)
  eq('31-7b 表格内重复行不被删', tb.removedBlocks, 0)

  // 代码块同理
  const codeBlock = '```\nwhile(1){\n  x = x + 1;\n}\n```\n\n' + 'y'.repeat(60) + '\n\n' + 'y'.repeat(60)
  const cb = dedupeParagraphs(codeBlock)
  eq('31-7c 代码块不参与判重', cb.removedBlocks, 1) // 只删后面重复的正文段

  // 重复出现时保留**后写的那一份**，不是草稿
  // 真实事故：p50 先写残稿（带自我说明）再写完整版，旧实现保留残稿、删掉完整版
  // 用完全相同的正文，但第二份前面带一句模型独白，靠独白位置区分是谁被留下
  const shared =
    '进程标识信息用于唯一标识一个进程及其归属关系，进程是系统分配的唯一编号，父进程标识给出其家族关系，用户标识用于权限控制'
  const twoPass =
    `${shared}\n\n` +
    '中间其他内容段落用于隔开两遍重写这件事需要足够长度才会参与判重\n\n' +
    `（注意表格可能需要调整换行）\n\n${shared}`
  const tp = dedupeParagraphs(twoPass)
  eq('31-7d 两遍重写只保留一份', tp.removedBlocks, 1)
  check('31-7f 正文本身被保留下来', tp.text.includes(shared))
  check('31-7g 只保留一份正文（不重复出现）', tp.text.split(shared).length === 2)

  // --- 覆盖率校验 ---
  const throws = (fn: () => void): boolean => {
    try {
      fn()
      return false
    } catch {
      return true
    }
  }

  // 真实事故复刻：p207 原文 1348 字符，产物 91 字符
  check(
    '31-8 产物只有原文 7% 时判失败（复刻 p207 事故）',
    throws(() => assertPageCoverage('x'.repeat(91), 207, 'y'.repeat(1348))),
  )
  // 健康页不应误杀
  check(
    '31-9 正常覆盖（90%）通过',
    !throws(() => assertPageCoverage('x'.repeat(900), 100, 'y'.repeat(1000))),
  )
  // 产物比原文长是正常的（模型会展开代码和表格）
  check(
    '31-10 产物比原文长也通过',
    !throws(() => assertPageCoverage('x'.repeat(2000), 100, 'y'.repeat(1000))),
  )
  // 图片为主的页：文本层只有几十字符，不能用比例卡
  check(
    '31-11 原文过短（图片页）时不套用比例判据',
    !throws(() => assertPageCoverage('x'.repeat(200), 50, 'y'.repeat(80))),
  )
  check('31-12 绝对过少仍被拦下', throws(() => assertPageCoverage('x'.repeat(30), 100, '')))
  check(
    '31-13 把提示语抄回来会被拦下',
    throws(() => assertPageCoverage('没有可用文本层，全部内容请从图片读取'.repeat(5), 1, '')),
  )

  // --- 符号噪声（复刻 p305：2185 行纯箭头）---
  const arrows = '这是图前的正文段落内容足够长才会被保留下来作为判断依据\n\n' + '→\n'.repeat(30) + '这是图后的正文'
  const sn = collapseSymbolNoise(arrows)
  check('31-19 连续符号行被压成一行占位符', sn.collapsed === 30, String(sn.collapsed))
  check('31-20 占位符注明此处有图', sn.text.includes('图表'))
  check('31-21 图前正文保留', sn.text.includes('图前的正文段落'))
  check('31-22 图后正文保留', sn.text.includes('图后的正文'))

  // 零散符号行（有效表格边框）不能被误伤
  const scattered = '正文一\n\n→\n\n正文二\n\n|\n\n正文三'
  const sn2 = collapseSymbolNoise(scattered)
  eq('31-23 不足 3 行的符号不压', sn2.collapsed, 0)
  eq('31-24 零散符号页原样返回', sn2.text, scattered)

  // --- 目录行不能进大纲 ---
  const { extractOutlineEntries } = await import('../../packages/core/src/ingest/vision-clean.js')
  // 真实目录页的样子：带编号 + 引导点线 + 页码
  const tocPage = [
    '2.1 进程与线程············7',
    '2.1.1 进程的概念············8',
    '第2章 进程与线程············6',
  ].join('\n')
  eq('31-25 目录行不进大纲', extractOutlineEntries(tocPage, 7).length, 0)

  // 正文里的真标题必须照常收进来
  const realPage = ['## 2.1 进程与线程', '### 2.1.1 进程的概念', '第三章 内存管理'].join('\n')
  const real = extractOutlineEntries(realPage, 50)
  eq('31-26 真标题正常收录', real.length, 3)
  eq('31-27 页码记为所在页而非目录页', real[0]!.page, 50)
  eq('31-28 两级编号判为 2 级', real[0]!.level, 2)
  eq('31-29 三级编号判为 3 级', real[1]!.level, 3)
  // 正文里引用章节名，不能当成章标题（真实事故：前言页把第3章标成 p9）
  const prose = '本书共分 6 章，第 3 章内存管理、第 4 章文件管理、第 5 章输入输出管理，内容循序渐进。'
  eq('31-31 正文提及章节名不算章标题', extractOutlineEntries(prose, 9).length, 0)

  // 真章标题（独占一行）仍要收
  eq('31-32 独占一行的章标题正常收录', extractOutlineEntries('# 第3章 内存管理', 188).length, 1)
  eq('31-33 中文数字章号也认', extractOutlineEntries('第三章 内存管理', 188).length, 1)

  // 章名与标题分两行（真实排版：第 1 章首页）
  const twoLine = '# 第 1 章\n\n计算机系统概述\n\n【考纲内容】'
  const tl = extractOutlineEntries(twoLine, 12)
  eq('31-33b 章号独占一行时也能抽出标题', tl.length, 1)
  eq('31-33c 标题取自下一行', tl[0]!.title, '计算机系统概述')

  // --- 页眉页脚剥离 ---
  const { stripRunningHeaders } = await import('../../packages/core/src/ingest/vision-clean.js')
  const withHeader = '## 第2章 进程与线程 62\n\n正文第一段\n\n正文第二段'
  const sh = stripRunningHeaders(withHeader)
  /**
   * 带章名的页眉**不再由正则剥离**（CLEAN_VERSION 9 起）。
   *
   * 页眉形态因书而异，正则只能覆盖当下这本，换材料就失效，还容易误伤真章标题
   * （实测剥掉过第 1 章首页的大号标题）。语义判断交给 LLM——prompt 规则 2
   * 已明确要求它按「位于页首/页尾且像书眉」自行辨认。
   *
   * 所以这里断言的是「正则**不碰**它」，而不是「正则剥掉它」。
   */
  check('31-34 带章名的页眉交给 LLM，正则不越权', sh.includes('第2章'), sh.slice(0, 30))
  check('31-35 纯页码仍由正则兜底（通用形态）', !stripRunningHeaders('62\n\n正文').includes('62'))
  check('31-36 正文段落完整保留', sh.includes('正文第一段') && sh.includes('正文第二段'))

  // 真章标题页（没有页码伴随）绝不能被当页眉剥掉
  // 真实事故：第1章首页的大号标题正好在页首，被误剥后整本书没有第1章
  const chapterStart = '# 第 1 章\n\n计算机系统概述\n\n【考纲内容】\n\n（一）操作系统的基本概念'
  const cs = stripRunningHeaders(chapterStart)
  check('31-36b 真章标题不被误剥', cs.includes('第 1 章'), cs.slice(0, 30))
  check('31-36c 章名与标题都保留', cs.includes('计算机系统概述'))

  // 真实事故复刻：第1章首页含空行，旧实现把 3420 字符削到 771（丢 78%）
  const chapterPage = [
    '# 第 1 章',
    '',
    '计算机系统概述',
    '',
    '【考纲内容】',
    '（一）操作系统的基本概念',
    '（二）操作系统的发展历程',
    '（三）程序运行环境',
    'CPU 运行模式：内核模式与用户模式；中断和异常的处理；系统调用；',
    '程序的链接与装入；程序运行时内存映像与地址空间',
    '（四）操作系统结构',
    '分层、模块化、宏内核、微内核、外核',
    '（五）操作系统引导',
    '（六）虚拟机',
  ].join('\n')
  const cp = stripRunningHeaders(chapterPage)
  check('31-36d 含空行的章首页不被误剥（第1章事故）', cp.includes('第 1 章'), `len=${cp.length}`)
  check('31-36e 章首页正文完整保留', cp.includes('（六）虚拟机'))
  eq('31-36f 章首页字符数不减', cp.length, chapterPage.length)

  // 页脚
  const withFooter = '正文内容\n\n第 88 页'
  const sf = stripRunningHeaders(withFooter)
  check('31-37 页尾页码被剥掉', !sf.includes('88'))
  check('31-38 页尾剥离不伤正文', sf.includes('正文内容'))

  // 正文中间的章名绝不能删（那是在讲这一章的内容）
  const mid = '正文前段\n\n第2章 进程与线程 是本书重点，需要重点掌握\n\n正文后段'
  const sm = stripRunningHeaders(mid)
  check('31-39 正文中间的章名不删', sm.includes('第2章 进程与线程 是本书重点'))

  // 干净页不受影响
  const clean2 = '普通正文第一段\n\n普通正文第二段'
  eq('31-40 无页眉页的正文不变', stripRunningHeaders(clean2), clean2)

  // --- 章条目去重（页眉残留的兜底）---
  // 同一章标题在两页都出现，大纲里只应有 1 条，且页码是第一处
  const multi = '# 第2章 进程与线程\n\n正文'
  const entriesA = extractOutlineEntries(multi, 52)
  const entriesB = extractOutlineEntries(multi, 80)
  eq('31-41 同一章标题两次抽取都各自成立', entriesA.length + entriesB.length, 2)
  check('31-42 抽取函数本身不去重（去重在汇总层）', entriesA[0]!.page === 52 && entriesB[0]!.page === 80)

  // --- 目录页识别 ---
  const { looksLikeTocPage } = await import('../../packages/core/src/ingest/vision-clean.js')
  // 真实目录页：整页堆叠章节标题，没有正文段落
  const tocReal = [
    '第1章 计算机系统概述 1',
    '1.1 计算机系统概述 1',
    '1.2 计算机系统层次结构 2',
    '1.3 计算机的性能指标 5',
    '第2章 进程与线程 6',
    '2.1 进程与线程 7',
    '2.1.1 进程的概念 8',
    '2.2 CPU 调度 30',
  ].join('\n')
  check('31-43 整页章节列表判为目录页', looksLikeTocPage(tocReal))

  // 正文页：标题少、成段文字多，绝不能判成目录
  const bodyPage = [
    '# 2.1 进程与线程',
    '',
    '进程是程序的一次执行过程，是系统进行资源分配和调度的基本单位。进程实体由程序段、相关数据段和 PCB 三部分组成，其中 PCB 是进程存在的唯一标志。',
    '',
    '线程是进程中的一个执行单元，是 CPU 调度的基本单位。同一进程内的多个线程共享该进程的资源，因此线程切换的开销比进程切换小得多。',
    '',
    '### 2.1.1 进程的概念',
    '',
    '在多道程序环境下，程序的并发执行破坏了程序的封闭性和可再现性，使得程序的执行失去了封闭性。',
  ].join('\n')
  check('31-44 正常正文页不判为目录', !looksLikeTocPage(bodyPage))

  // 边界：标题多但有实质段落 → 不是目录（比如「本节小结」列表页）
  const summaryPage = [
    '本节小结',
    '',
    '本章主要介绍了进程与线程的基本概念，包括进程的状态与转换、进程控制、进程通信、线程和多线程模型等内容。',
    '1. 进程是资源分配的基本单位',
    '2. 线程是调度的基本单位',
    '3. 进程有五种基本状态',
    '4. 进程通信有共享内存和消息传递两种方式',
  ].join('\n')
  check('31-45 带实质段落的小结页不判为目录', !looksLikeTocPage(summaryPage))
}

async function testKeyPool(): Promise<void> {
  const { createKeyPool } = await import('../../packages/core/src/llm/key-pool.js')
  const { collectProviderKeys } = await import('../../packages/core/src/llm/client.js')

  // 不冲突：任何时刻同一 key 不会被两个任务同时持有
  const pool = createKeyPool(['a', 'b', 'c'])
  const inUse = new Set<string>()
  let overlap = false
  await Promise.all(
    Array.from({ length: 12 }, () =>
      pool.withKey(async (k) => {
        if (inUse.has(k)) overlap = true
        inUse.add(k)
        await new Promise((r) => setTimeout(r, 5))
        inUse.delete(k)
      }),
    ),
  )
  check('31-14 同一 key 不会被并发占用', !overlap)

  // 抛错也要归还，否则池子会越跑越少直到卡死
  const pool2 = createKeyPool(['x'])
  for (let i = 0; i < 3; i++) {
    try {
      await pool2.withKey(async () => {
        throw new Error('boom')
      })
    } catch {
      // 预期
    }
  }
  const gotAfter = await pool2.withKey(async (k) => k)
  eq('31-15 任务抛错后 key 仍会被归还', gotAfter, 'x')

  // 并发度真的等于 key 数
  const pool3 = createKeyPool(['p', 'q'])
  let peak = 0
  let cur = 0
  await Promise.all(
    Array.from({ length: 8 }, () =>
      pool3.withKey(async () => {
        cur++
        peak = Math.max(peak, cur)
        await new Promise((r) => setTimeout(r, 10))
        cur--
      }),
    ),
  )
  eq('31-16 2 个 key 的峰值并发恰好是 2', peak, 2)

  // 环境变量收集
  const saved = { ...process.env }
  try {
    process.env.ZHIPU_API_KEY = 'k1'
    process.env.ZHIPU_API_KEY2 = 'k2'
    process.env.ZHIPU_API_KEY3 = 'k3'
    eq('31-17 多 key 从环境变量收集到 3 个', collectProviderKeys('zhipu').length, 3)
    process.env.ZHIPU_API_KEY = 'a,b,c'
    delete process.env.ZHIPU_API_KEY2
    delete process.env.ZHIPU_API_KEY3
    eq('31-18 逗号分隔的多 key 也被识别', collectProviderKeys('zhipu').length, 3)
  } finally {
    for (const k of ['ZHIPU_API_KEY', 'ZHIPU_API_KEY2', 'ZHIPU_API_KEY3']) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

await testVisionGuards()
await testKeyPool()
await testTextClean()
await testAnswerSplit()

async function testAnswerSplit(): Promise<void> {
  const { splitAnswerAndAnalysis } = await import('../../packages/core/src/ingest/sheet-llm.js')

  const r1 = splitAnswerAndAnalysis('C\n操作系统管理计算机的硬件和软件资源，这些资源统称为计算机资源')
  eq('31-50 单选字母与解析分开', r1.answer, 'C')
  check('31-51 解析完整保留', r1.analysis.startsWith('操作系统管理计算机'), r1.analysis.slice(0, 20))

  const r2 = splitAnswerAndAnalysis('D 时间片用完时进程从运行态变为就绪态')
  eq('31-52 同行字母也能拆出', r2.answer, 'D')
  check('31-53 同行解析保留', r2.analysis.includes('时间片用完'))

  const r3 = splitAnswerAndAnalysis('ABD\n这是多选题的解析内容')
  eq('31-54 多选字母完整', r3.answer, 'ABD')

  const r4 = splitAnswerAndAnalysis('对。进程是资源分配的基本单位。')
  eq('31-55 判断题答案只留「对」', r4.answer, '对')
  check('31-56 判断题解析去掉前导句号', r4.analysis.startsWith('进程是'), r4.analysis.slice(0, 15))

  const r5 = splitAnswerAndAnalysis('C')
  eq('31-57 裸字母答案正确', r5.answer, 'C')
  eq('31-58 裸字母无解析', r5.analysis, '')

  const r6 = splitAnswerAndAnalysis('进程调度负责决定哪个进程获得 CPU，是操作系统的核心功能之一')
  eq('31-59 简答题整块作为答案', r6.answer, '进程调度负责决定哪个进程获得 CPU，是操作系统的核心功能之一')
  eq('31-60 简答题无解析', r6.analysis, '')

  const r7 = splitAnswerAndAnalysis('43. D 时间片用完时进程变为就绪态')
  eq('31-61 残留题号被剥掉', r7.answer, 'D')
}

async function testTextClean(): Promise<void> {
  const { cleanTextPages } = await import('../../packages/core/src/ingest/vision-text-clean.js')

  // 不调用真实模型：给一个必然失败的 cfg，验证「失败时保留原文」这条兜底
  const badCfg = { provider: 'mock' as const, model: 'nope', apiKey: '', baseUrl: 'http://127.0.0.1:1' }
  const input = [{ page: 42, markdown: '这是这一页的正文内容，需要足够长以便确认兜底逻辑不会把它弄丢'.repeat(3) }]
  const r = await cleanTextPages(input, { cfg: badCfg, timeoutMs: 2000 })
  eq('31-46 清洗失败时页数不变', r.length, 1)
  eq('31-47 清洗失败时页码不变', r[0]!.page, 42)
  eq('31-48 清洗失败时原文完整保留', r[0]!.markdown, input[0]!.markdown)
  check('31-49 清洗失败时标记为未改动', r[0]!.changed === false)
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)