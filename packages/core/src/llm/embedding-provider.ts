// 可运行时切换的 embedding 后端。
//
// 三类后端，同一接口：
//   online        —— 在线 API（dashscope / openai / nvidia，均 OpenAI 兼容）
//   local-http    —— 本地模型服务（Ollama / LM Studio / Xinference，OpenAI 兼容 /embeddings）
//   local-builtin —— 进程内推理（transformers.js + ONNX），首次拉模型后完全离线
//
// 定位不变：embedding 只是**召回**手段之一，不是判定依据。任后端不可用时
// 一律优雅降级（抛错由上层捕获），不影响知识点读写。

import { embedText, embedTexts } from './embedding.js'
import type { EmbeddingSettings } from '../services/settings-service.js'

export type EmbedRole = 'query' | 'passage'

export interface ProbeResult {
  ok: boolean
  /** 探测得到的向量维度 */
  dim?: number
  /** 耗时（毫秒） */
  ms?: number
  error?: string
}

export interface Embedder {
  readonly backend: EmbeddingSettings['backend']
  readonly label: string
  embed(text: string, role?: EmbedRole): Promise<number[]>
  embedBatch(texts: string[], role?: EmbedRole): Promise<number[][]>
  /** 连通性探测：设置页「测试」按钮用。 */
  probe(): Promise<ProbeResult>
}

/** 关闭态：任何调用都失败，调用方据此走降级路径。 */
export class OffEmbedder implements Embedder {
  readonly backend = 'off' as const
  readonly label = '已关闭'
  private fail(): never {
    throw new Error('embedding 已关闭（设置页可启用）')
  }
  embed(): Promise<number[]> {
    this.fail()
  }
  embedBatch(): Promise<number[][]> {
    this.fail()
  }
  async probe(): Promise<ProbeResult> {
    return { ok: false, error: 'embedding 已关闭' }
  }
}

/** 在线 API 后端。apiKey 为空时调用即失败，由上层降级。 */
export class OnlineEmbedder implements Embedder {
  readonly backend = 'online' as const
  readonly label: string
  constructor(
    private cfg: { provider: string; model: string; apiKey: string },
    private baseUrl?: string,
  ) {
    this.label = `${cfg.provider} / ${cfg.model}`
  }
  async embed(text: string, role: EmbedRole = 'passage'): Promise<number[]> {
    if (!this.cfg.apiKey) throw new Error(`未配置 ${this.cfg.provider} 的 API key`)
    return embedText(
      {
        provider: this.cfg.provider as never,
        model: this.cfg.model,
        apiKey: this.cfg.apiKey,
        baseUrl: this.baseUrl,
      },
      text,
      role,
    )
  }
  async embedBatch(texts: string[], role: EmbedRole = 'passage'): Promise<number[][]> {
    if (!this.cfg.apiKey) throw new Error(`未配置 ${this.cfg.provider} 的 API key`)
    return embedTexts(
      {
        provider: this.cfg.provider as never,
        model: this.cfg.model,
        apiKey: this.cfg.apiKey,
        baseUrl: this.baseUrl,
      },
      texts,
      role,
    )
  }
  async probe(): Promise<ProbeResult> {
    const t0 = Date.now()
    try {
      const v = await this.embed('连通性测试', 'query')
      return { ok: true, dim: v.length, ms: Date.now() - t0 }
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, error: (e as Error).message }
    }
  }
}

/**
 * 本地 HTTP 服务后端（Ollama / LM Studio / Xinference 等）。
 * 走 OpenAI 兼容的 POST {baseUrl}/embeddings，多数本地服务端都实现了它。
 */
export class LocalHttpEmbedder implements Embedder {
  readonly backend = 'local-http' as const
  readonly label: string
  constructor(
    private baseUrl: string,
    private model: string,
  ) {
    this.label = `${model} @ ${baseUrl}`
  }

  private url(): string {
    return `${this.baseUrl.replace(/\/+$/, '')}/embeddings`
  }

  private async post(input: string | string[]): Promise<number[][]> {
    const res = await fetch(this.url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, input }),
    })
    if (!res.ok) throw new Error(`本地 embedding 服务 ${res.status}: ${await res.text()}`)
    const data = (await res.json()) as { data?: Array<{ embedding: number[] }> }
    const vecs = (data.data ?? []).map((d) => d.embedding)
    if (vecs.length === 0) throw new Error('本地 embedding 服务返回为空')
    return vecs
  }

  async embed(text: string): Promise<number[]> {
    const [v] = await this.post(text)
    return v ?? []
  }
  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    return this.post(texts)
  }
  async probe(): Promise<ProbeResult> {
    const t0 = Date.now()
    try {
      const v = await this.embed('连通性测试')
      return { ok: true, dim: v.length, ms: Date.now() - t0 }
    } catch (e) {
      return {
        ok: false,
        ms: Date.now() - t0,
        error: `${(e as Error).message}（本地服务是否已启动？）`,
      }
    }
  }
}

