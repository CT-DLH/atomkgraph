// 结构层（layout.ts）的纯函数测试
//
// 只测「模型给出各种烂结果时代码怎么收场」——真模型输出是一次性的、会漂移的。
// 三条必须由代码守的边界：
//   1. 覆盖：模型漏标的行不能静默消失，要记 uncovered + problem；
//   2. 题号：有号才是新题（cont 带号要升级，stem 无号不能硬造一题）；
//   3. 解答：解答永远不新开题，答案册里对不上号的解答不许套到上一题。
//
// 运行：npx tsx scripts/test-layout.ts

import {
  assembleQuestions,
  layoutToSegments,
  normalizePageLayout,
  layoutCacheKey,
  normalizeQuestionNo,
  qualifySubNo,
  questionNoKey,
  splitFillInBlankQuestions,
  stripTrailingPageNo,
  type LayoutBlock,
  type PageLayout,
} from '../../packages/core/src/ingest/layout.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { layoutDocument } from '../../packages/core/src/ingest/layout.js'
import type { ParsedDocument, ParsedPage } from '../../packages/core/src/ingest/parse.js'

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
function problemsContain(list: string[], needle: string): boolean {
  return list.some((p) => p.includes(needle))
}

// ---------------------------------------------------------------------------
// fixture：两页小卷，第二页开头是第 2 题的续文
// ---------------------------------------------------------------------------

const P1 = [
  '第一届数学竞赛初赛试题',
  '本试卷共 3 题，满分 100 分。',
  '一、解答题',
  '1. 求 $\\lim_{x\\to 0}\\frac{\\sin x}{x}$。',
  '2. 设 $f(x)$ 在 $[0,1]$ 上连续，',
].join('\n')

const P2 = [
  '且 $f(0)=f(1)$，证明存在 $\\xi$ 使 $f(\\xi)=f(\\xi+1/2)$。',
  '解：令 $g(x)=f(x)-f(x+1/2)$，则 $g(0)=-g(1/2)$。',
  '3. 计算二重积分 $\\iint_D xy\\,dxdy$。',
].join('\n')

function mkDoc(): ParsedDocument {
  const pages: ParsedPage[] = [P1, P2].map((text, i) => ({
    page: i + 1,
    text,
    char_count: text.length,
    images: 0,
    source: 'text_layer',
  }))
  return {
    title: 't',
    file_path: '/x/t.pdf',
    markdown: pages.map((p) => `<!-- page ${p.page} -->\n${p.text}`).join('\n'),
    pages,
    scan_pages: [],
    warnings: [],
    content_hash: 'h'.repeat(64),
  }
}

function mkLayout(page: number, role: PageLayout['role'], blocks: LayoutBlock[]): PageLayout {
  return { page, role, blocks, problems: [], uncovered: 0 }
}

// ---------------------------------------------------------------------------

function caseNormalizeNo(): void {
  eq('0-1 阿拉伯数字', normalizeQuestionNo('3').seq, 3)
  eq('0-2 带点', normalizeQuestionNo('3.').seq, 3)
  eq('0-3 中文数字', normalizeQuestionNo('二').seq, 2)
  eq('0-4 十', normalizeQuestionNo('十').seq, 10)
  eq('0-5 十二', normalizeQuestionNo('十二').seq, 12)
  eq('0-6 第 N 题', normalizeQuestionNo('第 4 题').seq, 4)
  eq('0-7 全角括号', normalizeQuestionNo('（5）').seq, 5)
  eq('0-8 全角数字', normalizeQuestionNo('７').seq, 7)
  eq('0-9 认不出就 null，不猜', normalizeQuestionNo('A').seq, null)
  eq('0-10 去装饰', normalizeQuestionNo('第 4 题').clean, '4')
  // 填空题拆出来的题号是「一(1)」这种形态：括号是题号本身，剥掉尾巴就成了 `一(1`，
  // 切分与抽题两个阶段再也对不上（图也补不回来）。
  eq('0-11 子题号保留括号', normalizeQuestionNo('一(1)').clean, '一(1)')
  eq('0-12 全角子题号也保留', normalizeQuestionNo('一（1）').clean, '一（1）')
  eq('0-13 只有装饰括号才剥', normalizeQuestionNo('（1）').clean, '1')
  // 对齐键要把两种括号写法归到一起，展示用的 clean 则不归一（各留原样）
  eq('0-14 对齐键：半角', questionNoKey('一(1)'), 's:一(1)')
  eq('0-15 对齐键：全角同键', questionNoKey('一（1）'), 's:一(1)')
  eq('0-16 对齐键：数字题号走序号', questionNoKey('第 3 题'), '#3')
}

