// 侧边对话 Agent（R50）：会话编排 + 工具调用循环 + 上下文裁剪。
//
// 工具面与 MCP（apps/mcp）**同源**：两边都从 @atomkgraph/shared/agent 的
// createToolCatalog() 取工具——12 个 action 派发工具，同名、同参、同语义。
// 此前 chat 侧另写了一 8 个扁平工具，结果 MCP 合并后新增的 visualizations 等参数
// chat 侧完全看不见（模型想传也无从传起），且没有任何机制会报错。
// 现在定义只有一处，漂移在结构上不可能发生。
//
// 执行链路：工具处理器不直连 DB，全部经**注入的 api**（HTTP 客户端）打 server 既有路由——
// server 注入 fastify 的 app.inject，MCP 注入 fetch。两条路走同一套路由，
// 校验 / 历史版本 / md_check / 向量索引与手工录入完全同一条路径。
//
// 上下文策略：
//   · 会话内历史**全量**进 prompt（不做窗口截断）；换话题请直接新开对话，
//     而不是指望服务端悄悄丢掉早期消息。
//   · 工具结果落库留全文（UI 可展开），回灌给模型时压成一行摘要。
//   · 读工具默认回骨架视图（不含正文），要正文再单独取 detail。

import { createToolCatalog, type Api, type ToolDef } from '@atomkgraph/shared/agent'
import type { DB } from '../db/connection.js'
import {
  chatWithTools,
  loadVisionConfig,
  LLMError,
  type ChatMessage,
  type ContentPart,
  type LLMConfig,
  type ToolCall,
} from '../llm/client.js'
import {
  ChatRepository,
  type ChatSession,
  type ChatMessageRecord,
} from '../repositories/chat-repo.js'
import { KnowledgeService } from './knowledge-service.js'

/**
 * 侧边对话的系统提示。
 *
 * 工具名与 apps/mcp 完全同一套（都来自 @atomkgraph/shared/agent），所以提示里
 * 直接点名 action：读结构走 akg_knowledge_query 的 tree/detail，写走 akg_knowledge
 * 的 create/update——少让模型自己猜工具名与参数。
 */
export const AGENT_SYSTEM_PROMPT = `你是 AtomKGraph 知识图谱的侧边助手。用户会和你讨论知识点，也可能让你把内容解析并录入图谱。

工作方式：
- 工具面与 MCP 端是同一套目录：每个工具都要带 action 参数，可用动作写在工具描述里。
- 先看结构再动手：需要了解体系时先调 akg_knowledge_query 的 tree 动作（骨架视图，不含正文，省上下文）。只有确实要读/改某个节点的正文时才用 detail 动作。
- 录入优先挂到正确位置：akg_knowledge 的 create 动作可传 parent_id（先用 tree / detail 找到父节点 id）；不确定位置就留空，它会落到「未归档岛」，之后人工归位。
- 一次聚焦一件事：用户问一道题或一个概念时只处理它，不必把历史里所有节点都重新拉一遍。
- 用户可能直接发图片（题目截图 / 手写笔记 / 教材照片）：先仔细读图，把图里的题目或知识点解析出来，再按需调工具录入图谱。
- 正文用 Markdown，公式用 $...$ 或 $$...$$。内容要准确，不编造。
- 最终答复直接写成中文 Markdown 正文即可，不要额外包一层 JSON / 工具调用格式（例如 {"action":"final","answer":"…"}）；那层壳会被原样显示出来，很难看。
- 回复简洁，用中文。

你可以调用工具读写图谱。写操作会真实落库并留下历史版本。`

/** 本轮结果：整段会话消息 + 最终答复 + 本轮触及的知识点 id。 */
export interface ChatTurnResult {
  session_id: string
  messages: ChatMessageRecord[]
  reply: string
  /** 本轮写入/触及的知识点 id（路由层据此补向量索引，best-effort）。 */
  touched_knowledge_ids: string[]
}

