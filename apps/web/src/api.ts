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
  create: (payload: { title: string; parent_id?: string | null; content?: string }) =>
    req<Knowledge>('/api/knowledge', json('POST', payload)),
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
  updateKnowledge: (id: string, patch: { title?: string; content?: string; difficulty?: number; weight?: number; tag_ids?: string[] }) =>
    req<Knowledge>(`/api/knowledge/${encodeURIComponent(id)}`, json('PATCH', patch)),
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
}