function caseCoverage(): void {
  const lines = ['甲', '乙', '丙', '丁'].join('\n')
  // 模型只标了 1–2 行，3–4 行没人认领
  const l = normalizePageLayout(
    { page_role: 'questions', blocks: [{ kind: 'stem', from: 1, to: 2, no: '1' }] },
    1,
    4,
    lines,
  )
  eq('1-1 未覆盖字符数记全', l.uncovered, 2)
  assert(problemsContain(l.problems, '第 3–4 行没有任何块覆盖'), '1-2 缺口必须点名行号')
  eq('1-3 缺口不并进上一题', l.blocks.length, 1)
}

function caseStemNeedsNo(): void {
  const text = ['1. 第一题', '第二题没有题号', '3. 第三题'].join('\n')
  const l = normalizePageLayout(
    {
      page_role: 'questions',
      blocks: [
        { kind: 'stem', from: 1, to: 1, no: '1' },
        { kind: 'stem', from: 2, to: 2 },
        { kind: 'stem', from: 3, to: 3, no: '3' },
      ],
    },
    1,
    3,
    text,
  )
  eq('2-1 无号 stem 紧跟 stem → 降级 cont', l.blocks[1]?.kind, 'cont')
  assert(problemsContain(l.problems, '已按 cont 并入上一题'), '2-2 降级要记账')

  // 前面没有题可接（上一块是 instruction，不是 stem/cont）：保留 stem 并记账。
  // 这条同时守住「降级条件不能只看 prev 存在」——只看 prev 的话这里会降成 cont，
  // 然后被装配环节当成「没有题的续文」丢掉。
  const l2 = normalizePageLayout(
    {
      page_role: 'questions',
      blocks: [
        { kind: 'instruction', from: 1, to: 1 },
        { kind: 'stem', from: 2, to: 2 },
      ],
    },
    1,
    2,
    ['本卷共 3 题', '孤零零一行'].join('\n'),
  )
  eq('2-3 无号 stem 保留', l2.blocks[1]?.kind, 'stem')
  assert(problemsContain(l2.problems, '前面没有可接的题'), '2-4 要说明为什么没降级')
}

function caseContWithNo(): void {
  const text = ['1. 第一题', '2. 第二题'].join('\n')
  const l = normalizePageLayout(
    {
      page_role: 'questions',
      blocks: [
        { kind: 'stem', from: 1, to: 1, no: '1' },
        { kind: 'cont', from: 2, to: 2, no: '2' },
      ],
    },
    1,
    2,
    text,
  )
  eq('3-1 带号 cont → stem', l.blocks[1]?.kind, 'stem')
  assert(problemsContain(l.problems, '已按新题处理'), '3-2 升级要记账')
}

function caseAssemble(): void {
  const doc = mkDoc()
  const layouts = [
    mkLayout(1, 'questions', [
      { kind: 'title', from: 1, to: 1 },
      { kind: 'instruction', from: 2, to: 2 },
      { kind: 'section', from: 3, to: 3 },
      { kind: 'stem', from: 4, to: 4, no: '1' },
      { kind: 'stem', from: 5, to: 5, no: '2' },
    ]),
    mkLayout(2, 'mixed', [
      { kind: 'cont', from: 1, to: 1 },
      { kind: 'solution', from: 2, to: 2 },
      { kind: 'stem', from: 3, to: 3, no: '3' },
    ]),
  ]
  const r = assembleQuestions(doc, layouts)
  eq('4-1 题数', r.stats.questions, 3)
  eq('4-2 第 2 题含跨页续文', r.questions[1]?.stem.includes('f(0)=f(1)'), true)
  eq('4-3 续文没变成新题', r.questions.length, 3)
  eq('4-4 解答挂在第 2 题上', r.questions[1]?.solution.startsWith('解：'), true)
  eq('4-5 第 3 题没有解答', r.questions[2]?.solution, '')
  eq('4-6 页眉标题没进题干', r.questions[0]?.stem.includes('数学竞赛初赛试题'), false)
  eq('4-7 丢弃块计数', r.stats.dropped_blocks, 3)
  eq('4-8 题号连续', r.stats.missing_nos, [])
  eq('4-9 题干不含解答', r.questions[1]?.stem.includes('令 $g(x)'), false)
}

