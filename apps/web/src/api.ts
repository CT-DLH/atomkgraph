// 前端 API 客户端（薄封装，开发时经 Vite 代理到 server）

import {
  cacheableGet,
  getCached,
  getCachedByDerivation,
  noteRequestResult,
  putCached,
} from './lib/offline.js'
import type {
  Knowledge,
  KnowledgeNavNode,
  Tag,
  Draft,
  DraftProcessResult,
  Comment,
  CommentGenerationResult,
  CommentTargetType,
  QuestionAnalysis,
  SubQuestion,
  Relation,
  RelationType,
  ReviewStatus,
  MasteryFlag,
  ReferenceSearchResult,
  KnowledgeVisual,
  Question,
  QuestionTier,
  QuestionSort,
  Paper,
  PaperWithStats,
  PaperPart,
} from '@atomkgraph/shared'

export interface TreeNode {
  knowledge: Knowledge
  children: TreeNode[]
}

/**
 * R62：删除知识点返回的**影响面**（不是只有 `{ok:true}`）。
 *
 * 预检（`dry_run:true`）与真删返回**同一形状**——这样弹窗能先用预检结果渲染
 * 「将发生什么」，用户确认后再原样走真删，前端不必维护两套字段。
 *
 * - `reparented_children`：被上提到祖父的直接子节点 id（删顶层则它们变顶层）。
 *   删除是结构性的，「孩子去哪了」必须能回答，所以后端把这份名单回传而不是只回条数。
 * - `affected_relations`：原本挂在该节点上、删后**已失效**的关系（死边）。
 * - `migrated_relations`：只在真删且带 `migrateRelationsTo` 时才有
 *   （迁移是写操作，`dry_run` 下后端会直接 400 拒绝）。
 */
export interface RemoveKnowledgeResult {
  ok: boolean
  /** 仅预检返回 `true`。 */
  dry_run?: boolean
  knowledge_id: string
  reparented_children: string[]
  affected_relations: Relation[]
  migrated_relations?: { moved: number; dropped: number } | null
  /** 挂载的存活题目数（删除前快照，不再是删除阻碍）。 */
  blocked_by_questions?: number
  /** 删除时题目关联的自动处置方案。 */
  question_reassign?: {
    knowledge_id: string
    relinked: Array<{ question_id: string; to_knowledge_id: string }>
    unlinked: string[]
    edge_removed: string[]
    total: number
  }
  /** 后端给调用方（尤其 AI）的下一步提示，中文原文；UI 不直接展示（另有 i18n 文案）。 */
  hint?: string
}

export interface TagTreeNode extends Tag {
  children: TagTreeNode[]
}

/**
 * R61：题库视图里的一行题。
 *
 * 派生字段（`live_links` / `tier` / `domains` / `paper` / `paper_part`）
 * 都由后端 SQL 一次算好——前端**不再自己遍历关联**算层级。
 * 理由与「排序」同源：两处各算一份必然漂移（详情页显示「基础」、
 * 题库视图显示「综合」，用户不知道信哪个）。
 */
export interface QuestionRow extends Question {
  /** 活关联知识点数 */
  live_links: number
  /** 失效关联数（指向已软删知识点）。>0 时提示「可重挂」 */
  stale_links: number
  tier: QuestionTier
  /**
   * **归属知识点**：该题最深的活关联节点，与答题记掌握度的落点同源。
   *
   * 「按知识点」Tab 必须用它分桶——用 `relate_knowledge_ids[0]`（插入顺序）
   * 会与后端分组口径不一致，症状是分组标题显示 `(加载中…)`。
   */
  owner_knowledge_id: string
  /** 涉及的顶级根（数学 / 计算机…）。跨学科题有多个。 */
  domains: Array<{ id: string; title: string }>
  paper: { paper_id: string; title: string; kind: string; year: number | null } | null
  paper_part: { part_id: string; title: string; sort_order: number } | null
  /** v25 手动掌握度标记：空串 = 未标记 */
  mastery_flag: string
}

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
  /** v25：手动掌握度标记的分布计数 */
  mastery?: FacetItem[]
}

export interface QuestionViewResult {
  scope: {
    kind: string
    id: string | null
    title: string
    path: string
    include_subtree: boolean
    total: number
  }
  /** 符合**全部过滤条件**的题数（分页用） */
  total: number
  items: QuestionRow[]
  next_cursor: string | null
  has_more: boolean
  facets?: QuestionFacets
}

/** R61：卷列表行（含统计）。散题池条目多一个 `is_loose`。 */
export interface PaperRow extends PaperWithStats {
  is_loose?: boolean
}

export type { PaperPart }

/** R61 题库视图的查询参数（前端 → query string）。 */
export interface QuestionViewParams {
  scope?: string
  includeSubtree?: boolean
  singleDomain?: boolean
  tiers?: string[]
  types?: string[]
  bands?: string[]
  coverageMin?: number
  coverageMax?: number
  difficultyMin?: number
  difficultyMax?: number
  /** 空串 = 只看散题池；`'all'` 或不传 = 不限 */
  paperId?: string
  paperPartId?: string
  source?: string
  hasAnswer?: boolean
  needsReview?: boolean
  hasSubs?: boolean
  hasSummary?: boolean
  staleOnly?: boolean
  /** v25：手动掌握度标记筛选：'unfamiliar'=不熟练 / 'weak'=不会；不传 = 不限 */
  masteryFlag?: MasteryFlag
  q?: string
  sort?: QuestionSort
  limit?: number
  offset?: number
  cursor?: string
  withFacets?: boolean
}

/**
 * 拼查询串。
 *
 * 两条规矩：
 * ① 布尔只写 `1`（后端认 `1`/`true`，写一种就够，省得两边不一致）；
 * ② **空串是有意义的**（`paperId=''` = 只看散题池），所以判断用
 *    `!== undefined` 而不是 truthy——否则「散题池」筛选会被静默丢掉。
 */
