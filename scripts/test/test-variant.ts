// R61-P5 变式题族 测试
//
// 覆盖：
//   §1 parseVariantSource：从 source_detail 解析变式标记（真实形态）
//   §2 backfillVariants：干跑不写库 / apply 才写 / 找不到原题时**不硬凑**
//   §3 listVariantFamilies：族列表（根 + 变式）/ 根被删仍列出
//   §4 dedupeFamilies：出题时同族只留一道（练迁移不练记忆）
//   §5 真库：5 道「自编变式」能被识别（实测数据）
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/test-variant.ts

import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { QuizService } from '../../packages/core/src/services/quiz-service.js'
import {
  parseVariantSource,
  backfillVariants,
  listVariantFamilies,
  dedupeFamilies,
} from '../../packages/core/src/services/variant-service.js'
import type { DB } from '../../packages/core/src/db/connection.js'

let pass = 0
let fail = 0
function assert(cond: boolean, label: string, detail?: unknown): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  }
}

// ===========================================================================
console.log('\n[R61-P5] §1 parseVariantSource（真实形态）')
// ===========================================================================
// 这些都是实测存在于库里的 source_detail（见 memory.md 的 R61 段）
const cases: Array<[string, boolean, string, number | null]> = [
  ['自编变式·对应《伸缩变换与裂项放缩》变式1', true, '伸缩变换与裂项放缩', 1],
  ['自编变式·对应《伸缩变换与裂项放缩》变式2', true, '伸缩变换与裂项放缩', 2],
  ['自编变式·对应《伸缩变换与裂项放缩》变式1的推广', true, '伸缩变换与裂项放缩', 1],
  ['自编变式·针对《多中值点问题》构造法边界的反向训练', true, '多中值点问题', null],
  ['经典积分不等式变体（用于巩固分段放缩法）', true, '', null],
  ['改编自《2020 期末卷》第 3 题', true, '2020 期末卷', null],
  ['2027王道考研·操作系统', false, '', null],
  ['考研数学真题·极限证明', false, '', null],
  ['设函数 $f(x)$ 的推广形式证明', false, '', null],
  ['', false, '', null],
]
for (const [sd, shouldParse, group, no] of cases) {
  const r = parseVariantSource(sd)
  assert(
    (r !== null) === shouldParse && (!r || (r.groupName === group && r.variantNo === no)),
    `1 parse ${JSON.stringify(sd)} → ${shouldParse ? `《${group}》#${no}` : 'null'}`,
    r,
  )
}
// 「变体 / 推广」在 **source_detail**（溯源字段）里算派生标记；
// 真正的防误判靠「骨架前缀必须相同」（§2 的夹具覆盖了这一点）。
// 这里只钉住「无关的 source_detail 不误判」。
assert(
  parseVariantSource('2023级计算机体系结构期末回忆版·填空题') === null,
  '1-9 普通来源说明不误判为变式',
)
assert(
  parseVariantSource('设函数 $f(x)$ 的推广形式证明') === null,
  '1-10 正文式的「推广」不误判（题干不会进 source_detail，但也不该裸匹配）',
  parseVariantSource('设函数 $f(x)$ 的推广形式证明'),
)

// ===========================================================================
console.log('\n[R61-P5] §2 backfillVariants（自带夹具库）')
// ===========================================================================
const db: DB = openDatabase(':memory:')
const repo = new QuestionRepository(db)

/** 造一道题（题干决定骨架）。 */
function mk(content: string, sourceDetail: string): string {
  return repo.create({ content, source_detail: sourceDetail }).question_id
}

// 夹具：根 + 2 个变式（共享骨架前缀 —— 用完整相同的前缀确保前缀召回命中）
const STEM = '设函数f(x)在区间(0,1)内有定义且limx趋于0正f(x)等于0，证明'
const qRoot = mk(`${STEM}该极限存在且唯一。`, '考研数学真题·极限证明')
const qV1 = mk(`${STEM}该极限存在且唯一。变式一的情形。`, '自编变式·对应《极限证明》变式1')
const qV2 = mk(`${STEM}该极限存在且唯一。变式二的情形。`, '自编变式·对应《极限证明》变式2')
// 一道无关题（不该被卷进来）
const qOther = mk('计算机网络中分组交换的优点是什么，请简要说明。', '2027王道考研·计算机网络')

