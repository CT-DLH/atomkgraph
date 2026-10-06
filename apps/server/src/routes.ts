// HTTP 路由层（薄客户端）：只做参数校验与转发，业务规则全在 packages/core

import type { FastifyInstance } from 'fastify'
import {
  KnowledgeService,
  ReviewService,
  ImportService,
  QuizService,
  StatsService,
  SearchService,
  QuestionSearchService,
  ExportService,
  ExplainService,
  DraftService,
  CommentService,
  SettingsService,
  RecallService,
  JudgeService,
  createEmbedder,
  type Embedder,
  type EmbeddingFn,
  type EmbeddingBatchFn,
  type SettingsPatch,
  TagRepository,
  QuestionRepository,
  RelationRepository,
  type DB,
} from '@atomkgraph/core'
import { buildGraphData, buildGraphWithTags, graphStats, computeMainline, mainlineToChain, shortestPath } from '@atomkgraph/graph-engine'

export function registerRoutes(app: FastifyInstance, db: DB): void {
  const knowledge = new KnowledgeService(db)
  const review = new ReviewService(db)
  const tags = new TagRepository(db)
  const questions = new QuestionRepository(db)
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
    const created = knowledge.create({
      title: body.title,
      content: body.content as string | undefined,
      parent_id: (body.parent_id as string | null | undefined) ?? null,
      tag_ids: body.tag_ids as string[] | undefined,
      knowledge_type: body.knowledge_type as never,
      weight: body.weight as number | undefined,
      difficulty: body.difficulty as number | undefined,
      source: body.source as never,
      is_orphan: body.is_orphan === true,
    })
    autoIndex(created.knowledge_id)
    autoLink(created.knowledge_id, created.title, created.content)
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

  /** 树视图（列表/树视图接口，Phase 1 核心）。含讲解正文，给 Web 前端用。 */
  app.get('/api/knowledge/tree', async (req) => {
    const q = req.query as { rootId?: string }
    return knowledge.tree(q.rootId ?? null)
  })

  /**
   * 树视图「瘦身版」（上下文友好）：只返回节点名 + 结构 + 标签，**不含讲解正文**。
   *
   * 与 `/api/knowledge/tree` 的分工：后者是给 Web 渲染用的完整实体；这里的
   * 每个节点只有 id/title/child_count/knowledge_type/tags 五个短字段——因为
   * 这个返回值会被 AI 直接读进上下文，正文占了 95% 以上的体积却往往用不上。
   *
   * 查询参数：`rootId` `depth`（默认 2）`children`（默认 20）`filter`（标题关键词）
   * `content=1`（附带截断正文）`contentChars`（默认 200）。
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

  app.patch('/api/knowledge/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const updated = knowledge.update(id, req.body as never)
    if (!updated) return reply.code(404).send({ error: '知识点不存在' })
    autoIndex(id)
    return updated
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

  app.delete('/api/knowledge/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const ok = knowledge.remove(id)
    if (!ok) return reply.code(404).send({ error: '知识点不存在或已删除' })
    // 知识点已删除：其向量索引是纯缓存，直接移除即可；评论随目标清理
    search.removeKnowledge(id)
    comments.removeByTarget('knowledge', id)
    return { ok: true }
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
    const result = await importer.importText(body.text, {
      parentId: body.parent_id ?? null,
      tagIds: body.tag_ids,
      source: body.source,
    })
    if (result.created > 200) {
      return reply.code(413).send({
        error: `单次导入超过 200 个原子点（实际 ${result.created}），请拆分后再导入`,
        created: result.created,
      })
    }
    autoIndex(result.ids)
    return result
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
  /** 语义搜索：需配置 embedding API key，否则返回空并提示。 */
  app.get('/api/search', async (req, reply) => {
    const q = req.query as { q?: string; limit?: string }
    if (!q.q) return reply.code(400).send({ error: 'q 必填' })
    if (!search.available) {
      return reply.code(503).send({ error: 'sqlite-vec 扩展不可用', results: [] })
    }
    try {
      const hits = await search.search(q.q, q.limit ? Number(q.limit) : 10)
      return { results: hits }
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
      difficulty: body.difficulty as number | undefined,
      relate_knowledge_ids: body.relate_knowledge_ids as string[] | undefined,
      diagnosis_hint: body.diagnosis_hint as string | undefined,
      pitfall: body.pitfall as string | undefined,
      source: body.source as never,
    })
    qAutoIndex(created.question_id)
    return created
  })

  app.get('/api/questions', async () => questions.findAll())

  /** 编辑题目（题目内容/答案/解析/难度等）。 */
  app.patch('/api/questions/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const updated = questions.update(id, req.body as never)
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
    return { ok: true }
  })

  app.get('/api/knowledge/:id/questions', async (req) => {
    const { id } = req.params as { id: string }
    return questions.findByKnowledge(id)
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

  /** 错题集（按最近错误时间倒序）。 */
  app.get('/api/quiz/wrong-set', async () => quiz.wrongSet())

  /** 按知识点集合随机抽题。 */
  app.get('/api/quiz/draw', async (req) => {
    const q = req.query as { knowledgeIds?: string; count?: string; maxDifficulty?: string }
    const ids = (q.knowledgeIds ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    return quiz.drawQuestions(ids, q.count ? Number(q.count) : 10, {
      maxDifficulty: q.maxDifficulty ? Number(q.maxDifficulty) : undefined,
    })
  })

  // ---- 导入导出（Phase 4） ----
  /** 导出全库为 JSON bundle。 */
  app.get('/api/export/json', async () => exporter.exportJson())

  /** 导出知识点树为 Markdown。 */
  app.get('/api/export/markdown', async (req, reply) => {
    const q = req.query as { rootId?: string }
    const md = exporter.exportTreeMarkdown(q.rootId)
    return reply.type('text/markdown').send(md)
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
   */
  app.post('/api/drafts/:id/process', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { parent_id?: string | null; tag_ids?: string[] }
    try {
      const r = await drafts.process(id, { parentId: body.parent_id ?? null, tagIds: body.tag_ids })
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

  // ---- 关联关系 ----
  app.post('/api/relations', async (req, reply) => {
    const body = req.body as { source_id?: string; target_id?: string; relation_type?: string }
    if (!body?.source_id || !body?.target_id) {
      return reply.code(400).send({ error: 'source_id 与 target_id 必填' })
    }
    return relations.create({
      source_id: body.source_id,
      target_id: body.target_id,
      relation_type: body.relation_type as never,
    })
  })

  app.get('/api/knowledge/:id/relations', async (req) => {
    const { id } = req.params as { id: string }
    return relations.findByKnowledge(id)
  })
}
