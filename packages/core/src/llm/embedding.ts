// Embedding 客户端（计划书 8A-②）：在线 API 提供向量。
// 支持 dashscope / openai / nvidia（均 OpenAI 兼容接口）。无 key 时抛错——向量检索优雅降级。

import type { EmbeddingFn, EmbeddingBatchFn } from '../services/search-service.js'
import { classifyTransient } from './retry.js'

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
  // 走批量入口而不是自己拼一次 fetch：超时、重试、拆批都在那边，别再漏一遍
  // （这条链路曾经没有超时，端点「收下不回包」时整个搜索请求跟着卡死）
  const [vec] = await embedTexts(cfg, [text], role)
  if (!vec) throw new Error('Embedding 返回为空')
  return vec
}

/**
 * 单次请求最多几条文本。
 *
 * **不是「越大越快」**：nvidia 的 `/embeddings` 上限就是 256 条，超了直接 400
 * （`input count 343 exceeds maximum allowed batch size`）。2026-11-10 拿整棵
 * 343 个节点的子树跑语义查重，就是被这一条打回、静默降级成「跳过语义层」。
 * 取 128 而不是 256：给 dashscope/openai 这类实现留余量，单体请求也更不容易超时。
 */
const MAX_INPUTS_PER_REQUEST = 128

/**
 * 单次请求的超时（毫秒）。
 *
 * **不设超时会永久卡死**：2026-11-10 夜里 `/embeddings` 开始「收下请求、不回包」，
 * 而这里的 `fetch` 当时没有任何超时——整条知识录入流水线卡在向量化那一步 21 分钟没有一行输出，
 * 也没有报错，看着像死机。聊天请求一直有 180s 上限，嵌入这条链路漏了。
 *
 * 默认 180s：实测 91 条中文（31KB）要 62s、128 条约 90~120s。
 * 一开始设成 90s，结果全章 343 个节点的向量化第一批就被误杀，语义层静默降级，
 * 112 个「新建」里混进一批本该认领的旧节点。宁可给足余量，也不能让增强层悄悄失效。
 * 上限压到 290s 是因为 Node 内置 fetch 的 headersTimeout 是 300s，设更大没有意义。
 */
const EMBED_TIMEOUT_MS = Math.min(
  Number(process.env.EMBEDDING_TIMEOUT_MS ?? 180_000) || 180_000,
  290_000,
)

/**
 * 拆到几条就不再拆。
 *
 * 再小还超时，说明是端点整体不可用（或某一条文本本身有毒），拆下去只是把等待乘下去。
 * 取 4：`vecText()` 一条也就几百字，4 条的请求量级已经不可能被服务端「按批量」拒掉。
 */
const MIN_SPLIT_INPUTS = 4

/**
 * 一批文本向量化的**总**预算（毫秒）。
 *
 * 二分重试把「一次卡死」变成「多等几轮」，没有总闸就会在最坏情况下一直拆下去。
 * 420s 的来历：一次整批超时（180s）+ 两半各留 120s，正好够走完**一级**拆分；
 * 一级还救不回来，基本可以判定端点这段时间不可用，早点降级比继续等有用。
 */
const EMBED_BUDGET_MS = Math.min(
  Number(process.env.EMBEDDING_BUDGET_MS ?? 420_000) || 420_000,
  600_000,
)

/**
 * 批量取多段文本的 embedding（OpenAI 兼容 /embeddings 的 input 数组形态）。
 * NVIDIA / OpenAI / dashscope 均支持一次请求传入多段文本，返回顺序与输入一致。
 *
 * 入参多少条都行：超过 `MAX_INPUTS_PER_REQUEST` 会**自动分批**再拼接，
 * 调用方不必知道各家 API 的批量上限。
 *
 * @param onNotice 需要留痕的降级/重试信息（例如「整批超时，拆成两半重试」）。
 *   只是进度日志的兄弟：不出错也要能看见，所以不走异常。
 */
export interface EmbedRuntimeOptions {
  /** 单次请求超时（默认 EMBED_TIMEOUT_MS）；测试用短值验证中断恢复 */
  timeoutMs?: number
  /** 整批总预算（默认 EMBED_BUDGET_MS） */
  budgetMs?: number
  /** 注入 fetch（测试用 mock 模拟断网/body 卡住；生产不传走全局 fetch） */
  fetchImpl?: typeof fetch
}

