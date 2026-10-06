// 前端 API 客户端（薄封装，开发时经 Vite 代理到 server）

import type { Knowledge, Tag, Draft, DraftProcessResult, Comment, CommentGenerationResult, CommentTargetType } from '@atomkgraph/shared'

export interface TreeNode {
  knowledge: Knowledge
  children: TreeNode[]
}

export interface TagTreeNode extends Tag {
  children: TagTreeNode[]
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

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init)
  if (!res.ok) {
    const body = await res.text()
    let msg = `HTTP ${res.status}`
    try {
      msg = (JSON.parse(body) as { error?: string }).error ?? msg
    } catch {
      /* 保持默认消息 */
    }
    throw new Error(msg)
  }
  return (await res.json()) as T
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export const api = {
  tree: (rootId?: string) =>
    req<TreeNode[]>(`/api/knowledge/tree${rootId ? `?rootId=${encodeURIComponent(rootId)}` : ''}`),
  create: (payload: {
    title: string
    parent_id?: string | null
    content?: string
    tag_ids?: string[]
    /** R10：存为未归档的孤立点（渐进式建树，不必决定父节点）。 */
    is_orphan?: boolean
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
  questionsByKnowledge: (id: string) =>
    req<Array<{ question_id: string; type: string; content: string; options: string[]; answer: string; analysis: string; difficulty: number; diagnosis_hint: string; pitfall: string; relate_knowledge_ids: string[]; source: string }>>(
      `/api/knowledge/${encodeURIComponent(id)}/questions`,
    ),
  quizAnswer: (questionId: string, answer: string) =>
    req<{ autoGradable: boolean; correct: boolean | null; expected: string; got: string; question_id: string; feedback: { mastery: { score: number; status: string } } | null }>(
      '/api/quiz/answer',
      json('POST', { question_id: questionId, answer }),
    ),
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
    },
  ) => req<Knowledge>(`/api/knowledge/${encodeURIComponent(id)}`, json('PATCH', patch)),
  updateQuestion: (id: string, patch: { content?: string; options?: string[]; answer?: string; analysis?: string; difficulty?: number; diagnosis_hint?: string; pitfall?: string }) =>
    req<unknown>(`/api/questions/${encodeURIComponent(id)}`, json('PATCH', patch)),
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
  remove: (id: string) => req<{ ok: boolean }>(`/api/knowledge/${encodeURIComponent(id)}`, { method: 'DELETE' }),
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
  processDraft: (id: string, payload?: { parent_id?: string | null; tag_ids?: string[] }) =>
    req<{ draft: Draft; result: DraftProcessResult }>(
      `/api/drafts/${encodeURIComponent(id)}/process`,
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

export interface PublicSettings {
  embedding: PublicEmbeddingSettings
  recall: { channels: Record<RecallChannelName, boolean>; limit: number }
  judge: { enabled: boolean }
}

export interface SettingsPatch {
  embedding?: Partial<Omit<PublicEmbeddingSettings, 'hasApiKey' | 'apiKeyFromEnv'> & { apiKey: string }>
  recall?: { channels?: Partial<Record<RecallChannelName, boolean>>; limit?: number }
  judge?: { enabled?: boolean }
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
