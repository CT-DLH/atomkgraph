// LLM 客户端（权威版本）：不依赖第三方 SDK，直接用 fetch 调各 provider 的 OpenAI 兼容接口。
// 计划书降级策略：AI 功能必须依赖在线 API，无 key 时降级为 mock（仅跑通流程）。

/**
 * 多模态内容块（OpenAI 兼容格式）。
 *
 * 只支持这两种：视觉解析只需要「一段提示词 + 若干张图」，不做 function calling。
 * 图片一律走 data URL（`data:image/png;base64,...`）——本地文件系统路径各家都不认，
 * 传 URL 还得先把页面上传出去，白增加一次失败点。
 */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  /** 纯文本直接给 string；带图时给 ContentPart[] */
  content: string | ContentPart[]
  /** assistant 发起工具调用时带上（OpenAI 兼容格式，见 chatWithTools） */
  tool_calls?: ToolCall[]
  /** role='tool' 时，对应哪一次工具调用 */
  tool_call_id?: string
}

/** 一次工具调用：id 用于把结果回灌给对应调用。 */
export interface ToolCall {
  id: string
  name: string
  /** 模型给出的入参 JSON 字符串（原样回灌，不在此解析） */
  arguments: string
}

/** 暴露给模型的工具声明（parameters 为 JSON Schema）。 */
export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** 带工具的一轮回复：可能既有正文又有工具调用。 */
export interface AssistantToolResult {
  content: string
  tool_calls: ToolCall[]
  finish_reason: string | null
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

/** 取出消息里的纯文本部分（mock 回放、日志、anthropic 的 system 提取都要用）。 */
export function messageText(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content
  return content
    .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
}

export interface LLMConfig {
  provider: 'anthropic' | 'deepseek' | 'dashscope' | 'openai' | 'nvidia' | 'zhipu' | 'mock'
  model: string
  apiKey: string
  baseUrl?: string
}

const DEFAULT_BASE: Record<string, string> = {
  deepseek: 'https://api.deepseek.com/v1',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
}

const KEY_MAP: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  dashscope: 'DASHSCOPE_API_KEY',
  openai: 'OPENAI_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  zhipu: 'ZHIPU_API_KEY',
  mock: '',
}

/** 从环境变量加载配置。prefix 区分拆解(SPLIT)与日常对话(CHAT)两套模型。 */
export function loadConfig(prefix: 'SPLIT' | 'CHAT'): LLMConfig {
  const provider = (process.env[`LLM_${prefix}_PROVIDER`] ?? 'mock') as LLMConfig['provider']
  const model = process.env[`LLM_${prefix}_MODEL`] ?? 'mock-model'
  const apiKey = process.env[KEY_MAP[provider] ?? ''] ?? ''
  return { provider, model, apiKey, baseUrl: DEFAULT_BASE[provider] }
}

/**
 * 可视化生成（R60）用的配置。
 *
 * 为什么必须单独一套，不能复用 CHAT：
 *
 * 1. **生成要长输出，CHAT 的模型写不出来。** 一次可视化是 5~40KB 的 HTML，
 *    实测 `minimax-m3.1-flash`（当时 CHAT 配的模型）连 8KB 都要 180s 以上，
 *    而 2026-11-04 凌晨它更是退化成「一个 1 token 的请求挂 1696s 才报错」。
 *    拿 CHAT 的配置跑这条流水线，表现是 8 个节点全军覆没在超时上。
 *
 * 2. **生成必须是「非推理」模型。** 这是踩过两次的同一个坑（见 .env 里 R30 的注释）：
 *    推理模型把正文写进 `reasoning_content`、`message.content` 交白卷，而调用方
 *    按 `finish_reason` 判断截断完全看不见（它仍是 `stop`）。
 *    `nemotron-3.5-bolt-e4b` 实测 `reasoning=0`，content 正常，58s 写出 5.3KB。
 *
 * 3. **模型可用性是动态的**，所以这里允许 `LLM_VIZ_*` 逐个覆盖，
 *    但**给一个跑得通的默认值**——否则新环境第一次跑必然卡在「模型 404」上。
 */
export function loadVisualizeConfig(): LLMConfig {
  const provider = (process.env.LLM_VIZ_PROVIDER ??
    process.env.LLM_SPLIT_PROVIDER ??
    'nvidia') as LLMConfig['provider']
  const model = process.env.LLM_VIZ_MODEL ?? 'nvidia/nemotron-3.5-bolt-e4b'
  const apiKey = process.env[KEY_MAP[provider] ?? ''] ?? ''
  return { provider, model, apiKey, baseUrl: DEFAULT_BASE[provider] }
}

/**
 * 视觉解析用的配置。
 *
 * 单独一套 env 而不是复用 SPLIT：拆解/抽题用的是便宜的非推理模型，
 * 视觉要的是「能看图」的模型（本 key 下只有 `z-ai/glm-5.3-flash` 实测可看图）。
 * 两者混用会出现「抽题正常、视觉全 404」的排查地狱。
 */