export function buildViewQuery(p: QuestionViewParams): string {
  const qs = new URLSearchParams()
  if (p.scope !== undefined) qs.set('scope', p.scope)
  if (p.includeSubtree === false) qs.set('subtree', 'false')
  if (p.singleDomain) qs.set('single_domain', '1')
  if (p.tiers?.length) qs.set('tier', p.tiers.join(','))
  if (p.types?.length) qs.set('type', p.types.join(','))
  if (p.bands?.length) qs.set('band', p.bands.join(','))
  if (p.coverageMin !== undefined) qs.set('coverage_min', String(p.coverageMin))
  if (p.coverageMax !== undefined) qs.set('coverage_max', String(p.coverageMax))
  if (p.difficultyMin !== undefined) qs.set('difficulty_min', String(p.difficultyMin))
  if (p.difficultyMax !== undefined) qs.set('difficulty_max', String(p.difficultyMax))
  if (p.paperId !== undefined) qs.set('paper_id', p.paperId === '' ? 'none' : p.paperId)
  if (p.paperPartId) qs.set('paper_part_id', p.paperPartId)
  if (p.source) qs.set('source', p.source)
  if (p.hasAnswer !== undefined) qs.set('has_answer', p.hasAnswer ? '1' : '0')
  if (p.needsReview) qs.set('needs_review', '1')
  if (p.hasSubs !== undefined) qs.set('has_subs', p.hasSubs ? '1' : '0')
  if (p.hasSummary !== undefined) qs.set('has_summary', p.hasSummary ? '1' : '0')
  if (p.staleOnly) qs.set('stale_only', '1')
  if (p.masteryFlag) qs.set('mastery_flag', p.masteryFlag)
  if (p.q) qs.set('q', p.q)
  // sort 是「视图信号」：无论筛选怎样都带上，保证后端走视图路径
  qs.set('sort', p.sort ?? 'priority')
  if (p.limit !== undefined) qs.set('limit', String(p.limit))
  if (p.offset !== undefined) qs.set('offset', String(p.offset))
  if (p.cursor) qs.set('cursor', p.cursor)
  if (p.withFacets) qs.set('with_facets', '1')
  return qs.toString()
}


/** 上传图片（本地图床），返回可引用的 URL。 */
export async function uploadImage(file: File): Promise<{ ok: boolean; url: string }> {
  const fd = new FormData()
  fd.append('file', file)
  const res = await fetch('/api/upload-image', { method: 'POST', body: fd })
  if (!res.ok) {
    const body = await res.text()
    let msg = `HTTP ${res.status}`
    try {
      msg = (JSON.parse(body) as { error?: string }).error ?? msg
    } catch {
      /* keep default */
    }
    throw new Error(msg)
  }
  return (await res.json()) as { ok: boolean; url: string }
}

/**
 * 离线回退包装：网络成功 → 写缓存并返回；网络失败 → 读缓存并返回。
 *
 * 为什么改在这里（而不是每个 api.xxx 各自处理）：
 * req 是**所有** GET 的唯一入口，一处改动就能覆盖整个前端，
 * 调用方（App / QuestionLibrary / 各 Panel）完全无需感知离线这回事。
 *
 * 区分两种失败：
 *   · 网络层失败（fetch 抛异常 / 后端没起）→ 可以回退到缓存
 *   · 业务错误（4xx/5xx，后端明确回复了）→ **不回退**，如实报错
 *     把「服务器说 404」当成「离线」会掩盖真问题。
 */
