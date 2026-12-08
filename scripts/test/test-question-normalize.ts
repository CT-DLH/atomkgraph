// 题目字段归一化（R23）测试：纯函数 + 写入路径 + **数据迁移**。
// 运行：npx tsx scripts/test-question-normalize.ts
//
// 这个模块承担两件「会改用户数据」的事：
//   ① 写入时把 AI 的脏格式（`type: 'choice'` / 选项写在题干里）纠正成干净结构；
//   ② 开库时把**存量**脏数据也搬一遍。
// 两者都可能**不可逆地改写正文**，所以测试既覆盖「该归一的一定归一」，
// 也覆盖「不该动的一个字符都不能动」——后者往往才是真出问题的地方。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { SCHEMA_VERSION } from '../../packages/core/src/db/schema.js'
import type { DB } from '../../packages/core/src/db/connection.js'
import {
  normalizeQuestionType,
  normalizeOptions,
  stripOptionPrefix,
  splitInlineOptions,
  normalizeQuestionFields,
  questionFingerprint,
  QUESTION_TYPES,
} from '../../packages/core/src/index.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'

let ok = 0
let bad = 0
function check(cond: unknown, msg: string, extra = ''): void {
  if (cond) {
    ok++
    console.log(`✅ ${msg}${extra ? `  -> ${extra}` : ''}`)
  } else {
    bad++
    console.log(`❌ ${msg}${extra ? `  -> ${extra}` : ''}`)
  }
}

// ───────────────────────────────────────────────────────────────────────────
// A. normalizeQuestionType：别名收敛到 4 个合法值
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[A] 题型归一')
check(normalizeQuestionType('single') === 'single', '[A1] 合法值原样通过')
check(normalizeQuestionType('judge') === 'judge', '[A2] judge 保留')
// 这四个是库里**真实出现过**的脏值（实测 2026-10-12）
check(normalizeQuestionType('choice') === 'single', '[A3] choice → single（库里 42 道这么写的）')
check(normalizeQuestionType('single_choice') === 'single', '[A4] single_choice → single')
check(normalizeQuestionType('multi_choice') === 'multiple', '[A5] multi_choice → multiple')
check(normalizeQuestionType('tf') === 'judge', '[A6] tf → judge')
check(normalizeQuestionType('essay') === 'short', '[A7] essay → short（不自动判分）')
check(normalizeQuestionType('fill_blank') === 'short', '[A8] fill_blank → short')
check(normalizeQuestionType('calculation') === 'short', '[A9] calculation → short')
check(normalizeQuestionType('matching') === 'short', '[A10] matching → short')
check(normalizeQuestionType('proof') === 'short', '[A11] proof → short')
check(normalizeQuestionType('  CHOICE  ') === 'single', '[A12] 大小写与空白被容忍')
check(normalizeQuestionType('Single-Choice') === 'single', '[A13] 连字符/空格统一成下划线')
check(normalizeQuestionType('乱七八糟') === 'short', '[A14] 认不出 → short（与「不自动判分」同一处理，最安全）')
check(normalizeQuestionType(undefined) === 'short', '[A15] undefined → short')
check(normalizeQuestionType(42) === 'short', '[A16] 非字符串 → short')
check(normalizeQuestionType('闻所未闻的题型', 'single') === 'single', '[A17] 认不出时可指定兜底值')
check(
  QUESTION_TYPES.length === 4 && normalizeQuestionType('multiple') === 'multiple',
  '[A18] 只有 4 个合法题型',
  QUESTION_TYPES.join('/'),
)