function caseCombinedAnswerBook(): void {
  // 合订卷：答案在卷尾，题号与试题一致
  const doc: ParsedDocument = {
    ...mkDoc(),
    pages: [
      { page: 1, text: ['1. 第一题', '2. 第二题'].join('\n'), char_count: 20, images: 0, source: 'text_layer' },
      { page: 2, text: ['1. 第一题答案', '2. 第二题答案'].join('\n'), char_count: 20, images: 0, source: 'text_layer' },
    ],
  }
  const layouts = [
    mkLayout(1, 'questions', [
      { kind: 'stem', from: 1, to: 1, no: '1' },
      { kind: 'stem', from: 2, to: 2, no: '2' },
    ]),
    mkLayout(2, 'answers', [
      { kind: 'solution', from: 1, to: 1, no: '1' },
      { kind: 'solution', from: 2, to: 2, no: '2' },
    ]),
  ]
  const r = assembleQuestions(doc, layouts)
  eq('5-1 答案册题号挂回原题', r.questions[0]?.solution, '1. 第一题答案')
  eq('5-2 第 2 题也对上', r.questions[1]?.solution, '2. 第二题答案')
  eq('5-3 答案没新开题', r.stats.questions, 2)
  eq('5-4 跨页记录', r.questions[1]?.page_to, 2)
}

function caseOrphanSolution(): void {
  // 答案页题号对不上：不许套上一题（张冠李戴），只记账
  const doc: ParsedDocument = {
    ...mkDoc(),
    pages: [
      { page: 1, text: ['1. 第一题'].join('\n'), char_count: 8, images: 0, source: 'text_layer' },
      { page: 2, text: ['七、完全对不上的解答'].join('\n'), char_count: 10, images: 0, source: 'text_layer' },
    ],
  }
  const layouts = [
    mkLayout(1, 'questions', [{ kind: 'stem', from: 1, to: 1, no: '1' }]),
    mkLayout(2, 'answers', [{ kind: 'solution', from: 1, to: 1, no: '七' }]),
  ]
  const r = assembleQuestions(doc, layouts)
  eq('6-1 不套到上一题', r.questions[0]?.solution, '')
  eq('6-2 计入孤立解答', r.stats.orphan_solutions, 1)
  assert(problemsContain(r.problems, '找不到对应题目'), '6-3 要报出来')
}

function caseMissingNo(): void {
  const doc: ParsedDocument = {
    ...mkDoc(),
    pages: [{ page: 1, text: ['1. 一', '2. 二', '4. 四'].join('\n'), char_count: 12, images: 0, source: 'text_layer' }],
  }
  const layouts = [
    mkLayout(1, 'questions', [
      { kind: 'stem', from: 1, to: 1, no: '1' },
      { kind: 'stem', from: 2, to: 2, no: '2' },
      { kind: 'stem', from: 3, to: 3, no: '4' },
    ]),
  ]
  const r = assembleQuestions(doc, layouts)
  eq('7-1 缺号只报告不补题', r.stats.missing_nos, [3])
  eq('7-2 题数不变', r.stats.questions, 3)
  assert(problemsContain(r.problems, '缺 3'), '7-3 要说缺哪个号')
}

function caseSegments(): void {
  const doc = mkDoc()
  const layouts = [
    mkLayout(1, 'questions', [
      { kind: 'stem', from: 4, to: 5, no: '1' },
    ]),
  ]
  const r = assembleQuestions(doc, layouts)
  const segs = layoutToSegments(r.questions)
  eq('8-1 一题一段', segs.length, 1)
  eq('8-2 带原卷题号', segs[0]?.questionNo, '1')
  eq('8-3 label 用题号', segs[0]?.label, '第1题')
  eq('8-4 页码取自块', segs[0]?.page_from, 1)
  // 解答必须进正文（同一段），否则下游又要靠「另一份文件」去配
  const withAns = assembleQuestions(doc, [
    mkLayout(1, 'questions', [
      { kind: 'stem', from: 4, to: 4, no: '1' },
      { kind: 'solution', from: 5, to: 5 },
    ]),
  ])
  const s2 = layoutToSegments(withAns.questions)
  eq('8-5 解答进同一段', s2[0]?.text.includes('【参考解答】'), true)
}

