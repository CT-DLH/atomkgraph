// 变式题族（R61-P5）。
//
// ## 为什么需要它
//
// 用户的原始诉求是「有些题目还有变式题，应当被整合在一起」。现状是：
// `question.variant_of` 字段在 v19（R39）就建好了，但实测**全库 0 条**——
// 它只在导入时 `dedupe.ts` 判定为 `variant` 才写，而历史数据都是手工/脚本录入的，
// 从没走过那条路径。同时 **5 道题的 `source_detail` 里明确写着「自编变式·…」**——
// 也就是说人脑里早有变式概念，只是数据库不知道。
//
// ## 聚合的目标不只是「展示」
//
// 是「练迁移不练记忆」：同一道题抽三遍，测出来的是记忆力。所以族信息要能
// 影响**出题**（同族只抽一道），而不只是一个展示用的折叠组。
//
// ## 三段式（成本递增，可分别执行）
//
// | 段 | 做法 | 成本 | 覆盖 |
// |---|---|---|---|
// | ① 源文本反填 | 从 `source_detail` 抽「变式N / 改编自」→ 关联到同 key 的原题 | 零 | 那 5 道 |
// | ② 骨架召回 | `content_skeleton` 前缀相同 → **候选**（不判定） | 零 | 一批候选对 |
// | ③ 模型判定 | 复用 `dedupe.ts` 的四态 | 每题 1 次调用 | 更全 |
//
// ② 只召回不判定是刻意的：`dedupe.ts` 的注释已写明实测结论——**该判重的
// 比不该判重的距离还远**，单阈值必然两边都误判。候选必须交模型或人。
//
// ## 族的方向：单向，指向「原题」
//
// `variant_of` 语义是「我是从谁变出来的」（apply.ts 里 `variant` 判决时写入）。
// 所以族 = 「一个根 + 它的直接变式」。**刻意不做多级链**
// （A←B←C 时 C 的根是 B 还是 A 说不清）：族是给人看「这几道是同一族的」，
// 多级链会让「哪些题要一起练」变得含糊。

import type { DB } from '../db/connection.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { questionSkeleton } from '../question-normalize.js'

/** 一个题族：根题 + 它的变式。 */
export interface VariantFamily {
  /** 根题（`variant_of` 为空的那道） */
  root_id: string
  root_title: string
  /** 变式（直接指向根的题），按录入时间 */
  variants: Array<{
    question_id: string
    title: string
    /** 变式来源：`source_detail` 反填 = 'source_text'，模型判定 = 'ai'，人工 = 'manual' */
    via: VariantVia
    /** 该题当前的 variant_of（用于判断是否需要更新） */
    variant_of: string
  }>
  /** 族内题数（含根） */
  size: number
}

export type VariantVia = 'source_text' | 'skeleton' | 'ai' | 'manual' | 'unknown'

/** 反填结果。 */
export interface BackfillResult {
  /** 扫过的题数 */
  scanned: number
  /** 找到的变式（source_detail 里带变式标记的题） */
  detected: number
  /** 真正建立了关联的（原来 variant_of 为空的） */
  linked: number
  /** 已是变式、跳过 */
  already: number
  /** 找到标记但找不到可关联的原题（原题不在库里） */
  unresolved: Array<{ question_id: string; source_detail: string; reason: string }>
  apply: boolean
  details: Array<{ question_id: string; root_id: string; via: VariantVia; note: string }>
}

/**
 * `source_detail` 里的变式标记（**两级**）。
 *
 * 实测存在的形态（扫全库 219 条 source_detail）：
 *   · `自编变式·对应《伸缩变换与裂项放缩》变式1` / `变式2` / `变式3`
 *   · `自编变式·对应《伸缩变换和裂项放缩》变式1的推广`
 *   · `自编变式·针对《多中值点问题》构造法边界的反向训练`
 *   · `经典积分不等式变体（用于巩固分段放缩法）`
 *
 * 判据分两级，因为这两类词的**误判风险不同**：
 *
 * | 级别 | 词 | 条件 |
 * |---|---|---|
 * | 强 | 变式 / 变体 / 改编 / 仿照 / 仿题 | 出现即可 |
 * | 弱 | 推广 | 必须同时有强词，或带《书名号》引用 |
 *
 * 为什么「推广」要弱化：它是个常用动词，可能出现在任意自由文本里
 * （`source_detail` 是用户可编辑字段，有人会把题干描述粘进来）。
 * 实测真库那条例外（`变式1的推广`）本来就带强词，所以弱化它**不丢召回**。
 *
 * 另有一道**结构性**防线在 `backfillVariants` 里：必须**骨架前缀相同**才算同族。
 * 词表判据只负责「这题声称自己是派生题」，骨架判据才负责「派生于谁」。
 */
