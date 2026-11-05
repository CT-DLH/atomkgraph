// 题目视图查询服务（R61）。
//
// 职责：把「按什么范围看题」与「按什么方式切题」变成一次 SQL 查询。
//
// 三条贯穿的设计：
//
// ① **范围 = 知识点子树**，不是学科字段（库里没有学科字段，只有 parent_id 树）。
//    `question ∈ scope ⟺ 该题的任一「活关联知识点」落在 subtree(scope) 里`。
//    实测：数学 68 题 / 计算机 205 题 / 两子树重叠 0 题，但设计**不能假设**永远不重叠——
//    跨域题在两个范围里各出现一次是对的。
//
// ② **一切计数都按「活关联」口径**。`question_knowledge` 的边在知识点软删时
//    **刻意保留**（可恢复即复活），所以读路径必须 JOIN 活知识点。实测 265 道题
//    带失效边，其中 6 道因此「隐形」——旧口径只看得见 12 道零关联题，看不见这 6 道。
//
// ③ **排序与分页共用同一份键定义**（`questionOrderKeys`）。ORDER BY、keyset 游标、
//    前端比较器三者同源，杜绝漂移。
//
// 为什么不做缓存表（如 `question_stat(question_id, live_links, tier)`）：
// 派生表一旦与 `question_knowledge` 漂移，症状是「筛选条数与分页总数对不上」，
// 而这正是 R6 当年把 JSON 列改成关联表要消灭的那类 bug。实测 291 题跑 4 条聚合
// 是毫秒级；十万题量级仍在 10ms 内（索引扫 + 小基数分组）。真慢了先看
// EXPLAIN QUERY PLAN，再决定加缓存 + 一致性校验命令——而不是现在先埋一个漂移源。

import type {
  Question,
  QuestionSort,
  QuestionTier,
  QuestionCursor,
} from '@atomkgraph/shared'
import {
  questionTier,
  questionOrderSql,
  questionOrderKeys,
  questionCursorPredicate,
  cursorFromRow,
  QUESTION_LIVE_CTE_SQL,
  QUESTION_DOMAIN_CTE_SQL,
  KNOWLEDGE_ROOT_CTE_SQL,
  QUESTION_DEPTH_CTE_SQL,
  knowledgeSubtreeCteSql,
} from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { encodeCursor } from '../question-cursor.js'

/** 范围类型。`unassigned` / `orphan` 是**虚拟范围**（不对应任何真实节点）。 */
export type ScopeKind = 'all' | 'knowledge' | 'unassigned' | 'orphan'

export interface QuestionScope {
  kind: ScopeKind
  /** `kind === 'knowledge'` 时的根节点 id */
  id?: string
  /** 标题（回显用，省一次前端查询） */
  title?: string
  /** 从根到该节点的标题路径 */
  path?: string
}

/** 难度分档（`difficulty` 是得分期望比例，**越大越简单**）。 */
export type DifficultyBand = 'hard' | 'tough' | 'medium' | 'easy'

export const BAND_RANGES: Record<DifficultyBand, { min: number; max: number; label: string }> = {
  hard: { min: 0, max: 0.4, label: '难题' },
  tough: { min: 0.4, max: 0.6, label: '偏难' },
  medium: { min: 0.6, max: 0.8, label: '中等' },
  easy: { min: 0.8, max: 1.01, label: '送分' },
}

export interface QuestionQuery {
  scope?: QuestionScope
  /** 含子孙节点（默认 true）。实测微积分**直接挂 0 题**，不含子树就是空白页。 */
  includeSubtree?: boolean
  /** 只看单一领域的题（排除跨学科题）。做训练时混域没意义。 */
  singleDomain?: boolean
  /** 层级过滤（可多选） */
  tiers?: QuestionTier[]
  coverageMin?: number
  coverageMax?: number
  /** 题型过滤（可多选） */
  types?: string[]
  difficultyMin?: number
  difficultyMax?: number
  bands?: DifficultyBand[]
  /** 卷过滤。`''` = 只看散题池；`'all'` = 不限 */
  paperId?: string | null
  paperPartId?: string
  source?: string
  since?: string
  until?: string
  hasAnswer?: boolean
  needsReview?: boolean
  hasSubs?: boolean
  hasSummary?: boolean
  /** 有关联但关联全部失效（需要重新挂载） */
  staleOnly?: boolean
  /** 题干 / 概述关键词（轻量 LIKE，不是语义搜索） */
  q?: string
  sort?: QuestionSort
  limit?: number
  offset?: number
  cursor?: QuestionCursor | null
  mode?: 'full' | 'summary'
}

/** 一行查询结果：题目本体 + 派生字段。 */
export interface QuestionViewRow extends Question {
  /** 活关联知识点数（**派生，非存储**） */
  live_links: number
  /** 失效关联数（指向已软删知识点的边）。>0 时 UI 要提示「可重挂」 */
  stale_links: number
  tier: QuestionTier
  /**
   * **归属知识点**：该题最深的活关联节点。
   *
   * 与答题记掌握度的落点（`QuestionRepository.deepestKnowledgeId`）**同源**。
   * 前端「按知识点」Tab 必须用它分桶，**不能**用 `relate_knowledge_ids[0]`——
   * 那是按插入顺序，与深度序不一致：实测会出现「前端分到 A 组、后端分组里没有 A」
   * 于是分组标题显示 `(加载中…)`（我第一版就是这么错的）。
   */
  owner_knowledge_id: string
  /** 涉及的顶级根（数学 / 计算机…）。跨学科题有多个。 */
  domains: Array<{ id: string; title: string }>
  paper: { paper_id: string; title: string; kind: string; year: number | null } | null
  paper_part: { part_id: string; title: string; sort_order: number } | null
}

/** Facet 计数项。 */
export interface FacetItem {
  key: string
  label: string
  count: number
}

export interface QuestionFacets {
  scopes: FacetItem[]
  tiers: FacetItem[]
  types: FacetItem[]
  bands: FacetItem[]
  papers: FacetItem[]
  completeness: FacetItem[]
}

