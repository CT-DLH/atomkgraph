// 创作页服务（R1 暂存区 → R13 创作页）：草稿 → 发布 → 知识点。
//
// 设计要点（依据 docs/13-功能需求.md R1 / R13）：
// - 固定模型 + 固定 prompt：直接复用 ImportService 的拆解管线（SPLIT prompt + 原子化规则），
//   调用方无需每次重述拆解规范。
// - 多学科：交给拆解器自行判断，一份草稿可拆出多个学科分支。
// - 挂载（publish）：指定 parentId → 挂到已有节点下；省略/null → is_orphan=true 落暂存区（未归档岛）。
// - AI 拆解（process）：同样支持 is_orphan 选项；未挂载时顶级节点进暂存区。
// - 发布即离开草稿区（R13）：publish 与 process 成功后草稿自动归档（status='archived'），
//   区别于 R1 旧语义「处理不消耗草稿」——新语义下发布/拆解即产出知识点，草稿完成使命。
// - 归档不删材料，可再转回活动或再次处理/发布。

import type { Draft, DraftStatus, DraftProcessResult, Knowledge, KnowledgeType } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { DraftRepository, type CreateDraftInput, type UpdateDraftInput } from '../repositories/draft-repo.js'
import { ImportService, type SplitFn, type ImportResult } from './import-service.js'
import { KnowledgeService } from './knowledge-service.js'

export interface DraftProcessOptions {
  /** 挂到已有父节点下；省略则 AI 自行判断（顶级）。 */
  parentId?: string | null
  /** 标签，透传给所有新建节点。 */
  tagIds?: string[]
  /** 未归档落入暂存区（R13）：无父节点时顶级拆解结果进未归档岛。 */
  isOrphan?: boolean
}

/** 发布草稿为知识点的入参（R13）。 */
export interface DraftPublishInput {
  /** 挂到已有父节点下；省略/null → 作为未归档知识点落入暂存区。 */
  parentId?: string | null
  /** 标签，透传给新建节点。 */
  tagIds?: string[]
  /** 知识点标题；省略时回落到草稿 title，再回落到内容首行。 */
  title?: string
  /** 知识点类型；默认 'fact'。 */
  knowledgeType?: KnowledgeType
}

/** 发布结果：新建的知识点 + 归档后的草稿。 */
export interface DraftPublishResult {
  knowledge: Knowledge
  draft: Draft
}

/** 从内容首行推导草稿展示标题（前端列表用；不写入 title 字段）。 */
export function deriveDraftLabel(draft: Draft): string {
  if (draft.title.trim()) return draft.title.trim()
  const first = draft.content
    .split('\n')
    .map((l) => l.replace(/^[#>\-*\s]+/, '').trim())
    .find((l) => l.length > 0)
  if (!first) return '(空草稿)'
  return first.length > 40 ? `${first.slice(0, 40)}…` : first
}

export class DraftService {
  private repo: DraftRepository
  private importer: ImportService
  private knowledge: KnowledgeService

  constructor(
    db: DB,
    splitFn?: SplitFn,
  ) {
    this.repo = new DraftRepository(db)
    this.importer = new ImportService(db, splitFn)
    this.knowledge = new KnowledgeService(db)
  }

  // ---- 草稿 CRUD ----

  create(input: CreateDraftInput): Draft {
    const content = input.content ?? ''
    if (content.trim().length === 0) throw new Error('草稿内容不能为空')
    return this.repo.create({ ...input, content })
  }

  list(status?: DraftStatus): Array<Draft & { label: string }> {
    return this.repo.findAll(status).map((d) => ({ ...d, label: deriveDraftLabel(d) }))
  }

  get(id: string): (Draft & { label: string }) | null {
    const d = this.repo.findById(id)
    return d ? { ...d, label: deriveDraftLabel(d) } : null
  }

  update(id: string, patch: UpdateDraftInput): Draft | null {
    if (patch.content !== undefined && patch.content.trim().length === 0) {
      throw new Error('草稿内容不能为空')
    }
    return this.repo.update(id, patch)
  }

  /** 归档 / 转回活动。 */
  setStatus(id: string, status: DraftStatus): Draft | null {
    return this.repo.setStatus(id, status)
  }

  archive(id: string): Draft | null {
    return this.repo.setStatus(id, 'archived')
  }

  unarchive(id: string): Draft | null {
    return this.repo.setStatus(id, 'active')
  }

  remove(id: string): boolean {
    return this.repo.delete(id)
  }

  countActive(): number {
    return this.repo.countActive()
  }

  // ---- 处理（AI 拆解入库）----

  /**
   * 处理草稿：把材料交给固定拆解管线 → 原子知识点树入库。
   * R13 新语义：处理成功即产出知识点，草稿自动归档（离开活动草稿区）。
   * 材料（content）保留，仍可从归档区转回活动再次处理。
   */
  async process(id: string, opts: DraftProcessOptions = {}): Promise<{
    draft: Draft
    result: DraftProcessResult
    import: ImportResult
  }> {
    const draft = this.repo.findById(id)
    if (!draft) throw new Error('草稿不存在')

    // 标题作为根节点提示：有 title 时作为 rootTitle 供拆解器参考
    const importResult = await this.importer.importText(draft.content, {
      parentId: opts.parentId ?? null,
      tagIds: opts.tagIds,
      rootTitle: draft.title.trim() || undefined,
      source: 'import',
      isOrphan: opts.isOrphan,
    })

    const updated = this.repo.markProcessed(id, {
      created: importResult.created,
      totalNodes: importResult.totalNodes,
      ids: importResult.ids,
      roots: importResult.roots.map((k) => ({ knowledge_id: k.knowledge_id, title: k.title })),
    })

    // R13：处理产出知识点后，草稿离开活动草稿区（归档）。
    const archived = updated ? (this.repo.setStatus(id, 'archived') ?? updated) : null

    return {
      draft: archived ?? draft,
      result: archived?.result as DraftProcessResult,
      import: importResult,
    }
  }

  // ---- 发布（草稿 → 知识点，R13）----

  /**
   * 发布草稿：把整篇草稿作为**单个**知识点入库。
   * - 与 process（AI 拆解成树）互补：publish 是「人工确认后直接落一个原子知识点」。
   * - parentId 省略/null → is_orphan=true，落暂存区，等用户后续归位。
   * - 发布成功即归档草稿（R13：发布后草稿变知识点，不再停留草稿区）。
   */
  publish(id: string, input: DraftPublishInput = {}): DraftPublishResult {
    const draft = this.repo.findById(id)
    if (!draft) throw new Error('草稿不存在')

    const title = (input.title?.trim() || draft.title.trim() || deriveDraftLabel(draft)).slice(0, 200)
    const asOrphan = (input.parentId ?? null) === null

    const knowledge = this.knowledge.create({
      title,
      content: draft.content,
      parent_id: asOrphan ? null : input.parentId,
      tag_ids: input.tagIds,
      knowledge_type: input.knowledgeType ?? 'fact',
      source: 'import',
      is_orphan: asOrphan ? true : undefined,
    })

    const updated = this.repo.setStatus(id, 'archived') ?? draft
    return { knowledge, draft: updated }
  }
}
