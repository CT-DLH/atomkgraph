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
  buildCommentUserPrompt,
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
