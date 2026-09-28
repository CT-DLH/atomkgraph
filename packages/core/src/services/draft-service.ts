// 缓存区服务（R1）：暂存未处理材料 → 由固定 AI 统一拆解入库。
//
// 设计要点（依据 docs/13-功能需求.md R1）：
// - 固定模型 + 固定 prompt：直接复用 ImportService 的拆解管线（SPLIT prompt + 原子化规则），
//   调用方无需每次重述拆解规范。
// - 多学科：交给拆解器自行判断，一份草稿可拆出多个学科分支。
// - 挂载：不指定 parentId 时由 AI 根据内容派生顶级节点（顶级拆解树）。
// - 无审核环节：处理即入库；返回创建的 ids 供前端展示与后续撤销（走知识点删除接口）。
// - 归档区：处理后可归档；归档不删材料，可再转回活动或再次处理。

import type { Draft, DraftStatus, DraftProcessResult } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { DraftRepository, type CreateDraftInput, type UpdateDraftInput } from '../repositories/draft-repo.js'
import { ImportService, type SplitFn, type ImportResult } from './import-service.js'

export interface DraftProcessOptions {
  /** 挂到已有父节点下；省略则 AI 自行判断（顶级）。 */
  parentId?: string | null
  /** 标签，透传给所有新建节点。 */
  tagIds?: string[]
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

  constructor(
    db: DB,
    splitFn?: SplitFn,
  ) {
    this.repo = new DraftRepository(db)
    this.importer = new ImportService(db, splitFn)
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
   * 处理不消耗草稿（content 保留、状态不变），只有结果被记录，便于重复处理与追溯。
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
    })

    const updated = this.repo.markProcessed(id, {
      created: importResult.created,
      totalNodes: importResult.totalNodes,
      ids: importResult.ids,
      roots: importResult.roots.map((k) => ({ knowledge_id: k.knowledge_id, title: k.title })),
    })

    return {
      draft: updated ?? draft,
      result: updated?.result as DraftProcessResult,
      import: importResult,
    }
  }
}
