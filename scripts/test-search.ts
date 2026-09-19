// 向量检索测试（Phase 3C）：用 mock embedding 验证索引/检索逻辑，不依赖 API key。
// 运行：npx tsx scripts/test-search.ts

import { openDatabase, KnowledgeService, SearchService, type EmbeddingFn } from '../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

// mock embedding：字符袋直方图（32 维）。共享字符越多 → 向量越近，
// 用于在无 API key 时验证索引/检索逻辑（真实场景用在线 embedding 模型）。
const mockEmbed: EmbeddingFn = async (text: string) => {
  const dim = 32
  const v = new Array<number>(dim).fill(0)
  for (const ch of text) {
    const i = ch.charCodeAt(0) % dim
    v[i] = (v[i] ?? 0) + 1
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1
  return v.map((x) => x / norm)
}

const db = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const search = new SearchService(db, mockEmbed)

console.log('[0] sqlite-vec 可用:', search.available)
assert(search.available === true, 'sqlite-vec 应已加载')

// 建几个知识点
const k1 = ks.create({ title: '进程管理', content: '进程是程序的一次执行，进程管理负责创建调度销毁。' })
const k2 = ks.create({ title: '内存管理', content: '内存管理负责分配回收虚拟内存分页。' })
const k3 = ks.create({ title: '泰勒展开', content: '泰勒展开用多项式逼近函数。' })
console.log('[1] 建知识点 OK ->', [k1, k2, k3].map((k) => k.title).join('/'))

// 建索引
const n = await search.reindexAll()
assert(n === 3, `应索引 3 个，实际 ${n}`)
console.log('[2] reindexAll OK ->', n)

// 检索：查询与「进程管理」更接近的文本
const hits = await search.search('进程的调度与创建', 3)
assert(hits.length > 0, '应有检索结果')
assert(hits[0]!.knowledge_id === k1.knowledge_id, `最相近应是「进程管理」，实际 ${hits[0]!.title}`)
console.log('[3] 语义检索 OK ->', hits.map((h) => `${h.title}(${h.distance.toFixed(3)})`).join(' / '))

// 更新索引：改内容后重建
ks.update(k3.knowledge_id, { content: '完全不同的内容 xyz abc' })
await search.indexKnowledge(k3.knowledge_id)
const hits2 = await search.search('进程调度', 3)
assert(hits2[0]!.knowledge_id === k1.knowledge_id, '重建后仍应命中进程管理')
console.log('[4] 更新索引 OK')

db.close()
console.log('\n✅ 向量检索测试全部通过（mock embedding）')
