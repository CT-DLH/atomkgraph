// 向量语义检索服务（计划书模块6：本地向量检索）
// sqlite-vec + 在线 embedding API。embedding 通过依赖注入，便于 mock 测试。
// 定位：向量索引是「可随时重建的纯缓存」，非事实源——删掉重建即可。

import type { DB } from '../db/connection.js'
import { vecAvailable } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'

/** embedding 函数：文本 → 向量。生产用在线 API，测试可传 mock。 */
export type EmbeddingFn = (text: string) => Promise<number[]>

export interface SearchHit {
  knowledge_id: string
  title: string
  distance: number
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
    // 映射表：knowledge_id <-> vec0 的整数 rowid
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${MAP_TABLE} (knowledge_id TEXT PRIMARY KEY, row_id INTEGER UNIQUE NOT NULL)`,
    )
  }

  /** sqlite-vec 是否可用。 */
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

  /** 确保向量表存在且维度匹配；维度变化则重建（缓存可重建）。 */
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

  /** 分配/获取某知识点的整数 rowid。 */
  private rowIdFor(knowledgeId: string): number {
    const existing = this.db
      .prepare(`SELECT row_id FROM ${MAP_TABLE} WHERE knowledge_id = ?`)
      .get(knowledgeId) as { row_id: number } | undefined
    if (existing) return existing.row_id
    const next = this.db
      .prepare(`SELECT COALESCE(MAX(row_id), 0) + 1 AS n FROM ${MAP_TABLE}`)
      .get() as { n: number }
    const id = next.n
    this.db
      .prepare(`INSERT INTO ${MAP_TABLE}(knowledge_id, row_id) VALUES(?, ?)`)
      .run(knowledgeId, id)
    return id
  }

  /** 为单个知识点建/更新向量索引。 */
  async indexKnowledge(knowledgeId: string): Promise<boolean> {
    if (!vecAvailable) return false
    const k = this.knowledge.findById(knowledgeId)
    if (!k) return false
    const vec = await this.embed(`${k.title}\n${k.content}`)
    if (!this.ensureTable(vec.length)) return false
    const rid = this.rowIdFor(knowledgeId)
    this.db.prepare(`DELETE FROM ${VEC_TABLE} WHERE rowid = ?`).run(rid)
    this.db
      .prepare(`INSERT INTO ${VEC_TABLE}(rowid, embedding) VALUES(cast(? as integer), ?)`)
      .run(rid, JSON.stringify(vec))
    return true
  }

  /** 批量重建全部知识点的向量索引（缓存重建）。 */
  async reindexAll(): Promise<number> {
    let n = 0
    for (const k of this.knowledge.findAll()) {
      if (await this.indexKnowledge(k.knowledge_id)) n++
    }
    return n
  }

  /** 语义检索：返回最相近的知识点。 */
  async search(query: string, limit = 10): Promise<SearchHit[]> {
    if (!vecAvailable) return []
    const dim = this.getDim()
    if (dim === null) return []
    const qv = await this.embed(query)
    if (qv.length !== dim) return []
    const rows = this.db
      .prepare(
        `SELECT rowid, distance FROM ${VEC_TABLE} WHERE embedding MATCH ? ORDER BY distance LIMIT ?`,
      )
      .all(JSON.stringify(qv), limit) as Array<{ rowid: number; distance: number }>
    const hits: SearchHit[] = []
    for (const r of rows) {
      const m = this.db
        .prepare(`SELECT knowledge_id FROM ${MAP_TABLE} WHERE row_id = ?`)
        .get(r.rowid) as { knowledge_id: string } | undefined
      if (!m) continue
      const k = this.knowledge.findById(m.knowledge_id)
      if (k) hits.push({ knowledge_id: k.knowledge_id, title: k.title, distance: r.distance })
    }
    return hits
  }
}