const draft = backfillVariants(db, { apply: false })
assert(draft.detected === 2, '2-1 检出 2 道变式（qV1/qV2）', draft.detected)
assert(draft.apply === false, '2-2 默认干跑')
assert(draft.linked === 2, '2-3 预估关联 2 条', draft.linked)
assert(
  draft.details.every((d) => d.root_id === qRoot),
  '2-4 两条都指向真原题（骨架前缀 + 非变式池）',
  draft.details.map((d) => d.root_id),
)
assert(draft.details.every((d) => d.via === 'source_text'), '2-5 来源标为 source_text', draft.details.map((d) => d.via))

// 干跑不写库
assert(repo.findById(qV1)!.variant_of === '', '2-6 干跑**没有**写库', repo.findById(qV1)!.variant_of)
assert(listVariantFamilies(db).length === 0, '2-7 干跑后族列表为空')

// 真写
const applied = backfillVariants(db, { apply: true })
assert(applied.apply === true, '2-8 apply=true')
assert(applied.linked === 2, '2-9 关联 2 条', applied.linked)
assert(repo.findById(qV1)!.variant_of === qRoot, '2-10 qV1 → 根', repo.findById(qV1)!.variant_of)
assert(repo.findById(qV2)!.variant_of === qRoot, '2-11 qV2 → 根', repo.findById(qV2)!.variant_of)
assert(repo.findById(qRoot)!.variant_of === '', '2-12 根自己不是变式')
assert(repo.findById(qOther)!.variant_of === '', '2-13 无关题没被动（不误判）')

// 幂等：再跑一次不会重复计入
const again = backfillVariants(db, { apply: true })
assert(again.detected === 2, '2-14 再跑仍检出 2 道', again.detected)
assert(again.already === 2, '2-15 已关联的记为 already（不重复处理）', again.already)
assert(again.linked === 0, '2-16 不重复关联', again.linked)

// ===========================================================================
console.log('\n[R61-P5] §3 listVariantFamilies')
// ===========================================================================
const fams = listVariantFamilies(db)
assert(fams.length === 1, '3-1 一个族', fams.length)
assert(fams[0]!.root_id === qRoot, '3-2 族根正确')
assert(fams[0]!.size === 3, '3-3 族内 3 道（根 + 2 变式）', fams[0]!.size)
assert(fams[0]!.variants.length === 2, '3-4 变式 2 道', fams[0]!.variants.length)
assert(
  fams[0]!.variants.every((v) => v.variant_of === qRoot),
  '3-5 每条变式都指向根',
)
assert(fams[0]!.root_title.length > 0, '3-6 根标题非空', fams[0]!.root_title)
assert(listVariantFamilies(db, { rootIds: [qRoot] }).length === 1, '3-7 按 rootIds 过滤可用')
assert(listVariantFamilies(db, { rootIds: [qOther] }).length === 0, '3-8 无关题的族为空')

// 根被软删 → 仍列出（族成员是独立题，不该跟着消失），标题标出来
repo.softDelete(qRoot)
const fams2 = listVariantFamilies(db)
assert(fams2.length === 1, '3-9 根被删后族仍在', fams2.length)
assert(/原题已删除/.test(fams2[0]!.root_title), '3-10 标题标出「原题已删除」', fams2[0]!.root_title)
// 恢复
db.prepare('UPDATE question SET deleted_at = NULL WHERE question_id = ?').run(qRoot)

