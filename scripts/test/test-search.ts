// 向量检索测试（Phase 3C）：用 mock embedding 验证索引/检索逻辑，不依赖 API key。
// 运行：npx tsx scripts/test-search.ts

import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openDatabase,
  KnowledgeService,
  KnowledgeRepository,
  SearchService,
  type EmbeddingFn,
} from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (cond) return
  // 输出带 ✗ 的行是变异执行器的判据（它靠「有没有一条 ✗ 命中用例编号」判断变红）
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}

/** 断言相等并回显实际值——只写 assert(a===b) 时失败信息看不出差在哪。 */
function eq(msg: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    console.log(`✗ ${msg}（期望 ${e}，实际 ${a}）`)
    throw new Error(`断言失败: ${msg}（期望 ${e}，实际 ${a}）`)
  }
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

// ===== 索引新鲜度：谁能被认出来、只补过期的、补失败不留假状态 =====
// 背景：批量脚本（know-ingest / draft-ingest apply）走 repo 直接写库，
// 绕过了 server 的写后自动索引 → 索引静默变旧 → locate 时「明明库里有，模型却判 create」。
// 只靠「vec_map 里有没有行」判不出来，所以有了 vec_index_state。

const db2 = openDatabase(':memory:')
const ks2 = new KnowledgeService(db2)
const repo2 = new KnowledgeRepository(db2)
const s2 = new SearchService(db2, mockEmbed)

const a = ks2.create({ title: '进程调度', content: '进程调度算法包括先来先服务、时间片轮转。' })
const b = ks2.create({ title: '页面置换', content: '页面置换算法包括 LRU、FIFO、OPT。' })
const c = ks2.create({ title: '空节点', content: '' })

// 5-1 全新库：所有节点都算「未索引」
const r0 = s2.staleReport()
eq('5-1 全新库全部未索引', r0.unindexed.length, 3)
eq('5-1 没有已过期的', r0.outdated.length, 0)
eq('5-1 总数', r0.total, 3)

// 5-2 增量补齐；每条都要落状态（状态表回答的是「按哪版正文建的」，不是「有没有行」）
const fixed = await s2.reindexStale()
eq('5-2 补了 3 个节点', fixed.nodes, 3)
eq('5-2 补完不再过期', s2.staleReport().total, 0)
const emptyState = db2
  .prepare('SELECT chunk_count FROM vec_index_state WHERE knowledge_id = ?')
  .get(c.knowledge_id) as { chunk_count: number } | undefined
assert(emptyState !== undefined, '5-2 每条索引过的节点都要有状态行')

// 5-3 只有正文变了才算过期；只改排序不算
ks2.update(a.knowledge_id, { content: '进程调度算法包括先来先服务、时间片轮转、多级反馈队列。' })
const r1 = s2.staleReport()
eq('5-3 改正文后过期 1 个', r1.outdated.length, 1)
eq('5-3 过期的是「进程调度」', r1.outdated[0]?.knowledge_id, a.knowledge_id)
repo2.setSortOrder(b.knowledge_id, 9)
eq('5-3 只改排序不算过期', s2.staleReport().total, 1)

// 5-4 增量只动过期的：新鲜节点的索引行不能重建（row_id 会变）
const rowsBefore = db2
  .prepare('SELECT row_id FROM vec_map WHERE knowledge_id = ? ORDER BY row_id')
  .all(b.knowledge_id)
const inc = await s2.reindexStale()
eq('5-4 只补了 1 个', inc.nodes, 1)
const rowsAfter = db2
  .prepare('SELECT row_id FROM vec_map WHERE knowledge_id = ? ORDER BY row_id')
  .all(b.knowledge_id)
eq('5-4 新鲜节点没被重建', JSON.stringify(rowsAfter), JSON.stringify(rowsBefore))
eq('5-4 补完清零', s2.staleReport().total, 0)
const hits3 = await s2.search('多级反馈队列', 3)
eq('5-4 检索到的是更新后的正文', hits3[0]?.knowledge_id, a.knowledge_id)

// 5-5 用 limit 截断时要如实报剩余，不能假装全补完了
ks2.update(b.knowledge_id, { content: '页面置换算法：LRU 是最近最久未使用。' })
ks2.update(c.knowledge_id, { content: '新填了内容的节点。' })
const lim = await s2.reindexStale({ limit: 1 })
eq('5-5 只补 1 个', lim.nodes, 1)
eq('5-5 报告还剩 1 个', lim.remaining, 1)
eq('5-5 确实还剩 1 个过期', s2.staleReport().total, 1)

// 5-6 embedding 失败不能先把状态记成「新鲜」——否则下次检查直接漏掉它
const boom: EmbeddingFn = async () => {
  throw new Error('网络断了')
}
const sBoom = new SearchService(db2, boom)
let threw = false
try {
  await sBoom.reindexStale()
} catch {
  threw = true
}
eq('5-6 失败要抛出（不能静默当成功）', threw, true)
eq('5-6 状态没被提前记下', s2.staleReport().total, 1)

// 5-7 单点写后索引（server 的 autoIndex 走这条）也要把状态刷新
await s2.reindexStale()
ks2.update(b.knowledge_id, { content: 'LRU 与 FIFO 的区别在于是否考虑访问历史。' })
eq('5-7 改完变过期', s2.staleReport().total, 1)
await s2.indexKnowledge(b.knowledge_id)
eq('5-7 单点索引后清零', s2.staleReport().total, 0)

// 5-8 已删除的节点不该出现在过期清单里（它已经不该被检索到）
ks2.remove(b.knowledge_id)
eq('5-8 删除节点不算过期', s2.staleReport().total, 0)

// 5-9 换 embedding 模型（维度变了）后旧状态必须作废：
// 向量表会被重建，若状态还留着「已索引」，就会出现「看着新鲜、其实一条向量都没有」
const dim16: EmbeddingFn = async (text: string) => {
  const v = new Array<number>(16).fill(0)
  for (const ch of text) v[ch.charCodeAt(0) % 16] = (v[ch.charCodeAt(0) % 16] ?? 0) + 1
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1
  return v.map((x) => x / norm)
}
const s16 = new SearchService(db2, dim16)
await s16.indexKnowledge(a.knowledge_id)
eq('5-9 换模型后其它节点回到未索引', s16.staleReport().unindexed.length, 1)

// 5-10 老库升级：状态表为空但索引已有内容时，不能把全库报成过期（那等于白烧一遍 embedding）
const tmp = join(tmpdir(), `akg-state-${Date.now()}.db`)
const db3 = openDatabase(tmp)
const s3 = new SearchService(db3, mockEmbed)
new KnowledgeService(db3).create({ title: '老节点', content: '升级前就已经建好索引的内容。' })
await s3.reindexAll()
db3.exec('DELETE FROM vec_index_state')
const s3b = new SearchService(db3, mockEmbed)
eq('5-10 老库不白烧全量重建', s3b.staleReport().total, 0)
db3.close()
for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`]) rmSync(f, { force: true })

db.close()
db2.close()
console.log('\n✅ 向量检索测试全部通过（mock embedding）')