/**
 * 收集某 provider 可用的全部 key。
 *
 * 为什么需要多 key：智谱的并发额度**按 key 计**，每个 key 实测只能同时处理 1 个请求
 * （第 2 个 1 秒内返回 429/1302）。所以「N 个 key = N 并发」是唯一有效的加速手段，
 * 调 concurrency 参数没用——服务端按 key 卡。
 *
 * 命名约定：`ZHIPU_API_KEY`、`ZHIPU_API_KEY2`、`ZHIPU_API_KEY3`…（第 1 个不带后缀）。
 * 也接受用逗号分隔塞在第一个变量里的写法，方便部署时只配一个变量。
 */
export function collectProviderKeys(provider: string): string[] {
  const base = KEY_MAP[provider]
  if (!base) return []
  const out: string[] = []
  const first = process.env[base] ?? ''
  for (const k of first.split(/[,;\s]+/)) if (k.trim()) out.push(k.trim())
  for (let i = 2; i <= 16; i++) {
    const v = process.env[`${base}${i}`] ?? ''
    if (v.trim()) out.push(v.trim())
  }
  return [...new Set(out)]
}

export function loadVisionConfig(): LLMConfig {
  const provider = (process.env.LLM_VISION_PROVIDER ??
    process.env.LLM_SPLIT_PROVIDER ??
    'mock') as LLMConfig['provider']
  const model = process.env.LLM_VISION_MODEL ?? 'z-ai/glm-5.3-flash'
  const keys = collectProviderKeys(provider)
  const apiKey = keys[0] ?? process.env[KEY_MAP[provider] ?? ''] ?? ''
  return { provider, model, apiKey, baseUrl: DEFAULT_BASE[provider] }
}

/**
 * 用显式传入的字段构造配置 —— 设置页热切换对话模型时用。
 *
 * baseUrl 留空回退 provider 的默认地址；apiKey 留空回退该 provider 的环境变量。
 * 与 loadConfig/loadVisionConfig 的区别：那两个只认环境变量，这个认「设置页里的值」。
 */
export function llmConfigFrom(input: {
  // R62：三个字段都允许缺省 —— 「一档都没配」「只填了 model」都要能构造出配置，
  // 而不是逼调用方先判断再决定给不给默认值（那会把 'mock' 兜底逻辑散到各处）。
  provider?: string
  model?: string
  baseUrl?: string
  apiKey?: string
}): LLMConfig {
  const provider = (input.provider || 'mock') as LLMConfig['provider']
  const baseUrl = input.baseUrl?.trim() || DEFAULT_BASE[provider]
  // 注意用**已兜底的** provider 去查环境变量：`input.provider` 可能缺省，
  // 传 undefined 进去会查不到 key，表现为「明明 .env 配了就这个 provider 却 auth 失败」。
  const apiKey = input.apiKey?.trim() || envApiKey(provider)
  return { provider, model: input.model || 'mock-model', apiKey, baseUrl }
}

/** 某 provider 对应的环境变量 API key（无则空串）。设置页据此提示「已从 .env 读取」。 */
export function envApiKey(provider: string): string {
  return process.env[KEY_MAP[provider] ?? ''] ?? ''
}

/** Mock 模式：无 API key 时返回可预测的占位响应，便于跑通流程。 */
function mockResponse(messages: ChatMessage[]): string {
  const last = messageText(messages[messages.length - 1]?.content ?? '')
  if (last.includes('拆解') || last.includes('原子知识点')) {
    return JSON.stringify({
      children: [
        { title: '示例原子知识点 A', content: '这是 mock 模式生成的占位内容 A。', parent_hint: null, knowledge_type: 'fact' },
        { title: '示例原子知识点 B', content: '这是 mock 模式生成的占位内容 B。', parent_hint: null, knowledge_type: 'mechanism' },
      ],
    })
  }
  return 'MOCK RESPONSE'
}

/** LLM 失败码。调用方据此映射成 HTTP 502 与可读提示，不要再把英文 parser 错误丢给用户。 */
export type LLMErrorCode =
  /** 模型没产出正文——推理模型把预算全花在 reasoning_content 上时最常见 */
  | 'LLM_EMPTY'
  /** finish_reason=length，正文被截断 */
  | 'LLM_TRUNCATED'
  /** 返回的不是合法 JSON（修复链也救不回来） */
  | 'LLM_BAD_JSON'
  /** 模型交了白卷：条目全被归一阶段丢弃（如文本层烂到连题干都认不出，它只交回占位条目） */
  | 'LLM_NO_QUESTION'
  /** 网络 / 鉴权 / 上游错误 */
  | 'LLM_REQUEST_FAILED'
  /** 超过 LLM_TIMEOUT_MS 没有响应（连接挂住）。串行批处理里一个挂死的请求会卡住整本书 */
  | 'LLM_TIMEOUT'
  /** 调用方传了空正文（不是模型问题）。显式报错，避免静默产出空节点 */
  | 'GUIDE_NO_INPUT'

