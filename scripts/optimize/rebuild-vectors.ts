/**
 * 全量重建向量索引（换 embedding 模型后必跑）。
 *
 * 为什么必须显式跑，而不是等 ensureTable 自动处理：
 *   search-service / question-search-service 的 `ensureTable` 只在**维度变化**时
 *   DROP + 重建向量表。nemotron-3-embed-1b → nemotron-3.5-embed-1b 两者都是 2048，
 *   维度"没变"，旧向量会被原样保留。但旧向量来自已下线的模型，与新模型不在同一
 *   向量空间 —— 混在一起检索结果是纯噪声，而且**不会报任何错**。
 *   本脚本先无条件清空两张向量表 + 映射表 + 状态表，再全量重算，绕开这个盲区。
 *
 * 用法：
 *   tsx scripts/rebuild-vectors.ts --dry     # 只看不做
 *   tsx scripts/rebuild-vectors.ts           # 真重建
 */
import { loadEnvFile } from 'node:process'
import { resolve } from 'node:path'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { SearchService } from '../../packages/core/src/services/search-service.js'
import { QuestionSearchService } from '../../packages/core/src/services/question-search-service.js'
import { SettingsService } from '../../packages/core/src/services/settings-service.js'
import { createEmbedder } from '../../packages/core/src/llm/embedding-provider.js'

const argv = process.argv.slice(2)
const dry = argv.includes('--dry')
const dbPath = 'apps/server/data/atomkgraph.db'

loadEnvFile(resolve('.env'))

const db = openDatabase(dbPath)
const settings = new SettingsService(db)
const cfg = settings.get().embedding
const apiKey = settings.resolveApiKey(cfg)
const embedder = createEmbedder(cfg, apiKey)

console.log(`模型: ${embedder.label}`)
console.log(`后端: ${embedder.backend}`)

// 1. 探测新模型真实维度
const probe = await embedder.probe()
console.log(`探测: ok=${probe.ok} dim=${probe.dim} ${probe.ms}ms`)
if (!probe.ok) {
  console.error('✗ 探测失败:', probe.error)
  closeDatabase()
  process.exit(1)
}

// 2. 记录清理前的存量
function countOf(table: string): number {
  try {
    const r = db.prepare(`SELECT COUNT(1) AS n FROM ${table}`).get() as { n: number }
    return r.n
  } catch {
    return -1
  }
}
const before = {
  knowledge_vec: countOf('knowledge_vec'),
  vec_map: countOf('vec_map'),
  vec_index_state: countOf('vec_index_state'),
  question_vec: countOf('question_vec'),
  question_vec_map: countOf('question_vec_map'),
}
console.log('\n清理前存量:', JSON.stringify(before))

if (dry) {
  console.log('\n[--dry] 不做任何修改')
  // 直接退出：db 句柄的优雅关闭在 Windows 上会触发 libuv 的
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`（sqlite-vec 扩展释放时序），
  // 对只读试跑没有任何价值，反而刷出误导性的崩溃栈。
  process.exit(0)
}

// 3. 无条件清空旧索引（关键：不依赖维度比较）
console.log('\n清空旧索引…')
for (const t of ['knowledge_vec', 'vec_map', 'vec_index_state', 'question_vec', 'question_vec_map']) {
  try {
    db.exec(`DELETE FROM ${t}`)
  } catch (e) {
    console.log(`  跳过 ${t}: ${(e as Error).message.slice(0, 80)}`)
  }
}

// 4. 把维度标记写回新模型的值（防止残留旧值误导后续判断）
db.prepare(
  `INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
).run('embedding_dim', String(probe.dim))
db.prepare(
  `INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
).run('question_embedding_dim', String(probe.dim))
console.log(`维度标记已设为 ${probe.dim}`)

// 5. 全量重建
const search = new SearchService(
  db,
  (t, r) => embedder.embed(t, r),
  (ts, r) => embedder.embedBatch(ts, r),
)
const qsearch = new QuestionSearchService(
  db,
  (t, r) => embedder.embed(t, r),
  (ts, r) => embedder.embedBatch(ts, r),
)

console.log('\n重建知识点向量…')
const t0 = Date.now()
const kChunks = await search.reindexAll()
console.log(`  知识点块数: ${kChunks}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`)

console.log('\n重建题目向量…')
const t1 = Date.now()
const qChunks = await qsearch.reindexAll()
console.log(`  题目条数: ${qChunks}  (${((Date.now() - t1) / 1000).toFixed(1)}s)`)

// 6. 复核
const after = {
  knowledge_vec: countOf('knowledge_vec'),
  vec_map: countOf('vec_map'),
  vec_index_state: countOf('vec_index_state'),
  question_vec: countOf('question_vec'),
  question_vec_map: countOf('question_vec_map'),
}
console.log('\n重建后存量:', JSON.stringify(after))

closeDatabase()
console.log('\n✅ 全量重建完成')
