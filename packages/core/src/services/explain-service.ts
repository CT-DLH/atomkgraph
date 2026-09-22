// 讲解生成服务（模块3）：为知识点生成 Markdown 讲解。
// 讲解能力通过 ExplainFn 依赖注入，生产用 LLM、测试可传 mock。

import type { Knowledge } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { KnowledgeService } from './knowledge-service.js'
import {
  EXPLAIN_SYSTEM_PROMPT,
  buildExplainUserPrompt,
  normalizeLatex,
  type ExplainContext,
} from '../llm/explain-prompt.js'
import { pickTemplate, renderTemplateHint } from '../llm/explain-templates.js'
import { chat, loadConfig, type LLMConfig } from '../llm/client.js'

/** 讲解生成函数签名：给定上下文，返回 Markdown 讲解正文。 */
export type ExplainFn = (ctx: ExplainContext) => Promise<string>

export interface ExplainResult {
  knowledge_id: string
  title: string
  content: string
  saved: boolean
}

/** 基于 LLM 的默认讲解器。推理模型需要较大的 max_tokens（思维链会占用额度）。 */
export function createLlmExplainFn(cfg?: LLMConfig): ExplainFn {
  return async (ctx: ExplainContext) => {
    const conf = cfg ?? loadConfig('CHAT')
    const raw = await chat(
      conf,
      [
        { role: 'system', content: EXPLAIN_SYSTEM_PROMPT },
        { role: 'user', content: buildExplainUserPrompt(ctx) },
      ],
      { maxTokens: 4096 },
    )
    return normalizeLatex(raw.trim())
  }
}

export class ExplainService {
  private repo: KnowledgeRepository
  private knowledge: KnowledgeService

  constructor(
    db: DB,
    private explainFn: ExplainFn = createLlmExplainFn(),
  ) {
    this.repo = new KnowledgeRepository(db)
    this.knowledge = new KnowledgeService(db)
  }

  /** 为已存在知识点生成讲解（不落库）。 */
  async generate(knowledgeId: string): Promise<ExplainResult | null> {
    const k = this.repo.findById(knowledgeId)
    if (!k) return null
    return this.runFor(k, false)
  }

  /** 生成讲解并写回知识点 content（走 KnowledgeService.update 会存历史版本）。 */
  async generateAndSave(knowledgeId: string): Promise<ExplainResult | null> {
    const k = this.repo.findById(knowledgeId)
    if (!k) return null
    return this.runFor(k, true)
  }

  private async runFor(k: Knowledge, save: boolean): Promise<ExplainResult> {
    const children = this.repo.findChildren(k.knowledge_id)
    const parent = k.parent_id ? this.repo.findById(k.parent_id) : null
    // 按知识类型（有子节点则综述型）自动选示例模板，注入 prompt
    const tpl = pickTemplate(k.knowledge_type, children.length > 0)
    const content = await this.explainFn({
      title: k.title,
      currentContent: k.content,
      parentTitle: parent?.title,
      childTitles: children.map((c) => c.title),
      templateHint: renderTemplateHint(tpl),
    })
    if (save) {
      this.knowledge.update(k.knowledge_id, { content })
    }
    return { knowledge_id: k.knowledge_id, title: k.title, content, saved: save }
  }
}