/** transformers.js 的最小可用形态（避免为可选依赖强绑类型）。 */
interface FeatureExtractor {
  (texts: string[], opts: { pooling: string; normalize: boolean }): Promise<{
    data: Float32Array | number[]
    dims: number[]
  }>
}
interface TransformersModule {
  pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<FeatureExtractor>
  env: { cacheDir?: string; allowLocalModels?: boolean }
}

/**
 * 进程内推理后端。模型只加载一次并常驻（加载慢、推理快）。
 *
 * 依赖 `@huggingface/transformers` 用**动态 import** 加载：未安装时给出可执行的
 * 安装指引，而不是让整个服务起不来 —— 这正是「可选启用」的关键。
 */
export class BuiltinEmbedder implements Embedder {
  readonly backend = 'local-builtin' as const
  readonly label: string
  private static cache: { model: string; extractor: FeatureExtractor } | null = null
  private static loading: Promise<FeatureExtractor> | null = null

  constructor(private model: string) {
    this.label = `${model}（内置）`
  }

  private static async load(model: string): Promise<FeatureExtractor> {
    if (BuiltinEmbedder.cache?.model === model) return BuiltinEmbedder.cache.extractor
    if (BuiltinEmbedder.loading) return BuiltinEmbedder.loading
    BuiltinEmbedder.loading = (async () => {
      let mod: TransformersModule
      try {
        // 变量形式：不在编译期解析，未安装也能通过类型检查
        const pkg = '@huggingface/transformers'
        mod = (await import(pkg)) as unknown as TransformersModule
      } catch {
        throw new Error(
          '未安装内置推理依赖。请执行：pnpm --filter @atomkgraph/core add @huggingface/transformers',
        )
      }
      if (process.env.AKG_MODEL_CACHE_DIR) {
        mod.env.cacheDir = process.env.AKG_MODEL_CACHE_DIR
      }
      // 首次会从 HuggingFace 拉取量化模型（约 24MB），之后走本地缓存
      const extractor = await mod.pipeline('feature-extraction', model, { dtype: 'q8' })
      BuiltinEmbedder.cache = { model, extractor }
      return extractor
    })().finally(() => {
      BuiltinEmbedder.loading = null
    })
    return BuiltinEmbedder.loading
  }

  private async run(texts: string[]): Promise<number[][]> {
    const ex = await BuiltinEmbedder.load(this.model)
    // bge 系列用 cls pooling + 归一化，归一化后余弦相似度退化为点积
    const out = await ex(texts, { pooling: 'cls', normalize: true })
    const dim = out.dims[out.dims.length - 1] ?? 0
    const flat = Array.from(out.data)
    const vecs: number[][] = []
    for (let i = 0; i < texts.length; i++) vecs.push(flat.slice(i * dim, (i + 1) * dim))
    return vecs
  }

  async embed(text: string): Promise<number[]> {
    const [v] = await this.run([text])
    return v ?? []
  }
  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    return this.run(texts)
  }
  async probe(): Promise<ProbeResult> {
    const t0 = Date.now()
    try {
      const v = await this.embed('连通性测试')
      return { ok: true, dim: v.length, ms: Date.now() - t0 }
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, error: (e as Error).message }
    }
  }
}

/** 各在线 provider 的默认 baseUrl。 */
const ONLINE_BASE: Record<string, string> = {
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  openai: 'https://api.openai.com/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
}

/** 按设置构造后端实例。apiKey 由调用方解析好传入（库里优先、环境变量兜底）。 */
export function createEmbedder(s: EmbeddingSettings, apiKey: string): Embedder {
  switch (s.backend) {
    case 'off':
      return new OffEmbedder()
    case 'local-http':
      return new LocalHttpEmbedder(s.localBaseUrl, s.localModel)
    case 'local-builtin':
      return new BuiltinEmbedder(s.builtinModel)
    case 'online':
    default:
      return new OnlineEmbedder(
        { provider: s.provider, model: s.model, apiKey },
        ONLINE_BASE[s.provider],
      )
  }
}