export class LLMError extends Error {
  readonly code: LLMErrorCode
  readonly detail: {
    provider?: string
    model?: string
    status?: number
    finish_reason?: string | null
    /** 截断时已生成的残片，调用方可据此「按最后一个完整节点闭合」 */
    partial?: string
    /** 思维链长度：推理模型吃光预算的证据，排查时第一眼看这个 */
    reasoning_chars?: number
    raw?: string
  }

  constructor(code: LLMErrorCode, message: string, detail: LLMError['detail']) {
    super(message)
    this.name = 'LLMError'
    this.code = code
    this.detail = detail
  }
}

/**
 * 带超时的 fetch。
 *
 * 不加超时的后果实测过：整本书 OCR 后的知识点抽取串行跑，一个 TCP 连接挂住就
 * 30 分钟没有任何输出、也没有报错——既不能重试也不能定位，只能人工杀进程。
 */
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 180_000)

interface ProxyRuntime {
  dispatcher: unknown
  fetch: (url: string, init: Record<string, unknown>) => Promise<Response>
}

/**
 * 代理运行时（惰性，只初始化一次）。`undefined` = 还没判断过，`null` = 不需要/配不起来。
 *
 * 为什么必须有这一段：**Node 的 `fetch` 不读 `HTTP_PROXY`**，undici 一直是这样设计的。
 * 本机对外网只能走代理，所以不配 dispatcher 就是全网直连。
 *
 * 更隐蔽的是 DNS：同一个域名有多条 A 记录，`curl` 解析到 75.2.113.119 只要 0.6s，
 * Node 解析到 99.83.136.103 直接 `UND_ERR_CONNECT_TIMEOUT`（2026-10-28 实测）。
 * 表现是「curl 好使、程序一直报 fetch failed」，很容易被当成上游宕机而白等一小时——
 * 排查时先看 `e.cause.code`，`UND_ERR_CONNECT_TIMEOUT` 就是这一条。
 *
 * 用外部 `undici` 的 fetch，而不是 `setGlobalDispatcher`：Node 内置的 fetch 用的是
 * **它自己那份** undici，跟 npm 装的这份不是同一个实例，全局 dispatcher 不互通。
 */
let proxyRuntime: ProxyRuntime | null | undefined

async function proxyRuntimeOf(): Promise<ProxyRuntime | null> {
  if (proxyRuntime !== undefined) return proxyRuntime
  const uri =
    process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy
  if (!uri) {
    proxyRuntime = null
    return null
  }
  try {
    const u = await import('undici')
    // 这个版本的 undici 没有 `noProxy` 选项，本地地址自己放行（server / web 的 localhost 调用不该绕代理）
    const dispatcher = new u.ProxyAgent({ uri })
    const isLocal = (url: string): boolean => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/.test(url)
    proxyRuntime = {
      dispatcher,
      fetch: (url, init) =>
        isLocal(url)
          ? (globalThis.fetch(url, init as RequestInit) as unknown as Promise<Response>)
          : (u.fetch(url, { ...init, dispatcher } as never) as unknown as Promise<Response>),
    }
  } catch {
    // 代理配不起来就退回直连：不能因为一个环境变量让整个 LLM 模块加载失败
    proxyRuntime = null
  }
  return proxyRuntime
}

/**
 * 统一的网络出口：有代理走 ProxyAgent，本地地址直连。
 *
 * 单独抽出来是因为**流式请求不能复用 `fetchWithTimeout`**：后者用 `AbortSignal.timeout`
 * 一次性设死总时限，而流式需要「总时限 + 首包 + 空闲」三个独立计时器共用一个 controller。
 */
async function rawFetch(url: string, init: RequestInit): Promise<Response> {
  const rt = await proxyRuntimeOf()
  if (rt) return (await rt.fetch(url, init as unknown as Record<string, unknown>)) as Response
  // 有 undici dispatcher 时用它自己的 fetch 发（headersTimeout 才受我们控制，见 longLivedDispatcher）；
  // 没有则退回全局 fetch，此时仍受 undici 默认 300s 约束。
  const u = await undiciModule()
  if (u) {
    return (await u.fetch(url, { ...(init as object), dispatcher: await longLivedDispatcher() } as never)) as unknown as Response
  }
  return fetch(url, init)
}

