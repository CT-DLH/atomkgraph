// R27「关系可编辑删除 + 参考文献可检索」单元测试（纯内存 DB + 纯函数）。
// 运行：npx tsx scripts/test-r27-relations-refs.ts
//
// 与 `apps/mcp/verify-r27-api.mjs`（HTTP + MCP 双层）的分工：
//   · 这里测**纯函数与 Repository 边界**——尤其是「长文献 snippet 截断」这类
//     在端到端里不易构造的取值细节；
//   · 那个测**传输层**——状态码、字段是否真的回给调用方。
//
// 防空转断言：凡 `every/some` 之前先断集合非空（本项目踩过多次）。

import { openDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/index.js'
import { RelationRepository } from '../../packages/core/src/repositories/relation-repo.js'
import { matchReferences } from '../../packages/shared/src/index.js'
import type { DB } from '../../packages/core/src/db/connection.js'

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

/**
 * 包一层执行：Repository 抛异常时（比如外键约束）转成返回体，而不是让脚本崩掉。
 *
 * 为什么必须包：本脚本有一半的用例断言的是「非法输入应被**拒绝**」。
 * 一旦校验被移除，这些输入会一路写到 SQL 层、由外键抛异常——若不做转换，
 * 脚本会崩在第一条，后面几十条断言全部失去执行机会。崩溃式变红没有定位价值。
 */
function attempt<T>(fn: () => T): { result: T | null; error: string } {
  try {
    return { result: fn(), error: '' }
  } catch (e) {
    return { result: null, error: e instanceof Error ? e.message : String(e) }
  }
}

const db: DB = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const rels = new RelationRepository(db)

// ───────────────────────────────────────────────────────────────────────────
// [A] matchReferences 纯函数
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[A] matchReferences 纯函数')

check(j(matchReferences([], 'x')) === j([]), '[A1] 空文献清单 → 空')
check(j(matchReferences(['abc'], '')) === j([]), '[A2] 空查询词 → 空')
check(j(matchReferences(undefined, 'x')) === j([]), '[A3] undefined 清单 → 空')

const refs = ['Goodfellow. Deep Learning. MIT Press, 2016.', '周志华. 机器学习. 清华大学出版社.']
const hit1 = matchReferences(refs, 'Deep Learning')
check(hit1.length === 1, '[A4] 单条命中', j(hit1.length))
check(hit1[0]?.index === 0, '[A5] index 指向第 1 条（0-based）', j(hit1[0]?.index))
check(hit1[0]?.ref === refs[0], '[A6] 带回文献原文')
// 注意：snippet 首尾会按需补 `…` 表示截断，比对子串前要先去掉（这不是断言能跳过的细节）
const rawSnippet = (hit1[0]?.snippet ?? '').replace(/^…|…$/g, '')
check(
  (refs[0] as string).includes(rawSnippet) && rawSnippet.length > 0,
  '[A7] snippet 去掉省略号后是原文的**连续子串**（可回原文核对，不是重拼文本）',
  j(hit1[0]?.snippet),
)

// 归一化三件套：大小写 / 空白 / 全角标点
check(matchReferences(refs, 'deep learning').length === 1, '[A8] 大小写不敏感')
check(matchReferences(refs, '  Deep   Learning  ').length === 1, '[A9] 多余空白不影响')
check(matchReferences(refs, '机器学习。清华大学出版社').length === 1, '[A10] 全角句号等价于半角（标点被剔除）')
check(matchReferences(refs, '清华大学出版社 周志华').length === 1, '[A11] 多词顺序无关（都是 AND）')
check(matchReferences(refs, '周志华 Deep Learning').length === 0, '[A12] 多词分属不同文献 → 不命中')

// mode / limit
check(matchReferences(refs, '周志华 Deep Learning', { mode: 'any' }).length === 2, '[A13] mode=any 放宽为命中任一')
check(matchReferences(refs, 'Deep', { limit: 1 }).length === 1, '[A14] limit 生效')

// snippet 截断：足够长的文献，命中在正中间 → 前后都该出现省略号
const long =
  '这是一条很长很长的参考文献条目，中间夹着关键词量子纠缠，后面还有一大段出版信息与页码说明需要被截断掉'
const snip = matchReferences([long], '量子纠缠')[0]?.snippet ?? ''
check(snip.length < long.length, '[A15] 长文献的 snippet 被截断（不回灌整条）', `${snip.length} < ${long.length}`)
check(snip.startsWith('…') && snip.endsWith('…'), '[A16] 前后都标了省略号', j(snip))
check(
  long.includes(snip.replace(/^…|…$/g, '')) && snip.includes('量子纠缠'),
  '[A17] 截断后仍是原文子串，且保留命中词',
)

// 重复文献条目：归一后去重，命中只算一条
check(matchReferences(['同一本书', '同一本书'], '同一本').length === 1, '[A18] 清单内去重后只命中一条')

// ───────────────────────────────────────────────────────────────────────────
// [B] RelationRepository.update 边界
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[B] RelationRepository.update 边界')

const b1 = ks.create({ title: '__r27_b1__', content: 'x' })
const b2 = ks.create({ title: '__r27_b2__', content: 'x' })
const b3 = ks.create({ title: '__r27_b3__', content: 'x' })
const exists = (id: string): boolean => ks.get(id) !== null

const r1 = rels.create({ source_id: b1.knowledge_id, target_id: b2.knowledge_id, relation_type: 'prerequisite' })

// 下面每一条都包了 attempt()：这些用例断言的是「非法输入应被拒绝」，
// 而拒绝失效时输入会一路撞到 SQL 层的外键约束并抛异常。不包的话脚本崩在第一条，
// 后面几十条断言全部失去执行机会——那种「红」没有定位价值。
const up1 = attempt(() =>
  rels.update(r1.relation_id, { relation_type: 'confusable' }, { knowledgeExists: exists }),
)
const up1r = up1.result
check(up1r !== null && up1r.ok === true, '[B1] 改类型成功', up1.error)
check(
  up1r !== null && up1r.ok === true && j(up1r.changed) === j(['relation_type']),
  '[B2] changed 精确（只列真变了的）',
  up1r && up1r.ok ? j(up1r.changed) : '',
)

const up2 = attempt(() =>
  rels.update(r1.relation_id, { relation_type: 'confusable' }, { knowledgeExists: exists }),
)
check(up2.result !== null && up2.result.ok === false, '[B3] 传相同值 → 拒绝（不白记一次改动）', up2.error)

const up3 = attempt(() => rels.update(r1.relation_id, {}, { knowledgeExists: exists }))
check(up3.result !== null && up3.result.ok === false, '[B4] 空 patch → 拒绝')

const up4 = attempt(() =>
  rels.update('rel_nope_002', { relation_type: 'related' }, { knowledgeExists: exists }),
)
check(up4.result !== null && up4.result.ok === false, '[B5] 关系不存在 → 拒绝')

const up5 = attempt(() =>
  rels.update(r1.relation_id, { target_id: 'kn_typo_qqq' }, { knowledgeExists: exists }),
)
check(up5.result !== null && up5.result.ok === false, '[B6] 新端点不存在 → 拒绝')
const up5err = up5.result && !up5.result.ok ? up5.result.error : up5.error
check(
  up5err.includes('kn_typo_qqq') && up5err.startsWith('target_id'),
  '[B7] 报错带字段名 + ID 值（批量场景下否则等于没说）',
  up5err,
)

const up6 = attempt(() =>
  rels.update(r1.relation_id, { source_id: b2.knowledge_id }, { knowledgeExists: exists }),
)
check(up6.result !== null && up6.result.ok === false, '[B8] 改完变成自环 → 拒绝')
const up6err = up6.result && !up6.result.ok ? up6.result.error : up6.error
check(up6err.includes('自环'), '[B9] 报错点明是自环问题', up6err)

// 等价冲突：另建一条 a1→a3(confusable)，再把它的 target 改成 a2 → 与 r1 撞车
const r2 = rels.create({ source_id: b1.knowledge_id, target_id: b3.knowledge_id, relation_type: 'confusable' })
const up7 = attempt(() =>
  rels.update(r2.relation_id, { target_id: b2.knowledge_id }, { knowledgeExists: exists }),
)
check(up7.result !== null && up7.result.ok === false, '[B10] 改完与另一条等价 → 拒绝（不让 SQL 抛 UNIQUE）')
const up7err = up7.result && !up7.result.ok ? up7.result.error : up7.error
check(
  up7err.includes(r1.relation_id),
  '[B11] 报错点出冲突的 relation_id（调用方据此先删哪条）',
  up7err,
)

// 改端点（合法）：同时改类型，整体不与既有边冲突
const up8 = attempt(() =>
  rels.update(
    r2.relation_id,
    { target_id: b2.knowledge_id, relation_type: 'related' },
    { knowledgeExists: exists },
  ),
)
check(up8.result !== null && up8.result.ok === true, '[B12] 同时改端点 + 类型 → 成功')
check(
  up8.result !== null && up8.result.ok === true && j(up8.result.changed.sort()) === j(['relation_type', 'target_id']),
  '[B13] 一次改两个字段时 changed 两个都列',
  up8.result && up8.result.ok ? j(up8.result.changed) : '',
)

// 端点存在性必须校验（注入 knowledgeExists 的意义所在）
const up9 = attempt(() =>
  rels.update(r2.relation_id, { source_id: 'kn_ghost_001' }, { knowledgeExists: exists }),
)
check(up9.result !== null && up9.result.ok === false, '[B14] source_id 不存在同样被拦下')

// ───────────────────────────────────────────────────────────────────────────
// [C] Service 层：updateRelation / deleteRelation
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[C] Service 层 updateRelation / deleteRelation')

const su1 = ks.updateRelation(r2.relation_id, { weight: 0.35 })
check(su1.ok === true && su1.relation?.weight === 0.35, '[C1] 服务层改权重成功')
check(j(su1.changed) === j(['weight']), '[C2] 服务层带回 changed')

const sd1 = ks.deleteRelation(r2.relation_id)
check(sd1.ok === true, '[C3] 服务层删除成功')
check(sd1.relation?.relation_id === r2.relation_id, '[C4] 删除返回被删关系的快照')
check(
  sd1.relation?.source_id === b1.knowledge_id && sd1.relation?.relation_type === 'related',
  '[C5] 快照含重建所需的全部参数（source/target/type）',
)
const sd2 = ks.deleteRelation(r2.relation_id)
check(sd2.ok === false, '[C6] 重复删除 → ok:false（不是静默成功）')

// 删除一条边后，它不再出现在两端节点的关系列表里
const gone = rels
  .findByKnowledge(b1.knowledge_id)
  .every((r) => r.relation_id !== r2.relation_id)
check(gone === true, '[C7] 被删的边不再出现在起点节点的关系列表')

// ───────────────────────────────────────────────────────────────────────────
// [D] searchReferences 服务层
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[D] searchReferences 服务层')

const parent = ks.create({ title: '__r27_d_parent__', content: 'x' })
const d1 = ks.create({
  title: '__r27_d1__',
  content: '正文里提到了 量子纠缠 这个词',
  references: ['Nielsen. Quantum Computation. 2000.', '另一条文献'],
})
ks.move(d1.knowledge_id, parent.knowledge_id)

const r = ks.searchReferences('quantum computation')
check(r.total_knowledge === 1, '[D1] 只命中真正引用了该文献的知识点', j(r.total_knowledge))
check(r.results[0]?.knowledge_id === d1.knowledge_id, '[D2] 命中的是 d1')
check(r.results[0]?.match_count === 1, '[D3] 该知识点命中 1 条文献')
check(
  r.results[0]?.breadcrumb?.some((b) => b.knowledge_id === parent.knowledge_id),
  '[D4] 面包屑含祖先（一眼看出录在哪一节下）',
  j(r.results[0]?.breadcrumb),
)
check(
  r.results[0]?.matches?.[0]?.ref === 'Nielsen. Quantum Computation. 2000.',
  '[D5] 命中证据带回原文',
)

// 只搜文献字段：正文里有「量子纠缠」但文献清单为空的节点不该命中
const d2 = ks.create({ title: '__r27_d2__', content: '正文大谈 quantum computation 的应用' })
const r2s = ks.searchReferences('quantum computation')
check(
  (r2s.results ?? []).every((x) => x.knowledge_id !== d2.knowledge_id),
  '[D6] 正文里出现但文献没录 → 不命中（否则「是否录入」的判断被污染）',
  j((r2s.results ?? []).map((x) => x.title)),
)

// 空查询不报错
const r3s = ks.searchReferences('   ')
check(r3s.results.length === 0 && r3s.total_knowledge === 0, '[D7] 空查询 → 空结果，不抛错')

// 多条命中聚合 + 按命中数降序
const d3 = ks.create({
  title: '__r27_d3__',
  content: 'x',
  references: ['张三. 同一本书. 上册', '张三. 同一本书. 下册'],
})
const d4 = ks.create({ title: '__r27_d4__', content: 'x', references: ['张三. 同一本书. 习题册'] })
const r4s = ks.searchReferences('张三 同一本书')
check(r4s.total_knowledge === 2, '[D8] 两个知识点都命中', j(r4s.total_knowledge))
check(
  r4s.results.length === 2 && (r4s.results[0]?.match_count ?? 0) >= (r4s.results[1]?.match_count ?? 0),
  '[D9] 按命中条数降序（命中最多的排最前）',
  j((r4s.results ?? []).map((x) => [x.title, x.match_count])),
)
const d3hit = (r4s.results ?? []).find((x) => x.knowledge_id === d3.knowledge_id)
check(d3hit?.match_count === 2, '[D10] 同一知识点多条命中被聚合在一起', j(d3hit?.match_count))

// limit 限制返回的知识点数（total 也随之收敛到返回集合）
const r5s = ks.searchReferences('张三 同一本书', { limit: 1 })
check(
  r5s.results.length === 1 && r5s.total_knowledge === 1,
  '[D11] limit 生效',
  j(r5s.total_knowledge),
)

// mode=any 放宽
const r6s = ks.searchReferences('张三 不存在的词xyz', { mode: 'any' })
check(r6s.total_knowledge >= 2, '[D12] mode=any 命中任一即算', j(r6s.total_knowledge))

db.close()

console.log(`\n总计 ${pass + failed} 项：✅ ${pass} / ❌ ${failed}`)
if (failed > 0) process.exit(1)
