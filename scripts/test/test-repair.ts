// 体检修复器（kg-repair）测试：合并 / 改名 / 改挂 + 整批回滚。
// 运行：npx tsx scripts/test-repair.ts
//
// 重点钉住三件事：
//   1. dry-run 的报告必须和真跑逐项一致（预演不能是「另一个版本的执行」）
//   2. 合并不能留下悬空边 / 不能把树挂成环 / 不能让 keep 者丢内容
//   3. 回滚之后库必须和合并前一模一样 —— 这是「敢让人执行」的前提

import {
  openDatabase,
  KnowledgeService,
  RepairService,
  combineContent,
  planRelationMove,
  scanDoctor,
  type DB,
} from '../../packages/core/src/index.js'
import { RelationRepository } from '../../packages/core/src/repositories/relation-repo.js'
import { ApplyBatchRepository } from '../../packages/core/src/repositories/apply-batch-repo.js'

let passed = 0
function assert(cond: unknown, msg: string): void {
  if (!cond) {
    console.log(`✗ ${msg}`)
    throw new Error(`断言失败: ${msg}`)
  }
  passed++
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) {
    passed++
    return
  }
  console.log(`✗ ${msg}（期望 ${e}，实际 ${a}）`)
  throw new Error(`断言失败: ${msg}（期望 ${e}，实际 ${a}）`)
}
function throws(msg: string, fn: () => unknown, needle?: string): void {
  try {
    fn()
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e)
    if (needle && !m.includes(needle)) {
      console.log(`✗ ${msg}（报错里找不到「${needle}」：${m}）`)
      throw new Error(`断言失败: ${msg}`)
    }
    passed++
    return
  }
  console.log(`✗ ${msg}（没有抛错）`)
  throw new Error(`断言失败: ${msg}`)
}

// ---------------------------------------------------------------- 夹具工具

const T0 = '2026-01-01T00:00:00.000Z'

function freshDb(): DB {
  return openDatabase(':memory:')
}

interface Fixture {
  db: DB
  ks: KnowledgeService
  rels: RelationRepository
  batches: ApplyBatchRepository
  svc: RepairService
}

function fixture(): Fixture {
  const db = freshDb()
  return {
    db,
    ks: new KnowledgeService(db),
    rels: new RelationRepository(db),
    batches: new ApplyBatchRepository(db),
    svc: new RepairService(db),
  }
}

function node(f: Fixture, title: string, content: string, parentId: string | null): string {
  return f.ks.create({ title, content, parent_id: parentId }).knowledge_id
}

function question(f: Fixture, id: string, content = '题干'): void {
  f.db
    .prepare('INSERT INTO question (question_id, content, create_time, update_time) VALUES (?, ?, ?, ?)')
    .run(id, content, T0, T0)
}

/** 直接建挂载边（绕开来源判定，测试只关心「边有没有跟着节点走」）。 */
function link(f: Fixture, questionId: string, knowledgeId: string, source = 'manual'): void {
  f.db
    .prepare(
      'INSERT INTO question_knowledge (question_id, knowledge_id, source, confidence, create_time) VALUES (?, ?, ?, 1, ?)',
    )
    .run(questionId, knowledgeId, source, T0)
}

function linksOf(f: Fixture, knowledgeId: string): string[] {
  const rows = f.db
    .prepare('SELECT question_id FROM question_knowledge WHERE knowledge_id = ? ORDER BY question_id')
    .all(knowledgeId) as Array<{ question_id: string }>
  return rows.map((r) => r.question_id)
}

function isDeleted(f: Fixture, id: string): boolean {
  const r = f.db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id = ?').get(id) as
    | { deleted_at: string | null }
    | undefined
  return (r?.deleted_at ?? null) !== null
}

function parentOf(f: Fixture, id: string): string | null {
  const r = f.db.prepare('SELECT parent_id FROM knowledge WHERE knowledge_id = ?').get(id) as
    | { parent_id: string | null }
    | undefined
  return r?.parent_id ?? null
}

