// 前端 API 客户端（薄封装，开发时经 Vite 代理到 server）

import type {
  Knowledge,
  Tag,
  Draft,
  DraftProcessResult,
  Comment,
  CommentGenerationResult,
  CommentTargetType,
  QuestionAnalysis,
  SubQuestion,
  Relation,
  RelationType,
  ReviewStatus,
  ReferenceSearchResult,
  KnowledgeVisual,
} from '@atomkgraph/shared'

export interface TreeNode {
  knowledge: Knowledge
  children: TreeNode[]
}

export interface TagTreeNode extends Tag {
  children: TagTreeNode[]
}

/** 上传图片（本地图床），返回可引用的 URL。 */
export async function uploadImage(file: File): Promise<{ ok: boolean; url: string }> {
  const fd = new FormData()
  fd.append('file', file)
  const res = await fetch('/api/upload-image', { method: 'POST', body: fd })
  if (!res.ok) {
    const body = await res.text()
    let msg = `HTTP ${res.status}`
    try {
      msg = (JSON.parse(body) as { error?: string }).error ?? msg
    } catch {
      /* keep default */
    }
    throw new Error(msg)
  }
  return (await res.json()) as { ok: boolean; url: string }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init)
  if (!res.ok) {
    const body = await res.text()
    let msg = `HTTP ${res.status}`
    try {
      msg = (JSON.parse(body) as { error?: string }).error ?? msg
    } catch {
      /* 保持默认消息 */
    }
    throw new Error(msg)
  }
  return (await res.json()) as T
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export const api = {
  tree: (rootId?: string) =>
    req<TreeNode[]>(`/api/knowledge/tree${rootId ? `?rootId=${encodeURIComponent(rootId)}` : ''}`),
  create: (payload: {
    title: string
    parent_id?: string | null
    content?: string
    tag_ids?: string[]
    /** R10：存为未归档的孤立点（渐进式建树，不必决定父节点）。 */
    is_orphan?: boolean
    /** R24 参考文献（一行一条）。 */
    references?: string[]
  }) => req<Knowledge>('/api/knowledge', json('POST', payload)),
  /** 未归档的孤立知识点（R10「未归档岛」），附其标签名。 */
  orphans: () =>
    req<Array<{ knowledge: Knowledge; tags: Array<{ tag_id: string; name: string }> }>>(
      '/api/knowledge/orphans',
    ),
  detail: (id: string) =>
    req<{ knowledge: Knowledge; relations: unknown[]; tags: Tag[] }>(
      `/api/knowledge/${encodeURIComponent(id)}`,
    ),
  /**
   * 知识点邻域（详情页小图谱）：祖先链 + 自身 + 一层子节点。
   * 后端的索引查询，不拉全树，也不带正文。
   */
  neighborhood: (id: string, params?: { depth?: number; childLimit?: number }) => {
    const p = new URLSearchParams()
    if (params?.depth != null) p.set('depth', String(params.depth))
    if (params?.childLimit != null) p.set('child_limit', String(params.childLimit))
    const qs = p.toString()
    return req<NeighborhoodResult>(
      `/api/knowledge/${encodeURIComponent(id)}/neighborhood${qs ? `?${qs}` : ''}`,
    )
  },
  /** 发现页 feed（R13 后续）：按时间倒序的轻量知识卡片，含路径/摘要/标签，不含正文。 */
  feed: (params?: { limit?: number; offset?: number; sort?: 'recent' | 'updated'; excludeOrphans?: boolean }) => {
    const p = new URLSearchParams()
    if (params?.limit != null) p.set('limit', String(params.limit))
    if (params?.offset != null) p.set('offset', String(params.offset))
    if (params?.sort) p.set('sort', params.sort)
    if (params?.excludeOrphans) p.set('exclude_orphans', '1')
    const qs = p.toString()
    return req<FeedResult>(`/api/knowledge/feed${qs ? `?${qs}` : ''}`)
  },
  answer: (id: string, grade: number) =>
    req<{ mastery: { score: number; status: string }; sm2: { interval_days: number } }>(
      `/api/knowledge/${encodeURIComponent(id)}/answer`,
      json('POST', { grade }),
    ),
  importKnowledge: (payload: { text: string; parent_id?: string | null; tag_ids?: string[] }) =>
    req<{ roots: Knowledge[]; created: number; totalNodes: number }>('/api/import', json('POST', payload)),
  graph: (withTags = false) =>
    req<{
      nodes: Array<{ id: string; title: string; x: number; y: number; parentId: string | null; mastery: number; difficulty: number; type: string; kind?: 'knowledge' | 'tag' }>
      edges: Array<{ sourceId: string; targetId: string; relationType: 'prerequisite' | 'related' | 'confusable' | 'dual' | 'tagged' | 'parent' }>
      stats: { nodes: number; edges: number; mastered: number; weak: number }
    }>(`/api/graph${withTags ? '?withTags=1' : ''}`),
  /**
   * 某知识点的配套题目。
   *
   * `subtree: true` 时把**子孙节点**的题也一并列出（复用后端 R26 的能力）——
   * 因为题目通常挂在叶子节点上，按父节点直接查会返回空。
   */
  questionsByKnowledge: (id: string, opts: { subtree?: boolean } = {}) =>
    req<Array<{ question_id: string; type: string; content: string; options: string[]; answer: string; analysis: string; summary: string; analyses: QuestionAnalysis[]; sub_questions: SubQuestion[]; full_score: number; difficulty: number; diagnosis_hint: string; pitfall: string; relate_knowledge_ids: string[]; source: string; source_detail: string }>>(
      `/api/knowledge/${encodeURIComponent(id)}/questions${opts.subtree ? '?subtree=true' : ''}`,
    ),
  /** R20：某题的作答历史（时间倒序）。 */
  questionAttempts: (id: string, limit = 20) =>
    req<{
      question_id: string
      total: number
      attempts: Array<{
        attempt_id: string
        question_id: string
        answer: string
        correct: boolean | null
        grade: number | null
        duration: number
        create_time: string
      }>
    }>(`/api/questions/${encodeURIComponent(id)}/attempts?limit=${limit}`),
  /**
   * 提交作答。
   *
   * R41：一题多问时 `answer` 是**结构化作答**的 JSON 串——`{"(1)":"-1","(2)":"2x-2"}`，
   * 键是页面显示的标号（`subDisplayLabel`）。传纯文本也能落库，只是后端解析不出各小问
   * → 退回「不可判分」，不会判错（见 `parseSubAnswers` 的容错说明）。
   * 返回的 `subs/earned/total/ratio` 只有一题多问才有。
   */
  quizAnswer: (questionId: string, answer: string) =>
    req<{
      autoGradable: boolean
      correct: boolean | null
      expected: string
      got: string
      question_id: string
      attempt_no: number
      feedback: { mastery: { score: number; status: string } } | null
      /** R41：逐小问批改明细（仅一题多问）。 */
      subs?: Array<{
        label: string
        gradable: boolean
        score: number
        earned: number
        correct: boolean | null
        got: string
        expected: string
      }>
      /** R41：可判分部分实得总分（仅一题多问）。 */
      earned?: number
      /** R41：可判分部分满分（仅一题多问）。 */
      total?: number
      /** R41：得分率 = earned / total（仅一题多问）。 */
      ratio?: number
    }>('/api/quiz/answer', json('POST', { question_id: questionId, answer })),
  updateKnowledge: (
    id: string,
    patch: {
      title?: string
      content?: string
      difficulty?: number
      weight?: number
      tag_ids?: string[]
      /**
       * R10 挂接：设了 parent_id 即自动升级为树中节点（后端清 is_orphan），
       * 位置保持不变。传 null 表示移回顶层。
       */
      parent_id?: string | null
      /** R24 参考文献（整体替换：传 `[]` 即清空）。 */
      references?: string[]
      /** R53 交互可视化（整体替换：传 `[]` 即清空）。每条是一份自包含 HTML。 */
      visualizations?: KnowledgeVisual[]
    },
  ) => req<Knowledge>(`/api/knowledge/${encodeURIComponent(id)}`, json('PATCH', patch)),
  updateQuestion: (id: string, patch: { content?: string; options?: string[]; answer?: string; analysis?: string; summary?: string; analyses?: QuestionAnalysis[]; sub_questions?: SubQuestion[]; full_score?: number; difficulty?: number; diagnosis_hint?: string; pitfall?: string; source_detail?: string }) =>
    req<unknown>(`/api/questions/${encodeURIComponent(id)}`, json('PATCH', patch)),
  /** R19：为单题生成 AI 一句话考点概述（需后端配 LLM，未配则抛错）。 */
  generateQuestionSummary: (id: string) =>
    req<{ question_id: string; ok: boolean; summary?: string; error?: string }>(
      `/api/questions/${encodeURIComponent(id)}/summary`,
      { method: 'POST' },
    ),
  /** R19：批量补齐概述（默认跳过已有概述的题）。 */
  generateQuestionSummaries: (payload: { question_ids?: string[]; knowledge_id?: string; force?: boolean; limit?: number }) =>
    req<{ candidates: number; total: number; generated: number; failed: number; skipped: number }>(
      '/api/questions/summaries',
      json('POST', payload),
    ),
  removeQuestion: (id: string) =>
    req<{ ok: boolean }>(`/api/questions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  dashboard: () =>
    req<{
      totalDurationSec: number
      totalKnowledge: number
      mastered: number
      weak: number
      learning: number
      untouched: number
      distribution: Array<{ label: string; count: number }>
      chapters: Array<{ knowledge_id: string; title: string; score: number; childCount: number }>
    }>('/api/dashboard'),
  dueReviews: () =>
    req<Array<{ queue_id: string; knowledge_id: string; due_at: string; priority: number }>>('/api/review/due'),
  completeReview: (queueId: string) =>
    req<{ ok: boolean }>(`/api/review/${encodeURIComponent(queueId)}/complete`, { method: 'POST' }),
  progress: () => req<Record<string, number>>('/api/progress'),
  weakPoints: () => req<Array<{ knowledge_id: string; title: string; score: number }>>('/api/weak-points'),
  remove: (id: string) => req<{ ok: boolean }>(`/api/knowledge/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // ---- 标签（分层标签树） ----
  tagTree: () => req<TagTreeNode[]>('/api/tags/tree'),
  tagList: () => req<Tag[]>('/api/tags'),
  createTag: (payload: { name: string; parent_tag_id?: string | null; description?: string }) =>
    req<Tag>('/api/tags', json('POST', payload)),
  tagPath: (id: string) => req<Tag[]>(`/api/tags/${encodeURIComponent(id)}/path`),
  // ---- 历史版本 ----
  revisions: (id: string) =>
    req<Array<{ revision_id: string; knowledge_id: string; snapshot: string; change_note: string; create_time: string }>>(
      `/api/knowledge/${encodeURIComponent(id)}/revisions`,
    ),
  rollback: (id: string, revisionId: string) =>
    req<Knowledge>(`/api/knowledge/${encodeURIComponent(id)}/rollback/${encodeURIComponent(revisionId)}`, { method: 'POST' }),
  // ---- 学习路径 ----
  path: (from: string, to: string) =>
    req<{ from: string; to: string; reachable: boolean; path: string[]; titles: string[] }>(
      `/api/path?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    ),
  mainline: (parentId: string) =>
    req<{
      parentId: string
      nodeIds: string[]
      edges: Array<{ from: string; to: string }>
      length: number
      chain: string[]
    }>(`/api/mainline/${encodeURIComponent(parentId)}`),
  // ---- 缓存区 / 草稿区（R1）----
  drafts: (status?: 'active' | 'archived') =>
    req<Draft[]>(`/api/drafts${status ? `?status=${status}` : ''}`),
  createDraft: (payload: { content: string; title?: string; note?: string }) =>
    req<Draft>('/api/drafts', json('POST', payload)),
  updateDraft: (id: string, patch: { content?: string; title?: string; note?: string }) =>
    req<Draft>(`/api/drafts/${encodeURIComponent(id)}`, json('PATCH', patch)),
  deleteDraft: (id: string) =>
    req<{ ok: boolean }>(`/api/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  archiveDraft: (id: string) =>
    req<Draft>(`/api/drafts/${encodeURIComponent(id)}/archive`, { method: 'POST' }),
  unarchiveDraft: (id: string) =>
    req<Draft>(`/api/drafts/${encodeURIComponent(id)}/unarchive`, { method: 'POST' }),
  processDraft: (id: string, payload?: { parent_id?: string | null; tag_ids?: string[]; is_orphan?: boolean }) =>
    req<{ draft: Draft; result: DraftProcessResult }>(
      `/api/drafts/${encodeURIComponent(id)}/process`,
      json('POST', payload ?? {}),
    ),
  /**
   * R13 发布草稿：把整篇草稿作为「单个知识点」入库，发布成功后草稿自动归档。
   * parent_id 省略/null → 落入暂存区（未归档岛），等后续归位。
   */
  publishDraft: (
    id: string,
    payload?: { parent_id?: string | null; tag_ids?: string[]; title?: string; knowledge_type?: string },
  ) =>
    req<{ knowledge: Knowledge; draft: Draft }>(
      `/api/drafts/${encodeURIComponent(id)}/publish`,
      json('POST', payload ?? {}),
    ),
  // ---- R5 阅读计数 ----
  /** 打开详情页时上报一次阅读；durationSec 为本次停留秒数。 */
  recordRead: (id: string, durationSec?: number) =>
    req<{ knowledge_id: string; counted: boolean; read_count: number; last_read_at: string | null; read_duration_sec: number }>(
      `/api/knowledge/${encodeURIComponent(id)}/read`,
      json('POST', durationSec != null ? { durationSec } : {}),
    ),
  // ---- R4 评论区（AI 模拟学生）----
  comments: (targetType: CommentTargetType, targetId: string) =>
    req<Comment[]>(
      `/api/comments?target_type=${targetType}&target_id=${encodeURIComponent(targetId)}`,
    ),
  commentCount: (targetType: CommentTargetType, targetId: string) =>
    req<{ open: number; total: number }>(
      `/api/comments/count?target_type=${targetType}&target_id=${encodeURIComponent(targetId)}`,
    ),
  /** 让 AI 模拟学生挑刺（可选指定角色数）。 */
  generateComments: (payload: { target_type: CommentTargetType; target_id: string; count?: number }) =>
    req<CommentGenerationResult>('/api/comments/generate', json('POST', payload)),

  // ---- 图表渲染（R57）：mermaid / d2 / tikz 服务端渲染为 SVG ----
  /** 渲染一张图，返回 `{ hash, svg }`；网页与 PDF 共用同一份服务端渲染。 */
  diagram: (lang: string, code: string) =>
    req<{ hash: string; svg: string; cached?: boolean; ms?: number }>(
      '/api/diagram',
      json('POST', { lang, code }),
    ),
  updateComment: (id: string, patch: { status?: 'open' | 'adopted' | 'dismissed'; content?: string; suggestion?: string }) =>
    req<Comment>(`/api/comments/${encodeURIComponent(id)}`, json('PATCH', patch)),
  deleteComment: (id: string) =>
    req<{ ok: boolean }>(`/api/comments/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // ---- 设置（embedding 后端 / 召回通道 / 判定层）----
  settings: () => req<PublicSettings>('/api/settings'),
  updateSettings: (patch: SettingsPatch) =>
    req<{ settings: PublicSettings; backend: string; reindex_required: boolean }>(
      '/api/settings',
      json('PATCH', patch),
    ),
  testEmbedding: () =>
    req<{ backend: string; ok: boolean; dim?: number; ms?: number; error?: string }>(
      '/api/settings/embedding/test',
      { method: 'POST' },
    ),
  reindex: () => req<{ indexed: number }>('/api/search/reindex', { method: 'POST' }),
  /** 召回层：多路融合候选（不调 LLM）。 */
  recall: (q: string, limit?: number) =>
    req<RecallResult>(
      `/api/recall?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ''}`,
    ),
  /** R7 智能归并：召回 + LLM 判定。 */
  propose: (payload: {
    title: string
    content?: string
    tag_ids?: string[]
    exclude_id?: string
    limit?: number
    skip_judge?: boolean
  }) => req<ProposeResult>('/api/knowledge/propose', json('POST', payload)),

  // ---- 关联关系（R27）：查看 / 改 / 删 ----
  /** 某知识点上的全部关系（出边 + 入边）。 */
  relationsByKnowledge: (id: string) =>
    req<Relation[]>(`/api/knowledge/${encodeURIComponent(id)}/relations`),
  /** 修改一条关系（PATCH：只改传进来的字段）。 */
  updateRelation: (relationId: string, patch: {
    source_id?: string
    target_id?: string
    relation_type?: RelationType
    weight?: number
    review_status?: ReviewStatus
  }) => req<{ ok: boolean; relation: Relation; changed: string[] }>(
    `/api/relations/${encodeURIComponent(relationId)}`,
    json('PATCH', patch),
  ),
  /** 删除一条关系；返回被删关系的快照。 */
  deleteRelation: (relationId: string) =>
    req<{ ok: boolean; deleted: Relation }>(
      `/api/relations/${encodeURIComponent(relationId)}`,
      { method: 'DELETE' },
    ),

  // ---- 参考文献检索（R27）：「这篇文献录进来了吗」----
  searchReferences: (params: { q: string; limit?: number; mode?: 'all' | 'any' }) => {
    const p = new URLSearchParams({ q: params.q })
    if (params.limit != null) p.set('limit', String(params.limit))
    if (params.mode) p.set('mode', params.mode)
    return req<ReferenceSearchResult>(`/api/references/search?${p.toString()}`)
  },

  // ---- R50 侧边对话 Agent：会话 + 消息 + 工具轨迹 ----
  /** 列出会话（最近活跃优先）。 */
  chatSessions: (limit?: number) =>
    req<ChatSession[]>(
      `/api/chat/sessions${limit != null ? `?limit=${encodeURIComponent(String(limit))}` : ''}`,
    ),
  /** 新建会话；可传 anchor_id 锚定一个知识点（上下文按工作集裁剪）。 */
  createChatSession: (payload: { title?: string; anchor_id?: string | null } = {}) =>
    req<ChatSession>('/api/chat/sessions', json('POST', payload)),
  /** 取会话详情（含全部消息）。 */
  chatSession: (id: string) =>
    req<ChatSessionDetail>(`/api/chat/sessions/${encodeURIComponent(id)}`),
  /** 删除会话（连同消息）。 */
  deleteChatSession: (id: string) =>
    req<{ ok: boolean }>(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** 改标题 / 锚点。 */
  updateChatSession: (id: string, patch: { title?: string; anchor_id?: string | null }) =>
    req<ChatSession>(`/api/chat/sessions/${encodeURIComponent(id)}`, json('PATCH', patch)),
  /** 工具清单（前端据此标记写操作）。 */
  chatTools: () =>
    req<Array<{ name: string; description: string; write: boolean }>>('/api/chat/tools'),
  /**
   * 发一条消息，跑完工具调用循环后返回整段会话消息（含工具轨迹）与最终答复。
   * 写操作由模型经工具触发，走与手工录入同一条路径。
   */
  chatSend: (sessionId: string, content: string, attachments?: string[]) =>
    req<ChatTurnResult>(
      `/api/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
      json('POST', { content, attachments: attachments ?? [] }),
    ),
  /**
   * 发一条消息（流式）。每落库一条助手 / 工具消息就回调一次，
   * 侧栏「完成一个工具就显示一个」，不必等整轮跑完才一次性刷出。
   *
   * 用 `fetch` + `ReadableStream` 手读 SSE：EventSource 只支持 GET，
   * 而这里要 POST（带 content / attachments），所以自己解析 `data:` 行。
   * 返回整轮结束的汇总（reply + touched ids），消息本体通过 onMessage 增量给出。
   */
  chatSendStream: async (
    sessionId: string,
    content: string,
    attachments: string[] = [],
    handlers: { onMessage?: (m: ChatMessageRecord) => void; signal?: AbortSignal } = {},
  ): Promise<ChatTurnResult> => {
    const res = await fetch(
      `/api/chat/sessions/${encodeURIComponent(sessionId)}/messages/stream`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content, attachments }),
        signal: handlers.signal,
      },
    )
    // 参数校验失败（400）走普通 JSON 错误；SSE 一旦写出响应头，错误就在流内。
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '')
      let msg = `HTTP ${res.status}`
      try {
        msg = (JSON.parse(text) as { error?: string }).error ?? msg
      } catch {
        /* 保持默认消息 */
      }
      throw new Error(msg)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const received: ChatMessageRecord[] = []
    let buffer = ''
    let done: ChatTurnResult | null = null
    let streamError: string | null = null

    for (;;) {
      const { value, done: finished } = await reader.read()
      if (finished) break
      buffer += decoder.decode(value, { stream: true })
      // SSE 以空行分隔事件；一次 read 可能带多条，循环处理。
      let sep = buffer.indexOf('\n\n')
      while (sep >= 0) {
        const chunk = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (!payload) continue
          let evt: ChatStreamEvent
          try {
            evt = JSON.parse(payload) as ChatStreamEvent
          } catch {
            continue
          }
          if (evt.type === 'message' && evt.message) {
            received.push(evt.message)
            handlers.onMessage?.(evt.message)
          } else if (evt.type === 'done') {
            done = {
              session_id: evt.session_id ?? sessionId,
              messages: [],
              reply: evt.reply ?? '',
              touched_knowledge_ids: evt.touched_knowledge_ids ?? [],
            }
          } else if (evt.type === 'error') {
            streamError = evt.error ?? '对话失败'
          }
        }
        sep = buffer.indexOf('\n\n')
      }
    }

    if (streamError) throw new Error(streamError)
    if (!done) throw new Error('对话流意外结束')
    done.messages = received
    return done
  },
}