const STRONG_MARK_RE = /(变式|变体|改编|仿照|仿题)/
/** 弱标记：`推广`。需另有强标记或《书名号》引用才作数。 */
const WEAK_MARK_RE = /推广/
/** 《书名号》里的题组名（可能带「的推广」等后缀） */
const BOOK_TITLE_RE = /《([^》]+)》/
/** 变式序号（`变式1` / `变式 2`） */
const VARIANT_NO_RE = /变式\s*(\d+)/

/** 从 `source_detail` 解析变式信息。解析不出返回 null。 */
export function parseVariantSource(sourceDetail: string): {
  /** 题组名（《…》里的内容），可能为空 */
  groupName: string
  /** 变式序号，可能为 null */
  variantNo: number | null
} | null {
  const sd = (sourceDetail ?? '').trim()
  if (!sd) return null
  const book = sd.match(BOOK_TITLE_RE)
  const strong = STRONG_MARK_RE.test(sd)
  // 弱标记（推广）单独出现不算——见上方表格
  const weakOk = WEAK_MARK_RE.test(sd) && (strong || book !== null)
  if (!strong && !weakOk) return null
  const no = sd.match(VARIANT_NO_RE)
  return {
    groupName: book?.[1]?.trim() ?? '',
    variantNo: no?.[1] ? Number(no[1]) : null,
  }
}

/**
 * 变式反填：把 `source_detail` 里写着「变式」的题关联到它们的原题。
 *
 * **默认干跑**（`apply` 省略/false）：只算出「会关联谁到谁」，不写库。
 * 写库会改 `variant_of`，而这是人也能编辑的字段——先看一遍。
 *
 * 找原题的策略（按可靠性）：
 *   ① 同 `source_detail` 前缀（去掉「变式N」那段）相同的**非变式**题
 *      —— 实测 `自编变式·对应《伸缩变换与裂项放缩》变式1` 与
 *      `…变式2` 共享 `自编变式·对应《伸缩变换与裂项放缩》`，
 *      但**这两道都是变式**，没有「原题」在库里。这时见 ②。
 *   ② 骨架前缀相同的题里，`variant_of` 为空的、且**序号最小**的那道当根
 *      —— 序号最小 = 「变式1」→ 它最接近原题。若连变式1都没有，
 *      就取录入最早的那道。
 *   ③ 都没有 → 记进 `unresolved`（**不硬凑**：宁可留着让人工处理，
 *      也不要把一个不相干的题认成原题）。
 */
