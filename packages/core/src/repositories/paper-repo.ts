// 卷（paper）Repository（R61）。
//
// 卷是**整卷视角的容器**：一场考试 / 一本题集 / 一份作业。见 schema.ts 的 paper 表注释
// 与 `@atomkgraph/shared` 的 `Paper` / `PaperPart` 类型说明。
//
// 两个刻意的设计：
//   ① `identity_key` 幂等——同一份材料重复导入不产生第二张卷。**只有 confirmed=1 的卷
//      参与复用判断**：否则一次 dry-run 就会让后续导入「复用」一张没确认过的空卷。
//   ② 题数统计**按活关联口径**（`question_knowledge` JOIN 活知识点），
//      与题目视图的层级分类同源——两处口径不一致会让「卷里 12 题、点进去 10 题」。

import type { Paper, PaperKind, PaperPart, PaperWithStats } from '@atomkgraph/shared'
import { PAPER_KINDS, QUESTION_LIVE_CTE_SQL } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'
import { QuestionRepository } from './question-repo.js'

interface PaperRow {
  paper_id: string
  identity_key: string
  title: string
  kind: string
  year: number | null
  term: string
  subject: string
  org: string
  total_score: number
  duration_min: number
  source_file: string
  source_hash: string
  note: string
  confirmed: number
  create_time: string
  update_time: string
}

interface PaperPartRow {
  part_id: string
  paper_id: string
  title: string
  kind: string
  sort_order: number
  full_score: number
  instruction: string
  create_time: string
}

function rowToPaper(r: PaperRow): Paper {
  return {
    paper_id: r.paper_id,
    identity_key: r.identity_key ?? '',
    title: r.title,
    kind: (PAPER_KINDS as readonly string[]).includes(r.kind) ? (r.kind as PaperKind) : 'manual',
    year: r.year ?? null,
    term: r.term ?? '',
    subject: r.subject ?? '',
    org: r.org ?? '',
    total_score: r.total_score ?? 0,
    duration_min: r.duration_min ?? 0,
    source_file: r.source_file ?? '',
    source_hash: r.source_hash ?? '',
    note: r.note ?? '',
    // SQLite 没有布尔类型：0/1 → false/true
    confirmed: r.confirmed === 1,
    create_time: r.create_time,
    update_time: r.update_time,
  }
}

function rowToPart(r: PaperPartRow): PaperPart {
  return {
    part_id: r.part_id,
    paper_id: r.paper_id,
    title: r.title,
    kind: r.kind ?? 'other',
    sort_order: r.sort_order ?? 0,
    full_score: r.full_score ?? 0,
    instruction: r.instruction ?? '',
    create_time: r.create_time,
  }
}

export interface CreatePaperInput {
  title: string
  /** 幂等身份。省略 = 空串（手工建卷，不参与复用判断）。 */
  identityKey?: string
  kind?: PaperKind
  year?: number | null
  term?: string
  subject?: string
  org?: string
  totalScore?: number
  durationMin?: number
  sourceFile?: string
  sourceHash?: string
  note?: string
  /** 省略 = false（导入预检产物，尚未确认）。 */
  confirmed?: boolean
}

export interface UpdatePaperInput {
  title?: string
  kind?: PaperKind
  year?: number | null
  term?: string
  subject?: string
  org?: string
  totalScore?: number
  durationMin?: number
  note?: string
  /** 确认卷（预检产物 → 正式卷）。 */
  confirmed?: boolean
}

export interface CreatePaperPartInput {
  paperId: string
  title: string
  kind?: string
  sortOrder?: number
  fullScore?: number
  instruction?: string
}

export class PaperRepository {
  constructor(
    private db: DB,
    // 默认自建：attachQuestions 必须经 QuestionRepository.update 写，内部会留 revision
    // 快照；内联 UPDATE 会绕过版本历史 → 挂卷不可追溯、也回滚不回来。
    private questions: QuestionRepository = new QuestionRepository(db),
  ) {}

