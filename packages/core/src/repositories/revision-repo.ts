// 知识点版本历史 Repository：knowledge_revision 表（计划书 5.7）
// 每次编辑前存一份知识点完整快照，支持追溯与回滚。

import type { Knowledge, KnowledgeRevision } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'

interface RevisionRow {
  revision_id: string
  knowledge_id: string
  snapshot: string
  change_note: string
  create_time: string
}

function rowToRevision(r: RevisionRow): KnowledgeRevision {
  return {
    revision_id: r.revision_id,
    knowledge_id: r.knowledge_id,
    snapshot: r.snapshot,
    change_note: r.change_note,
    create_time: r.create_time,
  }
}

export class RevisionRepository {
  constructor(private db: DB) {}

  /** 存一份知识点快照。 */
  create(knowledge: Knowledge, changeNote = ''): KnowledgeRevision {
    const revision: KnowledgeRevision = {
      revision_id: newId('rev'),
      knowledge_id: knowledge.knowledge_id,
      snapshot: JSON.stringify(knowledge),
      change_note: changeNote,
      create_time: nowIso(),
    }
    this.db
      .prepare(
        `INSERT INTO knowledge_revision (revision_id, knowledge_id, snapshot, change_note, create_time)
         VALUES (@revision_id, @knowledge_id, @snapshot, @change_note, @create_time)`,
      )
      .run(revision)
    return revision
  }

  /** 某知识点的全部版本，最近优先。 */
  findByKnowledge(knowledgeId: string): KnowledgeRevision[] {
    const rows = this.db
      .prepare('SELECT * FROM knowledge_revision WHERE knowledge_id = ? ORDER BY create_time DESC, rowid DESC')
      .all(knowledgeId) as RevisionRow[]
    return rows.map(rowToRevision)
  }

  findById(revisionId: string): KnowledgeRevision | null {
    const row = this.db
      .prepare('SELECT * FROM knowledge_revision WHERE revision_id = ?')
      .get(revisionId) as RevisionRow | undefined
    return row ? rowToRevision(row) : null
  }

  /** 快照解析回知识点对象。 */
  static parseSnapshot(revision: KnowledgeRevision): Knowledge {
    return JSON.parse(revision.snapshot) as Knowledge
  }

  countByKnowledge(knowledgeId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM knowledge_revision WHERE knowledge_id = ?')
      .get(knowledgeId) as { n: number }
    return row.n
  }
}