function titleOf(f: Fixture, id: string): string {
  const r = f.db.prepare('SELECT title FROM knowledge WHERE knowledge_id = ?').get(id) as
    | { title: string }
    | undefined
  return r?.title ?? ''
}

function editCountOf(f: Fixture, id: string): number {
  const r = f.db.prepare('SELECT edit_count FROM knowledge WHERE knowledge_id = ?').get(id) as
    | { edit_count: number }
    | undefined
  return r?.edit_count ?? -1
}

function hashOf(f: Fixture, id: string): string {
  const r = f.db.prepare('SELECT content_hash FROM knowledge WHERE knowledge_id = ?').get(id) as
    | { content_hash: string }
    | undefined
  return r?.content_hash ?? ''
}

function contentOf(f: Fixture, id: string): string {
  const r = f.db.prepare('SELECT content FROM knowledge WHERE knowledge_id = ?').get(id) as
    | { content: string }
    | undefined
  return r?.content ?? ''
}

// ---------------------------------------------------------------- 1. combineContent

{
  eq('1-1 keep 政策保留 keeper 正文', combineContent('AAA', 'BBB', 'keep'), 'AAA')
  eq('1-2 longest 取长的一段', combineContent('短', '这是一段更长的正文', 'longest'), '这是一段更长的正文')
  eq('1-3 longest 在 keeper 更长时不动', combineContent('这是一段更长的正文', '短', 'longest'), '这是一段更长的正文')
  eq('1-4 union 拼接两段', combineContent('AAA', 'BBB', 'union'), 'AAA\n\nBBB')
  eq('1-5 union 遇到子串不重复拼', combineContent('AAABBB', 'AAA', 'union'), 'AAABBB')
  eq('1-6 union 里 keeper 为空时直接用源的', combineContent('', 'BBB', 'union'), 'BBB')
  eq('1-7 union 里源为空时不追加', combineContent('AAA', '', 'union'), 'AAA')
  eq('1-8 默认政策是 keep', combineContent('AAA', 'BBB'), 'AAA')
}

// ---------------------------------------------------------------- 2. planRelationMove

{
  const rel = (id: string, s: string, t: string, type = 'related') => ({
    relation_id: id,
    source_id: s,
    target_id: t,
    relation_type: type,
    weight: 1,
    source: 'manual',
    review_status: 'default',
    create_time: T0,
  }) as never

  const none = () => false
  const steps = planRelationMove([rel('r1', 'S', 'X'), rel('r2', 'Y', 'S')], 'S', 'K', none)
  eq('2-1 源在 source 端要迁过去', steps[0]?.outcome, 'move')
  eq('2-1 源在 source 端的新端点', [steps[0]?.next_source, steps[0]?.next_target], ['K', 'X'])
  eq('2-2 源在 target 端也要改', [steps[1]?.next_source, steps[1]?.next_target], ['Y', 'K'])

  const selfLoop = planRelationMove([rel('r3', 'S', 'K')], 'S', 'K', none)
  eq('2-3 迁完变自环要丢弃', selfLoop[0]?.outcome, 'drop-self-loop')

  const dup = planRelationMove([rel('r4', 'S', 'X')], 'S', 'K', () => true)
  eq('2-4 keeper 已有等价边要丢弃', dup[0]?.outcome, 'drop-duplicate')

  // 两条等价边挂在同一个源上：只查库会双双判 move，第二条撞主键
  const batchDup = planRelationMove(
    [rel('r5', 'S', 'X'), rel('r6', 'S', 'X')],
    'S',
    'K',
    () => false,
  )
  eq('2-5 同批重复：第一条迁', batchDup[0]?.outcome, 'move')
  eq('2-5 同批重复：第二条丢', batchDup[1]?.outcome, 'drop-duplicate')

  // 不同类型的边不算重复
  const diffType = planRelationMove(
    [rel('r7', 'S', 'X', 'related'), rel('r8', 'S', 'X', 'prerequisite')],
    'S',
    'K',
    () => false,
  )
  eq('2-6 不同类型都要迁', diffType.map((s) => s.outcome), ['move', 'move'])
}