async function reqWithOffline<T>(path: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? 'GET'
  const cacheable = cacheableGet(path, method)

  let res: Response
  try {
    res = await fetch(path, init)
  } catch (e) {
    // 连接被拒 / 断网 / 超时：这才是「后端不在」
    noteRequestResult(false)
    if (cacheable) {
      // 先查精确键（同一个 URL 之前请求过）
      const cached = await getCached(path)
      if (cached != null) {
        try {
          return JSON.parse(cached) as T
        } catch {
          /* 缓存坏了就当没有，继续尝试合成 */
        }
      }
      // 再尝试用全量集合现场合成。
      // 这一步是关键：点开知识点走 /api/knowledge/<id>，而全量同步存的是
      // /api/knowledge —— 键不同，只查精确键会让离线时每个知识点都打不开。
      try {
        const derived = await getCachedByDerivation(path)
        if (derived != null) return JSON.parse(derived) as T
      } catch {
        /* 合成失败就当没有 */
      }
    }
    const err = new Error(
      `连接不上后端（${(e as Error).message}）。${
        cacheable ? '该数据也没有本地缓存。' : ''
      }请确认电脑上的服务已启动。`,
    )
    throw err
  }

  noteRequestResult(true)

  if (!res.ok) {
    const body = await res.text()
    let msg = `HTTP ${res.status}`
    let detail: { error?: string; code?: string; blocked_by_questions?: number; hint?: string } | undefined
    try {
      // JSON.parse 的返回类型是 any，但内容是后端给的 JSON——运行时确实可能是
      // null（`"null"` 也是合法 JSON），所以这里必须显式排除 null，
      // 否则 `parsed.error` 会在运行时炸在 null 上（noUncheckedIndexedAccess 下
      // TS 也把 undefined 算进类型里，tsc 直接报 TS18048）。
      const parsed = JSON.parse(body) as typeof detail
      if (parsed) {
        detail = parsed
        msg = parsed.error ?? msg
      }
    } catch {
      /* 保持默认消息 */
    }
    // 结构化错误：保留后端给的 code / blocked_by_questions / hint，
    // 让调用方能据此给出针对性引导。
    const err = new Error(msg) as Error & {
      httpStatus?: number
      detail?: NonNullable<typeof detail>
    }
    err.httpStatus = res.status
    err.detail = detail
    throw err
  }

  // 成功：先解析，再顺手写缓存（写缓存不 await，不拖慢首屏）
  const text = await res.text()
  let data: T
  try {
    data = JSON.parse(text) as T
  } catch {
    throw new Error(`后端返回的不是合法 JSON（${path}）`)
  }
  if (cacheable) void putCached(path, text)
  return data
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  return reqWithOffline<T>(path, init)
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export const api = {
  tree: (rootId?: string) =>
    req<TreeNode[]>(`/api/knowledge/tree${rootId ? `?rootId=${encodeURIComponent(rootId)}` : ''}`),
  /**
   * 导航版树（`?slim=1`）：侧栏 / 路径查找 / 父节点候选用，节点里没有正文。
   *
   * 拿它当详情用会把正文编辑器打空（`selected.content` 变 undefined），
   * 字段与后果见 shared 的 `KnowledgeNav` 注释；正文一律再走 `detail(id)`。
   */
  treeNav: (rootId?: string) =>
    req<KnowledgeNavNode[]>(
      `/api/knowledge/tree?slim=1${rootId ? `&rootId=${encodeURIComponent(rootId)}` : ''}`,
    ),
  create: (payload: {
    title: string
    parent_id?: string | null
    content?: string
    tag_ids?: string[]
    /** R10：存为未归档的孤立点（渐进式建树，不必决定父节点）。 */
    is_orphan?: boolean
    /** R24 参考文献（一行一条）。 */
    references?: string[]
  }) => req<Knowledge>('/api/knowledge', json('POST', payload)),
  /** 未归档的孤立知识点（R10「未归档岛」），附其标签名。 */
  orphans: () =>
    req<Array<{ knowledge: Knowledge; tags: Array<{ tag_id: string; name: string }> }>>(
      '/api/knowledge/orphans',
    ),
  detail: (id: string) =>
    req<{ knowledge: Knowledge; relations: unknown[]; tags: Tag[] }>(
      `/api/knowledge/${encodeURIComponent(id)}`,
    ),
  /**
   * 知识点邻域（详情页小图谱）：祖先链 + 自身 + 一层子节点。
   * 后端的索引查询，不拉全树，也不带正文。
   */
  neighborhood: (id: string, params?: { depth?: number; childLimit?: number }) => {
    const p = new URLSearchParams()
    if (params?.depth != null) p.set('depth', String(params.depth))
    if (params?.childLimit != null) p.set('child_limit', String(params.childLimit))
    const qs = p.toString()
    return req<NeighborhoodResult>(
      `/api/knowledge/${encodeURIComponent(id)}/neighborhood${qs ? `?${qs}` : ''}`,
    )
  },
  /** 发现页 feed（R13 后续）：按时间倒序的轻量知识卡片，含路径/摘要/标签，不含正文。 */
  feed: (params?: { limit?: number; offset?: number; sort?: 'recent' | 'updated'; excludeOrphans?: boolean }) => {
    const p = new URLSearchParams()
    if (params?.limit != null) p.set('limit', String(params.limit))
    if (params?.offset != null) p.set('offset', String(params.offset))
    if (params?.sort) p.set('sort', params.sort)
    if (params?.excludeOrphans) p.set('exclude_orphans', '1')
    const qs = p.toString()
    return req<FeedResult>(`/api/knowledge/feed${qs ? `?${qs}` : ''}`)
  },
  answer: (id: string, grade: number) =>
    req<{ mastery: { score: number; status: string }; sm2: { interval_days: number } }>(
      `/api/knowledge/${encodeURIComponent(id)}/answer`,
      json('POST', { grade }),
    ),
  importKnowledge: (payload: { text: string; parent_id?: string | null; tag_ids?: string[] }) =>
    req<{ roots: Knowledge[]; created: number; totalNodes: number }>('/api/import', json('POST', payload)),
  graph: (withTags = false) =>
    req<{
      nodes: Array<{ id: string; title: string; x: number; y: number; parentId: string | null; mastery: number; difficulty: number; type: string; kind?: 'knowledge' | 'tag' }>
      edges: Array<{ sourceId: string; targetId: string; relationType: 'prerequisite' | 'related' | 'confusable' | 'dual' | 'tagged' | 'parent' }>
      stats: { nodes: number; edges: number; mastered: number; weak: number }
    }>(`/api/graph${withTags ? '?withTags=1' : ''}`),
  /**
   * 某知识点的配套题目。
   *
   * `subtree: true` 时把**子孙节点**的题也一并列出（复用后端 R26 的能力）——
   * 因为题目通常挂在叶子节点上，按父节点直接查会返回空。
   */
  questionsByKnowledge: (id: string, opts: { subtree?: boolean; limit?: number; withTotal?: boolean } = {}) => {
    const qs: string[] = []
    if (opts.subtree) qs.push('subtree=true')
    if (typeof opts.limit === 'number') qs.push(`limit=${Math.floor(opts.limit)}`)
    // R61：详情页只要前 N 条 + 总数。后端默认返回**裸数组**（兼容 MCP/CLI），
    // 只有显式 `with_total=1` 才回 `{ items, total, has_more }`。
    if (opts.withTotal) qs.push('with_total=1')
    return req<
      | Array<QuestionRow>
      | { items: QuestionRow[]; total: number; has_more: boolean }
    >(`/api/knowledge/${encodeURIComponent(id)}/questions${qs.length ? `?${qs.join('&')}` : ''}`)
  },
  /**
   * R61 题库视图查询。
   *
   * 返回 `{ scope, total, items, next_cursor, has_more, facets? }`。
   * 注意：必须带至少一个「视图信号」参数（scope/tier/sort/…），
   * 只带 limit 会被后端当旧路径、返回裸数组。
   */
  questionView: (params: QuestionViewParams = {}) => {
    const qs = buildViewQuery(params)
    return req<QuestionViewResult>(`/api/questions?${qs}`)
  },
  /** R61 卷列表。`includeLoose` 时首位插入虚拟的「散题池」条目。 */
  papers: (opts: { kind?: string; includeLoose?: boolean } = {}) => {
    const qs: string[] = []
    if (opts.kind) qs.push(`kind=${encodeURIComponent(opts.kind)}`)
    if (opts.includeLoose) qs.push('include_loose=1')
    return req<PaperRow[]>(`/api/papers${qs.length ? `?${qs.join('&')}` : ''}`)
  },
  paperDetail: (id: string) => req<PaperRow>(`/api/papers/${encodeURIComponent(id)}`),
  /** R61：「按知识点」Tab 的分组（归属口径与答题记掌握度同源）。 */
  questionKnowledgeGroups: (opts: { scope?: string; includeSubtree?: boolean; source?: string } = {}) => {
    const qs = new URLSearchParams()
    if (opts.scope !== undefined) qs.set('scope', opts.scope)
    if (opts.includeSubtree === false) qs.set('subtree', 'false')
    if (opts.source) qs.set('source', opts.source)
    return req<{
      total: number
      groups: Array<{
        knowledge_id: string
        title: string
        path: string
        direct: number
        subtree: number
        tiers: Record<string, number>
      }>
    }>(`/api/questions/groups/by-knowledge?${qs.toString()}`)
  },
  /** R61：「按卷」Tab 的分组（不设题数门槛，散题池永远出现）。 */
  questionGroupsByPaper: (opts: { scope?: string; includeSubtree?: boolean; source?: string } = {}) => {
    const qs = new URLSearchParams()
    if (opts.scope !== undefined) qs.set('scope', opts.scope)
    if (opts.includeSubtree === false) qs.set('subtree', 'false')
    if (opts.source) qs.set('source', opts.source)
    return req<{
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
        tiers: Record<string, number>
        parts: Array<{ part_id: string; title: string; sort_order: number; count: number }>
      }>
    }>(`/api/questions/groups/by-paper?${qs.toString()}`)
  },
  createPaper: (payload: {
    title: string
    kind?: string
    year?: number | null
    term?: string
    subject?: string
    org?: string
    total_score?: number
    duration_min?: number
    note?: string
    identity_key?: string
    confirmed?: boolean
  }) => req<PaperRow>('/api/papers', json('POST', payload)),
  updatePaper: (id: string, patch: Record<string, unknown>) =>
    req<PaperRow>(`/api/papers/${encodeURIComponent(id)}`, json('PATCH', patch)),
  deletePaper: (id: string) =>
    req<{ ok: boolean; detached_questions: number }>(`/api/papers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  createPaperPart: (
    paperId: string,
    payload: { title: string; kind?: string; sort_order?: number; full_score?: number; instruction?: string },
  ) => req<PaperPart>(`/api/papers/${encodeURIComponent(paperId)}/parts`, json('POST', payload)),
  /** 把题挂进卷 / 移出卷。`detach: true` 时退回散题池。 */
  attachQuestionsToPaper: (
    paperId: string,
    payload: { question_ids: string[]; paper_part_id?: string; detach?: boolean },
  ) =>
    req<{ ok: boolean; attached: number; missing: string[]; paper_id: string }>(
      `/api/papers/${encodeURIComponent(paperId)}/attach`,
      json('POST', payload),
    ),
  /** R61-P5：某题所属的变式族（自己是根还是变式）。无族时 `family` 为 null。 */
  questionVariants: (id: string) =>
    req<{
      question_id: string
      role: 'root' | 'variant'
      root_id: string
      family: {
        root_id: string
        root_title: string
        size: number
        variants: Array<{ question_id: string; title: string; via: string; variant_of: string }>
      } | null
    }>(`/api/questions/${encodeURIComponent(id)}/variants`),
  /** R61-P5：所有题族（≥2 道题）。 */
  variantFamilies: () =>
    req<
      Array<{
        root_id: string
        root_title: string
        size: number
        variants: Array<{ question_id: string; title: string; via: string; variant_of: string }>
      }>
    >('/api/questions/variants'),
  /** R61-P5：变式反填。默认干跑（`apply` 省略 = 不写库）。 */
  backfillVariants: (payload: { apply?: boolean; question_ids?: string[] } = {}) =>
    req<{
      scanned: number
      detected: number
      linked: number
      already: number
      apply: boolean
      unresolved: Array<{ question_id: string; source_detail: string; reason: string }>
      details: Array<{ question_id: string; root_id: string; via: string; note: string }>
    }>('/api/questions/variants/backfill', json('POST', payload)),
  /** R61：重挂「未关联」的题。默认干跑（`apply` 省略 = 不写库）。 */
  relinkQuestions: (payload: { question_ids?: string[]; scope_id?: string; apply?: boolean; limit?: number } = {}) =>
    req<{
      targets: number
      linked: number
      no_candidate: number
      failed: number
      links: number
      dry_run: boolean
      items: Array<{
        question_id: string
        status: 'linked' | 'no_candidate' | 'failed' | 'skipped'
        links: number
        picks: Array<{ knowledge_id: string; title: string; path: string; confidence: number }>
        reason: string
        stale_links: number
      }>
    }>('/api/questions/relink', json('POST', payload)),
  /**
   * 全部已作答题目 id（题库列表一次标记「已作答」，避免逐题查历史）。
   * 后端返回裸字符串数组。
   */
  attemptedQuestionIds: () => req<string[]>('/api/quiz/attempted-questions'),
  /** 全部已手动标记掌握度的题目（方便后续定位复习）。 */
  masteryFlags: () => req<Array<{ question_id: string; content: string; mastery_flag: string }>>('/api/quiz/mastery-flags'),
  /** R20：某题的作答历史（时间倒序）。 */
  questionAttempts: (id: string, limit = 20) =>
    req<{
      question_id: string
      total: number
      attempts: Array<{
        attempt_id: string
        question_id: string
        answer: string
        correct: boolean | null
        grade: number | null
        duration: number
        create_time: string
      }>
    }>(`/api/questions/${encodeURIComponent(id)}/attempts?limit=${limit}`),
  /**
   * 提交作答。
   *
   * R41：一题多问时 `answer` 是**结构化作答**的 JSON 串——`{"(1)":"-1","(2)":"2x-2"}`，
   * 键是页面显示的标号（`subDisplayLabel`）。传纯文本也能落库，只是后端解析不出各小问
   * → 退回「不可判分」，不会判错（见 `parseSubAnswers` 的容错说明）。
   * 返回的 `subs/earned/total/ratio` 只有一题多问才有。
   */
  quizAnswer: (questionId: string, answer: string) =>
    req<{
      autoGradable: boolean
      correct: boolean | null
      expected: string
      got: string
      question_id: string
      attempt_no: number
      feedback: { mastery: { score: number; status: string } } | null
      /** R41：逐小问批改明细（仅一题多问）。 */
      subs?: Array<{
        label: string
        gradable: boolean
        score: number
        earned: number
        correct: boolean | null
        got: string
        expected: string
      }>
      /** R41：可判分部分实得总分（仅一题多问）。 */
      earned?: number
      /** R41：可判分部分满分（仅一题多问）。 */
      total?: number
      /** R41：得分率 = earned / total（仅一题多问）。 */
      ratio?: number
    }>('/api/quiz/answer', json('POST', { question_id: questionId, answer })),
  updateKnowledge: (
    id: string,
    patch: {
      title?: string
      content?: string
      difficulty?: number
      weight?: number
      tag_ids?: string[]
      /**
       * R10 挂接：设了 parent_id 即自动升级为树中节点（后端清 is_orphan），
       * 位置保持不变。传 null 表示移回顶层。
       */
      parent_id?: string | null
      /** R24 参考文献（整体替换：传 `[]` 即清空）。 */
      references?: string[]
      /** R53 交互可视化（整体替换：传 `[]` 即清空）。每条是一份自包含 HTML。 */
      visualizations?: KnowledgeVisual[]
    },
  ) => req<Knowledge>(`/api/knowledge/${encodeURIComponent(id)}`, json('PATCH', patch)),
  moveKnowledge: (id: string, body: { before_id?: string; after_id?: string; parent_id?: string | null }) => req<{ ok: boolean; error?: string; code?: string }>(`/api/knowledge/${encodeURIComponent(id)}/move`, json('POST', body)),
  updateQuestion: (
    id: string,
    patch: {
      content?: string
      options?: string[]
      answer?: string
      analysis?: string
      summary?: string
      analyses?: QuestionAnalysis[]
      sub_questions?: SubQuestion[]
      full_score?: number
      difficulty?: number
      diagnosis_hint?: string
      pitfall?: string
      source_detail?: string
      /** v25：手动掌握度标记。传 'unfamiliar' / 'weak' 标记，传 '' 取消。 */
      mastery_flag?: MasteryFlag
    },
  ) => req<unknown>(`/api/questions/${encodeURIComponent(id)}`, json('PATCH', patch)),
  /** R19：为单题生成 AI 一句话考点概述（需后端配 LLM，未配则抛错）。 */
  generateQuestionSummary: (id: string) =>
    req<{ question_id: string; ok: boolean; summary?: string; error?: string }>(
      `/api/questions/${encodeURIComponent(id)}/summary`,
      { method: 'POST' },
    ),
  /** R19：批量补齐概述（默认跳过已有概述的题）。 */
  generateQuestionSummaries: (payload: { question_ids?: string[]; knowledge_id?: string; force?: boolean; limit?: number }) =>
    req<{ candidates: number; total: number; generated: number; failed: number; skipped: number }>(
      '/api/questions/summaries',
      json('POST', payload),
    ),
  removeQuestion: (id: string) =>
    req<{ ok: boolean }>(`/api/questions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  dashboard: () =>
    req<{
      totalDurationSec: number
      totalKnowledge: number
      mastered: number
      weak: number
      learning: number
      untouched: number
      distribution: Array<{ label: string; count: number }>
      chapters: Array<{ knowledge_id: string; title: string; score: number; childCount: number }>
    }>('/api/dashboard'),
  dueReviews: () =>
    req<Array<{ queue_id: string; knowledge_id: string; due_at: string; priority: number }>>('/api/review/due'),
  completeReview: (queueId: string) =>
    req<{ ok: boolean }>(`/api/review/${encodeURIComponent(queueId)}/complete`, { method: 'POST' }),
  progress: () => req<Record<string, number>>('/api/progress'),
  weakPoints: () => req<Array<{ knowledge_id: string; title: string; score: number }>>('/api/weak-points'),
  /**
   * R62 软删除知识点。
   *
   * `dryRun` = 只算影响面、**一个字节都不改**。删除不可逆且副作用不直观
   * （子节点被上提），所以 UI 的流程是「先预检渲染弹窗 → 用户确认 → 再真删」。
   *
   * `migrateRelationsTo` = 删之前先把挂在它身上的关系迁到新节点，
   * 避免留下指向已删节点的死边。与 `dryRun` 互斥（后端 400）。
   */
  remove: (
    id: string,
    opts: { dryRun?: boolean; migrateRelationsTo?: string } = {},
  ) => {
    const qs = new URLSearchParams()
    if (opts.dryRun) qs.set('dry_run', 'true')
    if (opts.migrateRelationsTo) qs.set('migrate_relations_to', opts.migrateRelationsTo)
    const q = qs.toString()
    return req<RemoveKnowledgeResult>(
      `/api/knowledge/${encodeURIComponent(id)}${q ? `?${q}` : ''}`,
      { method: 'DELETE' },
    )
  },
  // ---- 标签（分层标签树） ----
  tagTree: () => req<TagTreeNode[]>('/api/tags/tree'),
  tagList: () => req<Tag[]>('/api/tags'),
  createTag: (payload: { name: string; parent_tag_id?: string | null; description?: string }) =>
    req<Tag>('/api/tags', json('POST', payload)),
  tagPath: (id: string) => req<Tag[]>(`/api/tags/${encodeURIComponent(id)}/path`),
  // ---- 历史版本 ----
  revisions: (id: string) =>
    req<Array<{ revision_id: string; knowledge_id: string; snapshot: string; change_note: string; create_time: string }>>(
      `/api/knowledge/${encodeURIComponent(id)}/revisions`,
    ),
  rollback: (id: string, revisionId: string) =>
    req<Knowledge>(`/api/knowledge/${encodeURIComponent(id)}/rollback/${encodeURIComponent(revisionId)}`, { method: 'POST' }),
  // ---- 学习路径 ----
  path: (from: string, to: string) =>
    req<{ from: string; to: string; reachable: boolean; path: string[]; titles: string[] }>(
      `/api/path?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    ),
  mainline: (parentId: string) =>
    req<{
      parentId: string
      nodeIds: string[]
      edges: Array<{ from: string; to: string }>
      length: number
      chain: string[]
    }>(`/api/mainline/${encodeURIComponent(parentId)}`),
  // ---- 缓存区 / 草稿区（R1）----
  drafts: (status?: 'active' | 'archived') =>
    req<Draft[]>(`/api/drafts${status ? `?status=${status}` : ''}`),
  createDraft: (payload: { content: string; title?: string; note?: string }) =>
    req<Draft>('/api/drafts', json('POST', payload)),
  updateDraft: (id: string, patch: { content?: string; title?: string; note?: string }) =>
    req<Draft>(`/api/drafts/${encodeURIComponent(id)}`, json('PATCH', patch)),
  deleteDraft: (id: string) =>
    req<{ ok: boolean }>(`/api/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  archiveDraft: (id: string) =>
    req<Draft>(`/api/drafts/${encodeURIComponent(id)}/archive`, { method: 'POST' }),
  unarchiveDraft: (id: string) =>
    req<Draft>(`/api/drafts/${encodeURIComponent(id)}/unarchive`, { method: 'POST' }),
  processDraft: (id: string, payload?: { parent_id?: string | null; tag_ids?: string[]; is_orphan?: boolean }) =>
    req<{ draft: Draft; result: DraftProcessResult }>(
      `/api/drafts/${encodeURIComponent(id)}/process`,
      json('POST', payload ?? {}),
    ),
  /**
   * R13 发布草稿：把整篇草稿作为「单个知识点」入库，发布成功后草稿自动归档。
   * parent_id 省略/null → 落入暂存区（未归档岛），等后续归位。
   */
  publishDraft: (
    id: string,
    payload?: { parent_id?: string | null; tag_ids?: string[]; title?: string; knowledge_type?: string },
  ) =>
    req<{ knowledge: Knowledge; draft: Draft }>(
      `/api/drafts/${encodeURIComponent(id)}/publish`,
      json('POST', payload ?? {}),
    ),
  // ---- R5 阅读计数 ----
  /** 打开详情页时上报一次阅读；durationSec 为本次停留秒数。 */
  recordRead: (id: string, durationSec?: number) =>
    req<{ knowledge_id: string; counted: boolean; read_count: number; last_read_at: string | null; read_duration_sec: number }>(
      `/api/knowledge/${encodeURIComponent(id)}/read`,
      json('POST', durationSec != null ? { durationSec } : {}),
    ),
  // ---- R4 评论区（AI 模拟学生）----
  comments: (targetType: CommentTargetType, targetId: string) =>
    req<Comment[]>(
      `/api/comments?target_type=${targetType}&target_id=${encodeURIComponent(targetId)}`,
    ),
  commentCount: (targetType: CommentTargetType, targetId: string) =>
    req<{ open: number; total: number }>(
      `/api/comments/count?target_type=${targetType}&target_id=${encodeURIComponent(targetId)}`,
    ),
  /** 让 AI 模拟学生挑刺（可选指定角色数）。 */
  generateComments: (payload: { target_type: CommentTargetType; target_id: string; count?: number }) =>
    req<CommentGenerationResult>('/api/comments/generate', json('POST', payload)),
  /** 用户自己在评论区发帖（顶层帖，author='user'）。 */
  addComment: (payload: {
    target_type: CommentTargetType
    target_id: string
    content: string
    role?: string
    persona?: string
    suggestion?: string
  }) => req<Comment>('/api/comments', json('POST', payload)),
  /** 让 AI 以老师身份回复某条用户提问（只支持题目目标）。 */
  replyComment: (id: string) =>
    req<Comment>(`/api/comments/${encodeURIComponent(id)}/reply`, json('POST', {})),
  /** 取某条帖子下的回复（时间正序）。 */
  commentReplies: (id: string) =>
    req<Comment[]>(`/api/comments/${encodeURIComponent(id)}/replies`),

  // ---- 图表渲染（R57）：mermaid / d2 / tikz 服务端渲染为 SVG ----
  /** 渲染一张图，返回 `{ hash, svg }`；网页与 PDF 共用同一份服务端渲染。 */
  diagram: (lang: string, code: string) =>
    req<{ hash: string; svg: string; cached?: boolean; ms?: number }>(
      '/api/diagram',
      json('POST', { lang, code }),
    ),
  updateComment: (id: string, patch: { status?: 'open' | 'adopted' | 'dismissed'; content?: string; suggestion?: string }) =>
    req<Comment>(`/api/comments/${encodeURIComponent(id)}`, json('PATCH', patch)),
  deleteComment: (id: string) =>
    req<{ ok: boolean }>(`/api/comments/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // ---- 设置（embedding 后端 / 召回通道 / 判定层）----
  settings: () => req<PublicSettings>('/api/settings'),
  updateSettings: (patch: SettingsPatch) =>
    req<{ settings: PublicSettings; backend: string; reindex_required: boolean }>(
      '/api/settings',
      json('PATCH', patch),
    ),
  testEmbedding: () =>
    req<{ backend: string; ok: boolean; dim?: number; ms?: number; error?: string }>(
      '/api/settings/embedding/test',
      { method: 'POST' },
    ),
  /** 测试某个对话档位能不能真的出话；给完整字段则测还没保存的草稿（R62）。 */
  testChat: (body: {
    id?: string
    provider?: string
    model?: string
    baseUrl?: string
    apiKey?: string
  }) => req<ChatProbeResult>('/api/settings/chat/test', json('POST', body)),
  reindex: () => req<{ indexed: number }>('/api/search/reindex', { method: 'POST' }),
  /** 召回层：多路融合候选（不调 LLM）。 */
  recall: (q: string, limit?: number) =>
    req<RecallResult>(
      `/api/recall?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ''}`,
    ),
  /** R7 智能归并：召回 + LLM 判定。 */
  propose: (payload: {
    title: string
    content?: string
    tag_ids?: string[]
    exclude_id?: string
    limit?: number
    skip_judge?: boolean
  }) => req<ProposeResult>('/api/knowledge/propose', json('POST', payload)),

  // ---- 关联关系（R27）：查看 / 改 / 删 ----
  /** 某知识点上的全部关系（出边 + 入边）。 */
  relationsByKnowledge: (id: string) =>
    req<Relation[]>(`/api/knowledge/${encodeURIComponent(id)}/relations`),
  /** 修改一条关系（PATCH：只改传进来的字段）。 */
  updateRelation: (relationId: string, patch: {
    source_id?: string
    target_id?: string
    relation_type?: RelationType
    weight?: number
    review_status?: ReviewStatus
  }) => req<{ ok: boolean; relation: Relation; changed: string[] }>(
    `/api/relations/${encodeURIComponent(relationId)}`,
    json('PATCH', patch),
  ),
  /** 删除一条关系；返回被删关系的快照。 */
  deleteRelation: (relationId: string) =>
    req<{ ok: boolean; deleted: Relation }>(
      `/api/relations/${encodeURIComponent(relationId)}`,
      { method: 'DELETE' },
    ),

  // ---- 参考文献检索（R27）：「这篇文献录进来了吗」----
  searchReferences: (params: { q: string; limit?: number; mode?: 'all' | 'any' }) => {
    const p = new URLSearchParams({ q: params.q })
    if (params.limit != null) p.set('limit', String(params.limit))
    if (params.mode) p.set('mode', params.mode)
    return req<ReferenceSearchResult>(`/api/references/search?${p.toString()}`)
  },

  // ---- R50 侧边对话 Agent：会话 + 消息 + 工具轨迹 ----
  /** 列出会话（最近活跃优先）。 */
  chatSessions: (limit?: number) =>
    req<ChatSession[]>(
      `/api/chat/sessions${limit != null ? `?limit=${encodeURIComponent(String(limit))}` : ''}`,
    ),
  /** 新建会话；可传 anchor_id 锚定一个知识点（上下文按工作集裁剪）。 */
  createChatSession: (payload: { title?: string; anchor_id?: string | null } = {}) =>
    req<ChatSession>('/api/chat/sessions', json('POST', payload)),
  /** 取会话详情（含全部消息）。 */
  chatSession: (id: string) =>
    req<ChatSessionDetail>(`/api/chat/sessions/${encodeURIComponent(id)}`),
  /** 删除会话（连同消息）。 */
  deleteChatSession: (id: string) =>
    req<{ ok: boolean }>(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** 改标题 / 锚点。 */
  updateChatSession: (id: string, patch: { title?: string; anchor_id?: string | null }) =>
    req<ChatSession>(`/api/chat/sessions/${encodeURIComponent(id)}`, json('PATCH', patch)),
  /** 工具清单（前端据此标记写操作）。 */
  chatTools: () =>
    req<Array<{ name: string; description: string; write: boolean }>>('/api/chat/tools'),
  /**
   * 发一条消息，跑完工具调用循环后返回整段会话消息（含工具轨迹）与最终答复。
   * 写操作由模型经工具触发，走与手工录入同一条路径。
   */
  chatSend: (sessionId: string, content: string, attachments?: string[]) =>
    req<ChatTurnResult>(
      `/api/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
      json('POST', { content, attachments: attachments ?? [] }),
    ),
  /**
   * 发一条消息（流式）。每落库一条助手 / 工具消息就回调一次，
   * 侧栏「完成一个工具就显示一个」，不必等整轮跑完才一次性刷出。
   *
   * 用 `fetch` + `ReadableStream` 手读 SSE：EventSource 只支持 GET，
   * 而这里要 POST（带 content / attachments），所以自己解析 `data:` 行。
   * 返回整轮结束的汇总（reply + touched ids），消息本体通过 onMessage 增量给出。
   */
  chatSendStream: async (
    sessionId: string,
    content: string,
    attachments: string[] = [],
    handlers: { onMessage?: (m: ChatMessageRecord) => void; signal?: AbortSignal } = {},
  ): Promise<ChatTurnResult> => {
    const res = await fetch(
      `/api/chat/sessions/${encodeURIComponent(sessionId)}/messages/stream`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content, attachments }),
        signal: handlers.signal,
      },
    )
    // 参数校验失败（400）走普通 JSON 错误；SSE 一旦写出响应头，错误就在流内。
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '')
      let msg = `HTTP ${res.status}`
      try {
        msg = (JSON.parse(text) as { error?: string }).error ?? msg
      } catch {
        /* 保持默认消息 */
      }
      throw new Error(msg)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const received: ChatMessageRecord[] = []
    let buffer = ''
    let done: ChatTurnResult | null = null
    let streamError: string | null = null

    for (;;) {
      const { value, done: finished } = await reader.read()
      if (finished) break
      buffer += decoder.decode(value, { stream: true })
      // SSE 以空行分隔事件；一次 read 可能带多条，循环处理。
      let sep = buffer.indexOf('\n\n')
      while (sep >= 0) {
        const chunk = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (!payload) continue
          let evt: ChatStreamEvent
          try {
            evt = JSON.parse(payload) as ChatStreamEvent
          } catch {
            continue
          }
          if (evt.type === 'message' && evt.message) {
            received.push(evt.message)
            handlers.onMessage?.(evt.message)
          } else if (evt.type === 'done') {
            done = {
              session_id: evt.session_id ?? sessionId,
              messages: [],
              reply: evt.reply ?? '',
              touched_knowledge_ids: evt.touched_knowledge_ids ?? [],
            }
          } else if (evt.type === 'error') {
            streamError = evt.error ?? '对话失败'
          }
        }
        sep = buffer.indexOf('\n\n')
      }
    }

    if (streamError) throw new Error(streamError)
    if (!done) throw new Error('对话流意外结束')
    done.messages = received
    return done
  },
}