export function backfillVariants(
  db: DB,
  opts: { apply?: boolean; questionIds?: string[] } = {},
): BackfillResult {
  const repo = new QuestionRepository(db)
  const where = ["q.deleted_at IS NULL", "q.source_detail <> ''"]
  const params: unknown[] = []
  if (opts.questionIds?.length) {
    where.push(`q.question_id IN (${opts.questionIds.map(() => '?').join(',')})`)
    params.push(...opts.questionIds)
  }
  const rows = db
    .prepare(
      `SELECT q.question_id, q.source_detail, q.content, q.content_skeleton, q.variant_of, q.create_time
         FROM question q WHERE ${where.join(' AND ')} ORDER BY q.create_time`,
    )
    .all(...params) as Array<{
    question_id: string
    source_detail: string
    content: string
    content_skeleton: string
    variant_of: string
    create_time: string
  }>

  const details: BackfillResult['details'] = []
  const unresolved: BackfillResult['unresolved'] = []
  let detected = 0
  let already = 0
  let linked = 0

  /** 已解析出变式信息的题：id → { groupName, variantNo, skeleton } */
  const variantRows: Array<{
    id: string
    groupName: string
    variantNo: number | null
    skeleton: string
    source_detail: string
  }> = []
  /** 非变式题（候选原题池）：按骨架前缀索引 */
  const rootPool = new Map<string, Array<{ id: string; create_time: string }>>()

  for (const r of rows) {
    const parsed = parseVariantSource(r.source_detail)
    const skeleton = r.content_skeleton || questionSkeleton(r.content)
    if (parsed) {
      detected++
      if (r.variant_of) {
        already++
        continue
      }
      variantRows.push({
        id: r.question_id,
        groupName: parsed.groupName,
        variantNo: parsed.variantNo,
        skeleton,
        source_detail: r.source_detail,
      })
    } else {
      const prefix = skeleton.slice(0, SKELETON_PREFIX)
      if (!prefix) continue
      const list = rootPool.get(prefix) ?? []
      list.push({ id: r.question_id, create_time: r.create_time })
      rootPool.set(prefix, list)
    }
  }

  // 按骨架前缀把变式分桶，同一桶内互相找根
  const byPrefix = new Map<string, typeof variantRows>()
  for (const v of variantRows) {
    const prefix = v.skeleton.slice(0, SKELETON_PREFIX)
    const list = byPrefix.get(prefix) ?? []
    list.push(v)
    byPrefix.set(prefix, list)
  }

  const run = (): void => {
    const upd = db.prepare('UPDATE question SET variant_of = ?, update_time = ? WHERE question_id = ?')
    const now = new Date().toISOString()
    for (const [prefix, group] of byPrefix) {
      // ① 优先从**非变式题池**里找同前缀的（那才是真正的「原题」）
      const roots = rootPool.get(prefix) ?? []
      // 根的选择：录入最早的（`ORDER BY create_time` 已保证，Pool 是按时间 push 的）
      const rootFromPool = roots[0]?.id

      // ② 池里没有，就从**同组变式**里挑一道当根：
      //    变式序号最小的那道（`变式1` 最接近原题）；序号都为空时取录入最早的。
      let resolvedRoot = rootFromPool
      let via: VariantVia = 'source_text'
      let note = ''
      if (!resolvedRoot) {
        const sorted = [...group].sort((a, b) => {
          const na = a.variantNo ?? Number.MAX_SAFE_INTEGER
          const nb = b.variantNo ?? Number.MAX_SAFE_INTEGER
          return na - nb || a.id.localeCompare(b.id)
        })
        resolvedRoot = sorted[0]?.id
        via = 'skeleton'
        note = '库里没有非变式的原题，取同组中变式序号最小的一道当根'
      }
      for (const v of group) {
        if (v.id === resolvedRoot) continue
        if (!resolvedRoot) {
          unresolved.push({
            question_id: v.id,
            source_detail: v.source_detail,
            reason: '既没有同前缀的原题，也没能在同组内挑出根',
          })
          continue
        }
        details.push({
          question_id: v.id,
          root_id: resolvedRoot,
          via,
          note: note || `同前缀原题 ${resolvedRoot}`,
        })
        linked++
        if (opts.apply === true) upd.run(resolvedRoot, now, v.id)
      }
    }

    // 单道变式（同前缀只有它自己，且池里也没有原题）→ 明确记 unresolved
    for (const [prefix, group] of byPrefix) {
      if (group.length !== 1) continue
      if ((rootPool.get(prefix) ?? []).length > 0) continue
      const v = group[0]!
      if (!unresolved.some((u) => u.question_id === v.id)) {
        unresolved.push({
          question_id: v.id,
          source_detail: v.source_detail,
          reason: 'source_detail 标了变式，但同前缀下找不到原题',
        })
      }
    }
  }

  if (opts.apply === true) db.transaction(run)()
  else run()

  return {
    scanned: rows.length,
    detected,
    linked: opts.apply === true ? linked : details.length,
    already,
    unresolved,
    apply: opts.apply === true,
    details,
  }
}

/** 骨架前缀长度。与 `dedupe.ts` 的 `SKELETON_PREFIX` 保持一致口径。 */
const SKELETON_PREFIX = 24

/**
 * 列出所有题族（根 + 变式）。
 *
 * 返回**至少 2 道题**的族（`size >= 2`）——单题不构成族。
 * `roots` 可选：只看以这些题为根的族。
 */
export function listVariantFamilies(
  db: DB,
  opts: { rootIds?: string[] } = {},
): VariantFamily[] {
  const where = ["q.deleted_at IS NULL", "q.variant_of <> ''"]
  const params: unknown[] = []
  if (opts.rootIds?.length) {
    where.push(`q.variant_of IN (${opts.rootIds.map(() => '?').join(',')})`)
    params.push(...opts.rootIds)
  }
  const variants = db
    .prepare(
      `SELECT q.question_id, q.variant_of, q.source_detail, q.create_time, q.content
         FROM question q WHERE ${where.join(' AND ')} ORDER BY q.create_time`,
    )
    .all(...params) as Array<{
    question_id: string
    variant_of: string
    source_detail: string
    create_time: string
    content: string
  }>

  const byRoot = new Map<string, VariantFamily['variants']>()
  for (const v of variants) {
    // 根可能已被软删：仍然列出（族成员是独立题，不该跟着消失），
    // 但根的标题会取不到 → 下面用占位并标出来。
    const list = byRoot.get(v.variant_of) ?? []
    list.push({
      question_id: v.question_id,
      title: firstLine(v.content),
      via: viaOf(v.source_detail),
      variant_of: v.variant_of,
    })
    byRoot.set(v.variant_of, list)
  }

  const titleStmt = db.prepare(
    'SELECT content, deleted_at FROM question WHERE question_id = ?',
  )
  const out: VariantFamily[] = []
  for (const [rootId, list] of byRoot) {
    const rootRow = titleStmt.get(rootId) as { content: string; deleted_at: string | null } | undefined
    out.push({
      root_id: rootId,
      root_title: rootRow
        ? rootRow.deleted_at
          ? `${firstLine(rootRow.content)}（原题已删除）`
          : firstLine(rootRow.content)
        : '（原题不存在）',
      variants: list,
      size: list.length + 1,
    })
  }
  // 族大的在前（更值得看），同龄按根 id 稳定排序
  return out.sort((a, b) => b.size - a.size || a.root_id.localeCompare(b.root_id))
}

