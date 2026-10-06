// AtomKGraph HTTP API 薄客户端
// 架构约定：MCP 不直连数据库，全部经 HTTP API 调 server，
// 保证 SQLite 只有 server 一个写入进程。

const BASE = process.env.AKG_API_BASE ?? 'http://127.0.0.1:3939'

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

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const data = text ? JSON.parse(text) : null
  if (!res.ok) {
    throw new ApiError(res.status, (data && data.error) || `HTTP ${res.status}`)
  }
  return data as T
}

export const api = {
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
  knowledgeDetail: (id: string) =>
    request<Record<string, unknown>>('GET', `/api/knowledge/${encodeURIComponent(id)}`),
  knowledgePath: (id: string) =>
    request<unknown[]>('GET', `/api/knowledge/${encodeURIComponent(id)}/path`),
  updateKnowledge: (id: string, patch: Record<string, unknown>) =>
    request<Record<string, unknown>>('PATCH', `/api/knowledge/${encodeURIComponent(id)}`, patch),
  deleteKnowledge: (id: string) =>
    request<{ ok: boolean }>('DELETE', `/api/knowledge/${encodeURIComponent(id)}`),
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
  createQuestion: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/questions', payload),
  listQuestions: () => request<unknown[]>('GET', '/api/questions'),
  questionsByKnowledge: (id: string) =>
    request<unknown[]>('GET', `/api/knowledge/${encodeURIComponent(id)}/questions`),

  // 关系
  createRelation: (payload: Record<string, unknown>) =>
    request<Record<string, unknown>>('POST', '/api/relations', payload),
  relationsByKnowledge: (id: string) =>
    request<unknown[]>('GET', `/api/knowledge/${encodeURIComponent(id)}/relations`),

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
  drawQuestions: (payload: { knowledgeIds: string[]; count?: number; maxDifficulty?: number }) => {
    const params = new URLSearchParams()
    params.set('knowledgeIds', payload.knowledgeIds.join(','))
    if (payload.count != null) params.set('count', String(payload.count))
    if (payload.maxDifficulty != null) params.set('maxDifficulty', String(payload.maxDifficulty))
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
}

export type Api = typeof api