  create(input: CreatePaperInput): Paper {
    const now = nowIso()
    const entity: Paper = {
      paper_id: newId('pp'),
      identity_key: input.identityKey ?? '',
      title: input.title,
      kind: input.kind ?? 'exam',
      year: input.year ?? null,
      term: input.term ?? '',
      subject: input.subject ?? '',
      org: input.org ?? '',
      total_score: input.totalScore ?? 0,
      duration_min: input.durationMin ?? 0,
      source_file: input.sourceFile ?? '',
      source_hash: input.sourceHash ?? '',
      note: input.note ?? '',
      confirmed: input.confirmed === true,
      create_time: now,
      update_time: now,
    }
    this.db
      .prepare(
        `INSERT INTO paper (paper_id, identity_key, title, kind, year, term, subject, org,
           total_score, duration_min, source_file, source_hash, note, confirmed, create_time, update_time)
         VALUES (@paper_id, @identity_key, @title, @kind, @year, @term, @subject, @org,
           @total_score, @duration_min, @source_file, @source_hash, @note, @confirmed, @create_time, @update_time)`,
      )
      .run({ ...entity, confirmed: entity.confirmed ? 1 : 0 })
    return entity
  }

  /**
   * 按 `identity_key` 找**已确认**的卷（幂等复用用）。
   *
   * 只认 `confirmed = 1`：未确认的卷是导入预检产物，可能被用户放弃；
   * 让后续导入复用一张没确认过的空卷，会让「2025 期末」悄悄变成空壳。
   */
  findByIdentityKey(identityKey: string): Paper | null {
    if (!identityKey) return null
    const r = this.db
      .prepare('SELECT * FROM paper WHERE identity_key = ? AND confirmed = 1')
      .get(identityKey) as PaperRow | undefined
    return r ? rowToPaper(r) : null
  }

  /** 列出**全部**同 identity_key 的卷（含未确认），供预检展示「有一张待确认的卷」。 */
  findAllByIdentityKey(identityKey: string): Paper[] {
    if (!identityKey) return []
    const rows = this.db
      .prepare('SELECT * FROM paper WHERE identity_key = ? ORDER BY create_time')
      .all(identityKey) as PaperRow[]
    return rows.map(rowToPaper)
  }

  findById(id: string): Paper | null {
    const r = this.db.prepare('SELECT * FROM paper WHERE paper_id = ?').get(id) as PaperRow | undefined
    return r ? rowToPaper(r) : null
  }

  /**
   * 卷列表（带统计）。
   *
   * 排序：年份倒序（新的在前）→ 创建时间倒序。年份为 null 的排最后
   * （`year DESC` 在 SQLite 里 NULL 会排最前，所以显式用 `IS NULL` 分组）。
   */
  findAll(opts: { kind?: PaperKind; ids?: string[] } = {}): PaperWithStats[] {
    const where: string[] = []
    const params: unknown[] = []
    if (opts.kind) {
      where.push('kind = ?')
      params.push(opts.kind)
    }
    if (opts.ids?.length) {
      where.push(`paper_id IN (${opts.ids.map(() => '?').join(',')})`)
      params.push(...opts.ids)
    }
    const sql =
      `SELECT * FROM paper${where.length ? ` WHERE ${where.join(' AND ')}` : ''}` +
      ' ORDER BY (year IS NULL), year DESC, create_time DESC'
    const rows = this.db.prepare(sql).all(...params) as PaperRow[]
    return rows.map((r) => this.withStats(rowToPaper(r)))
  }

  /** 单卷详情（含大题与统计）。 */
  detail(id: string): PaperWithStats | null {
    const p = this.findById(id)
    return p ? this.withStats(p) : null
  }

