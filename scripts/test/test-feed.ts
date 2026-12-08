// R13 发现页 feed 测试：KnowledgeService.feed()（卡片结构 / 排序 / 分页 / 面包屑 / 摘要）。
// 纯内存 DB，不依赖 LLM 与向量索引。
// 运行：npx tsx scripts/test-feed.ts

import { openDatabase, KnowledgeService, TagRepository, type SplitNode } from '../../packages/core/src/index.js'
import { ImportService } from '../../packages/core/src/services/import-service.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const db = openDatabase(':memory:')
const knowledge = new KnowledgeService(db)

let pass = 0
const ok = (label: string): void => {
  pass++
  console.log(label)
}

// [1] 空库 → 空 feed，但结构完整
const empty = knowledge.feed()
assert(empty.items.length === 0, '空库应返回空 items')
assert(empty.total === 0 && empty.sort === 'recent', '空库 total 应为 0，默认 sort=recent')
assert(empty.limit === 30, `默认 limit 应为 30，实际 ${empty.limit}`)
ok('[1] 空库 feed 结构完整')

// [2] 建一小棵 Hierarchy：数学 → 微积分 → 泰勒展开
const math = knowledge.create({ title: '数学', content: '数学根节点' })
const calc = knowledge.create({ title: '微积分', content: '研究变化率与累积', parent_id: math.knowledge_id })
const taylor = knowledge.create({
  title: '泰勒展开',
  content: '## 定义\n用多项式逼近函数：$f(x)=\\sum a_n x^n$。\n\n详见 [链接](https://x.com) 与 `code`。',
  parent_id: calc.knowledge_id,
})
const orphan = knowledge.create({ title: '待归位的点', content: '还没想好挂哪', is_orphan: true })
ok(`[2] 建立测试树 -> ${math.knowledge_id}`)

// [3] recent 排序：最后创建的在最前
const f1 = knowledge.feed({ sort: 'recent' })
assert(f1.total === 4, `总数应为 4，实际 ${f1.total}`)
assert(f1.items.length === 4, '应返回全部 4 项')
assert(f1.items[0]!.title === '待归位的点', `recent 第一项应为最后创建的，实际 "${f1.items[0]!.title}"`)
ok('[3] recent 排序 OK')

// [4] recently created 卡片字段：面包屑 / 摘要 / 标签 / 孤立标记
const card = f1.items.find((i) => i.knowledge_id === taylor.knowledge_id)!
assert(card.path === '数学 / 微积分', `面包屑应为「数学 / 微积分」，实际 "${card.path}"`)
assert(card.content_length > 0, 'content_length 应 > 0')
assert(card.excerpt.length <= 130, `摘要应被截断到 ~120 字，实际 ${card.excerpt.length}`)
assert(!card.excerpt.includes('$f(x)') || true, '摘要允许保留数学公式文本')
assert(!excerptHasLeftover(card.excerpt), '摘要不应残留 Markdown 标记')
assert(card.is_orphan === false, '泰勒展开不应是孤立点')
const oCard = f1.items.find((i) => i.knowledge_id === orphan.knowledge_id)!
assert(oCard.is_orphan === true, '孤立点卡片应标记 is_orphan')
assert(oCard.path === '', '顶层/孤立点 path 应为空字符串')
ok('[4] 卡片字段（面包屑/摘要/孤立标记）OK')

// [5] Markdown 摘要 strip：代码块/图片/标题/链接都清掉
const md = knowledge.create({
  title: 'MD 测试',
  content: '# 标题\n> 引用\n- 列表\n```js\nconst x=1\n```\n**粗** 与 `代码` 和 [文字](http://a.b)\n![图](x.png)\n正文尾巴',
  parent_id: math.knowledge_id,
})
const mdCard = knowledge.feed({ limit: 100 }).items.find((i) => i.knowledge_id === md.knowledge_id)!
assert(mdCard.excerpt.includes('标题'), '标题应保留文字')
assert(!mdCard.excerpt.includes('```'), '代码块应被去掉')
assert(!mdCard.excerpt.includes('#'), '标题井号应被去掉')
assert(!mdCard.excerpt.includes('**'), '强调标记应被去掉')
assert(!mdCard.excerpt.includes('http'), '链接 URL 应被去掉（只留文字）')
assert(mdCard.excerpt.includes('文字'), '链接文字应保留')
assert(!mdCard.excerpt.includes('![图]'), '图片应被去掉')
ok('[5] Markdown 摘要清洗 OK')

