// 题目重新挂载服务（R61）。
//
// 目标：把**没有活关联**的题重新挂到知识点上。
//
// 为什么需要它：实测 291 道活题里有 **18 道**没有任何活关联——
//   12 道完全零关联（历史手工题/早期测试数据）
//    6 道只有失效关联（曾挂过，但目标知识点被软删了）
// 这 18 道题在「按知识点」视图里永远看不到，也没法按知识点训练。
//
// 与 `linkQuestions` 的分工：那个是**导入时**的挂载（对一批新题），
// 本模块是**存量维护**（对已有的孤儿题）。共用同一套模型调用与写边逻辑，
// 但多了三件导入时不需要的事：
//
// ① **目标选取口径必须与视图一致**。视图的「未关联」判据是
//    「`liveKnowledgeIds().length === 0`」，这里必须用**同一个查询**——
//    两处口径不一致的症状是「视图里看到 18 道，重挂只处理 12 道」。
//
// ② **失败要留痕**。导入时失败的题下次重导还能再试；存量维护跑一次就完了，
//    所以要把「模型说没有合适节点」「模型调用失败」分别记下来，供人工接手。
//
// ③ **绝不硬凑**。为了让 18 道都有归属而下调 `minConfidence`，会把挂错的边
//    写进库、污染按知识点分组的统计。`link.ts` 开宗明义：「挂载宁可少挂」。
//    仍挂不上的题进 `unresolved`，由 UI 提供「手工挂知识点」入口。

import type { DB } from '../db/connection.js'
import type { LLMConfig } from '../llm/client.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import {
  applyLinks,
  linkQuestions,
  type LinkDecision,
} from '../ingest/link.js'
import type { ChatFn } from '../ingest/extract.js'
import { QUESTION_LIVE_CTE_SQL } from '@atomkgraph/shared'

/** 一道待重挂的题。 */
export interface RelinkTarget {
  question_id: string
  content: string
  options?: string[]
  answer?: string
  type?: string
  /** 失效关联数（>0 = 曾经挂过但目标被删；=0 = 从未挂过）。用于区分处理策略 */
  stale_links: number
}

export interface RelinkOptions {
  db: DB
  cfg?: LLMConfig
  chat?: ChatFn
  /** 只处理这些题（省略 = 全库所有无活关联的题） */
  questionIds?: string[]
  /**
   * 把挂载范围收敛到某棵子树（节点 id）。
   * 树太大时 `linkQuestions` 会抛「超出预算」，此时必须给 scope——
   * 不静默降级成「只喂半棵树」（那会让有些题永远挂不上，比如今报错难查得多）。
   */
  scopeId?: string
  /** 把握下限。默认 0.4（与 link.ts 一致）——刻意不在这里放宽。 */
  minConfidence?: number
  /** 单题最多挂几个知识点。默认 3 */
  maxPicks?: number
  /** true = 真写库；false（默认）= 只算不写 */
  apply?: boolean
  /** 进度回调（CLI / 长任务用） */
  onProgress?: (msg: string) => void
}

/** 单题的重挂结果。 */
export interface RelinkItemResult {
  question_id: string
  status: 'linked' | 'no_candidate' | 'failed' | 'skipped'
  /** 写入的边数（status=linked 时 >0） */
  links: number
  /** 挂到了哪些节点（给人核对） */
  picks: Array<{ knowledge_id: string; title: string; path: string; confidence: number }>
  /** 为什么没挂上（status != linked） */
  reason: string
  /** 该题原有的失效关联数 */
  stale_links: number
}

export interface RelinkResult {
  /** 参与本次重挂的题数 */
  targets: number
  linked: number
  /** 模型明确说「没有合适的知识点节点」 */
  no_candidate: number
  /** 模型调用失败（超时/坏 JSON/网络）——**不算成功，也不算没有候选** */
  failed: number
  /** 写进库的边数（apply=false 时为预估） */
  links: number
  items: RelinkItemResult[]
  stats: {
    llm_calls: number
    nodes: number
    /** 模型给了树里不存在的编号 */
    invalid: number
    /** 把握不足被丢弃 */
    low_confidence: number
  }
}

/**
 * 找出所有「没有活关联」的题。
 *
 * ⚠️ 判据必须与 `QuestionQueryService` 的 `scope=unassigned` **逐字一致**：
 * 用同一个 `QUESTION_LIVE_CTE_SQL` + 同一个 `NOT EXISTS` 语义。
 * 两处各写一份，症状是「视图里 18 道、重挂只处理 12 道」。
 */