/**
 * 惰性创建、全程复用的大超时 undici Agent（单例）。
 *
 * ## 为什么需要它
 *
 * Node 内置 fetch 底层是 undici，它有自己的 `headersTimeout`（默认 300s），
 * **独立于 AbortSignal 生效，先到者胜**。所以只把 AbortSignal 拉到 600s 是没用的：
 * 请求跨过 300s 时 undici 先抛 `fetch failed（UND_ERR_HEADERS_TIMEOUT）`，
 * 看起来像网络故障，其实是我们自己的哨兵没机会响。
 *
 * 2026-11-05 曾试过给**全局 fetch** 传 `dispatcher`，那个版本直接回 `UND_ERR_INVALID_ARG`，
 * 于是当时记下「300s 是天花板」。这个结论的依据后来变了：`undici` 现在是
 * `packages/core` 的正式依赖，用**它自己的 fetch** 配 `Agent` 完全可行（已实测：
 * `new Agent({ headersTimeout: 900_000 })` 构造成功，配置被采纳，带 dispatcher 的请求正常返回）。
 *
 * 因此这里改为：能拿到 undici 就用大超时 Agent，拿不到就退回全局 fetch 并保留 290s 上限。
 * 两条路都能跑，只是能等的时长不同——**降级而不是失败**。
 */
let dispatcherPromise: Promise<import('undici').Agent | null> | undefined
let modulePromise: Promise<typeof import('undici') | null> | undefined

/** 惰性加载一次 undici；环境里没有它就返回 null，调用方退回全局 fetch */
function undiciModule(): Promise<typeof import('undici') | null> {
  modulePromise ??= import('undici').catch(() => null)
  return modulePromise
}

function longLivedDispatcher(): Promise<import('undici').Agent | null> {
  dispatcherPromise ??= (async () => {
    const u = await undiciModule()
    if (!u) return null
    try {
      return new u.Agent({
        // 视觉整页转录是最慢的一类请求，给足余量；AbortSignal 仍是真正的总闸。
        headersTimeout: 900_000,
        bodyTimeout: 900_000,
        connectTimeout: 60_000,
      })
    } catch {
      return null
    }
  })()
  return dispatcherPromise
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  overrideMs?: number,
  /**
   * 本类请求的硬上限。
   *
   * 有 undici dispatcher 时不设限（AbortSignal 自己会响）；
   * 没有 dispatcher 时必须压在 300s 之下，让我们的哨兵先响，
   * 否则只会拿到一个看不懂的 `fetch failed`。
   */
  capMs?: number,
): Promise<Response> {
  // 单次调用可以覆盖全局超时：**视觉单页就是比文本慢一个量级**。
  // 全局 180s 是按「抽题/挂知识点」这类文本调用定的，拿它卡视觉页等于逼着把
  // 「内容多的页」全部判成超时——而那恰恰是最需要视觉的页（正文 + 整节习题 + 图）。
  const ms =
    Number.isFinite(overrideMs) && (overrideMs as number) > 0
      ? (overrideMs as number)
      : Number.isFinite(LLM_TIMEOUT_MS) && LLM_TIMEOUT_MS > 0
        ? LLM_TIMEOUT_MS
        : 180_000
  try {
    /**
     * 上限只在**没有 undici dispatcher**时才生效。
     *
     * Node 内置 fetch 底层是 undici，它有独立的 `headersTimeout`（默认 300s），
     * 与 AbortSignal 先到者胜。此时把 ms 设成 600s 毫无意义：跨过 300s 先抛
     * `fetch failed（UND_ERR_HEADERS_TIMEOUT）`，看着像断网。
     * 2026-11-05 因此记下「300s 是天花板」——但那条结论的前提已变：
     * `undici` 现在是本包依赖，用**它自己的 fetch** 配 `Agent` 可以把 headersTimeout 抬到 900s
     * （已实测）。有 dispatcher 时就该让 AbortSignal 当唯一的总闸，不必再自我设限。
     *
     * 没有 dispatcher（undici 不可用）时退回 290s，让我们自己的哨兵先响：
     * 报出来是「请求超过 Nms 没有响应」这种能看懂、能重试的话，
     * 而不是一个只写着 `fetch failed` 的库内异常。
     */
    const d = await longLivedDispatcher()
    const budget = d ? ms : Math.min(ms, capMs ?? 290_000)
    return await rawFetch(url, { ...init, signal: AbortSignal.timeout(budget) })
  } catch (e) {
    const err = e as Error
    const name = err.name ?? ''
    const cause = (err as { cause?: { code?: string; message?: string } }).cause
    const why = cause?.code ?? cause?.message
    /**
     * `UND_ERR_HEADERS_TIMEOUT` 也要翻译成「超时」而不是「请求失败」。
     *
     * 它本来就是超时（只是由 undici 的 headersTimeout 触发，而不是我们的 AbortSignal），
     * 但原样透出 `fetch failed（UND_ERR_HEADERS_TIMEOUT）` 会让人以为网络/代理坏了，
     * 去查 DNS、查代理、查防火墙——方向全错。实测就是这么被误导过一次。
     */
    if (name === 'TimeoutError' || name === 'AbortError' || why === 'UND_ERR_HEADERS_TIMEOUT') {
      throw new LLMError(
        'LLM_TIMEOUT',
        `请求超过 ${ms}ms 没有响应（LLM_TIMEOUT_MS 可调）` +
          (why === 'UND_ERR_HEADERS_TIMEOUT'
            ? '；本次由 undici 的 headersTimeout 触发（说明走的是全局 fetch，未启用大超时 dispatcher）'
            : ''),
        { provider: url, ...(why ? { reason: why } : {}) },
      )
    }
    // 把 undici 的具体原因带出来：只有 `fetch failed` 时根本分不清是 DNS、代理还是超时
    throw new LLMError('LLM_REQUEST_FAILED', `请求失败：${err.message}${why ? `（${why}）` : ''}`, { provider: url })
  }
}

