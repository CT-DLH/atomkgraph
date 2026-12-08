// R26「MCP 工具反馈与易用性打磨」测试：仓库/服务层的可单元化行为。
// 运行：npx tsx scripts/test-r26-feedback.ts
//
// 覆盖优化待做 §一/§二/§三 与尾部清单里**不依赖 HTTP/MCP 传输**的部分：
//   [A] 关系创建：错误回显具体 ID + duplicated 标志（高一#3 / 低三#11）
//   [B] descendantIds：subtree 展开的地基（二中#4）
//   [C] list_questions：过滤 + 摘要投影（二中#4 / 低三#10）
//   [D] move：parent_id 可省略（低三#9）
//   [E] 同父同名查重（尾部#4）
//   [F] detail 子节点带标题（尾部#2）
//   [G] remove 的 dry_run 预检不落刀（高一#2）
// HTTP / MCP 传输层（含 content_file、batch minimal、路由转发）由
// apps/mcp/verify-r26-api.mjs 覆盖；浏览器侧不涉及（本轮无 UI 改动）。

import { openDatabase } from '../../packages/core/src/db/connection.js'
import type { DB } from '../../packages/core/src/db/connection.js'
import {
  KnowledgeService,
  KnowledgeRepository,
  QuestionRepository,
  RelationRepository,
} from '../../packages/core/src/index.js'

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
const j = (v: unknown): string => JSON.stringify(v)

const db: DB = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const qRepo = new QuestionRepository(db)

// ───────────────────────────────────────────────────────────────────────────
// [A] 关系创建：错误带 ID、幂等可感知
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[A] 关系创建反馈')
const relRepo = new RelationRepository(db)
const kRepo = new KnowledgeRepository(db)
const a1 = ks.create({ title: '节点甲', content: 'x' })
const a2 = ks.create({ title: '节点乙', content: 'x' })

const r1 = ks.createRelations([
  { source_id: a1.knowledge_id, target_id: a2.knowledge_id, relation_type: 'prerequisite' },
])
check(r1.ok === true, '[A1] 正常建关系成功')
// 先判 !== undefined 再访问：tsc 的 noUncheckedIndexedAccess 要求，且缺项时是**干净变红**而非崩脚本
const a2_item = r1.results[0]
check(
  a2_item !== undefined && a2_item.ok === true && a2_item.duplicated === false,
  '[A2] 首次创建 duplicated=false',
  j(a2_item),
)

const r2 = ks.createRelations([
  { source_id: a1.knowledge_id, target_id: a2.knowledge_id, relation_type: 'prerequisite' },
])
const a3_item = r2.results[0]
check(
  a3_item !== undefined && a3_item.ok === true && a3_item.duplicated === true,
  '[A3] 同向同类型重发 duplicated=true（幂等可感知）',
  j(a3_item),
)
// 幂等不能靠「返回新 id」冒充：关系 id 必须还是原来那条
check(
  a2_item !== undefined && a3_item !== undefined && a2_item.ok && a3_item.ok &&
    a2_item.relation.relation_id === a3_item.relation.relation_id,
  '[A4] duplicated 时复用既有关系（不是又建一条）',
)