// ---------------------------------------------------------------- 侧边对话类型

export interface ChatSession {
  session_id: string
  title: string
  /** 会话锚定的知识点 id（可空）；上下文按它以「工作集」裁剪。 */
  anchor_id: string | null
  create_time: string
  update_time: string
}

/** 一次模型发起的工具调用（OpenAI 兼容格式）。 */
export interface ChatToolCall {
  id: string
  name: string
  arguments: string
}

export interface ChatMessageRecord {
  message_id: string
  session_id: string
  role: 'user' | 'assistant' | 'tool'
  content: string
  tool_calls: ChatToolCall[]
  tool_call_id: string | null
  tool_name: string | null
  /** 非结构化附加信息：工具行里 `full` 存完整结果（UI 可展开）。 */
  meta: Record<string, unknown>
  create_time: string
}

export interface ChatSessionDetail {
  session: ChatSession
  messages: ChatMessageRecord[]
}

export interface ChatTurnResult {
  session_id: string
  messages: ChatMessageRecord[]
  reply: string
  /** 本轮被写入/改动的知识点 id（路由层据此补向量索引）。 */
  touched_knowledge_ids: string[]
}

/** 流式接口推给前端的事件（见 server routes 的 SSE 路由）。 */
export interface ChatStreamEvent {
  type: 'message' | 'done' | 'error'
  message?: ChatMessageRecord
  session_id?: string
  reply?: string
  touched_knowledge_ids?: string[]
  error?: string
  code?: string
}

