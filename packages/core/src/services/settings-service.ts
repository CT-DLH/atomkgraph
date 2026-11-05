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
 * 侧边对话 Agent 的**一套**模型配置（R50 引入，R62 改为多档）。
 *
 * 与 embedding 分开、也不复用 CHAT/SPLIT：对话走的是**视觉模型**
 * （用户可能直接发图），混用会出现「抽题正常、对话读不了图」的排查地狱。
 * baseUrl / apiKey 留空分别回退 provider 默认地址与该 provider 的环境变量。
 */
export interface ChatProfile {
  /** 档位 id，前端生成；同一份配置内唯一 */
  id: string
  /** 用户可读的档位名（如「快问快答」「能看图」）；留空则界面按 provider/model 显示 */
  name: string
  /** OpenAI 兼容 provider：nvidia / dashscope / openai / deepseek / anthropic / mock */
  provider: string
  model: string
  /** 自定义 baseUrl；留空 = provider 默认地址 */
  baseUrl: string
  /** API key；留空 = 该 provider 的环境变量 */
  apiKey: string
}

/**
 * 侧边对话模型配置：**多档 + 一个启用的**（R62）。
 *
 * 为什么不是单档：R61 实测同一账号下有 12 个模型能用，但特长互斥——
 * `bolt-e4b` 抽题快、`glm-5.3-flash` 转写字数多、`laguna` 抽题最快却会在
 * 长文本上吐坏 JSON。只留一个位置，用户每次换场景都得手打一遍 model 名，
 * 而且**改完就没有退路**（旧值被覆盖，想换回去只能凭记忆重填）。
 *
 * 多档把「试验」变成可逆操作，也让「哪个能用」这件事留在界面上而不是记忆里。
 */
export interface ChatSettings {
  profiles: ChatProfile[]
  /** 当前启用档的 id；不指向任何档时按第一个生效（见 activeChatProfile） */
  activeId: string
}

export interface AppSettings {
  embedding: EmbeddingSettings
  recall: RecallSettings
  judge: JudgeSettings
  chat: ChatSettings
}

/** 对外返回的单个档位（密钥脱敏）。 */
export interface PublicChatProfile extends Omit<ChatProfile, 'apiKey'> {
  hasApiKey: boolean
  apiKeyFromEnv: boolean
}

/** 对外返回的设置（密钥脱敏）。 */
export interface PublicSettings {
  embedding: Omit<EmbeddingSettings, 'apiKey'> & { hasApiKey: boolean; apiKeyFromEnv: boolean }
  recall: RecallSettings
  judge: JudgeSettings
  chat: { profiles: PublicChatProfile[]; activeId: string }
}