// ---------------------------------------------------------------- 侧边对话类型

export interface ChatSession {
  session_id: string
  title: string
  /** 会话锚定的知识点 id（可空）；上下文按它以「工作集」裁剪。 */
  anchor_id: string | null
  create_time: string
  update_time: string
}

/** 一次模型发起的工具调用（OpenAI 兼容格式）。 */
export interface ChatToolCall {
  id: string
  name: string
  arguments: string
}

export interface ChatMessageRecord {
  message_id: string
  session_id: string
  role: 'user' | 'assistant' | 'tool'
  content: string
  tool_calls: ChatToolCall[]
  tool_call_id: string | null
  tool_name: string | null
  /** 非结构化附加信息：工具行里 `full` 存完整结果（UI 可展开）。 */
  meta: Record<string, unknown>
  create_time: string
}

export interface ChatSessionDetail {
  session: ChatSession
  messages: ChatMessageRecord[]
}

export interface ChatTurnResult {
  session_id: string
  messages: ChatMessageRecord[]
  reply: string
  /** 本轮被写入/改动的知识点 id（路由层据此补向量索引）。 */
  touched_knowledge_ids: string[]
}

/** 流式接口推给前端的事件（见 server routes 的 SSE 路由）。 */
export interface ChatStreamEvent {
  type: 'message' | 'done' | 'error'
  message?: ChatMessageRecord
  session_id?: string
  reply?: string
  touched_knowledge_ids?: string[]
  error?: string
  code?: string
}