export function findRelinkTargets(
  db: DB,
  opts: { questionIds?: string[]; limit?: number } = {},
): RelinkTarget[] {
  const where: string[] = ['q.deleted_at IS NULL', 'live.question_id IS NULL']
  const params: unknown[] = []
  if (opts.questionIds?.length) {
    where.push(`q.question_id IN (${opts.questionIds.map(() => '?').join(',')})`)
    params.push(...opts.questionIds)
  }
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.floor(opts.limit)
      : null
  const rows = db
    .prepare(
      `WITH ${QUESTION_LIVE_CTE_SQL}
       SELECT q.question_id, q.content, q.options, q.answer, q.type, q.paper_id,
              (SELECT COUNT(*) FROM question_knowledge qk_s
                 LEFT JOIN knowledge k_s ON k_s.knowledge_id = qk_s.knowledge_id
                WHERE qk_s.question_id = q.question_id
                  AND (k_s.knowledge_id IS NULL OR k_s.deleted_at IS NOT NULL)) AS stale_links
         FROM question q
         LEFT JOIN live ON live.question_id = q.question_id
        WHERE ${where.join(' AND ')}
        ORDER BY q.create_time
        ${limit !== null ? 'LIMIT ?' : ''}`,
    )
    .all(...params, ...(limit !== null ? [limit] : [])) as Array<{
    question_id: string
    content: string
    options: string
    answer: string
    type: string
    stale_links: number
  }>
  return rows.map((r) => {
    let options: string[] = []
    try {
      const p = JSON.parse(r.options ?? '[]')
      if (Array.isArray(p)) options = p.filter((x): x is string => typeof x === 'string')
    } catch {
      options = []
    }
    return {
      question_id: r.question_id,
      content: r.content,
      ...(options.length ? { options } : {}),
      ...(r.answer ? { answer: r.answer } : {}),
      type: r.type,
      stale_links: r.stale_links ?? 0,
    }
  })
}

/**
 * 重挂一批题。
 *
 * 写边时 `overwrite: false`：这些题本来就没有活关联，不需要覆盖，
 * 而 `true` 会删掉它们的**失效边**——那条边在知识点恢复时能自动复活，
 * 删了就真没了。
 */
export async function relinkQuestions(opts: RelinkOptions): Promise<RelinkResult> {
  const { db } = opts
  const repo = new QuestionRepository(db)
  const targets = findRelinkTargets(db, {
    ...(opts.questionIds ? { questionIds: opts.questionIds } : {}),
  })

  if (targets.length === 0) {
    return {
      targets: 0,
      linked: 0,
      no_candidate: 0,
      failed: 0,
      links: 0,
      items: [],
      stats: { llm_calls: 0, nodes: 0, invalid: 0, low_confidence: 0 },
    }
  }

  opts.onProgress?.(`待重挂 ${targets.length} 道题`)

  // 复用 link.ts 的全部逻辑（模型调用、编号校验、祖先去重、把握阈值）。
  // 不自己再写一份：那份实现里有三处实测踩出来的细节（短编号、祖先去重、
  // 整批失败不拖垮其它批），重写必然漏掉。
  const res = await linkQuestions(db, targets, {
    ...(opts.cfg ? { cfg: opts.cfg } : {}),
    ...(opts.chat ? { chat: opts.chat } : {}),
    ...(opts.scopeId ? { scopeId: opts.scopeId } : {}),
    ...(opts.minConfidence !== undefined ? { minConfidence: opts.minConfidence } : {}),
    ...(opts.maxPicks !== undefined ? { maxPicks: opts.maxPicks } : {}),
    // 不覆盖：见上面 doc
    overwrite: false,
  })

  // 先落边（apply 时才真写）
  let writeBack = { questions: 0, links: 0, missing: 0 }
  if (opts.apply === true) {
    writeBack = applyLinks(db, res.decisions, (i) => targets[i]?.question_id, { source: 'ai' })
  } else {
    // dry-run 也要给出「会写几条」的准确预估，不能让调用方以为 0
    writeBack.links = res.decisions.reduce((n, d) => n + d.picks.length, 0)
    writeBack.questions = res.decisions.filter((d) => d.picks.length > 0).length
  }

  const items: RelinkItemResult[] = res.decisions.map((d: LinkDecision, i: number) => {
    const t = targets[i]!
    const stale = t.stale_links
    if (d.picks.length > 0) {
      return {
        question_id: t.question_id,
        status: 'linked' as const,
        links: d.picks.length,
        picks: d.picks.map((p) => ({
          knowledge_id: p.knowledge_id,
          title: p.title,
          path: p.path,
          confidence: p.confidence,
        })),
        reason: '',
        stale_links: stale,
      }
    }
    // 区分「模型说没合适的」与「模型调用失败」——这两者后续处置完全不同：
    // 前者要人工挂，后者重跑一次可能就成了。合并成一个计数就分不清了。
    const failed = /调用失败|无法解析|超时|timeout/i.test(d.note)
    return {
      question_id: t.question_id,
      status: failed ? ('failed' as const) : ('no_candidate' as const),
      links: 0,
      picks: [],
      reason: d.note || '没有合适的知识点节点',
      stale_links: stale,
    }
  })

  // 一致性校验：每条 decision 都必须有归宿。
  // 少一条 = 有题被静默丢掉（既不挂上也不报错），是最难查的一类失败。
  if (items.length !== targets.length) {
    opts.onProgress?.(
      `⚠ 内部不一致：目标 ${targets.length} 道，结果 ${items.length} 条——有题没被处理`,
    )
  }

  return {
    targets: targets.length,
    linked: items.filter((i) => i.status === 'linked').length,
    no_candidate: items.filter((i) => i.status === 'no_candidate').length,
    failed: items.filter((i) => i.status === 'failed').length,
    links: writeBack.links,
    items,
    stats: {
      llm_calls: res.stats.llm_calls,
      nodes: res.stats.nodes,
      invalid: res.stats.invalid,
      low_confidence: res.stats.low_confidence,
    },
  }
}