  /** 给卷补上大题列表与题数统计（活关联口径）。 */
  private withStats(p: Paper): PaperWithStats {
    // 统计口径：**活关联数**（与题目视图的 tier 分类同源）。
    // 用 `QUESTION_LIVE_CTE_SQL` 而不是在这里手写一遍，保证两处永远一致。
    const stats = this.db
      .prepare(
        `WITH ${QUESTION_LIVE_CTE_SQL}
         SELECT COUNT(*) AS total,
                SUM(CASE WHEN COALESCE(live.n,0) = 1 THEN 1 ELSE 0 END) AS basic,
                SUM(CASE WHEN COALESCE(live.n,0) >= 2 THEN 1 ELSE 0 END) AS comp,
                SUM(CASE WHEN COALESCE(live.n,0) = 0 THEN 1 ELSE 0 END) AS unlinked
           FROM question q LEFT JOIN live ON live.question_id = q.question_id
          WHERE q.deleted_at IS NULL AND q.paper_id = ?`,
      )
      .get(p.paper_id) as {
      total: number
      basic: number | null
      comp: number | null
      unlinked: number | null
    }

    const partRows = this.db
      .prepare(
        `SELECT pp.*, (
           SELECT COUNT(*) FROM question q
            WHERE q.deleted_at IS NULL AND q.paper_part_id = pp.part_id
         ) AS question_count
           FROM paper_part pp WHERE pp.paper_id = ? ORDER BY pp.sort_order, pp.create_time`,
      )
      .all(p.paper_id) as Array<PaperPartRow & { question_count: number }>

    return {
      ...p,
      parts: partRows.map((r) => ({ ...rowToPart(r), question_count: r.question_count ?? 0 })),
      question_count: stats.total ?? 0,
      basic_count: stats.basic ?? 0,
      comprehensive_count: stats.comp ?? 0,
      unlinked_count: stats.unlinked ?? 0,
    }
  }

  update(id: string, patch: UpdatePaperInput): Paper | null {
    const cur = this.findById(id)
    if (!cur) return null
    const sets: string[] = ['update_time = ?']
    const vals: unknown[] = [nowIso()]
    const put = (col: string, v: unknown): void => {
      sets.push(`${col} = ?`)
      vals.push(v)
    }
    if (patch.title !== undefined) put('title', patch.title)
    if (patch.kind !== undefined) put('kind', patch.kind)
    if (patch.year !== undefined) put('year', patch.year)
    if (patch.term !== undefined) put('term', patch.term)
    if (patch.subject !== undefined) put('subject', patch.subject)
    if (patch.org !== undefined) put('org', patch.org)
    if (patch.totalScore !== undefined) put('total_score', patch.totalScore)
    if (patch.durationMin !== undefined) put('duration_min', patch.durationMin)
    if (patch.note !== undefined) put('note', patch.note)
    if (patch.confirmed !== undefined) put('confirmed', patch.confirmed ? 1 : 0)
    vals.push(id)
    this.db.prepare(`UPDATE paper SET ${sets.join(', ')} WHERE paper_id = ?`).run(...vals)
    return this.findById(id)
  }

  /**
   * 删卷。
   *
   * **不删除题**——题是独立实体，卷只是归属。删卷时把题退回散题池
   * （`paper_id = ''`），与 knowledge 软删时「子节点上提」同一个思路：
   * 不留孤儿，也不误删内容。
   *
   * 返回退回散题池的题数，让调用方看得见影响面。
   */
  remove(id: string): { removed: boolean; detached_questions: number } {
    const cur = this.findById(id)
    if (!cur) return { removed: false, detached_questions: 0 }
    const run = this.db.transaction(() => {
      const n = this.db
        .prepare(
          "UPDATE question SET paper_id = '', paper_part_id = '', paper_order = 0, update_time = ? WHERE paper_id = ?",
        )
        .run(nowIso(), id).changes
      this.db.prepare('DELETE FROM paper_part WHERE paper_id = ?').run(id)
      this.db.prepare('DELETE FROM paper WHERE paper_id = ?').run(id)
      return n
    })
    return { removed: true, detached_questions: run() }
  }

  // ---- 大题 ----

  createPart(input: CreatePaperPartInput): PaperPart {
    const entity: PaperPart = {
      part_id: newId('pt'),
      paper_id: input.paperId,
      title: input.title,
      kind: input.kind ?? 'other',
      sort_order: input.sortOrder ?? 0,
      full_score: input.fullScore ?? 0,
      instruction: input.instruction ?? '',
      create_time: nowIso(),
    }
    this.db
      .prepare(
        `INSERT INTO paper_part (part_id, paper_id, title, kind, sort_order, full_score, instruction, create_time)
         VALUES (@part_id, @paper_id, @title, @kind, @sort_order, @full_score, @instruction, @create_time)`,
      )
      .run(entity)
    return entity
  }