// ---------------------------------------------------------------- 3. merge

{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const keep = node(f, '差错控制', 'KEEP。', root)
  const dup = node(f, '差错控制', 'DUP 这边的内容写得更详细，把检错与纠错的区别讲清楚了。', root)
  const kid = node(f, 'CRC', '循环冗余码子知识点。', dup)
  const other = node(f, '旁观者', '和谁都不相连。', root)
  question(f, 'q1')
  question(f, 'q2')
  link(f, 'q1', dup)
  link(f, 'q2', dup)
  link(f, 'q1', keep)
  f.rels.create({ source_id: dup, target_id: other, relation_type: 'related' })
  f.rels.create({ source_id: keep, target_id: other, relation_type: 'prerequisite' })

  // dry-run 与真跑必须逐项一致 —— 先在夹具完整的情况下预览一次
  const keepEdits = editCountOf(f, keep)
  const keepHash = hashOf(f, keep)
  const dry = f.svc.run(
    [{ kind: 'merge', keepId: keep, absorbIds: [dup], contentPolicy: 'longest' }],
    { dryRun: true },
  )
  eq('3-0 dry-run 不记账', f.batches.findItems(dry.batch.batch_id).length, 0)
  eq('3-0 dry-run 子节点打算搬 1 个', dry.items[0]?.detail?.children_moved, 1)
  eq('3-0 dry-run 挂载边打算搬 1 条', dry.items[0]?.detail?.questions_moved, 1)
  eq('3-0 dry-run 挂载边打算丢 1 条（keeper 已有 q1）', dry.items[0]?.detail?.questions_dropped, 1)
  eq('3-0 dry-run 关系边打算搬 1 条', dry.items[0]?.detail?.relations_moved, 1)
  eq('3-0 dry-run 正文会变', dry.items[0]?.detail?.content_changed, true)
  eq('3-0 dry-run 不产生任何写：源节点还在', isDeleted(f, dup), false)
  eq('3-0 dry-run 不产生任何写：子节点还在原父下', parentOf(f, kid), dup)

  const r = f.svc.run(
    [{ kind: 'merge', keepId: keep, absorbIds: [dup], contentPolicy: 'longest' }],
    { dryRun: false },
  )
  eq('3-1 真跑与 dry-run 的明细一致', r.items[0]?.detail, dry.items[0]?.detail)
  eq('3-2 源节点被软删', isDeleted(f, dup), true)
  eq('3-3 子节点上提到 keeper', parentOf(f, kid), keep)
  eq('3-4 挂载边搬到 keeper（只多出不重复的 q2）', linksOf(f, keep).includes('q2'), true)
  eq('3-5 keeper 原有挂载边不受影响', linksOf(f, keep).includes('q1'), true)
  eq('3-6 源节点上一边不剩，不留悬空边', linksOf(f, dup), [])
  const movedRel = f.rels.findByKnowledge(other).find((x) => x.source_id === keep)
  assert(movedRel !== undefined, '3-7 关系边迁到了 keeper')
  eq('3-8 源节点上没有留下关系边', f.rels.findByKnowledge(dup).length, 0)
  eq('3-9 longest 政策下 keeper 正文取长的那份', contentOf(f, keep), 'DUP 这边的内容写得更详细，把检错与纠错的区别讲清楚了。')
  eq('3-10 正文变了要提醒重建索引', r.reindex, [keep])
  eq('3-11 统计里 merge 计 1', r.stats.merge, 1)

  eq('3-41 合并让 keeper 的编辑次数 +1', editCountOf(f, keep), keepEdits + 1)
  assert(hashOf(f, keep) !== keepHash, '3-42 正文变了 content_hash 也要跟着变')

  // ---- 回滚：整库回到合并前 ----
  const back = f.svc.rollback(r.batch.batch_id)
  eq('3-12 回滚恢复了源节点', back.restored, [dup])
  eq('3-13 回滚后源节点不再是已删状态', isDeleted(f, dup), false)
  eq('3-14 回滚后子节点挂回源节点', parentOf(f, kid), dup)
  eq('3-15 回滚后挂载边回到源节点', linksOf(f, dup), ['q1', 'q2'])
  eq('3-16 回滚后 keeper 不再占着搬来的边', linksOf(f, keep), ['q1'])
  eq('3-17 回滚后 keeper 正文还原', contentOf(f, keep), 'KEEP。')
  eq('3-18 回滚后关系边回到源节点', f.rels.findByKnowledge(dup).length, 1)
  eq('3-19 回滚没丢东西', back.skipped, [])
  eq('3-20 批次标记为已回滚', back.batch?.rolled_back_at !== null, true)
  throws('3-21 不能重复回滚', () => f.svc.rollback(r.batch.batch_id), '回滚过')
  eq('3-43 回滚要把编辑次数也还原（不然越回滚越像被反复改过）', editCountOf(f, keep), keepEdits)
  eq('3-44 回滚要把 content_hash 还原（否则索引新鲜度会误判）', hashOf(f, keep), keepHash)
}