export interface QuestionQueryResult {
  scope: {
    kind: ScopeKind
    id: string | null
    title: string
    path: string
    include_subtree: boolean
    /** 该范围的总题数（**不受其它 filter 影响**，用于「范围内共 N 题」） */
    total: number
  }
  total: number
  items: QuestionViewRow[]
  next_cursor: string | null
  has_more: boolean
  facets?: QuestionFacets
}

/** 单页上限。防止 `limit=100000` 把服务器内存打满。 */
const MAX_LIMIT = 200
const DEFAULT_LIMIT = 50

/**
 * 拼一段 `WITH` 前缀（没有 CTE 时返回空串）。
 *
 * 为什么需要它：`WITH` 关键字在一条语句里只能出现一次，而一条查询现在可能同时带
 * 「范围子树 CTE（`scopeCondition` 产出）+ live + depth + domains」四段。
 * 各写各的 `WITH` 会直接语法错，所以集中在这里合并成一个列表。
 * `RECURSIVE` 一律带上：递归成员必须靠它，非递归成员带着无害。
 */
function withPrefix(ctes: Array<string | null | undefined>): string {
  const list = ctes.filter((c): c is string => !!c)
  return list.length ? `WITH RECURSIVE ${list.join(', ')}` : ''
}

/** 顶级根视为「领域」。`is_orphan` 的暂存节点不算领域。 */
interface DomainRow {
  id: string
  title: string
  rootId: string
}

export class QuestionQueryService {
  private repo: QuestionRepository

  constructor(private db: DB) {
    this.repo = new QuestionRepository(db)
  }

