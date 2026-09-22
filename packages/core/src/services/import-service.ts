// 导入拆解服务（计划书模块1：对话式知识构建引擎）
// 职责：把一段 Markdown/主题文本交给「拆解器」→ 得到原子知识点树 → 经 KnowledgeService 落库。
//
// 设计：拆解能力通过 SplitFn 依赖注入，生产用 LLM，测试可传 mock，保持 core 可测、零外部耦合。

import type { Knowledge, KnowledgeType } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeService } from './knowledge-service.js'
import { SPLIT_SYSTEM_PROMPT, buildSplitUserPrompt } from '../llm/split-prompt.js'
import { chat, loadConfig, type LLMConfig } from '../llm/client.js'

/** 拆解出的单个知识点（递归树）。与 shared 的 SplitResult 对齐。 */
export interface SplitNode {
  title: string
  content: string
  parent_hint: string | null
  knowledge_type: KnowledgeType
  children?: SplitNode[]
}

/** 拆解函数签名：给定教材文本，返回拆解树。 */
export type SplitFn = (text: string) => Promise<SplitNode[]>

export interface ImportOptions {
  /** 导入的根节点标题（可选）。缺省时用拆解结果中的顶级节点。 */
  rootTitle?: string
  /** 挂到已存在的父节点下（可选）。 */
  parentId?: string | null
  /** 标签，透传给所有新建节点。 */
  tagIds?: string[]
  /** 知识点来源标记，默认 'import'。 */
  source?: 'import' | 'dialog'
}

export interface ImportResult {
  /** 本次导入创建的根级知识点（可能多个）。 */
  roots: Knowledge[]
  /** 创建的全部知识点数量。 */
  created: number
  /** 拆解出的原始节点数（含层级）。 */
  totalNodes: number
  /** 本次创建的全部知识点 ID（含所有层级），供调用方按需建索引等后续处理。 */
  ids: string[]
}

/** 基于 LLM 的默认拆解器：调用配置的模型，解析 JSON。 */
export function createLlmSplitFn(cfg?: LLMConfig): SplitFn {
  return async (text: string) => {
    const conf = cfg ?? loadConfig('SPLIT')
    const raw = await chat(
      conf,
      [
        { role: 'system', content: SPLIT_SYSTEM_PROMPT },
        { role: 'user', content: buildSplitUserPrompt(text) },
      ],
      { json: true },
    )
    return parseSplitJson(raw)
  }
}

/** 解析 LLM 返回的 JSON（容错：剥离 ```json 代码围栏）。 */
export function parseSplitJson(raw: string): SplitNode[] {
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim()
  const parsed = JSON.parse(cleaned) as { children?: SplitNode[] }
  return parsed.children ?? []
}

export class ImportService {
  private knowledge: KnowledgeService

  constructor(
    db: DB,
    private splitFn: SplitFn = createLlmSplitFn(),
  ) {
    this.knowledge = new KnowledgeService(db)
  }

  /** 从纯文本导入：拆解 → 落库，返回创建结果。 */
  async importText(text: string, opts: ImportOptions = {}): Promise<ImportResult> {
    const nodes = await this.splitFn(text)
    return this.persist(nodes, opts)
  }

  /** 从 Markdown 文件内容导入（Phase 1 最小导入：直接把正文交给拆解器）。 */
  async importMarkdown(markdown: string, opts: ImportOptions = {}): Promise<ImportResult> {
    return this.importText(markdown, { source: 'import', ...opts })
  }

  /** 把拆解树写入知识库：深度优先，先建父再挂子。 */
  private persist(nodes: SplitNode[], opts: ImportOptions): ImportResult {
    const roots: Knowledge[] = []
    const ids: string[] = []
    let created = 0

    const walk = (node: SplitNode, parentId: string | null): void => {
      const k = this.knowledge.create({
        title: node.title,
        content: node.content,
        parent_id: parentId,
        tag_ids: opts.tagIds,
        knowledge_type: node.knowledge_type,
        source: opts.source ?? 'import',
      })
      created++
      ids.push(k.knowledge_id)
      if (parentId === null) roots.push(k)
      for (const child of node.children ?? []) walk(child, k.knowledge_id)
    }

    const baseParent = opts.parentId ?? null
    for (const node of nodes) walk(node, baseParent)

    return { roots, created, totalNodes: countNodes(nodes), ids }
  }
}

function countNodes(nodes: SplitNode[]): number {
  let n = 0
  for (const node of nodes) {
    n++
    if (node.children?.length) n += countNodes(node.children)
  }
  return n
}