// 3-22 union 政策 + keeper 正文更短（把源的内容并进来）
{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const keep = node(f, 'A', '短的。', root)
  const dup = node(f, 'A', '这是一段明显更长的、描述了某个具体方法的正文。', root)
  const r = f.svc.run([{ kind: 'merge', keepId: keep, absorbIds: [dup], contentPolicy: 'union' }])
  eq('3-22 union 把两边内容都留下', contentOf(f, keep), '短的。\n\n这是一段明显更长的、描述了某个具体方法的正文。')
  f.svc.rollback(r.batch.batch_id)
  eq('3-23 union 的回滚要还原 keeper 正文', contentOf(f, keep), '短的。')
}

// 3-24 keep 政策不能让 keeper 已有的更长内容被换掉
{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const keep = node(f, 'A', 'keeper 这边的内容写得很详细，有五个例子。', root)
  const dup = node(f, 'A', '简单一句。', root)
  f.svc.run([{ kind: 'merge', keepId: keep, absorbIds: [dup], contentPolicy: 'keep' }])
  eq('3-24 keep 政策不动 keeper 正文', contentOf(f, keep), 'keeper 这边的内容写得很详细，有五个例子。')
  eq('3-25 源节点正文被丢弃但仍要软删源', isDeleted(f, dup), true)
}

// 3-26 一次合并多个源
{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const keep = node(f, '表' ,'汇总表。', root)
  const a = node(f, '表', '第一种情形的处理办法。', root)
  const b = node(f, '表', '第二种情形的处理办法。', root)
  question(f, 'q1')
  link(f, 'q1', a)
  const r = f.svc.run([
    { kind: 'merge', keepId: keep, absorbIds: [a, b], contentPolicy: 'union' },
  ])
  eq('3-26 两个源都被软删', [isDeleted(f, a), isDeleted(f, b)], [true, true])
  eq('3-27 挂载边跟着源过来了', linksOf(f, keep), ['q1'])
  eq('3-28 统计里算一次 merge', r.stats.merge, 1)
  const back = f.svc.rollback(r.batch.batch_id)
  eq('3-29 多源回滚要恢复两个节点', back.restored.sort(), [a, b].sort())
  eq('3-30 多源回滚后挂载边各自回原处', [linksOf(f, a), linksOf(f, b), linksOf(f, keep)], [['q1'], [], []])
}

