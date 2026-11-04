// 应用设置服务：embedding 后端、召回通道、判定层开关。
//
// 存储：复用既有 meta 表（key-value），零 schema 变更。配置项按域分 key 存 JSON，
// 读取时与内置默认值深度合并——这样后续加字段不会让老库读出错值。
//
// API key 的处理：允许存在库里（个人本地使用），但对外一律脱敏，只回传 hasApiKey。

import type { DB } from '../db/connection.js'
import { envApiKey } from '../llm/client.js'

/** Embedding 后端。off 表示显式关闭（检索降级为纯词法）。 */
export type EmbedBackend = 'off' | 'online' | 'local-http' | 'local-builtin'

/** 在线 embedding 服务商（均为 OpenAI 兼容接口）。 */
export type OnlineProvider = 'dashscope' | 'openai' | 'nvidia'

export interface EmbeddingSettings {
  backend: EmbedBackend
  /** 在线 API 服务商 */
  provider: OnlineProvider
  /** 在线 API 模型名 */
  model: string
  /** 本地 HTTP 服务地址（Ollama / LM Studio 等，OpenAI 兼容 /embeddings） */
  localBaseUrl: string
  /** 本地 HTTP 服务的模型名 */
  localModel: string
  /** 内置模型（transformers.js 从 HuggingFace 拉取，首次约 24MB） */
  builtinModel: string
  /** 在线 API key（留空则回退到环境变量） */
  apiKey: string
}

/** 召回通道开关。任何通道都可独立关闭——单通道不可靠，但组合起来互补。 */
export interface RecallChannels {
  /** content_hash 精确命中（拦完全重复） */
  hash: boolean
  /** 标题归一化 / 别名匹配 */
  title: boolean
  /** 词法检索（中文 bigram 倒排） */
  lexical: boolean
  /** 向量语义检索 */
  vector: boolean
  /** 标签路径匹配 */
  tag: boolean
}

export interface RecallSettings {
  channels: RecallChannels
  /** 返回候选数上限 */
  limit: number
}

export interface JudgeSettings {
  /** 是否用 LLM 做「新增 vs 补充」判定（关闭则只返回候选，由人决定） */
  enabled: boolean
}

/**
 * 侧边对话 Agent 的模型配置（R50）。
 *
 * 与 embedding 分开、也不复用 CHAT/SPLIT：对话走的是**视觉模型**
 * （用户可能直接发图），混用会出现「抽题正常、对话读不了图」的排查地狱。
 * baseUrl / apiKey 留空分别回退 provider 默认地址与该 provider 的环境变量。
 */
export interface ChatSettings {
  /** OpenAI 兼容 provider：nvidia / dashscope / openai / deepseek / anthropic / mock */
  provider: string
  model: string
  /** 自定义 baseUrl；留空 = provider 默认地址 */
  baseUrl: string
  /** API key；留空 = 该 provider 的环境变量 */
  apiKey: string
}

export interface AppSettings {
  embedding: EmbeddingSettings
  recall: RecallSettings
  judge: JudgeSettings
  chat: ChatSettings
}

/** 对外返回的设置（密钥脱敏）。 */
export interface PublicSettings {
  embedding: Omit<EmbeddingSettings, 'apiKey'> & { hasApiKey: boolean; apiKeyFromEnv: boolean }
  recall: RecallSettings
  judge: JudgeSettings
  chat: Omit<ChatSettings, 'apiKey'> & { hasApiKey: boolean; apiKeyFromEnv: boolean }
}

export interface SettingsPatch {
  embedding?: Partial<EmbeddingSettings>
  recall?: Partial<Omit<RecallSettings, 'channels'>> & { channels?: Partial<RecallChannels> }
  judge?: Partial<JudgeSettings>
  chat?: Partial<ChatSettings>
}

export const DEFAULT_SETTINGS: AppSettings = {
  embedding: {
    backend: 'online',
    provider: 'dashscope',
    model: 'text-embedding-v3',
    localBaseUrl: 'http://127.0.0.1:11434/v1',
    localModel: 'bge-m3',
    builtinModel: 'Xenova/bge-small-zh-v1.5',
    apiKey: '',
  },
  recall: {
    channels: { hash: true, title: true, lexical: true, vector: true, tag: true },
    limit: 10,
  },
  judge: { enabled: true },
  chat: {
    provider: '',
    model: '',
    baseUrl: '',
    apiKey: '',
  },
}

/** 各 provider 对应的环境变量名（与 llm/embedding.ts 保持一致）。 */
const ENV_KEY: Record<OnlineProvider, string> = {
  dashscope: 'DASHSCOPE_API_KEY',
  openai: 'OPENAI_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
}

const K_EMBEDDING = 'settings.embedding'
const K_RECALL = 'settings.recall'
const K_JUDGE = 'settings.judge'
const K_CHAT = 'settings.chat'

