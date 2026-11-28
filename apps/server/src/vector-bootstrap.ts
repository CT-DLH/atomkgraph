// 启动后的后台向量索引自愈。
//
// 解决的痛点：换了 embedding 模型（尤其**维度不变**的换代，如 nemotron-3-embed-1b →
// 3.5-embed-1b 都是 2048）之后，旧向量会静默留在库里，和新模型不在同一向量空间。
// 检索结果于是全是噪声，而且两处检查都发现不了：
//   · `ensureTable` 只在维度变化时清表；
//   · `staleReport` 只看 content_hash，正文没改就认为「新鲜」。
// 以前只能靠人记得「换模型后手动跑 rebuild」——忘记就是长期静默失准。
//
// 现在：服务启动后抬头看一眼指纹，不一致就在后台自动全量重建，不阻塞启动、不阻塞请求。
// 重建期间检索会短暂返回空/噪声结果（索引本来是可重建缓存），完成后自动恢复。

import type { FastifyBaseLogger } from 'fastify'
import type { DB } from '@atomkgraph/core'
import {
  SearchService,
  QuestionSearchService,
  type EmbeddingFn,
  type EmbeddingBatchFn,
} from '@atomkgraph/core'

/** 模型标识：provider + model + 维度。维度也进指纹，避免同名模型换实现后混用。 */
export interface EmbedderIdentity {
  provider: string
  model: string
  dim?: number
}

export function fingerprintOf(id: EmbedderIdentity): string {
  return `${id.provider}/${id.model}${id.dim ? `@${id.dim}` : ''}`
}

export interface AutoReindexOptions {
  db: DB
  search: SearchService
  qsearch: QuestionSearchService
  embed: EmbeddingFn
  batchEmbed: EmbeddingBatchFn
  identity: EmbedderIdentity
  log: FastifyBaseLogger
  /** 关掉自愈（测试 / 只读场景）。 */
  disabled?: boolean
}

/**
 * 检查并（必要时）在后台重建向量索引。**不 await**：调用方 fire-and-forget。
 *
 * 只有「确有旧索引 + 指纹对不上」才全量重建；空库或首次索引交给增量流程，
 * 免得每次冷启动都白烧一遍 embedding 配额。
 */
export function scheduleAutoReindex(opts: AutoReindexOptions): void {
  const { db, search, qsearch, embed, batchEmbed, identity, log } = opts
  if (opts.disabled) return
  if (!search.available) {
    log.info('[vec] sqlite-vec 不可用，跳过自动重建')
    return
  }

  const fp = fingerprintOf(identity)
  let need = false
  try {
    need = search.needsFullRebuild(fp)
  } catch (e) {
    log.warn(`[vec] 指纹检查失败，跳过自动重建: ${(e as Error).message}`)
    return
  }

  if (!need) {
    // 指纹一致：仍可能有「新增/改过正文」的节点没索引，走增量补，代价很小。
    void reindexStaleInBackground({ search, log })
    return
  }

  log.info(`[vec] 检测到 embedding 模型变化（当前 ${fp}），后台开始全量重建向量索引…`)
  void (async () => {
    const t0 = Date.now()
    try {
      const kChunks = await search.reindexAll()
      search.setFingerprint(fp)
      const qRows = await qsearch.reindexAll()
      // 题目索引是独立的表，指纹写在一起：题目检索没有 needsFullRebuild 的入口，
      // 全量重建时一并刷新，保证两边同源。
      db.prepare(
        `INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run('question_embedding_fingerprint', fp)
      const sec = ((Date.now() - t0) / 1000).toFixed(1)
      log.info(`[vec] 全量重建完成：知识点 ${kChunks} 块 / 题目 ${qRows} 条，耗时 ${sec}s`)
    } catch (e) {
      // 重建失败不让服务挂掉：索引是缓存，旧数据仍可读，只是检索质量差。
      // 下次启动会再次尝试——指纹没写成，所以「需要重建」的判断依然成立。
      log.error(`[vec] 全量重建失败（下次启动会重试）: ${(e as Error).message}`)
    }
  })()
}

/** 增量补齐：只处理「新增」和「正文改过」的节点，不烧全量配额。 */
async function reindexStaleInBackground(args: {
  search: SearchService
  log: FastifyBaseLogger
}): Promise<void> {
  const { search, log } = args
  try {
    const rep = search.staleReport()
    if (rep.total === 0) return
    log.info(`[vec] 增量补索引：未建 ${rep.unindexed.length} / 改过 ${rep.outdated.length}`)
    // 分批推进，每批 40 个节点，避免一次占满 embedding 配额拖慢正常请求。
    for (;;) {
      const r = await search.reindexStale({ limit: 40 })
      if (r.nodes === 0 || r.remaining === 0) {
        log.info(`[vec] 增量补索引完成`)
        break
      }
    }
  } catch (e) {
    log.warn(`[vec] 增量补索引失败: ${(e as Error).message}`)
  }
}