// 3-31~3-40 防呆
{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const keep = node(f, 'K', 'keeper。', root)
  const child = node(f, 'C', '子节点。', keep)
  const gone = node(f, 'G', '待删。', root)
  f.db.prepare("UPDATE knowledge SET deleted_at = ? WHERE knowledge_id = ?").run(T0, gone)

  const run1 = f.svc.run([{ kind: 'merge', keepId: keep, absorbIds: [keep] }])
  assert(run1.items[0]?.error?.includes('不能就是保留节点'), '3-31 源不能等于 keeper')

  const run2 = f.svc.run([{ kind: 'merge', keepId: keep, absorbIds: ['kn_不存在'] }])
  assert(run2.items[0]?.error?.includes('不存在'), '3-32 源不存在要报错')

  const run3 = f.svc.run([{ kind: 'merge', keepId: keep, absorbIds: [gone] }])
  assert(run3.items[0]?.error?.includes('已被删除'), '3-33 已删节点不能再合并')

  const run4 = f.svc.run([{ kind: 'merge', keepId: 'kn_不存在', absorbIds: [keep] }])
  assert(run4.items[0]?.error?.includes('不存在'), '3-34 keeper 不存在要报错')

  const run5 = f.svc.run([{ kind: 'merge', keepId: gone, absorbIds: [keep] }])
  assert(run5.items[0]?.error?.includes('已被删除'), '3-35 keeper 已删不能当合并目标')

  // root 是 keep 的祖先 → 把 root 的孩子（含 keep 自己所在的分支）提给 keep 会成环
  const run6 = f.svc.run([{ kind: 'merge', keepId: keep, absorbIds: [root] }])
  assert(run6.items[0]?.error?.includes('成环'), '3-36 源是 keeper 的祖先要拦下')

  const run7 = f.svc.run([{ kind: 'merge', keepId: keep, absorbIds: [child] }])
  assert(run7.items[0]?.ok === true, '3-37 源是 keeper 的后代允许合并（方向合理）')

  const run8 = f.svc.run([{ kind: 'merge', keepId: keep, absorbIds: [] }])
  assert(run8.items[0]?.error?.includes('没有要合并的源节点'), '3-38 空源列表要报错')

  eq('3-39 失败的条目计入 failed', run8.stats.failed, 1)
  eq('3-40 失败也要产生批次，方便事后查看', typeof run8.batch.batch_id, 'string')
}

// ---------------------------------------------------------------- 4. rename