// ───────────────────────────────────────────────────────────────────────────
// B. normalizeOptions：数组净化 + 剥标号
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[B] 选项归一')
check(
  JSON.stringify(normalizeOptions(['甲', '乙'])) === JSON.stringify(['甲', '乙']),
  '[B1] 干净数组原样通过',
)
check(
  JSON.stringify(normalizeOptions(['A. 甲', 'B、乙', 'C）丙', '（D）丁'])) ===
    JSON.stringify(['甲', '乙', '丙', '丁']),
  '[B2] 剥掉遗留的 A. / B、/ C） / （D） 标号（否则界面会「A A. 甲」双字母）',
  JSON.stringify(normalizeOptions(['A. 甲', 'B、乙', 'C）丙', '（D）丁'])),
)
check(
  JSON.stringify(normalizeOptions(['- A. 甲', '1. B. 乙'])) === JSON.stringify(['甲', '乙']),
  '[B3] 连 markdown 列表符一起剥',
)
check(
  JSON.stringify(normalizeOptions(['甲\n乙', '丙'])) === JSON.stringify(['甲', '乙', '丙']),
  '[B4] 一个元素里塞了多个选项 → 按行展开',
)
check(
  JSON.stringify(normalizeOptions([' 甲 ', '', '  ', null, '乙'])) === JSON.stringify(['甲', '乙']),
  '[B5] trim + 去空项 + 丢掉 null',
)
check(JSON.stringify(normalizeOptions('not-json')) === '[]', '[B6] 非 JSON 字符串 → 空数组（不抛错）')
check(JSON.stringify(normalizeOptions(undefined)) === '[]', '[B7] undefined → 空数组')
check(JSON.stringify(normalizeOptions({ a: 1 })) === '[]', '[B8] 非数组 → 空数组')
check(
  JSON.stringify(normalizeOptions('["A. 甲","乙"]')) === JSON.stringify(['甲', '乙']),
  '[B9] JSON 字符串也能解析',
)
// 幂等：迁移与写入都会反复经过它
check(
  JSON.stringify(normalizeOptions(normalizeOptions(['A. 甲', '乙']))) ===
    JSON.stringify(normalizeOptions(['A. 甲', '乙'])),
  '[B10] 幂等：跑两次结果一致',
)
check(stripOptionPrefix('A) 甲') === '甲', '[B11] stripOptionPrefix 单独可用')
check(stripOptionPrefix('Apple') === 'Apple', '[B12] 没有标号的正文不被误剥（Apple 不是选项标号）')
check(stripOptionPrefix('A') === 'A', '[B13] 单个字母 A 不被误剥（缺分隔符）')

// ───────────────────────────────────────────────────────────────────────────
// C. splitInlineOptions：从题干里搬选项（**会改正文**，必须保守）
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[C] 内嵌选项剥离')