// ---------------------------------------------------------------- 检索与设置类型

/** Embedding 后端。off = 显式关闭（检索降级为纯词法）。 */
export type EmbedBackend = 'off' | 'online' | 'local-http' | 'local-builtin'

export interface PublicEmbeddingSettings {
  backend: EmbedBackend
  provider: 'dashscope' | 'openai' | 'nvidia'
  model: string
  localBaseUrl: string
  localModel: string
  builtinModel: string
  /** 是否已配置 key（明文不回传）。 */
  hasApiKey: boolean
  /** key 来自 .env 而非设置页。 */
  apiKeyFromEnv: boolean
}

export type RecallChannelName = 'hash' | 'title' | 'lexical' | 'vector' | 'tag'

/** 侧边对话 Agent 的模型配置（密钥脱敏）。 */
export interface PublicChatSettings {
  provider: string
  model: string
  /** 自定义 baseUrl；留空 = provider 默认地址 */
  baseUrl: string
  /** 是否已配置 key（明文不回传）。 */
  hasApiKey: boolean
  /** key 来自 .env 而非设置页。 */
  apiKeyFromEnv: boolean
}

export interface PublicSettings {
  embedding: PublicEmbeddingSettings
  recall: { channels: Record<RecallChannelName, boolean>; limit: number }
  judge: { enabled: boolean }
  chat: PublicChatSettings
}