export async function embedTexts(
  cfg: EmbeddingConfig,
  texts: string[],
  role: 'query' | 'passage' = 'passage',
  onProgress?: (done: number, total: number) => void,
  onNotice?: (msg: string) => void,
  runtime: EmbedRuntimeOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) return []
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    throw new Error('未配置 embedding API key（EMBEDDING_PROVIDER / *_API_KEY）')
  }
  /**
   * 空文本必须在这里换掉，否则整批 400。
   *
   * 服务端对空串直接报 `input[97] must not be blank` **并拒绝整批**——
   * 一条空串能让 128 条的向量化全灭，语义查重和增量比对随之静默降级：
   * 计划里凭空多出一批本该合并的「新建」，而且日志只有一行 400，很容易忽略。
   *
   * 实测第 2 章入库时 126 个新建全走了这条路径。
   *
   * 换成占位符而不是丢掉：**位置必须和调用方一一对应**（返回值按 index 使用），
   * 抽掉会让后面所有向量错位。占位符的向量没有语义价值，但不会污染检索——
   * 空正文的节点本来也检索不出什么。
   */
  const BLANK = '（空）'
  const safe = texts.map((t) => (t && t.trim() ? t : BLANK))
  const blankCount = safe.reduce((s, t) => s + (t === BLANK ? 1 : 0), 0)

  const timeoutMs = runtime.timeoutMs ?? EMBED_TIMEOUT_MS
  const deadline = Date.now() + (runtime.budgetMs ?? EMBED_BUDGET_MS)
  const out: number[][] = []
  for (let i = 0; i < safe.length; i += MAX_INPUTS_PER_REQUEST) {
    const part = safe.slice(i, i + MAX_INPUTS_PER_REQUEST)
    out.push(...(await embedChunk(cfg, part, role, deadline, onNotice, 1, timeoutMs, runtime.fetchImpl)))
    onProgress?.(Math.min(i + MAX_INPUTS_PER_REQUEST, safe.length), safe.length)
  }
  if (blankCount) {
    onNotice?.(`${blankCount} 条正文为空，已用占位符向量化（不参与语义匹配）`)
  }
  return out
}

/**
 * 一批（≤128 条）向量化：超时就**二分再试**。
 *
 * 为什么不是「同一批再试一次」：nvidia 的 `/embeddings` 隔几天就会出现「收下请求、不回包」，
 * 同尺寸重试大概率再等一个完整超时（180s×2），而拆成两半往往 2 秒就回来了——实测
 * 2026-11-14 凌晨连续三次整章导入都卡在这一步，语义层静默降级（`向量化 84/84` 之后没下文），
 * 计划里凭空多出 40+ 个本该合并的「新建」。
 *
 * 非超时的瞬时故障（断网 / 5xx / 429）仍旧按原尺寸退避重试：拆批解决不了它们。
 */
async function embedChunk(
  cfg: EmbeddingConfig,
  texts: string[],
  role: 'query' | 'passage',
  deadline: number,
  onNotice?: (msg: string) => void,
  attempt = 1,
  timeoutMs = EMBED_TIMEOUT_MS,
  fetchImpl?: typeof fetch,
): Promise<number[][]> {
  const left = Math.min(timeoutMs, deadline - Date.now())
  if (left <= 0) {
    throw new Error(
      `Embedding timeout：总预算已用完（剩余 ${texts.length} 条没拿到向量，EMBEDDING_BUDGET_MS 可调）`,
    )
  }
  try {
    return await embedOnce(cfg, texts, role, left, fetchImpl)
  } catch (e) {
    const kind = classifyTransient(e)
    if (!kind) throw e
    // 整批超时 = 端点不回包：同尺寸重试只会再等一轮，直接二分
    if (kind === 'timeout' && texts.length > MIN_SPLIT_INPUTS) {
      const half = Math.ceil(texts.length / 2)
      onNotice?.(
        `Embedding ${texts.length} 条整批 ${Math.round(left / 1000)}s 没有响应，拆成 ${half} + ${texts.length - half} 条重试`,
      )
      return [
        ...(await embedChunk(cfg, texts.slice(0, half), role, deadline, onNotice, 1, timeoutMs, fetchImpl)),
        ...(await embedChunk(cfg, texts.slice(half), role, deadline, onNotice, 1, timeoutMs, fetchImpl)),
      ]
    }
    if (attempt >= 2) throw e
    const delay = 1000 * attempt
    onNotice?.(`Embedding 调用失败（${kind}），${delay}ms 后重试`)
    await new Promise((r) => setTimeout(r, delay))
    return embedChunk(cfg, texts, role, deadline, onNotice, attempt + 1, timeoutMs, fetchImpl)
  }
}

/**
 * 给一个 promise 套显式超时竞速，并在超时时 abort 底层请求。
 *
 * `AbortSignal` 中断的是 socket，但 `res.json()` 返回的 promise 在部分 undici 版本里
 * 可能悬着不 reject；这里用 race 保证「到点一定返回」，网络中断不会变成无限等待。
 */