  /**
   * 找（或建）某卷下的一个大题。
   *
   * 幂等键是 `(paper_id, title)`——同一份材料重导时，「一、单项选择题」应当
   * 复用已有的那一行，而不是每次新建一个同名大题（否则卷详情里会叠出
   * 「一、单项选择题」×3）。标题比较用**原样字符串**：题头是排版事实，
   * 做归一（去空格/去标点）会让「一、单项选择题」与「一.单项选择题」被当成同一个，
   * 而它们可能是两份不同材料的写法。
   */
  ensurePart(input: CreatePaperPartInput): PaperPart {
    const found = this.db
      .prepare('SELECT * FROM paper_part WHERE paper_id = ? AND title = ?')
      .get(input.paperId, input.title) as PaperPartRow | undefined
    if (found) return rowToPart(found)
    return this.createPart(input)
  }

  findParts(paperId: string): PaperPart[] {
    const rows = this.db
      .prepare('SELECT * FROM paper_part WHERE paper_id = ? ORDER BY sort_order, create_time')
      .all(paperId) as PaperPartRow[]
    return rows.map(rowToPart)
  }

  findPart(partId: string): PaperPart | null {
    const r = this.db.prepare('SELECT * FROM paper_part WHERE part_id = ?').get(partId) as
      | PaperPartRow
      | undefined
    return r ? rowToPart(r) : null
  }

  /**
   * 某卷现有的最大 `paper_order`（全卷，**不按 part**）。
   *
   * 往已有卷补录时，新题的 `paper_order` 必须接在全卷最大值之后，否则会与已有题撞号。
   * `PaperPlanner.makeOrderAllocator` 用它当起点。
   */
  maxPaperOrder(paperId: string): number {
    const r = this.db
      .prepare('SELECT MAX(paper_order) AS m FROM question WHERE paper_id = ?')
      .get(paperId) as { m: number | null }
    return r.m ?? 0
  }

  /**
   * 批量挂卷 / 退卷。
   *
   * **必须经 `questions.update()` 写**：只有那条路径会存 revision 快照，`GET
   * /api/questions/:id/revisions` 与 `rollback` 才看得见「把题挂到这张卷」这一步。
   * 内联 UPDATE 能写成功，但挂卷变成不可追溯、也回滚不回来的操作。
   *
   * `paper_order` 是**全卷**连续递增的排序键（不按大题分段）：按 part 查最大值会让
   * 两个大题都从 1 开始，卷面顺序错乱。顺序取**入参顺序**（不排序）——卷面顺序就是
   * 调用方给的顺序。
   *
   * `missing` 里是库里查不到的 id，不能因为它们中断整批（调用方要知道哪几道没挂上）。
   */
  attachQuestions(
    paperId: string,
    partId: string,
    ids: string[],
    opts: { detach?: boolean } = {},
  ): { attached: number; missing: string[] } {
    const missing: string[] = []
    let attached = 0
    let order = opts.detach ? 0 : this.maxPaperOrder(paperId)
    const run = this.db.transaction(() => {
      for (const qid of ids) {
        if (!this.questions.findById(qid)) {
          missing.push(qid)
          continue
        }
        if (opts.detach) {
          this.questions.update(qid, { paper_id: '', paper_part_id: '', paper_no: '', paper_order: 0 })
        } else {
          order++
          this.questions.update(qid, {
            paper_id: paperId,
            paper_part_id: partId,
            paper_no: String(order),
            paper_order: order,
          })
        }
        attached++
      }
    })
    run()
    return { attached, missing }
  }

  /** 库里是否已有卷（用于「录入时是否要自动建卷」的判断与前端空态）。 */
  count(): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM paper').get() as { n: number }
    return r.n
  }
}
