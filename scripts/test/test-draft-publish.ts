// R13 创作页发布测试：DraftService.publish（草稿 → 知识点）+ process 的 is_orphan 扩展。
// 用注入的 mock 拆解器，不依赖 LLM API key。
// 运行：npx tsx scripts/test-draft-publish.ts

import { openDatabase, DraftService, KnowledgeRepository, type SplitNode } from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const db = openDatabase(':memory:')
const knowledge = new KnowledgeRepository(db)

// mock 拆解树：两条顶级分支（模拟 LLM 输出）
const mockTree: SplitNode[] = [
  { title: '进程五大特征', content: '动态性、并发性、独立性。', parent_hint: null, knowledge_type: 'fact', children: [] },
  {
    title: '聚簇索引',
    content: '决定数据行物理存储顺序。',
    parent_hint: null,
    knowledge_type: 'mechanism',
    children: [{ title: '二级索引', content: '叶子存主键，需回表。', parent_hint: '聚簇索引', knowledge_type: 'mechanism', children: [] }],
  },
]

const service = new DraftService(db, async () => mockTree)

let pass = 0
const ok = (label: string): void => {
  pass++
  console.log(`${label} OK`)
}

// [1] publish 未挂载 → 单个知识点 + is_orphan=true + 草稿归档
const d1 = service.create({ content: '这是我写的讲解正文。', title: '我的第一篇知识点' })
const before = knowledge.findAll().length
const pub1 = service.publish(d1.draft_id)
assert(knowledge.findAll().length === before + 1, 'publish 应只新建 1 个知识点')
assert(pub1.knowledge.title === '我的第一篇知识点', 'title 应沿用草稿 title')
assert(pub1.knowledge.content === '这是我写的讲解正文。', 'content 应沿用草稿正文')
assert(pub1.knowledge.parent_id === null, '未挂载时 parent_id 应为 null')
assert(pub1.knowledge.is_orphan === true, '未挂载时 is_orphan 应为 true（落暂存区）')
assert(pub1.knowledge.knowledge_id.startsWith('kn'), '应生成 kn 前缀 ID')
assert(pub1.draft.status === 'archived', 'R13：发布后草稿应归档')
assert(service.list('active').length === 0, '发布后活动草稿区应为空')
ok('[1] publish 未挂载 → 落暂存区 + 草稿归档')

// [2] publish 指定 parentId → 挂到已有节点下，is_orphan=false
const parent = knowledge.create({ title: '操作系统' })
const d2 = service.create({ content: '进程相关讲解', title: '进程' })
const pub2 = service.publish(d2.draft_id, { parentId: parent.knowledge_id })
assert(pub2.knowledge.parent_id === parent.knowledge_id, '应挂到指定父节点下')
assert(pub2.knowledge.is_orphan === false, '有父节点时 is_orphan 应为 false')
assert(knowledge.findAll().filter((k) => k.parent_id === parent.knowledge_id).length === 1, '父节点下应有 1 个子节点')
assert(service.get(d2.draft_id)!.status === 'archived', '发布后草稿应归档')
ok('[2] publish 指定父节点 → 挂接 + 草稿归档')

// [3] publish 覆盖 title / knowledge_type / tag_ids
const d3 = service.create({ content: '正文 A', title: '原标题' })
const pub3 = service.publish(d3.draft_id, { title: '覆盖标题', knowledgeType: 'skill' })
assert(pub3.knowledge.title === '覆盖标题', 'title 应被覆盖')
assert(pub3.knowledge.knowledge_type === 'skill', 'knowledge_type 应被覆盖')
ok('[3] publish 覆盖 title / knowledge_type')

// [4] publish 无 title 草稿 → 标题回落到内容首行
const d4 = service.create({ content: '## 数据库\n正文若干' })
const pub4 = service.publish(d4.draft_id)
assert(pub4.knowledge.title === '数据库', `无 title 时应回落内容首行，实际 "${pub4.knowledge.title}"`)
ok('[4] publish 无 title → 回落内容首行')

// [5] publish 不存在的草稿 → 抛「草稿不存在」
let notFound = false
try {
  service.publish('draft_nope')
} catch (e) {
  notFound = (e as Error).message === '草稿不存在'
}
assert(notFound, '发布不存在的草稿应抛「草稿不存在」')
ok('[5] publish 不存在草稿报错')

// [6] process + is_orphan=true（无 parentId，无 title）→ 顶级节点进未归档岛，子节点照常归属
const d5 = service.create({ content: '跨学科材料' })
const r6 = await service.process(d5.draft_id, { isOrphan: true })
assert(r6.import.created === 3, `应创建 3 个知识点，实际 ${r6.import.created}`)
const roots6 = r6.import.roots
assert(roots6.length === 2, '应有 2 个顶级根')
assert(roots6.every((k) => k.is_orphan === true), 'is_orphan=true 时顶级根应全部进未归档岛')
const cluster6 = r6.import.ids.map((id) => knowledge.findById(id)!).find((k) => k.title === '聚簇索引')!
const sub6 = knowledge.findAll().find((k) => k.title === '二级索引')!
assert(sub6.parent_id === cluster6.knowledge_id, '子节点应照常挂在其父节点下')
assert(sub6.is_orphan === false, '子节点不应是未归档点')
assert(r6.draft.status === 'archived', 'process 成功后草稿应归档')
ok('[6] process is_orphan=true → 顶级进暂存区、子孙正常挂接')

// [7] process + is_orphan=true 但指定了 parentId → is_orphan 被忽略（有明确归属）
const d6 = service.create({ content: '材料 B' })
const r7 = await service.process(d6.draft_id, { parentId: parent.knowledge_id, isOrphan: true })
assert(r7.import.roots.every((k) => k.is_orphan === false), '指定 parentId 时 is_orphan 应被忽略')
assert(r7.import.roots.every((k) => k.parent_id === parent.knowledge_id), '应挂到指定父节点下')
ok('[7] process 指定 parentId 时 is_orphan 被忽略')

// [8] process + is_orphan=true 且有 title → is_orphan 被忽略（有根标题=已命名归档）
const d7 = service.create({ content: '材料 C', title: '我的根标题' })
const r8 = await service.process(d7.draft_id, { isOrphan: true })
assert(r8.import.roots.every((k) => k.is_orphan === false), '有 rootTitle 时 is_orphan 应被忽略')
ok('[8] process 有 rootTitle 时 is_orphan 被忽略')

// [9] 归档草稿可转回活动并再次发布
const back = service.unarchive(d1.draft_id)!
assert(back.status === 'active', '归档草稿应可转回活动')
const pubAgain = service.publish(d1.draft_id)
assert(pubAgain.draft.status === 'archived', '再次发布后仍应归档')
ok('[9] 归档草稿可转回再发布')

console.log(`\n✅ R13 创作页发布测试全部通过（${pass}/${pass}）`)