  /**
   * 知识点 → 顶级根（一次算完，整个查询复用）。
   *
   * 用递归 CTE 而不是 JS 遍历：实测 994 节点时 `descendantIds(id)` 是 N+1 次查询
   * （`knowledge-service.ts` 现在是这么写的，994 节点能忍，再多就不能了）。
   */
  private loadDomains(): { byNode: Map<string, DomainRow>; roots: DomainRow[] } {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE ${KNOWLEDGE_ROOT_CTE_SQL}
         SELECT up.id AS id, up.root AS root_id, r.title AS root_title
           FROM up JOIN knowledge r ON r.knowledge_id = up.root`,
      )
      .all() as Array<{ id: string; root_id: string; root_title: string }>
    const byNode = new Map<string, DomainRow>()
    for (const r of rows) byNode.set(r.id, { id: r.root_id, title: r.root_title, rootId: r.root_id })
    const rootRows = this.db
      .prepare(
        'SELECT knowledge_id AS id, title FROM knowledge WHERE parent_id IS NULL AND deleted_at IS NULL AND is_orphan = 0 ORDER BY sort_order, title',
      )
      .all() as Array<{ id: string; title: string }>
    return { byNode, roots: rootRows.map((r) => ({ id: r.id, title: r.title, rootId: r.id })) }
  }

  /**
   * 「节点 → 其子树内的去重活题数」——一次算完全表。
   *
   * 原先每个分组单独跑一次子树 CTE：真库 328 个分组 = 328 次查询，10× 数据实测 6.9s。
   * 方向反过来就不用在 SQL 里扫全库——每道题从它的关联点**往上**走祖先链，
   * 走到哪一层，那一层的子树里就算有这道题（`COUNT(DISTINCT question_id)` 收口重复关联）。
   * 行数只有「关联数 × 深度」，与节点总数无关。
   *
   * 与旧的「从该节点往下展开子树」逐位等价：旧写法在遇到软删节点时**停止下探**，
   * 这里同理——上溯时要求父节点未软删，于是被删的中间层把上面整段剪掉。
   * 唯一差别是软删节点自己不再作为键出现，而调用方查的键（分组归属节点、范围的根）
   * 本来就都是活节点。
   */
  private subtreeQuestionCounts(): Map<string, number> {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE seed(id, question_id) AS (
           SELECT qk.knowledge_id, qk.question_id
             FROM question_knowledge qk
             JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
             JOIN question q ON q.question_id = qk.question_id AND q.deleted_at IS NULL
         ), walk(anc, question_id) AS (
           SELECT id, question_id FROM seed
           UNION ALL
           SELECT p.knowledge_id, walk.question_id
             FROM walk
             JOIN knowledge self ON self.knowledge_id = walk.anc
             JOIN knowledge p ON p.knowledge_id = self.parent_id
            WHERE +p.deleted_at IS NULL
         )
         SELECT anc AS id, COUNT(DISTINCT question_id) AS n FROM walk GROUP BY anc`,
      )
      .all() as Array<{ id: string; n: number }>
    return new Map(rows.map((r) => [r.id, r.n]))
  }

  /**
   * 把范围编译成「一段顶层 CTE + 一个作用于 `q` 的条件」。
   *
   * 返回 `null` 表示「不限」（`scope.kind === 'all'` 且无其它约束）。
   *
   * ⚠️ 子树条件刻意写成**反向半连接**（`q.question_id IN (子树里的题 id)`），
   * 而不是看起来更自然的正向 `EXISTS(该题的关联 ∈ 子树)`：后者的递归 CTE 落在关联子查询
   * 里面，SQLite 的 `MATERIALIZE sub` 只对**外层每一行**复用一次，于是「每道题 × 整棵子树展开」。
   * 15000 节点实测：正向 1858ms（翻页时点树节点就是这个数），反向 23.7ms，计数逐位相同（1517）。
   * 反向写法把子树展开压成一次物化，外层退化成按主键探测。
   *
   * 参数顺序的前提：范围条件永远是 `params` 里**第一组**占位符（CTE 提到语句最前后，
   * 它的 `?` 也就排在最前），各调用点本来就是先 push 范围参数再 push 过滤参数，所以成立。
   */
  private scopeCondition(
    scope: QuestionScope | undefined,
    includeSubtree: boolean,
  ): { sql: string; params: unknown[]; cte?: string } | null {
    if (!scope || scope.kind === 'all') return null

    /** 子树物化一次后，「题在不在范围内」= 题 id 在不在子树关联出的题集合里。 */
    const inMaterializedSubtree = (cte: string, params: unknown[]) => ({
      cte,
      sql: `q.question_id IN (
              SELECT qk.question_id FROM sub
              JOIN question_knowledge qk ON qk.knowledge_id = sub.id
              JOIN knowledge k ON k.knowledge_id = sub.id AND k.deleted_at IS NULL)`,
      params,
    })

    switch (scope.kind) {
      case 'unassigned':
        // 虚拟范围：**活关联**数为 0。
        // 注意不是「question_knowledge 无行」——那样会漏掉「只有失效关联」的 6 道题。
        return {
          sql: `NOT EXISTS (
                  SELECT 1 FROM question_knowledge qk
                    JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
                   WHERE qk.question_id = q.question_id)`,
          params: [],
        }
      case 'orphan':
        // 暂存区（R10 is_orphan=1）子树下的题。现在为空，但新学科/暂存节点会产出这类节点。
        return inMaterializedSubtree(
          knowledgeSubtreeCteSql(
            `SELECT knowledge_id FROM knowledge
              WHERE is_orphan = 1 AND deleted_at IS NULL`,
          ),
          [],
        )
      case 'knowledge': {
        const id = scope.id
        if (!id) return null
        if (!includeSubtree) {
          // 只看直接挂载：一次关联表探测，不需要物化子树。
          return {
            sql: `EXISTS (
                    SELECT 1 FROM question_knowledge qk
                      JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
                     WHERE qk.question_id = q.question_id AND k.knowledge_id = ?)`,
            params: [id],
          }
        }
        // 子树展开交给 SQL（递归 CTE），不预先查一遍 id 列表——
        // 一个宽子树可能是几千个 id，塞进 `IN (?,?,…)` 会撞 SQLite 的变量上限（999）。
        return inMaterializedSubtree(knowledgeSubtreeCteSql('SELECT ?'), [id])
      }
      default:
        return null
    }
  }

  /** 把普通过滤条件编译成 SQL 片段列表。 */
  private filterConditions(q: QuestionQuery): { sql: string[]; params: unknown[] } {
    const sql: string[] = []
    const params: unknown[] = []
    const n = 'COALESCE(live.n, 0)'

    if (q.tiers?.length) {
      const tierExpr = `CASE WHEN ${n} <= 0 THEN 'unlinked' WHEN ${n} = 1 THEN 'basic' ELSE 'comprehensive' END`
      sql.push(`${tierExpr} IN (${q.tiers.map(() => '?').join(',')})`)
      params.push(...q.tiers)
    }
    if (q.coverageMin !== undefined) {
      sql.push(`${n} >= ?`)
      params.push(q.coverageMin)
    }
    if (q.coverageMax !== undefined) {
      sql.push(`${n} <= ?`)
      params.push(q.coverageMax)
    }
    if (q.types?.length) {
      sql.push(`q.type IN (${q.types.map(() => '?').join(',')})`)
      params.push(...q.types)
    }
    if (q.difficultyMin !== undefined) {
      sql.push('q.difficulty >= ?')
      params.push(q.difficultyMin)
    }
    if (q.difficultyMax !== undefined) {
      sql.push('q.difficulty <= ?')
      params.push(q.difficultyMax)
    }
    if (q.bands?.length) {
      // 多个档位 = 多个区间取并集（`(a and b) or (c and d)`）
      const parts: string[] = []
      for (const b of q.bands) {
        const range = BAND_RANGES[b]
        if (!range) continue
        parts.push('(q.difficulty >= ? AND q.difficulty < ?)')
        params.push(range.min, range.max)
      }
      if (parts.length) sql.push(`(${parts.join(' OR ')})`)
    }
    if (q.paperId !== undefined && q.paperId !== null && q.paperId !== 'all') {
      if (q.paperId === '') {
        sql.push("q.paper_id = ''")
      } else {
        sql.push('q.paper_id = ?')
        params.push(q.paperId)
      }
    }
    if (q.paperPartId) {
      sql.push('q.paper_part_id = ?')
      params.push(q.paperPartId)
    }
    if (q.source) {
      sql.push('q.source = ?')
      params.push(q.source)
    }
    if (q.since) {
      sql.push('q.create_time >= ?')
      params.push(q.since)
    }
    if (q.until) {
      sql.push('q.create_time <= ?')
      params.push(q.until)
    }
    if (q.hasAnswer === true) sql.push("TRIM(q.answer) <> ''")
    if (q.hasAnswer === false) sql.push("TRIM(q.answer) = ''")
    if (q.needsReview === true) sql.push("q.review_status = 'pending'")
    if (q.hasSubs === true) sql.push("q.sub_questions <> '[]'")
    if (q.hasSubs === false) sql.push("q.sub_questions = '[]'")
    if (q.hasSummary === true) sql.push("TRIM(q.summary) <> ''")
    if (q.hasSummary === false) sql.push("TRIM(q.summary) = ''")
    if (q.staleOnly === true) {
      // 「有失效关联」：存在一条指向已删/不存在知识点的边
      sql.push(`EXISTS (
        SELECT 1 FROM question_knowledge qk
          LEFT JOIN knowledge k ON k.knowledge_id = qk.knowledge_id
         WHERE qk.question_id = q.question_id
           AND (k.knowledge_id IS NULL OR k.deleted_at IS NOT NULL))`)
    }
    if (q.q && q.q.trim()) {
      // LIKE 通配符要转义：题干里的 `%` `_`（LaTeX 下标）否则会变成通配符，
      // 让「搜索 a_b」意外命中「axb」。ESCAPE 子句显式指定转义符。
      const kw = `%${q.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      sql.push(`(q.content LIKE ? ESCAPE '\\' OR q.summary LIKE ? ESCAPE '\\')`)
      params.push(kw, kw)
    }
    return { sql, params }
  }

  /**
   * 主查询。
   *
   * 一次 SQL 同时拿到：题目本体 + 活关联数 + 失效关联数 + 领域数 + 卷信息。
   * 派生字段全部在 SQL 里算，不在 JS 里二次遍历（否则分页后统计会与筛选不一致）。
   */
  query(q: QuestionQuery = {}): QuestionQueryResult {
    const includeSubtree = q.includeSubtree !== false
    const sort = q.sort ?? 'priority'
    const limit = Math.min(
      Math.max(1, Math.floor(q.limit ?? DEFAULT_LIMIT)),
      MAX_LIMIT,
    )
    const { byNode, roots } = this.loadDomains()

    // 范围标题/路径（回显用）
    let scopeTitle = '全部'
    let scopePath = ''
    let scopeId: string | null = null
    if (q.scope?.kind === 'knowledge' && q.scope.id) {
      scopeId = q.scope.id
      const chain = this.db
        .prepare(
          `WITH RECURSIVE up(id, title, parent_id, depth) AS (
             SELECT knowledge_id, title, parent_id, 0 FROM knowledge WHERE knowledge_id = ?
             UNION ALL
             SELECT k.knowledge_id, k.title, k.parent_id, up.depth + 1
               FROM knowledge k JOIN up ON k.knowledge_id = up.parent_id
           )
           SELECT title FROM up ORDER BY depth DESC`,
        )
        .all(q.scope.id) as Array<{ title: string }>
      if (chain.length) {
        scopeTitle = chain[chain.length - 1]!.title
        scopePath = chain.map((c) => c.title).join(' / ')
      }
    } else if (q.scope?.kind === 'unassigned') {
      scopeTitle = '未关联'
    } else if (q.scope?.kind === 'orphan') {
      scopeTitle = '暂存区'
    }

    const scopeCond = this.scopeCondition(q.scope, includeSubtree)
    const filters = this.filterConditions(q)

    const where: string[] = ['q.deleted_at IS NULL']
    const params: unknown[] = []
    if (scopeCond) {
      where.push(scopeCond.sql)
      params.push(...scopeCond.params)
    }
    where.push(...filters.sql)
    params.push(...filters.params)

    // singleDomain：排除**跨领域**题（涉及 ≥2 个顶级根的题）。
    // 用 `domains` CTE 真算，不在 JS 里事后过滤——事后过滤会让分页少给几条
    // （`LIMIT 50` 取回 50 条、滤掉 3 条 → 该页只有 47 条，用户以为快到底了）。
    if (q.singleDomain === true) {
      where.push('COALESCE(domains.n, 0) <= 1')
    }

    // ---- 范围总数（不受其它 filter 影响，用于「范围内共 N 题」） ----
    const scopeWhere: string[] = ['q.deleted_at IS NULL']
    const scopeParams: unknown[] = []
    if (scopeCond) {
      scopeWhere.push(scopeCond.sql)
      scopeParams.push(...scopeCond.params)
    }

    // ---- 游标谓词 ----
    const cursorCond = questionCursorPredicate(sort, q.cursor)
    const cursorSql: string[] = []
    const cursorParams: unknown[] = []
    if (cursorCond) {
      cursorSql.push(cursorCond.sql)
      cursorParams.push(...cursorCond.params)
    }

    // 排序键的 SELECT 列表（游标需要从结果行里取出这些值）
    const keySelects = questionOrderKeys(sort)
      .map((k) => `${k.sql} AS k_${k.name}`)
      .join(', ')

    const offset =
      typeof q.offset === 'number' && Number.isFinite(q.offset) && q.offset > 0
        ? Math.floor(q.offset)
        : 0
    // 游标与 offset 互斥：同时给会让「跳过多少」的语义含混（300 行后 + 游标之后）。
    // 显式二选一，游标优先。
    const useOffset = !cursorCond && offset > 0

    const rows = this.db
      .prepare(
        `${withPrefix([scopeCond?.cte, QUESTION_LIVE_CTE_SQL, QUESTION_DOMAIN_CTE_SQL, QUESTION_DEPTH_CTE_SQL])}
         SELECT q.*,
                COALESCE(live.n, 0) AS live_links,
                (SELECT COUNT(*) FROM question_knowledge qk_s
                   LEFT JOIN knowledge k_s ON k_s.knowledge_id = qk_s.knowledge_id
                  WHERE qk_s.question_id = q.question_id
                    AND (k_s.knowledge_id IS NULL OR k_s.deleted_at IS NOT NULL)) AS stale_links,
                (SELECT GROUP_CONCAT(DISTINCT k_d.knowledge_id)
                   FROM question_knowledge qk_d
                   JOIN knowledge k_d ON k_d.knowledge_id = qk_d.knowledge_id AND k_d.deleted_at IS NULL
                  WHERE qk_d.question_id = q.question_id) AS domain_ids,
                -- 归属节点（最深的活关联）——与 groupsByKnowledge 的分桶口径**同一个子查询**。
                -- 两个口径不一致会让前端按 owner 分桶时出现后端分组里没有的 id。
                (SELECT qk_o.knowledge_id FROM question_knowledge qk_o
                   JOIN knowledge k_o ON k_o.knowledge_id = qk_o.knowledge_id AND k_o.deleted_at IS NULL
                   LEFT JOIN depth ON depth.id = qk_o.knowledge_id
                  WHERE qk_o.question_id = q.question_id
                  ORDER BY COALESCE(depth.d, 0) DESC, qk_o.create_time LIMIT 1) AS owner_knowledge_id,
                p.title AS paper_title, p.kind AS paper_kind, p.year AS paper_year,
                pp.title AS part_title, pp.sort_order AS part_sort,
                ${keySelects}
           FROM question q
           LEFT JOIN live ON live.question_id = q.question_id
           LEFT JOIN domains ON domains.question_id = q.question_id
           LEFT JOIN paper p ON p.paper_id = q.paper_id
           LEFT JOIN paper_part pp ON pp.part_id = q.paper_part_id
          WHERE ${[...where, ...cursorSql].join(' AND ')}
          ORDER BY ${questionOrderSql(sort)}
          LIMIT ?${useOffset ? ' OFFSET ?' : ''}`,
      )
      .all(
        ...params,
        ...cursorParams,
        ...(useOffset ? [limit + 1, offset] : [limit + 1]),
      ) as Array<Record<string, unknown>>

    // 范围总数（只受 scope 影响，供「范围内共 N 题」）
    const scopeTotalRow = this.db
      .prepare(
        `${withPrefix([scopeCond?.cte])} SELECT COUNT(*) AS n FROM question q WHERE ${scopeWhere.join(' AND ')}`,
      )
      .get(...scopeParams) as { n: number }

    // **符合 filter 的总数**（分页要它才能显示「共 N 条 / 第几页」）。
    // 与 items 用完全相同的 WHERE（去掉游标——游标是「从哪继续」，不是筛选条件）。
    // 计数与列表同源是硬要求：两处各写一份 WHERE 迟早漂移成
    // 「筛选说 47 条、翻页翻到 60 条」。
    const filterWhere: string[] = ['q.deleted_at IS NULL']
    const filterParams: unknown[] = []
    if (scopeCond) {
      filterWhere.push(scopeCond.sql)
      filterParams.push(...scopeCond.params)
    }
    filterWhere.push(...filters.sql)
    filterParams.push(...filters.params)
    if (q.singleDomain === true) filterWhere.push('COALESCE(domains.n, 0) <= 1')
    const totalRow = this.db
      .prepare(
        `${withPrefix([scopeCond?.cte, QUESTION_LIVE_CTE_SQL, QUESTION_DOMAIN_CTE_SQL])}
         SELECT COUNT(*) AS n FROM question q
           LEFT JOIN live ON live.question_id = q.question_id
           LEFT JOIN domains ON domains.question_id = q.question_id
          WHERE ${filterWhere.join(' AND ')}`,
      )
      .get(...filterParams) as { n: number }

    // 多取一条用于判断 has_more；不返回给调用方
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows

    const items = page.map((r) => this.toViewRow(r, byNode))

    let nextCursor: string | null = null
    if (hasMore && page.length > 0) {
      const last = page[page.length - 1]!
      const keyVals: QuestionCursor = {}
      for (const k of questionOrderKeys(sort)) keyVals[k.name] = (last[`k_${k.name}`] ?? null) as never
      nextCursor = encodeCursor(cursorFromRow(sort, keyVals))
    }

    return {
      scope: {
        kind: q.scope?.kind ?? 'all',
        id: scopeId,
        title: scopeTitle,
        path: scopePath,
        include_subtree: includeSubtree,
        total: scopeTotalRow.n,
      },
      // total = 符合**全部过滤条件**的题数（分页要用它算页数）。
      // 与 `scope.total`（只受范围影响）分开：前者回答「筛出来多少」，
      // 后者回答「这个范围本来有多少」——混成一个数会让「筛选后 0 条」
      // 无法区分「范围是空的」还是「筛得太窄」。
      total: totalRow.n,
      items,
      next_cursor: nextCursor,
      has_more: hasMore,
    }
  }

  /**
   * 按知识点分组（「题库 → 按知识点」Tab 的数据源）。
   *
   * 归属口径：每道题取它**最深**的活关联节点——与答题记掌握度的落点
   * （`QuestionRepository.deepestKnowledgeId`）**同源**。两处口径不一致的症状是
   * 「视图说这题属于『数列极限』、答错却把掌握度记到『微积分』上」。
   *
   * `includeSubtree` 对分组**不生效**（分组按题的归属节点，与范围是两件事）；
   * 范围仍然生效（只统计该范围内的题）。
   *
   * 只返回**有题的**分组（实测 994 个节点里只有 328 个有题，平铺 994 行没人看）。
   */
  groupsByKnowledge(q: QuestionQuery = {}): {
    total: number
    groups: Array<{
      knowledge_id: string
      title: string
      path: string
      /** 直接挂在该节点的题数 */
      direct: number
      /** 含子孙的题数（该节点子树的去重题数） */
      subtree: number
      /** 本组里的层级分布，供 UI 显示「基础 5 · 综合 2」 */
      tiers: Record<QuestionTier, number>
    }>
  } {
    const includeSubtree = q.includeSubtree !== false
    const scopeCond = this.scopeCondition(q.scope, includeSubtree)
    const filters = this.filterConditions(q)
    // 归属节点：该题**深度最大**的活关联。
    // 深度用递归 CTE 算（`QuestionRepository.deepestKnowledgeId` 是逐题查询，
    // 这里要一次算完几百道题，逐题查会变成 N+1）。
    const where: string[] = ['q.deleted_at IS NULL']
    const params: unknown[] = []
    if (scopeCond) {
      where.push(scopeCond.sql)
      params.push(...scopeCond.params)
    }
    where.push(...filters.sql)
    params.push(...filters.params)

    const rows = this.db
      .prepare(
        `${withPrefix([scopeCond?.cte, QUESTION_LIVE_CTE_SQL, QUESTION_DEPTH_CTE_SQL])}
         SELECT (
             -- 必须选 qk.knowledge_id（归属节点），不是 qk.question_id。
             -- 写成后者会让每个分组标题变成一个题目 id（q_00bf…），
             -- 而且所有组的 id 都是 q_ 开头 → infoOf 查不到 → 全部显示 id。
             -- 这个 bug 在隔离测试里没暴露（那里只断言分组数），是靠实机打印分组标题才发现的。
             SELECT qk.knowledge_id FROM question_knowledge qk
               JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
               LEFT JOIN depth ON depth.id = qk.knowledge_id
              WHERE qk.question_id = q.question_id
              ORDER BY COALESCE(depth.d, 0) DESC, qk.create_time LIMIT 1
           ) AS owner_id,
           CASE WHEN COALESCE(live.n,0) <= 0 THEN 'unlinked'
                WHEN COALESCE(live.n,0) = 1 THEN 'basic' ELSE 'comprehensive' END AS tier,
           q.question_id
           FROM question q
           LEFT JOIN live ON live.question_id = q.question_id
          WHERE ${where.join(' AND ')}`,
      )
      .all(...params) as Array<{ owner_id: string | null; tier: string; question_id: string }>

    // 节点标题与路径（缓存，避免逐行查库）。语句只 prepare 一次——
    // 分组数上千时，逐次 prepare 的开销比查询本身还大。
    const titleCache = new Map<string, { title: string; path: string }>()
    const chainStmt = this.db.prepare(
      `WITH RECURSIVE up(id, title, parent_id, depth) AS (
         SELECT knowledge_id, title, parent_id, 0 FROM knowledge WHERE knowledge_id = ?
         UNION ALL
         SELECT k.knowledge_id, k.title, k.parent_id, up.depth + 1
           FROM knowledge k JOIN up ON k.knowledge_id = up.parent_id
       ) SELECT title FROM up ORDER BY depth DESC`,
    )
    const infoOf = (id: string): { title: string; path: string } => {
      const hit = titleCache.get(id)
      if (hit) return hit
      const chain = chainStmt.all(id) as Array<{ title: string }>
      const out = {
        title: chain.length ? chain[chain.length - 1]!.title : id,
        path: chain.map((c) => c.title).join(' / '),
      }
      titleCache.set(id, out)
      return out
    }

    const grouped = new Map<
      string,
      { direct: number; tiers: Record<QuestionTier, number>; ids: string[] }
    >()
    for (const r of rows) {
      const key = r.owner_id ?? ''
      const g = grouped.get(key) ?? {
        direct: 0,
        tiers: { basic: 0, comprehensive: 0, unlinked: 0 },
        ids: [],
      }
      g.direct++
      g.tiers[r.tier as QuestionTier] = (g.tiers[r.tier as QuestionTier] ?? 0) + 1
      g.ids.push(r.question_id)
      grouped.set(key, g)
    }

    // subtree 计数：某节点的子树里有多少题（去重）。一次算完全表，不逐分组查——
    // 原先每个分组跑一次子树 CTE（真库 328 组 = 328 次查询；10× 数据实测 6.9s）。
    const subtreeCount = this.subtreeQuestionCounts()

    const groups = [...grouped.entries()]
      .map(([kid, g]) => {
        const info = kid ? infoOf(kid) : { title: '未关联知识点', path: '' }
        return {
          knowledge_id: kid,
          title: info.title,
          path: info.path,
          direct: g.direct,
          subtree: kid ? (subtreeCount.get(kid) ?? g.direct) : g.direct,
          tiers: g.tiers,
        }
      })
      // 有题的在前；同为 0 题的按标题稳定排序（不依赖 Map 的插入顺序）
      .sort((a, b) => b.subtree - a.subtree || a.title.localeCompare(b.title, 'zh'))

    return { total: rows.length, groups }
  }

  /**
   * 按卷分组（「题库 → 按卷」Tab 的数据源）。
   *
   * **不设题数门槛**：1 题也是卷（用户明确要求）。所以这里不合并小卷，
   * 由 UI 决定怎么展示。散题池（`paper_id=''`）永远作为一个分组出现。
   *
   * 返回的 `sheets`（卷内大题）带题数，用于「一、单项选择题 5 题」这种卷面还原。
   */
  groupsByPaper(q: QuestionQuery = {}): {
    total: number
    groups: Array<{
      paper_id: string
      title: string
      kind: string
      year: number | null
      term: string
      subject: string
      total_score: number
      duration_min: number
      question_count: number
      tiers: Record<QuestionTier, number>
      parts: Array<{ part_id: string; title: string; sort_order: number; count: number }>
    }>
  } {
    const includeSubtree = q.includeSubtree !== false
    const scopeCond = this.scopeCondition(q.scope, includeSubtree)
    // 分组时**忽略** paperId 过滤本身（否则「按卷」Tab 永远只显示一个卷）
    const stripped: QuestionQuery = { ...q }
    delete (stripped as Record<string, unknown>).paperId
    const filters = this.filterConditions(stripped)
    const where: string[] = ['q.deleted_at IS NULL']
    const params: unknown[] = []
    if (scopeCond) {
      where.push(scopeCond.sql)
      params.push(...scopeCond.params)
    }
    where.push(...filters.sql)
    params.push(...filters.params)

    const rows = this.db
      .prepare(
        `${withPrefix([scopeCond?.cte, QUESTION_LIVE_CTE_SQL])}
         SELECT q.paper_id, q.paper_part_id,
                CASE WHEN COALESCE(live.n,0) <= 0 THEN 'unlinked'
                     WHEN COALESCE(live.n,0) = 1 THEN 'basic' ELSE 'comprehensive' END AS tier,
                p.title AS paper_title, p.kind AS paper_kind, p.year AS paper_year,
                p.term AS paper_term, p.subject AS paper_subject,
                p.total_score AS paper_score, p.duration_min AS paper_min,
                pp.title AS part_title, pp.sort_order AS part_sort
           FROM question q
           LEFT JOIN live ON live.question_id = q.question_id
           LEFT JOIN paper p ON p.paper_id = q.paper_id
           LEFT JOIN paper_part pp ON pp.part_id = q.paper_part_id
          WHERE ${where.join(' AND ')}`,
      )
      .all(...params) as Array<Record<string, unknown>>

    interface Agg {
      paper_id: string
      title: string
      kind: string
      year: number | null
      term: string
      subject: string
      total_score: number
      duration_min: number
      question_count: number
      tiers: Record<QuestionTier, number>
      parts: Map<string, { part_id: string; title: string; sort_order: number; count: number }>
    }
    const byPaper = new Map<string, Agg>()
    for (const r of rows) {
      const pid = String(r.paper_id ?? '')
      const g =
        byPaper.get(pid) ??
        ({
          paper_id: pid,
          title: pid ? String(r.paper_title ?? '(卷已删除)') : '散题池（未归卷）',
          kind: String(r.paper_kind ?? 'manual'),
          year: r.paper_year === null || r.paper_year === undefined ? null : Number(r.paper_year),
          term: String(r.paper_term ?? ''),
          subject: String(r.paper_subject ?? ''),
          total_score: Number(r.paper_score ?? 0),
          duration_min: Number(r.paper_min ?? 0),
          question_count: 0,
          tiers: { basic: 0, comprehensive: 0, unlinked: 0 },
          parts: new Map(),
        } satisfies Agg)
      g.question_count++
      const tier = String(r.tier) as QuestionTier
      g.tiers[tier] = (g.tiers[tier] ?? 0) + 1
      const partId = String(r.paper_part_id ?? '')
      if (partId) {
        const p = g.parts.get(partId) ?? {
          part_id: partId,
          title: String(r.part_title ?? ''),
          sort_order: Number(r.part_sort ?? 0),
          count: 0,
        }
        p.count++
        g.parts.set(partId, p)
      }
      byPaper.set(pid, g)
    }

    const groups = [...byPaper.values()]
      .map((g) => ({
        paper_id: g.paper_id,
        title: g.title,
        kind: g.kind,
        year: g.year,
        term: g.term,
        subject: g.subject,
        total_score: g.total_score,
        duration_min: g.duration_min,
        question_count: g.question_count,
        tiers: g.tiers,
        parts: [...g.parts.values()].sort((a, b) => a.sort_order - b.sort_order),
      }))
      // 卷在前（有年份的按年份倒序），散题池永远最后
      .sort((a, b) => {
        if (a.paper_id === '' && b.paper_id !== '') return 1
        if (b.paper_id === '' && a.paper_id !== '') return -1
        const ya = a.year ?? -Infinity
        const yb = b.year ?? -Infinity
        if (ya !== yb) return yb - ya
        return b.question_count - a.question_count || a.title.localeCompare(b.title, 'zh')
      })

    return { total: rows.length, groups }
  }

  /** SQL 行 → 视图行（派生字段在此收口）。 */
  private toViewRow(
    r: Record<string, unknown>,
    byNode: Map<string, DomainRow>,
  ): QuestionViewRow {
    const base = this.repoRowToQuestion(r)
    const liveLinks = Number(r.live_links ?? 0)
    const domainIds = String(r.domain_ids ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const seenRoots = new Set<string>()
    const domains: Array<{ id: string; title: string }> = []
    for (const kid of domainIds) {
      const d = byNode.get(kid)
      if (!d || seenRoots.has(d.rootId)) continue
      seenRoots.add(d.rootId)
      domains.push({ id: d.rootId, title: d.title })
    }
    const paperId = String(r.paper_id ?? '')
    return {
      ...base,
      live_links: liveLinks,
      stale_links: Number(r.stale_links ?? 0),
      tier: questionTier(liveLinks),
      owner_knowledge_id: String(r.owner_knowledge_id ?? ''),
      domains,
      paper:
        paperId && r.paper_title
          ? {
              paper_id: paperId,
              title: String(r.paper_title),
              kind: String(r.paper_kind ?? 'manual'),
              year: r.paper_year === null || r.paper_year === undefined ? null : Number(r.paper_year),
            }
          : null,
      paper_part:
        r.paper_part_id && r.part_title
          ? {
              part_id: String(r.paper_part_id),
              title: String(r.part_title),
              sort_order: Number(r.part_sort ?? 0),
            }
          : null,
    }
  }

  /**
   * `SELECT q.*` 的行 → `Question`。
   *
   * 复用 repo 的映射逻辑会需要一次额外查询（`hydrate` 会去查关联表），
   * 而这里关联信息已经在同一行里算好了。为了避免两份映射漂移，
   * 这里只做「JSON 列解析 + 默认值兜底」，字段清单与 `question-repo.rowToQuestion` 对齐。
   */
  private repoRowToQuestion(r: Record<string, unknown>): Question {
    const parseArr = (v: unknown): string[] => {
      try {
        const p = JSON.parse(String(v ?? '[]'))
        return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []
      } catch {
        return []
      }
    }
    const parseJson = <T,>(v: unknown, fallback: T): T => {
      try {
        const p = JSON.parse(String(v ?? 'null'))
        return (p ?? fallback) as T
      } catch {
        return fallback
      }
    }
    const domainIds = String(r.domain_ids ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return {
      question_id: String(r.question_id),
      type: String(r.type) as Question['type'],
      content: String(r.content ?? ''),
      options: parseArr(r.options),
      answer: String(r.answer ?? ''),
      analysis: String(r.analysis ?? ''),
      summary: String(r.summary ?? ''),
      analyses: parseJson<Question['analyses']>(r.analyses, []),
      sub_questions: parseJson<Question['sub_questions']>(r.sub_questions, []),
      full_score: Number(r.full_score ?? 0),
      difficulty: Number(r.difficulty ?? 0.6),
      relate_knowledge_ids: domainIds,
      diagnosis_hint: String(r.diagnosis_hint ?? ''),
      pitfall: String(r.pitfall ?? ''),
      review_status: String(r.review_status ?? 'default') as Question['review_status'],
      content_hash: String(r.content_hash ?? ''),
      deleted_at: r.deleted_at === null || r.deleted_at === undefined ? null : String(r.deleted_at),
      source: String(r.source ?? 'manual'),
      source_detail: String(r.source_detail ?? ''),
      import_batch: String(r.import_batch ?? ''),
      content_skeleton: String(r.content_skeleton ?? ''),
      variant_of: String(r.variant_of ?? ''),
      paper_id: String(r.paper_id ?? ''),
      paper_part_id: String(r.paper_part_id ?? ''),
      paper_no: String(r.paper_no ?? ''),
      paper_order: Number(r.paper_order ?? 0),
    }
  }

  /**
   * Facet 计数。
   *
   * 每个 facet 的计数都在「**除自己之外**的其它过滤条件」上算——这是筛选器的标准语义：
   * 勾了「基础题」之后，「综合题」那一行的计数应当仍显示「如果改勾它会得到多少」，
   * 而不是变成 0（那会让用户以为综合题一道都没有）。
   */
  facets(q: QuestionQuery = {}): QuestionFacets {
    const includeSubtree = q.includeSubtree !== false
    const scopeCond = this.scopeCondition(q.scope, includeSubtree)
    const { byNode, roots } = this.loadDomains()

    /** 用「忽略某个 facet 自身过滤」的条件集跑一条聚合。 */
    const countBy = (
      ignore: keyof QuestionQuery,
      expr: string,
      labelOf?: (k: string) => string,
    ): FacetItem[] => {
      const stripped: QuestionQuery = { ...q }
      delete (stripped as Record<string, unknown>)[ignore as string]
      const filters = this.filterConditions(stripped)
      const where: string[] = ['q.deleted_at IS NULL']
      const params: unknown[] = []
      if (scopeCond) {
        where.push(scopeCond.sql)
        params.push(...scopeCond.params)
      }
      where.push(...filters.sql)
      params.push(...filters.params)
      const rows = this.db
        .prepare(
          `${withPrefix([scopeCond?.cte, QUESTION_LIVE_CTE_SQL])}
           SELECT ${expr} AS k, COUNT(*) AS n
             FROM question q LEFT JOIN live ON live.question_id = q.question_id
            WHERE ${where.join(' AND ')}
            GROUP BY k ORDER BY n DESC`,
        )
        .all(...params) as Array<{ k: unknown; n: number }>
      return rows
        .filter((r) => r.k !== null && r.k !== undefined)
        .map((r) => {
          const key = String(r.k)
          return { key, label: labelOf ? labelOf(key) : key, count: r.n }
        })
    }

    const n = 'COALESCE(live.n, 0)'
    const tierExpr = `CASE WHEN ${n} <= 0 THEN 'unlinked' WHEN ${n} = 1 THEN 'basic' ELSE 'comprehensive' END`
    const bandExpr = `CASE WHEN q.difficulty < 0.4 THEN 'hard' WHEN q.difficulty < 0.6 THEN 'tough' WHEN q.difficulty < 0.8 THEN 'medium' ELSE 'easy' END`

    // 范围 list：顶级根 + 零题开关 + 未关联。
    // 计数在**当前其它过滤条件**下算（不是无条件全量）——否则「选了数学后，
    // 计算机显示 205」会让用户以为切换过去还有 205 道。
    const scopeBase: QuestionQuery = { ...q }
    delete (scopeBase as Record<string, unknown>).scope
    const scopeFilters = this.filterConditions(scopeBase)
    const scopeItems: FacetItem[] = []
    for (const root of roots) {
      const cond = this.scopeCondition({ kind: 'knowledge', id: root.id }, true)!
      const where: string[] = ['q.deleted_at IS NULL', cond.sql, ...scopeFilters.sql]
      const row = this.db
        .prepare(
          `${withPrefix([cond.cte, QUESTION_LIVE_CTE_SQL])}
           SELECT COUNT(*) AS n FROM question q LEFT JOIN live ON live.question_id = q.question_id
            WHERE ${where.join(' AND ')}`,
        )
        .get(...cond.params, ...scopeFilters.params) as { n: number }
      scopeItems.push({ key: root.id, label: root.title, count: row.n })
    }
    scopeItems.sort((a, b) => b.count - a.count)
    // 未关联：虚拟范围，永远显示（哪怕 0 题）——它是「那 18 道题」的唯一入口
    const unCond = this.scopeCondition({ kind: 'unassigned' }, true)!
    const unRow = this.db
      .prepare(
        `${withPrefix([unCond.cte, QUESTION_LIVE_CTE_SQL])}
         SELECT COUNT(*) AS n FROM question q LEFT JOIN live ON live.question_id = q.question_id
          WHERE q.deleted_at IS NULL AND ${unCond.sql} ${scopeFilters.sql.length ? `AND ${scopeFilters.sql.join(' AND ')}` : ''}`,
      )
      .get(...scopeFilters.params) as { n: number }
    scopeItems.push({ key: 'unassigned', label: '未关联', count: unRow.n })

    // 领域内跨学科题数（singleDomain 开关的可见性）
    void byNode

    return {
      scopes: scopeItems,
      tiers: countBy('tiers', tierExpr, (k) =>
        k === 'basic' ? '基础' : k === 'comprehensive' ? '综合' : '未关联',
      ),
      types: countBy('types', 'q.type', (k) =>
        k === 'single' ? '单选' : k === 'multiple' ? '多选' : k === 'judge' ? '判断' : '简答/计算',
      ),
      bands: countBy('bands', bandExpr, (k) => BAND_RANGES[k as DifficultyBand]?.label ?? k),
      papers: countBy('paperId', "CASE WHEN q.paper_id = '' THEN '__loose__' ELSE q.paper_id END"),
      completeness: [
        ...countBy('hasAnswer', `CASE WHEN TRIM(q.answer) = '' THEN 'no_answer' END`, () => '缺答案'),
        ...countBy('needsReview', `CASE WHEN q.review_status = 'pending' THEN 'needs_review' END`, () => '待复核'),
        ...countBy('staleOnly', `CASE WHEN EXISTS (
             SELECT 1 FROM question_knowledge qk LEFT JOIN knowledge k ON k.knowledge_id = qk.knowledge_id
              WHERE qk.question_id = q.question_id AND (k.knowledge_id IS NULL OR k.deleted_at IS NOT NULL)
           ) THEN 'stale' END`, () => '失效关联'),
      ],
    }
  }
}