function caseTrailingPageNo(): void {
  // PDF 文本层把页码接在最后一行正文后面（实测「等价的一个无穷大量第 3 页」）
  eq('9-1 剥行尾页码', stripTrailingPageNo('等价的一个无穷大量第 3 页'), '等价的一个无穷大量')
  eq('9-2 剥共 N 页 第 N 页', stripTrailingPageNo('求这个数列的极限值共 3 页 第 2 页'), '求这个数列的极限值')
  eq('9-3 剥短横线页码', stripTrailingPageNo('设 $f(x)$ 连续 - 12 -'), '设 $f(x)$ 连续')
  // 整行就是页码：连行一起删（但文章还有别的行）
  eq('9-4 纯页码行删掉', stripTrailingPageNo('第一行正文\n第 7 页'), '第一行正文')
  // 不能把正文裁没：剥完不足 6 字就整行保留
  eq('9-5 不裁没正文', stripTrailingPageNo('x=1 第 3 页'), 'x=1 第 3 页')
  eq('9-6 正文里的页码字样不动', stripTrailingPageNo('见第 3 页的表格'), '见第 3 页的表格')
}

function caseFillInSplit(): void {
  const q = {
    no: '一',
    seq: 1,
    section: '一、填空题（本题 20 分，每小题 5 分，共 4 小题）',
    page_from: 1,
    page_to: 1,
    text: '',
    stem: ['(1) 求 $1+1$', '(2) 求 $2+2$', '(3) 求 $3+3$', '(4) 求 $4+4$'].join('\n'),
    options: '',
    solution: '',
    figures: [],
    problems: [],
  }
  const r = splitFillInBlankQuestions([q])
  eq('10-1 拆成 4 题', r.splits, 4)
  eq('10-2 题号带小题号', r.questions.map((x) => x.no), ['一(1)', '一(2)', '一(3)', '一(4)'])
  eq('10-3 每题只有自己的内容', r.questions[2]?.stem, '(3) 求 $3+3$')

  // 解答题里的 (1)(2) 是同一题的两问，绝不拆
  const sol = { ...q, no: '二', section: '二、解答题', stem: ['设 $f$ 连续。', '(1) 证明 $f$ 有界', '(2) 求 $\\int f$'].join('\n') }
  const r2 = splitFillInBlankQuestions([sol])
  eq('10-4 解答题不拆', r2.splits, 0)
  eq('10-5 原题保留', r2.questions[0]?.no, '二')

  // 编号不连续（只有 (1)(3)）不硬拆
  const bad = { ...q, stem: ['(1) 甲', '(3) 丙'].join('\n') }
  eq('10-6 编号不连续不拆', splitFillInBlankQuestions([bad]).splits, 0)
}

function caseReorder(): void {
  const doc: ParsedDocument = {
    ...mkDoc(),
    pages: [
      {
        page: 1,
        text: ['四、第四题', '五、第五题', '三、第三题'].join('\n'),
        char_count: 30,
        images: 0,
        source: 'text_layer',
      },
    ],
  }
  const layouts = [
    mkLayout(1, 'questions', [
      { kind: 'stem', from: 1, to: 1, no: '四' },
      { kind: 'stem', from: 2, to: 2, no: '五' },
      { kind: 'stem', from: 3, to: 3, no: '三' },
    ]),
  ]
  const r = assembleQuestions(doc, layouts)
  eq('11-1 按题号重排', r.questions.map((q) => q.no), ['三', '四', '五'])
  assert(problemsContain(r.problems, '已按题号重排'), '11-2 重排要记账')

  // 题号重复（填空 1–2 + 解答 1）不重排：序号不是全局的，重排会把卷子搅乱。
  // 顺序特意写成 2,1,1：一旦少了唯一性校验，排序会把 1 提到前面——必须能被抓住。
  const dupDoc: ParsedDocument = {
    ...mkDoc(),
    pages: [
      { page: 1, text: ['2. 甲', '1. 乙', '1. 丙'].join('\n'), char_count: 15, images: 0, source: 'text_layer' },
    ],
  }
  const dup = assembleQuestions(dupDoc, [
    mkLayout(1, 'questions', [
      { kind: 'stem', from: 1, to: 1, no: '2' },
      { kind: 'stem', from: 2, to: 2, no: '1' },
      { kind: 'stem', from: 3, to: 3, no: '1' },
    ]),
  ])
  eq('11-3 题号重复不重排', dup.questions.map((q) => q.no), ['2', '1', '1'])
  assert(!problemsContain(dup.problems, '已按题号重排'), '11-4 不该报重排')
}

