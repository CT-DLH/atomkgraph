// 卷的落库（R61）：把「一次导入的一批题」变成 `paper` + `paper_part` + 题的卷归属。
//
// 为什么单独成模块：题目有多个入口（`applyQuestions` 单批、`applyUnifiedPlan` 统一录入、
// 未来的表格导入），而「卷怎么建、大题怎么排、paper_order 怎么编」只应该有**一份**实现。
// 两份实现迟早会在「同一份材料导两次会不会建两张卷」「卷面顺序从几开始」上分叉，
// 而分叉的后果是卷面顺序错乱——用户看到的第一手信息就是错的。
//
// 三条约定（都来自用户明确要求 + 实测）：
//
// ① **卷只在录入时设置**。`identity_key` 由调用方给（卷组用 `groupSourceHash`、
//    单文件用文件 `content_hash`）。已有**已确认**的同 key 卷 → 复用（追加题），
//    绝不建副本——副本会立刻污染「2025 期末」的统计。
//
// ② **`paper_order` 由这里顺序生成，不由模型/调用方给**。
//    模型给顺序 = 每次跑都不一样 = 卷面顺序会漂。编法：
//    `part.sort_order * 10000 + 该 part 内序号`，序号**接在已有最大值之后**
//    （往已有卷补录时不会与前一批撞号）。
//
// ③ **失败不阻断落库**。建卷失败（如 identity_key 冲突）时题退回流散题池
//    （`paper_id=''`），而不是让整批题落不进去。题是主产物，卷是增值信息。

import type { DB } from '../db/connection.js'
import type { Paper, PaperKind, PaperPart } from '@atomkgraph/shared'
import { PaperRepository } from '../repositories/paper-repo.js'

/** 每个 part 的序号区间宽度。10000 足够一份卷里塞 9999 道题。 */
export const PART_ORDER_STRIDE = 10000

export interface PaperPlanOptions {
  db: DB
  /**
   * 幂等身份：同一份材料重复导入不产生第二张卷。
   *   · 卷组（试题 + 答案两份文件）：`groupSourceHash(各文件 content_hash)`
   *   · 单文件：该文件 `content_hash`
   *   · 省略 / 空串：**不建卷**（手工录入、临时粘贴）
   */
  identityKey?: string
  title?: string
  kind?: PaperKind
  year?: number | null
  term?: string
  subject?: string
  org?: string
  sourceFile?: string
  sourceHash?: string
  /**
   * 是否把卷标为「已确认」。
   * 默认 `true`（落库 = 人已经确认过这批题了）。
   * 导入预检路径应传 `false`，这样一次 dry-run 不会占住 identity_key
   * 让后续真导入「复用」一张空卷。
   */
  confirmed?: boolean
}

/** 落库时用的一份「卷上下文」：目标卷 + 各大题的目标 part_id。 */
export interface PaperContext {
  paper: Paper
  /** 大题标题 → part（按标题匹配，同名复用；新建的 sort_order 递增） */
  partByTitle: Map<string, PaperPart>
  /** 问题（建卷失败、标题缺失等），由调用方转成 warnings 展示 */
  warnings: string[]
}

export class PaperPlanner {
  private repo: PaperRepository

  constructor(private db: DB) {
    this.repo = new PaperRepository(db)
  }

