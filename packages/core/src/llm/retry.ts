// 瞬时故障重试（R41）
//
// 来源：70 份卷子的压力测试里，抽题阶段会随机遇到 `请求失败：fetch failed` 和
// `请求超过 180000ms 没有响应`。一次就放弃的后果是——一份卷子的视觉 OCR（几分钟）白跑，
// 整批抽题作废，重跑又要从头再来。
//
// 只重试**瞬时**问题：网络抖动、超时、服务端 5xx / 429。
// 模型 400/404/鉴权失败这类**确定性**错误一次就放弃——重试只会让「配置错了」变成「卡了两次才报错」。

const TRANSIENT_HTTP = /^5\d\d$|^429$/

/**
 * 各类瞬时故障最多尝试几次（含第一次）。
 *
 * 网络抖动给 5 次的理由来自实测：上游会整段断几分钟（连续 12 次探测全 `fetch failed`），
 * 但更多时候是几十秒的抖一下。40 多秒的等待够熬过抖动，又不至于在真断线时空转。
 *
 * 超时只给 2 次：一次 180s，多等一次就已经是好几分钟，再加只会让单块卡到无法忍受。
 */
export const RETRY_ATTEMPTS = { network: 5, server: 4, timeout: 2 } as const

/** 各类瞬时故障的退避基数，实际间隔 = base × 2^(n-1)。 */
export const RETRY_BASE_MS = { network: 3000, server: 2000, timeout: 1000 } as const

/**
 * 判断这个错误值不值得重试。
 * 返回 null = 确定性失败，重试也没用。
 */
export function classifyTransient(e: unknown): 'network' | 'timeout' | 'server' | null {
  if (!(e instanceof Error)) return null
  const code = (e as { code?: unknown }).code
  const status = (e as { status?: unknown }).status

  if (code === 'LLM_TIMEOUT') return 'timeout'
  if (typeof status === 'number' && TRANSIENT_HTTP.test(String(status))) return 'server'
  if (code === 'LLM_REQUEST_FAILED') {
    // 有状态码时上面已经判过了；走到这里的是 fetch 层面的失败（DNS/连接被重置/断网）
    if (typeof status === 'number') return null
    return 'network'
  }
  if (/fetch failed|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network/i.test(e.message)) return 'network'
  if (/timed ?out|timeout/i.test(e.message)) return 'timeout'
  return null
}

export interface RetryOptions {
  /** 总共最多尝试几次（含第一次）。不传则按故障类型取 RETRY_ATTEMPTS */
  attempts?: number
  /** 退避基数，实际间隔 = base × 2^(n-1)。不传则按故障类型取 RETRY_BASE_MS */
  baseDelayMs?: number
  /** 每次重试前的回调（打日志用） */
  onRetry?: (info: { attempt: number; kind: string; error: unknown; delayMs: number }) => void
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * 带退避的重试。所有尝试都失败时抛**最后一次**的错误（保留真实原因，不要抛「重试失败」这种空壳）。
 */
export async function withTransientRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  let lastErr: unknown
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      const kind = classifyTransient(e)
      if (!kind) throw e
      lastErr = e
      const max = opts.attempts ?? RETRY_ATTEMPTS[kind]
      if (attempt >= max) throw e
      const delayMs = (opts.baseDelayMs ?? RETRY_BASE_MS[kind]) * 2 ** (attempt - 1)
      opts.onRetry?.({ attempt, kind, error: e, delayMs })
      await sleep(delayMs)
    }
  }
}