{
  const src = '以下哪个信号不能被捕获？\nA. SIGINT\nB. SIGKILL\nC. SIGALRM'
  const r = splitInlineOptions(src)
  check(r.options.length === 3, '[C1] 三行 A/B/C 被识别为选项', `n=${r.options.length}`)
  check(r.content === '以下哪个信号不能被捕获？', '[C2] 题干只留下真题干', JSON.stringify(r.content))
  check(
    JSON.stringify(r.options) === JSON.stringify(['SIGINT', 'SIGKILL', 'SIGALRM']),
    '[C3] 选项内容已剥掉 A. 前缀',
    JSON.stringify(r.options),
  )
}
{
  // Markdown 习惯：选项之间夹空行，不该被判为「断开」
  const r = splitInlineOptions('题干\nA. 甲\n\nB. 乙\n\nC. 丙')
  check(r.options.length === 3 && r.content === '题干', '[C4] 选项之间的空行不算断开', JSON.stringify(r.options))
}
{
  // 只有一个 A. 行：更可能是正文编号，不动
  const src = '题干\nA. 这是正文里的编号，不是选项'
  const r = splitInlineOptions(src)
  check(r.options.length === 0 && r.content === src, '[C5] 只识别出 1 个 → 整体不动（避免误伤正文）')
}
{
  // 不连续（A、B、D）：断开后又出现行首标号 → 整体放弃
  const src = '题干\nA. 甲\nB. 乙\nD. 丁'
  const r = splitInlineOptions(src)
  check(r.options.length === 0 && r.content === src, '[C6] 跳字母（A、B、D）→ 整体放弃，不搬走一半')
}
{
  // 正文里出现「见 A. 节」，但不在选项区
  const src = '详细推导见 A. 节与 B. 节的说明。\n这里继续正文。'
  const r = splitInlineOptions(src)
  check(r.options.length === 0, '[C7] 正文中的行内「A. 节」不被当作选项', `n=${r.options.length}`)
}
{
  // 完全没有选项
  const src = '简述信号处理函数编写的 5 条安全准则。'
  const r = splitInlineOptions(src)
  check(r.content === src && r.options.length === 0, '[C8] 无选项的题干原样返回')
}
{
  // 选项跟在正文段落后（中间隔一行普通文字）→ 那段文字之后才是选项区
  const src = '题干第一行。\n补充说明。\nA. 甲\nB. 乙'
  const r = splitInlineOptions(src)
  check(
    r.content === '题干第一行。\n补充说明。' && r.options.length === 2,
    '[C9] 题干多行 + 选项区，题干完整保留',
    JSON.stringify(r.content),
  )
}
{
  // 幂等：剥离后再剥一次必须没有变化（迁移可能被触发多次）
  const once = splitInlineOptions('题干\nA. 甲\nB. 乙')
  const twice = splitInlineOptions(once.content)
  check(twice.content === once.content && twice.options.length === 0, '[C10] 剥离结果再剥一次是空操作')
}
{
  // 一行里塞了多个选项（用**双空格**分隔）——实测残留在题干里过
  const src = '题干\nA. 进程的基本状态  B. 进程控制块  C. 多道程序设计  D. 进程的优先权'
  const r = splitInlineOptions(src)
  check(r.options.length === 4, '[C11a] 一行内的多个选项（双空格分隔）被拆开识别', `n=${r.options.length}`)
  check(
    JSON.stringify(r.options) === JSON.stringify(['进程的基本状态', '进程控制块', '多道程序设计', '进程的优先权']),
    '[C11b] 拆开后内容与顺序正确',
    JSON.stringify(r.options),
  )
  check(r.content === '题干', '[C11c] 题干依然干净', JSON.stringify(r.content))
}
{
  // 单空格的正文引用不能拆（这是「宁可漏剥不可误剥」的关键护栏）
  const src = '题干：题干提到 A. 甲和 B. 乙两种情形，请说明区别。'
  const r = splitInlineOptions(src)
  check(r.options.length === 0 && r.content === src, '[C12] 单空格的正文引用不拆、不剥', JSON.stringify(r.content))
}
{
  // 一行里「题干 + 双空格 + 多个选项」
  const src = '选择题：以下正确的是  A. 甲  B. 乙'
  const r = splitInlineOptions(src)
  check(
    r.content === '选择题：以下正确的是' && r.options.length === 2,
    '[C13] 题干与选项同行时，同行的前言保留在题干里',
    JSON.stringify(r.content),
  )
}
{
  // 「紧贴型」选项：真实第 6 章 6.2.4 的两道题（OCR 把 A/B/C/D 贴在前一项末尾，
  // 甚至写成 `.A `）。判据要求「整行 ≥40 字 + 含括弧空位 + 至少 A/B/C 连续」。
  const src =
    '域名系统（DNS）的组成不包括（）.A 域名空问B. 分布式数据库 C. 域名服务器D.从内部 IP 地址到外部 IP 地址的翻译程序'
  const r = splitInlineOptions(src)
  check(r.options.length === 4, '[C14a] 紧贴型选项被拆成 4 个', `n=${r.options.length}`)
  check(
    JSON.stringify(r.options) ===
      JSON.stringify(['域名空问', '分布式数据库', '域名服务器', '从内部 IP 地址到外部 IP 地址的翻译程序']),
    '[C14b] 紧贴型选项内容与顺序正确',
    JSON.stringify(r.options),
  )
  check(r.content === '域名系统（DNS）的组成不包括（）.', '[C14c] 题干只留到括弧空位', JSON.stringify(r.content))

  // 中文句号形态：` A。最开始…B。 最后…C. 目的…D. 不确定`
  const src2 =
    '在DNS的递归查询中，由（）给客户端返回地址 A。最开始违接的服务器B。 最后违接的服务累 C. 目的地址所在服务器D. 不确定'
  const r2 = splitInlineOptions(src2)
  check(r2.options.length === 4 && r2.options[3] === '不确定', '[C14d] 句号分隔的紧贴型选项同样拆开', JSON.stringify(r2.options))

  // 不该动：含「维生素B.」但没有括弧空位 → 不是选择题
  const src3 = '维生素B. 缺乏会导致贫血，请结合代谢途径说明其机制与常见临床表现。'
  const r3 = splitInlineOptions(src3)
  check(r3.options.length === 0 && r3.content === src3, '[C14e] 无括弧空位的长句不拆（宁可漏剥）')
}

// ───────────────────────────────────────────────────────────────────────────
// D. normalizeQuestionFields：题型 / 题干 / 选项三者一起看
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[D] 整体归一')
{
  const r = normalizeQuestionFields({
    type: 'choice',
    content: '题干\nA. 甲\nB. 乙',
    options: [],
  })
  check(r.type === 'single', '[D1] 题型收敛')
  check(r.content === '题干', '[D2] 题干里的选项被搬走')
  check(JSON.stringify(r.options) === JSON.stringify(['甲', '乙']), '[D3] 选项落到 options')
}
{
  // 已经规范的输入：一个字符都不动
  const r = normalizeQuestionFields({ type: 'multiple', content: '题干', options: ['甲', '乙'] })
  check(r.content === '题干' && r.options.length === 2, '[D4] 已规范数据保持不变')
}
{
  // 简答题：即使正文里有 A./B. 也不动（不是选择题）
  const content = '论述题。\nA. 甲\nB. 乙'
  const r = normalizeQuestionFields({ type: 'essay', content, options: [] })
  check(r.type === 'short' && r.content === content && r.options.length === 0, '[D5] 非选择题不做内嵌剥离')
}