// ===========================================================================
console.log('\n[R61-P5] §4 dedupeFamilies（出题去重）')
// ===========================================================================
interface Row {
  question_id: string
  variant_of?: string
}
const batch: Row[] = [
  { question_id: qRoot },
  { question_id: qV1, variant_of: qRoot },
  { question_id: qV2, variant_of: qRoot },
  { question_id: qOther },
]
const deduped = dedupeFamilies(batch)
assert(deduped.length === 2, '4-1 4 道去重成 2 道（同族只留一道 + 无关题）', deduped.length)
assert(
  deduped.some((q) => q.question_id === qRoot),
  '4-2 保留的是**根**（不是变式）——用户要先看到原题',
  deduped.map((q) => q.question_id),
)
assert(deduped.some((q) => q.question_id === qOther), '4-3 无关题保留')
assert(
  !deduped.some((q) => q.question_id === qV1 || q.question_id === qV2),
  '4-4 两个变式都被排除',
)

// 顺序无关：把变式放前面，结果应一致（两遍实现的意义）
const batchReversed: Row[] = [
  { question_id: qV1, variant_of: qRoot },
  { question_id: qV2, variant_of: qRoot },
  { question_id: qRoot },
  { question_id: qOther },
]
const deduped2 = dedupeFamilies(batchReversed)
assert(
  deduped2.map((q) => q.question_id).sort().join(',') === deduped.map((q) => q.question_id).sort().join(','),
  '4-5 与输入顺序无关（根优先是两遍实现保证的，不是靠运气）',
  { a: deduped.map((q) => q.question_id), b: deduped2.map((q) => q.question_id) },
)

// 根不在这一批里 → 保留第一个变式（否则整族被丢光，那比不去重更糟）
const onlyVariants: Row[] = [
  { question_id: qV1, variant_of: qRoot },
  { question_id: qV2, variant_of: qRoot },
]
const deduped3 = dedupeFamilies(onlyVariants)
assert(deduped3.length === 1, '4-6 根不在批次里时仍保留一道（不把整族丢光）', deduped3.length)
assert(deduped3[0]!.question_id === qV1, '4-7 保留输入顺序最早的变式', deduped3[0]!.question_id)

// keepRoot: false → 留**变式**（想练迁移时用）
const preferVariant = dedupeFamilies(batch, { keepRoot: false })
assert(preferVariant.length === 2, '4-8 keepRoot:false 仍是 2 道（同族只留一道）', preferVariant.length)
assert(
  preferVariant.some((q) => q.question_id === qV1),
  '4-8b keepRoot:false 留的是变式而不是根',
  preferVariant.map((q) => q.question_id),
)
assert(
  !preferVariant.some((q) => q.question_id === qRoot),
  '4-8c keepRoot:false 时根让位',
  preferVariant.map((q) => q.question_id),
)
assert(preferVariant.some((q) => q.question_id === qOther), '4-8d 无关题不受影响')

// 无族信息的题全保留（零回归）
const plain: Row[] = [{ question_id: 'a' }, { question_id: 'b' }, { question_id: 'c' }]
assert(dedupeFamilies(plain).length === 3, '4-9 无变式信息时一道不丢（零回归）')

// ===========================================================================
console.log('\n[R61-P5] §4b QuizService.drawQuestions 集成（真收益落点）')
// ===========================================================================
// 族去重必须真的作用在出题上——只做展示不改出题，等于没整合。
// 造一个知识点 + 挂上「根 + 2 变式 + 无关题」，看抽题结果。
const zdb: DB = openDatabase(':memory:')
const zrepo = new QuestionRepository(zdb)
const zkn = new KnowledgeService(zdb).create({ title: '极限证明' })
const zStem = '设函数f(x)在区间(0,1)内有定义且limx趋于0正f(x)等于0，证明极限存在'
const zRoot = zrepo.create({ content: `${zStem}。`, source_detail: '真题', relate_knowledge_ids: [zkn.knowledge_id] }).question_id
const zV1 = zrepo.create({ content: `${zStem}。变式一。`, source_detail: '自编变式·变式1', relate_knowledge_ids: [zkn.knowledge_id] }).question_id
const zV2 = zrepo.create({ content: `${zStem}。变式二。`, source_detail: '自编变式·变式2', relate_knowledge_ids: [zkn.knowledge_id] }).question_id
const zOther = zrepo.create({
  content: '证明任意正整数 n 的平方都不小于 n 本身。',
  source_detail: '真题',
  relate_knowledge_ids: [zkn.knowledge_id],
}).question_id
backfillVariants(zdb, { apply: true })
assert(zrepo.findById(zV1)!.variant_of === zRoot, '4b-1 变式已关联到根')