function caseCacheKey(): void {
  // 版式缓存必须按「解析后的文本」算键，不能按文件 hash：
  // 同一份 PDF 先按乱码文本层跑过一次，再 --force-vision 重解析，
  // 用文件 hash 会命中旧缓存，把乱码行号切出来的块套到视觉文本上（实测 11 题变 8 题）。
  const a = mkDoc()
  const b: ParsedDocument = {
    ...mkDoc(),
    // 同一份文件（content_hash 相同），文本换成了视觉转写
    pages: mkDoc().pages.map((p) => ({ ...p, text: p.text, source: 'vision' as const })),
  }
  const c: ParsedDocument = {
    ...mkDoc(),
    pages: mkDoc().pages.map((p) => ({ ...p, text: `${p.text}（视觉补的一行）` })),
  }
  eq('12-1 同一份文本同键', layoutCacheKey(a), layoutCacheKey(mkDoc()))
  assert(layoutCacheKey(a) !== layoutCacheKey(b), '12-2 文本来源不同必须换键')
  assert(layoutCacheKey(a) !== layoutCacheKey(c), '12-3 文本内容不同必须换键')
  eq('12-4 文件 hash 相同但键不同', a.content_hash === c.content_hash, true)
}

async function caseCacheRoundtrip(): Promise<void> {
  // 真跑一遍 layoutDocument 的缓存逻辑（用假模型，不花钱）：
  // 同文本第二次必须命中；文本变了（文件 hash 不变）必须重新调用。
  const dir = mkdtempSync(join(tmpdir(), 'akg-layout-'))
  const cfg = { provider: 'mock' as const, model: 'test-model', apiKey: '', baseUrl: '' }
  let calls = 0
  const chat = (async () => {
    calls++
    return {
      content: JSON.stringify({ page_role: 'questions', blocks: [{ kind: 'stem', from: 1, to: 1, no: '1' }] }),
      finish_reason: 'stop',
      truncated: false,
    }
  }) as unknown as NonNullable<NonNullable<Parameters<typeof layoutDocument>[1]>['chat']>

  const one = (text: string): ParsedDocument => ({
    ...mkDoc(),
    pages: [{ page: 1, text, char_count: text.length, images: 0, source: 'text_layer' }],
  })

  const r1 = await layoutDocument(one('1. 甲'), { cfg, chat, cacheDir: dir })
    eq('13-1 首次调用', r1.stats.llm_calls, 1)
    const r2 = await layoutDocument(one('1. 甲'), { cfg, chat, cacheDir: dir })
    eq('13-2 同文本命中缓存', r2.stats.llm_calls, 0)
    eq('13-3 同文本块数', r2.stats.blocks, 1)
    // 同一份文件（content_hash 同）但文本换成了视觉转写：必须重新算
    const r3 = await layoutDocument(
      { ...one('1. 甲（视觉版）'), content_hash: one('1. 甲').content_hash },
      { cfg, chat, cacheDir: dir },
    )
    eq('13-4 换文本必须重新调用', r3.stats.llm_calls, 1)
  eq('13-5 累计调用次数', calls, 2)

  // 有一页失败时必须 complete=false：半份版式交给装配 = 整页正文消失
  const badChat = (async (_cfg: unknown, _msgs: unknown, _o: unknown) => {
    throw new Error('模拟超时')
  }) as unknown as NonNullable<NonNullable<Parameters<typeof layoutDocument>[1]>['chat']>
  const two: ParsedDocument = {
    ...mkDoc(),
    pages: [
      { page: 1, text: '1. 甲', char_count: 4, images: 0, source: 'text_layer' },
      { page: 2, text: '2. 乙', char_count: 4, images: 0, source: 'text_layer' },
    ],
  }
  const r4 = await layoutDocument(two, { cfg, chat: badChat, cacheDir: mkdtempSync(join(tmpdir(), 'akg-layout-b-')) })
  eq('13-6 有页失败则 complete=false', r4.complete, false)
  assert(problemsContain(r4.problems, '版式分析失败'), '13-7 失败页要报出来')
}