// ───────────────────────────────────────────────────────────────────────────
// E. 写入路径：create / update 就落干净
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[E] 写入路径')
const mem: DB = openDatabase(':memory:')
const qrepo = new QuestionRepository(mem)
{
  const q = qrepo.create({
    type: 'choice' as never, // 模拟 AI 传脏题型
    content: '下列哪个是 SIGKILL 的编号？\nA. 2\nB. 9\nC. 14\nD. 17',
    options: ['A. 2', 'B. 9', 'C. 14', 'D. 17'],
    answer: 'B',
  })
  check(q.type === 'single', '[E1] create 归一题型', q.type)
  check(
    q.content === '下列哪个是 SIGKILL 的编号？',
    '[E2] create 把题干里的选项搬进 options（题干只剩真题干）',
    JSON.stringify(q.content),
  )
  check(
    JSON.stringify(q.options) === JSON.stringify(['2', '9', '14', '17']),
    '[E3] 选项剥掉字母前缀（避免界面双字母）',
    JSON.stringify(q.options),
  )
  check(
    q.content_hash ===
      questionFingerprint({ content: q.content, options: q.options, answer: q.answer }),
    '[E4] content_hash = 整题指纹（归一后的题干 + 选项 + 答案）',
  )
}
{
  // 反例护栏：更新时只改选项，题干里的「2 分」之类不能被误剥
  const q = qrepo.create({ type: 'single', content: '（本题 2 分）求值。', options: ['甲', '乙'] })
  const updated = qrepo.update(q.question_id, { options: ['丙', '丁'] })
  check(updated?.content === '（本题 2 分）求值。', '[E5] 只改 options 不动题干', JSON.stringify(updated?.content))
  check(
    JSON.stringify(updated?.options) === JSON.stringify(['丙', '丁']),
    '[E6] 只改 options 生效',
    JSON.stringify(updated?.options),
  )
  check(
    updated?.content_hash !== q.content_hash,
    '[E7] 新口径：只改选项 → content_hash 也变（整题指纹，这正是变体题不再撞指纹的关键）',
  )
  check(
    updated?.content_hash ===
      questionFingerprint({
        content: updated?.content ?? '',
        options: updated?.options ?? [],
        answer: updated?.answer ?? '',
      }),
    '[E7b] 重算后仍是整题指纹',
  )
}
{
  // 更新时把选项塞进 content：应当被搬到 options 并把题干改短
  const q = qrepo.create({ type: 'single', content: '题干占位', options: ['甲', '乙'] })
  const updated = qrepo.update(q.question_id, {
    content: '新题干\nA. 一\nB. 二\nC. 三',
    options: [],
  })
  check(updated?.content === '新题干', '[E8] update 也做内嵌剥离', JSON.stringify(updated?.content))
  check(
    JSON.stringify(updated?.options) === JSON.stringify(['一', '二', '三']),
    '[E9] 新选项覆盖旧的空数组',
    JSON.stringify(updated?.options),
  )
  check(
    updated?.content_hash ===
      questionFingerprint({
        content: updated?.content ?? '',
        options: updated?.options ?? [],
        answer: updated?.answer ?? '',
      }),
    '[E10] 题干被改短 → 整题指纹重新计算',
  )
}
{
  // 只改题型：不传 content/options 时不得改动正文
  const q = qrepo.create({ type: 'single', content: '题干\nA. 甲\nB. 乙', options: [] })
  const before = q.content
  const updated = qrepo.update(q.question_id, { type: 'multiple' })
  check(updated?.type === 'multiple', '[E11] 只改题型生效')
  check(updated?.content === before, '[E12] 只改题型不改题干（本次未显式传 content）')
}
{
  // options 非空、题干里又抄了一份（实测 22 道是这个形态）：两边一致 → 删掉题干里的重复
  const q = qrepo.create({
    type: 'single',
    content: '题干\nA. 甲\nB. 乙',
    options: ['A. 甲', 'B. 乙'],
  })
  check(q.content === '题干', '[E13a] options 与题干重复且一致 → 题干里的重复被删', JSON.stringify(q.content))
  check(
    JSON.stringify(q.options) === JSON.stringify(['甲', '乙']),
    '[E13b] options 里的 A. 前缀被剥掉（否则界面双字母）',
    JSON.stringify(q.options),
  )
}
{
  // 两边内容不一致 → 保守不动（删哪边都是猜）
  const q = qrepo.create({ type: 'single', content: '题干\nA. 甲\nB. 乙', options: ['丙', '丁'] })
  check(
    q.content === '题干\nA. 甲\nB. 乙' && JSON.stringify(q.options) === JSON.stringify(['丙', '丁']),
    '[E14] options 与题干不一致 → 一个字都不动',
    JSON.stringify(q.content),
  )
}
mem.close()

