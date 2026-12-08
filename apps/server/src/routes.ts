// HTTP 路由层（薄客户端）：只做参数校验与转发，业务规则全在 packages/core

import type { FastifyInstance } from 'fastify'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import {
  KnowledgeService,
  ReviewService,
  ImportService,
  QuizService,
  StatsService,
  SearchService,
  QuestionSearchService,
  ExportService,
  PdfExportService,
  ExplainService,
  DraftService,
  CommentService,
  SettingsService,
  RecallService,
  JudgeService,
  QuestionService,
  ChatService,
  QuestionQueryService,
  PaperRepository,
  PaperPlanner,
  decodeCursor,
  findRelinkTargets,
  relinkQuestions,
  pruneStaleLinks,
  backfillVariants,
  listVariantFamilies,
  createEmbedder,
  type Embedder,
  type EmbeddingFn,
  type EmbeddingBatchFn,
  type SettingsPatch,
  TagRepository,
  QuestionRepository,
  QuestionAttemptRepository,
  QuestionRevisionRepository,
  RelationRepository,
  KnowledgeMoveError,
  KnowledgeValidationError,
  KnowledgeWriteError,
  LLMError,
  loadConfig,
  llmConfigFrom,
  chatDetailed,
  parseFile,
  loadParsed,
  defaultCacheDir,
  ocrStatus,
  visionStatus,
  segmentDocument,
  extractQuestions,
  applyQuestions,
  ParseError,
  buildOutline,
  flattenOutline,
  extractOutlineKnowledge,
  KnowledgeMerger,
  type OutlineSection,
  type MergeInputNode,
  type ParsedDocument,
  type ExtractedQuestion,
  type ExportOptions,
  type DB,
  DiagramService,
  IngestService,
  summarize,
  incompletePlanReason,
  type UnifiedPlan,
} from '@atomkgraph/core'
import { runBatchOps, type BatchItemResult, type BatchOp } from './batch.js'
import { buildGraphData, buildGraphWithTags, graphStats, computeMainline, mainlineToChain, shortestPath } from '@atomkgraph/graph-engine'
import type { KnowledgeType, DiagramLang, QuestionSort, QuestionTier, MasteryFlag } from '@atomkgraph/shared'
import { DIAGRAM_LANGS, FieldOpError, isQuestionSort, QUESTION_SORTS } from '@atomkgraph/shared'
import type { QuestionScope, DifficultyBand, SplitSegmentInput } from '@atomkgraph/core'
// R50：侧边对话的工具目录与 MCP **同源**。这里只注入传输层（app.inject），
// 工具定义、参数 schema、处理器都在 shared 里，两边不可能各自漂移。
import { createApi, type ApiTransport } from '@atomkgraph/shared/agent'

/** 章节树瘦身（不下发每节正文，否则一本书就是几百 KB）。 */
function slimOutline(n: OutlineSection): unknown {
  return {
    label: n.label,
    title: n.title,
    kind: n.kind,
    page_from: n.page_from,
    page_to: n.page_to,
    chars: n.body.length,
    children: n.children.map(slimOutline),
  }
}

/**
 * LLM 失败 → HTTP 502 + 结构化 code/detail。
 *
 * 存在理由（R30 实测）：拆解失败时用户看到的是 `Unexpected end of JSON input` /
 * `Unterminated string in JSON at position 6962` 这类英文 parser 报错，
 * 既看不出是「预算不够」「模型在推理里空转」还是「JSON 坏了」，也无法据此重试。
 * 非 LLM 错误原样抛出，交给 Fastify 默认处理，不吞。
 */
function llmErrorReply(reply: { code: (n: number) => { send: (b: unknown) => unknown } }, e: unknown, where: string) {
  if (e instanceof LLMError) {
    return reply.code(502).send({
      error: e.message,
      code: e.code,
      detail: { ...e.detail, where },
    })
  }
  throw e
}

export interface RegisterRoutesOptions {
  /** 本地图床目录：对话里引用的图片按 `/api/assets/xxx` 从这里读回，转成模型可读的 data URL。 */
  assetsDir?: string
}

/** 扩展名 → MIME（与 assets.ts 的 EXT_BY_MIME 反向对应，用于把图床文件读成 data URL）。 */
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
}

/**
 * 把一张图床图片读成 base64 data URL，供视觉模型直接读。
 *
 * 只认 `/api/assets/<文件名>` 形式，并**拒绝路径穿越**：图床目录是 assetsDir，
 * 用户可控的 url 若带 `../` 就能读到任意文件。这里用 basename 兜底，越界的读取
 * 直接返回 null（上层会跳过这张图，不打断整轮对话）。
 */
