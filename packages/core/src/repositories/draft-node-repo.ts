// 草稿节点 Repository（R49）：draft_node 表。
// 职责：一篇草稿拆出的候选知识点，逐条持久化定位结果与状态。
// 只做持久化，定位/比对在 DraftLocateService。

import type {
  DraftContentPolicy,
  DraftNode,
  DraftNodeAction,
  DraftNodeEvidence,
  DraftNodeStatus,
} from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'

interface DraftNodeRow {
  node_id: string
  draft_id: string
  seq: number
  title: string
  content: string
  action: string
  target_id: string | null
  parent_id: string | null
  content_policy: string
  reason: string
  evidence_json: string
  status: string
  create_time: string
  update_time: string
}

function parseEvidence(raw: string): DraftNodeEvidence {
  if (!raw || raw === '{}') return {}
  try {
    const v = JSON.parse(raw) as DraftNodeEvidence
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

function asAction(v: string): DraftNodeAction {
  return v === 'update' || v === 'link' || v === 'skip' ? v : 'create'
}

function asPolicy(v: string): DraftContentPolicy {
  return v === 'replace' || v === 'append' || v === 'merge' ? v : 'skip'
}

function asStatus(v: string): DraftNodeStatus {
  return v === 'located' || v === 'applied' || v === 'rejected' ? v : 'pending'
}

function rowToNode(r: DraftNodeRow): DraftNode {
  return {
    node_id: r.node_id,
    draft_id: r.draft_id,
    seq: r.seq,
    title: r.title,
    content: r.content,
    action: asAction(r.action),
    target_id: r.target_id,
    parent_id: r.parent_id,
    content_policy: asPolicy(r.content_policy),
    reason: r.reason,
    evidence: parseEvidence(r.evidence_json),
    status: asStatus(r.status),
    create_time: r.create_time,
    update_time: r.update_time,
  }
}

/** 新建候选：只给标题/正文，定位结果留空。 */
export interface CreateDraftNodeInput {
  title: string
  content?: string
  seq?: number
}

export type UpdateDraftNodeInput = Partial<
  Pick<
    DraftNode,
    'title' | 'content' | 'action' | 'target_id' | 'parent_id' | 'content_policy' | 'reason' | 'status'
  >
> & { evidence?: DraftNodeEvidence }

export class DraftNodeRepository {
  constructor(private db: DB) {}

  /** 批量写入（同一草稿内按 seq 顺序；seq 缺省时接在现有最大值之后）。 */
  createMany(draftId: string, items: CreateDraftNodeInput[]): DraftNode[] {
    const now = nowIso()
    const base = this.maxSeq(draftId)
    const insert = this.db.prepare(
      `INSERT INTO draft_node
         (node_id, draft_id, seq, title, content, action, target_id, parent_id,
          content_policy, reason, evidence_json, status, create_time, update_time)
       VALUES
         (@node_id, @draft_id, @seq, @title, @content, 'create', NULL, NULL,
          'skip', '', '{}', 'pending', @create_time, @update_time)`,
    )
    const ids: string[] = []
    const tx = this.db.transaction(() => {
      items.forEach((it, i) => {
        const id = newId('dn')
        ids.push(id)
        insert.run({
          node_id: id,
          draft_id: draftId,
          seq: it.seq ?? base + i + 1,
          title: it.title,
          content: it.content ?? '',
          create_time: now,
          update_time: now,
        })
      })
    })
    tx()
    return ids.map((id) => this.findById(id)).filter((n): n is DraftNode => n !== null)
  }

  findById(nodeId: string): DraftNode | null {
    const r = this.db.prepare('SELECT * FROM draft_node WHERE node_id = ?').get(nodeId) as
      | DraftNodeRow
      | undefined
    return r ? rowToNode(r) : null
  }

  findByDraft(draftId: string, status?: DraftNodeStatus): DraftNode[] {
    const rows = (
      status
        ? this.db
            .prepare('SELECT * FROM draft_node WHERE draft_id = ? AND status = ? ORDER BY seq, rowid')
            .all(draftId, status)
        : this.db.prepare('SELECT * FROM draft_node WHERE draft_id = ? ORDER BY seq, rowid').all(draftId)
    ) as DraftNodeRow[]
    return rows.map(rowToNode)
  }

  /** 某草稿最近一次的落库批次（判断「这条草稿是不是已经用过」）。 */
  maxSeq(draftId: string): number {
    const r = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM draft_node WHERE draft_id = ?')
      .get(draftId) as { n: number }
    return r.n
  }

  update(nodeId: string, patch: UpdateDraftNodeInput): DraftNode | null {
    const cur = this.findById(nodeId)
    if (!cur) return null
    const merged = { ...cur, ...patch }
    const evidence = patch.evidence !== undefined ? patch.evidence : cur.evidence
    this.db
      .prepare(
        `UPDATE draft_node SET
           title = @title, content = @content, action = @action, target_id = @target_id,
           parent_id = @parent_id, content_policy = @content_policy, reason = @reason,
           evidence_json = @evidence_json, status = @status, update_time = @update_time
         WHERE node_id = @node_id`,
      )
      .run({
        node_id: nodeId,
        title: merged.title,
        content: merged.content,
        action: merged.action,
        target_id: merged.target_id,
        parent_id: merged.parent_id,
        content_policy: merged.content_policy,
        reason: merged.reason,
        evidence_json: JSON.stringify(evidence ?? {}),
        status: merged.status,
        update_time: nowIso(),
      })
    return this.findById(nodeId)
  }

  /**
   * 只删**还没定位**的候选（重跑抽取用）。
   *
   * 已 located/applied 的不动：定位过一次的结果比重新抽更可信，
   * 而且 applied 的已经写进库里，删了就对不上了。要连它们一起清，用 deleteByDraft。
   */
  deletePending(draftId: string): number {
    return this.db
      .prepare("DELETE FROM draft_node WHERE draft_id = ? AND status = 'pending'")
      .run(draftId).changes
  }

  /** 连落库记录一起删（草稿作废时用；applied 的节点本身不会被删）。 */
  deleteByDraft(draftId: string): number {
    return this.db.prepare('DELETE FROM draft_node WHERE draft_id = ?').run(draftId).changes
  }

  /**
   * 把已定位的重置回待定位（改了召回/prompt 之后重跑用）。
   *
   * 不动 applied：那些已经写进库里，重置了也不会撤销，只会让下一次 apply 重复建一遍。
   */
  resetLocated(draftId: string): number {
    return this.db
      .prepare("UPDATE draft_node SET status = 'pending', update_time = ? WHERE draft_id = ? AND status = 'located'")
      .run(nowIso(), draftId).changes
  }

  countByDraft(draftId: string): Record<DraftNodeStatus, number> {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS n FROM draft_node WHERE draft_id = ? GROUP BY status')
      .all(draftId) as Array<{ status: string; n: number }>
    const out: Record<DraftNodeStatus, number> = { pending: 0, located: 0, applied: 0, rejected: 0 }
    for (const r of rows) out[asStatus(r.status)] = r.n
    return out
  }
}
