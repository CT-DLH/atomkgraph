// 向量语义检索服务（计划书模块6）：sqlite-vec + 在线 embedding。
// Phase 4 增强：按 Markdown 分块，一个知识点 → 多个向量（chunk 级检索，避免长文语义被平均化）。
// 定位：向量索引是「可随时重建的纯缓存」，非事实源。

import type { DB } from '../db/connection.js'
import { vecAvailable } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { chunkContent } from '../chunking.js'

/** embedding 函数：文本 → 向量。role 区分 query/passage（部分模型需要）。生产用在线 API，测试可传 mock。 */
export type EmbeddingFn = (text: string, role?: 'query' | 'passage') => Promise<number[]>

export interface SearchHit {
  knowledge_id: string
  title: string
  distance: number
  /** 命中的块文本（可截断展示）。 */
  snippet: string
}

const VEC_TABLE = 'knowledge_vec'
const MAP_TABLE = 'vec_map'
const META_DIM = 'embedding_dim'

export class SearchService {
  private knowledge: KnowledgeRepository

  constructor(
    private db: DB,
    private embed: EmbeddingFn,
  ) {
    this.knowledge = new KnowledgeRepository(db)
    // 映射表：row_id（每块一行）<-> knowledge_id（一个知识点可多块）
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${MAP_TABLE} (row_id INTEGER PRIMARY KEY, knowledge_id TEXT NOT NULL)`,
    )
    db.exec(`CREATE INDEX IF NOT EXISTS idx_vecmap_kid ON ${MAP_TABLE}(knowledge_id)`)
  }

  get available(): boolean {
    return vecAvailable
  }

  private getDim(): number | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(META_DIM) as
      | { value: string }
      | undefined
    return row ? Number(row.value) : null
  }

  private setDim(d: number): void {
    this.db
      .prepare(
        'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(META_DIM, String(d))
  }

  private ensureTable(dim: number): boolean {
    if (!vecAvailable) return false
    const cur = this.getDim()
    if (cur === null) {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${VEC_TABLE} USING vec0(embedding float[${dim}])`)
      this.setDim(dim)
      return true
    }
    if (cur !== dim) {
      this.db.exec(`DROP TABLE IF EXISTS ${VEC_TABLE}`)
      this.db.exec(`CREATE VIRTUAL TABLE ${VEC_TABLE} USING vec0(embedding float[${dim}])`)
      this.db.prepare(`DELETE FROM ${MAP_TABLE}`).run()
      this.setDim(dim)
    }
    return true
  }

  private nextRowId(): number {
    const r = this.db.prepare(`SELECT COALESCE(MAX(row_id), 0) + 1 AS n FROM ${MAP_TABLE}`).get() as {
      n: number
    }
    return r.n
  }

  /** 删除某知识点的全部旧向量与映射。 */
  private clearKnowledge(knowledgeId: string): void {
    const rows = this.db
      .prepare(`SELECT row_id FROM ${MAP_TABLE} WHERE knowledge_id = ?`)
      .all(knowledgeId) as Array<{ row_id: number }>
    const delVec = this.db.prepare(`DELETE FROM ${VEC_TABLE} WHERE rowid = ?`)
    const delMap = this.db.prepare(`DELETE FROM ${MAP_TABLE} WHERE row_id = ?`)
    for (const r of rows) {
      delVec.run(r.row_id)
      delMap.run(r.row_id)
    }
  }

  /** 为单个知识点建/更新向量索引（分块 → 多向量）。 */
  async indexKnowledge(knowledgeId: string): Promise<number> {
    if (!vecAvailable) return 0
    const k = this.knowledge.findById(knowledgeId)
    if (!k) return 0
    // 分块：标题 + 内容按 Markdown 切分；无内容时用标题兜底
    const text = [k.title, k.content].filter(Boolean).join('\n\n')
    const chunks = chunkContent(text)
    if (chunks.length === 0) return 0

    const vectors: Array<{ text: string; vec: number[] }> = []
    for (const c of chunks) {
      vectors.push({ text: c, vec: await this.embed(c, 'passage') })
    }
    if (vectors.length === 0) return 0
    const dim = vectors[0]!.vec.length
    if (!this.ensureTable(dim)) return 0

    this.clearKnowledge(knowledgeId)
    let row = this.nextRowId()
    const insVec = this.db.prepare(
      `INSERT INTO ${VEC_TABLE}(rowid, embedding) VALUES(cast(? as integer), ?)`,
    )
    const insMap = this.db.prepare(`INSERT INTO ${MAP_TABLE}(row_id, knowledge_id) VALUES(?, ?)`)
    for (const v of vectors) {
      insVec.run(row, JSON.stringify(v.vec))
      insMap.run(row, knowledgeId)
      row++
    }
    return vectors.length
  }

  /** 批量重建全部知识点的向量索引，返回总块数。 */
  async reindexAll(): Promise<number> {
    let total = 0
    for (const k of this.knowledge.findAll()) {
      total += await this.indexKnowledge(k.knowledge_id)
    }
    return total
  }

  /** 语义检索：chunk 级命中后按知识点去重（保留最近距离）。 */
  async search(query: string, limit = 10): Promise<SearchHit[]> {
    if (!vecAvailable) return []
    const dim = this.getDim()
    if (dim === null) return []
    const qv = await this.embed(query, 'query')
    if (qv.length !== dim) return []
    // 多取一些块，去重后仍能凑够 limit 个知识点
    const raw = this.db
      .prepare(
        `SELECT rowid, distance FROM ${VEC_TABLE} WHERE embedding MATCH ? ORDER BY distance LIMIT ?`,
      )
      .all(JSON.stringify(qv), limit * 5) as Array<{ rowid: number; distance: number }>

    const best = new Map<string, { distance: number; rowid: number }>()
    for (const r of raw) {
      const m = this.db
        .prepare(`SELECT knowledge_id FROM ${MAP_TABLE} WHERE row_id = ?`)
        .get(r.rowid) as { knowledge_id: string } | undefined
      if (!m) continue
      const prev = best.get(m.knowledge_id)
      if (!prev || r.distance < prev.distance) {
        best.set(m.knowledge_id, { distance: r.distance, rowid: r.rowid })
      }
    }
    const hits: SearchHit[] = []
    for (const [kid, info] of Array.from(best.entries()).sort(
      (a, b) => a[1].distance - b[1].distance,
    )) {
      const k = this.knowledge.findById(kid)
      if (!k) continue
      hits.push({
        knowledge_id: kid,
        title: k.title,
        distance: info.distance,
        snippet: k.content.slice(0, 120),
      })
      if (hits.length >= limit) break
    }
    return hits
  }
}