{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const a = node(f, '应用层', 'OSI 模型里的应用层负责为用户提供网络服务接口。', root)
  const b = node(f, '应用层', 'TCP/IP 模型中的应用层合并了会话层与表示层的功能。', root)
  const sibling = node(f, '表示层', '数据格式转换、加密与压缩。', root)

  const dry = f.svc.run([{ kind: 'rename', id: b, title: 'TCP/IP 应用层' }], { dryRun: true })
  eq('4-0 dry-run 不写库', titleOf(f, b), '应用层')
  const r = f.svc.run([{ kind: 'rename', id: b, title: 'TCP/IP 应用层' }])
  eq('4-1 改名成功', titleOf(f, b), 'TCP/IP 应用层')
  eq('4-2 同名组里另一个不受影响', titleOf(f, a), '应用层')
  f.svc.rollback(r.batch.batch_id)
  eq('4-3 回滚恢复原标题', titleOf(f, b), '应用层')

  const bad1 = f.svc.run([{ kind: 'rename', id: b, title: '   ' }])
  assert(bad1.items[0]?.error?.includes('未指定新标题'), '4-4 空标题要拒绝')
  const bad2 = f.svc.run([{ kind: 'rename', id: b, title: '表示层' }])
  assert(bad2.items[0]?.error?.includes('撞在一起'), '4-5 撞兄弟名要拒绝')
  const bad3 = f.svc.run([{ kind: 'rename', id: b, title: '应用层' }])
  assert(bad3.items[0]?.error?.includes('完全相同'), '4-6 与旧标题相同没有意义')
  const bad4 = f.svc.run([{ kind: 'rename', id: b, title: 'x'.repeat(61) }])
  assert(bad4.items[0]?.error?.includes('过长'), '4-7 超长标题要拒绝')
  const bad5 = f.svc.run([{ kind: 'rename', id: 'kn_不存在', title: '新的名字' }])
  assert(bad5.items[0]?.error?.includes('不存在'), '4-8 节点不存在要拒绝')

  // 括注不算区分：「应用层（ OSI ）」剥掉括注后仍是「应用层」
  const bad6 = f.svc.run([{ kind: 'rename', id: b, title: '应用层（OSI）' }], {})
  assert(bad6.items[0]?.error?.includes('撞在一起'), '4-9 只加括注不算改名（剥掉括注还是同名）')

  const bad7 = f.svc.run([{ kind: 'rename', id: a, title: '2.3' }])
  assert(bad7.items[0]?.error?.includes('去掉编号'), '4-10 只剩编号的标题不是概念')
  eq('4-11 sibling 不受这些拒绝影响', titleOf(f, sibling), '表示层')

  // 待定标题：计划阶段允许 title 为 null，执行阶段必须被拦下并说清是「没给标题」
  const pending = f.svc.run([{ kind: 'rename', id: b, title: null }])
  assert(pending.items[0]?.error?.includes('未指定新标题'), '4-12 标题待定的条目不能蒙混执行')
}

// ---------------------------------------------------------------- 5. reparent

{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const ch = node(f, '章', '章导读。', root)
  const gone = node(f, '已删分组', '分组导读。', ch)
  const orphan = node(f, '孤儿节点', '父被删了但我还活着。', gone)
  const kid = node(f, '孤儿的孩子', '我也被拖累了。', orphan)
  f.db.prepare('UPDATE knowledge SET deleted_at = ? WHERE knowledge_id = ?').run(T0, gone)

  const dry = f.svc.run([{ kind: 'reparent', id: orphan, toParentId: ch }], { dryRun: true })
  eq('5-0 dry-run 不改父', parentOf(f, orphan), gone)
  eq('5-0 dry-run 也返回成功', dry.items[0]?.ok, true)

  const r = f.svc.run([{ kind: 'reparent', id: orphan, toParentId: ch }])
  eq('5-1 改挂成功', parentOf(f, orphan), ch)
  eq('5-2 子树整体跟着走（孩子不用单独改）', parentOf(f, kid), orphan)
  f.svc.rollback(r.batch.batch_id)
  eq('5-3 回滚回到已删父节点下', parentOf(f, orphan), gone)

  const bad1 = f.svc.run([{ kind: 'reparent', id: orphan, toParentId: orphan }])
  assert(bad1.items[0]?.error?.includes('不能挂到自己身上'), '5-4 不能挂到自己')
  const bad2 = f.svc.run([{ kind: 'reparent', id: orphan, toParentId: kid }])
  assert(bad2.items[0]?.error?.includes('成环'), '5-5 不能挂到自己的后代（会成环）')
  const bad3 = f.svc.run([{ kind: 'reparent', id: orphan, toParentId: 'kn_不存在' }])
  assert(bad3.items[0]?.error?.includes('不存在'), '5-6 目标父不存在要拒绝')
  const bad4 = f.svc.run([{ kind: 'reparent', id: orphan, toParentId: gone }])
  assert(bad4.items[0]?.error?.includes('已被删除'), '5-7 目标父已删要拒绝')
  // 「父没变化」要单独用一条合法夹具验证：目标存在且未删，只是和现状一样
  const stable = node(f, '本来就挂好的子节点', '它的父已经是章，不需要修复。', ch)
  const bad5 = f.svc.run([{ kind: 'reparent', id: stable, toParentId: ch }])
  assert(bad5.items[0]?.error?.includes('没有变化'), '5-8 父没变化不算修复')
  eq('5-8b 这种也不该产生任何写', parentOf(f, stable), ch)

  const rootCase = f.svc.run([{ kind: 'reparent', id: orphan, toParentId: null }])
  eq('5-9 允许挂到根级', rootCase.items[0]?.ok, true)
  eq('5-10 挂在根上的 parent_id 是 null', parentOf(f, orphan), null)
  f.svc.rollback(rootCase.batch.batch_id)
  eq('5-11 根级改挂也能回滚', parentOf(f, orphan), gone)
}

