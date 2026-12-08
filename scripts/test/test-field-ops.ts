// R18 字段级操作测试
//
// 覆盖此前只能「读-改-写」的三处高频摩擦：
//   [1] tag_ids + tag_mode 增量增删（不必先读出来合并）
//   [2] content_append / content_search_replace 长文局部编辑
//   [3] knowledge_type 枚举校验（非法值不再静默落库）
//   [4] before_id / after_id 精确排序 + 稀疏约定 10/20/30
//   [5] PATCH 语义与空串语义的回归（不能被本轮改动破坏）
//
// 纯内存 DB，不依赖 LLM / 向量索引 / HTTP。
// 运行：npx tsx scripts/test-field-ops.ts

import {
  openDatabase,
  KnowledgeService,
  KnowledgeValidationError,
  KnowledgeWriteError,
  normalizeKnowledgeType,
  KNOWLEDGE_TYPES,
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
/** 断言某次调用抛出指定 code 的 KnowledgeValidationError。 */
function throwsCode(fn: () => unknown, code: string, msg: string): void {
  try {
    fn()
    check(false, msg, '未抛异常')
  } catch (e) {
    const got = e instanceof KnowledgeValidationError ? e.code : `(非校验错误: ${(e as Error).name})`
    check(e instanceof KnowledgeValidationError && e.code === code, msg, `实际 code=${got}`)
  }
}

const db = openDatabase(':memory:')
const ks = new KnowledgeService(db)

// ---------------------------------------------------------------------------
// [1] tag_ids + tag_mode：增量增删
// ---------------------------------------------------------------------------
console.log('\n[1] tag_ids + tag_mode')

const t1 = ks.create({ title: '标签节点', tag_ids: ['A', 'B'] })
check(t1.tag_ids.join(',') === 'A,B', '[1] 初始 [A,B]')

const addC = ks.update(t1.knowledge_id, { tag_ids: ['C'], tag_mode: 'add' })
check(addC?.tag_ids.join(',') === 'A,B,C', '[1a] add 追加 C → A,B,C（不必先读出来）', addC?.tag_ids.join(','))

const addDup = ks.update(t1.knowledge_id, { tag_ids: ['A', 'C'], tag_mode: 'add' })
check(addDup?.tag_ids.join(',') === 'A,B,C', '[1b] add 已存在的标签：并集去重，不产生重复', addDup?.tag_ids.join(','))

const rmB = ks.update(t1.knowledge_id, { tag_ids: ['B'], tag_mode: 'remove' })
check(rmB?.tag_ids.join(',') === 'A,C', '[1c] remove 移除 B → A,C', rmB?.tag_ids.join(','))

const rmNone = ks.update(t1.knowledge_id, { tag_ids: ['ZZ'], tag_mode: 'remove' })
check(rmNone?.tag_ids.join(',') === 'A,C', '[1d] remove 不存在的标签：无副作用', rmNone?.tag_ids.join(','))

const repl = ks.update(t1.knowledge_id, { tag_ids: ['X'], tag_mode: 'replace' })
check(repl?.tag_ids.join(',') === 'X', '[1e] 显式 tag_mode=replace 整体替换 → X', repl?.tag_ids.join(','))

const defaultReplace = ks.update(t1.knowledge_id, { tag_ids: ['Y', 'Z'] })
check(defaultReplace?.tag_ids.join(',') === 'Y,Z', '[1f] 不传 tag_mode 时仍为整体替换（向后兼容）', defaultReplace?.tag_ids.join(','))

// 空数组语义
const clear = ks.update(t1.knowledge_id, { tag_ids: [] })
check(clear?.tag_ids.length === 0, '[1g] 单独传 tag_ids:[] → 清空')

throwsCode(
  () => ks.update(t1.knowledge_id, { tag_mode: 'add' }),
  'TAG_MODE_NEEDS_TAG_IDS',
  '[1h] tag_mode=add 但没给 tag_ids → 报错（不静默当无效）',
)
throwsCode(
  () => ks.update(t1.knowledge_id, { tag_ids: ['A'], tag_mode: 'merge' as never }),
  'INVALID_TAG_MODE',
  '[1i] 非法 tag_mode → 报错',
)

// ---------------------------------------------------------------------------
// [2] content 局部编辑
// ---------------------------------------------------------------------------
console.log('\n[2] content_append / content_search_replace')

const c1 = ks.create({ title: '长文', content: '# 标题\n\n正文第一段。' })
const app1 = ks.update(c1.knowledge_id, { content_append: '## 补充\n\n第二段。' })
check(
  app1?.content === '# 标题\n\n正文第一段。\n\n## 补充\n\n第二段。',
  '[2a] content_append 用空行分隔追加',
  JSON.stringify(app1?.content),
)

const c2 = ks.create({ title: '空文', content: '' })
const app2 = ks.update(c2.knowledge_id, { content_append: '第一段。' })
check(app2?.content === '第一段。', '[2b] 空正文 append 不带多余前导空行', JSON.stringify(app2?.content))

const c3 = ks.create({ title: '系数', content: 'f(x) = a x^2 + b x + c，其中 a = 2。\n另一个 a = 2 也出现。' })
const sr1 = ks.update(c3.knowledge_id, { content_search_replace: { old: 'a = 2', new: 'a = 3' } })
check(
  sr1?.content === 'f(x) = a x^2 + b x + c，其中 a = 3。\n另一个 a = 3 也出现。',
  '[2c] content_search_replace 默认替换全部出现处',
  JSON.stringify(sr1?.content),
)
const sr2 = ks.update(c3.knowledge_id, { content_search_replace: { old: 'a = 3', new: 'a = 4', all: false } })
check(
  sr2?.content === 'f(x) = a x^2 + b x + c，其中 a = 4。\n另一个 a = 3 也出现。',
  '[2d] all:false 只替换第一处',
  JSON.stringify(sr2?.content),
)
throwsCode(
  () => ks.update(c3.knowledge_id, { content_search_replace: { old: '不存在的片段', new: 'x' } }),
  'SEARCH_NOT_FOUND',
  '[2e] old 找不到 → 报错（不静默不动）',
)
throwsCode(
  () => ks.update(c3.knowledge_id, { content_search_replace: { old: '', new: 'x' } }),
  'EMPTY_SEARCH_OLD',
  '[2f] old 为空串 → 报错',
)
throwsCode(
  () => ks.update(c3.knowledge_id, { content: 'x', content_append: 'y' }),
  'CONTENT_OPS_CONFLICT',
  '[2g] content 与 content_append 同时给 → 报错（谁生效不含糊）',
)

// ---------------------------------------------------------------------------
// [3] knowledge_type 枚举校验
// ---------------------------------------------------------------------------
console.log('\n[3] knowledge_type 枚举')

check(normalizeKnowledgeType(' Fact ') === 'fact', '[3a] 归一：去空白 + 转小写', `${normalizeKnowledgeType(' Fact ')}`)
check(normalizeKnowledgeType('derivation') === 'derivation', '[3b] 合法值保留')
check(normalizeKnowledgeType('concept') === undefined, '[3c] concept 不是合法值')
check(KNOWLEDGE_TYPES.length === 5, '[3d] 枚举共 5 个值')

const typed = ks.create({ title: '机制', knowledge_type: 'mechanism' })
check(typed.knowledge_type === 'mechanism', '[3e] create 接受合法类型')
const typedNorm = ks.create({ title: '归一类型', knowledge_type: '  FACT ' as never })
check(typedNorm.knowledge_type === 'fact', '[3f] create 归一大小写/空白', typedNorm.knowledge_type)
const updTyped = ks.update(typed.knowledge_id, { knowledge_type: 'derivation' })
check(updTyped?.knowledge_type === 'derivation', '[3g] update 合法类型生效')

throwsCode(
  () => ks.create({ title: '非法', knowledge_type: 'concept' as never }),
  'INVALID_KNOWLEDGE_TYPE',
  '[3h] create 非法类型 → 报错（曾经被静默落库）',
)
throwsCode(
  () => ks.update(typed.knowledge_id, { knowledge_type: 'theorem' as never }),
  'INVALID_KNOWLEDGE_TYPE',
  '[3i] update 非法类型 → 报错',
)

// 不传 knowledge_type 的普通更新不受影响
const untouched = ks.update(typed.knowledge_id, { title: '改名' })
check(untouched?.knowledge_type === 'derivation', '[3j] 不改类型时类型保持原值（PATCH 语义）')

// ---------------------------------------------------------------------------
// [4] before_id / after_id 精确排序 + 稀疏约定
// ---------------------------------------------------------------------------
console.log('\n[4] before_id / after_id 排序')

const root = ks.create({ title: '根' })
const a = ks.create({ title: 'A', parent_id: root.knowledge_id })
const b = ks.create({ title: 'B', parent_id: root.knowledge_id })
const c = ks.create({ title: 'C', parent_id: root.knowledge_id })
const order = (): string =>
  ks
    .list()
    .filter((k) => k.parent_id === root.knowledge_id)
    .sort((x, y) => x.sort_order - y.sort_order)
    .map((k) => k.title)
    .join('')

check(order() === 'ABC', '[4a] 自动分配稀疏 sort_order：新建顺序 ABC', order())
check(
  [a, b, c].every((k) => ks.get(k.knowledge_id)!.sort_order % 10 === 0),
  '[4b] 稀疏约定：sort_order 为 10/20/30…',
  [a, b, c].map((k) => ks.get(k.knowledge_id)!.sort_order).join(','),
)

// 把 C 插到 A 之前 → CAB
ks.update(c.knowledge_id, { before_id: a.knowledge_id })
check(order() === 'CAB', '[4c] before_id 把 C 插到 A 前 → CAB', order())

// 把 A 插到 B 之后 → CBA
ks.update(a.knowledge_id, { after_id: b.knowledge_id })
check(order() === 'CBA', '[4d] after_id 把 A 插到 B 后 → CBA', order())

// 重排后仍保持 10/20/30
const sorted = ks
  .list()
  .filter((k) => k.parent_id === root.knowledge_id)
  .sort((x, y) => x.sort_order - y.sort_order)
check(
  sorted.every((k, i) => k.sort_order === (i + 1) * 10),
  '[4e] 重排后兄弟被重新编号为 10/20/30',
  sorted.map((k) => k.sort_order).join(','),
)

// 重排**只动被重排的兄弟**，不应把每个兄弟都记成「被编辑过」
const beforeEditCount = ks.get(b.knowledge_id)!.edit_count
ks.update(c.knowledge_id, { after_id: a.knowledge_id }) // 现在 CBA → BCA? 具体序不重要
check(ks.get(b.knowledge_id)!.edit_count === beforeEditCount, '[4f] 兄弟重排不增加其 edit_count（纯结构操作）')

// 非兄弟锚点 → 报错
const otherRoot = ks.create({ title: '另一个根' })
const outsider = ks.create({ title: '外人', parent_id: otherRoot.knowledge_id })
throwsCode(
  () => ks.update(a.knowledge_id, { after_id: outsider.knowledge_id }),
  'ANCHOR_NOT_SIBLING',
  '[4g] 锚点不是同父兄弟 → 报错',
)
throwsCode(
  () => ks.update(a.knowledge_id, { before_id: 'kn_nope' }),
  'ANCHOR_NOT_FOUND',
  '[4h] 锚点不存在 → 报错',
)
throwsCode(
  () => ks.update(a.knowledge_id, { before_id: a.knowledge_id }),
  'ANCHOR_IS_SELF',
  '[4i] 锚点是自己 → 报错',
)

// move 也支持锚点
const mRoot = ks.create({ title: '移动根' })
const m1 = ks.create({ title: 'M1', parent_id: mRoot.knowledge_id })
const m2 = ks.create({ title: 'M2', parent_id: mRoot.knowledge_id })
const m3 = ks.create({ title: 'M3' }) // 顶级，待移动过来
const mv = ks.move(m3.knowledge_id, mRoot.knowledge_id, { before_id: m2.knowledge_id })
const mOrder = (): string =>
  ks
    .list()
    .filter((k) => k.parent_id === mRoot.knowledge_id)
    .sort((x, y) => x.sort_order - y.sort_order)
    .map((k) => k.title)
    .join('')
check(mv.ok && mOrder() === 'M1M3M2', '[4j] move + before_id 一步完成「换父 + 定位」→ M1 M3 M2', `${mv.ok} ${mOrder()}`)
const mvBad = ks.move(m1.knowledge_id, mRoot.knowledge_id, { after_id: outsider.knowledge_id })
check(!mvBad.ok && mvBad.code === 'ANCHOR_NOT_SIBLING', '[4k] move 锚点非法 → 结构化失败（不抛）', `${mvBad.ok} ${mvBad.code}`)

// ---------------------------------------------------------------------------
// [5] PATCH / 空串语义回归
// ---------------------------------------------------------------------------
console.log('\n[5] PATCH 与空串语义')

const keep = ks.create({ title: '保持', content: '原文', tag_ids: ['T1'], difficulty: 0.2 })
const onlyTitle = ks.update(keep.knowledge_id, { title: '只改标题' })
check(
  onlyTitle?.content === '原文' && onlyTitle.tag_ids.join(',') === 'T1' && onlyTitle.difficulty === 0.2,
  '[5a] 只传 title：content / tag_ids / difficulty 全部保持',
)

const cleared = ks.update(keep.knowledge_id, { content: '' })
check(cleared?.content === '', '[5b] content:"" 是合法值（清空正文），不等于「未传」')
check(cleared?.title === '只改标题', '[5c] 清空正文不影响其它字段')

// ---------------------------------------------------------------------------
// [6] 写后自检：静默丢弃必须变成「可见的失败」
//
// 背景：曾反复观察到「接口返回成功、edit_count 照增、但 content_hash 纹丝不动」——
// 调用方以为正文写进去了，其实没进库。服务层现在写完后回读比对：
//   · 本次一个可写字段都没有 → 400 EMPTY_UPDATE（不再「edit_count +1 什么都没改」）
//   · 写进去但没落库 → 500 CONTENT_WRITE_MISMATCH
// ---------------------------------------------------------------------------
console.log('\n[6] 写后自检')

throwsCode(
  () => ks.update(keep.knowledge_id, {}),
  'EMPTY_UPDATE',
  '[6a] 空 patch（只有 knowledge_id）→ 400 EMPTY_UPDATE',
)
throwsCode(
  () => ks.update(keep.knowledge_id, { nonsense: 1 } as never),
  'EMPTY_UPDATE',
  '[6b] 只带未知字段 → 同样判为空 patch',
)

const beforeEdit = ks.get(keep.knowledge_id)!.edit_count
const beforeRev = ks.listRevisions(keep.knowledge_id).length
try {
  ks.update(keep.knowledge_id, {})
} catch {
  /* 预期抛错 */
}
check(
  ks.get(keep.knowledge_id)!.edit_count === beforeEdit &&
    ks.listRevisions(keep.knowledge_id).length === beforeRev,
  '[6c] 空 patch 被拒后：edit_count 与历史版本数都不动（不留脏副作用）',
)

const w1 = ks.update(keep.knowledge_id, { content: '第一次正文' })!
const w2 = ks.update(keep.knowledge_id, { content: '第二次正文（更长一些）' })!
check(
  w1.content_hash !== w2.content_hash && w2.content === '第二次正文（更长一些）',
  '[6d] 正常写入：正文与 content_hash 同步更新',
)

// [6e] 模拟「正文被静默丢弃」：让 repo.update 吞掉所有字段（返回没带正文的行）
type RepoLike = {
  update: (id: string, patch: unknown) => unknown
  findById: (id: string) => unknown
}
const repoRef = (ks as unknown as { repo: RepoLike }).repo
const origUpdate = repoRef.update.bind(repoRef)
repoRef.update = ((id: string, _patch: unknown) => origUpdate(id, {})) as RepoLike['update']
let guardFired = ''
try {
  ks.update(keep.knowledge_id, { content: '这段正文注定写不进去' })
} catch (e) {
  guardFired = e instanceof KnowledgeWriteError ? e.code : `(非写入错误: ${(e as Error).name})`
}
repoRef.update = origUpdate
check(
  guardFired === 'CONTENT_WRITE_MISMATCH',
  '[6e] 正文被静默丢弃 → 抛 KnowledgeWriteError（不再假装成功）',
  `code=${guardFired}`,
)

// [6f] create 后回读不到 → 明确报错，而不是返回一个「看起来对」的对象
const origFind = repoRef.findById.bind(repoRef)
repoRef.findById = (() => null) as RepoLike['findById']
let createGuard = ''
try {
  ks.create({ title: '回读不到', content: 'x' })
} catch (e) {
  createGuard = e instanceof KnowledgeWriteError ? e.code : `(非写入错误: ${(e as Error).name})`
}
repoRef.findById = origFind
check(createGuard === 'WRITE_NOT_READABLE', '[6f] create 后回读不到 → WRITE_NOT_READABLE', `code=${createGuard}`)

// [6g] 长正文（含表格）必须一字不差落库
const longBody = [
  '## 麦克劳林展开式',
  '',
  '| 函数 | 展开式 | 收敛域 |',
  '|------|--------|--------|',
  ...Array.from({ length: 60 }, (_, i) => `| $x^{${i}}$ | $\\frac{1}{${i + 1}}$ | $(-1,1)$ |`),
  '',
  '> 长解释：' + '内容'.repeat(200),
].join('\n')
const longW = ks.update(keep.knowledge_id, { content: longBody })!
check(longW.content === longBody, `[6g] 长正文（${longBody.length} 字符）一字不差落库`)

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? '✅' : '❌'} 通过 ${pass} / ${pass + failed}`)
if (failed > 0) process.exit(1)
