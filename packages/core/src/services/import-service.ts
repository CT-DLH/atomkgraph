// 导入拆解服务（计划书模块1：对话式知识构建引擎）
// 职责：把一段 Markdown/主题文本交给「拆解器」→ 得到原子知识点树 → 经 KnowledgeService 落库。
//
// 设计：拆解能力通过 SplitFn 依赖注入，生产用 LLM，测试可传 mock，保持 core 可测、零外部耦合。

import type { Knowledge, KnowledgeType } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeService, normalizeKnowledgeType } from './knowledge-service.js'
import { SPLIT_SYSTEM_PROMPT, buildSplitUserPrompt } from '../llm/split-prompt.js'
import { chatDetailed, loadConfig, LLMError, type LLMConfig } from '../llm/client.js'
import { repairJsonText, salvageJsonObjects } from '../llm/json-repair.js'
import { chunkContent } from '../chunking.js'

// 修复/救回是拆解与抽取共用的纯逻辑，放在 llm/json-repair.ts；这里 re-export 保持既有 API。
export { repairJsonText } from '../llm/json-repair.js'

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
  /**
   * 未归档落入暂存区（R13）：未指定 parentId 且未指定 rootTitle 时，
   * 拆解出的顶级节点以 is_orphan=true 创建（进未归档岛），供用户后续人工归位。
   * 若指定了 parentId 或 rootTitle，则本条被忽略（有明确归属/命名即视为已归档）。
   */
  isOrphan?: boolean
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
  /**
   * R28：本次导入的正文里 Markdown/LaTeX 渲染错误总条数（0 = 全部能正常渲染）。
   *
   * 一次导入动辄几十上百个节点，把每份 `md_check` 都回给你只会刷屏；
   * 这里只给**总数 + 有问题节点的 id**，需要细看再用 akg_knowledge_detail 单独取。
   */
  md_errors?: number
  /** R28：正文有渲染问题的知识点 id（最多列 20 个）。 */
  md_issue_ids?: string[]
  /** 输入被拆成几块（>1 = 分块拆解，跨块的父子关系可能丢失，用于诊断）。 */
  chunks?: number
}

/**
 * 单次拆解的输入上限（字符）。超过就分块——整篇一次塞给 LLM 是 R30 实测 500 的直接原因：
 * 一页试卷（1200 字）的拆解结果 JSON 装不进 4096 tokens，且失败形态随模型而变。
 */
const SPLIT_CHUNK_THRESHOLD = 1500
/** 拆解用的分块参数：不用 overlap（重复文本会拆出重复知识点）。 */
const SPLIT_CHUNK_OPTS = { target: 1200, max: 1800, overlap: 0, min: 200 } as const

/** 从被截断的 JSON 里救回完整节点：复用通用实现，再按拆解节点的字段要求过滤。 */
export function salvageNodes(text: string): SplitNode[] {
  return salvageJsonObjects<Record<string, unknown>>(text)
    .filter((o) => typeof o.title === 'string' && typeof o.content === 'string')
    .map((o) => ({
      title: o.title as string,
      content: o.content as string,
      parent_hint: (o.parent_hint as string | null) ?? null,
      knowledge_type: o.knowledge_type as KnowledgeType,
      children: [],
    }))
}

/** 解析 LLM 返回的 JSON：先机械修复，仍失败且是截断产物则按完整节点闭合，都失败才抛 LLM_BAD_JSON。 */
export function parseSplitJson(raw: string, opts: { truncated?: boolean } = {}): SplitNode[] {
  const cleaned = repairJsonText(raw)
  try {
    const parsed = JSON.parse(cleaned) as { children?: SplitNode[] }
    return parsed.children ?? []
  } catch (e) {
    if (opts.truncated) {
      const salvaged = salvageNodes(cleaned)
      if (salvaged.length) return salvaged
    }
    throw new LLMError('LLM_BAD_JSON', `拆解结果不是合法 JSON：${(e as Error).message}`, {
      raw: (raw ?? '').slice(0, 3000),
    })
  }
}

export interface SplitFnOptions {
  /** 单次调用的 token 预算。默认 8192——4096 装不下一页教材的拆解结果（R30 实测）。 */
  maxTokens?: number
}

