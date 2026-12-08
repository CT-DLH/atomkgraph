// 导入导出测试（Phase 4A）：导出 JSON → 导入新库 → 往返一致。
// 运行：npx tsx scripts/test-export.ts

import {
  openDatabase,
  KnowledgeService,
  ExportService,
  QuestionRepository,
  TagRepository,
  RelationRepository,
} from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

// 源库
const db1 = openDatabase(':memory:')
const ks = new KnowledgeService(db1)
const qrepo = new QuestionRepository(db1)
const trepo = new TagRepository(db1)
const rrepo = new RelationRepository(db1)

const tag = trepo.create({ name: '数学' })
const root = ks.create({ title: '微积分', content: '微积分研究变化率。', tag_ids: [tag.tag_id], knowledge_type: 'derivation' })
const child = ks.create({ title: '导数', parent_id: root.knowledge_id, content: '导数是变化率。' })
qrepo.create({ content: '导数的定义？', answer: '极限', relate_knowledge_ids: [child.knowledge_id] })
rrepo.create({ source_id: root.knowledge_id, target_id: child.knowledge_id, relation_type: 'prerequisite' })

const exporter1 = new ExportService(db1)
const bundle = exporter1.exportJson()
console.log('[1] 导出 JSON OK -> knowledge:', bundle.knowledge.length, 'questions:', bundle.questions.length, 'relations:', bundle.relations.length, 'tags:', bundle.tags.length)
assert(bundle.knowledge.length === 2, '应导出 2 知识点')
assert(bundle.questions.length === 1, '应导出 1 题')

// 导出 Markdown
const md = exporter1.exportTreeMarkdown()
console.log('[2] 导出 Markdown OK -> 长度', md.length)
assert(md.includes('微积分') && md.includes('导数'), 'Markdown 应含节点标题')
assert(md.includes('配套题目'), 'Markdown 应含题目段')

// 导入到新库
const db2 = openDatabase(':memory:')
const exporter2 = new ExportService(db2)
const res = exporter2.importJson(bundle)
console.log('[3] 导入新库 OK ->', JSON.stringify(res))
assert(res.knowledge === 2, `应导入 2 知识点，实际 ${res.knowledge}`)
assert(res.questions === 1 && res.relations === 1 && res.tags === 1, '题目/关系/标签各 1')

// 往返一致：新库导出的 bundle 应与原库数量一致
const bundle2 = exporter2.exportJson()
assert(bundle2.knowledge.length === bundle.knowledge.length, '往返知识点数一致')
assert(bundle2.questions.length === bundle.questions.length, '往返题目数一致')
console.log('[4] 往返一致 OK')

// 幂等：重复导入应全部跳过
const res2 = exporter2.importJson(bundle)
assert(res2.knowledge === 0 && res2.skipped > 0, '重复导入应跳过')
console.log('[5] 幂等 OK -> skipped:', res2.skipped)

db1.close()
db2.close()
console.log('\n✅ 导入导出测试全部通过（5/5）')