/**
 * 首次启动（库里还没有配置）时，从环境变量推断初始值 ——
 * 让既有 .env 配置平滑接管，不必让用户去设置页重填一遍。
 */
function seedEmbeddingFromEnv(): Partial<EmbeddingSettings> {
  const out: Partial<EmbeddingSettings> = {}
  const provider = process.env.EMBEDDING_PROVIDER as OnlineProvider | undefined
  if (provider && provider in ENV_KEY) out.provider = provider
  if (process.env.EMBEDDING_MODEL) out.model = process.env.EMBEDDING_MODEL
  return out
}

/**
 * 首次启动时从环境变量推断对话模型 —— 与视觉解析同一口径
 * （LLM_VISION_* 优先，回退 LLM_SPLIT_*），把既有 .env 平滑接管。
 */
function seedChatFromEnv(): Partial<ChatSettings> {
  const out: Partial<ChatSettings> = {}
  const provider = process.env.LLM_VISION_PROVIDER ?? process.env.LLM_SPLIT_PROVIDER
  if (provider) out.provider = provider
  if (process.env.LLM_VISION_MODEL) out.model = process.env.LLM_VISION_MODEL
  return out
}

export class SettingsService {
  constructor(private db: DB) {}

  private readRaw<T>(key: string): Partial<T> | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    if (!row) return null
    try {
      return JSON.parse(row.value) as Partial<T>
    } catch {
      // 配置损坏时回落到默认值，不让设置页整个打不开
      return null
    }
  }

  private writeRaw(key: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, JSON.stringify(value))
  }

  /** 读取完整配置（含默认值合并 + 环境变量种子）。 */
  get(): AppSettings {
    const stored = this.readRaw<EmbeddingSettings>(K_EMBEDDING)
    const embedding: EmbeddingSettings = {
      ...DEFAULT_SETTINGS.embedding,
      ...seedEmbeddingFromEnv(),
      ...(stored ?? {}),
    }
    const recallStored = this.readRaw<RecallSettings>(K_RECALL)
    const recall: RecallSettings = {
      ...DEFAULT_SETTINGS.recall,
      ...(recallStored ?? {}),
      channels: {
        ...DEFAULT_SETTINGS.recall.channels,
        ...(recallStored?.channels ?? {}),
      },
    }
    const judge: JudgeSettings = {
      ...DEFAULT_SETTINGS.judge,
      ...(this.readRaw<JudgeSettings>(K_JUDGE) ?? {}),
    }
    const chat: ChatSettings = {
      ...DEFAULT_SETTINGS.chat,
      ...seedChatFromEnv(),
      ...(this.readRaw<ChatSettings>(K_CHAT) ?? {}),
    }
    return { embedding, recall, judge, chat }
  }

  /** 局部更新（只覆盖传了的字段），返回更新后的完整配置。 */
  save(patch: SettingsPatch): AppSettings {
    const cur = this.get()
    if (patch.embedding) {
      this.writeRaw(K_EMBEDDING, { ...cur.embedding, ...patch.embedding })
    }
    if (patch.recall) {
      const { channels, ...rest } = patch.recall
      this.writeRaw(K_RECALL, {
        ...cur.recall,
        ...rest,
        channels: { ...cur.recall.channels, ...(channels ?? {}) },
      })
    }
    if (patch.judge) {
      this.writeRaw(K_JUDGE, { ...cur.judge, ...patch.judge })
    }
    if (patch.chat) {
      this.writeRaw(K_CHAT, { ...cur.chat, ...patch.chat })
    }
    return this.get()
  }

  /**
   * 当前生效的 API key：库里的优先，为空则回退环境变量。
   * 这样「.env 里配好了」和「设置页里填了」两种用法都能工作。
   */
  resolveApiKey(s: EmbeddingSettings): string {
    if (s.apiKey) return s.apiKey
    return process.env[ENV_KEY[s.provider]] ?? ''
  }

  /** 环境变量里是否已有该 provider 的 key（用于设置页提示「已从 .env 读取」）。 */
  hasEnvKey(s: EmbeddingSettings): boolean {
    return Boolean(process.env[ENV_KEY[s.provider]])
  }

  /** 对外视图：密钥只暴露「有没有」，不回传明文。 */
  publicView(): PublicSettings {
    const s = this.get()
    const { apiKey: _drop, ...embedding } = s.embedding
    const { apiKey: _dropChat, ...chat } = s.chat
    const chatEnvKey = envApiKey(s.chat.provider)
    return {
      embedding: {
        ...embedding,
        hasApiKey: Boolean(this.resolveApiKey(s.embedding)),
        apiKeyFromEnv: !s.embedding.apiKey && this.hasEnvKey(s.embedding),
      },
      recall: s.recall,
      judge: s.judge,
      chat: {
        ...chat,
        hasApiKey: Boolean(s.chat.apiKey || chatEnvKey),
        apiKeyFromEnv: !s.chat.apiKey && Boolean(chatEnvKey),
      },
    }
  }
}