// ───────────────────────────────────────────────────────────────────────────
// F. 迁移：把**存量**脏数据（v13 老形态）搬到新结构
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[F] 存量迁移')

const dir = mkdtempSync(join(tmpdir(), 'akg-qnorm-'))
const file = join(dir, 'mig.db')

/** 直接写库伪造「迁移前」的形态：绕过归一，模拟历史数据。 */
function seedLegacy(): void {
  const db: DB = openDatabase(file)
  const repo = new QuestionRepository(db)
  const rows: Array<{ type: string; content: string; options: string; answer: string }> = [
    // 形态 A（实测 20 道）：options 空，选项全赖在题干里
    { type: 'choice', content: '以下哪个信号不能被捕获？\nA. SIGINT\nB. SIGKILL\nC. SIGALRM', options: '[]', answer: 'B' },
    { type: 'single_choice', content: '按下 Ctrl-C 发送的信号是？\nA. SIGKILL\nB. SIGTSTP\nC. SIGINT\nD. SIGQUIT', options: '[]', answer: 'C' },
    // 形态 B（实测 22 道）：options 有值**且带 A. 前缀**，题干里又抄了一份
    { type: 'choice', content: '下列哪个是互斥锁？\nA. mutex\nB. semaphore\nC. condition', options: JSON.stringify(['A. mutex', 'B. semaphore', 'C. condition']), answer: 'A' },
    // 形态 C：非选择题，正文里有「A. 节」这种正文编号，绝不能被当选项；
    //         但它**确实有选项池**（匹配题）—— options 里的前缀仍要清掉
    { type: 'essay', content: '论述题：正文里提到 A. 节，但没有规整选项。', options: '[]', answer: '略' },
    { type: 'matching', content: '请指出下列各值位于哪一段中。\nI. 全局变量\nII. 局部变量', options: JSON.stringify(['A. PCB', 'B. 正文段', 'C. 堆段']), answer: 'A' },
    { type: 'fill_blank', content: '填空题：______ 是互斥锁。', options: '[]', answer: 'mutex' },
  ]
  for (const r of rows) {
    const q = repo.create({ content: '占位', type: 'single' })
    // 老形态：脏 type + 各自的 options/content 组合
    db.prepare('UPDATE question SET type = ?, options = ?, content = ? WHERE question_id = ?').run(
      r.type,
      r.options,
      r.content,
      q.question_id,
    )
  }
  db.close()
}

interface MigRow {
  question_id: string
  type: string
  content: string
  options: string
  answer: string
  content_hash: string
}

/** 迁移后读回全部题目（按 content 排序——create_time 同毫秒，不能用来定序）。 */
function readBack(): MigRow[] {
  const db: DB = openDatabase(file)
  const rows = db
    .prepare(
      'SELECT question_id, type, content, options, answer, content_hash FROM question ORDER BY content, question_id',
    )
    .all() as MigRow[]
  db.close()
  return rows
}

