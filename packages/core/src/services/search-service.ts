// 向量语义检索服务（计划书模块6）：sqlite-vec + 在线 embedding。
// Phase 4 增强：按 Markdown 分块，一个知识点 → 多个向量（chunk 级检索，避免长文语义被平均化）。
// 定位：向量索引是「可随时重建的纯缓存」，非事实源。

import type { DB } from '../db/connection.js'
import { vecAvailable } from '../db/connection.js'
import { nowIso } from '../db/util.js'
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
const STATE_TABLE = 'vec_index_state'
const META_DIM = 'embedding_dim'
/**
 * 索引指纹：记录「当前这批向量是哪个 embedding 模型建的」。
 *
 * 为什么需要一个独立的指纹，而不是靠 `META_DIM`：
 * 换模型**维度不变**是最常见的情形（如 nemotron-3-embed-1b → 3.5-embed-1b 都是 2048）。
 * 此时 `ensureTable` 认为「表没变」而保留旧向量，`staleReport` 也认为 content_hash 没变
 * 而报「全是新鲜的」——两处检查都过，检索却是新旧向量混在一个空间里的纯噪声，且不报错。
 * 只有模型身份能识别这种漂移。
 */
const META_EMBEDDER = 'embedding_fingerprint'

/** 一条「索引过期」的记录：未索引（从没建过）或已过期（建完之后正文改过）。 */
export interface StaleNode {
  knowledge_id: string
  title: string
  reason: 'unindexed' | 'outdated'
}

