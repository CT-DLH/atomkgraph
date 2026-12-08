// 语料编目 / 卷组规划 的纯函数测试
//
// 只测两处必须由代码守的东西：
//   1. `readHints` —— 从文件名读卷别。合订卷被判成「纯答案册」会把整组题目丢掉；
//   2. `normalizePlan` —— 覆盖完整性、重复认领、pair 结构、以及「文本层不可读不等于残缺」的救援。
//
// 不测真实的模型输出（那是一次性的、会漂移的），只测「模型给出各种烂结果时代码怎么收场」。
//
// 运行：npx tsx scripts/test-corpus.ts

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  catalogCorpus,
  readHints,
  normalizePlan,
  parseTextDirs,
  sourceKindOf,
  type CorpusFile,
  type CorpusPlan,
} from '../../packages/core/src/ingest/corpus.js'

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
/** problems 里是否有一条包含某片段——判据要打在该校验自己那句话上，不能只看"有错" */
function hasProblem(plan: CorpusPlan, needle: string): boolean {
  return plan.problems.some((p) => p.includes(needle))
}
function hasWarning(plan: CorpusPlan, needle: string): boolean {
  return plan.warnings.some((w) => w.includes(needle))
}

function mkFile(id: string, layer: CorpusFile['layer'], rel: string): CorpusFile {
  return { id, path: `/x/${rel}`, rel, pages: 3, chars: 900, layer, hints: readHints(rel), head: '' }
}

// ---------------------------------------------------------------------------
// 1. 文件名线索
// ---------------------------------------------------------------------------

// 1-1 合订卷必须判 combined：文件名里同时有「试题」和「参考答案」，
//     先判 answers 会让第 15–17 届全部变成「纯答案册」，题目全丢
const h11 = readHints('第十七届全国大学生数学竞赛初赛（数学A类）试题及参考答案.pdf')
eq('1-1 届', h11.edition, '第十七届')
eq('1-1b 类别', h11.track, '数学A类')
eq('1-1c 合订卷', h11.role, 'combined')
eq('1-1d 试题及答案解析也算合订', readHints('第十六届…（非数学B类）试题及答案解析.pdf').role, 'combined')

// 1-2 纯答案册
const h12 = readHints('第一届全国大学生数学竞赛初赛试题（非数学专业类）答案解析.pdf')
eq('1-2 届', h12.edition, '第一届')
eq('1-2b 类别', h12.track, '非数学专业类')
eq('1-2c 答案册', h12.role, 'answers')

// 1-3 纯试题
const h13 = readHints('第三届全国大学生数学竞赛初赛试题（数学专业类）.pdf')
eq('1-3 届', h13.edition, '第三届')
eq('1-3b 类别', h13.track, '数学专业类')
eq('1-3c 试题', h13.role, 'questions')

// 1-4 补赛是独立轮次
const h14 = readHints('第十三届全国大学生数学竞赛初赛补赛试题及参考答案（数学B类）.pdf')
eq('1-4 届', h14.edition, '第十三届')
eq('1-4b 类别', h14.track, '数学B类')
eq('1-4c 轮次', h14.round, '补赛')
eq('1-4d 合订', h14.role, 'combined')
eq('1-4e 第二次补赛', readHints('第十四届…初赛第二次补赛试题及参考答案（非数学类）.pdf').round, '第二次补赛')

// 1-5 文件名没有线索时不能瞎猜
eq('1-5 无线索', readHints('scan001.pdf'), {})

// 1-6 教辅材料不是竞赛卷：「题干 / 练习 / 压轴题」也是题目卷，
// 而「答案」优先（10.27作业答案 不能被「作业」抢走），讲解材料仍保持无线索。
eq('1-6 题干是题目卷', readHints('初一-爱豆爱做题-题干.pdf').role, 'questions')
eq('1-6b 压轴题是题目卷', readHints('初一人教期中压轴题.pdf').role, 'questions')
eq('1-6c 作业答案优先判答案', readHints('10.27作业答案.docx.md').role, 'answers')
eq('1-6d 课堂笔记不带线索', readHints('初一A+秋下第2讲课堂笔记.pdf'), {})

// ---------------------------------------------------------------------------
// 2. 计划归一与校验
// ---------------------------------------------------------------------------