  /**
   * 建（或复用）卷，并按需建大题。
   *
   * `partTitles` 是**按卷面顺序**给出的大题标题列表（来自 `exercise-sheet` 的
   * `ParsedSheet.groups`，它天然有序）。顺序即卷面顺序，不要重排。
   *
   * 不传 `identityKey` 或标题为空 → 返回 `null`（调用方据此走散题池）。
   * 这与「卷不设门槛」不冲突：门槛是**题数**，不是「有没有名字」——
   * 一份没名字的材料本来就不该冒充一张卷。
   */
  plan(opts: PaperPlanOptions, partTitles: string[] = []): PaperContext | null {
    const key = (opts.identityKey ?? '').trim()
    if (!key) return null
    const title = (opts.title ?? '').trim()
    if (!title) return null

    const warnings: string[] = []
    let paper: Paper | null = null

    // 复用已确认的同源卷（追加题）；否则新建
    const existing = this.repo.findByIdentityKey(key)
    if (existing) {
      paper = existing
    } else {
      // 同 key 但未确认的卷已存在：**不静默复用**（那会把题追加到一张可能被放弃的
      // 预检卷里），也不静默建第二张（identity_key 有唯一索引，会直接抛）。
      // 显式把那张卷提为已确认并复用——它是同一份材料，只是因为上次 dry-run 留下的。
      const pending = this.repo.findAllByIdentityKey(key).filter((p) => !p.confirmed)
      if (pending.length > 0) {
        const p = pending[0]!
        paper = this.repo.update(p.paper_id, {
          confirmed: true,
          ...(opts.title ? { title } : {}),
          ...(opts.year !== undefined ? { year: opts.year } : {}),
        })
        warnings.push(`复用了上次预检留下的未确认卷「${p.title}」并标记为已确认`)
      } else {
        paper = this.repo.create({
          title,
          identityKey: key,
          ...(opts.kind ? { kind: opts.kind } : {}),
          ...(opts.year !== undefined ? { year: opts.year } : {}),
          ...(opts.term ? { term: opts.term } : {}),
          ...(opts.subject ? { subject: opts.subject } : {}),
          ...(opts.org ? { org: opts.org } : {}),
          ...(opts.sourceFile ? { sourceFile: opts.sourceFile } : {}),
          ...(opts.sourceHash ? { sourceHash: opts.sourceHash } : {}),
          confirmed: opts.confirmed !== false,
        })
      }
    }
    // 三条分支都赋了值；显式兜底一次，避免 TS 的 null 收窄分析失效
    // （`update()` 理论上可能返回 null——虽然这里刚查过它一定存在）。
    if (!paper) {
      warnings.push('卷创建失败，本次题进散题池')
      return null
    }
    const target: Paper = paper

    // 大题：按给定顺序建/复用。`ensurePart` 同名幂等——往已有卷补录时不会叠重复大题。
    const partByTitle = new Map<string, PaperPart>()
    const existingParts = this.repo.findParts(target.paper_id)
    // 已有大题的 sort_order 起点：新大题接在它们后面（不抢占已有顺序）
    let nextSort = existingParts.reduce((m, p) => Math.max(m, p.sort_order), -1) + 1
    for (const t of partTitles) {
      const partTitle = t.trim()
      if (!partTitle) continue
      // 已在本次建过的直接跳过（同一标题出现两次时只建一个）
      if (partByTitle.has(partTitle)) continue
      const already = existingParts.find((p) => p.title === partTitle)
      if (already) {
        partByTitle.set(partTitle, already)
        continue
      }
      const created = this.repo.ensurePart({
        paperId: target.paper_id,
        title: partTitle,
        // sort_order 按传入顺序递增，接在已有大题之后
        sortOrder: nextSort++,
      })
      partByTitle.set(partTitle, created)
    }

    return { paper: target, partByTitle, warnings }
  }

  /**
   * 按**卷**分配卷内序号（全局递增，不按 part 分段重置）。
   *
   * ⚠️ 这里踩过一次：最初按 `(paper, part)` 各自查最大值再递增，结果
   * 「一、单项选择题」的第 1 题与「二、解答题」的第 1 题拿到**同一个**
   * `paper_order = 1`，卷面顺序整体错乱（实测 `[1,1,2,2]` 而不是 `[1,2,3,4]`）。
   * `paper_order` 是**全卷排序键**，必须全卷唯一递增——
   * 「按大题分段」这件事由一个 part 内部的相对顺序天然保证（同 part 的题
   * 按落库顺序拿到连续号），不需要在号码本身上分段。
   *
   * 起点 = 该卷现有的最大 `paper_order`，所以往已有卷补录时接在后面、不撞号。
   */
  makeOrderAllocator(paperId: string): () => number {
    let n = this.repo.maxPaperOrder(paperId)
    return () => {
      n++
      return n
    }
  }

  /** 卷内题数（供落库后汇报）。 */
  count(paperId: string): number {
    return this.repo.detail(paperId)?.question_count ?? 0
  }
}

/**
 * 把 `paper_order` 编成「大题序号 × 10000 + 大题内序号」的全局排序键。
 *
 * 为什么不用「卷内全局连续编号」：那样往卷中间插入一个大题时，
 * 后面所有题的编号都要重排（一条 UPDATE 动整卷）。用这个编法，
 * 每个大题占一段，插入只影响那个大题之后的大题段——而且不影响已有排序语义。
 */
export function makePaperOrder(partSortOrder: number, indexInPart: number): number {
  return partSortOrder * PART_ORDER_STRIDE + indexInPart
}
