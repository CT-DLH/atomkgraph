// HTTP API 客户端：方法清单在这里，**传输层由调用方注入**。
//
// 为什么拆传输层：MCP 进程只能走 fetch（连本机 127.0.0.1:3939），
// 而侧边对话就在 server 进程里——它用 fastify 的 app.inject 直接打同一套路由。
// 两条路走的是同一份方法定义，参数与返回结构不可能各自漂移。

/** HTTP 传输：发一个请求，拿回「状态码 + 已解析的响应体」。 */
export interface TransportResponse {
  status: number
  body: unknown
}
export type ApiTransport = (method: string, path: string, body?: unknown) => Promise<TransportResponse>

/**
 * 树视图瘦身节点的本地类型声明。
 *
 * 刻意**不** `@atomkgraph/core` 导类型：本包只依赖 shared（薄客户端约定），
 * 这里按 HTTP 契约手写一份最小结构。字段与 core 的 `KnowledgeOutlineNode` 一致。
 */
export interface OutlineNode {
  id: string
  title: string
  child_count: number
  knowledge_type: string
  is_orphan?: true
  tags?: string[]
  content?: string
  content_truncated?: true
  children?: OutlineNode[]
  truncated?: true
}

export interface KnowledgeOutline {
  roots: OutlineNode[]
  total_nodes: number
  returned_nodes: number
  depth_limit: number | null
  children_limit: number | null
  filter: string | null
}

/** 列表瘦身节点（对应 core 的 `KnowledgeBrief`）。 */
export interface KnowledgeBrief {
  id: string
  title: string
  parent_id: string | null
  knowledge_type: string
  is_orphan: boolean
  tags: string[]
  content_length: number
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * 创建一套 API 方法（每个方法对应一条 server 路由）。
 *
 * 刻意**不**写返回类型注解：`Api` 由本函数的返回推断得出
 * （`export type Api = ReturnType<typeof createApi>`），两者互相引用会成环。
 */
export function createApi(transport: ApiTransport) {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await transport(method, path, body)
    if (res.status >= 400) {
      const data = res.body
      const msg =
        data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
          ? (data as { error: string }).error
          : 'HTTP ' + res.status
      throw new ApiError(res.status, msg)
    }
    return res.body as T
  }