/** 基于 LLM 的默认拆解器：空正文 / 截断 / 坏 JSON 都会显式抛 LLMError，绝不静默返回空数组。 */
export function createLlmSplitFn(cfg?: LLMConfig, opts: SplitFnOptions = {}): SplitFn {
  const maxTokens = opts.maxTokens ?? 8192
  return async (text: string) => {
    const conf = cfg ?? loadConfig('SPLIT')
    const base: Array<{ role: 'system' | 'user'; content: string }> = [
      { role: 'system', content: SPLIT_SYSTEM_PROMPT },
      { role: 'user', content: buildSplitUserPrompt(text) },
    ]
    const empty = (r: { finish_reason: string | null; reasoning?: string }): LLMError =>
      new LLMError(
        'LLM_EMPTY',
        (r.reasoning?.length ?? 0) > 0
          ? `模型没有返回正文（reasoning 用了 ${r.reasoning!.length} 字，预算被思维链吃光）。该模型是推理模型，请在 .env 换成非推理模型。`
          : `模型没有返回任何正文（finish_reason=${r.finish_reason ?? 'null'}）。`,
        { provider: conf.provider, model: conf.model, finish_reason: r.finish_reason, reasoning_chars: r.reasoning?.length ?? 0 },
      )

    let r = await chatDetailed(conf, base, { json: true, maxTokens })
    if (!r.content.trim()) throw empty(r)

    try {
      return parseSplitJson(r.content, { truncated: r.truncated })
    } catch (first) {
      // 重试 1 次：追加「只要 JSON」的强约束。仍失败就把原始错误抛出去（不吞）。
      const retry = await chatDetailed(
        conf,
        [
          {
            role: 'system',
            content:
              SPLIT_SYSTEM_PROMPT +
              '\n\n【重要】只输出 JSON 本身，不要任何解释文字、不要代码围栏。若内容太多放不下，减少节点数量也要保证 JSON 结构完整闭合。',
          },
          { role: 'user', content: buildSplitUserPrompt(text) },
        ],
        { json: true, maxTokens },
      )
      if (!retry.content.trim()) throw empty(retry)
      return parseSplitJson(retry.content, { truncated: retry.truncated })
    }
  }
}

export class ImportService {
  private knowledge: KnowledgeService

  constructor(
    db: DB,
    private splitFn: SplitFn = createLlmSplitFn(),
  ) {
    this.knowledge = new KnowledgeService(db)
  }

  /**
   * 从纯文本导入：拆解 → 落库，返回创建结果。
   *
   * 超过 SPLIT_CHUNK_THRESHOLD 自动分块逐段拆解（串行，块间顺序确定便于定位失败）。
   * 这是 R30 实测的修复点之一：整篇一次调用在 1200 字时就已经装不下。
   */
  async importText(text: string, opts: ImportOptions = {}): Promise<ImportResult> {
    const trimmed = (text ?? '').trim()
    const chunks =
      trimmed.length > SPLIT_CHUNK_THRESHOLD ? chunkContent(trimmed, { ...SPLIT_CHUNK_OPTS }) : [trimmed]
    const nodes: SplitNode[] = []
    for (const chunk of chunks) {
      nodes.push(...(await this.splitFn(chunk)))
    }
    return this.persist(nodes, opts, chunks.length)
  }

  /** 从 Markdown 文件内容导入（Phase 1 最小导入：直接把正文交给拆解器）。 */
  async importMarkdown(markdown: string, opts: ImportOptions = {}): Promise<ImportResult> {
    return this.importText(markdown, { source: 'import', ...opts })
  }

  /** 把拆解树写入知识库：深度优先，先建父再挂子。 */
  private persist(nodes: SplitNode[], opts: ImportOptions, chunks = 1): ImportResult {
    const roots: Knowledge[] = []
    const ids: string[] = []
    let created = 0
    // R28：根节点是完整实体（已带 md_check），聚合一份「有多少内容渲染会坏」。
    let mdErrors = 0
    const mdIssueIds: string[] = []
    /** 明细最多列 20 个——导入几百个节点时没人会逐条看，够定位就行。 */
    const MD_ISSUE_LIMIT = 20

    // 未归档落入暂存区（R13）：仅在「无父节点 + 无根标题」时生效，保证可见性一致。
    const useOrphan = opts.isOrphan === true && (opts.parentId ?? null) === null && !opts.rootTitle

    const walk = (node: SplitNode, parentId: string | null, isRoot: boolean): void => {
      const k = this.knowledge.create({
        title: node.title,
        content: node.content,
        parent_id: parentId,
        tag_ids: opts.tagIds,
        // R18：拆解结果由 LLM 生成，个别脏类型（如 concept/method）不该让整棵
        // 导入树失败——归一为合法枚举，非法则回落 fact（显式写入仍会严格 400）。
        knowledge_type: (normalizeKnowledgeType(node.knowledge_type) ?? 'fact') as KnowledgeType,
        source: opts.source ?? 'import',
        // 只有拆解树的顶级节点会进未归档岛；其子孙有明确父节点，照常挂接。
        is_orphan: useOrphan && isRoot ? true : undefined,
      })
      created++
      ids.push(k.knowledge_id)
      // R28：LLM 拆出来的正文同样可能有 LaTeX 语法错，汇总报给调用方
      if (k.md_check && !k.md_check.ok) {
        mdErrors += k.md_check.errors.length
        if (mdIssueIds.length < MD_ISSUE_LIMIT) mdIssueIds.push(k.knowledge_id)
      }
      if (parentId === null) roots.push(k)
      for (const child of node.children ?? []) walk(child, k.knowledge_id, false)
    }

    const baseParent = opts.parentId ?? null
    for (const node of nodes) walk(node, baseParent, baseParent === null)

    return {
      roots,
      created,
      totalNodes: countNodes(nodes),
      ids,
      ...(chunks > 1 ? { chunks } : {}),
      ...(mdErrors > 0 ? { md_errors: mdErrors, md_issue_ids: mdIssueIds } : {}),
    }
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