const files = [
  mkFile('f1', 'usable', '第一届/试题（非数学专业类）.pdf'),
  mkFile('f2', 'usable', '第一届/试题（非数学专业类）答案解析.pdf'),
  mkFile('f3', 'usable', '第一届/试题（数学专业类）.pdf'),
  mkFile('f4', 'mojibake', '第十七届/试题及参考答案（数学A类）.pdf'),
  mkFile('f5', 'empty', '第十四届/第二次补赛（数学A类）.pdf'),
]

// 2-1 正常配对：无问题、needs_vision 由代码算
const good = normalizePlan('/x', files.slice(0, 2), {
  groups: [
    {
      title: '第一届 非数学专业类',
      action: 'pair',
      reason: '同届同类',
      files: [
        { file_id: 'f1', role: 'questions' },
        { file_id: 'f2', role: 'answers' },
      ],
    },
  ],
})
eq('2-1 无问题', good.problems, [])
eq('2-1b 一对配对', good.stats.pairs, 1)
eq('2-1c 无需视觉', good.stats.needs_vision, 0)
assert(!good.groups[0]?.needs_vision, '2-1d 可读文件不该标需要视觉')

// 2-2 编造的 id 必须拦：它会让「这组覆盖了 2 份」看起来成立，实际一份都没对上
const ghost = normalizePlan('/x', files.slice(0, 2), {
  groups: [
    {
      title: '幽灵组',
      action: 'pair',
      files: [
        { file_id: 'f1', role: 'questions' },
        { file_id: 'f99', role: 'answers' },
      ],
    },
  ],
})
assert(hasProblem(ghost, 'f99 不在清单里'), '2-2 编造 id 要报')
assert(hasProblem(ghost, 'pair 组需要 1 份 questions'), '2-2b 少一份答案也要报结构错')
assert(hasProblem(ghost, '没被分组'), '2-2c f2 没分组要报')

// 2-3 同一份文件进两个组：第二次不算覆盖
const twice = normalizePlan('/x', files.slice(0, 2), {
  groups: [
    { title: 'A', action: 'single', files: [{ file_id: 'f1', role: 'combined' }] },
    { title: 'B', action: 'single', files: [{ file_id: 'f1', role: 'combined' }] },
  ],
})
assert(hasProblem(twice, '已被「A」认领'), '2-3 重复认领要报')

// 2-4 漏文件
const missing = normalizePlan('/x', files.slice(0, 2), {
  groups: [{ title: 'A', action: 'single', files: [{ file_id: 'f1', role: 'combined' }] }],
})
eq('2-4 漏项计数', missing.ungrouped.length, 1)
assert(hasProblem(missing, '有 1 份文件没被分组'), '2-4b 漏项要报')

// 2-5 pair 组里放两份 questions
const badPair = normalizePlan('/x', files.slice(0, 2), {
  groups: [
    {
      title: 'A',
      action: 'pair',
      files: [
        { file_id: 'f1', role: 'questions' },
        { file_id: 'f2', role: 'questions' },
      ],
    },
  ],
})
assert(hasProblem(badPair, '实际 2 + 0'), '2-5 两份题组成 pair 要报')

// 2-6 single 组塞两份
const badSingle = normalizePlan('/x', files.slice(0, 2), {
  groups: [
    {
      title: 'A',
      action: 'single',
      files: [
        { file_id: 'f1', role: 'combined' },
        { file_id: 'f2', role: 'combined' },
      ],
    },
  ],
})
assert(hasProblem(badSingle, 'single 组只能有 1 份'), '2-6 single 组多份要报')

