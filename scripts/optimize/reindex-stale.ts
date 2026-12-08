/**
 * 补「过期 / 未建」的向量索引。
 *
 * 为什么需要它：批量脚本（know-ingest / 修数据的一次性脚本）走 repo 直接写库，
 * 绕过了 server 的写后自动索引 —— 索引不会报错，只会静默变旧。
 * `vec_index_state.content_hash` 是唯一能认出这种漂移的东西，
 * 所以这里只补脏的，不全量重算。
 *
 * 用法：`tsx scripts/reindex-stale.ts [--limit N] [--dry] [--db path]`
 */
import { loadEnvFile } from 'node:process'
import { resolve } from 'node:path'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { SearchService } from '../../packages/core/src/services/search-service.js'
import { SettingsService } from '../../packages/core/src/services/settings-service.js'
import { createEmbedder } from '../../packages/core/src/llm/embedding-provider.js'

const argv = process.argv.slice(2)
const has = (f: string): boolean => argv.includes(f)
const val = (f: string): string | undefined => {
  const i = argv.indexOf(f)
  return i >= 0 ? argv[i + 1] : undefined
}

loadEnvFile(resolve('.env'))

const dbPath = val('--db') ?? 'apps/server/data/atomkgraph.db'
const limit = Number(val('--limit') ?? 40) || 40
const dry = has('--dry')

const db = openDatabase(dbPath)
const settings = new SettingsService(db)
const cfg = settings.get().embedding
const embedder = createEmbedder(cfg, settings.resolveApiKey(cfg))
const search = new SearchService(db, (text, role) => embedder.embed(text, role))

if (!search.available) {
  console.error('向量表不可用（sqlite-vec 未加载），不处理')
  process.exit(1)
}

const rep = search.staleReport()
console.log(
  `未建索引 ${rep.unindexed.length} 个 / 正文改过 ${rep.outdated.length} 个（共 ${rep.total} 个知识点）`,
)
if (dry) {
  for (const s of [...rep.unindexed, ...rep.outdated].slice(0, 20)) {
    console.log(`  · ${s.knowledge_id}  ${s.title}`)
  }
  closeDatabase()
  process.exit(0)
}

let nodes = 0
let chunks = 0
for (;;) {
  const r = await search.reindexStale({ limit })
  nodes += r.nodes
  chunks += r.chunks
  console.log(`  本批 ${r.nodes} 个节点 / ${r.chunks} 块，剩余 ${r.remaining}`)
  if (r.nodes === 0 || r.remaining === 0) break
}
console.log(`索引已补齐：${nodes} 个节点 / ${chunks} 块`)
closeDatabase()
