// 模型轮换（R65）：一个模型挂住时自动切到列表里的下一个，而不是整节作废或整章等死。
//
// 起因（2026-11-10/11）：`.env` 里 CHAT/SPLIT 都配 `minimaxai/minimax-m3.1-flash`，
// 该模型连续两天「收下请求、不回包」——连 32 token 的探针都撞满 180s。同一账号下
// `nvidia/nemotron-3.5-bolt-e4b` 1.3s 就能出合法 JSON。此前只能靠人手动
// `LLM_CHAT_MODEL=...` 覆盖重跑，跑一半又超时，整章计划白做。
//
// 设计要点：
//   1. **轮换替代重试**：单次尝试给较短超时（默认 120s），失败立刻换下一个模型；
//      外层 `withTransientRetry` 只在「整条链都失败」时才再来一轮。
//   2. **记住成功者**：成功后把 preferred 挪到该模型，后续请求不再每次都先撞挂掉的首选项。
//      失败者进冷却（默认 30 分钟），期间直接跳过；冷却到期会再探一次，模型修好能自动回切。
//   3. **空正文也算失败**：推理模型（deepseek-v4.1 / lightning-30b）会把预算全花在
//      `reasoning_content` 上，返回 `content: null` 且 HTTP 200。只看 HTTP 状态会把它当成功，
//      然后 JSON 解析炸在下游。`opts.json` 时还要求正文里真的有 `{` 或 `[`。
//   4. **纯编排，不碰传输**：仍走 `chatDetailed`，代理/超时/错误码那套逻辑不重复实现。

import { chatDetailed, loadConfig, type ChatResult, type LLMConfig } from './client.js'

/** 与 ChatFn（typeof chatDetailed）同签名，测试里可替换底层传输 */
export type InvokeFn = (
  cfg: LLMConfig,
  messages: Parameters<typeof chatDetailed>[1],
  opts?: Parameters<typeof chatDetailed>[2],
) => Promise<ChatResult>

/**
 * 实测能出合法 JSON 的备胎（2026-11-11 用中等载荷扫过 NVIDIA 目录）：
 *   bolt 1.3s ／ nano-omni 5.9s ／ glm-5.3-flash 17.2s。
 * 其余候选要么 404（账号未开通）、要么超时、要么推理吃光正文。
 * 现役模型始终排第一，它恢复时会自动回到首选。
 */
export const DEFAULT_FALLBACK_MODELS = [
  'nvidia/nemotron-3.5-bolt-e4b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'z-ai/glm-5.3-flash',
] as const

/**
 * 某些模型必须带私有参数才能干活，不能指望调用方每次记得。
 *
 * `z-ai/glm-5.3-flash` 是推理模型：用项目真实的拆解载荷（2600 字教材 + 8192 tokens + JSON 模式）
 * 实测——默认档 180s 超时、`content=null`；带 `reasoning_effort:"low"` 后 103.5s 交出
 * 4984 字、4 个节点的合法 JSON。`chat_template_kwargs.enable_thinking=false` / `thinking.type=disabled`
 * 这个端点都不认，只有 `reasoning_effort` 生效（走 chatDetailed 的 extraBody 透传）。
 *
 * 单次超时也要单独放宽：103.5s 已经贴着轮换默认的 120s，长节必被误杀。
 * 240s 仍低于 undici 的 300s headersTimeout。
 */
interface ModelProfile {
  extraBody?: Record<string, unknown>
  timeoutMs?: number
}
const MODEL_PROFILES: Record<string, ModelProfile> = {
  'z-ai/glm-5.3-flash': { extraBody: { reasoning_effort: 'low' }, timeoutMs: 240_000 },
}

/** 取某个模型的私有参数（供测试与诊断） */
export function modelProfileOf(model: string): ModelProfile {
  return MODEL_PROFILES[model] ?? {}
}

/** `--models a,b` > `LLM_CHAT_MODELS` > 现役模型 + 备胎。去重后保持顺序。 */
export function resolveModelChain(explicit?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = explicit?.trim() || env.LLM_CHAT_MODELS?.trim() || ''
  // 现役模型名直接取自 env（CLI 已 loadEnvFile），不绕 loadConfig：
  // 那样测试注入的 env 会被真实的 process.env 覆盖，函数就没法单测了。
  const current = env.LLM_CHAT_MODEL?.trim() || loadConfig('CHAT').model
  const list = raw
    ? raw.split(',').map((s) => s.trim()).filter(Boolean)
    : [current, ...DEFAULT_FALLBACK_MODELS]
  return [...new Set(list.filter(Boolean))]
}

export interface RotateEvent {
  kind: 'switch' | 'exhausted'
  from: string
  to?: string
  reason: string
}

export interface RotateOptions {
  models: string[]
  /** 未给时取 loadConfig('CHAT')：provider / apiKey / baseUrl 从现役配置继承 */
  base?: LLMConfig
  /** 注入底层传输（测试替身） */
  invoke?: InvokeFn
  /** 单次尝试超时，默认 120s。别用全局 180s，否则挂住的首选项每节都拖 3 分钟 */
  timeoutMs?: number
  /** 失败模型的冷却时长，默认 30 分钟 */
  cooldownMs?: number
  now?: () => number
  onEvent?: (e: RotateEvent) => void
}