// 2-7 救援：模型把「乱码 / 无文本层」当残缺判 skip，代码必须捞回来
const rescued = normalizePlan('/x', [files[3]!, files[4]!], {
  groups: [
    {
      title: '第十七届 数学A类',
      action: 'skip',
      reason: '无文本层且 0 页 0 字，残缺扫描件',
      files: [{ file_id: 'f4', role: 'duplicate' }],
    },
    {
      title: '第十四届 补赛 数学A类',
      action: 'skip',
      reason: '残缺扫描件',
      files: [{ file_id: 'f5', role: 'duplicate' }],
    },
  ],
})
eq('2-7 救回两份', rescued.stats.rescued, 2)
eq('2-7b 跳过组清零', rescued.stats.skipped, 0)
eq('2-7c 变成两个单份组', rescued.stats.singles, 2)
assert(rescued.groups.every((g) => g.needs_vision), '2-7d 救回的组必须标需要视觉')
assert(rescued.groups.every((g) => g.files[0]?.role === 'combined'), '2-7e 救回时 role 不能留 duplicate')
assert(hasWarning(rescued, '已改判为视觉解析'), '2-7f 改判要留痕')
eq('2-7g 救援后仍全覆盖', rescued.ungrouped.length, 0)
eq('2-7h 组编号连续', rescued.groups.map((g) => g.id), ['g1', 'g2'])

// 2-8 needs_vision 不信模型：模型没提，代码也要算出来
const quiet = normalizePlan('/x', [files[3]!], {
  groups: [{ title: 'A', action: 'single', files: [{ file_id: 'f4', role: 'combined' }] }],
})
assert(quiet.groups[0]?.needs_vision, '2-8 乱码文件必须标需要视觉')

// 2-9 正常 skip（没有不可读文件）不能被误救
const normalSkip = normalizePlan('/x', [files[0]!], {
  groups: [{ title: '封面', action: 'skip', reason: '封面页', files: [{ file_id: 'f1', role: 'duplicate' }] }],
})
eq('2-9 不该救的没救', normalSkip.stats.rescued, 0)
eq('2-9b skip 保留', normalSkip.stats.skipped, 1)

// 2-10 模型没给 groups 数组
const noGroups = normalizePlan('/x', [files[0]!], {})
assert(hasProblem(noGroups, '没有 groups 数组'), '2-10 缺 groups 要报')
assert(hasProblem(noGroups, '没被分组'), '2-10b 同时要报漏项')

// 2-11 非法 role / action 不能被静默接受
const badEnum = normalizePlan('/x', [files[0]!], {
  groups: [
    {
      title: 'A',
      action: 'merge',
      files: [{ file_id: 'f1', role: 'answer' }],
    },
  ],
})
assert(hasProblem(badEnum, 'action 非法'), '2-11 非法 action 要报')
assert(hasProblem(badEnum, 'role 非法'), '2-11b 非法 role 要报')

// 2-12 救援规则的适用边界：讲解材料不是试卷，模型判 skip 时不能被强行改判成视觉试卷。
// 实测 15 份初中资料里有两份「课堂笔记」就是这么被塞进题库的。
const noteFiles: CorpusFile[] = [
  mkFile('n1', 'empty', '初一A+秋下第2讲课堂笔记.pdf'),
  { ...mkFile('n2', 'empty', 'office/期中复习小灶课.pptx.md'), source_kind: 'pptx' },
  mkFile('n3', 'empty', '第十七届/试题及参考答案（数学A类）.pdf'),
]
const mixed = normalizePlan('/x', noteFiles, {
  groups: [
    {
      title: '不可读材料',
      action: 'skip',
      reason: '讲解材料与残缺扫描件',
      files: [
        { file_id: 'n1', role: 'duplicate' },
        { file_id: 'n2', role: 'duplicate' },
        { file_id: 'n3', role: 'duplicate' },
      ],
    },
  ],
})
// 变异：救援不排除讲解材料 → 2-12 红（三份全被 lift）
eq('2-12 只救真试卷，不救讲义/课件', mixed.stats.rescued, 1)
eq('2-12b 被救的是试卷', mixed.groups.find((g) => g.action === 'single')?.files[0]?.file_id, 'n3')
assert(hasWarning(mixed, '讲解材料'), '2-12c 不救援也要留痕说明该走知识点链路')
eq('2-12d skip 组还在', mixed.stats.skipped, 1)

// ---------------------------------------------------------------------------
// 3. 全局视图：Office 转写件能进编目 / 同内容副本自动标重复
// ---------------------------------------------------------------------------

