// 向量语义检索服务（计划书模块6）：sqlite-vec + 在线 embedding。
// Phase 4 增强：按 Markdown 分块，一个知识点 → 多个向量（chunk 级检索，避免长文语义被平均化）。
// 定位：向量索引是「可随时重建的纯缓存」，非事实源。

import type { DB } from '../db/connection.js'
import { vecAvailable } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { chunkContent } from '../chunking.js'

/** embedding 函数：文本 → 向量。role 区分 query/passage（部分模型需要）。生产用在线 API，测试可传 mock。 */
export type EmbeddingFn = (text: string, role?: 'query' | 'passage') => Promise<number[]>

/** 批量 embedding：多段文本 → 多向量（同序）。用于索引重建时按批调用，避免逐条串行超时。 */
export type EmbeddingBatchFn = (texts: string[], role?: 'query' | 'passage') => Promise<number[][]>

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
    private batchEmbed?: EmbeddingBatchFn,
  ) {
    this.knowledge = new KnowledgeRepository(db)
    this.migrateMapTable()
    // 映射表：row_id（每块一行）<-> knowledge_id（一个知识点可多块）
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${MAP_TABLE} (row_id INTEGER PRIMARY KEY, knowledge_id TEXT NOT NULL)`,
    )
    db.exec(`CREATE INDEX IF NOT EXISTS idx_vecmap_kid ON ${MAP_TABLE}(knowledge_id)`)
  }

  /**
   * 迁移旧版 vec_map 表结构。
   * 旧结构为 (knowledge_id TEXT PRIMARY KEY, row_id INTEGER UNIQUE NOT NULL)，
   * 只支持「一个知识点 → 一个向量」；当前设计为 chunk 级多向量（一个知识点 → 多行），
   * 旧主键会使其在重建索引时抛 UNIQUE constraint failed。
   * 检测到旧结构则整体清空向量缓存，由后续 indexKnowledge/reindexAll 从头重建。
   */
  private migrateMapTable(): void {
    const exists = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(MAP_TABLE) as { name: string } | undefined
    if (!exists) return
    const cols = this.db.prepare(`PRAGMA table_info(${MAP_TABLE})`).all() as Array<{
      name: string
      pk: number
    }>
    const kidIsPk = cols.some((c) => c.name === 'knowledge_id' && c.pk > 0)
    if (!kidIsPk) return
    // 向量缓存是可重建的纯缓存，旧结构直接丢弃
    this.db.exec(`DROP TABLE IF EXISTS ${MAP_TABLE}`)
    this.db.exec(`DROP TABLE IF EXISTS ${VEC_TABLE}`)
    this.db.prepare(`DELETE FROM meta WHERE key = ?`).run(META_DIM)
  }

  /**
   * 运行时替换 embedding 后端（设置页切换 provider / 模型后调用）。
   * 索引本身是「可重建缓存」，换后端后旧向量维度可能不匹配 ——
   * ensureTable 检测到维度变化会自动重建表，之后需要 reindexAll 重新灌数据。
   */
  setEmbedder(embed: EmbeddingFn, batchEmbed?: EmbeddingBatchFn): void {
    this.embed = embed
    this.batchEmbed = batchEmbed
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

  /** 收集指定知识点（省略则全部）的分块列表。 */
  private collectChunks(ids?: string[]): Array<{ kid: string; text: string }> {
    const flat: Array<{ kid: string; text: string }> = []
    const list = ids
      ? ids
          .map((id) => this.knowledge.findById(id))
          .filter((k): k is NonNullable<typeof k> => !!k)
      : this.knowledge.findAll()
    for (const k of list) {
      const text = [k.title, k.content].filter(Boolean).join('\n\n')
      for (const c of chunkContent(text)) flat.push({ kid: k.knowledge_id, text: c })
    }
    return flat
  }

  /** 分批 embed 分块列表；有 batchEmbed 时一次请求多块，否则逐条兜底。 */
  private async embedChunks(
    flat: Array<{ kid: string; text: string }>,
  ): Promise<Array<{ kid: string; vec: number[] }>> {
    const vectors: Array<{ kid: string; vec: number[] }> = []
    if (this.batchEmbed) {
      const bs = SearchService.EMBED_BATCH
      for (let i = 0; i < flat.length; i += bs) {
        const slice = flat.slice(i, i + bs)
        const vecs = await this.batchEmbed(
          slice.map((s) => s.text),
          'passage',
        )
        slice.forEach((s, j) => {
          const v = vecs[j]
          if (v && v.length > 0) vectors.push({ kid: s.kid, vec: v })
        })
      }
    } else {
      for (const f of flat) {
        const vec = await this.embed(f.text, 'passage')
        if (vec.length > 0) vectors.push({ kid: f.kid, vec })
      }
    }
    return vectors
  }

  /** 把向量写入索引表（从 startRow 起分配 rowid，事务保证一致性）。 */
  private writeVectors(vectors: Array<{ kid: string; vec: number[] }>, startRow: number): number {
    const insVec = this.db.prepare(
      `INSERT INTO ${VEC_TABLE}(rowid, embedding) VALUES(cast(? as integer), ?)`,
    )
    const insMap = this.db.prepare(`INSERT INTO ${MAP_TABLE}(row_id, knowledge_id) VALUES(?, ?)`)
    const run = this.db.transaction(() => {
      let row = startRow
      for (const v of vectors) {
        insVec.run(row, JSON.stringify(v.vec))
        insMap.run(row, v.kid)
        row++
      }
    })
    run()
    return vectors.length
  }

  /** 为单个知识点建/更新向量索引（分块 → 多向量）。 */
  async indexKnowledge(knowledgeId: string): Promise<number> {
    return this.indexMany([knowledgeId])
  }

  /**
   * 增量更新指定知识点的向量索引（写入后自动调用）。
   * 只重建这些点的行，不影响其余索引；embed 成功后才清旧行，避免 API 失败时丢索引。
   */
  async indexMany(ids: string[]): Promise<number> {
    if (!vecAvailable || ids.length === 0) return 0
    const flat = this.collectChunks(ids)
    if (flat.length === 0) {
      // 知识点不存在或内容为空：清掉旧索引即可
      for (const id of ids) this.clearKnowledge(id)
      return 0
    }
    const vectors = await this.embedChunks(flat)
    if (vectors.length === 0) return 0
    const dim = vectors[0]!.vec.length
    if (!this.ensureTable(dim)) return 0
    for (const id of ids) this.clearKnowledge(id)
    return this.writeVectors(vectors, this.nextRowId())
  }

  /** 删除某知识点的向量索引（删除知识点后调用）。 */
  removeKnowledge(id: string): void {
    if (!vecAvailable) return
    this.clearKnowledge(id)
  }

  /** 每批提交给 embedding API 的块数。过大会超单请求 token 上限，过小则请求数多。 */
  private static readonly EMBED_BATCH = 16

  /**
   * 批量重建全部知识点的向量索引，返回总块数。
   * 与 indexKnowledge 逐点调用不同，此方法把所有知识点的分块汇总后按批 embed，
   * 再一次性写库——把 O(知识点数) 次请求压缩为 O(总块数 / 批大小) 次，
   * 避免全量重建在同步 HTTP 请求中超时。
   */
  async reindexAll(): Promise<number> {
    if (!vecAvailable) return 0
    const flat = this.collectChunks()
    if (flat.length === 0) return 0
    const vectors = await this.embedChunks(flat)
    if (vectors.length === 0) return 0
    const dim = vectors[0]!.vec.length
    if (!this.ensureTable(dim)) return 0
    // 全量重建：清空旧索引后一次性写入（事务保证一致性）
    this.db.exec(`DELETE FROM ${VEC_TABLE}`)
    this.db.exec(`DELETE FROM ${MAP_TABLE}`)
    return this.writeVectors(vectors, 1)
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
