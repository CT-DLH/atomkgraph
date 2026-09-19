// 标签 Repository：tag 表（分层标签树，计划书 5.3）
// 标签树与知识点 parent_id 层级并行，共同支撑世界地图式组织。

import type { Tag } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'

interface TagRow {
  tag_id: string
  name: string
  parent_tag_id: string | null
  description: string
  sort_order: number
  create_time: string
  update_time: string
}

function rowToTag(r: TagRow): Tag {
  return {
    tag_id: r.tag_id,
    name: r.name,
    parent_tag_id: r.parent_tag_id,
    description: r.description,
  }
}

export interface CreateTagInput {
  name: string
  parent_tag_id?: string | null
  description?: string
  sort_order?: number
}

export type UpdateTagInput = Partial<Pick<Tag, 'name' | 'parent_tag_id' | 'description'>>

export class TagRepository {
  constructor(private db: DB) {}

  create(input: CreateTagInput): Tag {
    const now = nowIso()
    const tag: Tag = {
      tag_id: newId('tag'),
      name: input.name,
      parent_tag_id: input.parent_tag_id ?? null,
      description: input.description ?? '',
    }
    this.db
      .prepare(
        `INSERT INTO tag (tag_id, name, parent_tag_id, description, sort_order, create_time, update_time)
         VALUES (@tag_id, @name, @parent_tag_id, @description, @sort_order, @create_time, @update_time)`,
      )
      .run({
        ...tag,
        sort_order: input.sort_order ?? 0,
        create_time: now,
        update_time: now,
      })
    return tag
  }

  findById(id: string): Tag | null {
    const row = this.db.prepare('SELECT * FROM tag WHERE tag_id = ?').get(id) as TagRow | undefined
    return row ? rowToTag(row) : null
  }

  /** 按名称精确查找（导入去重用）。 */
  findByName(name: string, parentId: string | null): Tag | null {
    const row = (
      parentId === null
        ? this.db.prepare('SELECT * FROM tag WHERE name = ? AND parent_tag_id IS NULL').get(name)
        : this.db.prepare('SELECT * FROM tag WHERE name = ? AND parent_tag_id = ?').get(name, parentId)
    ) as TagRow | undefined
    return row ? rowToTag(row) : null
  }

  findChildren(parentId: string | null): Tag[] {
    const rows = (
      parentId === null
        ? this.db.prepare('SELECT * FROM tag WHERE parent_tag_id IS NULL ORDER BY sort_order, name').all()
        : this.db.prepare('SELECT * FROM tag WHERE parent_tag_id = ? ORDER BY sort_order, name').all(parentId)
    ) as TagRow[]
    return rows.map(rowToTag)
  }

  findAll(): Tag[] {
    const rows = this.db.prepare('SELECT * FROM tag ORDER BY sort_order, name').all() as TagRow[]
    return rows.map(rowToTag)
  }

  /** 从某标签向上回溯到根的完整路径（用于世界地图面包屑）。 */
  findAncestors(id: string): Tag[] {
    const path: Tag[] = []
    let cur = this.findById(id)
    const guard = new Set<string>()
    while (cur && !guard.has(cur.tag_id)) {
      guard.add(cur.tag_id)
      path.unshift(cur)
      cur = cur.parent_tag_id ? this.findById(cur.parent_tag_id) : null
    }
    return path
  }

  update(id: string, patch: UpdateTagInput): Tag | null {
    const current = this.findById(id)
    if (!current) return null
    const merged = { ...current, ...patch }
    this.db
      .prepare(
        `UPDATE tag SET name = @name, parent_tag_id = @parent_tag_id, description = @description, update_time = @update_time
         WHERE tag_id = @tag_id`,
      )
      .run({
        tag_id: id,
        name: merged.name,
        parent_tag_id: merged.parent_tag_id,
        description: merged.description,
        update_time: nowIso(),
      })
    return this.findById(id)
  }

  /** 硬删除标签；其直接子标签上提为顶级，避免悬挂引用。 */
  delete(id: string): boolean {
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE tag SET parent_tag_id = NULL WHERE parent_tag_id = ?').run(id)
      return this.db.prepare('DELETE FROM tag WHERE tag_id = ?').run(id).changes > 0
    })
    return tx()
  }
}