export interface StaleReport {
  unindexed: StaleNode[]
  outdated: StaleNode[]
  total: number
}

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
    // 索引状态：这个知识点是按**哪一版正文**建的索引。
    //
    // vec_map 只能回答「有没有行」，回答不了「这行是不是按当前正文建的」。
    // 批量脚本走 repo 直接写库（绕过 server 的写后自动索引）时，索引不会报错、
    // 只会静默变旧 —— 表现是 locate 时「明明库里有，模型却判 create」。
    // content_hash 是唯一能认出这种漂移的东西。
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (
         knowledge_id TEXT PRIMARY KEY,
         content_hash TEXT NOT NULL,
         chunk_count INTEGER NOT NULL DEFAULT 0,
         indexed_at TEXT NOT NULL
       )`,
    )
    this.bootstrapState()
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
    this.db.exec(`DROP TABLE IF EXISTS ${STATE_TABLE}`)
    this.db.prepare(`DELETE FROM meta WHERE key = ?`).run(META_DIM)
  }

  /**
   * 一次性把已存在的 vec_map 认领为「新鲜」。
   *
   * 老库升级上来时状态表是空的。若不认领，第一次 staleReport 会把全库都报成过期，
   * 等于白烧一遍 embedding。代价是升级前就已漂移的节点查不出来——
   * 需要严格核对时跑一次 `reindexAll`（换 embedding 模型本来就该全量重建）。
   */
  private bootstrapState(): void {
    if (!this.hasTable(MAP_TABLE)) return
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${STATE_TABLE}`).get() as { n: number }
    if (row.n > 0) return
    this.db
      .prepare(
        `INSERT OR IGNORE INTO ${STATE_TABLE}(knowledge_id, content_hash, chunk_count, indexed_at)
         SELECT m.knowledge_id, COALESCE(k.content_hash, ''), COUNT(*), ?
         FROM ${MAP_TABLE} m
         JOIN knowledge k ON k.knowledge_id = m.knowledge_id
         WHERE k.deleted_at IS NULL
         GROUP BY m.knowledge_id`,
      )
      .run(nowIso())
  }

  /** 记下「这个知识点已按当前正文建好索引」。块数以 vec_map 为准（空正文 → 0）。 */
  private recordState(knowledgeId: string): void {
    const k = this.knowledge.findById(knowledgeId)
    if (!k) return
    const c = this.db
      .prepare(`SELECT COUNT(*) AS n FROM ${MAP_TABLE} WHERE knowledge_id = ?`)
      .get(knowledgeId) as { n: number }
    this.db
      .prepare(
        `INSERT INTO ${STATE_TABLE}(knowledge_id, content_hash, chunk_count, indexed_at)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(knowledge_id) DO UPDATE SET
           content_hash = excluded.content_hash,
           chunk_count  = excluded.chunk_count,
           indexed_at   = excluded.indexed_at`,
      )
      .run(knowledgeId, k.content_hash, c.n, nowIso())
  }

  /** 全量重建后重写状态：所有存活知识点都算「刚索引过」，包括空正文的。 */
  private rebuildState(): void {
    this.db.exec(`DELETE FROM ${STATE_TABLE}`)
    this.db
      .prepare(
        `INSERT OR IGNORE INTO ${STATE_TABLE}(knowledge_id, content_hash, chunk_count, indexed_at)
         SELECT k.knowledge_id, k.content_hash,
                (SELECT COUNT(*) FROM ${MAP_TABLE} m WHERE m.knowledge_id = k.knowledge_id),
                ?
         FROM knowledge k WHERE k.deleted_at IS NULL`,
      )
      .run(nowIso())
  }

  /**
   * 谁需要（重新）建索引。
   *
   * 两类：从没索引过（状态表里没有）和索引之后正文改过（content_hash 对不上）。
   * 后者是最容易被忽略的——批量脚本走 repo 直接写库，绕过了 server 的写后自动索引，
   * 索引不会报错、只会静默变旧，表现为「明明库里有，模型却判 create」。
   */
  staleReport(): StaleReport {
    const rows = this.db
      .prepare(
        `SELECT k.knowledge_id, k.title,
                CASE WHEN s.knowledge_id IS NULL THEN 'unindexed' ELSE 'outdated' END AS reason
         FROM knowledge k
         LEFT JOIN ${STATE_TABLE} s ON s.knowledge_id = k.knowledge_id
         WHERE k.deleted_at IS NULL
           AND (s.knowledge_id IS NULL OR s.content_hash <> k.content_hash)
         ORDER BY k.create_time`,
      )
      .all() as Array<{ knowledge_id: string; title: string; reason: 'unindexed' | 'outdated' }>
    const unindexed: StaleNode[] = []
    const outdated: StaleNode[] = []
    for (const r of rows) {
      const item: StaleNode = { knowledge_id: r.knowledge_id, title: r.title, reason: r.reason }
      if (r.reason === 'unindexed') unindexed.push(item)
      else outdated.push(item)
    }
    return { unindexed, outdated, total: rows.length }
  }

  /**
   * 只补过期的：缺失的 + 正文改过的。不全量重算，所以几百个节点的库也只要几秒。
   * 返回本次处理了多少节点/写了多少块，以及还剩多少没处理（limit 截断时）。
   */
  async reindexStale(opts: { limit?: number } = {}): Promise<{
    nodes: number
    chunks: number
    remaining: number
  }> {
    if (!vecAvailable) return { nodes: 0, chunks: 0, remaining: 0 }
    const rep = this.staleReport()
    const all = [...rep.unindexed, ...rep.outdated]
    if (all.length === 0) return { nodes: 0, chunks: 0, remaining: 0 }
    const picked = opts.limit ? all.slice(0, opts.limit) : all
    const ids = picked.map((s) => s.knowledge_id)

    const flat = this.collectChunks(ids)
    let chunks = 0
    if (flat.length > 0) {
      const vectors = await this.embedChunks(flat)
      if (vectors.length === 0) {
        throw new Error('embedding 没有返回任何向量（检查 key / 网络），索引未更新')
      }
      if (!this.ensureTable(vectors[0]!.vec.length)) {
        throw new Error('向量表不可用，索引未更新')
      }
      for (const id of ids) this.clearKnowledge(id)
      chunks = this.writeVectors(vectors, this.nextRowId())
    } else {
      for (const id of ids) this.clearKnowledge(id)
    }
    // 状态必须在向量写成功之后记：先记再写，embed 失败就会留下「看着新鲜、其实没索引」
    for (const id of ids) this.recordState(id)
    return { nodes: ids.length, chunks, remaining: all.length - ids.length }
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

  /** 读索引指纹（建这批向量用的模型标识）；从未记录过返回 null。 */
  getFingerprint(): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(META_EMBEDDER) as
      | { value: string }
      | undefined
    return row ? row.value : null
  }

  /**
   * 当前 embedding 后端是否需要全量重建：指纹不一致就说明向量来自别的模型。
   *
   * 索引还没建过（vec_map 为空）时返回 false —— 那是「没索引」而不是「索引过期」，
   * 交给 `staleReport` / `reindexStale` 增量补，不必全量重算。
   */
  needsFullRebuild(current: string): boolean {
    if (!this.hasTable(MAP_TABLE)) return false
    const n = this.db.prepare(`SELECT COUNT(*) AS n FROM ${MAP_TABLE}`).get() as { n: number }
    if (n.n === 0) return false
    const prev = this.getFingerprint()
    // 老库升级上来没有指纹，但确有向量：无从判断，按「需要重建」处理最安全
    if (prev === null) return true
    return prev !== current
  }

  /** 重建成功后写入指纹。 */
  setFingerprint(fp: string): void {
    this.db
      .prepare(
        'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(META_EMBEDDER, fp)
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
      // 维度变了 = 换了 embedding 模型，旧状态全部作废，否则会「看着新鲜实际没索引」
      this.db.prepare(`DELETE FROM ${STATE_TABLE}`).run()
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
    // 向量表是**首次建索引时才创建**的（`ensureTable`），从未索引过的库里它不存在。
    // 此时「清理缓存」无事可做——直接查会抛 SQLITE_ERROR，把整个删除请求打成 500。
    if (!this.hasTable(VEC_TABLE)) return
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
      // 知识点不存在或内容为空：清掉旧索引即可。空正文也要记状态，
      // 否则它会被永久算作「未索引」，每次检查都报过期。
      for (const id of ids) {
        this.clearKnowledge(id)
        this.recordState(id)
      }
      return 0
    }
    const vectors = await this.embedChunks(flat)
    if (vectors.length === 0) return 0
    const dim = vectors[0]!.vec.length
    if (!this.ensureTable(dim)) return 0
    for (const id of ids) this.clearKnowledge(id)
    const n = this.writeVectors(vectors, this.nextRowId())
    for (const id of ids) this.recordState(id)
    return n
  }

  /** 删除某知识点的向量索引（删除知识点后调用）。 */
  removeKnowledge(id: string): void {
    if (!vecAvailable) return
    this.clearKnowledge(id)
    this.db.prepare(`DELETE FROM ${STATE_TABLE} WHERE knowledge_id = ?`).run(id)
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
    const n = this.writeVectors(vectors, 1)
    this.rebuildState()
    // 记下「这批向量是哪个模型建的」：下次启动若模型变了，靠它触发自动重建。
    // 调用方（routes / 启动重建）随后调 setFingerprint 补上模型名；
    // 这里只保证「重建过 = 指纹不再是旧的」，避免继续被误判为过期。
    return n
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
