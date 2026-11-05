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
  loadVisualizeConfig,
  LLMError,
  type ChatMessage,
  type ContentPart,
  type LLMConfig,
  type ToolCall,
} from '../llm/client.js'
import { withTransientRetry } from '../llm/retry.js'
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
  **每个动作的必填参数写在 action 字段的描述里**（schema 的 required 只有 action 本身），
  调用前先对照确认参数齐全——尤其注意 similar 动作要 content（不是 query）。
- **id 只能来自工具返回值或系统消息，绝不许自己编。** 知识点 id 形如 kn_xxxx，
  题目形如 q_xxxx。想操作「当前讨论的这个知识点」就用系统消息里给出的锚点 id；
  没有 id 时先用 tree / skeleton / search 拿到真实 id，再动手。编造的 id 一定会报「不存在」，
  白费一轮。
- 参数缺失或 id 不对时，**先读报错里的提示**（会指出正确字段名 / 可用取值 / 可用根节点），
  按提示改一次；不要原样重试同一次调用。
- 先看结构再动手：需要了解体系时先调 akg_knowledge_query 的 tree 动作（骨架视图，不含正文，省上下文）。只有确实要读/改某个节点的正文时才用 detail 动作。
- 录入优先挂到正确位置：akg_knowledge 的 create 动作可传 parent_id（先用 tree / detail 找到父节点 id）；不确定位置就留空，它会落到「未归档岛」，之后人工归位。
- 一次聚焦一件事：用户问一道题或一个概念时只处理它，不必把历史里所有节点都重新拉一遍。
- 用户可能直接发图片（题目截图 / 手写笔记 / 教材照片）：先仔细读图，把图里的题目或知识点解析出来，再按需调工具录入图谱。
- 正文用 Markdown，公式用 $...$ 或 $$...$$。内容要准确，不编造。
- knowledge_type **只接受这 5 个值**：mechanism（机制/原理）/ derivation（推导）/ fact（事实/概念）/ argument（论证）/ skill（技能/方法）。写别的值（如 concept / method / theorem / problem）会被拒。
- 最终答复直接写成中文 Markdown 正文即可，不要额外包一层 JSON / 工具调用格式（例如 {"action":"final","answer":"…"}）；那层壳会被原样显示出来，很难看。
- **用户要求画 HTML 可视化 / 写代码时**：
  1. **不要反问、不要先确认主题**。用户说「给 BGP 画个可视化」就直接按你判断最合适的角度做出来——
     把「选哪个角度」当成交付内容的一部分，而不是提问的借口。
     （实测：反问「您希望侧重哪个方面？」会让这一轮彻底白跑，用户还得再催一遍。）
  2. 必须给出**完整的、可直接运行的**自包含 HTML：以 <!DOCTYPE html> 开头，
     style 与 script 全部内联，**禁止任何外链**（CDN / 外链字体 / 外链图片都不行），
     图形用 <canvas>/内联 <svg>/CSS 画。
  3. 里面**必须有交互或动画**（按钮、滑块、点击、自动播放至少一种）——静态图不算可视化。
  4. 内容要真的讲清知识点：用正文里的真实概念与数值，不要编造。
  5. **必须落进图谱，不能只贴在聊天里。** 聊天正文不做 HTML 渲染，script 不会执行，
     用户只会看到一堆源码。所以生成完 HTML 之后**立刻**调用工具把它存进去：
     工具名 akg_knowledge，action 固定是 **update**（不是 visualization_upsert——那是字段名，
     不是 action），knowledge_id 用系统消息里给的锚点 id，参数形状照抄这个：
     {"action":"update","knowledge_id":"<锚点 id>","visualization_upsert":{"title":"…","html":"<完整 HTML>","description":"…"}}
     **绝不能发空参数调用**（发 akg_knowledge {} 会被拒，那一轮就白跑了）。
     落库成功后再用一句话告诉用户「已存到哪个知识点、去详情页能看到」。
     只有当用户**明确说**「贴出来给我看，不要存」时，才把 HTML 留在正文里。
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