try {
  seedLegacy()
  const first = readBack()
  const optList = (r?: MigRow): string[] => {
    try {
      const v = JSON.parse(r?.options ?? '[]')
      return Array.isArray(v) ? (v as string[]) : []
    } catch {
      return []
    }
  }
  const findOpt = (kw: string): MigRow | undefined => first.find((r) => optList(r).includes(kw))
  const findText = (kw: string): MigRow | undefined => first.find((r) => r.content.includes(kw))

  const sig = findOpt('SIGKILL')
  check(sig?.type === 'single', '[F1] 迁移收敛题型 choice → single', sig?.type)
  check(sig?.content === '以下哪个信号不能被捕获？', '[F2] 迁移把选项从题干搬走', JSON.stringify(sig?.content))
  check(
    JSON.stringify(optList(sig)) === JSON.stringify(['SIGINT', 'SIGKILL', 'SIGALRM']),
    '[F3] 选项落进 options 并剥掉前缀',
    JSON.stringify(optList(sig)),
  )
  check(
    sig?.content_hash ===
      questionFingerprint({
        content: sig?.content ?? '',
        options: optList(sig),
        answer: sig?.answer ?? '',
      }),
    '[F4] 迁移后 content_hash = 整题指纹（题干 + 选项 + 答案），与写入路径同口径',
  )

  const ctrl = findOpt('SIGTSTP')
  check(ctrl?.type === 'single', '[F5] single_choice → single', ctrl?.type)
  check(optList(ctrl).length === 4, '[F6] 四选项都被搬走', JSON.stringify(optList(ctrl)))

  // 形态 B：options 本来就有值（带前缀）+ 题干重复
  const dup = findOpt('semaphore')
  check(
    JSON.stringify(optList(dup)) === JSON.stringify(['mutex', 'semaphore', 'condition']),
    '[F7] options 已存在时，仍会剥掉它自带的 A. 前缀（界面不再双字母）',
    JSON.stringify(optList(dup)),
  )
  check(
    dup?.content === '下列哪个是互斥锁？',
    '[F8] 题干里那份**重复**的选项被删（与 options 一致才敢删）',
    JSON.stringify(dup?.content),
  )

  const essay = findText('论述题')
  check(essay?.type === 'short', '[F9] essay → short', essay?.type)
  check(
    essay?.content === '论述题：正文里提到 A. 节，但没有规整选项。',
    '[F10] 非选择题正文一个字都没动（含「A. 节」这种正文编号）',
    JSON.stringify(essay?.content),
  )
  check(essay?.options === '[]', '[F11] 非选择题 options 仍为空')

  const fill = findText('填空题')
  check(fill?.type === 'short' && fill?.content.includes('______'), '[F12] fill_blank → short 且正文不变')

  // 非选择题但**有选项池**（匹配题）：options 的前缀要清掉，题干一个字不动
  const matching = findText('请指出下列各值')
  check(matching?.type === 'short', '[F12a] matching → short', matching?.type)
  check(
    JSON.stringify(optList(matching)) === JSON.stringify(['PCB', '正文段', '堆段']),
    '[F12b] 非选择题的 options 同样剥掉 A. 前缀（选项池也是选项）',
    JSON.stringify(optList(matching)),
  )
  check(
    matching?.content === '请指出下列各值位于哪一段中。\nI. 全局变量\nII. 局部变量',
    '[F12c] 非选择题的题干不参与剥离（罗马数字编号不是 A/B/C 选项）',
    JSON.stringify(matching?.content),
  )

  // 幂等：反复开库不许再改
  const second = readBack()
  const third = readBack()
  check(
    JSON.stringify(second) === JSON.stringify(first) && JSON.stringify(third) === JSON.stringify(first),
    '[F13] 幂等：重复打开数据库不再二次搬运',
  )

  // 迁移后不该再有非法题型
  const db2: DB = openDatabase(file)
  const illegal = (
    db2.prepare("SELECT COUNT(*) AS n FROM question WHERE type NOT IN ('judge','single','multiple','short')").get() as {
      n: number
    }
  ).n
  const ver = (db2.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value
  db2.close()
  check(illegal === 0, '[F14] 迁移后无非法题型残留', `n=${illegal}`)
  check(ver === String(SCHEMA_VERSION), `[F15] schema_version = ${SCHEMA_VERSION}`, ver)

  // options 非空的规范题在迁移里完全不变
  {
    const db3: DB = openDatabase(file)
    const repo = new QuestionRepository(db3)
    const q = repo.create({ type: 'single', content: '干净题干', options: ['甲', '乙'] })
    db3.close()
    const db4: DB = openDatabase(file)
    const row = db4.prepare('SELECT options, content FROM question WHERE question_id = ?').get(q.question_id) as {
      options: string
      content: string
    }
    db4.close()
    check(
      JSON.stringify(JSON.parse(row.options)) === JSON.stringify(['甲', '乙']) && row.content === '干净题干',
      '[F16] 新建的规范题经过迁移后完全不变',
    )
  }
} finally {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* Windows 句柄释放延迟，留给系统清 temp */
  }
}

console.log(`\n总计 ${ok}/${ok + bad} 通过`)
if (bad > 0) process.exit(1)