// ---------------------------------------------------------------- 6. 计划生成

{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const ch = node(f, '章', '章导读。', root)

  const LONG =
    '差错控制是数据链路层的核心功能之一，包含检错与纠错两类手段，检错编码依赖冗余位来发现比特差错，' +
    '纠错则要进一步定位出错位置，实践中以自动重传请求配合检错码最为常见。'
  const dupA = node(f, '差错控制', LONG, ch)
  const dupB = node(f, '差错控制', LONG, ch)
  // 同父同名但正文完全不同：不是重复，是重名
  const same1 = node(f, '含√的积分', '第一类：被积函数只含根号 ax+b，直接令 t=根号 ax+b 换元求解。', root)
  const same2 = node(f, '含√的积分', '第二类：分母是两个根式之和，先有理化再拆项分别积分。', root)
  // 父子同名
  const parentNode = node(f, '中继器', '分组层的中继器。', ch)
  node(f, '中继器', '叶子层的中继器，工作在物理层。', parentNode)
  // 坏节点
  const gone = node(f, '已删分组', '分组导读。', ch)
  node(f, '留下来的子节点', '父被删了但我还在，正文够长不会被当成空叶子节点。', gone)
  f.db.prepare('UPDATE knowledge SET deleted_at = ? WHERE knowledge_id = ?').run(T0, gone)

  const rep = scanDoctor(f.db)
  const planDefault = f.svc.planFromReport(rep)
  const byKind = (k: string, from?: string) =>
    planDefault.filter((p) => p.kind === k && (from === undefined || p.from === from))

  const m = byKind('merge')[0]
  eq('6-1 同名且正文一致 → 建议合并', m?.from, 'actionable')
  eq('6-2 保留节点落在两个 node 之一', [dupA, dupB].includes((m as { keepId: string }).keepId), true)
  eq('6-3 只留一个，其余进 absorbIds', (m as { absorbIds: string[] }).absorbIds.length, 1)
  eq('6-4 内容重合时用 longest 政策', (m as { contentPolicy: string }).contentPolicy, 'longest')

  const rns = byKind('rename', 'actionable') as Array<{ id: string; title: string | null }>
  eq('6-5 同名但内容不同 → 建议改名而不是合并', rns.length, 1)
  eq('6-6 新标题待定（要人补或让模型起）', rns[0]?.title, null)
  assert(rns[0]?.id === same1 || rns[0]?.id === same2, '6-7 被保留的那份不需要改名')

  const nested = byKind('rename', 'nested') as Array<{ id: string }>
  eq('6-8 父子同名只给其中一条改名', nested.length, 1)
  eq('6-9 父子同名时不合并（它们不是同一份内容）', byKind('merge', 'nested').length, 0)

  const rp = byKind('reparent')[0] as { id: string; toParentId: string | null } | undefined
  eq('6-10 父被删的节点要改挂', rp?.toParentId, ch)
  assert(rp !== undefined, '6-11 坏节点要出现在计划里')

  const withSusp = f.svc.planFromReport(rep, { includeSuspicious: true })
  eq(
    '6-12 默认不带 suspicious，带上后条数不减少',
    withSusp.length >= planDefault.length,
    true,
  )

  // keeper 的选择必须是确定的：同一份报告跑两次要给出同一个 id
  const again = f.svc.planFromReport(scanDoctor(f.db))
  eq('6-13 keeper 选择要可复现', (again[0] as { keepId: string }).keepId, (m as { keepId: string }).keepId)
}