  const api = {
  health: () => request<{ ok: boolean }>('GET', '/health'),

  // 知识库
  createKnowledge: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/knowledge', payload),
  listKnowledge: () => request<unknown[]>('GET', '/api/knowledge'),
  importKnowledge: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/import', payload),
  knowledgeTree: (rootId?: string) =>
    request<unknown[]>(
      'GET',
      `/api/knowledge/tree${rootId ? `?rootId=${encodeURIComponent(rootId)}` : ''}`,
    ),
  /**
   * 树视图瘦身版（上下文友好）：只含 id/title/child_count/knowledge_type/tags。
   * 刻意不取 content——浏览结构时正文用不上，取回来只是浪费模型上下文。
   */
  knowledgeOutline: (
    opts: {
      rootId?: string
      maxDepth?: number
      maxChildren?: number
      filter?: string
      includeContent?: boolean
      contentChars?: number
    } = {},
  ) => {
    const p = new URLSearchParams()
    if (opts.rootId) p.set('rootId', opts.rootId)
    if (opts.maxDepth != null) p.set('depth', String(opts.maxDepth))
    if (opts.maxChildren != null) p.set('children', String(opts.maxChildren))
    if (opts.filter) p.set('filter', opts.filter)
    if (opts.includeContent) p.set('content', '1')
    if (opts.contentChars != null) p.set('contentChars', String(opts.contentChars))
    const qs = p.toString()
    return request<KnowledgeOutline>(
      'GET',
      `/api/knowledge/outline${qs ? `?${qs}` : ''}`,
    )
  },
  /** 列表瘦身版（不含正文）。 */
  knowledgeBrief: () => request<KnowledgeBrief[]>('GET', '/api/knowledge/brief'),
  /** R13 发现页 feed：时间倒序卡片（含路径/摘要/标签，不含正文）。 */
  knowledgeFeed: (params?: Record<string, string | number | boolean | undefined>) => {
    const p = new URLSearchParams()
    for (const [k, v] of Object.entries(params ?? {})) {
      if (v !== undefined) p.set(k, String(v))
    }
    const qs = p.toString()
    return request<Record<string, unknown>>('GET', `/api/knowledge/feed${qs ? `?${qs}` : ''}`)
  },
  knowledgeDetail: (id: string) =>
    request<Record<string, unknown>>('GET', `/api/knowledge/${encodeURIComponent(id)}`),
  /**
   * 知识点邻域（详情页小图谱）：祖先链 + 自身 + 一层子节点。
   * 用于回答「这个概念在哪个分支下、下面还挂了什么」，比拉全树便宜得多。
   */
  knowledgeNeighborhood: (id: string, opts: { depth?: number; childLimit?: number } = {}) => {
    const p = new URLSearchParams()
    if (opts.depth != null) p.set('depth', String(opts.depth))
    if (opts.childLimit != null) p.set('child_limit', String(opts.childLimit))
    const qs = p.toString()
    return request<Record<string, unknown>>(
      'GET',
      `/api/knowledge/${encodeURIComponent(id)}/neighborhood${qs ? `?${qs}` : ''}`,
    )
  },
  knowledgePath: (id: string) =>
    request<unknown[]>('GET', `/api/knowledge/${encodeURIComponent(id)}/path`),
  /**
   * 更新知识点（**PATCH 语义**：只改传入字段，未传的保持原值）。
   * R18 字段级操作：`tag_mode`（replace/add/remove）、`content_append`、
   * `content_search_replace`、`before_id`/`after_id`——由后端在写库前归约。
   */
  updateKnowledge: (id: string, patch: Record<string, unknown>) =>
    request<Record<string, unknown>>('PATCH', `/api/knowledge/${encodeURIComponent(id)}`, patch),
  /**
   * 移动节点（整棵子树跟随）。`parent_id` 传 null = 移到顶层。
   * 只改一个外键，替代「建新 → 搬内容 → 删旧 → 重连关系」。
   * `before_id`/`after_id` 可精确定位到某兄弟前/后。
   */
  moveKnowledge: (
    id: string,
    body: {
      /** R26：省略 = 保持当前父节点不动（只排序）；null = 移到顶层。 */
      parent_id?: string | null
      sort_order?: number
      is_orphan?: boolean
      before_id?: string
      after_id?: string
    },
  ) => request<Record<string, unknown>>('POST', `/api/knowledge/${encodeURIComponent(id)}/move`, body),
  /** 子树整体改挂（children_only = 解散中间分类，把子节点拍平到新父节点）。 */
  reparentSubtree: (
    id: string,
    body: { parent_id: string | null; mode?: 'with_self' | 'children_only' },
  ) =>
    request<Record<string, unknown>>(
      'POST',
      `/api/knowledge/${encodeURIComponent(id)}/reparent-subtree`,
      body,
    ),
  /**
   * **分裂**：把正文过长的节点按分割点切成多段，各段变成它的子节点，
   * 原节点退化为空壳容器（标题/标签/复习进度/题目/关系全部保留，正文清空）。
   *
   * 一段 = 一个新子节点，`title` 必填。内容来源优先级：
   * `content`（显式给） > `marker`（原文某行开头，推荐） > `split_at`（字符偏移）。
   */
  splitKnowledge: (
    id: string,
    body: {
      segments: Array<{
        title: string
        content?: string
        split_at?: number
        marker?: string
        knowledge_type?: string
      }>
    },
  ) => request<Record<string, unknown>>('POST', `/api/knowledge/${encodeURIComponent(id)}/split`, body),
  /**
   * 批量操作（**逐项返回结果**）。支持 `$ref` 引用前序步骤新建出的 id，
   * 于是「建 9 个节点 + 连 7 条关系」一个请求写完。
   */
  batchKnowledge: (payload: {
    ops: Record<string, unknown>[]
    stop_on_error?: boolean
    /** R26：顶层 minimal —— 所有成功项只回 {index, op, ok, id}。 */
    response_mode?: 'full' | 'minimal'
  }) => request<Record<string, unknown>>('POST', '/api/knowledge/batch', payload),
  /** 软删除。`migrateRelationsTo` 非空时，先把关系迁到该节点再删。 */
  deleteKnowledge: (id: string, migrateRelationsTo?: string, dryRun?: boolean) => {
    const qs: string[] = []
    if (migrateRelationsTo) qs.push(`migrate_relations_to=${encodeURIComponent(migrateRelationsTo)}`)
    // R26：dry_run 预检——算出影响面但不删。与 migrate 互斥（迁移是写操作）。
    if (dryRun) qs.push('dry_run=true')
    return request<Record<string, unknown>>(
      'DELETE',
      `/api/knowledge/${encodeURIComponent(id)}${qs.length ? `?${qs.join('&')}` : ''}`,
    )
  },
  /** R5：记录一次阅读（打开详情页计入，每小时冷却一次）。 */
  recordRead: (id: string, durationSec?: number) =>
    request<{ knowledge_id: string; counted: boolean; read_count: number; last_read_at: string | null; read_duration_sec: number }>(
      'POST',
      `/api/knowledge/${encodeURIComponent(id)}/read`,
      durationSec != null ? { durationSec } : {},
    ),

  // 答题 / 复习
  answer: (id: string, payload: { grade: number; questionId?: string; duration?: number }) =>
    request<Record<string, unknown>>(
      'POST',
      `/api/knowledge/${encodeURIComponent(id)}/answer`,
      payload,
    ),
  dueReviews: (limit?: number) =>
    request<unknown[]>('GET', `/api/review/due${limit ? `?limit=${limit}` : ''}`),
  completeReview: (queueId: string) =>
    request<{ ok: boolean }>('POST', `/api/review/${encodeURIComponent(queueId)}/complete`),

  // 进度
  search: (q: string, limit?: number) =>
    request<{ results: unknown[] }>(
      'GET',
      `/api/search?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ''}`,
    ),
  reindex: () => request<{ indexed: number }>('POST', '/api/search/reindex'),
  questionSearch: (q: string, limit?: number) =>
    request<{ results: unknown[] }>(
      'GET',
      `/api/question-search?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ''}`,
    ),
  reindexQuestions: () =>
    request<{ indexed: number }>('POST', '/api/question-search/reindex'),
  autoLinkKnowledge: (id: string) =>
    request<{ linked: number }>('POST', `/api/knowledge/${encodeURIComponent(id)}/auto-link`),
  progress: () => request<Record<string, number>>('GET', '/api/progress'),
  weakPoints: () => request<unknown[]>('GET', '/api/weak-points'),

  // 标签
  createTag: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/tags', payload),
  listTags: () => request<unknown[]>('GET', '/api/tags'),
  tagTree: () => request<unknown[]>('GET', '/api/tags/tree'),
  tagPath: (id: string) =>
    request<unknown[]>('GET', `/api/tags/${encodeURIComponent(id)}/path`),

  // 题目
  /**
   * R12 精简版：题库查重——给待录入题目，返回库里相似的已有题目（只召回候选，不做判定）。
   * 纯本地 bigram 打分，不依赖 embedding。
   */
  similarQuestions: (payload: {
    content: string
    options?: string[]
    answer?: string
    exclude_id?: string
    limit?: number
    min_score?: number
  }) => request<{ candidates: unknown[]; total: number }>('POST', '/api/questions/similar', payload),
  createQuestion: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/questions', payload),
  /**
   * 更新题目（**PATCH 语义**：只改传入字段）。
   * `analyses` 传数组即整体替换多解析块；传 `[]` 表示清空（退回单一 analysis）。
   */
  updateQuestion: (id: string, patch: Record<string, unknown>) =>
    request<Record<string, unknown>>('PATCH', `/api/questions/${encodeURIComponent(id)}`, patch),
  /** R22：单题详情（全字段 + 关联知识点 + 作答统计）。与 akg_knowledge_detail 对齐。 */
  questionDetail: (id: string) =>
    request<Record<string, unknown>>('GET', `/api/questions/${encodeURIComponent(id)}`),
  /**
   * R22：软删除题目。服务端会一并清理它的从属数据——
   * 作答历史（question_attempt）、评论、向量索引。删了就是删了，不留半截数据。
   */
  deleteQuestion: (id: string) =>
    request<Record<string, unknown>>('DELETE', `/api/questions/${encodeURIComponent(id)}`),
  /**
   * R26：题目列表（带过滤）。`knowledgeId` + `subtree` 走知识点端点，
   * 其余过滤走 `/api/questions`——两端点支持的参数集一致。
   */
  listQuestions: (opts: {
    knowledgeId?: string
    subtree?: boolean
    source?: string
    since?: string
    until?: string
    mode?: string
    limit?: number
  } = {}) => {
    const qs: string[] = []
    if (opts.knowledgeId) qs.push(`knowledge_id=${encodeURIComponent(opts.knowledgeId)}`)
    if (opts.subtree) qs.push('subtree=true')
    if (opts.source) qs.push(`source=${encodeURIComponent(opts.source)}`)
    if (opts.since) qs.push(`since=${encodeURIComponent(opts.since)}`)
    if (opts.until) qs.push(`until=${encodeURIComponent(opts.until)}`)
    if (opts.mode) qs.push(`mode=${encodeURIComponent(opts.mode)}`)
    if (typeof opts.limit === 'number') qs.push(`limit=${Math.floor(opts.limit)}`)
    return request<unknown[]>(
      'GET',
      `/api/questions${qs.length ? `?${qs.join('&')}` : ''}`,
    )
  },
  questionsByKnowledge: (id: string, opts: { subtree?: boolean; mode?: string; limit?: number } = {}) => {
    const qs: string[] = []
    if (opts.subtree) qs.push('subtree=true')
    if (opts.mode) qs.push(`mode=${encodeURIComponent(opts.mode)}`)
    if (typeof opts.limit === 'number') qs.push(`limit=${Math.floor(opts.limit)}`)
    return request<unknown[]>(
      'GET',
      `/api/knowledge/${encodeURIComponent(id)}/questions${qs.length ? `?${qs.join('&')}` : ''}`,
    )
  },
  /** R22：某题的历史版本列表（最近优先，含每版快照）。对齐 knowledgeRevisions。 */
  questionRevisions: (id: string) =>
    request<unknown[]>('GET', `/api/questions/${encodeURIComponent(id)}/revisions`),
  /** R22：把题目回滚到指定历史版本（回滚前会先存当前状态为新版本）。对齐 rollbackKnowledge。 */
  rollbackQuestion: (id: string, revisionId: string) =>
    request<Record<string, unknown>>(
      'POST',
      `/api/questions/${encodeURIComponent(id)}/rollback/${encodeURIComponent(revisionId)}`,
    ),
  /** R20：某题的作答历史（时间倒序）。 */
  questionAttempts: (id: string, limit?: number) =>
    request<Record<string, unknown>>(
      'GET',
      `/api/questions/${encodeURIComponent(id)}/attempts${limit ? `?limit=${limit}` : ''}`,
    ),
  /**
   * 生成题目的一句话**考点概述**（列表折叠行显示）。
   * 需配置 LLM（LLM_CHAT_*）；未配置时后端返回 502。
   */
  generateQuestionSummary: (id: string) =>
    request<Record<string, unknown>>('POST', `/api/questions/${encodeURIComponent(id)}/summary`),
  /** 批量补齐概述：缺省跳过已有概述的题；可只处理某知识点的配套题目。 */
  generateQuestionSummaries: (payload: {
    question_ids?: string[]
    knowledge_id?: string
    force?: boolean
    limit?: number
  }) => request<Record<string, unknown>>('POST', '/api/questions/summaries', payload),

  // 关系
  createRelation: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/relations', payload),
  /**
   * 批量建关系（单事务，逐项结果）。
   * 逐条建要 N 次往返，并发发 N 个又会撞 SQLite 写锁随机失败——用这个。
   */
  createRelations: (list: Record<string, unknown>[]) =>
    request<Record<string, unknown>>('POST', '/api/relations/batch', { relations: list }),
  /** 关系迁移：把某节点全部出边/入边改指向另一个节点（重建节点后接管旧关系）。 */
  migrateRelations: (fromId: string, toId: string) =>
    request<Record<string, unknown>>('POST', '/api/relations/migrate', {
      from_id: fromId,
      to_id: toId,
    }),
  relationsByKnowledge: (id: string) =>
    request<unknown[]>('GET', `/api/knowledge/${encodeURIComponent(id)}/relations`),
  /**
   * 编辑一条关系（PATCH：只改传进来的字段）。
   * 可改 relation_type / weight / source_id / target_id / review_status。
   */
  updateRelation: (id: string, patch: Record<string, unknown>) =>
    request<Record<string, unknown>>('PATCH', `/api/relations/${encodeURIComponent(id)}`, patch),
  /** 删除一条关系；返回被删关系的快照，便于确认与重建。 */
  deleteRelation: (id: string) =>
    request<Record<string, unknown>>('DELETE', `/api/relations/${encodeURIComponent(id)}`),
  /**
   * 按参考文献检索知识点（字面匹配，非语义搜索）。
   * 用来回答「这篇文献录进来了吗、录在哪儿」。
   */
  searchReferences: (params: { q: string; limit?: number; mode?: 'all' | 'any' }) => {
    const p = new URLSearchParams({ q: params.q })
    if (params.limit != null) p.set('limit', String(params.limit))
    if (params.mode) p.set('mode', params.mode)
    return request<Record<string, unknown>>('GET', `/api/references/search?${p.toString()}`)
  },

  // 历史版本
  knowledgeRevisions: (id: string) =>
    request<unknown[]>('GET', `/api/knowledge/${encodeURIComponent(id)}/revisions`),
  rollbackKnowledge: (id: string, revisionId: string) =>
    request<Record<string, unknown>>(
      'POST',
      `/api/knowledge/${encodeURIComponent(id)}/rollback/${encodeURIComponent(revisionId)}`,
    ),

  // 题库练习（模块4）
  quizAnswer: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/quiz/answer', payload),
  wrongSet: () => request<unknown[]>('GET', '/api/quiz/wrong-set'),
  drawQuestions: (payload: { knowledgeIds: string[]; count?: number; minScoreRate?: number }) => {
    const params = new URLSearchParams()
    params.set('knowledgeIds', payload.knowledgeIds.join(','))
    if (payload.count != null) params.set('count', String(payload.count))
    // R22：难度系数 = 得分期望比例（0-1，越大越简单）
    if (payload.minScoreRate != null) params.set('minScoreRate', String(payload.minScoreRate))
    return request<unknown[]>('GET', `/api/quiz/draw?${params.toString()}`)
  },

  // 缓存区 / 草稿区（R1）
  createDraft: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/drafts', payload),
  listDrafts: (status?: 'active' | 'archived') =>
    request<unknown[]>('GET', `/api/drafts${status ? `?status=${status}` : ''}`),
  draftCount: () => request<{ active: number }>('GET', '/api/drafts/count'),
  getDraft: (id: string) =>
    request<Record<string, unknown>>('GET', `/api/drafts/${encodeURIComponent(id)}`),
  updateDraft: (id: string, patch: Record<string, unknown>) =>
    request<Record<string, unknown>>('PATCH', `/api/drafts/${encodeURIComponent(id)}`, patch),
  deleteDraft: (id: string) =>
    request<{ ok: boolean }>('DELETE', `/api/drafts/${encodeURIComponent(id)}`),
  archiveDraft: (id: string) =>
    request<Record<string, unknown>>('POST', `/api/drafts/${encodeURIComponent(id)}/archive`),
  unarchiveDraft: (id: string) =>
    request<Record<string, unknown>>('POST', `/api/drafts/${encodeURIComponent(id)}/unarchive`),
  processDraft: (id: string, payload: Record<string, unknown>) =>
    request<Record<string, unknown>>(
      'POST',
      `/api/drafts/${encodeURIComponent(id)}/process`,
      payload,
    ),
  publishDraft: (id: string, payload: Record<string, unknown>) =>
    request<Record<string, unknown>>(
      'POST',
      `/api/drafts/${encodeURIComponent(id)}/publish`,
      payload,
    ),

  // 评论区（R4）：AI 模拟学生挑刺
  comments: (targetType: 'knowledge' | 'question', targetId: string, status?: string) =>
    request<unknown[]>(
      'GET',
      `/api/comments?target_type=${targetType}&target_id=${encodeURIComponent(targetId)}${status ? `&status=${status}` : ''}`,
    ),
  commentCount: (targetType: 'knowledge' | 'question', targetId: string) =>
    request<{ open: number; total: number }>(
      'GET',
      `/api/comments/count?target_type=${targetType}&target_id=${encodeURIComponent(targetId)}`,
    ),
  addComment: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/comments', payload),
  generateComments: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/comments/generate', payload),
  updateComment: (id: string, patch: Record<string, unknown>) =>
    request<Record<string, unknown>>('PATCH', `/api/comments/${encodeURIComponent(id)}`, patch),
  deleteComment: (id: string) =>
    request<{ ok: boolean }>('DELETE', `/api/comments/${encodeURIComponent(id)}`),

  // 统一录入编排（IngestService）：prepare 只读出计划，commit 才写库
  ingestPrepare: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/ingest/prepare', payload),
  ingestCommit: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/ingest/commit', payload),
  }

  return api
}

/** 本套方法的结构（用于给调用方标注变量类型）。 */
export type Api = ReturnType<typeof createApi>