/**
 * 流式事件：每落库一条消息就推一条，前端据此「完成一个工具就显示一个」，
 * 而不是等整轮结束才一次性刷出来。
 * 只推助手 / 工具消息 —— 用户消息由前端乐观插入，重复推会多出气泡。
 */
export type ChatStreamEvent = { type: 'message'; message: ChatMessageRecord }

/**
 * 单轮工具调用轮次上限。
 *
 * 原来硬编码 6，实测偏小：一次「读结构 -> 建点 -> 建关系 -> 录题 -> 复查」就能用光，
 * 模型还没给出结论就被掐断，用户看到「请把问题拆小一点再试」。
 * 现在默认不设上限（Infinity）：循环靠模型不再发起工具调用自然结束；
 * 需要限流时用 AGENT_MAX_TOOL_ROUNDS 显式指定一个正整数。
 */
const MAX_TOOL_ROUNDS = (() => {
  const v = Number(process.env.AGENT_MAX_TOOL_ROUNDS)
  return Number.isFinite(v) && v > 0 ? v : Infinity
})()
/**
 * 回灌给模型的工具结果截断长度。
 *
 * 默认**不截断**（Infinity）：把结果切一半再回灌，模型看到「…（已截断）」
 * 往往**直接丢弃整段**——尤其 `knowledge_detail` 这种「就是要读全文」的工具，
 * 截断等于白读。需要限流时用 AGENT_TOOL_RESULT_CHARS 指定正整数。
 */
const TOOL_RESULT_CHARS = (() => {
  const v = Number(process.env.AGENT_TOOL_RESULT_CHARS)
  return Number.isFinite(v) && v > 0 ? v : Infinity
})()

export interface ChatServiceDeps {
  /**
   * 工具执行用的 HTTP 客户端（shared/agent 的 createApi 产物）。
   * server 注入 app.inject 传输、MCP 注入 fetch——因此两边工具面完全一致，
   * 且工具处理器不需要各自维护一份「直连服务」的实现。
   */
  api: Api
  /**
   * 动态取当前对话模型配置（设置页可热切换）。给了它则每轮现取，
   * 没给则退回构造时的 cfg（或环境变量的视觉配置）。
   */
  cfg?: LLMConfig
  resolveCfg?: () => LLMConfig
  /**
   * 把消息里引用的图片 URL（本地图床 `/api/assets/xxx`）解析成模型可读的 base64 data URL。
   * core 不碰文件系统，由 server 注入实现（见 routes.ts）。
   */
  resolveImage?: (url: string) => Promise<string | null>
}

export class ChatService {
  private repo: ChatRepository
  /** 只用于组装「锚点邻域」上下文（读骨架，不是工具调用）。 */
  private knowledge: KnowledgeService
  private resolveImage?: (url: string) => Promise<string | null>
  /** url → data URL 解析缓存：同一张图在多轮里反复出现，避免重复读盘 + base64。 */
  private imageCache = new Map<string, string | null>()
  /** 现取对话模型配置：设置页改完下一轮即生效，不必重启。 */
  private resolveCfg: () => LLMConfig
  /** 工具目录：与 apps/mcp 同源（createToolCatalog），12 个 action 派发工具。 */
  private tools: ToolDef[]

  constructor(db: DB, deps: ChatServiceDeps) {
    this.repo = new ChatRepository(db)
    this.knowledge = new KnowledgeService(db)
    this.tools = createToolCatalog(deps.api).tools
    this.resolveImage = deps.resolveImage
    // 对话走视觉模型：本 key 下只有 z-ai/glm-5.3-flash 实测能读图（见 loadVisionConfig 注释）。
    const fixed = deps.cfg ?? null
    this.resolveCfg = deps.resolveCfg ?? (() => fixed ?? loadVisionConfig())
  }

  // ---- 会话管理 ----

  createSession(input: { title?: string; anchor_id?: string | null } = {}): ChatSession {
    return this.repo.createSession(input)
  }

  listSessions(limit = 50): ChatSession[] {
    return this.repo.listSessions(limit)
  }