export interface SettingsPatch {
  embedding?: Partial<Omit<PublicEmbeddingSettings, 'hasApiKey' | 'apiKeyFromEnv'> & { apiKey: string }>
  recall?: { channels?: Partial<Record<RecallChannelName, boolean>>; limit?: number }
  judge?: { enabled?: boolean }
  chat?: Partial<{ provider: string; model: string; baseUrl: string; apiKey: string }>
}

export interface RecallHit {
  knowledge_id: string
  title: string
  path: string
  tags: string[]
  excerpt: string
  sources: RecallChannelName[]
  score: number
}

export interface RecallResult {
  candidates: RecallHit[]
  diagnostics: Array<{ channel: string; ok: boolean; hits: number; error?: string }>
  merged: number
}

/** 发现页 feed 卡片（与 core 的 KnowledgeFeedItem 对齐）。 */
export interface FeedItem {
  knowledge_id: string
  title: string
  knowledge_type: string
  is_orphan: boolean
  tags: string[]
  path: string
  excerpt: string
  content_length: number
  edit_count: number
  create_time: string
  update_time: string
}

export interface FeedResult {
  items: FeedItem[]
  total: number
  limit: number
  offset: number
  sort: 'recent' | 'updated'
}

export interface ProposeResult extends RecallResult {
  decision: {
    action: 'new' | 'merge' | 'supplement' | 'relate'
    target_id: string | null
    parent_id: string | null
    rationale: string
    confidence: number
  } | null
  judge_error?: string
}

/** 小图谱上的一个节点（与 core 的 NeighborhoodNode 对齐，不含正文）。 */
export interface NeighborhoodItem {
  id: string
  title: string
  knowledge_type: string
  is_orphan: boolean
  child_count: number
}

/** 知识点邻域：祖先链 + 自身 + 一层子节点。 */
export interface NeighborhoodResult {
  center: string
  ancestors: NeighborhoodItem[]
  node: NeighborhoodItem
  children: NeighborhoodItem[]
  child_total: number
  path: string
}