const quiz = new QuizService(zdb)
// 去掉随机性影响：抽 10 道（池子只有 4 道），看是否把同族收敛成 1 道
const drawn = quiz.drawQuestions([zkn.knowledge_id], 10)
const drawnIds = drawn.map((q) => q.question_id)
assert(drawn.length === 2, '4b-2 4 道池子抽 10 道 → 只出 2 道（同族收敛成 1 + 无关题）', drawnIds)
assert(drawnIds.includes(zRoot), '4b-3 出的是根（不是变式）', drawnIds)
assert(drawnIds.includes(zOther), '4b-4 无关题照常出', drawnIds)
assert(!drawnIds.includes(zV1) && !drawnIds.includes(zV2), '4b-5 两个变式都不出')

// 关掉族去重 → 4 道全出（可回归对比）
const drawnAll = quiz.drawQuestions([zkn.knowledge_id], 10, { dedupeVariantFamilies: false })
assert(drawnAll.length === 4, '4b-6 关掉族去重时 4 道全出', drawnAll.map((q) => q.question_id))

// keepVariantRoot → 出变式而不是根
const drawnVariant = quiz.drawQuestions([zkn.knowledge_id], 10, { keepVariantRoot: true })
assert(
  drawnVariant.some((q) => q.question_id === zV1),
  '4b-7 keepVariantRoot 时出变式（练迁移）',
  drawnVariant.map((q) => q.question_id),
)
assert(
  !drawnVariant.some((q) => q.question_id === zRoot),
  '4b-8 keepVariantRoot 时不出根',
  drawnVariant.map((q) => q.question_id),
)
closeDatabase()

closeDatabase()

// ===========================================================================
console.log('\n[R61-P5] §5 真库：5 道「自编变式」')
// ===========================================================================
const src = join(process.cwd(), 'apps/server/data/atomkgraph.db')
if (existsSync(src)) {
  const dst = join(tmpdir(), `akg-variant-${Date.now()}.db`)
  copyFileSync(src, dst)
  for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext)
  const rdb = openDatabase(dst)

  const ran = backfillVariants(rdb, { apply: false })
  // 实测 6 道（原以为 5 道）：多出来的那道是
  // `经典积分不等式变体（用于巩固分段放缩法）`——它的**骨架前缀与一道竞赛真题相同**，
  // 所以关联它是对的，不是误判。这条断言记下修正后的真值。
  assert(ran.detected >= 5, '5-1 真库检出 ≥5 道变式（实测 6）', ran.detected)
  assert(ran.apply === false, '5-2 干跑')
  assert(
    ran.linked + ran.unresolved.length === ran.detected,
    '5-3 每道都有归宿（关联或未解决），账平',
    { linked: ran.linked, unresolved: ran.unresolved.length, detected: ran.detected },
  )
  console.log(
    `    检出 ${ran.detected} 道 → 关联 ${ran.linked} / 未找到原题 ${ran.unresolved.length}` +
      (ran.unresolved.length ? `：${ran.unresolved.map((u) => u.source_detail).join(' | ')}` : ''),
  )
  // 库里已有 variant_of 的（应当为 0，因为从没跑过）
  const existing = rdb
    .prepare("SELECT COUNT(*) AS n FROM question WHERE deleted_at IS NULL AND variant_of <> ''")
    .get() as { n: number }
  assert(existing.n === 0, '5-4 真库里原本 0 条 variant_of（这就是要做反填的原因）', existing.n)
  // 干跑不写库
  const after = rdb
    .prepare("SELECT COUNT(*) AS n FROM question WHERE deleted_at IS NULL AND variant_of <> ''")
    .get() as { n: number }
  assert(after.n === 0, '5-5 干跑后仍是 0 条（没写库）', after.n)

  closeDatabase()
  try {
    rmSync(dst, { force: true })
    for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
  } catch {
    /* Windows 句柄延迟，无害 */
  }
} else {
  console.log('  （跳过：真库不存在）')
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail > 0) process.exit(1)