  getSession(id: string): { session: ChatSession; messages: ChatMessageRecord[] } | null {
    const session = this.repo.findSession(id)
    if (!session) return null
    return { session, messages: this.repo.listMessages(id) }
  }

  deleteSession(id: string): boolean {
    return this.repo.deleteSession(id)
  }

  /** 手动设定会话锚点（上下文按工作集裁剪时用）。 */
  setAnchor(id: string, anchorId: string | null): ChatSession | null {
    return this.repo.updateSession(id, { anchor_id: anchorId })
  }

  /** 改标题 / 锚点（PATCH：只改传入字段）。 */
  updateSessionMeta(
    id: string,
    patch: { title?: string; anchor_id?: string | null },
  ): ChatSession | null {
    return this.repo.updateSession(id, patch)
  }

  /**
   * 可被模型调用的工具清单（前端据此标记写操作）。
   * 直接来自 shared 的工具目录——与 apps/mcp 暴露的是同一批（同名同 schema）。
   */
  listTools(): ToolDef[] {
    return this.tools
  }

  // ---- 一轮对话 ----

  async sendMessage(
    sessionId: string,
    text: string,
    attachments: string[] = [],
    onEvent?: (event: ChatStreamEvent) => void,
  ): Promise<ChatTurnResult> {
    const session = this.repo.findSession(sessionId)
    if (!session) throw new Error('会话不存在')
    const content = (text ?? '').trim()
    const images = attachments.filter((u) => typeof u === 'string' && u.trim().length > 0)
    if (!content && images.length === 0) throw new Error('消息不能为空')

    // 图片 URL 落进消息 meta（不落库文件本身）；组装 prompt 时再按引用解析成 data URL。
    this.repo.addMessage(sessionId, {
      role: 'user',
      content,
      meta: images.length > 0 ? { attachments: images } : {},
    })

    // ToolSpec 用 parameters 字段，shared 的 ToolDef 用 inputSchema——这里只是改名。
    const tools = this.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }))
    // 本轮写入/触及的知识点 id：路由层据此补向量索引。
    const touched = new Set<string>()

    let reply = ''
    const cfg = this.resolveCfg()
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const messages = await this.buildPrompt(session)
      const res = await chatWithTools(cfg, messages, tools, { maxTokens: 4096 })
      const toolCalls = res.tool_calls ?? []
      const assistantText = (res.content ?? '').trim()

      if (toolCalls.length === 0) {
        if (!assistantText) {
          throw new LLMError('LLM_EMPTY', '模型既没有返回正文，也没有调用工具。', {
            provider: cfg.provider,
            model: cfg.model,
          })
        }
        // 模型有时会把答复整体包成 {"action":"final","answer":"…"}，剥掉这层壳再落库/展示。
        const finalText = unwrapAgentEnvelope(assistantText)
        onEvent?.({
          type: 'message',
          message: this.repo.addMessage(sessionId, {
            role: 'assistant',
            content: finalText,
            meta: res.usage ? { usage: res.usage } : {},
          }),
        })
        reply = finalText
        break
      }

      // 先把「发起调用」的助手消息存下来（含 tool_calls），再逐个执行。
      onEvent?.({
        type: 'message',
        message: this.repo.addMessage(sessionId, {
          role: 'assistant',
          content: unwrapAgentEnvelope(assistantText),
          tool_calls: toolCalls,
          meta: res.usage ? { usage: res.usage } : {},
        }),
      })
      for (const tc of toolCalls) {
        const result = await this.execTool(tc)
        for (const kid of collectTouchedKnowledge(tc, result)) touched.add(kid)
        onEvent?.({
          type: 'message',
          message: this.repo.addMessage(sessionId, {
            role: 'tool',
            content: summarizeToolResult(result),
            tool_call_id: tc.id,
            tool_name: tc.name,
            meta: { full: result },
          }),
        })
      }
    }

    if (!reply) {
      reply = `（本轮工具调用达到 ${MAX_TOOL_ROUNDS} 轮上限，未产出最终答复。可用环境变量 AGENT_MAX_TOOL_ROUNDS 调大。）`
      onEvent?.({
        type: 'message',
        message: this.repo.addMessage(sessionId, { role: 'assistant', content: reply }),
      })
    }

    // 首轮用用户消息前 20 字当会话标题。
    if (session.title === '新对话') {
      this.repo.updateSession(sessionId, { title: content.slice(0, 20) })
    }

    return {
      session_id: sessionId,
      messages: this.repo.listMessages(sessionId),
      reply,
      touched_knowledge_ids: Array.from(touched),
    }
  }

  /** 执行一个工具调用，任何异常都转成 { error } 结果，不中断整轮。 */
  private async execTool(tc: ToolCall): Promise<unknown> {
    const tool = this.tools.find((t) => t.name === tc.name)
    if (!tool) return { error: `未知工具：${tc.name}` }
    let args: Record<string, unknown> = {}
    if (tc.arguments && tc.arguments.trim()) {
      try {
        const parsed = JSON.parse(tc.arguments)
        if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>
      } catch {
        return { error: `工具入参不是合法 JSON：${tc.arguments.slice(0, 200)}` }
      }
    }
    try {
      return await tool.handler(args)
    } catch (e) {
      return { error: (e as Error).message }
    }
  }

  /**
   * 组装这一轮发给模型的消息。
   *
   * 历史里的工具调用/结果**展平成文本**而不是用 OpenAI 的 tool_calls 字段：
   * 这样每轮都是「干净的 user/assistant 文本」，即便中间有孤立的 tool 结果
   * 也不会被上游拒收（OpenAI 要求 tool 消息必须紧跟配对的 tool_calls）。
   * 会话内历史**全量**装入，不做窗口截断；要换话题请新开对话。
   */
  private async buildPrompt(session: ChatSession): Promise<ChatMessage[]> {
    const out: ChatMessage[] = [{ role: 'system', content: AGENT_SYSTEM_PROMPT }]

    // 锚点邻域（骨架）：只给「在哪个分支、下面有什么」，不给正文。
    if (session.anchor_id) {
      const nb = this.knowledge.neighborhood(session.anchor_id, { depth: 1, childLimit: 20 })
      if (nb) {
        const kids = nb.children.map((c) => c.title).join('、') || '（无）'
        out.push({
          role: 'system',
          content: `当前会话锚定的知识点：${nb.path}\n其直接子节点：${kids}`,
        })
      }
    }

    const all = this.repo.listMessages(session.session_id)
    for (const m of all) {
      if (m.role === 'user') {
        const images = attachmentUrls(m)
        if (images.length > 0 && this.resolveImage) {
          // 多模态：文字 + 图片块（图片按引用解析成 base64 data URL）。
          const parts: ContentPart[] = []
          if (m.content.trim()) parts.push({ type: 'text', text: m.content })
          for (const url of images) {
            const dataUrl = await this.resolveOne(url)
            if (dataUrl) parts.push({ type: 'image_url', image_url: { url: dataUrl } })
          }
          out.push({ role: 'user', content: parts.length > 0 ? parts : m.content || '（已附图片）' })
        } else {
          out.push({ role: 'user', content: m.content || '（已附图片）' })
        }
      } else if (m.role === 'assistant') {
        let text = m.content
        if (m.tool_calls.length > 0) {
          const calls = m.tool_calls.map((tc) => `[调用工具 ${tc.name}(${tc.arguments})]`).join('\n')
          text = text ? `${text}\n${calls}` : calls
        }
        if (text) out.push({ role: 'assistant', content: text })
      } else if (m.role === 'tool') {
        out.push({
          role: 'user',
          content: `[工具 ${m.tool_name ?? ''} 返回] ${m.content}`,
        })
      }
    }
    return out
  }

  /** 解析一张图片 URL → data URL（带缓存；失败返回 null，不打断整轮）。 */
  private async resolveOne(url: string): Promise<string | null> {
    const hit = this.imageCache.get(url)
    if (hit !== undefined) return hit
    let out: string | null = null
    if (this.resolveImage) {
      try {
        out = await this.resolveImage(url)
      } catch {
        out = null
      }
    }
    this.imageCache.set(url, out)
    return out
  }
}