/** 一次对话的完整结果。content 为空不再被伪装成成功，由调用方按 finish_reason 判断。 */
export interface ChatResult {
  content: string
  finish_reason: string | null
  /** 推理模型的思维链（不参与 content），仅用于诊断 */
  reasoning?: string
  usage?: { prompt_tokens?: number; completion_tokens?: number }
  /** true = 正文被截断，content 是残片 */
  truncated: boolean
}

/**
 * 流式增量片段（只在本 chunk 新增，不是累计全文）。
 *
 * `content` 与 `reasoning` 分开给：推理模型的思维链不该混进正文，
 * 但「增量落库」和「交互式打字机」都只关心正文，诊断时才看 reasoning。
 */
export interface StreamDelta {
  content?: string
  reasoning?: string
}

/** 归一各家对「输出被截断」的叫法：anthropic 是 max_tokens，OpenAI 系是 length。 */
function normalizeFinish(reason: string | null | undefined): string | null {
  if (!reason) return null
  return reason === 'max_tokens' ? 'length' : reason
}

function baseDetail(cfg: LLMConfig) {
  return { provider: cfg.provider, model: cfg.model }
}

/**
 * 把 OpenAI 风格的内容块翻成 Anthropic 的 image block。
 *
 * 只认 data URL：Anthropic 的 `source.type='url'` 需要图片能从公网访问，
 * 我们传的是本地页面截图，base64 是唯一可行路径。解析不出 media_type 就抛错，
 * 不猜——猜错的表现是上游 400，报错信息里看不出是哪张图。
 */
function toAnthropicContent(content: string | ContentPart[]): unknown {
  if (typeof content === 'string') return content
  return content.map((p) => {
    if (p.type === 'text') return { type: 'text', text: p.text }
    const m = p.image_url.url.match(/^data:(image\/[a-z+]+);base64,(.+)$/i)
    if (!m) {
      throw new LLMError('LLM_REQUEST_FAILED', '图片必须是 base64 data URL（data:image/...;base64,...）', {})
    }
    return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }
  })
}

/**
 * 流式的三道时间闸（都可在运行时用 env 覆盖，读在调用时而不是模块加载时，方便测试）。
 *
 * 为什么必须三个而不是一个：
 *  - **total**：整场墙钟硬上限。流式下 undici 的 `bodyTimeout` 按 chunk 重置、不会再来截断
 *    （它管的是「相邻两个 chunk 的间隔」，不是 body 总时长），所以这里能放心放到 300s 以上。
 *    它兜的是「一直有零碎心跳、但永远不结束」。
 *  - **first_byte**：从发出请求到第一块数据。推理模型可能思考很久，但再久也不该超过它。
 *  - **idle**：**已开始吐字之后**两块数据之间的间隔，专治「吐两个 token 就装死」。
 *
 * 关键：idle **只在首块之后武装**。推理模型在几百秒里一个 token 都不吐属于「思考」，
 * 用 idle 从请求一开始就卡它会把好模型误杀；那一段交给 first_byte / total。
 */
function streamLimits(): { totalMs: number; idleMs: number; firstByteMs: number } {
  const num = (v: string | undefined, d: number): number => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : d
  }
  return {
    totalMs: num(process.env.LLM_STREAM_MAX_MS, 900_000),
    idleMs: num(process.env.LLM_STREAM_IDLE_MS, 90_000),
    firstByteMs: num(process.env.LLM_STREAM_FIRST_BYTE_MS, 300_000),
  }
}

type StreamAbortReason = 'total' | 'idle' | 'first_byte'

/**
 * OpenAI 兼容端点的 SSE 流式请求：读完整个流、累积成与 `chatDetailed` **完全相同**的
 * `ChatResult` 返回。调用方（`chat()` / 模型轮换 / 增量落库）不需要知道底下是流式。
 *
 * 为什么流式能放开 300s：`headersTimeout` 只约束「收到响应头」，流式一开始吐 token 头就到了；
 * `bodyTimeout` 约束的是「相邻 chunk 间隔」，只要还在吐字就不断重置。
 * 所以真正需要我们自己的计时器来兜底，而不是靠 undici 的默认值。
 */