function withTimeout<T>(p: Promise<T>, deadline: number, controller: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const ms = Math.max(1, deadline - Date.now()) // 用剩余时间，不重新计一个完整超时
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      const e = new Error('timeout')
      e.name = 'TimeoutError'
      reject(e)
    }, ms)
  })
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/** 把 AbortError/TimeoutError 换成看得懂的文案；必须含 "timeout" 让 classifyTransient 判为可拆批重试。 */
function embedTimeoutError(timeoutMs: number, phase: string): Error {
  return new Error(
    `Embedding ${phase} timeout：超过 ${timeoutMs}ms 没有响应（EMBEDDING_TIMEOUT_MS 可调；网络中断后会按批重试）`,
  )
}

/** 单次请求（不重试、不拆批）。 */
async function embedOnce(
  cfg: EmbeddingConfig,
  texts: string[],
  role: 'query' | 'passage',
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<number[][]> {
  const body: Record<string, unknown> = { model: cfg.model, input: texts }
  if (cfg.provider === 'nvidia') body.input_type = role

  /**
   * 一个 controller 同时管**响应头**和**响应体**。
   *
   * 原来的 `AbortSignal.timeout()` 只约束到 `fetch()` 返回响应头：服务端「收下请求、
   * 发了 header、body 卡住」时 `res.json()` 会永久挂起，signal 已经不再生效——
   * 实测 2026-11-17 网络中断后整条流水线卡在「向量化 128/176」一小时没有一行输出。
   * 这里把同一个 signal 透传给 fetch，且**直到 json() 读完才 clearTimeout**，
   * 于是 header 与 body 两段都在同一预算内；超时抛出的 AbortError 走下面的拆批/重试。
   */
  const deadline = Date.now() + timeoutMs
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let res: Awaited<ReturnType<typeof fetch>>
    try {
      res = await fetchImpl(`${cfg.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (e) {
      const name = (e as { name?: string }).name
      if (name === 'TimeoutError' || name === 'AbortError') throw embedTimeoutError(timeoutMs, '请求')
      throw e
    }
    if (!res.ok) {
      // 错误体也读自同一个可中断的响应流
      let detail = ''
      try { detail = await res.text() } catch { /* 读错误体失败不影响主错误 */ }
      throw new Error(`Embedding ${res.status}: ${detail}`)
    }
    let data: { data: Array<{ embedding: number[] }> }
    /**
     * 显式竞速：不能只靠 signal。某些 undici 版本对「已收 headers、body 卡住」的 abort
     * 不会让 json() reject（signal 只中断 socket，json() 的 promise 可能悬着）。
     * 用一个到点 reject 的 race 兜住，确保再也不会出现「一小时没一行输出」。
     */
    try {
      data = (await withTimeout(
        res.json() as Promise<{ data: Array<{ embedding: number[] }> }>,
        deadline,
        controller,
      ))
    } catch (e) {
      const name = (e as { name?: string }).name
      const msg = e instanceof Error ? e.message : ''
      // signal.abort() 会让 body 变成 locked/disturbed，json() 抛的不是 TimeoutError 而是这句话——
      // 它同样是「超时导致」的，必须归到 timeout 才能触发上层拆批重试。
      const bodyLocked = /body.*(locked|disturbed)/i.test(msg)
      if (name === 'TimeoutError' || name === 'AbortError' || bodyLocked || /读取响应体/.test(msg)) {
        throw embedTimeoutError(timeoutMs, '读取响应体')
      }
      throw e
    }
    const out = data.data.map((d) => d.embedding)
    if (out.length !== texts.length) {
      throw new Error(`Embedding 返回数量不符：期望 ${texts.length}，实际 ${out.length}`)
    }
    return out
  } finally {
    clearTimeout(timer)
  }
}

/** 构造可用于 SearchService 的 EmbeddingFn（保留 role 透传）。 */
export function createEmbeddingFn(cfg?: EmbeddingConfig): EmbeddingFn {
  const conf = cfg ?? loadEmbeddingConfig()
  return (text: string, role?: 'query' | 'passage') => embedText(conf, text, role)
}

/** 构造批量 EmbeddingBatchFn（用于索引重建时按批调用）。 */
export function createEmbeddingBatchFn(cfg?: EmbeddingConfig): EmbeddingBatchFn {
  const conf = cfg ?? loadEmbeddingConfig()
  return (texts: string[], role?: 'query' | 'passage') => embedTexts(conf, texts, role)
}