const r3 = ks.createRelations([{ source_id: 'kn_typo_abc', target_id: a2.knowledge_id }])
check(
  r3.results[0]?.ok === false && (r3.results[0] as { error: string }).error.includes('kn_typo_abc'),
  '[A5] source_id 不存在时报错带出具体 ID 值',
  (r3.results[0] as { error?: string }).error,
)
check(
  (r3.results[0] as { error: string }).error.startsWith('source_id'),
  '[A6] 报错指明是 source_id 错（不是笼统「知识点不存在」）',
  (r3.results[0] as { error?: string }).error,
)
const r4 = ks.createRelations([{ source_id: a1.knowledge_id, target_id: 'kn_typo_xyz' }])
check(
  (r4.results[0] as { error: string }).error.includes('kn_typo_xyz') &&
    (r4.results[0] as { error: string }).error.startsWith('target_id'),
  '[A7] target_id 不存在时同样带值、且指明字段',
  (r4.results[0] as { error?: string }).error,
)
const r5 = ks.createRelations([{ source_id: '', target_id: a2.knowledge_id }])
check(
  (r5.results[0] as { error: string }).error.startsWith('source_id'),
  '[A8] source_id 为空时报错点名 source_id',
  (r5.results[0] as { error?: string }).error,
)
const r6 = ks.createRelations([{ source_id: a1.knowledge_id, target_id: '' }])
check(
  (r6.results[0] as { error: string }).error.startsWith('target_id'),
  '[A9] target_id 为空时报错点名 target_id',
  (r6.results[0] as { error?: string }).error,
)
const r7 = ks.createRelations([{ source_id: a1.knowledge_id, target_id: a1.knowledge_id }])
check(
  (r7.results[0] as { error: string }).error.includes(a1.knowledge_id),
  '[A10] 自环报错带上那个 ID',
  (r7.results[0] as { error?: string }).error,
)
// 逐项独立：一条坏不影响其他条（批量场景最需要的语义）
const r8 = ks.createRelations([
  { source_id: a1.knowledge_id, target_id: 'kn_nope' },
  { source_id: a1.knowledge_id, target_id: a2.knowledge_id, relation_type: 'related' },
])
check(
  r8.ok === false && r8.results[0]?.ok === false && r8.results[1]?.ok === true,
  '[A11] 批量里一条坏、其他条照常（逐项独立）',
  j(r8.results.map((x) => x.ok)),
)

// ───────────────────────────────────────────────────────────────────────────
// [B] descendantIds：subtree 展开
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[B] descendantIds')
const bRoot = ks.create({ title: 'B根', content: 'x' })
const bMid = ks.create({ title: 'B中', content: 'x', parent_id: bRoot.knowledge_id })
const bLeaf = ks.create({ title: 'B叶', content: 'x', parent_id: bMid.knowledge_id })
const bOther = ks.create({ title: 'B旁', content: 'x' })
check(
  j(ks.descendantIds(bRoot.knowledge_id).sort()) === j([bMid.knowledge_id, bLeaf.knowledge_id].sort()),
  '[B1] 递归收集全部后代（不含自身）',
  j(ks.descendantIds(bRoot.knowledge_id)),
)
check(j(ks.descendantIds(bLeaf.knowledge_id)) === j([]), '[B2] 叶子节点没有后代')
check(
  j(ks.descendantIds(bOther.knowledge_id)) === j([]),
  '[B3] 无关节点不受影响（不会把别人的子树卷进来）',
)
check(
  ks.countDescendants(bRoot.knowledge_id) === 2,
  '[B4] countDescendants 与 descendantIds 口径一致（同源，防两处逻辑漂移）',
)