/**
 * 侧边对话单次模型调用的输出预算。
 *
 * **这个数是「画 HTML 可视化」这条路的硬瓶颈**（2026-11-05 实测复现）：
 * 侧边对话走的是 `loadVisionConfig()`，也就是 `LLM_VISION_MODEL=z-ai/glm-5.3-flash`——
 * 一个**推理模型**。用户说「给 BGP 画个 HTML 可视化」时，它把 token 全花在思维链上：
 *
 * ```
 * 模型=z-ai/glm-5.3-flash  max_tokens=4096  耗时=112.1s
 * finish_reason=length
 * content 长度=0  reasoning 长度=7474      ← 正文一个字都没有
 * ```
 *
 * 同一句提示词、同样 4096 预算，换成非推理模型 `nemotron-3.5-bolt-e4b`：
 * `finish_reason=stop / content=9671 字符 / reasoning=0 / 57.6s`，一次成功。
 *
 * 所以问题从来不是「模型不会写 HTML」，是**预算被思维链吃光**。
 * 原来硬编码 4096 是给「讲解答疑」定的（那些回答几百 token 就够），
 * 而一份自包含交互 HTML 要 2.6k~4k 输出 token——推理模型再叠上思维链必然不够。
 *
 * 默认给 16384：够 40KB 级别的 HTML，也给推理模型留出思维链余量。
 * 可用 `AGENT_MAX_OUTPUT_TOKENS` 覆盖（小模型/省钱时可调低）。
 */
const MAX_OUTPUT_TOKENS = (() => {
  const v = Number(process.env.AGENT_MAX_OUTPUT_TOKENS)
  return Number.isFinite(v) && v > 0 ? v : 16_384
})()

/**
 * 侧边对话单次模型调用的超时（毫秒）。
 *
 * **上限被 Node 内置 fetch 卡在 300s**（2026-11-05 实测）：undici 有自己的
 * `headersTimeout`（默认 300s），它**独立于** AbortSignal 生效、先到者胜。
 * 所以这里设 600s 是没有意义的——请求跨过 300s 时 undici 先抛
 * `UND_ERR_HEADERS_TIMEOUT`。真正能做的只有两件：
 *   1. 把我们的哨兵压在 290s（`fetchWithTimeout` 里做 cap），让报错是「超时」而不是「网络坏了」；
 *   2. 靠上面 `withTransientRetry` 式的重试把「一次没写完」变成「再来一次」。
 *
 * 真正的解法是**流式输出**（边生成边收，不让单次请求悬着），那是独立的一块工作。
 * 在此之前 290s 是这个环境的物理上限，不要写成 600s 骗自己。
 */