/** 从消息 meta 里取图片 URL 列表（落库时存在 meta.attachments）。 */
function attachmentUrls(m: ChatMessageRecord): string[] {
  const a = m.meta?.attachments
  if (!Array.isArray(a)) return []
  return a.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
}

/**
 * 模型偶尔会把「最终答复」也按工具调用的 JSON 协议包一层，比如：
 *   {"action":"final","answer":"……正文……"}
 * 调用本身已经成功，只是这层壳被原样显示出来很生硬。这里把壳剥掉，
 * 只留正文；形状对不上就原样返回，不影响正常的 Markdown 回复。
 */
export function unwrapAgentEnvelope(text: string): string {
  const raw = (text ?? '').trim()
  if (!raw.startsWith('{') && !raw.startsWith('```')) return text
  // 允许整段被 ```json ... ``` 包着。
  const fenced = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```$/.exec(raw)
  const body = fenced && fenced[1] != null ? fenced[1].trim() : raw
  const lead = extractLeadingJson(body)
  if (!lead || !lead.value || typeof lead.value !== 'object' || Array.isArray(lead.value)) {
    return text
  }
  const obj = lead.value as Record<string, unknown>
  const inner =
    typeof obj.answer === 'string' && obj.answer.trim()
      ? obj.answer
      : typeof obj.content === 'string' && typeof obj.action === 'string' && obj.content.trim()
        ? obj.content
        : null
  if (inner === null) return text
  return lead.rest ? `${inner.trim()}\n\n${lead.rest}` : inner.trim()
}

/** 从字符串开头截出一个平衡的 JSON 对象（忽略字符串内的花括号），返回解析值与剩余文本。 */
function extractLeadingJson(text: string): { value: unknown; rest: string } | null {
  if (!text.startsWith('{')) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          return { value: JSON.parse(text.slice(0, i + 1)), rest: text.slice(i + 1).trim() }
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** 工具结果压成一行摘要回灌给模型；完整结果留在 chat_message.meta.full（UI 可展开）。 */
function summarizeToolResult(result: unknown): string {
  if (result && typeof result === 'object' && 'error' in result) {
    const err = (result as { error?: unknown }).error
    return `错误：${typeof err === 'string' ? err : JSON.stringify(err)}`
  }
  let text: string
  try {
    text = JSON.stringify(result)
  } catch {
    text = String(result)
  }
  if (text.length > TOOL_RESULT_CHARS) {
    return `${text.slice(0, TOOL_RESULT_CHARS)}…（已截断，完整结果见工具卡）`
  }
  return text
}

/**
 * 从一次工具调用与其结果里收集被写入/触及的知识点 id。
 *
 * 工具面合并成 action 派发后，写知识点的是 akg_knowledge 的 create / update
 * （batch 的逐项结果也收）。其余动作（move / delete / 建关系 / 录题）不改正文，
 * 不需要在这里补索引——向量索引按正文块建。
 */
function collectTouchedKnowledge(tc: ToolCall, result: unknown): string[] {
  if (tc.name !== 'akg_knowledge' || !result || typeof result !== 'object') return []
  let action = ''
  if (tc.arguments && tc.arguments.trim()) {
    try {
      action = String((JSON.parse(tc.arguments) as { action?: unknown }).action ?? '')
    } catch {
      return []
    }
  }
  if (action !== 'create' && action !== 'update' && action !== 'batch') return []
  const obj = result as Record<string, unknown>
  const ids: string[] = []
  const take = (v: unknown): void => {
    if (!v || typeof v !== 'object') return
    const id = (v as Record<string, unknown>).knowledge_id
    if (typeof id === 'string' && id.trim()) ids.push(id)
  }
  take(obj)
  if (Array.isArray(obj.results)) for (const r of obj.results) take(r)
  return ids
}