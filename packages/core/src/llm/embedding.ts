// Embedding 客户端（计划书 8A-②）：在线 API 提供向量。
// 支持 dashscope / openai / nvidia（均 OpenAI 兼容接口）。无 key 时抛错——向量检索优雅降级。

import type { EmbeddingFn } from '../services/search-service.js'

export interface EmbeddingConfig {
  provider: 'dashscope' | 'openai' | 'nvidia' | 'mock'
  model: string
  apiKey: string
  baseUrl?: string
}

const DEFAULT_BASE: Record<string, string> = {
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  openai: 'https://api.openai.com/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
}

const KEY_MAP: Record<string, string> = {
  dashscope: 'DASHSCOPE_API_KEY',
  openai: 'OPENAI_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  mock: '',
}

/** 从环境变量加载 embedding 配置。 */
export function loadEmbeddingConfig(): EmbeddingConfig {
  const provider = (process.env.EMBEDDING_PROVIDER ?? 'mock') as EmbeddingConfig['provider']
  const model = process.env.EMBEDDING_MODEL ?? 'mock-model'
  const apiKey = process.env[KEY_MAP[provider] ?? ''] ?? ''
  return { provider, model, apiKey, baseUrl: DEFAULT_BASE[provider] }
}

/**
 * 调在线 API 取单条文本的 embedding 向量（OpenAI 兼容 /embeddings）。
 * role 区分查询/文档：部分模型（如 NVIDIA nemotron-embed）需要 input_type 才能正确区分，
 * 否则查询与文档向量区分度极低（实测距离差仅 0.07 vs 0.33）。
 */
export async function embedText(
  cfg: EmbeddingConfig,
  text: string,
  role: 'query' | 'passage' = 'passage',
): Promise<number[]> {
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    throw new Error('未配置 embedding API key（EMBEDDING_PROVIDER / *_API_KEY）')
  }
  const body: Record<string, unknown> = { model: cfg.model, input: text }
  if (cfg.provider === 'nvidia') body.input_type = role
  const res = await fetch(`${cfg.baseUrl}/embeddings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`Embedding ${res.status}: ${await res.text()}`)
  const data = (await res.json()) as { data: Array<{ embedding: number[] }> }
  const vec = data.data[0]?.embedding
  if (!vec) throw new Error('Embedding 返回为空')
  return vec
}

/** 构造可用于 SearchService 的 EmbeddingFn（保留 role 透传）。 */
export function createEmbeddingFn(cfg?: EmbeddingConfig): EmbeddingFn {
  const conf = cfg ?? loadEmbeddingConfig()
  return (text: string, role?: 'query' | 'passage') => embedText(conf, text, role)
}