export interface RotateStats {
  attempts: number
  switches: number
  preferred: string
  byModel: Record<string, { ok: number; failed: number }>
}

export function createRotatingChat(opts: RotateOptions): {
  chat: InvokeFn
  stats: () => RotateStats
} {
  const models = opts.models.filter(Boolean)
  if (models.length === 0) throw new Error('模型轮换列表为空')
  const base = opts.base ?? loadConfig('CHAT')
  const invoke = opts.invoke ?? (chatDetailed as InvokeFn)
  const timeoutMs = opts.timeoutMs ?? 120_000
  const cooldownMs = opts.cooldownMs ?? 30 * 60_000
  const now = opts.now ?? Date.now

  const deadUntil = new Map<string, number>()
  let preferred = 0
  let attempts = 0
  let switches = 0
  const byModel: RotateStats['byModel'] = {}
  const bump = (m: string, key: 'ok' | 'failed'): void => {
    const s = byModel[m] ?? (byModel[m] = { ok: 0, failed: 0 })
    s[key]++
  }

  const chat: InvokeFn = async (_cfg, messages, callOpts = {}) => {
    /**
     * 起点：**首选仍在冷却中**才沿用 preferred（这次请求不等那个挂掉的模型）；
     * 一旦冷却到期，就重新从列表头探活——现役模型修好后能自动回切，
     * 而不是整场运行都赖在备胎上。代价只是每个冷却周期多等一次单次超时。
     */
    const start = (deadUntil.get(models[0]!) ?? 0) > now() ? preferred : 0
    /** 从 start 绕一圈，跳过冷却中的模型 */
    const order: number[] = []
    for (let k = 0; k < models.length; k++) {
      const i = (start + k) % models.length
      if ((deadUntil.get(models[i]!) ?? 0) > now()) continue
      order.push(i)
    }
    if (order.length === 0) {
      // 全在冷却：不能让一次调用直接没模型可用，清空冷却再绕一圈
      deadUntil.clear()
      for (let k = 0; k < models.length; k++) order.push((start + k) % models.length)
    }

    let lastErr: unknown = new Error('模型轮换列表里没有可用模型')
    for (let n = 0; n < order.length; n++) {
      const i = order[n]!
      const model = models[i]!
      const profile = modelProfileOf(model)
      attempts++
      try {
        const r = await invoke({ ...base, model }, messages, {
          ...callOpts,
          /**
           * 流式不套用轮换的 120s 默认与模型档的 240s：那两个值是按「非流式 290s 天花板」
           * 定的，套到流式上等于把刚放开的上限又拧回去。流式未显式给超时时留 undefined，
           * 由 client 的 `LLM_STREAM_MAX_MS`（默认 900s）决定。
           */
          timeoutMs: callOpts.stream ? callOpts.timeoutMs : (profile.timeoutMs ?? timeoutMs),
          // 视觉链路可能自带 extraBody（reasoning_effort 之类），这里是合并不是覆盖
          ...(profile.extraBody || callOpts.extraBody
            ? { extraBody: { ...(callOpts.extraBody ?? {}), ...(profile.extraBody ?? {}) } }
            : {}),
        })
        const content = r.content ?? ''
        // 推理模型交白卷时 HTTP 是 200，不查正文就会把 JSON 解析炸到下游去
        if (!content.trim()) throw new Error('返回空正文（推理模型把预算吃光了）')
        // 自然语言（导读/讲解）截断就是半截话，没法像 JSON 那样按最后一个完整节点闭合，
        // 必须换模型重来；json 模式的截断留给调用方的 json-repair 处理。
        if (r.truncated && !callOpts.json) {
          throw new Error('输出被截断（finish_reason=length），自然语言正文修不回来')
        }
        if (callOpts.json && !/[{[]/.test(content.trim())) {
          throw new Error(`json 模式下返回了非 JSON 正文（${content.slice(0, 40)}）`)
        }
        bump(model, 'ok')
        deadUntil.delete(model)
        preferred = i
        return r
      } catch (err) {
        bump(model, 'failed')
        deadUntil.set(model, now() + cooldownMs)
        lastErr = err
        const nextIdx = order[n + 1]
        if (nextIdx !== undefined) {
          switches++
          opts.onEvent?.({
            kind: 'switch',
            from: model,
            to: models[nextIdx],
            reason: String((err as Error)?.message ?? err).slice(0, 160),
          })
        }
      }
    }
    opts.onEvent?.({
      kind: 'exhausted',
      from: models[preferred]!,
      reason: String((lastErr as Error)?.message ?? lastErr).slice(0, 160),
    })
    throw lastErr
  }

  return {
    chat,
    stats: () => ({ attempts, switches, preferred: models[preferred]!, byModel: { ...byModel } }),
  }
}
