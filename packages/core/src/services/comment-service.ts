// 评论区服务（R4）：模拟不同学生角色对知识点/题目提问挑刺，暴露讲解不足。
//
// 设计决策（对应 docs/13-功能需求.md R4 的待定细节）：
// - 学生角色：**预设固定角色**（STUDENT_PERSONAS），每轮可选数量；比 AI 随机生成更可控、可复现。
// - 生成时机：**手动触发「让 AI 挑刺」**（不自动，避免每次编辑都烧 token）。
// - 优化方式：AI 只**提供建议**（suggestion），不自动改 content；采纳由用户点「采纳建议」后走正常编辑流程（存历史版本）。
// - 挂载：知识点 + 题目都支持（target_type）。
// - 与「多轮对话深化」的区别：每个角色**独立一次生成**，不带历史上下文，避免上下文污染。

import type { Comment, CommentGenerationResult, CommentTargetType } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { CommentRepository } from '../repositories/comment-repo.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import {
  COMMENT_SYSTEM_PROMPT,
  STUDENT_PERSONAS,
  REPLY_SYSTEM_PROMPT,
  buildCommentUserPrompt,
  buildReplyUserPrompt,
  parseCommentResponse,
  type StudentPersona,
} from '../llm/comment-prompt.js'
import { chat, loadConfig, type LLMConfig } from '../llm/client.js'

/**
 * 单次挑刺调用函数签名（依赖注入以便测试用 mock）。
 * 给定角色与材料，返回 { content, suggestion }。
 */
export type CriticFn = (input: {
  title: string
  content: string
  materialKind: string
  context?: string
  persona: StudentPersona
}) => Promise<{ content: string; suggestion: string }>

/** 基于 LLM 的默认挑刺器。每个角色独立一次调用（无历史上下文）。 */
export function createLlmCriticFn(cfg?: LLMConfig): CriticFn {
  return async (input) => {
    const conf = cfg ?? loadConfig('CHAT')
    const raw = await chat(
      conf,
      [
        { role: 'system', content: COMMENT_SYSTEM_PROMPT },
        { role: 'user', content: buildCommentUserPrompt(input) },
      ],
      { json: true, maxTokens: 1024 },
    )
    return parseCommentResponse(raw)
  }
}

/**
 * 单次「老师回复」调用签名（依赖注入以便测试用 mock）。
 *
 * 支持两类目标（`targetType`）：
 * - `question`：传 `questionContent` 及题目的选项/解析/易错点（原语义）；
 * - `knowledge`：传 `knowledgeTitle` / `knowledgeContent`，没有题目字段。
 *
 * 给定目标内容与用户提问，返回回复正文（纯文本）。
 */
export type ReplyFn = (input: {
  targetType: 'question' | 'knowledge'
  /** targetType=question：题干 */
  questionContent?: string
  /** 选项（可选，选择题才有） */
  options?: string[]
  /** 一题多解（优先于 analysis） */
  analyses?: { title: string; content: string }[]
  /** 单条解析 */
  analysis?: string
  /** 易错点 */
  pitfall?: string
  /** targetType=knowledge：知识点标题 */
  knowledgeTitle?: string
  /** targetType=knowledge：知识点正文 */
  knowledgeContent?: string
  /** 用户这条提问的正文 */
  userQuestion: string
}) => Promise<string>

/**
 * 基于 LLM 的默认回复器。
 *
 * 与 `createLlmCriticFn` 的两处关键差异：
 * 1. **system 用 REPLY_SYSTEM_PROMPT**（老师视角），不是 COMMENT_SYSTEM_PROMPT（学生视角）；
 * 2. **不传 `json: true`**——回复是一段自然语言，逼它输出 JSON 只会多一层解析和失败面。
 */
export function createLlmReplier(cfg?: LLMConfig): ReplyFn {
  return async (input) => {
    const conf = cfg ?? loadConfig('CHAT')
    const raw = await chat(
      conf,
      [
        { role: 'system', content: REPLY_SYSTEM_PROMPT },
        { role: 'user', content: buildReplyUserPrompt(input) },
      ],
      // 30000 是刻意给大的：NVIDIA 的推理模型会先把预算花在 reasoning_content 上，
      // 正文还没写几个字就 finish_reason=length。实测 800 必出 LLM_TRUNCATED
      // （真机 47s 换回一个 502，回复一个字都没有）。这里宁可给足，
      // 让截断只在「模型真写了 3 万字」时才发生，而不是被思维链挤爆。
      { maxTokens: 30000 },
    )
    // 模型偶尔仍会包 ``` 代码块，剥掉外壳。
    const fenced = raw.trim().match(/^```(?:\w+)?\s*([\s\S]*?)\s*```$/)
    return (fenced ? fenced[1]! : raw).trim()
  }
}