type LayoutChat = NonNullable<NonNullable<Parameters<typeof layoutDocument>[1]>['chat']>

function pageHeaders(messages: unknown): number[] {
  const body = (messages as Array<{ content: string }>).map((m) => m.content).join('\n')
  return [...body.matchAll(/=== 第 (\d+) 页/g)].map((m) => Number(m[1]))
}

/**
 * 按组调用是这一层能不能跑得动的前提（端点延迟跟输入长度几乎无关：
 * 一页 110–180s，三页一起 169s）。这里钉死三件事：
 *   1. 多页必须只发一次调用；
 *   2. 整组失败要二分重试，坏页不拖累好页；
 *   3. 模型漏掉某一页时必须报失败，不能「少一页当整份成功」。
 */
async function caseGroupCall(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'akg-layout-g-'))
  const cfg = { provider: 'mock' as const, model: 'test-model', apiKey: '', baseUrl: '' }
  const calls: number[][] = []

  // 正常模型：把请求里的每一页都回一遍
  const okChat = (async (_c: unknown, msgs: unknown) => {
    const nos = pageHeaders(msgs)
    calls.push(nos)
    return {
      content: JSON.stringify({
        pages: nos.map((n) => ({ page: n, page_role: 'questions', blocks: [{ kind: 'stem', from: 1, to: 1, no: String(n) }] })),
      }),
      finish_reason: 'stop',
      truncated: false,
    }
  }) as unknown as LayoutChat

  const three: ParsedDocument = {
    ...mkDoc(),
    pages: [1, 2, 3].map((n) => ({ page: n, text: `${n}. 题`, char_count: 4, images: 0, source: 'text_layer' })),
  }
  const r1 = await layoutDocument(three, { cfg, chat: okChat, cacheDir: dir, concurrency: 1 })
  // 变异：改回「一页一次调用」→ 14-1 红（会变成 3 次）
  eq('14-1 三页只发一次调用', r1.stats.llm_calls, 1)
  eq('14-2 三页都拿到了块', r1.stats.blocks, 3)
  eq('14-3 一次调用就 complete', r1.complete, true)
  // 变异：chunkPages 忽略 pagesPerCall（恒为 4）→ 14-4 红
  const r2 = await layoutDocument(three, {
    cfg,
    chat: okChat,
    cacheDir: mkdtempSync(join(tmpdir(), 'akg-layout-g2-')),
    concurrency: 1,
    pagesPerCall: 1,
  })
  eq('14-4 pagesPerCall=1 时按页发', r2.stats.llm_calls, 3)

  // 整组失败 → 二分重试：坏的是「多页」这种形态，单页都能成
  const bisectChat = (async (_c: unknown, msgs: unknown) => {
    const nos = pageHeaders(msgs)
    calls.push(nos)
    if (nos.length > 1) throw new Error('一次多页就超时')
    return {
      content: JSON.stringify({ pages: [{ page: nos[0], page_role: 'questions', blocks: [{ kind: 'stem', from: 1, to: 1, no: String(nos[0]) }] }] }),
      finish_reason: 'stop',
      truncated: false,
    }
  }) as unknown as LayoutChat
  const r3 = await layoutDocument(three, {
    cfg,
    chat: bisectChat,
    cacheDir: mkdtempSync(join(tmpdir(), 'akg-layout-g3-')),
    concurrency: 1,
  })
  // 变异：整组失败就整组作废（不二分）→ 14-5/14-6 红
  eq('14-5 二分后每页都补上了', r3.stats.blocks, 3)
  eq('14-6 二分后仍 complete', r3.complete, true)

  // 模型漏掉一页：必须报失败，不能「少一页当整份成功」
  const dropChat = (async (_c: unknown, msgs: unknown) => {
    const nos = pageHeaders(msgs).filter((n) => n !== 2)
    return {
      content: JSON.stringify({ pages: nos.map((n) => ({ page: n, page_role: 'questions', blocks: [{ kind: 'stem', from: 1, to: 1, no: String(n) }] })) }),
      finish_reason: 'stop',
      truncated: false,
    }
  }) as unknown as LayoutChat
  const r4 = await layoutDocument(three, {
    cfg,
    chat: dropChat,
    cacheDir: mkdtempSync(join(tmpdir(), 'akg-layout-g4-')),
    concurrency: 1,
  })
  // 变异：漏页时把「没回来的页」当空白页（blocks=[] 但 role 还是 questions）→ 14-7 红
  eq('14-7 漏页必须判 incomplete', r4.complete, false)
  // 漏的那页要**单独补要一次**：整组回了 2 页不等于第 2 页就该放弃
  // 变异：miss 恒为空（不补要）→ 14-8 红（只剩 1 次调用）
  eq('14-8 漏页会单独补要一次', r4.stats.llm_calls, 2)
}

