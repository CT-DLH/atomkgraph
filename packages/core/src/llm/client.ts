// LLM 客户端（权威版本）：不依赖第三方 SDK，直接用 fetch 调各 provider 的 OpenAI 兼容接口。
// 计划书降级策略：AI 功能必须依赖在线 API，无 key 时降级为 mock（仅跑通流程）。

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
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

/** Mock 模式：无 API key 时返回可预测的占位响应，便于跑通流程。 */
function mockResponse(messages: ChatMessage[]): string {
  const last = messages[messages.length - 1]?.content ?? ''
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

/** 统一对话接口；anthropic 走其原生 messages API，其余走 OpenAI 兼容。 */
export async function chat(
  cfg: LLMConfig,
  messages: ChatMessage[],
  opts: { json?: boolean; maxTokens?: number } = {},
): Promise<string> {
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    return mockResponse(messages)
  }

  if (cfg.provider === 'anthropic') {
    const res = await fetch(`${cfg.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: opts.maxTokens ?? 4096,
        system: messages.find((m) => m.role === 'system')?.content,
        messages: messages.filter((m) => m.role !== 'system'),
      }),
    })
    if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`)
    const data = (await res.json()) as { content: Array<{ text: string }> }
    return data.content.map((c) => c.text).join('')
  }

  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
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
    }),
  })
  if (!res.ok) throw new Error(`${cfg.provider} ${res.status}: ${await res.text()}`)
  const data = (await res.json()) as { choices: Array<{ message: { content: string } }> }
  return data.choices[0]?.message.content ?? ''
}