eq('3-1 pptx 转写件认出载体', sourceKindOf('office/课件.pptx.md', '.md'), 'pptx')
eq('3-2 docx 转写件认出载体', sourceKindOf('office/讲义.docx.md', '.md'), 'docx')
eq('3-3 普通 md 是纯文本', sourceKindOf('office/note.md', '.md'), 'text')
eq('3-4 PDF 就是 PDF', sourceKindOf('卷.pdf', '.pdf'), 'pdf')

const tmpRoot = mkdtempSync(join(tmpdir(), 'akg-corpus-root-'))
const tmpExtra = mkdtempSync(join(tmpdir(), 'akg-corpus-extra-'))
try {
  writeFileSync(join(tmpRoot, '题干.txt'), '1. 求 x 的值。\n2. 求 y 的值。')
  writeFileSync(join(tmpExtra, '课件.pptx.md'), '## 第 1 页\n用字母表示数')
  writeFileSync(join(tmpExtra, '副本.txt'), '1. 求 x 的值。\n2. 求 y 的值。')
  const listed = await catalogCorpus(tmpRoot, { extraDirs: [tmpExtra] })
  // 变异：listSources 退回「只收 .pdf」→ 3-5 红（一份都收不到）
  eq('3-5 转写件与纯文本都进全局视图', listed.length, 3)
  eq('3-6 编目认出 pptx 载体', listed.find((f) => f.rel.includes('pptx'))?.source_kind, 'pptx')
  // 变异：不按 content_hash 查重 → 3-7 红
  eq('3-7 同内容副本标重复', listed.filter((f) => f.duplicate_of).length, 1)
  const dup = listed.find((f) => f.duplicate_of)
  eq('3-8 重复指向另一份真实文件', !!dup && dup.duplicate_of !== dup.id && listed.some((f) => f.id === dup.duplicate_of), true)

  // 视觉清洗产物的下游入口：只认 md/txt，别回头读脏 PDF
  writeFileSync(join(tmpRoot, '原书.pdf'), '%PDF-1.4 fake')
  const skipped = await catalogCorpus(tmpRoot, { extraDirs: [tmpExtra], skipPdf: true })
  // 变异：skipPdf 不生效 → 3-9 红
  eq('3-9 skipPdf 只收清洗后的文本', skipped.length, 3)
  const withPdf = await catalogCorpus(tmpRoot, { extraDirs: [tmpExtra] })
  eq('3-10 不跳过时 PDF 也在清单里', withPdf.length, 4)
} finally {
  rmSync(tmpRoot, { recursive: true, force: true })
  rmSync(tmpExtra, { recursive: true, force: true })
}

// R59 收尾：编目目录里混进依赖/缓存目录时，不能让它们把 MAX_FILES 名额吃光。
// 实测「--text-dir 传空 → resolve('') = 项目根 → 收了 400 个 node_modules README」。
const tmpNoisy = mkdtempSync(join(tmpdir(), 'akg-corpus-noisy-'))
try {
  mkdirSync(join(tmpNoisy, 'node_modules', 'pkg'), { recursive: true })
  mkdirSync(join(tmpNoisy, '.cache'), { recursive: true })
  writeFileSync(join(tmpNoisy, '正文.clean.md'), '## 第一章\n1. 题目一')
  writeFileSync(join(tmpNoisy, 'node_modules', 'pkg', 'README.md'), '# 这不是语料')
  writeFileSync(join(tmpNoisy, '.cache', 'junk.md'), '缓存垃圾')
  const noisy = await catalogCorpus(tmpNoisy, { skipPdf: true })
  // 变异：递归不跳过噪音目录 → 3-11 红（会收到 3 份）
  eq('3-11 递归跳过 node_modules 与 .cache', noisy.length, 1)
  eq('3-11b 留下的正是清洗产物', noisy[0]?.rel.includes('正文.clean.md'), true)
} finally {
  rmSync(tmpNoisy, { recursive: true, force: true })
}

// 变异：先 resolve 再 filter → 空参数变成「把项目根目录当语料目录」 → 3-12 红
eq('3-12 不传 --text-dir 不产生额外目录', parseTextDirs(undefined).length, 0)
eq('3-12b 只有逗号和空白也不产生目录', parseTextDirs(' , ,  ').length, 0)
eq('3-13 多个目录按逗号拆开', parseTextDirs('a,b').length, 2)

console.log('✅ 语料编目 / 卷组规划测试全部通过')