/** 取材料信息（标题/正文/类型/上下文），供挑刺器使用。 */
interface Material {
  title: string
  content: string
  materialKind: string
  context?: string
}

export class CommentService {
  private repo: CommentRepository
  private knowledge: KnowledgeRepository
  private questions: QuestionRepository

  constructor(
    private db: DB,
    private critic: CriticFn = createLlmCriticFn(),
    private replier: ReplyFn = createLlmReplier(),
  ) {
    this.repo = new CommentRepository(db)
    this.knowledge = new KnowledgeRepository(db)
    this.questions = new QuestionRepository(db)
  }

  /** 列出某目标的评论（最近优先）；status 可选过滤。 */
  list(targetType: CommentTargetType, targetId: string, status?: Comment['status']): Comment[] {
    return this.repo.findByTarget(targetType, targetId, status)
  }

  /** 目标评论计数（待处理 / 总数）。 */
  count(targetType: CommentTargetType, targetId: string): { open: number; total: number } {
    return this.repo.countByTarget(targetType, targetId)
  }

  /** 手动新增一条评论（人工补充，source='manual'）。 */
  add(input: {
    targetType: CommentTargetType
    targetId: string
    content: string
    role?: string
    persona?: string
    suggestion?: string
    /** 父评论 ID：用于把回复挂到某条帖子下；顶层帖省略。 */
    parentId?: string | null
  }): Comment | null {
    if (!this.targetExists(input.targetType, input.targetId)) return null
    return this.repo.create({
      target_type: input.targetType,
      target_id: input.targetId,
      content: input.content,
      role: input.role ?? '我',
      persona: input.persona ?? '',
      suggestion: input.suggestion,
      source: 'manual',
      // 经 add() 进来的都是人在评论区自己写的，作者身份**必须显式**给 'user'。
      // 不能依赖 repo 的默认值 'ai'——那个默认值是给存量 AI 挑刺数据用的，
      // 漏传会让用户自己发的帖被标成 AI（[作者身份错乱]，UI 会显示成「AI 模拟」）。
      author: 'user',
      parent_id: input.parentId ?? null,
    })
  }

  /** 更新评论（改状态/正文/建议）——「采纳」即把 status 置为 adopted。 */
  update(id: string, patch: { content?: string; suggestion?: string; status?: Comment['status'] }): Comment | null {
    return this.repo.update(id, patch)
  }

  /** 删除评论。 */
  remove(id: string): boolean {
    return this.repo.delete(id)
  }

  /**
   * 「让 AI 挑刺」：为某目标生成若干条模拟学生评论并入库。
   * count 默认 3（取前 3 个预设角色）；每个角色独立调用一次，避免上下文污染。
   */
  async generate(
    targetType: CommentTargetType,
    targetId: string,
    opts: { count?: number } = {},
  ): Promise<CommentGenerationResult | null> {
    const material = this.loadMaterial(targetType, targetId)
    if (!material) return null

    const count = Math.max(1, Math.min(STUDENT_PERSONAS.length, opts.count ?? 3))
    const personas = STUDENT_PERSONAS.slice(0, count)
    const model = ((): string => {
      const cfg = loadConfig('CHAT')
      return `${cfg.provider}/${cfg.model}`
    })()

    const created: Comment[] = []
    for (const persona of personas) {
      const out = await this.critic({ ...material, persona })
      if (!out.content) continue
      created.push(
        this.repo.create({
          target_type: targetType,
          target_id: targetId,
          role: persona.role,
          persona: persona.persona,
          content: out.content,
          suggestion: out.suggestion,
          source: 'ai',
          model,
        }),
      )
    }
    return { target_type: targetType, target_id: targetId, comments: created, model }
  }

  /** 清理某目标的全部评论（目标被删除时调用）。 */
  removeByTarget(targetType: CommentTargetType, targetId: string): number {
    return this.repo.deleteByTarget(targetType, targetId)
  }