/**
 * 覆盖闸门：模型「排了块」不等于「盖住了正文」。
 *
 * 实测（第一届非数学类，三页一起分析）：p1 漏了第 11–17 行，正好是 4 道填空题的题干，
 * 装配出 11 题但只有 7 题有正文，另外 4 题空着被丢掉——统计行只显示「题少了」。
 * 所以「漏字」必须能触发单页补跑，补不回来就判 incomplete 让上游整份退回。
 */
async function caseCoverageGate(): Promise<void> {
  const cfg = { provider: 'mock' as const, model: 'test-model', apiKey: '', baseUrl: '' }
  // 12 行 × 约 22 字 ≈ 260 字
  const body = Array.from({ length: 12 }, (_, i) => `第${i + 1}行正文内容大约二十来个字符用来把页面撑到够长`).join('\n')
  const doc: ParsedDocument = {
    ...mkDoc(),
    pages: [1, 2].map((n) => ({ page: n, text: body, char_count: body.length, images: 0, source: 'text_layer' })),
  }
  const calls: number[][] = []
  const mk = (nos: number[], to: number) =>
    JSON.stringify({
      pages: nos.map((n) => ({ page: n, page_role: 'questions', blocks: [{ kind: 'stem', from: 1, to, no: String(n) }] })),
    })

  // 多页时只盖前 3 行（漏 9 行）；单页补跑时盖满
  const chat = (async (_c: unknown, msgs: unknown) => {
    const nos = pageHeaders(msgs)
    calls.push(nos)
    return {
      content: nos.length > 1 ? mk(nos, 3) : mk(nos, 12),
      finish_reason: 'stop',
      truncated: false,
    }
  }) as unknown as LayoutChat

  const r = await layoutDocument(doc, {
    cfg,
    chat,
    cacheDir: mkdtempSync(join(tmpdir(), 'akg-layout-c1-')),
    concurrency: 1,
  })
  // 变异：覆盖不全不补跑 → 15-1 红（只剩 1 次调用）
  eq('15-1 覆盖不全触发单页补跑', r.stats.llm_calls, 3)
  // 变异：补跑结果不落库 / 用更差的结果覆盖 → 15-2 红
  eq('15-2 补跑后未覆盖归零', r.stats.uncovered, 0)
  eq('15-3 补跑后判 complete', r.complete, true)

  // 怎么补都不全 → 必须判 incomplete（上游据此整份退回，而不是收下半份版式）
  const stubborn = (async (_c: unknown, msgs: unknown) => {
    const nos = pageHeaders(msgs)
    return { content: mk(nos, 3), finish_reason: 'stop', truncated: false }
  }) as unknown as LayoutChat
  const r2 = await layoutDocument(doc, {
    cfg,
    chat: stubborn,
    cacheDir: mkdtempSync(join(tmpdir(), 'akg-layout-c2-')),
    concurrency: 1,
  })
  // 变异：complete 不看覆盖率 → 15-4/15-5 红
  eq('15-4 补跑仍不全 → incomplete', r2.complete, false)
  assert(problemsContain(r2.problems, '没被任何块覆盖'), '15-5 要报出哪一页漏了多少字')
}

/**
 * 有题号没正文：正文行被标成了页眉页脚/大题标题。
 *
 * 实测（第一届非数学类）：p1 的「二、」正文行被判成 page_chrome，装配出 10 题但只有 9 题
 * 有正文——切段时那一题被跳过，「装配 10 题→抽出 9 题」，而统计上看不出丢的是哪一题。
 */