// ---------------------------------------------------------------- 检索与设置类型

/** Embedding 后端。off = 显式关闭（检索降级为纯词法）。 */
export type EmbedBackend = 'off' | 'online' | 'local-http' | 'local-builtin'

export interface PublicEmbeddingSettings {
  backend: EmbedBackend
  provider: 'dashscope' | 'openai' | 'nvidia'
  model: string
  localBaseUrl: string
  localModel: string
  builtinModel: string
  /** 是否已配置 key（明文不回传）。 */
  hasApiKey: boolean
  /** key 来自 .env 而非设置页。 */
  apiKeyFromEnv: boolean
}

export type RecallChannelName = 'hash' | 'title' | 'lexical' | 'vector' | 'tag'

/** 侧边对话 Agent 的**单个**模型档位（密钥脱敏）。 */
export interface PublicChatProfile {
  id: string
  /** 用户可读的档位名；留空则界面按 provider/model 显示 */
  name: string
  provider: string
  model: string
  /** 自定义 baseUrl；留空 = provider 默认地址 */
  baseUrl: string
  /** 是否已配置 key（明文不回传）。 */
  hasApiKey: boolean
  /** key 来自 .env 而非设置页。 */
  apiKeyFromEnv: boolean
}

/** 侧边对话模型配置：多档 + 一个启用的（R62）。 */
export interface PublicChatSettings {
  profiles: PublicChatProfile[]
  activeId: string
}

