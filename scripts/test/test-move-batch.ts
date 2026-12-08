// 树形重组 / 批量 / 关系迁移 测试
//
// 背景：过去调整树形只能「建新节点 → 搬内容 → 删旧节点 → 重连关系」，
// 一次重组 9 个节点 + 7 条关系，还丢复习记录。本轮补齐了移动、批量、关系迁移。
//
// 纯内存 DB，不依赖 LLM / 向量索引 / HTTP。
// 运行：npx tsx scripts/test-move-batch.ts

import {
  openDatabase,
  KnowledgeService,
  KnowledgeMoveError,
  QuestionRepository,
} from '../../packages/core/src/index.js'
import { runBatchOps } from '../../apps/server/src/batch.js'

let pass = 0
let failed = 0
function check(cond: unknown, msg: string, detail = ''): void {
  if (cond) {
    pass++
    console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`)
  } else {
    failed++
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}

const db = openDatabase(':memory:')
const knowledge = new KnowledgeService(db)
const questions = new QuestionRepository(db)

// ---------------------------------------------------------------------------
// 建一棵测试树
//
// 数学
//   ├─ 微积分
//   │    └─ 极限
//   │         └─ 泰勒展开
//   └─ 线性代数
// ---------------------------------------------------------------------------
const math = knowledge.create({ title: '数学' })
const calc = knowledge.create({ title: '微积分', parent_id: math.knowledge_id })
const limit = knowledge.create({ title: '极限', parent_id: calc.knowledge_id })
const taylor = knowledge.create({ title: '泰勒展开', parent_id: limit.knowledge_id })
const linalg = knowledge.create({ title: '线性代数', parent_id: math.knowledge_id })
check(true, '[0] 已建立测试树（4 层 + 1 分支）')

// --- [1] 基本移动：子树跟随 -------------------------------------------------
const r1 = knowledge.move(calc.knowledge_id, linalg.knowledge_id)
check(r1.ok, '[1] 微积分 → 挂到线性代数下', r1.error ?? '')
const calcAfter = knowledge.get(calc.knowledge_id)!
check(calcAfter.parent_id === linalg.knowledge_id, '[1b] parent_id 已更新')
check(
  r1.moved_descendants === 2,
  '[1c] 带走了 2 个后代（极限 + 泰勒展开）',
  `实际 ${r1.moved_descendants}`,
)
// 后代的 parent_id 没被改（它们是靠父链跟随的），但路径确实变了
check(
  knowledge.get(limit.knowledge_id)!.parent_id === calc.knowledge_id,
  '[1d] 后代自身 parent_id 不变（靠父链跟随）',
)

// --- [2] 环路防护 -----------------------------------------------------------
const selfMove = knowledge.move(calc.knowledge_id, calc.knowledge_id)
check(!selfMove.ok && selfMove.code === 'SELF_PARENT', '[2] 不能挂到自己', selfMove.error ?? '')

const cycleMove = knowledge.move(math.knowledge_id, taylor.knowledge_id)
check(!cycleMove.ok && cycleMove.code === 'CYCLE', '[2b] 不能挂到自己的子孙下（成环）', cycleMove.error ?? '')

// update() 走同样校验，且抛异常（路由据此回落 400 而不是 500）
let threw = ''
try {
  knowledge.update(math.knowledge_id, { parent_id: taylor.knowledge_id })
} catch (e) {
  threw = e instanceof KnowledgeMoveError ? e.code : 'WRONG_TYPE'
}
check(threw === 'CYCLE', '[2c] update({parent_id}) 成环时抛 KnowledgeMoveError(CYCLE)', threw)

const notFound = knowledge.move(math.knowledge_id, 'kn_nope')
check(!notFound.ok && notFound.code === 'PARENT_NOT_FOUND', '[2d] 父节点不存在时被拒', notFound.error ?? '')

// --- [3] 移到顶层 -----------------------------------------------------------
const toTop = knowledge.move(calc.knowledge_id, null)
check(toTop.ok, '[3] 移到顶层（parent_id=null）', toTop.error ?? '')
check(knowledge.get(calc.knowledge_id)!.parent_id === null, '[3b] parent_id 已置空')
// 复位，后面还要用
knowledge.move(calc.knowledge_id, math.knowledge_id)

// --- [4] sort_order / pos_x / pos_y 可写 -----------------------------------
const sorted = knowledge.update(linalg.knowledge_id, { sort_order: 5, pos_x: 120, pos_y: -40 })
check(sorted?.sort_order === 5, '[4] sort_order 可写', `实际 ${sorted?.sort_order}`)
check(sorted?.pos_x === 120 && sorted?.pos_y === -40, '[4b] pos_x / pos_y 可写')

// --- [5] PATCH 语义：未传字段保持原值 ---------------------------------------
const tagNode = knowledge.create({ title: '带标签', tag_ids: ['tg_a', 'tg_b'], difficulty: 0.3 })
const patchTitle = knowledge.update(tagNode.knowledge_id, { title: '改了标题' })
check(
  patchTitle?.tag_ids.length === 2 && patchTitle?.difficulty === 0.3,
  '[5] PATCH：只传 title 时 tag_ids / difficulty 保持原值',
  `tags=${patchTitle?.tag_ids.length} difficulty=${patchTitle?.difficulty}`,
)
const cleared = knowledge.update(tagNode.knowledge_id, { tag_ids: [] })
check(cleared?.tag_ids.length === 0, '[5b] tag_ids 是整体替换：传 [] 即清空')

// --- [6] reparent_subtree: children_only ------------------------------------
// 先建一个中间分类：数学 → 中间层 → {A, B}
const mid = knowledge.create({ title: '中间层', parent_id: math.knowledge_id })
const leafA = knowledge.create({ title: 'A', parent_id: mid.knowledge_id })
const leafB = knowledge.create({ title: 'B', parent_id: mid.knowledge_id })
const flat = knowledge.reparentSubtree(mid.knowledge_id, calc.knowledge_id, 'children_only')
check(flat.ok && flat.moved?.length === 2, '[6] children_only 把 2 个子节点拍平到新父节点', flat.error ?? '')
check(knowledge.get(leafA.knowledge_id)!.parent_id === calc.knowledge_id, '[6b] A 已挂到新父节点')
check(
  knowledge.get(mid.knowledge_id)!.parent_id === math.knowledge_id,
  '[6c] 中间层自己原地不动（变成空壳）',
)
const withSelf = knowledge.reparentSubtree(leafB.knowledge_id, math.knowledge_id, 'with_self')
check(withSelf.ok && knowledge.get(leafB.knowledge_id)!.parent_id === math.knowledge_id, '[6d] with_self 等价 move')

// --- [7] 关系批量创建（单事务、逐项结果） ------------------------------------
const batchRel = knowledge.createRelations([
  { source_id: math.knowledge_id, target_id: calc.knowledge_id, relation_type: 'prerequisite' },
  { source_id: calc.knowledge_id, target_id: limit.knowledge_id, relation_type: 'related' },
  { source_id: math.knowledge_id, target_id: 'kn_missing', relation_type: 'related' }, // 故意失败
  { source_id: math.knowledge_id, target_id: math.knowledge_id, relation_type: 'related' }, // 自环失败
])
check(batchRel.results.length === 4, '[7] 批量返回与输入同序的 4 项结果')
check(
  batchRel.results[0]?.ok === true && batchRel.results[1]?.ok === true,
  '[7b] 前两条成功',
)
check(
  batchRel.results[2]?.ok === false && batchRel.results[3]?.ok === false,
  '[7c] 知识点不存在 / 自环 各自独立失败（不拖累其他条）',
  `${batchRel.results[2] && !batchRel.results[2].ok ? batchRel.results[2].error : ''}` +
    ` | ${batchRel.results[3] && !batchRel.results[3].ok ? batchRel.results[3].error : ''}`,
)
check(!batchRel.ok, '[7d] 整体 ok=false（有失败项）')

// --- [8] 关系迁移 -----------------------------------------------------------
// 新建节点接管「数学」的关系
const heir = knowledge.create({ title: '数学(重建)', parent_id: null })
const migrate = knowledge.migrateRelations(math.knowledge_id, heir.knowledge_id)
check(migrate.ok, '[8] 关系迁移成功', migrate.error ?? '')
check((migrate.moved ?? 0) > 0, '[8b] 有边被改指', `moved=${migrate.moved}`)
const heirRels = db
  .prepare('SELECT * FROM relation WHERE source_id = ? OR target_id = ?')
  .all(heir.knowledge_id, heir.knowledge_id) as Array<{ relation_id: string }>
check(heirRels.length > 0, '[8c] 新节点已接管旧关系', `${heirRels.length} 条`)
const badMigrate = knowledge.migrateRelations('kn_nope', heir.knowledge_id)
check(!badMigrate.ok, '[8d] 源节点不存在时报错而非静默', badMigrate.error ?? '')

// --- [9] 删除返回影响面 ------------------------------------------------------
// 给 heir 挂一条关系，删它时应被报出来
knowledge.createRelations([
  { source_id: taylor.knowledge_id, target_id: heir.knowledge_id, relation_type: 'confusable' },
])
const childOfHeir = knowledge.create({ title: 'heir 的子节点', parent_id: heir.knowledge_id })
const rm = knowledge.remove(heir.knowledge_id)
check(rm.ok, '[9] 删除成功')
check(rm.reparented_children.includes(childOfHeir.knowledge_id), '[9b] 子节点被上提（不留孤儿）')
check(rm.affected_relations.length > 0, '[9c] 返回了失效的关系清单', `${rm.affected_relations.length} 条`)
const rmMissing = knowledge.remove('kn_nope')
check(!rmMissing.ok, '[9d] 删除不存在的节点返回 ok=false')

// --- [10] copy_from 继承学习状态 ---------------------------------------------
const donor = knowledge.create({ title: '旧节点', difficulty: 0.2 })
// 手动把 donor 的复习进度刷上去（模拟学过的节点）
db.prepare(
  'UPDATE knowledge SET repetitions = 7, ease_factor = 2.8, interval_days = 21, read_count = 12 WHERE knowledge_id = ?',
).run(donor.knowledge_id)
const donorBefore = knowledge.get(donor.knowledge_id)!
const rebuilt = knowledge.create({ title: '新节点', copy_from: donor.knowledge_id, parent_id: math.knowledge_id })
check(rebuilt.repetitions === donorBefore.repetitions, '[10] copy_from 继承 repetitions', `${rebuilt.repetitions}`)
check(rebuilt.ease_factor === donorBefore.ease_factor, '[10b] 继承 ease_factor', `${rebuilt.ease_factor}`)
check(rebuilt.read_count === donorBefore.read_count, '[10c] 继承 read_count', `${rebuilt.read_count}`)
check(rebuilt.difficulty === 0.2, '[10d] 继承未显式指定的 difficulty', `${rebuilt.difficulty}`)
const noDonor = knowledge.create({ title: '无继承', copy_from: 'kn_nope' })
check(noDonor.repetitions === 0 && noDonor.ease_factor === 2.5, '[10e] copy_from 指向不存在时静默降级为默认值')
const explicit = knowledge.create({ title: '显式难度', copy_from: donor.knowledge_id, difficulty: 1 })
check(explicit.difficulty === 1, '[10f] 显式指定的字段不被继承值覆盖', `${explicit.difficulty}`)

// --- [11] 批量执行器：$ref 串联 + 逐项结果 -----------------------------------
const batch = runBatchOps(
  { knowledge },
  [
    { op: 'create', ref: 'newRoot', title: '批量根' },
    { op: 'create', ref: 'childA', title: '批量子A', parent_id: { $ref: 'newRoot' } },
    { op: 'create', ref: 'childB', title: '批量子B', parent_id: '$newRoot' },
    { op: 'relation', source_id: '$childA', target_id: '$childB', relation_type: 'related' },
    { op: 'move', knowledge_id: '$childB', parent_id: '$childA' },
    { op: 'delete', knowledge_id: 'kn_nope' }, // 故意失败
    { op: 'create', title: '不该被创建' }, // stop_on_error=false 时仍会执行
  ],
)
check(batch.results.length === 7, '[11] 返回 7 项结果（不再是「只回最后一个」）')
check(
  batch.results.slice(0, 5).every((r) => r.ok),
  '[11b] 前 5 步（含 $ref 串联）全部成功',
  batch.results.filter((r) => !r.ok).map((r) => r.error).join(' | '),
)
const childBId = batch.results[2]?.knowledge_id ?? ''
check(
  knowledge.get(childBId)?.parent_id === batch.results[1]?.knowledge_id,
  '[11c] $ref 正确解析：childB 挂在 childA 下（move 生效）',
)
check(batch.results[5]?.ok === false, '[11d] 失败项被单独标注，不影响后续', batch.results[5]?.error ?? '')
check(batch.results[6]?.ok === true, '[11e] 默认尽力而为：失败后仍继续执行')

const batchStop = runBatchOps(
  { knowledge },
  [
    { op: 'create', title: '会成功' },
    { op: 'delete', knowledge_id: 'kn_nope' },
    { op: 'create', title: '会被跳过' },
  ],
  true,
)
check(
  batchStop.results[0]?.ok === true && batchStop.results[1]?.ok === false,
  '[11f] stop_on_error：失败前照常执行',
)
check(batchStop.results[2]?.skipped === true, '[11g] stop_on_error：后续项标记 skipped')

const badRef = runBatchOps({ knowledge }, [
  { op: 'create', title: '引用未定义', parent_id: '$nope' },
])
check(!badRef.results[0]?.ok && /未定义的引用/.test(badRef.results[0]?.error ?? ''), '[11h] 未定义 $ref 报错且不创建脏数据')

// --- [12] 批量执行器：题目 op（R22） ----------------------------------------
// 验的是「题库侧也能一次编排完」：建题 → 用 $ref 把题挂到知识点 → 改题。
const qBatch = runBatchOps(
  { knowledge, questions },
  [
    {
      op: 'question_create',
      ref: 'q1',
      content: '批量建的题',
      question_type: 'short',
      answer: '42',
      difficulty: 0.3,
      relate_knowledge_ids: [limit.knowledge_id],
    },
    { op: 'question_update', question_id: '$q1', patch: { summary: '批量补的概述' } },
    { op: 'question_update', question_id: '$q1', answer: '43' },
  ],
)
check(qBatch.results.every((r) => r.ok), '[12] question_create / question_update 三项全部成功',
  qBatch.results.filter((r) => !r.ok).map((r) => r.error).join(' | '))
const q1Id = qBatch.results[0]?.question_id ?? ''
check(!!q1Id && questions.findById(q1Id) !== null, '[12b] question_create 落库', q1Id)
check(
  questions.findById(q1Id)?.relate_knowledge_ids.includes(limit.knowledge_id) === true,
  '[12c] question_create 的 relate_knowledge_ids 真的写进关联表',
  JSON.stringify(questions.findById(q1Id)?.relate_knowledge_ids),
)
const q1 = questions.findById(q1Id)
check(q1?.summary === '批量补的概述', '[12d] $ref 解析：question_update 改到刚建的那道题', q1?.summary ?? '')
check(q1?.answer === '43', '[12e] 顶层题目字段（answer）与 patch 合并生效', q1?.answer ?? '')
check(
  qBatch.results[1]?.question_id === q1Id,
  '[12f] 题目 op 结果回带 question_id（调用方不必再去 list 里捞）',
  String(qBatch.results[1]?.question_id),
)

const qDel = runBatchOps({ knowledge, questions }, [
  { op: 'question_delete', question_id: q1Id },
])
check(qDel.results[0]?.ok === true, '[12g] question_delete 软删成功')
check(questions.findById(q1Id) === null, '[12h] 删除后题目读不到（软删生效）')
const qDelAgain = runBatchOps({ knowledge, questions }, [
  { op: 'question_delete', question_id: q1Id },
])
check(qDelAgain.results[0]?.ok === false, '[12i] 重复删除被单独标注为失败（不是静默成功）')

// 未注入题目依赖时必须**明确报错**，而不是静默跳过——静默跳过会让调用方以为写成功了。
const noQ = runBatchOps({ knowledge } as never, [{ op: 'question_create', content: 'x' }])
check(
  noQ.results[0]?.ok === false && /未注入/.test(noQ.results[0]?.error ?? ''),
  '[12j] 未注入题目依赖时 question_* 明确报错',
  noQ.results[0]?.error ?? '',
)

// 空 question_update（只给 id）应当报错，而不是「edit_count 涨了但什么都没改」
const emptyUpd = runBatchOps({ knowledge, questions }, [
  { op: 'question_create', ref: 'q2', content: '空更新被试' },
  { op: 'question_update', question_id: '$q2' },
])
check(
  emptyUpd.results[0]?.ok === true && emptyUpd.results[1]?.ok === false,
  '[12k] question_update 无可写字段时报错',
  emptyUpd.results[1]?.error ?? '',
)

console.log(`\n${pass}/${pass + failed} 通过`)
process.exit(failed > 0 ? 1 : 0)
