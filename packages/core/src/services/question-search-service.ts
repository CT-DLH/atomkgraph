// 题库向量检索服务（R6）：整题 embed + 语义搜题 + 自动关联。
// 与 knowledge 的 SearchService 平行：独立 question_vec 表（不共用 vec_map）。
// 索引是「可重建的纯缓存」，非事实源；关联结果写 question_knowledge（source='vector'）。

import type { DB } from '../db/connection.js'
import { vecAvailable } from '../db/connection.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import type { EmbeddingFn, EmbeddingBatchFn } from './search-service.js'

/** 语义搜题命中。 */
export interface QuestionHit {
  question_id: string
  content: string
  difficulty: number
  distance: number
}

const VEC_TABLE = 'question_vec'
const MAP_TABLE = 'question_vec_map'
const META_DIM = 'question_embedding_dim'

/** 自动关联的默认相似度阈值（distance 越小越相似；低于此才建立关联）。 */
export const DEFAULT_LINK_THRESHOLD = 0.6

/** 构造用于检索的题目文本：题干 + 选项（题目短，整题 embed）。 */
function questionText(q: { content: string; options: string[] }): string {
  const opts = q.options.length > 0 ? '\n' + q.options.join('\n') : ''
  return q.content + opts
}

export class QuestionSearchService {
  private questions: QuestionRepository