/**
 * 清理失效关联（维护命令，**默认干跑**）。
 *
 * ⚠️ 这是**不可逆**操作：删掉边之后，即使知识点被恢复，那道题也不会再自动挂回去。
 * 所以：
 *   · 默认 `dryRun: true`，只报告会删多少条；
 *   · 真删必须显式传 `dryRun: false`；
 *   · 建议顺序：先跑 `relinkQuestions` 把能挂的挂上，再考虑清理剩下的死边。
 *
 * 返回受影响的题数与边数，以及**只关联到死边**的题 id（清完它们就真的没有归属了）。
 */
export function pruneStaleLinks(
  db: DB,
  opts: { dryRun?: boolean; questionIds?: string[] } = {},
): {
  dry_run: boolean
  edges: number
  questions: number
  orphaned: string[]
} {
  const where: string[] = ['q.deleted_at IS NULL']
  const params: unknown[] = []
  if (opts.questionIds?.length) {
    where.push(`qk.question_id IN (${opts.questionIds.map(() => '?').join(',')})`)
    params.push(...opts.questionIds)
  }
  const cond = ` AND ${where.join(' AND ')}`
  // 只挑「指向已软删 / 已不存在知识点」的边。
  //
  // ⚠️ **必须 JOIN question 过滤 `deleted_at IS NULL`**。漏掉它会把已软删题目的
  // 边也算进来：实测真库 287 条失效边里只有 6 条属于活题，其余 281 条全是
  // 历史测试夹具的残留。报「要删 287 条」会让人以为库坏了。
  // （同一个坑我在统计 SQL 里踩过一次，见 memory.md 的 R61 契约。）
  const staleEdges = db
    .prepare(
      `SELECT qk.question_id, qk.knowledge_id
         FROM question_knowledge qk
         JOIN question q ON q.question_id = qk.question_id AND q.deleted_at IS NULL
         LEFT JOIN knowledge k ON k.knowledge_id = qk.knowledge_id
        WHERE (k.knowledge_id IS NULL OR k.deleted_at IS NOT NULL)${cond}`,
    )
    .all(...params) as Array<{ question_id: string; knowledge_id: string }>

  const qids = [...new Set(staleEdges.map((e) => e.question_id))]
  // 清完会变成「完全无归属」的题：它们当前只有死边
  const orphaned = qids.filter((qid) => {
    const live = db
      .prepare(
        `SELECT COUNT(*) AS n FROM question_knowledge qk
           JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
          WHERE qk.question_id = ?`,
      )
      .get(qid) as { n: number }
    return live.n === 0
  })

  if (opts.dryRun !== false && staleEdges.length > 0) {
    return { dry_run: true, edges: staleEdges.length, questions: qids.length, orphaned }
  }
  if (opts.dryRun !== false) {
    return { dry_run: true, edges: 0, questions: 0, orphaned: [] }
  }

  const del = db.prepare(
    `DELETE FROM question_knowledge
      WHERE question_id = ? AND knowledge_id = ?`,
  )
  let removed = 0
  const run = db.transaction(() => {
    for (const e of staleEdges) removed += del.run(e.question_id, e.knowledge_id).changes
  })
  run()
  return { dry_run: false, edges: removed, questions: qids.length, orphaned }
}
