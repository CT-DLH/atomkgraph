// R1 缓存区测试：draft 表 + DraftRepository + DraftService（固定拆解管线 → 入库）。
// 用注入的 mock 拆解器，不依赖 LLM API key。
// 运行：npx tsx scripts/test-draft.ts

import { openDatabase, DraftRepository, DraftService, KnowledgeRepository, type SplitNode } from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const db = openDatabase(':memory:')
const repo = new DraftRepository(db)
const knowledge = new KnowledgeRepository(db)

// 固定 mock 拆解树（模拟 LLM 输出：一份跨学科草稿拆出两条分支）
const mockTree: SplitNode[] = [
  {
    title: '进程的五大特征',
    content: '动态性、并发性、独立性、异步性、结构性。',
    parent_hint: null,
    knowledge_type: 'fact',
    children: [],
  },
  {
    title: '聚簇索引',
    content: '聚簇索引决定数据行的物理存储顺序。',
    parent_hint: null,
    knowledge_type: 'mechanism',
    children: [
      { title: '二级索引', content: '二级索引叶子节点存主键值，需回表。', parent_hint: '聚簇索引', knowledge_type: 'mechanism', children: [] },
    ],
  },
]

let calls = 0
const service = new DraftService(db, async () => {
  calls++
  return mockTree
})

// [1] 创建草稿
const d1 = service.create({ content: '# 材料\n进程与索引的笔记', title: '混合材料' })
assert(d1.draft_id.startsWith('draft_'), '应生成 draft_ 前缀 ID')
assert(d1.status === 'active' && d1.processed_at === null, '新草稿应为 active 且未处理')
console.log('[1] create OK ->', d1.draft_id)

// [2] 空内容拒绝
let rejected = false
try {
  service.create({ content: '   ' })
} catch {
  rejected = true
}
assert(rejected, '空内容应被拒绝')
console.log('[2] 空内容拒绝 OK')

// [3] 列表 + label 推导（无 title 时取内容首行）
const d2 = service.create({ content: '## 数据库\n聚簇索引与非聚簇索引' })
const active = service.list('active')
assert(active.length === 2, `活动区应有 2 条，实际 ${active.length}`)
const d2row = active.find((x) => x.draft_id === d2.draft_id)!
assert(d2row.label === '数据库', `label 应取首行去 #，实际 "${d2row.label}"`)
assert(active.find((x) => x.draft_id === d1.draft_id)!.label === '混合材料', '有 title 时用 title')
console.log('[3] list/label OK ->', active.map((x) => x.label).join(' | '))

// [4] 编辑内容
const edited = service.update(d1.draft_id, { content: '订正后的材料' })
assert(edited!.content === '订正后的材料', 'update 应改内容')
let emptyRejected = false
try {
  service.update(d1.draft_id, { content: '  ' })
} catch {
  emptyRejected = true
}
assert(emptyRejected, '空内容 update 应抛错')
console.log('[4] update OK')

// [5] 处理：拆解入库 + 记录结果
const before = knowledge.findAll().length
const { result, import: imported } = await service.process(d1.draft_id, { parentId: null })
assert(calls === 1, '应调用一次拆解器')
assert(imported.created === 3, `应创建 3 个知识点，实际 ${imported.created}`)
assert(knowledge.findAll().length === before + 3, '知识库应新增 3 个节点')
assert(result.created === 3 && result.ids.length === 3, '结果摘要应含 3 个 id')
assert(result.roots.length === 2, '顶层根应有 2 个（多学科分支）')
assert(!!result.processed_at, '应记录处理时间')
console.log('[5] process OK -> created=3 roots=', result.roots.map((r) => r.title).join('/'))

// [6] R13 新语义：处理产出知识点后草稿自动归档（离开活动草稿区），内容保留
const after = service.get(d1.draft_id)!
assert(after.status === 'archived', 'R13：处理后草稿应自动归档')
assert(after.content === '订正后的材料', '处理不消耗草稿内容（可转回再处理）')
assert(after.result!.ids.length === 3, '草稿应记住上次生成的知识点 id')
service.unarchive(d1.draft_id)
const again = await service.process(d1.draft_id)
assert(again.import.created === 3, '转回活动后可重复处理（再建 3 个）')
assert(service.get(d1.draft_id)!.status === 'archived', '再次处理后仍应归档')
console.log('[6] 处理后自动归档 + 可转回重处理 OK -> 累计知识点', knowledge.findAll().length)

// [7] 归档 / 转回（此时 d1 已被 [6] 归档，d2 仍活动）
assert(service.get(d1.draft_id)!.status === 'archived', 'd1 已在归档区')
assert(service.list('active').length === 1, '活动区应剩 d2 一条')
assert(service.list('archived').length === 1, '归档区应有 d1 一条')
assert(service.countActive() === 1, 'countActive 应为 1')
assert(service.unarchive(d1.draft_id)!.status === 'active', '转回后应为 active')
assert(service.archive(d1.draft_id)!.status === 'archived', '归档后状态应为 archived')
console.log('[7] archive/unarchive OK')

// [8] 处理顺序：parent_id 挂到已有节点下
const parent = knowledge.create({ title: '操作系统' })
await service.process(d2.draft_id, { parentId: parent.knowledge_id })
const children = knowledge.findAll().filter((k) => k.parent_id === parent.knowledge_id)
assert(children.length === 2, `应 2 个顶级节点挂到父节点下，实际 ${children.length}`)
// 二级节点应挂在「聚簇索引」下
const cluster = knowledge.findAll().find((k) => k.title === '聚簇索引')!
const grand = knowledge.findAll().filter((k) => k.parent_id === cluster.knowledge_id)
assert(grand.length === 1 && grand[0]!.title === '二级索引', '子节点层级应保持')
console.log('[8] process with parentId OK ->', children.length, '个顶级 +', grand.length, '个二级')

// [9] 删除
assert(service.remove(d2.draft_id) === true, 'remove 应返回 true')
assert(service.get(d2.draft_id) === null, '删除后应查不到')
assert(service.remove('draft_nope') === false, '删除不存在的应返回 false')
console.log('[9] delete OK')

// [10] 处理不存在的草稿应抛错（HTTP 层转 404）
let notFound = false
try {
  await service.process('draft_nope')
} catch (e) {
  notFound = (e as Error).message === '草稿不存在'
}
assert(notFound, '处理不存在的草稿应抛「草稿不存在」')
console.log('[10] 不存在草稿报错 OK')

// [11] 脏 result_json 容错
repo.update(d1.draft_id, { content: 'x' })
db.prepare("UPDATE draft SET result_json = 'not-json' WHERE draft_id = ?").run(d1.draft_id)
assert(repo.findById(d1.draft_id)!.result === null, '脏 JSON 应降级为 null 而非抛错')
console.log('[11] 脏 JSON 容错 OK')

console.log('\n✅ R1 缓存区测试全部通过（11/11）')