async function chatStreamOpenAi(
  cfg: LLMConfig,
  body: Record<string, unknown>,
  opts: { onDelta?: (d: StreamDelta) => void; timeoutMs?: number } = {},
): Promise<ChatResult> {
  const lim = streamLimits()
  // 调用方显式给的 timeoutMs 仍然有效，但不能突破流式总上限（防止误传一个巨大的值把进程挂死）
  const totalCap = Math.min(opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : lim.totalMs, lim.totalMs)
  const firstByteMs = Math.min(lim.firstByteMs, totalCap)

  const ctrl = new AbortController()
  let reason: StreamAbortReason | null = null
  const abortWith = (r: StreamAbortReason): void => {
    if (ctrl.signal.aborted) return
    reason = r
    ctrl.abort()
  }
  let totalTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => abortWith('total'), totalCap)
  let firstTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => abortWith('first_byte'), firstByteMs)
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => abortWith('idle'), lim.idleMs)
  }
  const clearTimers = (): void => {
    if (totalTimer) clearTimeout(totalTimer)
    if (firstTimer) clearTimeout(firstTimer)
    if (idleTimer) clearTimeout(idleTimer)
    totalTimer = firstTimer = idleTimer = null
  }

  try {
    const res = await rawFetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({ ...body, stream: true }),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const raw = await res.text()
      throw new LLMError('LLM_REQUEST_FAILED', `${cfg.provider} ${res.status}`, {
        ...baseDetail(cfg),
        status: res.status,
        raw: raw.slice(0, 500),
      })
    }
    if (!res.body) throw new LLMError('LLM_REQUEST_FAILED', '流式响应没有 body', baseDetail(cfg))

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    let reasoning = ''
    let finish: string | null = null
    let usage: ChatResult['usage']
    let sawFirst = false

    /** 处理一行 SSE；返回 true 表示遇到 [DONE]（可以提前收流）。 */
    const handleLine = (line: string): boolean => {
      const t = line.replace(/\r$/, '').trim()
      // 空行是 SSE 的事件分隔符；以 `:` 开头的是注释/心跳（很多网关会发 `: ping`）
      if (!t || t.startsWith(':') || !t.startsWith('data:')) return false
      const payload = t.slice(5).trim()
      if (payload === '[DONE]') return true
      let evt: {
        choices?: Array<{
          delta?: { content?: string | null; reasoning_content?: string | null }
          finish_reason?: string | null
        }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }
      try {
        evt = JSON.parse(payload)
      } catch {
        // 非 JSON 的 data 行是网关心跳，跳过即可；不能因为一行坏数据废掉整场生成
        return false
      }
      const ch = evt.choices?.[0]
      const d = ch?.delta
      if (d?.content) {
        content += d.content
        opts.onDelta?.({ content: d.content })
      }
      if (d?.reasoning_content) {
        reasoning += d.reasoning_content
        opts.onDelta?.({ reasoning: d.reasoning_content })
      }
      if (ch?.finish_reason) finish = normalizeFinish(ch.finish_reason)
      if (evt.usage) {
        usage = { prompt_tokens: evt.usage.prompt_tokens, completion_tokens: evt.usage.completion_tokens }
      }
      return false
    }

    let done = false
    while (!done) {
      const { done: streamDone, value } = await reader.read()
      if (streamDone) break
      if (!sawFirst) {
        sawFirst = true
        if (firstTimer) {
          clearTimeout(firstTimer)
          firstTimer = null
        }
      }
      // 每收到一块就重置空闲计时；首个 chunk 只是取消首包闸、随后开始算间隔
      armIdle()
      buffer += decoder.decode(value, { stream: true })
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        if (handleLine(line)) {
          done = true
          break
        }
        nl = buffer.indexOf('\n')
      }
    }
    // 收尾：最后一行可能没有换行符（有些网关直接关连接、不补 \n）
    buffer += decoder.decode()
    if (!done && buffer.trim()) handleLine(buffer)
    // 收到 [DONE] 就主动取消读，别把 keep-alive 连接挂在那里等 GC
    if (done) {
      try {
        await reader.cancel()
      } catch {
        /* 连接已关，忽略 */
      }
    }

    return {
      content,
      finish_reason: finish,
      ...(reasoning ? { reasoning } : {}),
      usage,
      truncated: finish === 'length',
    }
  } catch (e) {
    if (ctrl.signal.aborted) {
      const msg =
        reason === 'idle'
          ? `流式输出中断：连续 ${lim.idleMs}ms 没有收到新内容（LLM_STREAM_IDLE_MS 可调）`
          : reason === 'first_byte'
            ? `流式输出无首包：${firstByteMs}ms 内没有收到任何数据（LLM_STREAM_FIRST_BYTE_MS 可调）`
            : `流式请求超过 ${totalCap}ms 仍未结束（LLM_STREAM_MAX_MS 可调）`
      throw new LLMError('LLM_TIMEOUT', msg, { ...baseDetail(cfg), raw: reason ?? undefined })
    }
    if (e instanceof LLMError) throw e
    const err = e as Error
    const cause = (err as { cause?: { code?: string; message?: string } }).cause
    const why = cause?.code ?? cause?.message
    throw new LLMError('LLM_REQUEST_FAILED', `流式请求失败：${err.message}${why ? `（${why}）` : ''}`, baseDetail(cfg))
  } finally {
    clearTimers()
  }
}