function caseEmptyStem(): void {
  // 第 3 行是空行：模型把它标成 stem，装出来就是一道没有正文的题
  // （后面不能再跟 cont——否则那一段正文会接上来，题就不空了）
  const text = ['一、填空题', '1. 第一题正文', '', ''].join('\n')
  const doc: ParsedDocument = {
    ...mkDoc(),
    pages: [{ page: 1, text, char_count: text.length, images: 0, source: 'text_layer' }],
  }
  const lay = [
    normalizePageLayout(
      {
        page_role: 'questions',
        blocks: [
          { kind: 'section', from: 1, to: 1 },
          { kind: 'stem', from: 2, to: 2, no: '1' },
          { kind: 'stem', from: 3, to: 3, no: '2' },
        ],
      },
      1,
      4,
      text,
    ),
  ]
  const asm = assembleQuestions(doc, lay)
  eq('16-1 只有题号没正文的题要计数', asm.stats.empty_text, 1)
  // 变异：empty_text 恒为 0（不统计）→ 16-1/16-2 红
  assert(problemsContain(asm.problems, '只有题号没有正文'), '16-2 要点名是哪一题')
  eq('16-3 其它题照常装出', asm.stats.questions, 2)
}

function caseSubNoQualify(): void {
  eq('17-1 填空题区 (4) → 一(4)', qualifySubNo('(4)', '一、填空题（本题共 4 小题）'), '一(4)')
  eq('17-2 全角括号也补', qualifySubNo('（3）', '一、填空题'), '一（3）')
  eq('17-3 解答题区不动', qualifySubNo('(1)', '二、解答题'), '(1)')
  eq('17-4 没有大题标题不动', qualifySubNo('(1)', undefined), '(1)')
  eq('17-5 本来就有号不动', qualifySubNo('四', '一、填空题'), '四')

  // 装配时生效：填空题的 (4) 不能与解答题的「四」撞成同一个对齐键
  const text = ['一、填空题', '(1) 第一小题正文', '(2) 第二小题正文', '二、解答题', '四、第四大题正文'].join('\n')
  const doc: ParsedDocument = {
    ...mkDoc(),
    pages: [{ page: 1, text, char_count: text.length, images: 0, source: 'text_layer' }],
  }
  const lay = [
    normalizePageLayout(
      {
        page_role: 'questions',
        blocks: [
          { kind: 'section', from: 1, to: 1 },
          { kind: 'stem', from: 2, to: 2, no: '(1)' },
          { kind: 'stem', from: 3, to: 3, no: '(2)' },
          { kind: 'section', from: 4, to: 4 },
          { kind: 'stem', from: 5, to: 5, no: '四' },
        ],
      },
      1,
      5,
      text,
    ),
  ]
  const asm = assembleQuestions(doc, lay)
  // 变异：newQuestion 不调 qualifySubNo → 17-6 红（会变成 "1"）
  eq('17-6 填空题小问带上大题号', asm.questions.map((q) => q.no), ['一(1)', '一(2)', '四'])
  eq('17-7 不再撞号', asm.problems.filter((p) => p.includes('题号重复')).length, 0)

  // 真撞号时必须点名：重复号会把「缺号」检查填平，不报就查不出来
  const dupLay = [
    normalizePageLayout(
      {
        page_role: 'questions',
        blocks: [
          { kind: 'stem', from: 1, to: 1, no: '四' },
          { kind: 'stem', from: 3, to: 3, no: '四' },
        ],
      },
      1,
      5,
      text,
    ),
  ]
  const dupAsm = assembleQuestions(doc, dupLay)
  // 变异：删掉 dup 检查 → 17-8/17-9 红
  assert(problemsContain(dupAsm.problems, '题号重复'), '17-8 撞号要报出来')
  eq(
    '17-9 撞号的两题共用同一个对齐键（解答/配图会挂错题）',
    questionNoKey(dupAsm.questions[0]!.no) === questionNoKey(dupAsm.questions[1]!.no),
    true,
  )
}

async function main(): Promise<void> {
  caseNormalizeNo()
  caseCoverage()
  caseStemNeedsNo()
  caseContWithNo()
  caseAssemble()
  caseCombinedAnswerBook()
  caseOrphanSolution()
  caseMissingNo()
  caseSegments()
  caseTrailingPageNo()
  caseFillInSplit()
  caseReorder()
  caseCacheKey()
  await caseCacheRoundtrip()
  await caseGroupCall()
  await caseCoverageGate()
  caseEmptyStem()
  caseSubNoQualify()
  console.log('✅ 结构层测试全部通过')
}

main().catch((e) => {
  console.log(`✗ ${(e as Error).message}`)
  process.exit(1)
})