export interface PublicSettings {
  embedding: PublicEmbeddingSettings
  recall: { channels: Record<RecallChannelName, boolean>; limit: number }
  judge: { enabled: boolean }
  chat: PublicChatSettings
}

export interface SettingsPatch {
  embedding?: Partial<Omit<PublicEmbeddingSettings, 'hasApiKey' | 'apiKeyFromEnv'> & { apiKey: string }>
  recall?: { channels?: Partial<Record<RecallChannelName, boolean>>; limit?: number }
  judge?: { enabled?: boolean }
  /**
   * 传 `profiles` 即**全量替换**（前端持完整列表，删除档位才可能实现）。
   * 某档 `apiKey` 留空 = 保留该 id 已存的密钥。
   */
  chat?: {
    profiles?: Array<{
      id: string
      name?: string
      provider?: string
      model?: string
      baseUrl?: string
      apiKey?: string
    }>
    activeId?: string
  }
}

/** 对话档位连通性探测结果（R62）。 */
export interface ChatProbeResult {
  ok: boolean
  ms: number
  model: string
  /** 成功时模型回的内容（截断） */
  content?: string
  finish_reason?: string | null
  reasoning_chars?: number
  /** 空正文时的可执行提示 */
  hint?: string
  error?: string
  code?: string
  status?: number
}

