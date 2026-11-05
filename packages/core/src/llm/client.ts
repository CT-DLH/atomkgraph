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
  provider: 'anthropic' | 'deepseek' | 'dashscope' | 'openai' | 'nvidia' | 'mock'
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
}

const KEY_MAP: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  dashscope: 'DASHSCOPE_API_KEY',
  openai: 'OPENAI_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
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
export function loadVisionConfig(): LLMConfig {
  const provider = (process.env.LLM_VISION_PROVIDER ??
    process.env.LLM_SPLIT_PROVIDER ??
    'mock') as LLMConfig['provider']
  const model = process.env.LLM_VISION_MODEL ?? 'z-ai/glm-5.3-flash'
  const apiKey = process.env[KEY_MAP[provider] ?? ''] ?? ''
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

async function fetchWithTimeout(url: string, init: RequestInit, overrideMs?: number): Promise<Response> {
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
     * **上限必须压在 undici 的 300s 之下**（2026-11-05 实测教训）。
     *
     * Node 内置 fetch（undici）有**自己的** `headersTimeout`，默认 **300s**，
     * 它**独立于** AbortSignal 生效——先到者胜。所以把这里的 `ms` 设成 600s 是没用的：
     * 请求跨过 300s 时 undici 先抛 `fetch failed（UND_ERR_HEADERS_TIMEOUT）`，
     * 看起来像网络坏了，实际是我们的哨兵根本没机会响。
     *
     * 试过传 `dispatcher` 给全局 fetch 来调大它——这个 Node 版本直接回
     * `UND_ERR_INVALID_ARG`（`undici` 也不是本项目依赖，不能 setGlobalDispatcher）。
     * 所以改为**接受 300s 这个天花板**，把请求预算压到它下面，让我们自己的超时先响：
     * 报出来的就是「请求超过 Nms 没有响应」这种能看懂、也能重试的话，
     * 而不是一个只写着 `fetch failed` 的库内异常。
     */
    const capped = Math.min(ms, 290_000)
    const rt = await proxyRuntimeOf()
    if (rt) {
      return await rt.fetch(url, { ...(init as unknown as Record<string, unknown>), signal: AbortSignal.timeout(capped) })
    }
    return await fetch(url, { ...init, signal: AbortSignal.timeout(capped) })
  } catch (e) {
    const err = e as Error
    const name = err.name ?? ''
    const cause = (err as { cause?: { code?: string; message?: string } }).cause
    const why = cause?.code ?? cause?.message
    /**
     * `UND_ERR_HEADERS_TIMEOUT` 也要翻译成「超时」而不是「请求失败」。
     *
     * 它本来就是超时（只是由 undici 的 300s 默认值触发，而不是我们的 AbortSignal），
     * 但原样透出 `fetch failed（UND_ERR_HEADERS_TIMEOUT）` 会让人以为网络/代理坏了，
     * 去查 DNS、查代理、查防火墙——方向全错。实测就是这么被误导过一次。
     */
    if (name === 'TimeoutError' || name === 'AbortError' || why === 'UND_ERR_HEADERS_TIMEOUT') {
      throw new LLMError(
        'LLM_TIMEOUT',
        `请求超过 ${Math.min(ms, 290_000)}ms 没有响应（LLM_TIMEOUT_MS 可调；` +
          'Node 内置 fetch 另有 300s 的 headersTimeout，长生成请分次）',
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
 * 结构化对话：只做传输，不替调用方「吃失败」。
 * 需要自己处理截断（如拆解的「按最后完整节点闭合」）时用这个；其余用 chat()。
 */
export async function chatDetailed(
  cfg: LLMConfig,
  messages: ChatMessage[],
  opts: { json?: boolean; maxTokens?: number; temperature?: number; timeoutMs?: number } = {},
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

  const res = await fetchWithTimeout(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages,
      max_tokens: opts.maxTokens ?? 4096,
      ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
      // 只有显式给了才发：推理模型（deepseek-r1 一类）对 temperature 会报 400。
      // 录入链路一律给 0——同一份卷子两次抽取必须给出同一批题，否则题干指纹与
      // 「这份文件导过没有」的判断全部失效（R37 实测：两次跑出 11 题与 12 题）。
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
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
  opts: { json?: boolean; maxTokens?: number; timeoutMs?: number } = {},
): Promise<string> {
  const r = await chatDetailed(cfg, messages, opts)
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
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number } = {},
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