// ───────────────────────────────────────────────────────────────────────────
// [C] 题目列表：过滤 + 摘要投影
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[C] 题目列表过滤')
const longStem = '题干'.padEnd(200, '甲')
// create_time 由 repo 用 nowIso() 生成（不接受入参），所以建完后直接改库时间戳——
// 时间过滤要可复现，不能依赖「测试跑得够快」。
const cQ = qRepo.create({
  type: 'short',
  content: longStem,
  answer: '答',
  analysis: '很长的解析'.padEnd(300, '乙'),
  relate_knowledge_ids: [bLeaf.knowledge_id],
})
db.prepare('UPDATE question SET create_time = ? WHERE question_id = ?').run(
  '2026-10-01T00:00:00.000Z',
  cQ.question_id,
)
const cQ2 = qRepo.create({
  type: 'short',
  content: '另一道题',
  answer: '答2',
  source: 'ai',
  source_detail: 'AI 生成',
  relate_knowledge_ids: [bOther.knowledge_id],
})
db.prepare('UPDATE question SET create_time = ? WHERE question_id = ?').run(
  '2026-10-10T00:00:00.000Z',
  cQ2.question_id,
)
check(
  qRepo.list({ knowledgeIds: [bRoot.knowledge_id] }).length === 0,
  '[C1] 按父节点（直接关联）查不到挂在子节点上的题——复现原始痛点',
)
check(
  qRepo.list({ knowledgeIds: [bRoot.knowledge_id, bLeaf.knowledge_id] }).map((q) => q.question_id).includes(cQ.question_id),
  '[C2] 传入展开后的「父+子孙」id 列表就能查到（subtree 的地基）',
)
check(
  qRepo.list({ source: 'ai' }).map((q) => q.question_id).includes(cQ2.question_id) &&
    !qRepo.list({ source: 'ai' }).map((q) => q.question_id).includes(cQ.question_id),
  '[C3] source 过滤只留 AI 题',
)
check(
  qRepo.list({ since: '2026-10-05T00:00:00.000Z' }).map((q) => q.question_id).includes(cQ2.question_id) &&
    !qRepo.list({ since: '2026-10-05T00:00:00.000Z' }).map((q) => q.question_id).includes(cQ.question_id),
  '[C4] since 过滤掉早于时间点的题',
)
check(
  qRepo.list({ until: '2026-10-05T00:00:00.000Z' }).map((q) => q.question_id).includes(cQ.question_id) &&
    !qRepo.list({ until: '2026-10-05T00:00:00.000Z' }).map((q) => q.question_id).includes(cQ2.question_id),
  '[C5] until 过滤掉晚于时间点的题',
)
check(
  qRepo.list({ limit: 1 }).length === 1,
  '[C6] limit 真的截断（且是结果集前 1 条，不是全局前 1 条）',
)
const brief = qRepo.list({ knowledgeIds: [bLeaf.knowledge_id], mode: 'summary' })[0]
// brief 缺失时三条都**干净变红**（带可读 detail），而不是崩在后面带走整组断言
check(
  brief !== undefined && brief.content.length <= 81 && brief.content.endsWith('…'),
  '[C7] summary 模式题干截断到 80 字 + 省略号',
  brief ? `len=${brief.content.length}` : 'summary 列表为空（前置失败）',
)
check(
  brief !== undefined && brief.analysis === '' && j(brief.analyses) === j([]),
  '[C8] summary 模式砍掉长篇解析（定位不需要它）',
)
check(
  brief !== undefined && brief.question_id === cQ.question_id && brief.answer === '答' && brief.type === 'short',
  '[C9] summary 模式保留定位/初判字段（id/答案/题型）',
)
const full0 = qRepo.list({ knowledgeIds: [bLeaf.knowledge_id] })[0]
check(
  full0 !== undefined && full0.content === longStem,
  '[C10] full 模式（默认）题干不截断——不破坏既有调用方',
  full0 ? `len=${full0.content.length}` : 'full 列表为空（前置失败）',
)

// ───────────────────────────────────────────────────────────────────────────
// [D] move：parent_id 可省略
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[D] move 的 parent_id 省略')
const dParent = ks.create({ title: 'D父', content: 'x' })
const dNode = ks.create({ title: 'D子', content: 'x', parent_id: dParent.knowledge_id })
const before = ks.get(dNode.knowledge_id)!
const dMove = ks.move(dNode.knowledge_id, undefined, { sort_order: 30 })
check(dMove.ok === true, '[D1] 省略 parent_id + 只给 sort_order → 成功')
check(
  ks.get(dNode.knowledge_id)!.parent_id === dParent.knowledge_id,
  '[D2] 父节点纹丝不动（省略 ≠ 移到顶层）',
  ks.get(dNode.knowledge_id)!.parent_id ?? 'null',
)
check(ks.get(dNode.knowledge_id)!.sort_order === 30, '[D3] sort_order 生效（纯排序场景成立）')
check(
  ks.get(dNode.knowledge_id)!.edit_count === before.edit_count + 1,
  '[D4] 纯排序只留一次编辑（没有多余的父节点变更版本）',
  `${before.edit_count} -> ${ks.get(dNode.knowledge_id)!.edit_count}`,
)
const dTop = ks.move(dNode.knowledge_id, null)
check(dTop.ok === true && ks.get(dNode.knowledge_id)!.parent_id === null, '[D5] 显式 null 仍是移到顶层')
// 排序用的 before_id 也应当能在不动父节点时使用
const dSib = ks.create({ title: 'D兄弟', content: 'x', parent_id: dParent.knowledge_id })
const dBack = ks.move(dNode.knowledge_id, dParent.knowledge_id)
check(dBack.ok === true, '[D6] 挂回父节点成功')
const dReorder = ks.move(dSib.knowledge_id, undefined, { before_id: dNode.knowledge_id })
check(
  dReorder.ok === true && ks.get(dSib.knowledge_id)!.parent_id === dParent.knowledge_id,
  '[D7] 省略 parent_id + before_id：原地插队，父节点不变',
)