/**
 * 结构化对话：只做传输，不替调用方「吃失败」。
 * 需要自己处理截断（如拆解的「按最后完整节点闭合」）时用这个；其余用 chat()。
 */
export async function chatDetailed(
  cfg: LLMConfig,
  messages: ChatMessage[],
  opts: {
    json?: boolean
    maxTokens?: number
    temperature?: number
    timeoutMs?: number
    /**
     * 原样合并进请求体（OpenAI 兼容字段之外的上游私有开关）。
     *
     * 为什么需要这个口子：视觉链路里「画一张图 / 读一页书」的推理链长度不可控，
     * 实测 `glm-5.3-flash` 会把 9000 tokens 全花在 reasoning 上、正文 0 字（230s），
     * 而单个请求的硬上限是 290s（undici headersTimeout）。关掉思维链的上游参数
     * 各家不同（`chat_template_kwargs.enable_thinking` / `thinking.type=disabled` /
     * `reasoning_effort`），写死在 client 里等于跟着上游改名跑，所以留一个透传位。
     */
    extraBody?: Record<string, unknown>
    /**
     * 走 SSE 流式（默认 false，默认路径一个字节都不变）。
     *
     * 只有 OpenAI 兼容 provider 支持；anthropic 会忽略此开关走非流式。
     * 流式不会改变返回值形态——仍是完整累积后的 `ChatResult`，所以 `chat()` / 轮换层零改动。
     */
    stream?: boolean
    /** 每个增量片段回调（增量落库 / 交互式打字机从这里接） */
    onDelta?: (d: StreamDelta) => void
  } = {},
): Promise<ChatResult> {
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    return { content: mockResponse(messages), finish_reason: 'stop', truncated: false }
  }

  if (cfg.provider === 'anthropic') {
    const res = await fetchWithTimeout(`${cfg.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: opts.maxTokens ?? 4096,
        system: messages.find((m) => m.role === 'system')
          ? messageText(messages.find((m) => m.role === 'system')!.content)
          : undefined,
        messages: messages
          .filter((m) => m.role !== 'system')
          .map((m) => ({ role: m.role, content: toAnthropicContent(m.content) })),
      }),
    }, opts.timeoutMs)
    if (!res.ok) {
      const raw = await res.text()
      throw new LLMError('LLM_REQUEST_FAILED', `Anthropic ${res.status}`, { ...baseDetail(cfg), status: res.status, raw: raw.slice(0, 500) })
    }
    const data = (await res.json()) as {
      content: Array<{ text: string }>
      stop_reason?: string
      usage?: { input_tokens?: number; output_tokens?: number }
    }
    const finish = normalizeFinish(data.stop_reason)
    return {
      content: data.content.map((c) => c.text).join(''),
      finish_reason: finish,
      usage: { prompt_tokens: data.usage?.input_tokens, completion_tokens: data.usage?.output_tokens },
      truncated: finish === 'length',
    }
  }

  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    max_tokens: opts.maxTokens ?? 4096,
    ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
    // 只有显式给了才发：推理模型（deepseek-r1 一类）对 temperature 会报 400。
    // 录入链路一律给 0——同一份卷子两次抽取必须给出同一批题，否则题干指纹与
    // 「这份文件导过没有」的判断全部失效（R37 实测：两次跑出 11 题与 12 题）。
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    ...(opts.extraBody ?? {}),
  }
  // 流式只在显式开启时走；默认路径仍是一次性 JSON，行为与之前完全一致
  if (opts.stream) {
    return chatStreamOpenAi(cfg, body, { onDelta: opts.onDelta, timeoutMs: opts.timeoutMs })
  }
  const res = await fetchWithTimeout(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(body),
  }, opts.timeoutMs)
  if (!res.ok) {
    const raw = await res.text()
    throw new LLMError('LLM_REQUEST_FAILED', `${cfg.provider} ${res.status}`, {
      ...baseDetail(cfg),
      status: res.status,
      raw: raw.slice(0, 500),
    })
  }
  const data = (await res.json()) as {
    choices: Array<{ message: { content: string | null; reasoning_content?: string }; finish_reason?: string | null }>
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }
  const choice = data.choices[0]
  const finish = normalizeFinish(choice?.finish_reason)
  const reasoning = choice?.message?.reasoning_content
  return {
    // 注意：content 为 null 时保持为空串，但 finish_reason / reasoning 会暴露真相
    content: choice?.message?.content ?? '',
    finish_reason: finish,
    ...(reasoning ? { reasoning } : {}),
    usage: data.usage,
    truncated: finish === 'length',
  }
}

/**
 * 统一对话接口（严格版）：空正文或截断都会抛 LLMError，绝不静默返回 ''。
 *
 * 这一条是 R30 实测的直接产物：推理模型把预算花在 reasoning 上 → content=null →
 * 旧实现返回 '' → JSON.parse('') → 用户看到 `Unexpected end of JSON input`。
 * 换任何模型都无法根除，只有把失败显式化才行。
 */
export async function chat(
  cfg: LLMConfig,
  messages: ChatMessage[],
  opts: {
    json?: boolean
    maxTokens?: number
    timeoutMs?: number
    stream?: boolean
    onDelta?: (d: StreamDelta) => void
  } = {},
  /** 注入底层调用：录入链路的模型轮换会从这里接管，否则仍是原样的 chatDetailed */
  invoke: typeof chatDetailed = chatDetailed,
): Promise<string> {
  const r = await invoke(cfg, messages, opts)
  const reasoningChars = r.reasoning?.length ?? 0

  if (r.truncated && r.content.trim()) {
    throw new LLMError(
      'LLM_TRUNCATED',
      `模型输出被截断（finish_reason=length）。加大 max_tokens 或缩小单次输入。`,
      { ...baseDetail(cfg), finish_reason: r.finish_reason, partial: r.content, reasoning_chars: reasoningChars },
    )
  }
  if (!r.content.trim()) {
    throw new LLMError(
      'LLM_EMPTY',
      reasoningChars > 0
        ? `模型没有返回正文（reasoning 用了 ${reasoningChars} 字，预算被思维链吃光）。该模型是推理模型，请换成非推理模型或加大 max_tokens。`
        : `模型没有返回任何正文内容（finish_reason=${r.finish_reason ?? 'null'}）。`,
      { ...baseDetail(cfg), finish_reason: r.finish_reason, reasoning_chars: reasoningChars },
    )
  }
  return r.content
}

/** 把内部消息转成 OpenAI 兼容格式（工具调用/结果都用 OpenAI 的字段名）。 */
function toOpenAiMessage(m: ChatMessage): Record<string, unknown> {
  if (m.role === 'tool') {
    return { role: 'tool', tool_call_id: m.tool_call_id, content: messageText(m.content) }
  }
  if (m.role === 'assistant' && m.tool_calls?.length) {
    return {
      role: 'assistant',
      content: messageText(m.content) || null,
      tool_calls: m.tool_calls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })),
    }
  }
  return { role: m.role, content: m.content }
}

/**
 * 带工具的一轮对话（OpenAI 兼容 provider）。
 *
 * 与 chat() 的区别：这里**不把失败当成功**，也不抛——工具调用循环需要看到
 * 「没有正文但有 tool_calls」这一种合法中间态。空正文且无工具的异常由调用方
 * （chat-service）判断后决定是否升级为 LLMError。
 *
 * anthropic / mock 走降级：不启用 tools，只回正文（保证链路可跑通，不静默失败）。
 */
export async function chatWithTools(
  cfg: LLMConfig,
  messages: ChatMessage[],
  tools: ToolSpec[],
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number; extraBody?: Record<string, unknown> } = {},
): Promise<AssistantToolResult> {
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    return { content: mockResponse(messages), tool_calls: [], finish_reason: 'stop' }
  }

  if (cfg.provider === 'anthropic') {
    const r = await chatDetailed(
      cfg,
      messages.map((m) => ({
        role: m.role === 'tool' ? 'user' : m.role,
        content: m.content,
      })),
      opts,
    )
    return { content: r.content, tool_calls: [], finish_reason: r.finish_reason, usage: r.usage }
  }

  const res = await fetchWithTimeout(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages: messages.map(toOpenAiMessage),
      max_tokens: opts.maxTokens ?? 4096,
      ...(tools.length
        ? {
            tools: tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
            tool_choice: 'auto',
          }
        : {}),
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts.extraBody ?? {}),
    }),
  }, opts.timeoutMs)
  if (!res.ok) {
    const raw = await res.text()
    throw new LLMError('LLM_REQUEST_FAILED', `${cfg.provider} ${res.status}`, {
      ...baseDetail(cfg),
      status: res.status,
      raw: raw.slice(0, 500),
    })
  }
  const data = (await res.json()) as {
    choices: Array<{
      message: {
        content: string | null
        tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>
        reasoning_content?: string
      }
      finish_reason?: string | null
    }>
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }
  const choice = data.choices[0]
  const message = choice?.message
  return {
    content: message?.content ?? '',
    tool_calls: (message?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function?.name ?? '',
      arguments: tc.function?.arguments ?? '{}',
    })),
    finish_reason: normalizeFinish(choice?.finish_reason),
    usage: data.usage,
  }
}