// 6-14 near-dup（标题不同、正文相同）
{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const LONG =
    '同步通信与异步通信的差别在于接收方如何确定每一位的起止时刻，前者靠时钟线或编码保证自同步，' +
    '后者靠起始位触发本地时钟并在停止位结束，代价是每个字符都要额外的起止开销。'
  node(f, '同步通信', LONG, root)
  node(f, '异步传输', LONG, root)
  const rep = scanDoctor(f.db)
  eq('6-14 标题不同但正文相同要被体检发现', rep.nearDuplicates.length, 1)
  const plan = f.svc.planFromReport(rep)
  const m = plan.find((p) => p.kind === 'merge') as { contentPolicy: string } | undefined
  eq('6-15 near-dup 用 union 政策（两边内容都留着）', m?.contentPolicy, 'union')
}

// 6-16 keeper 的取舍：内容更全的那份必须留下
{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const base =
    '差错控制包含检错与纠错两类手段，检错编码依赖冗余位发现比特差错，纠错则要进一步定位出错位置'
  node(f, '差错控制', `${base}。`, root)
  const longOne = node(f, '差错控制', `${base}，实践中以自动重传请求配合检错码最为常见。`, root)
  const rep = scanDoctor(f.db)
  const plan = f.svc.planFromReport(rep)
  const merges = plan.filter((p) => p.kind === 'merge')
  eq('6-16 同名+高相似只产出一条合并建议', merges.length, 1)
  eq('6-17 keeper 要选正文更全的那个', (merges[0] as { keepId: string }).keepId, longOne)
}

// ---------------------------------------------------------------- 7. 批次边界

{
  const f = fixture()
  const root = node(f, '根', '根导读。', null)
  const a = node(f, 'A', '正文甲。', root)
  // 手搓一个「来源是别的流水线」的批次，repair 的回滚不能碰它
  const foreign = f.batches.create({ source: 'ingest', note: '别处建批次' })
  throws('7-1 不能回滚非 repair 批次', () => f.svc.rollback(foreign.batch_id), '不是体检修复批次')

  // dry-run 的回滚不该改库
  const keepNode = node(f, 'K', 'keeper。', root)
  const dupNode = node(f, 'K', '重复的那一遍正文。', root)
  const r = f.svc.run([{ kind: 'merge', keepId: keepNode, absorbIds: [dupNode] }])
  const dryBack = f.svc.rollback(r.batch.batch_id, { dryRun: true })
  eq('7-2 dry-run 回滚报告出 restore 数量', dryBack.restored, [dupNode])
  eq('7-3 dry-run 回滚不真恢复', isDeleted(f, dupNode), true)
  const back = f.svc.rollback(r.batch.batch_id)
  eq('7-4 真回滚才恢复', isDeleted(f, dupNode), false)
  eq('7-5 回滚不产生 skipped', back.skipped, [])
  throws('7-6 同一个批次不能回滚两次', () => f.svc.rollback(r.batch.batch_id), '回滚过')

  // 单条失败不拦整批
  const mixed = f.svc.run([
    { kind: 'rename', id: a, title: '改个名字' },
    { kind: 'rename', id: a, title: '改个名字' }, // 第二条：名字已改过，会撞自身之前的值
    { kind: 'rename', id: a, title: '再改一个' },
  ])
  eq('7-7 单条失败不拦后面的', mixed.stats.failed, 1)
  eq('7-8 成功的仍然计数', mixed.stats.rename, 2)
  eq('7-9 最终停留在最后一条成功的标题', titleOf(f, a), '再改一个')
}

console.log(`=== kg-repair：${passed} 条断言全部通过 ===`)