// ───────────────────────────────────────────────────────────────────────────
// [E] 同父同名查重（软提示的数据来源）
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[E] 同父同名查重')
const eParent = ks.create({ title: 'E父', content: 'x' })
const eFirst = ks.create({ title: '双元法', content: 'x', parent_id: eParent.knowledge_id })
check(
  ks.findSameTitleSiblings(eParent.knowledge_id, '双元法').map((x) => x.knowledge_id).includes(eFirst.knowledge_id),
  '[E1] 同父同名命中既有节点',
)
check(
  ks.findSameTitleSiblings(eParent.knowledge_id, '  双元法  ').length === 1,
  '[E2] 标题首尾空白不影响判定（手滑多打空格）',
)
check(
  ks.findSameTitleSiblings(eParent.knowledge_id, '三元法').length === 0,
  '[E3] 不同名不命中',
)
check(
  ks.findSameTitleSiblings(null, '双元法').length === 0,
  '[E4] 只查同父——顶层没有「双元法」就不该命中子节点下的那个',
)
check(
  ks.findSameTitleSiblings(null, 'B旁').map((x) => x.knowledge_id).includes(bOther.knowledge_id),
  '[E5] 顶层也能查（bOther 自己是顶层节点）——证明不是全局搜索',
)

// ───────────────────────────────────────────────────────────────────────────
// [F] detail 子节点带标题
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[F] detail 子节点')
const fDet = ks.detail(bRoot.knowledge_id)
check(fDet !== null && Array.isArray(fDet.children), '[F1] detail 返回 children 数组')
check(
  fDet!.children.some((c) => c.knowledge_id === bMid.knowledge_id && c.title === 'B中'),
  '[F2] 子节点带 {id, title}（不必再查一次树）',
  j(fDet!.children),
)
check(
  fDet!.children.every((c) => typeof c.title === 'string' && c.title.length > 0),
  '[F3] 每个子节点都有标题（不是只有 id）',
)
check(ks.detail('kn_不存在') === null, '[F4] 不存在的节点仍返回 null')

// ───────────────────────────────────────────────────────────────────────────
// [G] remove 的 dry_run 预检
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[G] dry_run 预检')
const gParent = ks.create({ title: 'G父', content: 'x' })
const gChild = ks.create({ title: 'G子', content: 'x', parent_id: gParent.knowledge_id })
ks.createRelations([{ source_id: gParent.knowledge_id, target_id: gChild.knowledge_id }])
const gPre = ks.remove(gParent.knowledge_id, { dryRun: true })
check(gPre.ok === true && gPre.dry_run === true, '[G1] dry_run 返回 ok 且带 dry_run 标志')
check(
  j(gPre.reparented_children) === j([gChild.knowledge_id]),
  '[G2] 预检算出会被上提的子节点',
  j(gPre.reparented_children),
)
check(gPre.affected_relations.length === 1, '[G3] 预检算出会失效的关系', `${gPre.affected_relations.length} 条`)
check(ks.get(gParent.knowledge_id) !== null, '[G4] 预检后节点还在（一个字节都没删）')
check(ks.get(gChild.knowledge_id)!.parent_id === gParent.knowledge_id, '[G5] 预检后子节点没被上提（没动树）')
check(
  ks.detail(gParent.knowledge_id) !== null && ks.detail(gParent.knowledge_id)!.relations.length === 1,
  '[G6] 预检后关系也没被动过',
  ks.detail(gParent.knowledge_id) === null
    ? '节点竟然不在了（dry_run 被当成真删了）'
    : `${ks.detail(gParent.knowledge_id)!.relations.length} 条`,
)
// 预检与真实删除的影响面必须一致（否则预检就失去意义）
const gReal = ks.remove(gParent.knowledge_id)
check(
  j(gReal.reparented_children) === j(gPre.reparented_children) &&
    gReal.affected_relations.length === gPre.affected_relations.length,
  '[G7] 真实删除的影响面与预检**完全一致**（预检可信）',
)
check(ks.get(gParent.knowledge_id) === null, '[G8] 真删之后节点确实没了（证明 G4-G6 不是「反正删不掉」）')

console.log(`\n总计 ${pass + failed} 项：✅ ${pass} / ❌ ${failed}`)
if (failed > 0) process.exit(1)