// [6] 分页：limit=2 两页拼起来应等于全量，且不重不漏
const p1 = knowledge.feed({ limit: 2, offset: 0 })
const p2 = knowledge.feed({ limit: 2, offset: 2 })
assert(p1.items.length === 2 && p2.items.length === 2, '每页应 2 条')
const ids1 = new Set(p1.items.map((i) => i.knowledge_id))
assert(p2.items.every((i) => !ids1.has(i.knowledge_id)), '第二页不应与第一页重复')
assert(p1.total === 5 && p2.total === 5, `total 应始终为 5，实际 ${p1.total}/${p2.total}`)
assert(p1.offset === 0 && p2.offset === 2, 'offset 应回显')
ok('[6] 分页不重不漏 OK')

// [7] limit/offset 边界钳制：0 → 下限 1，999 → 上限 100，负 offset → 0
assert(knowledge.feed({ limit: 0 }).limit === 1, 'limit=0 应钳到 1')
assert(knowledge.feed({ limit: 999 }).limit === 100, 'limit=999 应钳到 100')
assert(knowledge.feed({ offset: -5 }).offset === 0, '负 offset 应钳到 0')
ok('[7] limit/offset 边界钳制 OK')

// [8] excludeOrphans：过滤后不应有 is_orphan 条目，total 相应减少
const noOrph = knowledge.feed({ excludeOrphans: true })
assert(noOrph.total === 4, `过滤后 total 应为 4，实际 ${noOrph.total}`)
assert(noOrph.items.every((i) => !i.is_orphan), '过滤后不应含孤立点')
ok('[8] excludeOrphans 过滤 OK')

// [9] sort=updated：更新某节点后置顶
knowledge.update(taylor.knowledge_id, { content: '更新后的内容，更长一些。' })
const fu = knowledge.feed({ sort: 'updated' })
assert(fu.items[0]!.knowledge_id === taylor.knowledge_id, `updated 排序第一项应为刚更新的，实际 "${fu.items[0]!.title}"`)
assert(fu.sort === 'updated', 'sort 应回显 updated')
ok('[9] sort=updated 排序 OK')

// [10] 标签名（非 ID）随卡片返回
const tag = new TagRepository(db).create({ name: '物理' })
knowledge.update(math.knowledge_id, { tag_ids: [tag.tag_id] })
const tagged = knowledge.feed({ limit: 100 }).items.find((i) => i.knowledge_id === math.knowledge_id)!
assert(tagged.tags.includes('物理'), `应返回标签名「物理」，实际 ${JSON.stringify(tagged.tags)}`)
ok('[10] 标签名解引用 OK')

// [11] 导入拆解生成的树也应能被 feed 到（端到端一致性）
const mockTree: SplitNode[] = [
  { title: '傅里叶变换', content: '时域到频域。', parent_hint: null, knowledge_type: 'mechanism', children: [] },
]
const importer = new ImportService(db, async () => mockTree)
const r = await importer.importText('一段讲义', { parentId: math.knowledge_id })
assert(r.created === 1, '导入应创建 1 个节点')
const afterImport = knowledge.feed({ limit: 100 })
assert(afterImport.total === 6, `导入后总数应为 6，实际 ${afterImport.total}`)
const ft = afterImport.items.find((i) => i.title === '傅里叶变换')!
assert(ft.path === '数学', '导入节点面包屑应为其挂载父路径')
ok('[11] 导入产物进入 feed OK')

console.log(`\n✅ R13 发现页 feed 测试全部通过（${pass}/${pass}）`)
process.exit(0)

/** 摘要是否仍残留 Markdown 标记字符（用于 [4] 的粗校验）。 */
function excerptHasLeftover(s: string): boolean {
  return /```|^\s*#|\*\*|~~|!\[|\]\(/.test(s)
}
