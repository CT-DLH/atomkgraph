// 语料编目 / 卷组规划 的纯函数测试
//
// 只测两处必须由代码守的东西：
//   1. `readHints` —— 从文件名读卷别。合订卷被判成「纯答案册」会把整组题目丢掉；
//   2. `normalizePlan` —— 覆盖完整性、重复认领、pair 结构、以及「文本层不可读不等于残缺」的救援。
//
// 不测真实的模型输出（那是一次性的、会漂移的），只测「模型给出各种烂结果时代码怎么收场」。
//
// 运行：npx tsx scripts/test-corpus.ts

import {
  readHints,
  normalizePlan,
  type CorpusFile,
  type CorpusPlan,
} from '../packages/core/src/ingest/corpus.js'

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

console.log('✅ 语料编目 / 卷组规划测试全部通过')