async function readAssetAsDataUrl(assetsDir: string, url: string): Promise<string | null> {
  const prefix = '/api/assets/'
  if (!url.startsWith(prefix)) return null
  const name = basename(decodeURIComponent(url.slice(prefix.length)))
  if (!name) return null
  const ext = extname(name).toLowerCase()
  const mime = MIME_BY_EXT[ext]
  if (!mime) return null
  try {
    const buf = await readFile(join(assetsDir, name))
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

/**
 * 路由返回的句柄：把内部装配好的检索服务与 embedding 后端暴露给启动入口，
 * 用于「启动后按需后台重建向量索引」（见 vector-bootstrap.ts）。
 * 不暴露这些的话，入口就只能自己再 new 一套，等于两份配置两个连接。
 */
export interface RoutesHandle {
  search: SearchService
  qsearch: QuestionSearchService
  embed: EmbeddingFn
  batchEmbed: EmbeddingBatchFn
  /** 当前后端身份（provider / model），用于索引指纹比对。 */
  identity: { provider: string; model: string }
}

export function registerRoutes(
  app: FastifyInstance,
  db: DB,
  opts: RegisterRoutesOptions = {},
): RoutesHandle {
  const knowledge = new KnowledgeService(db)
  const review = new ReviewService(db)
  const tags = new TagRepository(db)
  const questions = new QuestionRepository(db)
  // R19：题目概述生成（AI 写一句话考点概述，替代折叠行的字符截断）
  const questionSvc = new QuestionService(db)
  // R61：题目视图查询（范围/层级/Facets/游标分页）
  const qview = new QuestionQueryService(db)
  // R61：卷（整卷视角的容器，只在录入时设置）
  const papers = new PaperRepository(db)
  const relations = new RelationRepository(db)
  const importer = new ImportService(db)
  const quiz = new QuizService(db, review)
  const stats = new StatsService(db, review)
  const settings = new SettingsService(db)

  // 占位后端：真实实现由下面的 applyEmbedder 按设置页配置注入（启动时立即执行一次）。
  // 这样可以热切换 provider 而无需重启服务 —— 索引本身是可重建缓存，换后端只需重建。
  const placeholderEmbed: EmbeddingFn = () =>
    Promise.reject(new Error('embedding 后端尚未初始化'))
  const search = new SearchService(db, placeholderEmbed)
  const qsearch = new QuestionSearchService(db, placeholderEmbed)

  /** 按当前设置构造 embedding 后端，并接到两个检索服务上；返回新后端实例。 */
  const applyEmbedder = (): Embedder => {
    const s = settings.get().embedding
    const embedder = createEmbedder(s, settings.resolveApiKey(s))
    const fn: EmbeddingFn = (text, role) => embedder.embed(text, role)
    const batch: EmbeddingBatchFn = (texts, role) => embedder.embedBatch(texts, role)
    search.setEmbedder(fn, batch)
    qsearch.setEmbedder(fn, batch)
    return embedder
  }

  const recall = new RecallService(db, settings, search)
  const judge = new JudgeService(recall, settings)
  applyEmbedder()
  const exporter = new ExportService(db)
  const explain = new ExplainService(db)
  const drafts = new DraftService(db)
  const comments = new CommentService(db)
  /**
   * 对话工具用的 HTTP 传输：**直接打本进程的同一套路由**（app.inject），
   * 而不是像 MCP 那样发一个真请求到 127.0.0.1:3939。
   *
   * 为什么：工具目录（@atomkgraph/shared/agent）与 MCP 同源，处理器只认「api」这一个
   * 出口。这里把 api 接到 inject 上，工具的校验 / 历史版本 / md_check / 向量索引
   * 与手工录入走的就是同一条路径；同时免去自连端口（端口被占、反代、HTTPS 都能踩坑）。
   *
   * 响应体自己解析：inject 返回的是裸字符串（不是 fetch 的 Response），
   * 非 JSON 一律包成 { error } 交给 ApiError，消息里能看到原文片段。
   */
  const injectTransport: ApiTransport = async (method, path, body) => {
    const res = await app.inject({
      method: method as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
      url: path,
      ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
    })
    const text = res.body
    let parsed: unknown = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = { error: text.slice(0, 500) }
      }
    }
    return { status: res.statusCode, body: parsed }
  }
  const chatApi = createApi(injectTransport)

  // R50 侧边对话 Agent。工具面与 MCP **同源**（createToolCatalog）：
  // 这里注入 inject 传输，MCP 注入 fetch 传输——同名、同参、同语义，改一处两边一起变。
  // resolveImage：把对话里引用的图床 URL 读成 base64 data URL（core 不碰文件系统）。
  const chat = new ChatService(db, {
    api: chatApi,
    // 对话模型从设置页现取：改完下一轮即生效，不必重启服务。
    // R62：多档配置，取「当前启用」那一档；一档都没有则退回 mock（llmConfigFrom 会兜住）。
    resolveCfg: () => llmConfigFrom(settings.activeChatProfile() ?? {}),
    resolveImage: opts.assetsDir ? (url) => readAssetAsDataUrl(opts.assetsDir!, url) : undefined,
  })

  /**
   * 写入后自动更新向量索引（best-effort，不阻塞主流程）。
   * 索引是「可重建的纯缓存」，因此这里 fire-and-forget：
   * 未配 API key / 网络失败只记日志，不影响知识点写入本身。
   */
  const autoIndex = (ids: string | string[]): void => {
    const list = Array.isArray(ids) ? ids : [ids]
    if (list.length === 0) return
    void search.indexMany(list).catch((e) => {
      app.log.warn(`[auto-index] 向量索引更新失败（${list.length} 个）：${(e as Error).message}`)
    })
  }

  /** 题目写入后自动更新题库向量索引（best-effort）。 */
  const qAutoIndex = (ids: string | string[]): void => {
    const list = Array.isArray(ids) ? ids : [ids]
    if (list.length === 0) return
    void qsearch.indexMany(list).catch((e) => {
      app.log.warn(`[q-auto-index] 题库向量索引更新失败（${list.length} 个）：${(e as Error).message}`)
    })
  }

  /** 知识点写入后自动关联语义相近的已有题目（R6，best-effort）。 */
  const autoLink = (knowledgeId: string, title: string, content: string): void => {
    void qsearch
      .autoLinkKnowledge(knowledgeId, title, content)
      .catch((e) => app.log.warn(`[auto-link] 自动关联失败：${(e as Error).message}`))
  }

  // ---- 健康检查 ----
  app.get('/health', async () => ({ ok: true }))

  // ---- 知识库 ----
  app.post('/api/knowledge', async (req, reply) => {
    const body = req.body as Record<string, unknown>
    if (!body || typeof body.title !== 'string' || body.title.length === 0) {
      return reply.code(400).send({ error: 'title 必填' })
    }
    let created
    try {
      created = knowledge.create({
        title: body.title,
        content: body.content as string | undefined,
        parent_id: (body.parent_id as string | null | undefined) ?? null,
        tag_ids: body.tag_ids as string[] | undefined,
        knowledge_type: body.knowledge_type as never,
        weight: body.weight as number | undefined,
        difficulty: body.difficulty as number | undefined,
        // R18：这两个字段此前被**静默丢弃**（copy_from / sort_order 传了不生效）。
        sort_order: body.sort_order as number | undefined,
        copy_from: body.copy_from as string | undefined,
        // R25：参考文献。同样必须**显式转发**——service 支持 ≠ 路由转发（R16/R18 的教训）。
        references: body.references as string[] | undefined,
        // R53：交互可视化。同样是「service 支持 ≠ 路由转发」——漏了这一步
        // MCP/HTTP 传进来的可视化会被静默丢弃（R16/R18/R25 反复踩过）。
        visualizations: body.visualizations as never,
        source: body.source as never,
        is_orphan: body.is_orphan === true,
      })
    } catch (e) {
      if (e instanceof KnowledgeValidationError) {
        return reply.code(400).send({ error: e.message, code: e.code })
      }
      // 写后自检失败：服务端/传输故障，回落 500（不是调用方传错参数）
      if (e instanceof KnowledgeWriteError) {
        return reply.code(500).send({ error: e.message, code: e.code })
      }
      throw e
    }
    autoIndex(created.knowledge_id)
    autoLink(created.knowledge_id, created.title, created.content)
    // R26：同父同名**软提示**（不拦）。关系同向同类型是幂等的，但 create 没有查重——
    // 手滑重复建一个「双元法」此前没有任何提示。返回既有节点，调用方自己决定
    // 复用 / 改名 / 坚持新建；提示只附加，不改变创建结果本身。
    const dupes = knowledge.findSameTitleSiblings(created.parent_id, created.title)
    const others = dupes.filter((d) => d.knowledge_id !== created.knowledge_id)
    if (others.length > 0) {
      return {
        ...created,
        duplicate_warning: {
          message: `同父节点下已存在 ${others.length} 个同名知识点`,
          existing: others,
          hint: '如想补充内容而非新建，可改用 update 更新上面列出的节点；坚持新建请忽略本提示',
        },
      }
    }
    return created
  })

  app.get('/api/knowledge', async () => knowledge.list())

  /**
   * 未归档的孤立知识点（R10「未归档岛」）：渐进式建树的暂存区。
   *
   * ⚠️ 必须注册在 `/api/knowledge/:id` **之前**，否则 `:id` 会把
   * `orphans` 当成知识点 id 吃掉、返回 404。
   */
  app.get('/api/knowledge/orphans', async () => knowledge.orphans())

  /**
   * 发现页 feed（R13 后续阶段）：按时间倒序的轻量知识卡片。
   *
   * 查询参数：`limit`（默认 30，上限 100）`offset`（默认 0）
   * `sort` = `recent`（入库时间）/ `updated`（更新时间）
   * `exclude_orphans` = `1` 时过滤暂存区条目。
   *
   * ⚠️ 同样必须注册在 `/api/knowledge/:id` 之前（同 orphans 的理由）。
   */
  app.get('/api/knowledge/feed', async (req) => {
    const q = req.query as {
      limit?: string
      offset?: string
      sort?: string
      exclude_orphans?: string
      excerptChars?: string
    }
    const num = (v: string | undefined): number | undefined => {
      if (v === undefined || v === '') return undefined
      const n = Number(v)
      return Number.isFinite(n) ? n : undefined
    }
    return knowledge.feed({
      limit: num(q.limit),
      offset: num(q.offset),
      sort: q.sort === 'updated' ? 'updated' : 'recent',
      excludeOrphans: q.exclude_orphans === '1' || q.exclude_orphans === 'true',
      excerptChars: num(q.excerptChars),
    })
  })

  /**
   * 树视图（列表/树视图接口，Phase 1 核心）。
   *
   * `?slim=1` → 导航版：每个节点只剩 id/title/parent/type/sort/is_orphan/edit_count。
   * 侧栏、路径查找、父节点候选三个消费方只用这几个字段，而完整树实测 2023KB
   * 里正文占 80.2%（995 节点）。瘦身版约 162KB，首屏总下载从 4146KB 降到约 1MB。
   *
   * 默认**仍是完整实体**：CLI 与 agent 工具走默认路径，且瘦身节点的正文是
   * `undefined`——前端正文编辑器「失焦即保存」的判据是 `md === selected.content`，
   * 谁要是不小心把它当详情用了，一次失焦就会把空串存进库覆盖真实正文。
   * 所以侧栏点节点必须再走一次 `GET /api/knowledge/:id`。
   */
  app.get('/api/knowledge/tree', async (req) => {
    const q = req.query as { rootId?: string; slim?: string }
    const slim = q.slim === '1' || q.slim === 'true'
    return slim ? knowledge.treeNav(q.rootId ?? null) : knowledge.tree(q.rootId ?? null)
  })

  /**
   * 树视图「瘦身版」（上下文友好）：只返回节点名 + 结构 + 标签，**不含讲解正文**。
   *
   * 与 `/api/knowledge/tree` 的分工：后者是给 Web 渲染用的完整实体；这里的
   * 每个节点只有 id/title/child_count/knowledge_type/tags 五个短字段——因为
   * 这个返回值会被 AI 直接读进上下文，正文占了 95% 以上的体积却往往用不上。
   *
   * 查询参数：`rootId` `depth`（默认 2）`children`（默认 20）`filter`（标题关键词）
   * `content=1`（附带正文）`contentChars`（**省略 = 不截断，返回全文**；给正整数才截断）。
   */
  app.get('/api/knowledge/outline', async (req) => {
    const q = req.query as {
      rootId?: string
      depth?: string
      children?: string
      filter?: string
      content?: string
      contentChars?: string
    }
    const num = (v: string | undefined): number | undefined => {
      if (v === undefined || v === '') return undefined
      const n = Number(v)
      return Number.isFinite(n) ? n : undefined
    }
    return knowledge.outline(q.rootId ?? null, {
      maxDepth: num(q.depth),
      maxChildren: num(q.children),
      filter: q.filter,
      includeContent: q.content === '1' || q.content === 'true',
      contentChars: num(q.contentChars),
    })
  })

  /** 列表瘦身版：只给 id/title/parent/标签/正文长度，不含正文。 */
  app.get('/api/knowledge/brief', async () => knowledge.listBrief())

  app.get('/api/knowledge/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const detail = knowledge.detail(id)
    if (!detail) return reply.code(404).send({ error: '知识点不存在' })
    return detail
  })

  app.get('/api/knowledge/:id/path', async (req) => {
    const { id } = req.params as { id: string }
    return knowledge.pathToRoot(id)
  })

  /**
   * 知识点邻域（详情页小图谱）：祖先链 + 自身 + 一层子节点。
   *
   * 查询参数：`depth`（向上几层，默认 2，上限 8；0 = 不带祖先）
   * `child_limit`（子节点上限，默认 20，上限 100）。
   *
   * 单独开一个端点而不是让前端拉全树再自己算：打开详情页只该查「这条链 + 一层子节点」
   * 这几行索引，避免上千节点时把整棵树的正文拖到前端。
   * 孤立点（无父无子）会返回空的 ancestors / children，前端只画自身。
   */
  app.get('/api/knowledge/:id/neighborhood', async (req, reply) => {
    const { id } = req.params as { id: string }
    const q = req.query as { depth?: string; child_limit?: string }
    const num = (v: string | undefined): number | undefined => {
      if (v === undefined || v === '') return undefined
      const n = Number(v)
      return Number.isFinite(n) ? n : undefined
    }
    const n = knowledge.neighborhood(id, {
      depth: num(q.depth),
      childLimit: num(q.child_limit),
    })
    if (!n) return reply.code(404).send({ error: '知识点不存在' })
    return n
  })

  /** 为一个知识点生成 Markdown 讲解（不落库）。 */
  app.post('/api/knowledge/:id/explain', async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      const r = await explain.generate(id)
      if (!r) return reply.code(404).send({ error: '知识点不存在' })
      return r
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message })
    }
  })

  /** 生成讲解并写回知识点（会存历史版本）。 */
  app.post('/api/knowledge/:id/explain/save', async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      const r = await explain.generateAndSave(id)
      if (!r) return reply.code(404).send({ error: '知识点不存在' })
      autoIndex(id)
      return r
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message })
    }
  })

  /** 知识点历史版本列表（最近优先）。 */
  app.get('/api/knowledge/:id/revisions', async (req) => {
    const { id } = req.params as { id: string }
    return knowledge.listRevisions(id)
  })

  /** 回滚到指定历史版本。 */
  app.post('/api/knowledge/:id/rollback/:revisionId', async (req, reply) => {
    const { id, revisionId } = req.params as { id: string; revisionId: string }
    const restored = knowledge.rollback(id, revisionId)
    if (!restored) return reply.code(404).send({ error: '知识点或版本不存在' })
    autoIndex(id)
    return restored
  })

  /**
   * PATCH 语义：**只更新传入的字段**，未传的一律保持原值。
   * 空串是**合法值**（`content: ""` 表示清空正文），与「省略字段」不同。
   *
   * 支持的字段：title / content / parent_id / tag_ids / knowledge_type /
   * weight / difficulty / sort_order / pos_x / pos_y / is_orphan / review_status。
   *
   * R18 字段级操作（虚拟字段，写库前归约成普通字段）：
   * - `tag_ids` + `tag_mode`（`replace`[默认] / `add` / `remove`）——标签可增量增删；
   * - `content_append` / `content_search_replace:{old,new,all?}`——正文局部更新；
   * - `before_id` / `after_id`——插到某兄弟前/后（自动把兄弟重排为 10/20/30）。
   *
   * 参数非法（`tag_mode` 缺 `tag_ids`、替换片段找不到、`knowledge_type` 不在枚举内…）
   * → 400 且带 `code`；改 `parent_id` 成环/父节点不存在 → 400。
   */
  app.patch('/api/knowledge/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    let updated
    try {
      updated = knowledge.update(id, req.body as never)
    } catch (e) {
      // 调用方传错参数 → 回落 400 而非 500
      if (e instanceof KnowledgeMoveError) {
        return reply.code(400).send({ error: e.message, code: e.code })
      }
      if (e instanceof KnowledgeValidationError) {
        return reply.code(400).send({ error: e.message, code: e.code })
      }
      // 写后自检失败（正文没真正落库）→ 500，绝不当成功返回
      if (e instanceof KnowledgeWriteError) {
        return reply.code(500).send({ error: e.message, code: e.code })
      }
      throw e
    }
    if (!updated) return reply.code(404).send({ error: '知识点不存在' })
    autoIndex(id)
    return updated
  })

  /**
   * 移动节点（**整棵子树跟随**）。
   *
   * 存在的意义：过去调整树形只能「建新节点 → 搬内容 → 删旧 → 重连关系」，
   * 一次重组 9 个节点 + 7 条关系，还丢复习记录。这里只改一个外键。
   *
   * R26：`parent_id` **改为可选**——「必填但又允许传 null」是个反直觉组合，
   * 只想排序的调用方被迫决定父节点。现在：
   * - 传 `parent_id`（含 `null` = 移到顶层）→ 移动父节点；
   * - 省略 `parent_id` 但带 `sort_order` / `before_id` / `after_id` / `is_orphan`
   *   → 原地排序/改标记，父节点不动；
   * - 什么都没带 → 400（无可执行操作）。
   */
  app.post('/api/knowledge/:id/move', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as {
      parent_id?: string | null
      sort_order?: number
      is_orphan?: boolean
      before_id?: string
      after_id?: string
    }
    const hasParent = 'parent_id' in body
    const hasOther =
      body.sort_order !== undefined ||
      body.before_id !== undefined ||
      body.after_id !== undefined ||
      body.is_orphan !== undefined
    if (!hasParent && !hasOther) {
      return reply.code(400).send({
        error:
          'parent_id 或排序参数（sort_order / before_id / after_id）至少给一个：' +
          '传 parent_id=null 移到顶层；省略 parent_id 则只排序、父节点不动',
      })
    }
    const r = knowledge.move(id, hasParent ? (body.parent_id ?? null) : undefined, {
      sort_order: body.sort_order,
      is_orphan: body.is_orphan,
      before_id: body.before_id,
      after_id: body.after_id,
    })
    if (!r.ok) {
      return reply
        .code(r.code === 'NOT_FOUND' ? 404 : 400)
        .send({ error: r.error, code: r.code })
    }
    return r
  })

  /**
   * 子树整体改挂。`mode`:
   * - `with_self`（默认）：该节点带整棵子树挂到新父节点下（等价 move）
   * - `children_only`：把它的直接子节点整体挂到新父节点，它自己原地不动
   *   ——「解散一个中间分类、把下层拍平」专用。
   */
  app.post('/api/knowledge/:id/reparent-subtree', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as {
      parent_id?: string | null
      mode?: 'with_self' | 'children_only'
    }
    if (!('parent_id' in body)) {
      return reply.code(400).send({ error: 'parent_id 必填（移到顶层请显式传 null）' })
    }
    const r = knowledge.reparentSubtree(id, body.parent_id ?? null, body.mode ?? 'with_self')
    if (!r.ok) {
      return reply
        .code(r.code === 'NOT_FOUND' ? 404 : 400)
        .send({ error: r.error, code: r.code })
    }
    return r
  })

  /**
   * **分裂节点**：正文太长时按分割点切开，各段变成本节点的子节点，
   * 原节点退化为空壳容器（标题/标签/复习进度/挂载题目/关系全部保留）。
   *
   * 与「新建 N 个子节点再手工搬内容」相比，一次请求完成，且不会因为
   * 重建节点而丢掉 SM-2 复习进度。分割点用 `marker`（原文某行开头）比
   * 字符偏移稳——正文改几个字也不会错位。
   */
  app.post('/api/knowledge/:id/split', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { segments?: SplitSegmentInput[] }
    if (!Array.isArray(body.segments) || body.segments.length === 0) {
      return reply.code(400).send({
        error: 'segments 必填且不能为空：每段一个 {title, marker|split_at|content}',
        code: 'NO_SEGMENTS',
      })
    }
    const r = knowledge.split(id, body.segments)
    if (!r.ok) {
      return reply
        .code(r.code === 'NOT_FOUND' ? 404 : r.code === 'WRITE_FAILED' ? 500 : 400)
        .send({ error: r.error, code: r.code, children: r.children })
    }
    // 新建的子节点都要进向量索引；原节点正文已清空，也要重建（否则索引里还是旧的长文）
    autoIndex([...r.children!.map((c) => c.knowledge_id), id])
    return r
  })

  /**
   * 记录一次阅读（R5）：打开详情页时调用。
   * 每小时冷却一次（防刷）；durationSec 回传本次停留秒数（始终累加）。
   */
  app.post('/api/knowledge/:id/read', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { durationSec?: number }
    const r = knowledge.recordRead(id, { durationSec: body.durationSec })
    if (!r) return reply.code(404).send({ error: '知识点不存在' })
    return r
  })

  /**
   * 软删除知识点。
   *
   * 返回**这一刀的影响面**，而不是只有一个 `{ok:true}`：
   * - `reparented_children`：被上提到祖父的子节点（删除不留孤儿）
   * - `affected_relations`：原本挂在该节点上的关系，现在**已经失效**
   *   （外键还指向软删节点，图谱上看似还在，实际是死边）
   *
   * 想一次做完「删旧 + 接管关系」，带查询参数
   * `?migrate_relations_to=<新节点id>`：先把关系迁到新节点再删。
   * 重建节点的正确顺序是：建新 → `migrate_relations_to` 删除旧的。
   *
   * R26：`?dry_run=true` = **预检不落刀**——算出一模一样的影响面后原样返回，
   * 数据库一个字节都不动。删除是结构性不可逆操作，先看代价再决定。
   */
  app.delete('/api/knowledge/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const q = (req.query ?? {}) as { migrate_relations_to?: string; dry_run?: string }
    const dryRun = q.dry_run === 'true' || q.dry_run === '1'

    // 只读预检：节点不存在直接 404。挂题不再是删除阻碍——删除时会自动处置题目关联。
    // 预检放在 migrate_relations_to 之前，纯粹是为了先确认节点存在，
    // 免得对不存在的节点做半截关系迁移。
    const guard = knowledge.remove(id, { dryRun: true })
    if (!guard.ok) return reply.code(404).send({ error: '知识点不存在或已删除' })
    const linked = guard.blocked_by_questions ?? 0
    const reassignment = guard.question_reassign

    let migrated: { moved: number; dropped: number } | null = null
    if (q.migrate_relations_to) {
      // 预检模式下不做迁移：迁移本身是写操作，会违背「什么都不改」的承诺
      if (dryRun) {
        return reply.code(400).send({ error: 'dry_run 预检不支持 migrate_relations_to（迁移是写操作）' })
      }
      const m = knowledge.migrateRelations(id, q.migrate_relations_to)
      if (!m.ok) return reply.code(400).send({ error: m.error })
      migrated = { moved: m.moved ?? 0, dropped: m.dropped ?? 0 }
    }
    const r = knowledge.remove(id, { dryRun })
    if (!r.ok) return reply.code(404).send({ error: '知识点不存在或已删除' })
    if (dryRun) {
      const affected = r.affected_relations.length
      const qr = r.question_reassign
      const questionHint = qr
        ? `将处置 ${qr.total} 道挂载题目：` +
          `${qr.relinked.length} 道改挂父节点、${qr.unlinked.length} 道变未关联、` +
          `${qr.edge_removed.length} 道只删本节点关联。`
        : ''
      return {
        ok: true,
        dry_run: true,
        knowledge_id: id,
        reparented_children: r.reparented_children,
        affected_relations: r.affected_relations,
        blocked_by_questions: linked,
        question_reassign: qr,
        deletable: true,
        hint:
          `【预检】不会真的删除。将上提 ${r.reparented_children.length} 个子节点、` +
          `失效 ${affected} 条关系。${questionHint}` +
          (affected > 0
            ? '确认无误后去掉 dry_run 重发；想连关系一起接管就带 ?migrate_relations_to=<新id>。'
            : '确认无误后去掉 dry_run 重发即可。'),
      }
    }
    // 知识点已删除：其向量索引是纯缓存，直接移除即可；评论随目标清理
    search.removeKnowledge(id)
    comments.removeByTarget('knowledge', id)
    const affected = r.affected_relations.length
    return {
      ok: true,
      knowledge_id: id,
      reparented_children: r.reparented_children,
      affected_relations: r.affected_relations,
      migrated_relations: migrated,
      question_reassign: r.question_reassign,
      // 死边提示：直接告诉调用方下一步该干什么，而不是让它自己猜
      hint:
        affected > 0 && !migrated
          ? `该节点有 ${affected} 条关系已失效（仍指向已删节点）。` +
            `如需保留，请在删除前调 POST /api/relations/migrate 把它们迁到新节点，或本次改为带 ?migrate_relations_to=<新id> 重发。`
          : undefined,
    }
  })

  /**
   * 批量操作：**逐项返回结果**，而不是只回最后一个。
   *
   * 为什么需要：一次重组要发十几个请求，只回一个 `{ok:true}` 根本无法确认
   * 哪些成功哪些失败；而且并发发还容易撞 SQLite 写锁。
   *
   * 支持 `$ref` 引用前面步骤的产物：op 上写 `ref: "a"`，后续 op 的 id 类字段
   * 可以写 `{ "$ref": "a" }`，执行时替换成上一步新建出来的真实 id。
   * 于是「建 9 个节点 + 连 7 条关系」可以一个请求写完。
   *
   * 语义：默认**尽力而为**——单条失败不影响后续；`stop_on_error: true` 则遇到
   * 第一条失败就停下，剩余项标记 `skipped`。
   */
  app.post('/api/knowledge/batch', async (req, reply) => {
    const body = (req.body ?? {}) as {
      ops?: BatchOp[]
      stop_on_error?: boolean
      response_mode?: string
    }
    const ops = body.ops
    if (!Array.isArray(ops) || ops.length === 0) {
      return reply.code(400).send({ error: 'ops 必须是非空数组' })
    }
    if (ops.length > 500) {
      return reply.code(400).send({ error: '单次批量上限 500 条' })
    }
    const { ok, results } = runBatchOps(
      {
        knowledge,
        // R22：题目侧依赖。hook 里把题目的从属数据一并清掉，与 DELETE /api/questions/:id 口径一致。
        questions,
        hooks: {
          autoIndex,
          cleanup: (id) => {
            search.removeKnowledge(id)
            comments.removeByTarget('knowledge', id)
          },
          autoIndexQuestion: qAutoIndex,
          cleanupQuestion: (id) => {
            qsearch.removeQuestion(id)
            comments.removeByTarget('question', id)
            new QuestionAttemptRepository(db).removeByQuestion(id)
            new QuestionRevisionRepository(db).removeByQuestion(id)
          },
        },
      },
      ops,
      body.stop_on_error === true,
    )
    const succeeded = results.filter((r) => r.ok).length
    const failed = results.filter((r) => !r.ok && !r.skipped).length
    const skipped = results.filter((r) => r.skipped).length
    // R26：`ok:false` ≠ 「整体失败」。7 成 1 败时顶层曾是 ok:false，调用方
    // （尤其 AI）容易以为整批都废了，从而把已成功的 7 条重建一遍。
    // 用 `partial` 把「部分成功」说出来，计数摘要本来就有，只是没人告诉你该怎么读。
    const partial = succeeded > 0 && failed + skipped > 0
    // R26：`response_mode: minimal`（顶层）或**单个 op** 上写 `response_mode`，
    // 让成功项只回 {index, op, ok, id}——建 20 个节点时省掉 20 份 title/data。
    // 失败项永不裁剪：错误信息是批量场景下唯一可用的定位手段。
    const topMinimal = body.response_mode === 'minimal'
    // R28：批量里写入正文的 op 会带回渲染体检。体检结果属于「错误信息」性质——
    // minimal 裁剪必须留住它，否则「写进去了但渲染坏了」又会被静默吞掉。
    let mdErrors = 0
    for (const r of results) mdErrors += r.md_check?.errors.length ?? 0
    const trimmed = results.map((r, i) => {
      const wantMinimal = topMinimal || (ops[i] as { response_mode?: string })?.response_mode === 'minimal'
      if (!wantMinimal) return r
      const out: BatchItemResult = { index: r.index, op: r.op, ok: r.ok }
      if (r.ref !== undefined) out.ref = r.ref
      if (r.knowledge_id !== undefined) out.knowledge_id = r.knowledge_id
      if (r.question_id !== undefined) out.question_id = r.question_id
      if (r.error !== undefined) out.error = r.error
      if (r.skipped !== undefined) out.skipped = r.skipped
      if (r.md_check !== undefined) out.md_check = r.md_check
      return out
    })
    return reply.code(ok ? 200 : 207).send({
      ok,
      ...(partial ? { partial: true } : {}),
      total: results.length,
      succeeded,
      failed,
      skipped,
      // R28：全文里 LaTeX/Markdown 语法错误的总条数（0 = 所有写入的正文都能正常渲染）。
      // 逐项明细在 `results[i].md_check` 里，只在有问题的项上出现。
      md_errors: mdErrors,
      results: trimmed,
    })
  })

  /** 导入拆解（模块1）：把 Markdown/文本交给 AI 拆解为原子知识点树并入库。
   *  单次导入上限 200 个原子点（计划书 8B「单次导入限 200 个原子点」）。 */
  app.post('/api/import', async (req, reply) => {
    const body = req.body as {
      text?: string
      parent_id?: string | null
      tag_ids?: string[]
      source?: 'import' | 'dialog'
    }
    if (!body || typeof body.text !== 'string' || body.text.trim().length === 0) {
      return reply.code(400).send({ error: 'text 必填' })
    }
    let result
    try {
      result = await importer.importText(body.text, {
        parentId: body.parent_id ?? null,
        tagIds: body.tag_ids,
        source: body.source,
      })
    } catch (e) {
      return llmErrorReply(reply, e, 'POST /api/import')
    }
    if (result.created > 200) {
      return reply.code(413).send({
        error: `单次导入超过 200 个原子点（实际 ${result.created}），请拆分后再导入`,
        created: result.created,
      })
    }
    autoIndex(result.ids)
    return result
  })

  // ---- 内容录入流水线（docs/15）：L0 解析 → L1 切分 → L2 抽取 → L3 落库 ----

  /** 解析缓存与上传目录：重复上传同一份文件按内容 hash 命中，不重复付视觉解析的钱。 */
  // 用 defaultCacheDir()：cwd 可能是 apps/server，写死 join(cwd,...) 会让同一个 token
  // 在 CLI 与 HTTP 之间互相「看不见」（PARSE_CACHE_MISS）
  const ingestCacheDir = defaultCacheDir()
  const uploadDir = join(process.cwd(), '.cache', 'upload')
  /** 录入类上传的单文件上限（全局 multipart 的 10MB 是给图片资源的，扫描书会超）。 */
  const INGEST_MAX_BYTES = 300 * 1024 * 1024

  /**
   * L0：上传文件 → ParsedDocument（不落库）。返回 token 供 extract 阶段复用。
   *
   * 扫描件走本地 OCR（RapidOCR 侧车）。三个参数都必须能被显式关掉/收窄：
   *   · `ocr=off`        不 OCR（只要文本层）
   *   · `ocr=force`      忽略文本层，整篇图页都 OCR
   *   · `ocr_max_pages`  单次最多 OCR 多少页（默认 20）。**不是总量限制**：
   *                      页级缓存按页落盘，反复调用会一批批往前推，已完成的页只花几毫秒。
   */
  app.post('/api/ingest/parse', async (req, reply) => {
    // 用 parts() 逐个读，**不能**读 `req.body`：@fastify/multipart 没开 attachFieldsToBody，
    // 文本字段不会进 body（实测 ocr=off 被静默忽略，OCR 照跑）。也不能只读 data.fields：
    // 那要求字段排在文件之前，调用方顺序一变参数就丢了。
    // 单次上限单独放开到 300MB：全局 multipart 的 10MB 是给图片资源定的，
    // 一本扫描书动辄 70MB+（实测 318 页 JP2 = 76MB），沿用 10MB 会直接 413。
    const partsApi = req as unknown as {
      parts: (options?: { limits?: { fileSize?: number } }) => AsyncIterable<{
        type: 'file' | 'field'
        fieldname: string
        filename?: string
        value?: unknown
        toBuffer: () => Promise<Buffer>
      }>
    }
    const fields: Record<string, unknown> = {}
    let buf: Buffer | null = null
    let filename = ''
    try {
      for await (const part of partsApi.parts({ limits: { fileSize: INGEST_MAX_BYTES } })) {
        if (part.type === 'file') {
          if (buf) continue // 多余的文件part要消费掉，否则流不结束
          buf = await part.toBuffer()
          filename = part.filename ?? ''
        } else {
          fields[part.fieldname] = part.value
        }
      }
    } catch (e) {
      const code = (e as { code?: string }).code ?? ''
      if (code.includes('FILE_TOO_LARGE') || code === 'FST_REQ_FILE_TOO_LARGE') {
        return reply.code(413).send({
          error: `文件超过单次录入上限 ${Math.round(INGEST_MAX_BYTES / 1024 / 1024)}MB：${filename || '上传的文件'}`,
          code: 'FILE_TOO_LARGE',
        })
      }
      throw e
    }
    if (!buf) return reply.code(400).send({ error: '缺少上传文件（multipart/form-data）' })
    if (!buf.length) return reply.code(400).send({ error: '上传文件为空' })
    const ext = extname(filename) || '.bin'
    const hash = createHash('sha256').update(buf).digest('hex')
    mkdirSync(uploadDir, { recursive: true })
    const filePath = join(uploadDir, `${hash}${ext}`)
    writeFileSync(filePath, buf)

    const rawOcr = typeof fields.ocr === 'string' ? fields.ocr : ''
    const ocr: 'auto' | 'off' | 'force' = rawOcr === 'off' || rawOcr === 'force' ? rawOcr : 'auto'
    // OCR 引擎：rapidocr（默认，离线快、公式差） / vision（慢、公式准）
    const rawEngine = typeof fields.ocr_engine === 'string' ? fields.ocr_engine : ''
    const ocrEngine: 'rapidocr' | 'vision' = rawEngine === 'vision' ? 'vision' : 'rapidocr'
    const rawCap = Number(fields.ocr_max_pages)
    const ocrMaxPages = Number.isFinite(rawCap) && rawCap > 0 ? Math.min(200, Math.floor(rawCap)) : 20
    const requireOcr = fields.require_ocr === '1' || fields.require_ocr === 'true'

    try {
      const doc = await parseFile(filePath, {
        cacheDir: ingestCacheDir,
        ocr,
        ocrEngine,
        ocrMaxPages,
        // 视觉失败必须明确报错：降级成「没有文字但继续」会把一份卷子静默导成 0 题
        requireOcr: requireOcr || (ocrEngine === 'vision' && ocr !== 'off'),
      })
      return {
        document: doc,
        token: doc.content_hash,
        // 回显生效的引擎与策略：前端据此提示「这次是视觉转写」；也让「参数被静默丢掉」暴露出来
        // （路由层丢参数是这个项目的老毛病：copy_from / sort_order / references 都丢过）
        ocr_engine: ocrEngine,
        ocr,
        ocr_status: ocrEngine === 'rapidocr' ? await ocrStatus() : null,
        vision_status: ocrEngine === 'vision' ? await visionStatus() : null,
      }
    } catch (e) {
      if (e instanceof ParseError) {
        const status = e.code === 'OCR_UNAVAILABLE' ? 503 : 400
        return reply.code(status).send({ error: e.message, code: e.code })
      }
      throw e
    }
  })

  /** OCR 引擎是否可用。让前端在跑 20 分钟之前就知道「这台机器能不能 OCR」。 */
  app.get('/api/ingest/ocr-status', async () => ocrStatus())

  /** 视觉解析是否可用（模型 + PyMuPDF 渲染）。 */
  app.get('/api/ingest/vision-status', async () => visionStatus())

  /** L1+L2：切分 + 抽题 → 预览。**不落库**——抽完直接入库会把编造的答案固化进复习队列。 */
  app.post('/api/ingest/extract', async (req, reply) => {
    const body = req.body as {
      markdown?: string
      token?: string
      mode?: 'paper' | 'material'
      batch_size?: number
    }
    const mode: 'paper' | 'material' = body?.mode === 'material' ? 'material' : 'paper'
    // material 曾经是静默错语义的坑：路由收下 mode=material，extract 却只有题目抽取器，
    // 讲义正文会被当题抽。现在知识点走独立端点，这里直接拒绝而不是假装支持。
    if (mode === 'material') {
      return reply.code(400).send({
        error: '知识点抽取请用 POST /api/ingest/extract-knowledge（mode=material 已不再等同于题目抽取）',
        code: 'MATERIAL_MODE_MOVED',
      })
    }

    let doc: ParsedDocument | null = null
    if (typeof body?.token === 'string' && body.token) {
      doc = await loadParsed(body.token, ingestCacheDir)
      if (!doc) {
        return reply
          .code(404)
          .send({ error: `解析缓存已失效（token=${body.token}），请重新调用 /api/ingest/parse`, code: 'PARSE_CACHE_MISS' })
      }
    } else if (typeof body?.markdown === 'string' && body.markdown.trim()) {
      const text = body.markdown.trim()
      doc = {
        title: '粘贴内容',
        file_path: '',
        markdown: text,
        pages: [{ page: 1, text, char_count: text.length, images: 0, source: 'text_layer' }],
        scan_pages: [],
        warnings: [],
        content_hash: createHash('sha256').update(text).digest('hex'),
      }
    } else {
      return reply.code(400).send({ error: 'token 或 markdown 必填其一' })
    }

    // 无 key 直接 400：不要用 mock 假装跑通（docs/15 §6.3）
    const conf = loadConfig('SPLIT')
    if (conf.provider === 'mock' || !conf.apiKey) {
      return reply.code(400).send({ error: '未配置 LLM（LLM_SPLIT_PROVIDER / API key），无法抽题', code: 'NO_LLM_KEY' })
    }

    const segments = segmentDocument(doc, mode)
    if (segments.length === 0) {
      return reply
        .code(400)
        .send({ error: `没能切出任何段落（mode=${mode}）。试卷请确认有「1. 2.」式题号，讲义请改用 mode=material`, code: 'NO_SEGMENTS' })
    }

    try {
      const result = await extractQuestions(segments, {
        ...(typeof body?.batch_size === 'number' ? { batchSize: body.batch_size } : {}),
      })
      return {
        ...result,
        mode,
        segments: segments.map((s) => ({
          index: s.index,
          label: s.label,
          page_from: s.page_from,
          page_to: s.page_to,
          chars: s.text.length,
          oversize: s.oversize ?? false,
        })),
      }
    } catch (e) {
      return llmErrorReply(reply, e, 'POST /api/ingest/extract')
    }
  })

  // ================= 知识点链路（material）：章节树 → 知识点抽取 → 比对合并 =================

  /** token / markdown → ParsedDocument。两条新链路共用，缺哪个都明确 400/404。 */
  const resolveIngestDoc = async (
    body: { token?: string; markdown?: string } | undefined,
  ): Promise<{ doc: ParsedDocument } | { error: string; code: string; status: number }> => {
    if (typeof body?.token === 'string' && body.token) {
      const doc = await loadParsed(body.token, ingestCacheDir)
      if (!doc) {
        return {
          error: `解析缓存已失效（token=${body.token}），请重新调用 /api/ingest/parse`,
          code: 'PARSE_CACHE_MISS',
          status: 404,
        }
      }
      return { doc }
    }
    if (typeof body?.markdown === 'string' && body.markdown.trim()) {
      const text = body.markdown.trim()
      return {
        doc: {
          title: '粘贴内容',
          file_path: '',
          markdown: text,
          pages: [{ page: 1, text, char_count: text.length, images: 0, source: 'text_layer' }],
          scan_pages: [],
          warnings: [],
          content_hash: createHash('sha256').update(text).digest('hex'),
        },
      }
    }
    return { error: 'token 或 markdown 必填其一', code: 'NO_INPUT', status: 400 }
  }

  /** material L1：建章节树（只读，不调 LLM）。先让人看清「会被切成哪几节」。 */
  app.post('/api/ingest/outline', async (req, reply) => {
    const body = req.body as { token?: string; markdown?: string; max_level?: number; with_body?: boolean }
    const r = await resolveIngestDoc(body)
    if ('error' in r) return reply.code(r.status).send({ error: r.error, code: r.code })

    const maxLevel = typeof body?.max_level === 'number' ? Math.min(3, Math.max(0, body.max_level)) : 2
    const tree = buildOutline(r.doc, { maxLevel })
    const flat = flattenOutline(tree)
    const counts: Record<string, number> = {}
    for (const s of flat) counts[s.kind] = (counts[s.kind] ?? 0) + 1

    return {
      chapters: tree.length,
      section_count: flat.length,
      kind_counts: counts,
      /** 可直接送进 extract-knowledge 的叶子段（正文类且非空） */
      extractable: flat.filter((s) => s.kind === 'content' && s.body.trim()).length,
      tree: tree.map(slimOutline),
      sections: flat.map((s) => ({
        label: s.label,
        title: s.title,
        kind: s.kind,
        path: s.path,
        path_key: s.path_key,
        depth: s.depth,
        page_from: s.page_from,
        page_to: s.page_to,
        chars: s.body.length,
        ...(body?.with_body ? { body: s.body } : {}),
      })),
    }
  })

  /**
   * material L2：段 → 知识点（只返回，不落库）。
   *
   * 慢（每节一次 LLM 调用），所以支持 `limit` 分批；`labels` 可精确指定几节先试。
   */
  app.post('/api/ingest/extract-knowledge', async (req, reply) => {
    const body = req.body as {
      token?: string
      markdown?: string
      max_level?: number
      labels?: string[]
      limit?: number
      max_section_chars?: number
    }
    const r = await resolveIngestDoc(body)
    if ('error' in r) return reply.code(r.status).send({ error: r.error, code: r.code })

    const conf = loadConfig('SPLIT')
    if (conf.provider === 'mock' || !conf.apiKey) {
      return reply.code(400).send({ error: '未配置 LLM（LLM_SPLIT_PROVIDER / API key），无法抽知识点', code: 'NO_LLM_KEY' })
    }

    const maxLevel = typeof body?.max_level === 'number' ? Math.min(3, Math.max(0, body.max_level)) : 2
    const flat = flattenOutline(buildOutline(r.doc, { maxLevel }))
    let targets = flat.filter((s) => s.kind === 'content' && s.body.trim() && s.children.length === 0)
    if (Array.isArray(body?.labels) && body.labels.length) {
      const want = new Set(body.labels.map(String))
      targets = targets.filter((s) => want.has(s.label) || want.has(s.path))
    }
    const limit = typeof body?.limit === 'number' && body.limit > 0 ? Math.floor(body.limit) : targets.length
    targets = targets.slice(0, limit)

    if (targets.length === 0) {
      return reply.code(400).send({ error: '没有可抽取的正文段（检查 max_level / labels）', code: 'NO_SECTIONS' })
    }

    try {
      const res = await extractOutlineKnowledge(targets, {
        ...(typeof body?.max_section_chars === 'number' ? { maxSectionChars: body.max_section_chars } : {}),
      })
      return {
        sections_planned: targets.length,
        sections_done: res.sections.length,
        total_nodes: res.total_nodes,
        failures: res.failures,
        sections: res.sections.map((s) => ({
          label: s.section.label,
          path: s.section.path,
          page_from: s.section.page_from,
          page_to: s.section.page_to,
          chunks: s.chunks,
          ms: s.ms,
          warnings: s.warnings,
          nodes: s.nodes,
        })),
      }
    } catch (e) {
      return llmErrorReply(reply, e, 'POST /api/ingest/extract-knowledge')
    }
  })

  /**
   * material L3：知识点比对 + 合并。
   *
   * **默认 dry_run**：只返回 plan（新建/已存在/更新/冲突/缺失各多少、每条为什么）。
   * 必须显式 `dry_run: false` 才写库——写入会把已有正文覆盖掉，不可逆。
   */
  app.post('/api/ingest/merge-knowledge', async (req, reply) => {
    const body = req.body as { parent_id?: string; nodes?: unknown[]; dry_run?: boolean }
    if (typeof body?.parent_id !== 'string' || !body.parent_id) {
      return reply.code(400).send({ error: 'parent_id 必填（挂到哪个知识点下）', code: 'NO_PARENT' })
    }
    if (!Array.isArray(body?.nodes) || body.nodes.length === 0) {
      return reply.code(400).send({ error: 'nodes 必填且为非空数组', code: 'NO_NODES' })
    }
    const parent = knowledge.get(body.parent_id)
    if (!parent) {
      return reply.code(404).send({ error: `挂载点不存在：${body.parent_id}`, code: 'PARENT_NOT_FOUND' })
    }

    const merger = new KnowledgeMerger(db)
    let plan: ReturnType<KnowledgeMerger['plan']>
    try {
      plan = merger.plan(body.parent_id, body.nodes as MergeInputNode[])
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message, code: 'PLAN_FAILED' })
    }

    const dryRun = body?.dry_run !== false
    const result = merger.apply(plan, { dryRun })
    return {
      dry_run: dryRun,
      parent: { knowledge_id: parent.knowledge_id, title: parent.title },
      counts: plan.counts,
      missing_total: plan.missing_total,
      items: plan.items,
      ...(dryRun ? {} : { applied: result }),
    }
  })

  /**
   * L3：把预览结果落库。默认整批一个事务；逐题按指纹查重（命中则 skipped）。
   *
   * R61：可选 `paper` —— 传了就**建卷并把题归入卷内**（`paper_order` 由落库层
   * 顺序生成）。不传则全进散题池（老行为，零回归）。
   *
   * 为什么卷要在这一步建而不是更早：卷面顺序取决于**实际落库的题**——
   * 预览阶段用户可能勾掉几道题，那时定顺序会留空洞。
   */
  /**
   * 统一录入编排（知识点 + 题目）——IngestService 的 HTTP 入口。
   *
   * 与上面的 `/api/ingest/apply` 区别：那个端点接收**已经抽好的题目数组**做落库；
   * 这里接收材料（token/file/plan），走「解析 → 视觉 → 计划 → 落库 → 挂题」全链路。
   * 两条路互不替代，别合并——合并会让「只补几道题」也重新抽一遍知识点。
   *
   * POST /api/ingest/prepare  只读出计划，一行不写库
   * POST /api/ingest/commit   从 prepared 的计划落库（由调用方显式触发）
   */
  app.post('/api/ingest/prepare', async (req, reply) => {
    const body = req.body as {
      parent_id?: string
      token?: string
      file?: string
      plan?: unknown
      source_name?: string
      chapter?: string
      sections?: string[]
      limit?: number
      dry_run?: boolean
      options?: Record<string, unknown>
    }
    if (!body || !body.parent_id) {
      return reply.code(400).send({ error: 'parent_id 必填' })
    }
    const hasSource = body.token || body.file || body.plan
    if (!hasSource) {
      return reply.code(400).send({ error: 'token / file / plan 三选一' })
    }
    const src = body.plan
      ? ({ kind: 'plan' as const, plan: body.plan as UnifiedPlan })
      : body.token
        ? ({ kind: 'token' as const, token: body.token, file: body.file })
        : ({ kind: 'file' as const, file: body.file! })
    const o = body.options ?? {}
    const bool = (k: string, d: boolean): boolean => (typeof o[k] === 'boolean' ? (o[k] as boolean) : d)
    const svc = new IngestService({ db })
    try {
      const prepared = await svc.prepare({
        source: src,
        parentId: body.parent_id,
        ...(body.source_name ? { sourceName: body.source_name } : {}),
        ...(body.chapter ? { chapter: body.chapter } : {}),
        ...(body.sections ? { sections: body.sections } : {}),
        ...(body.limit ? { limitSections: body.limit } : {}),
        containerGuides: bool('container_guides', true),
        shape: bool('shape', true),
        align: bool('align', true),
        semantic: bool('semantic', true),
        reconcile: bool('reconcile', true),
        fullCoverage: bool('full_coverage', true),
        vision: bool('vision', true),
        checkpointDir: bool('extract_cache', true) ? undefined : null,
      })
      return {
        plan: prepared.plan,
        source_hash: prepared.sourceHash,
        incomplete_reason: prepared.incompleteReason,
        elapsed_ms: prepared.elapsedMs,
        summary: summarize(prepared),
      }
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message })
    }
  })

  app.post('/api/ingest/commit', async (req, reply) => {
    const body = req.body as {
      plan?: unknown
      source_hash?: string
      allow_partial?: boolean
      link?: boolean
      paper?: { title?: string; kind?: 'exam' | 'collection'; source_file?: string } | false
    }
    if (!body || !body.plan) {
      return reply.code(400).send({ error: 'plan 必填（来自 /api/ingest/prepare）' })
    }
    const plan = body.plan as UnifiedPlan
    const svc = new IngestService({ db })
    try {
      const r = await svc.commit(
        {
          plan,
          doc: null,
          sourceHash: body.source_hash,
          incompleteReason: incompletePlanReason(plan),
          elapsedMs: 0,
        },
        {
          allowPartial: body.allow_partial === true,
          link: body.link !== false,
          ...(body.paper === false
            ? { paper: false as const }
            : body.paper
              ? {
                  paper: {
                    title: body.paper.title ?? '导入材料',
                    kind: body.paper.kind ?? 'exam',
                    sourceFile: body.paper.source_file ?? '',
                    confirmed: true,
                  },
                }
              : {}),
        },
      )
      return {
        apply: r.apply,
        link: r.link,
        elapsed_ms: r.elapsedMs,
      }
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message })
    }
  })

  app.post('/api/ingest/apply', async (req, reply) => {
    const body = req.body as {
      questions?: unknown[]
      force?: boolean
      allowPartial?: boolean
      /** R61 建卷参数。`identity_key` 是幂等身份（同一份材料不建第二张卷）。 */
      paper?: {
        title?: string
        identity_key?: string
        kind?: string
        year?: number | null
        term?: string
        subject?: string
        org?: string
        source_file?: string
        confirmed?: boolean
      }
      /** 兼容旧调用方：只给 sourceHash 时不建卷 */
      source_hash?: string
    }
    if (!body || !Array.isArray(body.questions) || body.questions.length === 0) {
      return reply.code(400).send({ error: 'questions 必填且为非空数组' })
    }
    const qs = body.questions as ExtractedQuestion[]
    // 报错必须带下标和字段名：批量里一句「某题不合法」等于没说（R26 约定）
    for (let i = 0; i < qs.length; i++) {
      const q = qs[i]
      if (!q || typeof q.content !== 'string' || !q.content.trim()) {
        return reply.code(400).send({ error: `questions[${i}].content 不能为空`, index: i })
      }
    }

    // R61：建卷。`identity_key` 或 `title` 缺一就不建（见 PaperPlanner.plan 的说明：
    // 一份没名字的材料不该冒充一张卷）。大题标题取题里首次出现的 `paper_part`，
    // 那正是卷面顺序。
    let paperCtx: ReturnType<PaperPlanner['plan']> = null
    if (body.paper && (body.paper.identity_key || body.paper.title)) {
      const partTitles: string[] = []
      const seen = new Set<string>()
      for (const q of qs) {
        const t = (q.paper_part ?? '').trim()
        if (!t || seen.has(t)) continue
        seen.add(t)
        partTitles.push(t)
      }
      paperCtx = new PaperPlanner(db).plan(
        {
          db,
          ...(body.paper.identity_key ? { identityKey: body.paper.identity_key } : {}),
          title: body.paper.title ?? '',
          ...(body.paper.kind ? { kind: body.paper.kind as never } : {}),
          ...(body.paper.year !== undefined ? { year: body.paper.year } : {}),
          ...(body.paper.term ? { term: body.paper.term } : {}),
          ...(body.paper.subject ? { subject: body.paper.subject } : {}),
          ...(body.paper.org ? { org: body.paper.org } : {}),
          ...(body.paper.source_file ? { sourceFile: body.paper.source_file } : {}),
          ...(body.paper.confirmed !== undefined ? { confirmed: body.paper.confirmed } : {}),
        },
        partTitles,
      )
    }

    try {
      const r = applyQuestions(db, qs, {
        force: body.force === true,
        allowPartial: body.allowPartial === true,
        ...(body.source_hash ? { sourceHash: body.source_hash } : {}),
        ...(paperCtx ? { paper: paperCtx } : {}),
      })
      return {
        ...r,
        // 卷相关信息单独一组，避免与题目的 created/skipped 混淆
        paper: {
          paper_id: r.paper_id,
          title: paperCtx?.paper.title ?? '',
          attached: r.paper_attached,
          warnings: paperCtx?.warnings ?? [],
        },
      }
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message, code: 'APPLY_FAILED' })
    }
  })

  /** 按批次整批撤销（软删）。导错一批时不用逐题找。 */
  app.post('/api/questions/rollback-batch', async (req, reply) => {
    const body = req.body as { batch_id?: string }
    if (!body || typeof body.batch_id !== 'string' || !body.batch_id.trim()) {
      return reply.code(400).send({ error: 'batch_id 必填' })
    }
    const batchId = body.batch_id.trim()
    const deleted = questions.softDeleteByBatch(batchId)
    return { batch_id: batchId, deleted }
  })

  // ---- 答题 / 复习 ----
  app.post('/api/knowledge/:id/answer', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = req.body as { grade?: number; questionId?: string; duration?: number }
    if (typeof body?.grade !== 'number') {
      return reply.code(400).send({ error: 'grade 必填且为 0-5 数字' })
    }
    const fb = review.recordAnswer(id, body.grade, {
      questionId: body.questionId,
      duration: body.duration,
    })
    if (!fb) return reply.code(404).send({ error: '知识点不存在' })
    return fb
  })

  app.get('/api/review/due', async (req) => {
    const q = req.query as { limit?: string }
    return review.dueReviews(q.limit ? Number(q.limit) : 50)
  })

  app.post('/api/review/:queueId/complete', async (req, reply) => {
    const { queueId } = req.params as { queueId: string }
    const ok = review.completeReview(queueId)
    if (!ok) return reply.code(404).send({ error: '复习项不存在' })
    return { ok: true }
  })

  // ---- 进度 ----
  app.get('/api/progress', async () => {
    const map = review.aggregateProgress()
    return Object.fromEntries(map)
  })

  app.get('/api/weak-points', async () => review.weakPoints())

  // ---- 仪表盘统计（模块5） ----
  app.get('/api/dashboard', async () => stats.dashboard())

  // ---- 设置（embedding 后端 / 召回通道 / 判定层）----
  /** 读取设置。API key 只回传「有没有」，不回传明文。 */
  app.get('/api/settings', async () => settings.publicView())

  /**
   * 修改设置。改完立即热切换 embedding 后端。
   * 换了后端（或模型）后向量维度可能变化，旧索引不可用，需重建。
   */
  app.patch('/api/settings', async (req, reply) => {
    const body = req.body as SettingsPatch
    if (!body || typeof body !== 'object') {
      return reply.code(400).send({ error: 'body 必填' })
    }
    settings.save(body)
    const embedder = applyEmbedder()
    return {
      settings: settings.publicView(),
      backend: embedder.label,
      reindex_required: true,
    }
  })

  /** 测试 embedding 连通性（不落库，用完即弃）。 */
  app.post('/api/settings/embedding/test', async () => {
    const s = settings.get().embedding
    const embedder = createEmbedder(s, settings.resolveApiKey(s))
    return { backend: embedder.label, ...(await embedder.probe()) }
  })

  /**
   * 测试某个对话档位能否真的出话（R62）。
   *
   * 为什么要单独测：R61 实测同一账号下 12 个模型可用、40 个 404，
   * 而**可用性是账号级且动态的**——今天能用的模型明天可能 404。
   * 用户在界面上排了 5 档，必须能先在原地知道哪档是活的，
   * 而不是切过去、发一句话、看到一个英文报错再猜。
   *
   * 请求体给 id 则测已存档位；给完整字段则测「还没保存的草稿」
   * （否则用户得先存下一个可能 404 的配置才能测，本末倒置）。
   */
  app.post('/api/settings/chat/test', async (req, reply) => {
    const body = (req.body ?? {}) as {
      id?: string
      provider?: string
      model?: string
      baseUrl?: string
      apiKey?: string
    }
    const stored = body.id ? settings.get().chat.profiles.find((p) => p.id === body.id) : undefined
    if (body.id && !stored) return reply.code(404).send({ error: `档位不存在：${body.id}` })

    const cfg = llmConfigFrom({
      provider: body.provider ?? stored?.provider,
      model: body.model ?? stored?.model,
      baseUrl: body.baseUrl ?? stored?.baseUrl,
      // 草稿里没填 key 时，沿用该档已存的（前端拿不到明文）
      apiKey: body.apiKey || stored?.apiKey,
    })
    if (!cfg.model || cfg.model === 'mock-model') {
      return reply.code(400).send({ error: '模型名必填', code: 'MODEL_REQUIRED' })
    }

    const t0 = Date.now()
    try {
      // 用真链路（chatDetailed）而不是裸 fetch：这样探针能顺带暴露
      // 「推理模型把预算吃光导致空正文」——那正是 R61 里最容易误判成「模型坏了」的一种。
      const r = await chatDetailed(cfg, [{ role: 'user', content: '只回两个字：收到' }], {
        maxTokens: 1024,
        temperature: 0,
        timeoutMs: 90_000,
      })
      const ms = Date.now() - t0
      const chars = r.content.trim().length
      return {
        ok: chars > 0,
        ms,
        model: cfg.model,
        content: r.content.slice(0, 40),
        finish_reason: r.finish_reason,
        reasoning_chars: r.reasoning?.length ?? 0,
        // 空正文要给出可执行的原因，不能只说「失败」
        hint: chars > 0 ? '' : `模型有响应但正文为空（reasoning ${r.reasoning?.length ?? 0} 字，finish=${r.finish_reason}）——推理模型可能吃光了 1024 tokens 预算`,
      }
    } catch (e) {
      const err = e as LLMError
      return {
        ok: false,
        ms: Date.now() - t0,
        model: cfg.model,
        error: err.message,
        code: err.code ?? 'PROBE_FAILED',
        status: (err.detail as { status?: number } | undefined)?.status,
      }
    }
  })

  // ---- 召回层（R7）：多路融合，只给候选不做判定 ----
  /** 关键词召回：不调 LLM，纯本地多路融合，用于搜索框等即时场景。 */
  app.get('/api/recall', async (req, reply) => {
    const q = req.query as { q?: string; content?: string; limit?: string }
    if (!q.q) return reply.code(400).send({ error: 'q 必填' })
    return recall.recall(
      { title: q.q, content: q.content },
      q.limit ? Number(q.limit) : undefined,
    )
  })

  /**
   * R7 智能归并：召回候选 + LLM 判定（新增 / 合并 / 补充 / 关联）。
   * action=recall 时只召回不判定，便于前端先出候选再决定要不要调模型。
   */
  app.post('/api/knowledge/propose', async (req, reply) => {
    const body = req.body as {
      title?: string
      content?: string
      tag_ids?: string[]
      exclude_id?: string
      limit?: number
      skip_judge?: boolean
    }
    if (!body?.title) return reply.code(400).send({ error: 'title 必填' })
    return judge.propose({
      title: body.title,
      content: body.content,
      tag_ids: body.tag_ids,
      exclude_id: body.exclude_id,
      limit: body.limit,
      skipJudge: body.skip_judge === true,
    })
  })

  // ---- 向量语义检索（模块6） ----
  /**
   * 语义搜索：需配置 embedding API key，否则返回空并提示。
   *
   * R26：每条命中带 `breadcrumb`（**祖先链**，不含自身——自身字段已在命中里）。
   * 此前的痛处：搜「积分方法」拿到一堆叶子标题，却看不出它们挂在哪个父节点下，
   * 于是「一元积分下面已经有哪些方法」要反复钻树才能判断，新增极易重复。
   * 面包屑含各级 id，定位 + 判重一次完成。
   */
  app.get('/api/search', async (req, reply) => {
    const q = req.query as { q?: string; limit?: string }
    if (!q.q) return reply.code(400).send({ error: 'q 必填' })
    if (!search.available) {
      return reply.code(503).send({ error: 'sqlite-vec 扩展不可用', results: [] })
    }
    try {
      const hits = await search.search(q.q, q.limit ? Number(q.limit) : 10)
      const results = hits.map((h) => ({
        ...h,
        breadcrumb: knowledge
          .pathToRoot(h.knowledge_id)
          .slice(0, -1) // 去掉末位（自身），只留祖先
          .map((a) => ({ knowledge_id: a.knowledge_id, title: a.title })),
      }))
      return { results }
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message, results: [] })
    }
  })

  /** 重建全部向量索引（缓存重建，需 API key）。 */
  app.post('/api/search/reindex', async (_req, reply) => {
    try {
      const n = await search.reindexAll()
      return { indexed: n }
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message })
    }
  })

  // ---- 题库向量检索（R6）：语义搜题 + 自动关联 ----
  /** 语义搜题：按自然语言查最相近的题目。 */
  app.get('/api/question-search', async (req, reply) => {
    const q = req.query as { q?: string; limit?: string }
    if (!q.q) return reply.code(400).send({ error: 'q 必填' })
    if (!qsearch.available) {
      return reply.code(503).send({ error: 'sqlite-vec 扩展不可用', results: [] })
    }
    try {
      const hits = await qsearch.search(q.q, q.limit ? Number(q.limit) : 10)
      return { results: hits }
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message, results: [] })
    }
  })

  /** 重建全部题目向量索引（缓存重建，需 API key）。 */
  app.post('/api/question-search/reindex', async (_req, reply) => {
    try {
      const n = await qsearch.reindexAll()
      return { indexed: n }
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message })
    }
  })

  /** 手动触发某知识点与语义相近题目的自动关联（返回新增关联数）。 */
  app.post('/api/knowledge/:id/auto-link', async (req, reply) => {
    const { id } = req.params as { id: string }
    const k = knowledge.detail(id)?.knowledge
    if (!k) return reply.code(404).send({ error: '知识点不存在' })
    try {
      const linked = await qsearch.autoLinkKnowledge(id, k.title, k.content)
      return { linked }
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message })
    }
  })

  // ---- 图谱数据（模块2）：节点(含固定坐标与掌握度) + 边 ----
  app.get('/api/graph', async (req) => {
    const q = req.query as { withTags?: string }
    const progress = review.aggregateProgress()
    const ks = knowledge.list()
    let data = buildGraphData(
      ks,
      relations.findAll(),
      (id) => progress.get(id) ?? 0,
    )
    // 标签虚拟节点（跨分支概念）：?withTags=1 时叠加
    if (q.withTags === '1') {
      data = buildGraphWithTags(data, ks, tags.findAll(), { includeTagHierarchy: true })
    }
    return { ...data, stats: graphStats(data) }
  })

  // ---- 学习路径（模块2）：主线 + 两点路径 ----
  /** 某父节点下子节点的主线（最长前置链，平局为平行主线）。 */
  app.get('/api/mainline/:id', async (req) => {
    const { id } = req.params as { id: string }
    const all = knowledge.list()
    const children = all.filter((k) => k.parent_id === id)
    const ids = new Set(children.map((c) => c.knowledge_id))
    const nodeIds = children.map((c) => c.knowledge_id)
    const edges = relations
      .findAll()
      .filter((r) => ids.has(r.source_id) && ids.has(r.target_id))
      .map((r) => ({
        sourceId: r.source_id,
        targetId: r.target_id,
        relationType: r.relation_type as 'prerequisite' | 'related' | 'confusable',
      }))
    const mainline = computeMainline(nodeIds, edges)
    return { parentId: id, ...mainline, chain: mainlineToChain(mainline) }
  })

  /** 两点间最短依赖路径（可穿反向边）。 */
  app.get('/api/path', async (req, reply) => {
    const q = req.query as { from?: string; to?: string }
    if (!q.from || !q.to) return reply.code(400).send({ error: 'from 与 to 必填' })
    const edges = relations.findAll().map((r) => ({
      sourceId: r.source_id,
      targetId: r.target_id,
      relationType: r.relation_type as 'prerequisite' | 'related' | 'confusable',
    }))
    const path = shortestPath(q.from, q.to, edges)
    const titles = new Map(knowledge.list().map((k) => [k.knowledge_id, k.title]))
    return {
      from: q.from,
      to: q.to,
      reachable: path.length > 0,
      path,
      titles: path.map((id) => titles.get(id) ?? id),
    }
  })

  // ---- 标签 ----
  app.post('/api/tags', async (req, reply) => {
    const body = req.body as { name?: string; parent_tag_id?: string | null; description?: string }
    if (!body?.name) return reply.code(400).send({ error: 'name 必填' })
    return tags.create({
      name: body.name,
      parent_tag_id: body.parent_tag_id ?? null,
      description: body.description,
    })
  })

  app.get('/api/tags', async () => tags.findAll())

  app.get('/api/tags/tree', async () => {
    const build = (parentId: string | null): unknown[] =>
      tags.findChildren(parentId).map((t) => ({ ...t, children: build(t.tag_id) }))
    return build(null)
  })

  app.get('/api/tags/:id/path', async (req) => {
    const { id } = req.params as { id: string }
    return tags.findAncestors(id)
  })

  // ---- 题目 ----

  /**
   * 题库查重（R12 精简版）：给定待录入题目，返回库里相似的已有题目。
   *
   * **只召回候选，不做判定**——判定交给调用方（AI 或人）。理由同 R7：
   * 没有单一信号能可靠区分「该判重」和「该新增」，硬编码阈值只会误判。
   *
   * 纯本地 bigram 打分，不依赖 embedding，未配 API key 也能用。
   * 注意必须注册在 `/api/questions/:id` 之前，否则会被 `:id` 吃掉。
   */
  app.post('/api/questions/similar', async (req, reply) => {
    const body = req.body as Record<string, unknown>
    if (!body || typeof body.content !== 'string' || body.content.trim().length === 0) {
      return reply.code(400).send({ error: 'content 必填（待查题干）' })
    }
    const candidates = questionSvc.findSimilar({
      content: body.content as string,
      options: body.options as string[] | undefined,
      answer: body.answer as string | undefined,
      excludeId: body.exclude_id as string | undefined,
      limit: body.limit as number | undefined,
      minScore: body.min_score as number | undefined,
    })
    return { candidates, total: candidates.length }
  })

  app.post('/api/questions', async (req, reply) => {
    const body = req.body as Record<string, unknown>
    if (!body || typeof body.content !== 'string') {
      return reply.code(400).send({ error: 'content 必填' })
    }
    const created = questions.create({
      content: body.content as string,
      type: body.type as never,
      options: body.options as string[] | undefined,
      answer: body.answer as string | undefined,
      analysis: body.analysis as string | undefined,
      summary: body.summary as string | undefined,
      analyses: body.analyses as never,
      // R29：一题多问的各小问。**必须在路由层显式转发**——R26 的 copy_from/sort_order
      // 就是在这里被静默丢掉的（service 支持 ≠ 路由转发）。
      sub_questions: body.sub_questions as never,
      // R41：母题满分（一题多问判分用）。同样**必须在路由层显式转发**。
      full_score: body.full_score as number | undefined,
      difficulty: body.difficulty as number | undefined,
      relate_knowledge_ids: body.relate_knowledge_ids as string[] | undefined,
      diagnosis_hint: body.diagnosis_hint as string | undefined,
      pitfall: body.pitfall as string | undefined,
      source: body.source as never,
      source_detail: body.source_detail as string | undefined,
    })
    qAutoIndex(created.question_id)
    return created
  })

  /**
   * 题目列表（R26 重写：带过滤）。
   *
   * 查询参数（全部可选，省略时行为与从前一致 = 全库 + 完整字段）：
   * - `knowledge_id`：只列关联该知识点的题（直接关联，不含子孙）
   * - `subtree=true`：配合 `knowledge_id`——把子孙节点的题**一并**列出。
   *   解决「按父节点查返回空、误以为题没录入」：题关联的是子节点。
   * - `source`：按来源类别过滤（`source_detail` 才是具体出处）。
   *   **不再白名单**（R61）：旧实现写成 `q.source === 'ai' || q.source === 'manual'`，
   *   于是 `?source=exam`（库里真有 24 道）的条件被静默丢弃 → 返回全库，
   *   用户以为筛了真题、看到的是所有题。现在未知取值**显式 400**。
   * - `since` / `until`：`create_time` 范围（ISO 时间串，闭区间）
   * - `mode=summary`：只回定位用的摘要（题干截断到 80 字、不含解析），
   *   避免全库列表一次刷屏几十道完整题干 + 全套解析
   * - `limit`：最多几条
   */
  app.get('/api/questions', async (req, reply) => {
    const q = (req.query ?? {}) as {
      knowledge_id?: string
      subtree?: string
      source?: string
      since?: string
      until?: string
      mode?: string
      limit?: string
      // ---- R61 题目视图参数 ----
      scope?: string
      tier?: string
      coverage_min?: string
      coverage_max?: string
      type?: string
      band?: string
      difficulty_min?: string
      difficulty_max?: string
      paper_id?: string
      paper_part_id?: string
      has_answer?: string
      needs_review?: string
      has_subs?: string
      has_summary?: string
      stale_only?: string
      single_domain?: string
      /** v25：手动掌握度标记筛选 */
      mastery_flag?: string
      q?: string
      sort?: string
      cursor?: string
      offset?: string
      with_facets?: string
      with_total?: string
    }
    // R61：来源过滤**不做白名单静默丢弃**。旧实现写成
    // `q.source === 'ai' || q.source === 'manual' ? q.source : undefined`，
    // 于是 `?source=exam`（库里真有 24 道）的条件被丢掉 → 返回全库。
    // 现在改成：按**库里实际存在的取值**校验，不在其中就 400 并列出可选值。
    // 这样既不限制新来源（新值一落库立刻可筛），又能让拼错的值立刻暴露。
    const sourceRaw = typeof q.source === 'string' && q.source.trim() ? q.source.trim() : undefined
    if (sourceRaw !== undefined) {
      const available = questions.distinctSources()
      if (!available.includes(sourceRaw)) {
        return reply.code(400).send({
          error: `unknown source: ${sourceRaw}`,
          code: 'UNKNOWN_SOURCE',
          available,
        })
      }
    }

    // ---- 是否走 R61 视图路径 ----
    // 判断依据：**只要用了任何一个视图专属参数**，就走新路径；否则保持旧行为。
    // 为什么不一律走新路径：`akg_list_questions` / CLI `akg questions` 依赖旧返回
    // 形状（裸数组）与旧默认顺序（create_time）。改形状会让 MCP/CLI 静默错位。
    //
    // ⚠️ `limit` / `mode` **不算视图信号**：两个路径都支持它们，MCP 经常只传 limit。
    // 想要视图形状的客户端自然会给 `sort` / `scope` / `with_facets` / `cursor` / `offset`
    // 中的一个——这既是「我要视图」的意图表达，也让旧调用方零改动。
    const viewOnlyKeys = [
      'scope',
      'tier',
      'coverage_min',
      'coverage_max',
      'type',
      'band',
      'difficulty_min',
      'difficulty_max',
      'paper_id',
      'paper_part_id',
      'has_answer',
      'needs_review',
      'has_subs',
      'has_summary',
      'stale_only',
      'single_domain',
      'mastery_flag',
      'q',
      'sort',
      'cursor',
      'offset',
      'with_facets',
      'with_total',
    ] as const
    const usesView = viewOnlyKeys.some((k) => q[k] !== undefined && q[k] !== '')
    if (!usesView) {
      // === 旧路径（向后兼容，MCP / CLI 依赖）===
      let knowledgeIds: string[] | undefined
      if (q.knowledge_id) {
        knowledgeIds =
          q.subtree === 'true' || q.subtree === '1'
            ? [q.knowledge_id, ...knowledge.descendantIds(q.knowledge_id)]
            : [q.knowledge_id]
      }
      const n = q.limit !== undefined ? Number(q.limit) : undefined
      return questions.list({
        knowledgeIds,
        ...(sourceRaw !== undefined ? { source: sourceRaw } : {}),
        since: q.since || undefined,
        until: q.until || undefined,
        mode: q.mode === 'summary' ? 'summary' : 'full',
        limit: n !== undefined && Number.isFinite(n) ? n : undefined,
      })
    }

    // === R61 视图路径 ===
    // `knowledge_id` 与 `scope=kn_xxx` 是同一件事的两种写法，都接受
    // （前端已有链接用前者，新视图用后者）。
    const scopeParam = q.scope ?? (q.knowledge_id ? 'knowledge' : undefined)
    let scope: QuestionScope | undefined
    if (scopeParam === 'unassigned') scope = { kind: 'unassigned' }
    else if (scopeParam === 'orphan') scope = { kind: 'orphan' }
    else if (scopeParam === 'all' || scopeParam === undefined) scope = { kind: 'all' }
    else if (scopeParam === 'knowledge' && q.knowledge_id) scope = { kind: 'knowledge', id: q.knowledge_id }
    else if (scopeParam.startsWith('kn_')) scope = { kind: 'knowledge', id: scopeParam }
    else {
      return reply.code(400).send({
        error: `无法识别的 scope：${scopeParam}（可写 all / unassigned / orphan / 知识点 id）`,
        code: 'BAD_SCOPE',
      })
    }

    // 排序模式：用 shared 的白名单校验，拼错的值**不静默回落默认**
    // （回落会让「按难度排」静默变成「按优先级排」，用户以为功能坏了）。
    if (q.sort !== undefined && q.sort !== '' && !isQuestionSort(q.sort)) {
      return reply.code(400).send({
        error: `无法识别的 sort：${q.sort}`,
        code: 'BAD_SORT',
        available: [...QUESTION_SORTS],
      })
    }
    const sort = isQuestionSort(q.sort) ? (q.sort as QuestionSort) : 'priority'

    // 游标：非法游标是**客户端错误**，不是「从头开始」——
    // 静默从头会让翻页在第 2 页突然跳回第 1 页，且无任何提示。
    let cursor = null
    if (q.cursor) {
      cursor = decodeCursor(q.cursor)
      if (cursor === null) {
        return reply.code(400).send({ error: 'cursor 无法解码（应为后端返回的原样字符串）', code: 'BAD_CURSOR' })
      }
    }

    const num = (v: string | undefined): number | undefined => {
      if (v === undefined || v === '') return undefined
      const n = Number(v)
      return Number.isFinite(n) ? n : undefined
    }
    const bool = (v: string | undefined): boolean | undefined => {
      if (v === undefined || v === '') return undefined
      return v === '1' || v === 'true'
    }
    const list = (v: string | undefined): string[] | undefined => {
      if (!v) return undefined
      const parts = v.split(',').map((s) => s.trim()).filter(Boolean)
      return parts.length ? parts : undefined
    }

    const tiers = list(q.tier) as QuestionTier[] | undefined
    if (tiers && tiers.some((t) => t !== 'basic' && t !== 'comprehensive' && t !== 'unlinked')) {
      return reply.code(400).send({ error: `tier 只能是 basic / comprehensive / unlinked`, code: 'BAD_TIER' })
    }
    const bands = list(q.band) as DifficultyBand[] | undefined
    if (bands && bands.some((b) => !['hard', 'tough', 'medium', 'easy'].includes(b))) {
      return reply.code(400).send({
        error: 'band 只能是 hard / tough / medium / easy',
        code: 'BAD_BAND',
      })
    }

    const withFacets = q.with_facets === '1' || q.with_facets === 'true'
    const queryInput = {
      scope,
      includeSubtree: q.subtree !== 'false' && q.subtree !== '0',
      singleDomain: bool(q.single_domain),
      tiers,
      coverageMin: num(q.coverage_min),
      coverageMax: num(q.coverage_max),
      types: list(q.type),
      bands,
      difficultyMin: num(q.difficulty_min),
      difficultyMax: num(q.difficulty_max),
      // `paper_id=''`（空串）是**有意义的**：只看散题池。
      // 所以判断用 `!== undefined`，不能用 truthy——空串会被误当成「没传」。
      ...(q.paper_id !== undefined
        ? { paperId: q.paper_id === 'none' ? '' : q.paper_id }
        : {}),
      ...(q.paper_part_id ? { paperPartId: q.paper_part_id } : {}),
      ...(sourceRaw !== undefined ? { source: sourceRaw } : {}),
      since: q.since || undefined,
      until: q.until || undefined,
      hasAnswer: bool(q.has_answer),
      needsReview: bool(q.needs_review),
      hasSubs: bool(q.has_subs),
      hasSummary: bool(q.has_summary),
      masteryFlag: (q.mastery_flag ?? undefined) as MasteryFlag | undefined,
      staleOnly: bool(q.stale_only),
      q: q.q || undefined,
      sort,
      limit: num(q.limit),
      offset: num(q.offset),
      cursor,
      mode: q.mode === 'summary' ? ('summary' as const) : ('full' as const),
    }
    const result = qview.query(queryInput)
    const facets = withFacets ? qview.facets(queryInput) : undefined
    return { ...result, ...(facets ? { facets } : {}) }
  })

  /**
   * R61：「题库 → 按知识点」Tab 的分组数据。
   *
   * 归属口径与答题记掌握度的落点**同源**（每道题取最深的活关联节点），
   * 否则会出现「视图说这题属于『数列极限』、答错却把掌握度记到『微积分』」。
   *
   * 只返回**有题的**分组——实测 994 个节点里只有 328 个有题。
   */
  app.get('/api/questions/groups/by-knowledge', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>
    const scopeParam = q.scope ?? (q.knowledge_id ? 'knowledge' : 'all')
    let scope: QuestionScope | undefined
    if (scopeParam === 'unassigned') scope = { kind: 'unassigned' }
    else if (scopeParam === 'orphan') scope = { kind: 'orphan' }
    else if (scopeParam === 'all' || scopeParam === undefined) scope = { kind: 'all' }
    else if (scopeParam === 'knowledge' && q.knowledge_id) scope = { kind: 'knowledge', id: q.knowledge_id }
    else if (scopeParam.startsWith('kn_')) scope = { kind: 'knowledge', id: scopeParam }
    else {
      return reply.code(400).send({ error: `无法识别的 scope：${scopeParam}`, code: 'BAD_SCOPE' })
    }
    return qview.groupsByKnowledge({
      scope,
      includeSubtree: q.subtree !== 'false' && q.subtree !== '0',
      ...(q.source ? { source: q.source } : {}),
      ...(q.type ? { types: q.type.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
    })
  })

  /**
   * R61：「题库 → 按卷」Tab 的分组数据。
   *
   * **不设题数门槛**（用户明确要求：1 题也是卷），所以不合并小卷——
   * 由 UI 决定怎么展示。散题池（`paper_id=''`）永远作为一个分组出现，
   * 因为实测 46% 的微积分题没有任何来源分组。
   */
  app.get('/api/questions/groups/by-paper', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>
    const scopeParam = q.scope ?? (q.knowledge_id ? 'knowledge' : 'all')
    let scope: QuestionScope | undefined
    if (scopeParam === 'unassigned') scope = { kind: 'unassigned' }
    else if (scopeParam === 'orphan') scope = { kind: 'orphan' }
    else if (scopeParam === 'all' || scopeParam === undefined) scope = { kind: 'all' }
    else if (scopeParam === 'knowledge' && q.knowledge_id) scope = { kind: 'knowledge', id: q.knowledge_id }
    else if (scopeParam.startsWith('kn_')) scope = { kind: 'knowledge', id: scopeParam }
    else {
      return reply.code(400).send({ error: `无法识别的 scope：${scopeParam}`, code: 'BAD_SCOPE' })
    }
    return qview.groupsByPaper({
      scope,
      includeSubtree: q.subtree !== 'false' && q.subtree !== '0',
      ...(q.source ? { source: q.source } : {}),
      ...(q.type ? { types: q.type.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
    })
  })

  // ================= R61 卷（整卷视角） =================

  /**
   * 卷列表。带统计（题数 / 基础 / 综合 / 未关联），按年份倒序。
   *
   * `include_loose=1` 时在开头插入一个虚拟的「散题池」条目——
   * 它不是数据库里的行（`paper_id=''`），但 UI 需要它和真实卷并列显示。
   */
  app.get('/api/papers', async (req) => {
    const q = (req.query ?? {}) as { kind?: string; include_loose?: string }
    const list = papers.findAll(q.kind ? { kind: q.kind as never } : {})
    const withLoose = q.include_loose === '1' || q.include_loose === 'true'
    if (!withLoose) return list
    const loose = qview.query({ paperId: '', limit: 1 })
    return [
      {
        paper_id: '',
        identity_key: '',
        title: '散题池（未归卷）',
        kind: 'manual',
        year: null,
        term: '',
        subject: '',
        org: '',
        total_score: 0,
        duration_min: 0,
        source_file: '',
        source_hash: '',
        note: '还没归入任何卷的题。可在题库视图里多选后归卷。',
        confirmed: true,
        create_time: '',
        update_time: '',
        parts: [],
        question_count: loose.total,
        basic_count: 0,
        comprehensive_count: 0,
        unlinked_count: 0,
        is_loose: true,
      },
      ...list,
    ]
  })

  /** 单卷详情：卷头 + 大题（含各题数）+ 统计。 */
  app.get('/api/papers/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const p = papers.detail(id)
    if (!p) return reply.code(404).send({ error: '卷不存在' })
    return p
  })

  /** 建卷（手工组卷 / 导入预检）。`confirmed` 省略 = false（预检产物）。 */
  app.post('/api/papers', async (req, reply) => {
    const body = (req.body ?? {}) as {
      title?: string
      kind?: string
      year?: number | null
      term?: string
      subject?: string
      org?: string
      total_score?: number
      duration_min?: number
      note?: string
      identity_key?: string
      source_file?: string
      source_hash?: string
      confirmed?: boolean
    }
    if (!body.title || !body.title.trim()) {
      return reply.code(400).send({ error: 'title 必填', code: 'NO_TITLE' })
    }
    // 显式传了 identity_key 且已存在已确认的卷 → 复用而不是新建副本。
    // 副本会立刻污染「2025 期末」的统计（同一年出现两张卷，题分散在两边）。
    if (body.identity_key) {
      const existing = papers.findByIdentityKey(body.identity_key)
      if (existing) return { ...existing, reused: true }
    }
    return papers.create({
      title: body.title.trim(),
      kind: body.kind as never,
      year: body.year ?? null,
      term: body.term,
      subject: body.subject,
      org: body.org,
      totalScore: body.total_score,
      durationMin: body.duration_min,
      note: body.note,
      identityKey: body.identity_key,
      sourceFile: body.source_file,
      sourceHash: body.source_hash,
      confirmed: body.confirmed === true,
    })
  })

  /**
   * 编辑卷。**只改卷头**（标题/年份/满分/确认等），不动卷内题。
   *
   * `confirmed: true` 把导入预检产物转成正式卷（此后才参与 identity_key 复用）。
   */
  app.patch('/api/papers/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as Record<string, unknown>
    const updated = papers.update(id, {
      ...(body.title !== undefined ? { title: String(body.title) } : {}),
      ...(body.kind !== undefined ? { kind: body.kind as never } : {}),
      ...(body.year !== undefined ? { year: body.year === null ? null : Number(body.year) } : {}),
      ...(body.term !== undefined ? { term: String(body.term) } : {}),
      ...(body.subject !== undefined ? { subject: String(body.subject) } : {}),
      ...(body.org !== undefined ? { org: String(body.org) } : {}),
      ...(body.total_score !== undefined ? { totalScore: Number(body.total_score) } : {}),
      ...(body.duration_min !== undefined ? { durationMin: Number(body.duration_min) } : {}),
      ...(body.note !== undefined ? { note: String(body.note) } : {}),
      ...(body.confirmed !== undefined ? { confirmed: body.confirmed === true } : {}),
    })
    if (!updated) return reply.code(404).send({ error: '卷不存在' })
    return updated
  })

  /**
   * 删卷。**不删题**——题退回散题池（`paper_id=''`），与知识点软删时
   * 「子节点上提」同一个思路：不留孤儿，也不误删内容。
   * 返回 `detached_questions` 让调用方看得见影响面。
   */
  app.delete('/api/papers/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const r = papers.remove(id)
    if (!r.removed) return reply.code(404).send({ error: '卷不存在' })
    return { ok: true, detached_questions: r.detached_questions }
  })

  /** 卷内大题列表（按 sort_order）。 */
  app.get('/api/papers/:id/parts', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!papers.findById(id)) return reply.code(404).send({ error: '卷不存在' })
    return papers.findParts(id)
  })

  /** 新增（或复用）卷内大题。同名幂等——不叠重复大题。 */
  app.post('/api/papers/:id/parts', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!papers.findById(id)) return reply.code(404).send({ error: '卷不存在' })
    const body = (req.body ?? {}) as {
      title?: string
      kind?: string
      sort_order?: number
      full_score?: number
      instruction?: string
    }
    if (!body.title || !body.title.trim()) {
      return reply.code(400).send({ error: 'title 必填', code: 'NO_TITLE' })
    }
    return papers.ensurePart({
      paperId: id,
      title: body.title.trim(),
      kind: body.kind,
      sortOrder: body.sort_order,
      fullScore: body.full_score,
      instruction: body.instruction,
    })
  })

  /**
   * 把题挂进卷 / 移出卷（人工归卷）。
   *
   * `paper_order` **由服务端顺序生成**，不由调用方给——调用方给顺序等于
   * 每次重挂都换一个卷面顺序。序号接在**全卷**现有最大值之后（不按大题分段）。
   *
   * 支持批量：`{ question_ids: [...], paper_id, paper_part_id }`。
   */
  app.post('/api/papers/:id/attach', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as {
      question_ids?: string[]
      paper_part_id?: string
      /** 传 `''` = 移出卷（退回散题池） */
      detach?: boolean
      paper_no_prefix?: string
    }
    if (!Array.isArray(body.question_ids) || body.question_ids.length === 0) {
      return reply.code(400).send({ error: 'question_ids 必填且非空', code: 'NO_QUESTIONS' })
    }
    // 空 paper_id 也是合法目标（退回散题池），所以不能只判 truthy
    const targetPaper = id
    const detach = body.detach === true
    if (!detach && !papers.findById(targetPaper)) {
      return reply.code(404).send({ error: '卷不存在' })
    }
    if (body.paper_part_id && !papers.findPart(body.paper_part_id)) {
      return reply.code(404).send({ error: `大题不存在：${body.paper_part_id}`, code: 'PART_NOT_FOUND' })
    }

    // 写库统一走 PaperRepository（内部经 QuestionRepository.update，留有 revision 快照），
    // routes 层不再直接写库。
    const { attached, missing } = papers.attachQuestions(
      targetPaper,
      body.paper_part_id ?? '',
      body.question_ids,
      { detach },
    )
    // 缺失的题要报出来，不能只回「成功 N 道」——否则调用方不知道有几道没挂上
    return {
      ok: missing.length === 0,
      attached,
      missing,
      paper_id: detach ? '' : targetPaper,
    }
  })

  /**
   * R61：把「没有活关联」的题重新挂到知识点上。
   *
   * **默认 dry_run**（`apply` 省略/false）：只算不写，返回每道题挂到哪、
   * 或为什么挂不上。挂载会污染按知识点分组的统计，值得先看一遍。
   *
   * 实测库里有 18 道这种题（12 道零关联 + 6 道只有失效关联）。
   *
   * `scope_id` 在知识树太大时必须给——`linkQuestions` 的 prompt 预算有上限
   * （约 2400 节点 / 60000 字符），超了会**报错**而不是只喂半棵树。
   */
  app.post('/api/questions/relink', async (req, reply) => {
    const body = (req.body ?? {}) as {
      question_ids?: string[]
      scope_id?: string
      min_confidence?: number
      max_picks?: number
      apply?: boolean
      limit?: number
    }
    const targets = findRelinkTargets(db, {
      ...(body.question_ids?.length ? { questionIds: body.question_ids } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    })
    if (targets.length === 0) {
      return {
        targets: 0,
        linked: 0,
        no_candidate: 0,
        failed: 0,
        links: 0,
        items: [],
        stats: { llm_calls: 0, nodes: 0, invalid: 0, low_confidence: 0 },
        dry_run: body.apply !== true,
      }
    }
    try {
      const r = await relinkQuestions({
        db,
        ...(body.scope_id ? { scopeId: body.scope_id } : {}),
        ...(typeof body.min_confidence === 'number' ? { minConfidence: body.min_confidence } : {}),
        ...(typeof body.max_picks === 'number' ? { maxPicks: body.max_picks } : {}),
        apply: body.apply === true,
        ...(body.question_ids?.length ? { questionIds: body.question_ids } : {}),
      })
      return { ...r, dry_run: body.apply !== true }
    } catch (e) {
      return llmErrorReply(reply, e, 'POST /api/questions/relink')
    }
  })

  /**
   * R61：清理失效关联（**不可逆**，默认干跑）。
   *
   * 删掉边之后，即使被软删的知识点恢复，那道题也不会再自动挂回去。
   * 建议顺序：先跑 `/api/questions/relink` 把能挂的挂上，再考虑清理剩下的死边。
   */
  app.post('/api/questions/prune-stale-links', async (req) => {
    const body = (req.body ?? {}) as { dry_run?: boolean; question_ids?: string[] }
    // 默认干跑：真删必须显式 `dry_run: false`
    const r = pruneStaleLinks(db, {
      dryRun: body.dry_run !== false,
      ...(body.question_ids?.length ? { questionIds: body.question_ids } : {}),
    })
    return r
  })

  /**
   * R61-P5：变式反填 —— 把 `source_detail` 里写着「变式」的题关联到原题。
   *
   * **默认干跑**（`apply` 省略/false）：`variant_of` 是人也能编辑的字段，
   * 先看一遍「会关联谁到谁」再决定。
   *
   * 实测背景：`variant_of` 字段 v19 就建好了，但全库 **0 条**——它只在导入时
   * 由 `dedupe` 判定写入，而历史数据都是手工/脚本录入的，从没走过那条路。
   * 同时有 **5 道**题的 `source_detail` 明确写着「自编变式·…」——
   * 人脑里早有变式概念，只是数据库不知道。
   */
  app.post('/api/questions/variants/backfill', async (req) => {
    const body = (req.body ?? {}) as { apply?: boolean; question_ids?: string[] }
    return backfillVariants(db, {
      apply: body.apply === true,
      ...(body.question_ids?.length ? { questionIds: body.question_ids } : {}),
    })
  })

  /** R61-P5：题族列表（根 + 变式）。默认只列 ≥2 道题的族。 */
  app.get('/api/questions/variants', async (req) => {
    const q = (req.query ?? {}) as { root_id?: string }
    return listVariantFamilies(db, q.root_id ? { rootIds: [q.root_id] } : {})
  })

  /** R61-P5：某道题所属的族（含它是根还是变式）。 */
  app.get('/api/questions/:id/variants', async (req, reply) => {
    const { id } = req.params as { id: string }
    const q0 = questions.findById(id)
    if (!q0) return reply.code(404).send({ error: '题目不存在' })
    // 自己是变式 → 族根是 variant_of；自己是根 → 族根是自己
    const rootId = q0.variant_of || id
    const families = listVariantFamilies(db, { rootIds: [rootId] })
    return {
      question_id: id,
      role: q0.variant_of ? ('variant' as const) : ('root' as const),
      root_id: rootId,
      family: families[0] ?? null,
    }
  })

  /**
   * 单题详情（R22）：读全字段（题干 / 选项 / 答案 / 单解析 / 多解析 / 难度 /
   * 来源说明 / 关联知识点 / 作答统计）。
   *
   * 与 `akg_knowledge_detail` 对齐——此前题目侧只有「按知识点列题」这一条读路径，
   * 想读某道题的完整字段只能从列表里捞，而列表为了省流量会截断长题干，
   * 于是「读全字段再改」这个最基本的操作反而做不到。
   */
  app.get('/api/questions/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const q = questions.findById(id)
    if (!q) return reply.code(404).send({ error: '题目不存在' })
    const attempts = quiz.attemptsFor(id, 1000)
    return {
      ...q,
      attempt_count: attempts.length,
      last_attempt_at: attempts[0]?.create_time ?? null,
    }
  })

  /**
   * R20：某题的**作答历史**（时间倒序）。
   * 「允许多次做同一道题」的另一半 —— 只有留痕才看得出进步。
   */
  app.get('/api/questions/:id/attempts', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!questions.findById(id)) return reply.code(404).send({ error: '题目不存在' })
    const limit = Number((req.query as { limit?: string }).limit ?? 20)
    return {
      question_id: id,
      total: quiz.attemptsFor(id, 1000).length,
      attempts: quiz.attemptsFor(id, Number.isFinite(limit) && limit > 0 ? limit : 20),
    }
  })

  /**
   * R19：为单道题生成 **AI 概述**（一句话考点，替代折叠行的字符截断）。
   * 上游 LLM 不可用时回 502 并带原因（而不是静默写空串）。
   */
  app.post('/api/questions/:id/summary', async (req, reply) => {
    const { id } = req.params as { id: string }
    const r = await questionSvc.generateSummary(id)
    if (!r) return reply.code(404).send({ error: '题目不存在' })
    if (!r.ok) return reply.code(502).send({ error: r.error ?? '概述生成失败' })
    return r
  })

  /**
   * R19：批量补齐概述。缺省**只处理还没有概述的题**（幂等，可反复调用补齐），
   * `force: true` 才覆盖已有的。可传 `knowledge_id` 只处理某知识点的配套题目。
   */
  app.post('/api/questions/summaries', async (req) => {
    const body = (req.body ?? {}) as {
      question_ids?: string[]
      knowledge_id?: string
      force?: boolean
      limit?: number
    }
    let ids = body.question_ids
    if (!ids && body.knowledge_id) {
      ids = questions.findByKnowledge(body.knowledge_id).map((q) => q.question_id)
    }
    return questionSvc.generateSummaries(ids, { force: body.force === true, limit: body.limit })
  })

  /** 编辑题目（题目内容/答案/解析/难度等）。 */
  app.patch('/api/questions/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    let updated
    try {
      updated = questions.update(id, req.body as never)
    } catch (e) {
      // 字段级操作（option_* / analysis_* / sub_question_* / content_search_replace…）
      // 传错键或片段找不到 → 400 带 code，而不是 500。逻辑在 core，这里只翻状态码。
      if (e instanceof FieldOpError) {
        return reply.code(400).send({ error: e.message, code: e.code })
      }
      throw e
    }
    if (!updated) return reply.code(404).send({ error: '题目不存在' })
    qAutoIndex(id)
    return updated
  })

  /** 软删除题目。 */
  app.delete('/api/questions/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const ok = questions.softDelete(id)
    if (!ok) return reply.code(404).send({ error: '题目不存在或已删除' })
    qsearch.removeQuestion(id)
    comments.removeByTarget('question', id)
    // R20：作答历史是题目的从属数据，题目删了就一并清掉（软删的题目也无处可查）
    new QuestionAttemptRepository(db).removeByQuestion(id)
    // R22：版本历史同理——留着只会指向一个查不到的题，还白占空间
    new QuestionRevisionRepository(db).removeByQuestion(id)
    return { ok: true }
  })

  /**
   * R22：某题的历史版本列表（最近优先，含每版快照）。
   *
   * 与 `/api/knowledge/:id/revisions` 对齐——题库侧的「改错了想退回去」此前完全缺失，
   * 只能靠记忆把题干/答案/解析重敲一遍。
   */
  app.get('/api/questions/:id/revisions', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!questions.findById(id)) return reply.code(404).send({ error: '题目不存在' })
    return questions.listRevisions(id)
  })

  /** R22：回滚题目到指定历史版本（回滚前会先存当前状态为新版本）。 */
  app.post('/api/questions/:id/rollback/:revisionId', async (req, reply) => {
    const { id, revisionId } = req.params as { id: string; revisionId: string }
    const restored = questions.rollback(id, revisionId)
    if (!restored) return reply.code(404).send({ error: '题目或版本不存在（版本必须属于该题）' })
    qAutoIndex(id)
    return restored
  })

  /**
   * 某知识点的配套题目（R26：同样支持 subtree / source / since / until / mode / limit，
   * 语义与 `GET /api/questions` 一致；默认仍是「直接关联 + 完整字段」）。
   */
  app.get('/api/knowledge/:id/questions', async (req, reply) => {
    const { id } = req.params as { id: string }
    const q = (req.query ?? {}) as {
      subtree?: string
      source?: string
      since?: string
      until?: string
      mode?: string
      limit?: string
      /** R61：`with_total=1` 时回 `{items,total,has_more}`（默认裸数组，兼容 MCP/CLI） */
      with_total?: string
    }
    // R61：与 `GET /api/questions` 同一口径——来源值按库里实际值校验，
    // 未知值 400，绝不静默丢弃筛选条件。
    const sourceRaw = typeof q.source === 'string' && q.source.trim() ? q.source.trim() : undefined
    if (sourceRaw !== undefined) {
      const available = questions.distinctSources()
      if (!available.includes(sourceRaw)) {
        return reply.code(400).send({
          error: `unknown source: ${sourceRaw}`,
          code: 'UNKNOWN_SOURCE',
          available,
        })
      }
    }
    const n = q.limit !== undefined ? Number(q.limit) : undefined
    const limit = n !== undefined && Number.isFinite(n) ? n : undefined
    const knowledgeIds =
      q.subtree === 'true' || q.subtree === '1'
        ? [id, ...knowledge.descendantIds(id)]
        : [id]

    // R61：详情页只要前 N 条 + **总数**（用于「显示前 3 / 共 8」与「查看全部」出口）。
    //
    // 为什么必须单独查一次总数：`questions.list({limit})` 只回一个有上限的数组，
    // 调用方拿 `array.length` 当总数会得到 `min(N, 真实数)`——实测症状是
    // 详情页显示「配套题目（3）」而实际有 8 条，且「查看全部」按钮因为
    // `total > items.length` 恒假而**永远不出现**（用户根本没有入口看到剩下的 5 条）。
    //
    // 默认**仍返回裸数组**（MCP `akg_list_questions` / CLI 依赖此形状），
    // 只有显式 `with_total=1` 才回 `{ items, total, has_more }`。
    const wantsTotal = q.with_total === '1' || q.with_total === 'true'
    if (!wantsTotal) {
      return questions.list({
        knowledgeIds,
        ...(sourceRaw !== undefined ? { source: sourceRaw } : {}),
        since: q.since || undefined,
        until: q.until || undefined,
        mode: q.mode === 'summary' ? 'summary' : 'full',
        ...(limit !== undefined ? { limit } : {}),
      })
    }

    // 总数：同一套过滤条件、**不带 limit**
    const total = questions.list({
      knowledgeIds,
      ...(sourceRaw !== undefined ? { source: sourceRaw } : {}),
      since: q.since || undefined,
      until: q.until || undefined,
      mode: 'summary',
    }).length
    const items = questions.list({
      knowledgeIds,
      ...(sourceRaw !== undefined ? { source: sourceRaw } : {}),
      since: q.since || undefined,
      until: q.until || undefined,
      mode: q.mode === 'summary' ? 'summary' : 'full',
      ...(limit !== undefined ? { limit } : {}),
    })
    return { items, total, has_more: total > items.length }
  })

  // ---- 题库练习（模块4）：作答批改 + 错题集 + 抽题 ----
  /** 作答并批改：可判分时自动更新掌握度。 */
  app.post('/api/quiz/answer', async (req, reply) => {
    const body = req.body as { question_id?: string; answer?: string; duration?: number }
    if (!body?.question_id || typeof body.answer !== 'string') {
      return reply.code(400).send({ error: 'question_id 与 answer 必填' })
    }
    const r = quiz.submitAnswer(body.question_id, body.answer, { duration: body.duration })
    if (!r) return reply.code(404).send({ error: '题目不存在' })
    return r
  })

  /**
   * 全部**已作答**题目 id（题库列表一次标记用，避免逐题查 attempts）。
   * 返回裸数组，前端 `new Set()` 直接建索引。
   */
  app.get('/api/quiz/attempted-questions', async () => quiz.attemptedQuestionIds())

  /** 全部已手动标记掌握度的题目（方便后续定位复习）。 */
  app.get('/api/quiz/mastery-flags', async () => quiz.masteryFlags())

  /** 错题集（按最近错误时间倒序）。 */
  app.get('/api/quiz/wrong-set', async () => quiz.wrongSet())

  /** 按知识点集合随机抽题。 */
  app.get('/api/quiz/draw', async (req) => {
    const q = req.query as { knowledgeIds?: string; count?: string; minScoreRate?: string }
    const ids = (q.knowledgeIds ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    return quiz.drawQuestions(ids, q.count ? Number(q.count) : 10, {
      // R22：难度系数 = 得分期望比例（0-1，越大越简单）
      minScoreRate: q.minScoreRate ? Number(q.minScoreRate) : undefined,
    })
  })

  // ---- 导入导出（Phase 4） ----
  /** 导出全库为 JSON bundle。 */
  app.get('/api/export/json', async () => exporter.exportJson())

  /** 导出知识点树为 Markdown（支持版式矩阵：题目/答案位置）。 */
  app.get('/api/export/markdown', async (req, reply) => {
    const q = req.query as {
      rootId?: string
      questions?: string
      answers?: string
      refs?: string
      frontmatter?: string
      anchors?: string
      maxDepth?: string
    }
    const options: ExportOptions = {}
    if (q.questions === 'inline' || q.questions === 'appendix') options.questions = q.questions
    if (q.answers === 'inline' || q.answers === 'appendix' || q.answers === 'exclude') {
      options.answers = q.answers as 'inline' | 'appendix' | 'exclude'
    }
    if (q.refs != null) options.refs = q.refs !== 'false'
    if (q.frontmatter != null) options.frontmatter = q.frontmatter !== 'false'
    if (q.anchors != null) options.anchors = q.anchors !== 'false'
    if (q.maxDepth != null) options.maxDepth = Number(q.maxDepth)
    const md = exporter.exportTreeMarkdown(q.rootId, options)
    return reply.type('text/markdown').send(md)
  })

  /**
   * 导出知识点子树为 PDF（可打印讲义：封面 + 目录 + 正文 + 题目/答案）。
   *
   * 与 Markdown 版共用 `ExportOptions`（questions/answers/refs/maxDepth），
   * 额外支持 pdf 版式参数：`pageBreakDepth`（第几层另起一页）、`tocDepth`（目录深度）、
   * `landscape`（横向）、`dedupe`（一题多挂是否只出一次，默认 true）。
   */
  app.get('/api/export/pdf', async (req, reply) => {
    const q = req.query as {
      rootId?: string
      questions?: string
      answers?: string
      refs?: string
      maxDepth?: string
      pageBreakDepth?: string
      tocDepth?: string
      landscape?: string
      dedupe?: string
      title?: string
    }
    const options: ExportOptions & {
      pageBreakDepth?: number | null
      tocDepth?: number | null
      landscape?: boolean
      dedupeQuestions?: boolean
      title?: string
    } = {}
    if (q.questions === 'inline' || q.questions === 'appendix') options.questions = q.questions
    if (q.answers === 'inline' || q.answers === 'appendix' || q.answers === 'exclude') {
      options.answers = q.answers
    }
    if (q.refs != null) options.refs = q.refs !== 'false'
    if (q.maxDepth != null) options.maxDepth = Number(q.maxDepth)
    const numOrNull = (v?: string): number | null | undefined =>
      v == null ? undefined : v === 'none' || v === 'all' ? null : Number(v)
    const pbd = numOrNull(q.pageBreakDepth)
    if (pbd !== undefined) options.pageBreakDepth = pbd
    const tcd = numOrNull(q.tocDepth)
    if (tcd !== undefined) options.tocDepth = tcd
    if (q.landscape === 'true' || q.landscape === '1') options.landscape = true
    if (q.dedupe === 'false' || q.dedupe === '0') options.dedupeQuestions = false
    if (q.title) options.title = q.title

    try {
      const svc = new PdfExportService(db)
      const res = await svc.exportPdf(q.rootId, options)
      if (!res) return reply.code(404).send({ error: `节点不存在或已删除：${q.rootId ?? '(全库)'}` })
      const name = `${res.title.replace(/[\\/:*?"<>|]/g, '_')}.pdf`
      // 中文文件名必须走 RFC 5987，否则浏览器拿到的是乱码或直接丢扩展名
      return reply
        .type('application/pdf')
        .header(
          'Content-Disposition',
          `attachment; filename="knowledge.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`,
        )
        .send(res.pdf)
    } catch (e) {
      // 最常见的是「没装 Chrome」——把原始信息带回去，别让前端只看到 500
      return reply.code(500).send({ error: (e as Error).message })
    }
  })

  // ---- 图表渲染（R57）：mermaid / d2 / tikz 服务端渲染为 SVG ----
  // 网页与 PDF 共用同一份渲染（按内容 hash 落盘缓存），保证两边看到的是同一张图。
  let diagramSvc: DiagramService | null = null
  const getDiagramSvc = (): DiagramService => {
    if (!diagramSvc) diagramSvc = new DiagramService()
    return diagramSvc
  }
  /** 渲染一张图，返回 `{ hash, svg }`（命中缓存则 svg 仍是完整的自包含 SVG）。 */
  app.post('/api/diagram', async (req, reply) => {
    const body = req.body as { lang?: string; code?: string } | undefined
    if (!body || typeof body.lang !== 'string' || typeof body.code !== 'string') {
      return reply.code(400).send({ error: '需要 { lang, code }' })
    }
    if (!DIAGRAM_LANGS.includes(body.lang as (typeof DIAGRAM_LANGS)[number])) {
      return reply.code(400).send({ error: `不支持的图表类型：${body.lang}` })
    }
    try {
      const r = await getDiagramSvc().render(body.lang as DiagramLang, body.code)
      return reply.send({ hash: r.hash, svg: r.svg, cached: r.cached, ms: r.ms })
    } catch (e) {
      return reply.code(500).send({ error: (e as Error).message })
    }
  })
  /** 按 hash 取缓存的 SVG（用于调试 / 直接引用）。 */
  app.get('/api/diagram/:hash', async (req, reply) => {
    const { hash } = req.params as { hash: string }
    const svg = getDiagramSvc().readCache(hash)
    if (!svg) return reply.code(404).send({ error: '缓存未命中' })
    return reply.type('image/svg+xml; charset=utf-8').send(svg)
  })

  /** 从 JSON bundle 导入（幂等，已存在跳过）。 */
  app.post('/api/import/json', async (req, reply) => {
    const body = req.body as { knowledge?: unknown[] }
    if (!body || !Array.isArray(body.knowledge)) {
      return reply.code(400).send({ error: '无效的 bundle（缺 knowledge 数组）' })
    }
    return exporter.importJson(body as never)
  })

  // ---- 缓存区 / 草稿区（R1）----
  /** 新建草稿（暂存原始材料，不触发拆解）。 */
  app.post('/api/drafts', async (req, reply) => {
    const body = req.body as { content?: string; title?: string; note?: string }
    if (!body || typeof body.content !== 'string' || body.content.trim().length === 0) {
      return reply.code(400).send({ error: 'content 必填' })
    }
    try {
      return drafts.create({ content: body.content, title: body.title, note: body.note })
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message })
    }
  })

  /** 列出草稿；?status=active|archived 过滤（省略返回全部）。 */
  app.get('/api/drafts', async (req, reply) => {
    const q = req.query as { status?: string }
    if (q.status && q.status !== 'active' && q.status !== 'archived') {
      return reply.code(400).send({ error: 'status 仅支持 active/archived' })
    }
    return drafts.list(q.status as never)
  })

  /** 活动草稿数量（侧栏角标）。 */
  app.get('/api/drafts/count', async () => ({ active: drafts.countActive() }))

  app.get('/api/drafts/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const d = drafts.get(id)
    if (!d) return reply.code(404).send({ error: '草稿不存在' })
    return d
  })

  /** 编辑草稿（内容/标题/备注；可改 status 实现归档/转回）。 */
  app.patch('/api/drafts/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      const updated = drafts.update(id, req.body as never)
      if (!updated) return reply.code(404).send({ error: '草稿不存在' })
      return updated
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message })
    }
  })

  app.delete('/api/drafts/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const ok = drafts.remove(id)
    if (!ok) return reply.code(404).send({ error: '草稿不存在' })
    return { ok: true }
  })

  /** 归档（处理完的材料移出活动区）。 */
  app.post('/api/drafts/:id/archive', async (req, reply) => {
    const { id } = req.params as { id: string }
    const d = drafts.archive(id)
    if (!d) return reply.code(404).send({ error: '草稿不存在' })
    return d
  })

  /** 归档区转回活动区。 */
  app.post('/api/drafts/:id/unarchive', async (req, reply) => {
    const { id } = req.params as { id: string }
    const d = drafts.unarchive(id)
    if (!d) return reply.code(404).send({ error: '草稿不存在' })
    return d
  })

  /**
   * 处理草稿：固定 AI 拆解 → 原子知识点树入库（无审核环节）。
   * 可传 parent_id 指定挂载点；省略则由 AI 自行判断（顶级）。
   * R13：可传 is_orphan=true 让顶级拆解结果落入暂存区（未归档岛）；处理成功后草稿自动归档。
   */
  app.post('/api/drafts/:id/process', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { parent_id?: string | null; tag_ids?: string[]; is_orphan?: boolean }
    try {
      const r = await drafts.process(id, {
        parentId: body.parent_id ?? null,
        tagIds: body.tag_ids,
        isOrphan: body.is_orphan === true,
      })
      if (r.import.created > 200) {
        return reply.code(413).send({
          error: `单次处理超过 200 个原子点（实际 ${r.import.created}），请拆分草稿后再处理`,
          created: r.import.created,
        })
      }
      autoIndex(r.import.ids)
      for (const root of r.import.roots) autoLink(root.knowledge_id, root.title, root.content)
      return { draft: r.draft, result: r.result }
    } catch (e) {
      const msg = (e as Error).message
      if (msg === '草稿不存在') return reply.code(404).send({ error: msg })
      return reply.code(503).send({ error: msg })
    }
  })

  /**
   * 发布草稿（R13）：把整篇草稿作为单个知识点入库，发布成功后草稿自动归档。
   * 可传 parent_id 指定挂载点；省略/null → is_orphan=true 落入暂存区（未归档岛）。
   * 可传 title / knowledge_type 覆盖默认值。
   */
  app.post('/api/drafts/:id/publish', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as {
      parent_id?: string | null
      tag_ids?: string[]
      title?: string
      knowledge_type?: KnowledgeType
    }
    try {
      const r = drafts.publish(id, {
        parentId: body.parent_id ?? null,
        tagIds: body.tag_ids,
        title: body.title,
        knowledgeType: body.knowledge_type,
      })
      autoIndex(r.knowledge.knowledge_id)
      autoLink(r.knowledge.knowledge_id, r.knowledge.title, r.knowledge.content)
      return { knowledge: r.knowledge, draft: r.draft }
    } catch (e) {
      const msg = (e as Error).message
      if (msg === '草稿不存在') return reply.code(404).send({ error: msg })
      return reply.code(400).send({ error: msg })
    }
  })

  // ---- 评论区（R4）：AI 模拟学生挑刺 ----
  const parseTarget = (q: Record<string, unknown>): { targetType: 'knowledge' | 'question'; targetId: string } | null => {
    const tt = q.target_type
    const ti = q.target_id
    if ((tt !== 'knowledge' && tt !== 'question') || typeof ti !== 'string' || ti.length === 0) return null
    return { targetType: tt, targetId: ti }
  }

  /** 列出某目标（知识点/题目）的评论；?status=open|adopted|dismissed 可选过滤。 */
  app.get('/api/comments', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const t = parseTarget(q)
    if (!t) return reply.code(400).send({ error: 'target_type(knowledge|question) 与 target_id 必填' })
    const status = q.status as string | undefined
    if (status && !['open', 'adopted', 'dismissed'].includes(status)) {
      return reply.code(400).send({ error: 'status 仅支持 open/adopted/dismissed' })
    }
    return comments.list(t.targetType, t.targetId, status as never)
  })

  /** 目标评论计数（前端角标）。 */
  app.get('/api/comments/count', async (req, reply) => {
    const t = parseTarget(req.query as Record<string, unknown>)
    if (!t) return reply.code(400).send({ error: 'target_type 与 target_id 必填' })
    return comments.count(t.targetType, t.targetId)
  })

  /** 手动新增一条评论（人工补充）。 */
  app.post('/api/comments', async (req, reply) => {
    const body = req.body as {
      target_type?: string
      target_id?: string
      content?: string
      role?: string
      persona?: string
      suggestion?: string
    }
    if (
      (body?.target_type !== 'knowledge' && body?.target_type !== 'question') ||
      typeof body?.target_id !== 'string' ||
      typeof body?.content !== 'string' ||
      body.content.trim().length === 0
    ) {
      return reply.code(400).send({ error: 'target_type/target_id/content 必填' })
    }
    const c = comments.add({
      targetType: body.target_type,
      targetId: body.target_id,
      content: body.content,
      role: body.role,
      persona: body.persona,
      suggestion: body.suggestion,
    })
    if (!c) return reply.code(404).send({ error: '目标不存在' })
    return c
  })

  /**
   * 「让 AI 挑刺」：为某目标生成若干条模拟学生评论（手动触发）。
   * 建议只入库不自动修改 content；采纳由用户决定。
   */
  app.post('/api/comments/generate', async (req, reply) => {
    const body = req.body as { target_type?: string; target_id?: string; count?: number }
    if (
      (body?.target_type !== 'knowledge' && body?.target_type !== 'question') ||
      typeof body?.target_id !== 'string'
    ) {
      return reply.code(400).send({ error: 'target_type 与 target_id 必填' })
    }
    try {
      const r = await comments.generate(body.target_type, body.target_id, { count: body.count })
      if (!r) return reply.code(404).send({ error: '目标不存在' })
      return r
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message })
    }
  })

  /** 更新评论（改状态实现「采纳/忽略」，或修正正文/建议）。 */
  app.patch('/api/comments/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const updated = comments.update(id, req.body as never)
    if (!updated) return reply.code(404).send({ error: '评论不存在' })
    return updated
  })

  app.delete('/api/comments/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const ok = comments.remove(id)
    if (!ok) return reply.code(404).send({ error: '评论不存在' })
    return { ok: true }
  })

  /**
   * AI 以**老师身份**回复某条用户提问（手动触发，不自动）。
   *
   * 只支持题目目标：知识点评论返回 404，因为本功能的定位是
   * 「针对题目上下文在评论区给出解释」，硬套会答得文不对题。
   * 同一父帖已有 AI 回复时不重复生成（防连点烧 token），直接返回已有那条。
   */
  app.post('/api/comments/:id/reply', async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      const created = await comments.generateReply(id)
      if (!created) {
        return reply.code(404).send({
          error: '无法回复：评论不存在、目标（题目或知识点）已被删除，或目标类型不支持',
        })
      }
      return created
    } catch (e) {
      return llmErrorReply(reply, e, 'POST /api/comments/:id/reply')
    }
  })

  /** 取某条帖子下的回复（按时间正序）。 */
  app.get('/api/comments/:id/replies', async (req, reply) => {
    const { id } = req.params as { id: string }
    return comments.listReplies(id)
  })

  // ---- 关联关系 ----
  /**
   * 建一条关系。
   *
   * R26：错误信息**带字段名与出错的 ID 值**（`source_id "kn_x" 不存在`）——
   * 「知识点不存在」在批量错 1 条时等于没说。幂等命中时回 `duplicated: true`，
   * 让「修正笔误后重发」的调用方能确认自己这条到底建了没有。
   */
  app.post('/api/relations', async (req, reply) => {
    const body = req.body as { source_id?: string; target_id?: string; relation_type?: string }
    if (!body?.source_id || !body?.target_id) {
      return reply.code(400).send({ error: 'source_id 与 target_id 必填' })
    }
    const r = knowledge.createRelations([
      {
        source_id: body.source_id,
        target_id: body.target_id,
        relation_type: body.relation_type as never,
        source: 'manual',
      },
    ])
    const first = r.results[0]
    if (!first) return reply.code(400).send({ error: 'relations 必须是非空数组' })
    if (!first.ok) return reply.code(400).send({ error: first.error })
    // 展开 relation 字段（保持既有响应形状），额外带 duplicated
    return { ...first.relation, duplicated: first.duplicated }
  })

  /**
   * 某知识点上的全部关系（出边 + 入边），**每条带两端标题**。
   *
   * 带标题是为了让「关联关系」面板能直接渲染「换元积分法 → 双元法」这种人话，
   * 不必为每个对端 ID 再发一次请求。对端已被软删时标题回落为 `(已删除)`，
   * 于是「这条边指向了一个不存在的节点」在界面上也是可见的。
   */
  app.get('/api/knowledge/:id/relations', async (req) => {
    const { id } = req.params as { id: string }
    return relations.findByKnowledgeWithTitles(id)
  })

  /**
   * 编辑一条已存在的关联关系（**PATCH**：只改传进来的字段）。
   *
   * 为什么要补这个端点：此前关系**只能建、不能改也不能删**，改一条边理论上的
   * 办法是「删掉重建」，而删除接口本身也不存在——于是 AI 录错的那条边会
   * 永远留在图上，越积越多（R27：优化待做「关系无法直接编辑删除」）。
   *
   * 三类拒绝**全部发生在写库之前**，且都把冲突对象指出来：
   *   · 关系不存在 → 404（多半是 relation_id 打错）；
   *   · 新端点不存在 / 改完变成自环 → 400，带字段名与值；
   *   · 改完与**另一条**关系等价 → 409，带冲突的 `relation_id`，
   *     让调用方知道要先删掉哪一条，而不是收到一句 `UNIQUE constraint failed`。
   */
  app.patch('/api/relations/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as {
      source_id?: string
      target_id?: string
      relation_type?: string
      weight?: number
      review_status?: string
    }
    const r = knowledge.updateRelation(id, {
      source_id: body.source_id,
      target_id: body.target_id,
      relation_type: body.relation_type as never,
      weight: body.weight,
      review_status: body.review_status as never,
    })
    if (!r.ok) {
      const err = r.error ?? '更新失败'
      const conflict = err.startsWith('已存在等价关系')
      // 404 = ID 打错（关系本身不存在）；409 = 存在冲突，需先删另一条；其余 400
      return reply.code(conflict ? 409 : err.startsWith('关系不存在') ? 404 : 400).send({
        error: err,
      })
    }
    return { ok: true, relation: r.relation, changed: r.changed }
  })

  /**
   * 删除一条关联关系。
   *
   * 为什么是硬删除而不是软删：一条边只存四五个字段，删了随时能重建，
   * 且建关系是**幂等**的（同向同类型重发不会产生第二条），撤消成本约等于零。
   * 反过来，给边加 `deleted_at` 会让**每一次图谱查询**都多一个过滤条件，
   * 是为极低频的「反悔」付长期的查询税。
   *
   * 仍把被删关系的**快照**带回来：一是确认删掉的确实是这一条，
   * 二是快照里含重建它所需的全部参数。
   */
  app.delete('/api/relations/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const r = knowledge.deleteRelation(id)
    if (!r.ok) return reply.code(404).send({ error: r.error })
    return { ok: true, deleted: r.relation }
  })

  /**
   * 批量建关系（**单事务**）。
   *
   * 逐条 `POST /api/relations` 要 N 次往返；并发发 N 个又会撞 SQLite 写锁
   * 随机失败几条。这里一次写完，且**逐项返回结果**——哪条成了、哪条因为
   * 知识点不存在而失败，一目了然（R26：失败项带出错的字段名与 ID 值）。
   * 成功项带 `duplicated: true` 表示同向同类型早已存在、本次是幂等命中。
   */
  app.post('/api/relations/batch', async (req, reply) => {
    const body = (req.body ?? {}) as { relations?: Array<Record<string, unknown>> }
    const list = body.relations
    if (!Array.isArray(list) || list.length === 0) {
      return reply.code(400).send({ error: 'relations 必须是非空数组' })
    }
    if (list.length > 500) {
      return reply.code(400).send({ error: '单次批量上限 500 条' })
    }
    const r = knowledge.createRelations(
      list.map((x) => ({
        source_id: String(x.source_id ?? ''),
        target_id: String(x.target_id ?? ''),
        relation_type: x.relation_type as never,
        weight: typeof x.weight === 'number' ? x.weight : undefined,
        source: (x.source as 'ai' | 'manual' | undefined) ?? 'manual',
      })),
    )
    return reply.code(r.ok ? 200 : 207).send({
      ok: r.ok,
      total: r.results.length,
      succeeded: r.results.filter((x) => x.ok).length,
      failed: r.results.filter((x) => !x.ok).length,
      results: r.results,
    })
  })

  /**
   * 关系迁移：把某节点上的全部出边/入边改指向另一个节点。
   *
   * 用途：重建节点后旧 ID 的关系会**静默失效**——外键还指着旧 ID，图谱上
   * 那些边看似还在，实际指向已删节点。用它一键接管，不必手工重连 N 条。
   */
  app.post('/api/relations/migrate', async (req, reply) => {
    const body = (req.body ?? {}) as { from_id?: string; to_id?: string }
    if (!body.from_id || !body.to_id) {
      return reply.code(400).send({ error: 'from_id 与 to_id 必填' })
    }
    const r = knowledge.migrateRelations(body.from_id, body.to_id)
    if (!r.ok) return reply.code(404).send({ error: r.error })
    return r
  })

  // ---- 参考文献检索（R27）：「这篇文献录进来了吗？」----
  /**
   * 按参考文献内容检索知识点。
   *
   * 与 `/api/search`（向量语义搜索）**刻意分开**，因为两者回答的是不同的问题：
   *   · `/api/search` → 「哪些知识点**内容相关**」；
   *   · 这里 → 「这篇文献**有没有被引用过**、录在哪儿」。
   * 后者必须是字面匹配：语义相似会给出假阳性，而假阳性的代价是
   * 「以为录过了、于是跳过」，留下的是没人会再回头补的缺口。
   *
   * 匹配前两边都归一化（小写 + 剔除空白与标点），以扛住 AI 录入时的
   * 格式噪声；多个词默认要求**全部命中**（`mode:'all'`），可放宽为 `any`。
   * 每条命中都带上**证据**（第几条 + 原文片段），便于肉眼最终确认。
   */
  app.get('/api/references/search', async (req, reply) => {
    const q = req.query as { q?: string; limit?: string; mode?: string }
    if (!q.q?.trim()) return reply.code(400).send({ error: 'q 必填' })
    let limit: number | undefined
    if (q.limit != null && q.limit !== '') {
      limit = Number(q.limit)
      if (!Number.isFinite(limit) || limit <= 0) {
        return reply.code(400).send({ error: 'limit 必须是正整数' })
      }
    }
    // mode 的默认值**只在 shared.matchReferences 里定义一处**：这里认不出的值一律传
    // undefined（=「用默认」），不再自己兜一个 'all'。否则默认值散在两处，
    // 哪天一边改了另一边不知道，行为就悄悄漂移了。
    const mode = q.mode === 'any' || q.mode === 'all' ? q.mode : undefined
    return knowledge.searchReferences(q.q, { limit, mode })
  })

  // ---- R50 侧边对话 Agent：会话 + 消息 + 工具调用 ----
  /**
   * 建会话。`anchor_id` 可选地把会话锚定到一个知识点，供上下文按「工作集」裁剪：
   * 组装 prompt 时只注入该锚点的邻域骨架，而不是把整段历史都塞进去。
   */
  app.post('/api/chat/sessions', async (req, reply) => {
    const body = (req.body ?? {}) as { title?: string; anchor_id?: string | null }
    const session = chat.createSession({
      title: typeof body.title === 'string' ? body.title : undefined,
      anchor_id: typeof body.anchor_id === 'string' ? body.anchor_id : null,
    })
    return session
  })

  app.get('/api/chat/sessions', async (req) => {
    const q = (req.query ?? {}) as { limit?: string }
    const limit = q.limit != null && q.limit !== '' ? Number(q.limit) : 50
    return chat.listSessions(Number.isFinite(limit) && limit > 0 ? limit : 50)
  })

  app.get('/api/chat/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const found = chat.getSession(id)
    if (!found) return reply.code(404).send({ error: '会话不存在' })
    return found
  })

  app.delete('/api/chat/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const ok = chat.deleteSession(id)
    if (!ok) return reply.code(404).send({ error: '会话不存在' })
    return { ok: true }
  })

  /** 改会话标题 / 锚点（锚点切换 = 上下文工作集跟着换）。 */
  app.patch('/api/chat/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { title?: string; anchor_id?: string | null }
    const session = chat.getSession(id)
    if (!session) return reply.code(404).send({ error: '会话不存在' })
    // 标题与锚点分开设置：repo 的 updateSession 是 PATCH 语义，省略的字段保持原值。
    const updated = chat.updateSessionMeta(id, {
      title: typeof body.title === 'string' ? body.title : undefined,
      anchor_id: body.anchor_id !== undefined ? body.anchor_id : undefined,
    })
    if (!updated) return reply.code(404).send({ error: '会话不存在' })
    return updated
  })

  /** 列出可用工具（前端据此标记写操作；也可用于自检）。 */
  app.get('/api/chat/tools', async () =>
    chat.listTools().map((t) => ({ name: t.name, description: t.description, write: !!t.write })),
  )

  /**
   * 发一条消息，跑完工具调用循环，返回整段会话消息（含工具轨迹）与最终答复。
   *
   * 写操作由模型通过工具触发，走的是与手工录入**同一条**健康路径
   * （KnowledgeService.update 会存历史版本、返回 md_check），写入后再补向量索引。
   */
  app.post('/api/chat/sessions/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { content?: string; attachments?: unknown }
    // content 与 attachments 至少要有一样：纯发图（让模型读图）也该允许。
    const attachments = Array.isArray(body.attachments)
      ? body.attachments.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      : []
    if ((typeof body.content !== 'string' || !body.content.trim()) && attachments.length === 0) {
      return reply.code(400).send({ error: 'content 与 attachments 至少要有一个' })
    }
    try {
      const result = await chat.sendMessage(id, typeof body.content === 'string' ? body.content : '', attachments)
      // 侧栏里刚写入/改过的知识点补一次向量索引（best-effort）。
      autoIndex(result.touched_knowledge_ids)
      return result
    } catch (e) {
      return llmErrorReply(reply, e, 'POST /api/chat/sessions/:id/messages')
    }
  })

  /**
   * 发一条消息（流式）。与上面的非流式接口同一套逻辑，区别是每落库一条
   * 助手 / 工具消息就通过 SSE 推给前端，侧栏「完成一个工具就显示一个」，
   * 不必等整轮跑完才一次性刷出。
   *
   * 事件：`message`（新消息）/ `done`（整轮结束 + 本轮触及的知识点）/ `error`。
   */
  app.post('/api/chat/sessions/:id/messages/stream', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { content?: string; attachments?: unknown }
    const attachments = Array.isArray(body.attachments)
      ? body.attachments.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      : []
    if ((typeof body.content !== 'string' || !body.content.trim()) && attachments.length === 0) {
      return reply.code(400).send({ error: 'content 与 attachments 至少要有一个' })
    }

    // 自己接管响应：SSE 一旦写出响应头，就不能再让 Fastify 走默认序列化。
    reply.hijack()
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // 反代（Nginx 等）默认会缓冲，显式关掉，否则流式会被攒成一整块。
      'x-accel-buffering': 'no',
    })
    // 关掉 Nagle：每条事件立即 flush，不然又变回「批量到达」。
    reply.raw.socket?.setNoDelay(true)
    const emit = (event: unknown): void => {
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`)
    }

    try {
      const result = await chat.sendMessage(
        id,
        typeof body.content === 'string' ? body.content : '',
        attachments,
        (event) => emit(event),
      )
      // 侧栏里刚写入/改过的知识点补一次向量索引（best-effort）。
      autoIndex(result.touched_knowledge_ids)
      emit({
        type: 'done',
        session_id: result.session_id,
        reply: result.reply,
        touched_knowledge_ids: result.touched_knowledge_ids,
      })
    } catch (e) {
      // 头已写出，不能再走 llmErrorReply 的 HTTP 502，改成流内 error 事件。
      emit(
        e instanceof LLMError
          ? {
              type: 'error',
              error: e.message,
              code: e.code,
              detail: { ...e.detail, where: 'POST /api/chat/sessions/:id/messages/stream' },
            }
          : { type: 'error', error: (e as Error).message },
      )
    } finally {
      reply.raw.end()
    }
    return reply
  })

  // 暴露给启动入口做向量索引自愈（见 vector-bootstrap.ts）。
  // identity 取当前设置页/环境变量生效的那一套，重建时用来比对索引指纹。
  const activeEmbedding = settings.get().embedding
  const activeEmbedder = createEmbedder(activeEmbedding, settings.resolveApiKey(activeEmbedding))
  return {
    search,
    qsearch,
    embed: (text, role) => activeEmbedder.embed(text, role),
    batchEmbed: (texts, role) => activeEmbedder.embedBatch(texts, role),
    identity: { provider: activeEmbedding.provider, model: activeEmbedding.model },
  }
}