export interface RecallHit {
  knowledge_id: string
  title: string
  path: string
  tags: string[]
  excerpt: string
  sources: RecallChannelName[]
  score: number
}

export interface RecallResult {
  candidates: RecallHit[]
  diagnostics: Array<{ channel: string; ok: boolean; hits: number; error?: string }>
  merged: number
}

/** 发现页 feed 卡片（与 core 的 KnowledgeFeedItem 对齐）。 */
export interface FeedItem {
  knowledge_id: string
  title: string
  knowledge_type: string
  is_orphan: boolean
  tags: string[]
  path: string
  excerpt: string
  content_length: number
  edit_count: number
  create_time: string
  update_time: string
}

export interface FeedResult {
  items: FeedItem[]
  total: number
  limit: number
  offset: number
  sort: 'recent' | 'updated'
}

export interface ProposeResult extends RecallResult {
  decision: {
    action: 'new' | 'merge' | 'supplement' | 'relate'
    target_id: string | null
    parent_id: string | null
    rationale: string
    confidence: number
  } | null
  judge_error?: string
}

/** 小图谱上的一个节点（与 core 的 NeighborhoodNode 对齐，不含正文）。 */
export interface NeighborhoodItem {
  id: string
  title: string
  knowledge_type: string
  is_orphan: boolean
  child_count: number
}

/** 知识点邻域：祖先链 + 自身 + 一层子节点。 */
export interface NeighborhoodResult {
  center: string
  ancestors: NeighborhoodItem[]
  node: NeighborhoodItem
  children: NeighborhoodItem[]
  child_total: number
  path: string
}