  /**
   * AI 以**老师身份**回复某条用户评论（手动触发，不自动）。
   *
   * 支持 `target_type='question'`（附题干/选项/解析/易错点）与
   * `target_type='knowledge'`（附知识点标题+正文）——两者按目标类型组装不同材料块，
   * 不硬套题目 prompt，避免知识点场景答得文不对题。
   *
   * 约束：
   * - 回复挂 `parent_id = 父评论 id`，`author='ai'`；**不复用 `suggestion` 字段**
   *   （那个字段是「给作者的改进建议」，受众不同）。
   * - 父评论必须存在；不存在或被删返回 null。
   * - 已就同一父帖生成过回复时不重复生成（避免连点按钮烧 token），直接返回最后一条。
   */
  async generateReply(commentId: string): Promise<Comment | null> {
    const parent = this.repo.findById(commentId)
    if (!parent) return null

    // 防重复：同一父帖已有 AI 回复就直接返回，不重复调用 LLM。
    // 放在目标加载之前：去重本身不依赖目标是否存在，连点时也最省。
    const existing = this.repo.findReplies(commentId).filter((c) => c.author === 'ai')
    if (existing.length > 0) return existing[existing.length - 1]!

    const cfg = loadConfig('CHAT')
    const targetType = parent.target_type
    const userQuestion = parent.content

    let text: string
    if (targetType === 'question') {
      const q = this.questions.findById(parent.target_id)
      if (!q) return null
      text = await this.replier({
        targetType: 'question',
        questionContent: q.content,
        options: q.options.length ? q.options : undefined,
        analyses: q.analyses.length ? q.analyses : undefined,
        analysis: q.analysis || undefined,
        pitfall: q.pitfall || undefined,
        userQuestion,
      })
    } else {
      // 知识点：材料是标题 + 正文，没有选项/解析这些题目专属字段。
      const k = this.knowledge.findById(parent.target_id)
      if (!k) return null
      text = await this.replier({
        targetType: 'knowledge',
        knowledgeTitle: k.title,
        knowledgeContent: k.content,
        userQuestion,
      })
    }
    if (!text) return null

    return this.repo.create({
      target_type: targetType,
      target_id: parent.target_id,
      content: text,
      role: 'AI 老师',
      persona: '',
      parent_id: commentId,
      author: 'ai',
      source: 'ai',
      model: `${cfg.provider}/${cfg.model}`,
    })
  }

  /** 取某条帖子下的回复（按时间正序）。 */
  listReplies(parentId: string): Comment[] {
    return this.repo.findReplies(parentId)
  }

  /** 目标是否仍存在（未删除）。 */
  private targetExists(targetType: CommentTargetType, targetId: string): boolean {
    return targetType === 'knowledge'
      ? this.knowledge.findById(targetId) !== null
      : this.questions.findById(targetId) !== null
  }

  /** 载入挑刺所需材料；目标不存在返回 null。 */
  private loadMaterial(targetType: CommentTargetType, targetId: string): Material | null {
    if (targetType === 'knowledge') {
      const k = this.knowledge.findById(targetId)
      if (!k) return null
      const parent = k.parent_id ? this.knowledge.findById(k.parent_id) : null
      const children = this.knowledge.findChildren(targetId)
      const parts: string[] = []
      if (parent) parts.push(`父节点：${parent.title}`)
      if (children.length > 0) parts.push(`子节点：${children.map((c) => c.title).join('、')}`)
      return {
        title: k.title,
        content: k.content || '（该知识点暂无讲解内容）',
        materialKind: '知识点讲解',
        context: parts.join('；') || undefined,
      }
    }
    const q = this.questions.findById(targetId)
    if (!q) return null
    const opts = q.options.length > 0 ? `\n选项：\n${q.options.join('\n')}` : ''
    // 一题多解：把每条解析都喂进去，模拟学生才能针对不同解法分别挑刺
    const blocks =
      q.analyses.length > 0 ? q.analyses : q.analysis ? [{ title: '', content: q.analysis }] : []
    const analysis = blocks.length
      ? '\n\n【解析】\n' +
        blocks.map((b) => (b.title ? `### ${b.title}\n${b.content}` : b.content)).join('\n\n')
      : ''
    return {
      title: q.summary || q.content.slice(0, 40),
      content: `${q.content}${opts}${analysis}`,
      materialKind: '习题（含解析）',
      context: q.pitfall ? `易错点：${q.pitfall}` : undefined,
    }
  }
}