/** 从 `source_detail` 推断这条变式关联是怎么来的（供 UI 显示来源徽标）。 */
export function viaOf(sourceDetail: string): VariantVia {
  const parsed = parseVariantSource(sourceDetail)
  if (parsed) return 'source_text'
  return 'unknown'
}

/** 题干首行，截断（族列表里只用于识别）。 */
function firstLine(content: string): string {
  const line = (content ?? '').split('\n').find((l) => l.trim())?.trim() ?? ''
  return line.length > 48 ? `${line.slice(0, 48)}…` : line
}

/**
 * 出题时的族去重：同一族只保留**一道**。
 *
 * 这是「整合变式」的最终目的——练迁移不练记忆。同一道题抽三遍，
 * 测出来的是记忆力。
 *
 * `keepRoot`（默认 true）决定留谁：
 *   · true  → 留**根**（原题）。做练习时先看到原题更自然。
 *   · false → 留**变式**（若有）。想练迁移时用——变式才是「没见过的那道」。
 *
 * ## 实现：先算出「保留名单」，再按输入顺序过滤
 *
 * 关键是把两件事分开：
 *   ① **族 id**（`familyKey`）——变式归到它的根；根归到自己。
 *   ② **每族选谁**——按 `keepRoot` 在该族的候选里挑一道。
 * 最后按**输入顺序**输出被选中的那些。这样「与输入顺序无关」是结构性保证，
 * 不是靠两遍循环碰对的（我第一版用两遍 + 两个 Set 互相让位，写成了一团，
 * 而且 `keepRoot:false` 时算错数量）。
 *
 * 族内没有任何候选在批次里时不会发生：`familyKey` 只由批次内的题算出。
 * 根不在批次、只有变式在 → 该族的候选就是那些变式，仍会留一道
 * （**不把整族丢光**，那比不去重更糟）。
 */
export function dedupeFamilies<T extends { question_id: string; variant_of?: string }>(
  questions: T[],
  opts: { keepRoot?: boolean } = {},
): T[] {
  const keepRoot = opts.keepRoot !== false
  /**
   * 族 id：变式归到它的根；根归到自己。
   *
   * ⚠️ 用 **根 id** 而不是「变式的 variant_of」去重，是为了让
   * 「根在批次里 + 根不在批次里」两种情形走同一条逻辑。
   * 但要注意：若根的 id 恰好等于另一道无关题的 id，会误并——
   * 实测不可能（id 唯一），所以不做额外防御。
   */
  const familyKey = (q: T): string => (q.variant_of ? q.variant_of : q.question_id)

  /** 族 id → 该族在批次内的候选（按输入顺序） */
  const families = new Map<string, T[]>()
  for (const q of questions) {
    const k = familyKey(q)
    const list = families.get(k) ?? []
    list.push(q)
    families.set(k, list)
  }

  /** 每族选中的那一道 */
  const chosen = new Set<string>()
  for (const list of families.values()) {
    if (list.length === 0) continue
    // 优先类别：keepRoot 时优先「根」（variant_of 为空），否则优先「变式」
    const preferred = list.filter((q) => (keepRoot ? !q.variant_of : !!q.variant_of))
    // 该族里没有优先类别（例如只有变式，或 keepRoot 时只有变式）→ 退回全部候选。
    // 这就是「不把整族丢光」那条：变式之间也算同族，留一道。
    const pool = preferred.length > 0 ? preferred : list
    // 同类别内取**输入顺序最早**的那道——与调用方给的顺序一致，可预测。
    chosen.add(pool[0]!.question_id)
  }

  return questions.filter((q) => chosen.has(q.question_id))
}