export interface SettingsPatch {
  embedding?: Partial<EmbeddingSettings>
  recall?: Partial<Omit<RecallSettings, 'channels'>> & { channels?: Partial<RecallChannels> }
  judge?: Partial<JudgeSettings>
  /**
   * 对话档位。**传 `profiles` 即是全量替换**（前端持完整列表，删除档位才可能实现）。
   * 每档的 `apiKey` 留空 = 保留该 id 已存的密钥——前端拿不到明文，
   * 不能要求它把密钥回传一遍，否则「改个模型名」就会把 key 清掉。
   */
  chat?: {
    profiles?: Array<Partial<ChatProfile> & { id: string }>
    activeId?: string
  }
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
  chat: { profiles: [], activeId: '' },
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
 * 首次启动时从环境变量推断对话档位 —— 与视觉解析同一口径
 * （LLM_VISION_* 优先，回退 LLM_SPLIT_*），把既有 .env 平滑接管。
 */
function seedChatFromEnv(): ChatProfile | null {
  const provider = process.env.LLM_VISION_PROVIDER ?? process.env.LLM_SPLIT_PROVIDER
  const model = process.env.LLM_VISION_MODEL
  if (!provider && !model) return null
  return {
    id: 'env',
    name: '默认（来自 .env）',
    provider: provider ?? '',
    model: model ?? '',
    baseUrl: '',
    apiKey: '',
  }
}

/** 生成一个不与现有档位冲突的 id。 */
function nextProfileId(used: Set<string>): string {
  for (let i = 1; ; i++) {
    const id = `p${i}`
    if (!used.has(id)) return id
  }
}

/**
 * 把存的对话配置归一成 `{ profiles, activeId }`。
 *
 * 要处理的三种历史形态：
 *   1. R62 之后的新形态 —— 直接用；
 *   2. **R50 的单档形态** `{provider, model, baseUrl, apiKey}` —— 转成一个档位。
 *      不转的话，老库里配好的模型会在升级后**静默消失**（用户看到空列表，
 *      以为配置丢了），而对话会回落到 mock 或某个意外的默认值；
 *   3. `.env` 种子 —— 只在完全没有档位时用，避免覆盖用户已存的配置。
 */
function normalizeChat(raw: unknown, fromEnv: ChatProfile | null): ChatSettings {
  const obj = (raw ?? {}) as Record<string, unknown>

  // 形态 2：单档旧结构
  if (!Array.isArray(obj.profiles) && (obj.provider || obj.model)) {
    const legacy: ChatProfile = {
      id: 'p1',
      name: '默认',
      provider: String(obj.provider ?? ''),
      model: String(obj.model ?? ''),
      baseUrl: String(obj.baseUrl ?? ''),
      apiKey: String(obj.apiKey ?? ''),
    }
    return { profiles: [legacy], activeId: 'p1' }
  }

  const list = Array.isArray(obj.profiles) ? obj.profiles : []
  const used = new Set<string>()
  const profiles: ChatProfile[] = list.map((p) => {
    const one = (p ?? {}) as Record<string, unknown>
    let id = String(one.id ?? '').trim()
    // id 缺失或重复都要修：id 是「哪档启用」的唯一依据，重复会让启用指向歧义
    if (!id || used.has(id)) id = nextProfileId(used)
    used.add(id)
    return {
      id,
      name: String(one.name ?? ''),
      provider: String(one.provider ?? ''),
      model: String(one.model ?? ''),
      baseUrl: String(one.baseUrl ?? ''),
      apiKey: String(one.apiKey ?? ''),
    }
  })

  if (profiles.length === 0 && fromEnv) return { profiles: [fromEnv], activeId: fromEnv.id }

  const activeId = String(obj.activeId ?? '')
  // 启用 id 失效（被删 / 从没设过）时回落到第一个，而不是让对话拿到空配置
  const ok = profiles.some((p) => p.id === activeId)
  return { profiles, activeId: ok ? activeId : (profiles[0]?.id ?? '') }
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
    const chat = normalizeChat(this.readRaw<unknown>(K_CHAT), seedChatFromEnv())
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
      const next: ChatSettings = { ...cur.chat }
      if (patch.chat.profiles) {
        const byId = new Map(cur.chat.profiles.map((p) => [p.id, p]))
        next.profiles = patch.chat.profiles.map((p) => {
          const prev = byId.get(p.id)
          return {
            id: p.id,
            name: p.name ?? prev?.name ?? '',
            provider: p.provider ?? prev?.provider ?? '',
            model: p.model ?? prev?.model ?? '',
            baseUrl: p.baseUrl ?? prev?.baseUrl ?? '',
            // 密钥留空 = 沿用旧值。前端拿不到明文，清空语义只能靠显式 null 之外的方式表达，
            // 这里选择「留空即保留」，与新档位（prev 不存在）自然为空一致。
            apiKey: p.apiKey ? p.apiKey : (prev?.apiKey ?? ''),
          }
        })
      }
      if (patch.chat.activeId !== undefined) next.activeId = patch.chat.activeId
      // 归一一次：保证 activeId 始终指向存在的档位（删掉当前启用档时自动落到第一个）
      this.writeRaw(K_CHAT, normalizeChat(next, null))
    }
    return this.get()
  }

  /**
   * 当前启用的对话档位。启用 id 失效时回落到第一个；
   * 一个都没有则返回 null（调用方据此决定回退到 mock 还是报错）。
   */
  activeChatProfile(s: AppSettings = this.get()): ChatProfile | null {
    const { profiles, activeId } = s.chat
    return profiles.find((p) => p.id === activeId) ?? profiles[0] ?? null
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
    return {
      embedding: {
        ...embedding,
        hasApiKey: Boolean(this.resolveApiKey(s.embedding)),
        apiKeyFromEnv: !s.embedding.apiKey && this.hasEnvKey(s.embedding),
      },
      recall: s.recall,
      judge: s.judge,
      chat: {
        activeId: s.chat.activeId,
        profiles: s.chat.profiles.map((p) => {
          const { apiKey: _dropKey, ...rest } = p
          const envKey = envApiKey(p.provider)
          return {
            ...rest,
            hasApiKey: Boolean(p.apiKey || envKey),
            apiKeyFromEnv: !p.apiKey && Boolean(envKey),
          }
        }),
      },
    }
  }
}
