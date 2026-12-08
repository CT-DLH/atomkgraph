// 清理知识点正文里的**重复段落**（一段被完整说两遍）。
//
// 起因（2026-12-07 第 6 章录入）：模型把同一段话既写进 `container_note`，又留在
// 被折叠的包装层正文里，`shape-tree.ts` 当时直接 `join('\n\n')`，于是 3/47 个节点
// 出现「说一遍 + 再说半遍」。根因已在 `mergeNotes` 修掉（新录入不再产生），
// 本脚本只处理**已经落库**的存量。
//
// 判据刻意保守：只删「被另一段完整包含、且自己更短」的段，且只对 **>40 字**的段生效
// （`一句话：…`、`**要点**：` 这类短标题行不参与，避免把总结句删掉）。
//
// 用法：`tsx scripts/optimize/fix-dup-paragraphs.ts [--db path] [--apply] [--limit N]`
import { loadEnvFile } from 'node:process'
import { resolve } from 'node:path'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'

const argv = process.argv.slice(2)
const has = (f: string): boolean => argv.includes(f)
const val = (f: string): string | undefined => {
  const i = argv.indexOf(f)
  return i >= 0 ? argv[i + 1] : undefined
}

loadEnvFile(resolve('.env'))
const dbPath = val('--db') ?? 'apps/server/data/atomkgraph.db'
const apply = has('--apply')
const limit = Number(val('--limit') ?? 500) || 500

const MIN_PARA = 40

/** 返回去掉「被完整包含的段」之后的正文；没有可删的返回 null。 */
export function dedupeParagraphs(content: string): string | null {
  const paras = String(content ?? '')
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (paras.length < 2) return null
  const drop = new Set<number>()
  for (let i = 0; i < paras.length; i++) {
    if (paras[i]!.length <= MIN_PARA) continue
    for (let j = 0; j < paras.length; j++) {
      if (i === j) continue
      if (paras[j]!.length > paras[i]!.length && paras[j]!.includes(paras[i]!)) {
        drop.add(i)
        break
      }
    }
  }
  if (drop.size === 0) return null
  return paras.filter((_, i) => !drop.has(i)).join('\n\n')
}

const db = openDatabase(dbPath)
const ks = new KnowledgeService(db)
const rows = db
  .prepare(
    `SELECT knowledge_id, title, content FROM knowledge
      WHERE deleted_at IS NULL AND length(content) > ${MIN_PARA * 2}
      ORDER BY update_time DESC LIMIT ?`,
  )
  .all(limit) as Array<{ knowledge_id: string; title: string; content: string }>

const hits: Array<{ id: string; title: string; before: number; after: string }> = []
for (const r of rows) {
  const after = dedupeParagraphs(r.content)
  if (after !== null && after.trim().length >= MIN_PARA) {
    hits.push({ id: r.knowledge_id, title: r.title, before: r.content.length, after })
  }
}

console.log(`扫描 ${rows.length} 个节点，发现 ${hits.length} 个含重复段落`)
for (const h of hits) console.log(`  · ${h.id}  ${h.title}  ${h.before} → ${h.after.length} 字`)

if (apply && hits.length) {
  let ok = 0
  for (const h of hits) {
    ks.update(h.id, { content: h.after })
    ok++
  }
  console.log(`已改写 ${ok} 个节点`)
} else if (!apply) {
  console.log('（dry-run，未写库；确认后加 --apply）')
}

closeDatabase(db)
