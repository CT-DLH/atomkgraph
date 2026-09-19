// 前端 API 客户端（薄封装，开发时经 Vite 代理到 server）

import type { Knowledge } from '@atomkgraph/shared'

export interface TreeNode {
  knowledge: Knowledge
  children: TreeNode[]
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
    req<{ knowledge: Knowledge; relations: unknown[]; tags: unknown[] }>(
      `/api/knowledge/${encodeURIComponent(id)}`,
    ),
  answer: (id: string, grade: number) =>
    req<{ mastery: { score: number; status: string }; sm2: { interval_days: number } }>(
      `/api/knowledge/${encodeURIComponent(id)}/answer`,
      json('POST', { grade }),
    ),
  importKnowledge: (payload: { text: string; parent_id?: string | null; tag_ids?: string[] }) =>
    req<{ roots: Knowledge[]; created: number; totalNodes: number }>('/api/import', json('POST', payload)),
  progress: () => req<Record<string, number>>('/api/progress'),
  weakPoints: () => req<Array<{ knowledge_id: string; title: string; score: number }>>('/api/weak-points'),
  remove: (id: string) => req<{ ok: boolean }>(`/api/knowledge/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}