  constructor(
    private db: DB,
    private embed: EmbeddingFn,
    private batchEmbed?: EmbeddingBatchFn,
  ) {
    this.questions = new QuestionRepository(db)
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${MAP_TABLE} (row_id INTEGER PRIMARY KEY, question_id TEXT NOT NULL)`,
    )
    db.exec(`CREATE INDEX IF NOT EXISTS idx_qvecmap_qid ON ${MAP_TABLE}(question_id)`)
  }

  /** 运行时替换 embedding 后端（设置页切换后调用，与 SearchService 保持一致）。 */
  setEmbedder(embed: EmbeddingFn, batchEmbed?: EmbeddingBatchFn): void {
    this.embed = embed
    this.batchEmbed = batchEmbed
  }

  get available(): boolean {
    return vecAvailable
  }

  /** 表是否存在（向量表是懒创建的，用前必须先问一句）。 */
  private hasTable(name: string): boolean {
    const row = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(name) as { name: string } | undefined
    return row !== undefined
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
    const r = this.db.prepare(`SELECT COALESCE(MAX(row_id), 0) + 1 AS n FROM ${MAP_TABLE}`).get() as { n: number }
    return r.n
  }

  private clearQuestion(questionId: string): void {
    // 同 knowledge 侧：向量表是首次建索引时才创建的，从未索引过的库里它不存在，
    // 直接查会把「删题目」打成 500。缓存不存在 = 无需清理。
    if (!this.hasTable(VEC_TABLE)) return
    const rows = this.db
      .prepare(`SELECT row_id FROM ${MAP_TABLE} WHERE question_id = ?`)
      .all(questionId) as Array<{ row_id: number }>
    const delVec = this.db.prepare(`DELETE FROM ${VEC_TABLE} WHERE rowid = ?`)
    const delMap = this.db.prepare(`DELETE FROM ${MAP_TABLE} WHERE row_id = ?`)
    for (const r of rows) {
      delVec.run(r.row_id)
      delMap.run(r.row_id)
    }
  }

  /** 收集指定题目（省略则全部）的文本。 */
  private collect(ids?: string[]): Array<{ qid: string; text: string }> {
    const list = ids
      ? ids.map((id) => this.questions.findById(id)).filter((q): q is NonNullable<typeof q> => !!q)
      : this.questions.findAll()
    return list.map((q) => ({ qid: q.question_id, text: questionText(q) }))
  }

  private async embedItems(items: Array<{ qid: string; text: string }>): Promise<Array<{ qid: string; vec: number[] }>> {
    const out: Array<{ qid: string; vec: number[] }> = []
    if (this.batchEmbed) {
      const bs = 32
      for (let i = 0; i < items.length; i += bs) {
        const slice = items.slice(i, i + bs)
        const vecs = await this.batchEmbed(slice.map((s) => s.text), 'passage')
        slice.forEach((s, j) => {
          const v = vecs[j]
          if (v && v.length > 0) out.push({ qid: s.qid, vec: v })
        })
      }
    } else {
      for (const it of items) {
        const vec = await this.embed(it.text, 'passage')
        if (vec.length > 0) out.push({ qid: it.qid, vec })
      }
    }
    return out
  }

  private writeVectors(vectors: Array<{ qid: string; vec: number[] }>, startRow: number): number {
    const insVec = this.db.prepare(`INSERT INTO ${VEC_TABLE}(rowid, embedding) VALUES(cast(? as integer), ?)`)
    const insMap = this.db.prepare(`INSERT INTO ${MAP_TABLE}(row_id, question_id) VALUES(?, ?)`)
    const run = this.db.transaction(() => {
      let row = startRow
      for (const v of vectors) {
        insVec.run(row, JSON.stringify(v.vec))
        insMap.run(row, v.qid)
        row++
      }
    })
    run()
    return vectors.length
  }

  /** 为单题建/更新向量索引。 */
  async indexQuestion(questionId: string): Promise<number> {
    return this.indexMany([questionId])
  }

  /** 增量更新指定题目的向量索引（写入后自动调用）。 */
  async indexMany(ids: string[]): Promise<number> {
    if (!vecAvailable || ids.length === 0) return 0
    const items = this.collect(ids)
    if (items.length === 0) {
      for (const id of ids) this.clearQuestion(id)
      return 0
    }
    const vectors = await this.embedItems(items)
    if (vectors.length === 0) return 0
    const dim = vectors[0]!.vec.length
    if (!this.ensureTable(dim)) return 0
    for (const id of ids) this.clearQuestion(id)
    return this.writeVectors(vectors, this.nextRowId())
  }

  /** 删除题目向量索引（删除题目后调用）。 */
  removeQuestion(id: string): void {
    if (!vecAvailable) return
    this.clearQuestion(id)
  }

  /** 批量重建全部题目的向量索引。 */
  async reindexAll(): Promise<number> {
    if (!vecAvailable) return 0
    const items = this.collect()
    if (items.length === 0) return 0
    const vectors = await this.embedItems(items)
    if (vectors.length === 0) return 0
    const dim = vectors[0]!.vec.length
    if (!this.ensureTable(dim)) return 0
    this.db.exec(`DELETE FROM ${VEC_TABLE}`)
    this.db.exec(`DELETE FROM ${MAP_TABLE}`)
    return this.writeVectors(vectors, 1)
  }

  /** 语义搜题：返回最相近的题目（按 distance 升序）。 */
  async search(query: string, limit = 10): Promise<QuestionHit[]> {
    if (!vecAvailable) return []
    const dim = this.getDim()
    if (dim === null) return []
    const qv = await this.embed(query, 'query')
    if (qv.length !== dim) return []
    const raw = this.db
      .prepare(`SELECT rowid, distance FROM ${VEC_TABLE} WHERE embedding MATCH ? ORDER BY distance LIMIT ?`)
      .all(JSON.stringify(qv), limit) as Array<{ rowid: number; distance: number }>
    const hits: QuestionHit[] = []
    for (const r of raw) {
      const m = this.db
        .prepare(`SELECT question_id FROM ${MAP_TABLE} WHERE row_id = ?`)
        .get(r.rowid) as { question_id: string } | undefined
      if (!m) continue
      const q = this.questions.findById(m.question_id)
      if (!q) continue
      hits.push({ question_id: q.question_id, content: q.content, difficulty: q.difficulty, distance: r.distance })
    }
    return hits
  }

  /**
   * 自动关联：给定一个新知识点的 title+content，找出语义相近的已有题目，
   * 通过 question_knowledge（source='vector'）建立关联。返回新增关联数。
   * 阈值内已有手动关联的题目会被 INSERT OR IGNORE 跳过（不覆盖 manual）。
   */
  async autoLinkKnowledge(
    knowledgeId: string,
    title: string,
    content: string,
    opts: { threshold?: number; limit?: number } = {},
  ): Promise<number> {
    if (!vecAvailable) return 0
    const dim = this.getDim()
    if (dim === null) return 0
    const threshold = opts.threshold ?? DEFAULT_LINK_THRESHOLD
    const limit = opts.limit ?? 5
    const qv = await this.embed([title, content].filter(Boolean).join('\n\n'), 'query')
    if (qv.length !== dim) return 0
    const raw = this.db
      .prepare(`SELECT rowid, distance FROM ${VEC_TABLE} WHERE embedding MATCH ? ORDER BY distance LIMIT ?`)
      .all(JSON.stringify(qv), limit) as Array<{ rowid: number; distance: number }>
    let linked = 0
    for (const r of raw) {
      if (r.distance > threshold) continue
      const m = this.db
        .prepare(`SELECT question_id FROM ${MAP_TABLE} WHERE row_id = ?`)
        .get(r.rowid) as { question_id: string } | undefined
      if (!m) continue
      // 只对仍存在的题目建立关联
      if (!this.questions.findById(m.question_id)) continue
      if (this.questions.addKnowledgeLink(m.question_id, knowledgeId, 'vector')) linked++
    }
    return linked
  }
}