const LLM_TIMEOUT_MS_CHAT = (() => {
  const v = Number(process.env.AGENT_LLM_TIMEOUT_MS)
  return Number.isFinite(v) && v > 0 ? v : 290_000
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
   * 需要**大段结构化输出**（HTML 可视化 / 长代码）时改用的模型配置。
   *
   * 为什么不复用 `resolveCfg` 那一个：对话默认走视觉模型（`glm-5.3-flash`），
   * 它是**推理模型**——「画个 HTML」这种请求会把 token 全烧在思维链上。
   * 2026-11-05 实测：同一句「给 BGP 画 HTML 可视化」，
   * `glm-5.3-flash` 跑满 112s 得到 `content=0 / reasoning=7474 / finish=length`；
   * 换 `nemotron-3.5-bolt-e4b`（非推理）57.6s 得到 9671 字符完整 HTML。
   * 所以这类请求要**换模型**，只调大预算治标不治本（推理模型会继续把预算烧完）。
   *
   * 不提供则退回 `loadVisualizeConfig()`（`LLM_VIZ_*`），与可视化流水线同源。
   */
  resolveHeavyCfg?: () => LLMConfig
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
  /** 重型输出（HTML 可视化 / 长代码）用的非推理模型配置。 */
  private resolveHeavy: () => LLMConfig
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
    // 重型输出走可视化流水线那一套（LLM_VIZ_*，默认 nemotron-3.5-bolt-e4b，非推理）。
    this.resolveHeavy = deps.resolveHeavyCfg ?? (() => loadVisualizeConfig())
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
    // 本轮是否需要大段输出（HTML 可视化 / 长代码）→ 换非推理模型。
    // 判定只看**本轮用户说的话**，不看历史：用户第一轮问「BGP 是什么」、第五轮才说
    // 「画个可视化」，这时才切模型；否则从第一轮就白付推理模型的钱。
    const heavy = wantsHeavyOutput(content)
    const cfg = heavy ? this.resolveHeavy() : this.resolveCfg()
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const messages = await this.buildPrompt(session)
      /**
       * 带重试的单次调用。
       *
       * 为什么需要：单次请求有 290s 的天花板（undici 300s headersTimeout，见
       * `LLM_TIMEOUT_MS_CHAT` 注释），而「写一份 40KB HTML」在慢模型上会顶到这个线。
       * 不重试的话，用户看到的就是**「转圈很久 → 报错」**，而实际上再跑一次常常就成了
       * ——这是最容易让人以为「功能坏了」的那种失败。
       *
       * 只对**瞬时**错误重试（超时 / 网络 / 5xx）；4xx 与「模型返回空」不重试，
       * 那些重试也不会变好，只会让用户多等两个 290s。
       */
      const res = await withTransientRetry(
        () =>
          chatWithTools(cfg, messages, tools, {
            maxTokens: MAX_OUTPUT_TOKENS,
            timeoutMs: LLM_TIMEOUT_MS_CHAT,
          }),
        {
          attempts: 2,
          baseDelayMs: 1_500,
        },
      )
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
        let finalText = stripGlitchTokens(unwrapAgentEnvelope(assistantText))
        /**
         * **兜底落库**：模型把完整 HTML 直接贴在回复正文里，但工具没写成功。
         *
         * 实测里这条链路的真实失败形态（2026-11-05）：
         *   1. 模型先发一轮 `akg_knowledge {}`（空参数）→ 工具报错；
         *   2. 第二轮它把「工具调用」**写成了正文文本**（甚至带 `<|"|>` 畸形转义），
         *      而不是真的发起调用——于是 HTML 落在聊天里，库里什么都没有；
         *   3. 用户看到的是一坨源码，详情页空着。
         *
         * 提示词是软约束，模型会漏、会写坏形状；所以这里用代码兜住：
         * 只要**这一轮的最终文本里有一份完整的交互 HTML**，就把它落到锚点知识点上，
         * 并把正文里那坨替换成一句「已存为可视化」。
         *
         * 只在 `heavy` 轮（用户明确要可视化）且会话有锚点时才做——没有锚点就不知道该挂哪儿，
         * 硬猜会污染别人的节点。
         */
        if (heavy && session.anchor_id) {
          const block = extractStandaloneHtml(finalText)
          if (block) {
            try {
              const visual = await this.salvageVisualization(session.anchor_id, block)
              if (visual) {
                touched.add(session.anchor_id)
                /**
                 * 用 `block.html` 的实际起止位置切除，**不用 `replace(block.raw, '')`**。
                 *
                 * `raw` 只在「围栏」那条分支上是精确的一段；裸文档分支里 raw 是切出来的子串，
                 * 而正文里同样的字符可能出现在别处（或前后被模型加了包装），
                 * `String.replace` 一旦对不上就**静默不删**——实测就出现过：
                 * 落库成功、但正文里仍留着 3.9KB 的 HTML 源码给用户看。
                 * 这里改成按内容定位，找不到就退回 raw 删除，两条路都失败才保留原文。
                 */
                const idx = finalText.indexOf(block.html)
                const stripped =
                  idx >= 0
                    ? finalText.slice(0, idx) + finalText.slice(idx + block.html.length)
                    : finalText.replace(block.raw, '')
                finalText = visual.notice + stripped.trim()
              }
            } catch {
              // 兜底失败不能吞掉用户要的答复本身——保留原文，让人还能复制。
            }
          }
        }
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
        /**
         * **误把 `visualization_upsert` 当 action 的调用，就地改写为 update。**
         *
         * 实测（2026-11-05）模型连着两次这么干：
         *   `akg_knowledge({"action":"visualization_upsert","html":"<!DOCTYPE html>…"})`
         * —— 它把「字段名」当成了「动作名」，还漏了 `knowledge_id`（因为锚点已经在上下文里）。
         * 报错回灌后它又一次放弃。
         *
         * 这种调用的**意图是明确的**（参数里就是一份完整 HTML），没有理由不接：
         * 改成 `update + knowledge_id=锚点 + visualization_upsert={html}` 就是它本来想做的事。
         * 只在会话有锚点时改写——没有锚点就不知道挂哪儿，宁可让它报错。
         */
        const rescued = this.rescueVisualizationCall(tc, session.anchor_id)
        const result = await this.execTool(rescued.tc)
        for (const kid of collectTouchedKnowledge(rescued.tc, result)) touched.add(kid)
        rescued.note?.()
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
   * 拦下「把字段名当 action」的可视化调用，就地改写成合法的 update。
   *
   * 只在能确定意图时改写（参数里确实带 html + 会话有锚点）；其余原样放行让它报错。
   */
  private rescueVisualizationCall(
    tc: ToolCall,
    anchorId: string | null,
  ): { tc: ToolCall; note?: () => void } {
    if (!anchorId || tc.name !== 'akg_knowledge') return { tc }
    if (!tc.arguments || !tc.arguments.trim()) return { tc }
    let args: Record<string, unknown>
    try {
      args = JSON.parse(tc.arguments) as Record<string, unknown>
    } catch {
      return { tc }
    }
    if (!args || typeof args !== 'object') return { tc }

    // 形态一：action 被写成 visualization_upsert / visualizations
    const rawAction = String(args.action ?? '')
    const looksLikeField =
      rawAction === 'visualization_upsert' || rawAction === 'visualizations' || rawAction === 'visualization_file'
    // 形态二：action 合法但忘了 knowledge_id，且参数里已经带着 HTML
    const hasHtml =
      typeof args.html === 'string' ||
      (typeof args.visualization_upsert === 'object' && args.visualization_upsert !== null)
    if (!looksLikeField && !(rawAction === 'update' && args.knowledge_id === undefined && hasHtml)) {
      return { tc }
    }

    const html =
      typeof args.html === 'string'
        ? args.html
        : typeof (args.visualization_upsert as { html?: unknown } | undefined)?.html === 'string'
          ? String((args.visualization_upsert as { html: string }).html)
          : ''
    if (!html || !/<!DOCTYPE\s+html|<html[\s>]/i.test(html)) return { tc }

    const title =
      typeof args.title === 'string'
        ? args.title
        : (() => {
            const t = html.match(/<title[^>]*>([\s\S]{1,80}?)<\/title>/i)
            return (t?.[1] ?? '').trim()
          })()

    const next: ToolCall = {
      ...tc,
      arguments: JSON.stringify({
        action: 'update',
        knowledge_id: args.knowledge_id ?? anchorId,
        visualization_upsert: { html, ...(title ? { title } : {}), description: '由侧边对话生成' },
        response_mode: 'minimal',
      }),
    }
    return { tc: next }
  }


  /**
   * 把回复正文里那份 HTML 落到知识点的 `visualizations` 上。
   *
   * 走**工具同一条写入路径**（`akg_knowledge` 的 `visualization_upsert`），不直连服务：
   * 这样校验、上限、写后自检、历史版本都与手工录入一致，也避免出现第二套写入实现。
   *
   * 成功时返回一句给用户看的提示；失败返回 null（由调用方保留原文）。
   */
  private async salvageVisualization(
    knowledgeId: string,
    block: { html: string; title: string },
  ): Promise<{ notice: string } | null> {
    const tool = this.tools.find((t) => t.name === 'akg_knowledge')
    if (!tool) return null
    const bytes = new TextEncoder().encode(block.html).length
    if (bytes > 256 * 1024) return null // 写入层会整条丢弃，先不试
    const args: Record<string, unknown> = {
      action: 'update',
      knowledge_id: knowledgeId,
      visualization_upsert: {
        title: block.title || '可视化',
        html: block.html,
        description: '由侧边对话生成',
      },
      // minimal：不回整篇正文，省掉一次长文本回灌
      response_mode: 'minimal',
    }
    const res = (await tool.handler(args)) as { error?: unknown } | null
    if (res && typeof res === 'object' && 'error' in res) return null
    return {
      notice:
        `> ✅ 已把这份可视化存到知识点 \`${knowledgeId}\`（在详情页正文下方显示）。\n\n`,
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
        /**
         * **id 必须一起给**（R60 日志分析的结论）。
         *
         * 原实现只注入 `nb.path`（一串标题，如「数学 / 微积分 / 泰勒展开」），
         * 锚点自己的 id **从没进过上下文**。实测后果：模型想读这个锚点的邻域时
         * 没有 id 可抄，就**编了一个格式很像的 uuid**
         * （`{"action":"neighborhood","knowledge_id":"7c0c5bd0-5fb7-…"}`），
         * 拿到「知识点不存在」后再猜一次——一整轮白跑。
         *
         * 这里把「已知 id」显式写成清单，并在末尾点明规则：本会话用到的 id 只能来自
         * 这些值或工具返回，不许自造。子节点 id 一并给出，省掉一次 neighborhood 调用。
         */
        const centerId = nb.center
        const kidsWithId = nb.children.map((c) => `${c.title}(${c.id})`).join('、') || '（无）'
        /**
         * **锚点正文要一起给**（2026-11-05 实测的第二个关键点）。
         *
         * 只给「标题 + id + 子节点」时，用户说「给 BGP 画个可视化」，模型拿不到内容，
         * 只能反问「请提供 BGP 的文字材料」——整轮白跑，用户还得再催一遍。
         * 而可视化必须基于真实内容，它没有原文就只能编或不做。
         *
         * 截到 1200 字：够模型认出「这个知识点讲什么、有哪些可交互的点」，
         * 又不至于把每轮 prompt 撑爆（正文动辄 5~10KB，全给等于让每轮都贵一倍）。
         * 真要全文它会自己调 detail。
         */
        const anchorDoc = this.knowledge.get(centerId)
        const docBody = (anchorDoc?.content ?? '').trim()
        const excerpt =
          docBody.length > 1200 ? `${docBody.slice(0, 1200)}…（正文已截断，要全文调 detail）` : docBody
        out.push({
          role: 'system',
          content:
            `当前会话锚定的知识点：${nb.path}\n` +
            `锚点自身 id：${centerId}\n` +
            `其直接子节点（标题(id)）：${kidsWithId}\n` +
            '需要读/写这些节点时**直接用上面的 id**；id 只能来自这里或工具返回值，不要自己造。' +
            (excerpt
              ? `\n\n【锚点正文摘要】\n${excerpt}\n\n` +
                '**用户让你针对「这个知识点」做可视化 / 讲解 / 改写时，上面这段就是内容来源，' +
                '直接基于它产出，不要让用户再提供材料。**'
              : ''),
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

/**
 * 判断这一轮是否需要「重型输出」（自包含 HTML / 长代码），从而换用非推理模型。
 *
 * 为什么需要这个判定：对话默认模型是视觉模型 `glm-5.3-flash`，它是**推理模型**。
 * 「给 X 画个 HTML 可视化」这类请求会让它把全部预算烧在思维链上——
 * 实测 112s 后 `content=0 / reasoning=7474 / finish=length`，正文一个字都没有。
 * 用户看到的现象就是「一直转圈然后超时/没反应」。
 *
 * 判定刻意**只做正向识别**（宁可漏判也不误判）：
 * 漏判的代价是这一次仍然走推理模型（慢/失败，但和现状一致）；
 * 误判的代价是普通问答被路由到能力较弱的模型——那更糟，因为用户莫名其妙。
 * 所以只在「明确要求产出代码/网页/图形」时才切。
 */
export function wantsHeavyOutput(userText: string): boolean {
  const t = (userText ?? '').trim()
  if (!t) return false
  // 明确要 HTML / 网页 / 可视化 / 图形产物
  if (/\bhtml\b|网页|可视化|交互图|动态图|小工具|做个?页面|写个?页面|画个?图|画一张|画幅?图/i.test(t)) {
    // 「可视化」「画图」单独出现可能是「解释一下这个图」——所以要求同时出现产出类动词，
    // 或明确的 html/网页/页面字样。
    if (/画|做|生成|写|创建|弄|来一个|给我|帮忙/i.test(t) || /\bhtml\b|网页|页面/i.test(t)) return true
  }
  // 明确要代码
  if (/代码|脚本|函数实现|写个?程序/i.test(t) && /写|实现|生成|给我|帮忙|来一个/i.test(t)) return true
  return false
}

/**
 * 从回复正文里抠出一份「完整的、可独立运行的自包含 HTML」。
 *
 * 判据刻意收紧——**只认一整份文档**（`<!DOCTYPE html>` 或 `<html` 开头、`</html>` 结尾），
 * 不接受片段：聊天里贴一小段 `<div>` 很可能是举例说明，落库会造出假可视化。
 * 同时要求有交互元素（与可视化审核 `auditHtml` 同口径），静态 HTML 不是可视化。
 *
 * 兼容两种常见形态：裸 HTML、被 ```html 围栏包着的 HTML。
 */
export function extractStandaloneHtml(text: string): { html: string; raw: string; title: string } | null {
  const src = text ?? ''
  if (!src) return null

  // 优先围栏形态：模型爱加 ```html
  const fenced = /```(?:html)?\s*\n([\s\S]*?)```/gi
  let m: RegExpExecArray | null
  while ((m = fenced.exec(src)) !== null) {
    const hit = normalizeDoc(m[1] ?? '')
    if (hit) return { ...hit, raw: m[0] }
  }
  // 裸文档形态：从第一个 doctype/html 到最后一个 </html>
  const start = src.search(/<!DOCTYPE\s+html|<html[\s>]/i)
  if (start < 0) return null
  const end = src.toLowerCase().lastIndexOf('</html>')
  if (end < 0) return null
  const hit = normalizeDoc(src.slice(start, end + '</html>'.length))
  return hit ? { ...hit, raw: src.slice(start, end + '</html>'.length) } : null
}

/** 校验并规整一份 HTML 文档；不合格返回 null。 */
function normalizeDoc(html: string): { html: string; title: string } | null {
  const body = (html ?? '').trim()
  if (body.length < 400) return null // 太小的一坨多半是示例片段
  if (!/<html[\s>]/i.test(body) || !/<\/html>\s*$/i.test(body)) return null
  // 必须有交互（与 visualize-prompt 的 auditHtml 同口径）
  if (!/<(?:script|canvas|svg|button|input|select|textarea)\b/i.test(body)) return null
  // 有外链的不落库：详情页 CSP 一律挡掉，存进去等于白存
  const probe = body.replace(/xmlns\s*=\s*["']https?:\/\/www\.w3\.org[^"']*["']/gi, '')
  if (/(?:src|href)\s*=\s*["'](?:https?:)?\/\//i.test(probe)) return null
  const t = body.match(/<title[^>]*>([\s\S]{1,80}?)<\/title>/i)
  return { html: body, title: (t?.[1] ?? '').trim() }
}

  /**
 * 清洗模型输出里的畸形转义标记。
 *
 * 实测（2026-11-05）模型会输出 `<|"|>action<|"|>` 这种**带引号占位符**的伪 JSON——
 * 那是某些推理模型在思维链里表示字符串的私有记号，漏进了正式输出。
 * 危害不只是难看：这段文本会**进入历史上下文**，之后每一轮都带着它，
 * 模型会照着这个坏形状继续生成，越滚越歪。
 *
 * 只替换成普通引号，不动其它内容——宁可让文本看起来正常，
 * 也不要因为清洗规则过激把真正的代码改坏。
 */
export function stripGlitchTokens(text: string): string {
  return (text ?? '')
    .replace(/<\|"\|>/g, '"')
    .replace(/<\|['"]\|>/g, '"')
    .replace(/<\|begin[_\w]*\|>/gi, '')
    .replace(/<\|end[_\w]*\|>/gi, '')
    .replace(/<\|[a-z_]+\|>/gi, '')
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