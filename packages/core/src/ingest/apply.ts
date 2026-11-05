// L3 落库（docs/15 §七）：把抽取预览批量写入题库。
//
// 两个关键设计：
//   1. 指纹必须用「归一后」的字段算。create() 内部会做 normalizeQuestionFields
//      （剥 A. 前缀、把题干里的内嵌选项搬进 options），库里的 content_hash 是归一后的结果。
//      若拿原始字段算指纹，两边对不上，查重就会形同虚设——同一份卷子照样导成两份。
//   2. 默认整批一个事务：任一题失败全撤（allowPartial=false）。
//      落库是「预览确认之后」的动作，不该留下半批脏数据。

import type { DB } from '../db/connection.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { normalizeQuestionFields, questionFingerprint } from '../question-normalize.js'
import type { ExtractedQuestion } from './extract.js'
import type { DupDecision } from './dedupe.js'
import type { PaperContext } from './paper-plan.js'
import { PaperPlanner } from './paper-plan.js'
import type { QuestionType } from '@atomkgraph/shared'

export interface ApplyOptions {
  /** true = 忽略查重强制新建（默认 false：命中指纹就跳过） */
  force?: boolean
  /** true = 逐题提交，返回 partial；false（默认）= 整批一个事务，任一失败全撤 */
  allowPartial?: boolean
  /** 指定批次号（测试用）；省略则自动生成 */
  batchId?: string
  /**
   * 来源文件的 sha256（前 16 位足够）。编进批次号前缀，供上层做「同一份文件导入过没有」的检查。
   * 不传则批次号不带文件身份（老行为）。
   */
  sourceHash?: string
  /**
   * L3.5 查重决策（R39），下标与 questions 一一对应。
   * 省略 = 只做逐字指纹查重（老行为）。
   * 传了才执行四态：duplicate 跳过 / sub_question 合并进目标题 / variant 新建并记 variant_of / distinct 新建。
   */
  dedup?: DupDecision[]
  /**
   * R61：卷上下文。传了才给题写卷归属（`paper_id` / `paper_part_id` /
   * `paper_no` / `paper_order`）；省略 = 全部进散题池（老行为，零回归）。
   *
   * `paper_order` **由这里生成**（按 part 分段递增），不信调用方也不信模型——
   * 见 `PaperPlanner.makeOrderAllocator` 的说明。
   */
  paper?: PaperContext | null
}

export interface ApplyItemResult {
  index: number
  /** merged = 判定为已有题的小问，内容已并进目标题（本批不新建） */
  status: 'created' | 'skipped' | 'merged' | 'failed'
  question_id?: string
  existing_id?: string
  error?: string
  /** 给人看的一句话说明：为什么跳过、并到了哪、命中了什么 */
  note?: string
}

export interface ApplyResult {
  created: number
  skipped: number
  /** 判定为小问、已并入已有题的数量 */
  merged: number
  ids: string[]
  /** 本次落库的批次号，可据此整批撤销 */
  batch_id: string
  items: ApplyItemResult[]
  /** R28：正文渲染错误总数 */
  md_errors: number
  /** R61：本次挂进卷的题数（0 = 全进散题池） */
  paper_attached: number
  /** R61：本次用到的卷 id（空串 = 无卷） */
  paper_id: string
}

/**
 * 批次号。传了 sourceHash 就把它编进前缀，让「同一份文件导过几次」可以直接用
 * `import_batch LIKE 'imp_<hash>_%'` 查出来——不需要额外加列。
 *
 * 为什么需要文件级查重：题干指纹只对「题干稳定」的输入有效。扫描件 OCR 文本层很烂时，
 * 模型每次「猜」出来的公式都不一样（实测同一份卷子两次导入，`-` 变 `+`、`0` 变 `x`，
 * 第 6 题和第 7 题还会串位），11 道题只有 1 道命中指纹 → 重复导入等于翻倍。
 */
function makeBatchId(sourceHash?: string): string {
  const tag = (sourceHash ?? '').slice(0, 16)
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  return tag ? `imp_${tag}_${suffix}` : `imp_${suffix}`
}

export function applyQuestions(
  db: DB,
  questions: ExtractedQuestion[],
  opts: ApplyOptions = {},
): ApplyResult {
  const repo = new QuestionRepository(db)
  const batchId = opts.batchId ?? makeBatchId(opts.sourceHash)

  const items: ApplyItemResult[] = []
  const ids: string[] = []
  const decisions = new Map<number, DupDecision>()
  for (const d of opts.dedup ?? []) decisions.set(d.index, d)
  let created = 0
  let skipped = 0
  let merged = 0
  let mdErrors = 0
  let paperAttached = 0

  /**
   * R61：卷内序号分发器——**一个卷一个**，全卷连续递增。
   *
   * ⚠️ 不要按 part 各建一个：`paper_order` 是全卷排序键，按 part 重置会让
   * 「一、单项选择题」的第 1 题与「二、解答题」的第 1 题撞号（实测 `[1,1,2,2]`），
   * 卷面顺序整体错乱。同 part 内的相对顺序由落库顺序天然保证，不必在号码上分段。
   */
  let allocator: (() => number) | null = null
  const nextOrder = (): number => {
    if (!allocator) allocator = new PaperPlanner(db).makeOrderAllocator(opts.paper!.paper.paper_id)
    return allocator()
  }

  /**
   * 算出一题该落到哪个 (part, order)。
   *
   * 匹配策略：按 `q.paper_part`（大题标题）找；找不到（模型没给 / 标题不在预建列表里）
   * 就落到**没有 part** 的段位（`paper_part_id=''`），仍算挂在卷上——
   * 宁可「这题在卷里但没有大题归属」，也不要因为大题对不上就把它踢出卷。
   */
  const placeInPaper = (q: ExtractedQuestion): {
    paperId: string
    partId: string
    order: number
  } => {
    const paper = opts.paper!.paper
    const title = (q.paper_part ?? '').trim()
    const part = title ? opts.paper!.partByTitle.get(title) : undefined
    return { paperId: paper.paper_id, partId: part?.part_id ?? '', order: nextOrder() }
  }

  const run = (): void => {
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i]
      if (!q) continue
      try {
        // 与 create() 内部同一套归一，保证指纹与库里的 content_hash 同口径
        const choiceLike = q.type === 'single' || q.type === 'multiple' || q.type === 'judge'
        const norm = normalizeQuestionFields(
          { type: q.type, content: q.content, options: q.options },
          { extractInline: choiceLike },
        )
        const fingerprint = questionFingerprint({
          content: norm.content,
          options: norm.options,
          answer: q.answer,
        })

        // 第一道关：逐字指纹。相同即确定重复，不需要模型参与。
        const existing = repo.findByFingerprint(fingerprint)
        if (existing && !opts.force) {
          items.push({ index: i, status: 'skipped', existing_id: existing.question_id, note: '逐字指纹相同' })
          skipped++
          continue
        }

        // 第二道关：模型的四态判定（只在传了 dedup 时生效）。
        // force = 忽略一切查重，所以放在这个分支之外。
        const decision = opts.force ? undefined : decisions.get(i)
        if (decision?.verdict === 'duplicate') {
          items.push({
            index: i,
            status: 'skipped',
            existing_id: decision.target_id,
            note: `判定为重复：${decision.reason}`,
          })
          skipped++
          continue
        }
        if (decision?.verdict === 'sub_question' && decision.merged) {
          const target = repo.findById(decision.target_id)
          if (target) {
            // 走 update 而不是直接写库：要留 revision，误合并能回滚。
            // review_status 置 pending——合并是模型做的结构性改动，必须让人看一眼。
            repo.update(decision.target_id, {
              content: decision.merged.content,
              sub_questions: decision.merged.sub_questions.map((s) => ({
                label: s.label ?? '',
                content: s.content,
                ...(s.answer ? { answer: s.answer } : {}),
              })),
              review_status: 'pending',
            })
            items.push({
              index: i,
              status: 'merged',
              question_id: decision.target_id,
              existing_id: decision.target_id,
              note: `并入已有题的小问：${decision.reason}`,
            })
            merged++
            continue
          }
          // 目标题在判定之后被删了：不能凭空造关联，按新题落库
        }

        // R61：卷归属。只在调用方给了 `paper` 上下文时才写（否则全进散题池 = 老行为）。
        // `paper_order` 由 `placeInPaper` 顺序分配，**不信 q 里带的值**。
        const placement = opts.paper ? placeInPaper(q) : null

        const row = repo.create({
          content: norm.content,
          type: norm.type as QuestionType,
          options: norm.options,
          answer: q.answer,
          analysis: q.analysis ?? '',
          sub_questions: q.sub_questions ?? [],
          difficulty: q.difficulty,
          // 抽题是模型做的，不是手工录入——source 必须如实标 'ai'
          source: 'ai',
          source_detail: q.source_detail,
          // L2 举手信号必须传到库里：模型标了「公式不确定」或被保真校验抓出改写，
          // 落库后要能筛选出来人工复核。丢掉它 = 把猜的公式当确定答案。
          review_status: q.needs_review ? 'pending' : 'default',
          import_batch: batchId,
          // 变式：新题独立存在，但记下它从哪道题变出来，便于成组浏览
          ...(decision?.verdict === 'variant' ? { variant_of: decision.target_id } : {}),
          ...(placement
            ? {
                paper_id: placement.paperId,
                paper_part_id: placement.partId,
                paper_no: q.question_no ?? '',
                paper_order: placement.order,
              }
            : {}),
        })
        if (placement) paperAttached++
        ids.push(row.question_id)
        created++
        if (row.md_check && !row.md_check.ok) mdErrors += row.md_check.errors.length
        items.push({
          index: i,
          status: 'created',
          question_id: row.question_id,
          ...(decision?.verdict === 'variant' ? { note: `变式：${decision.reason}` } : {}),
        })
      } catch (e) {
        items.push({ index: i, status: 'failed', error: (e as Error).message })
        // 整批模式：抛出让事务回滚，不留半批数据
        if (!opts.allowPartial) throw e
      }
    }
  }

  if (opts.allowPartial) {
    run()
  } else {
    db.transaction(run)()
  }

  return {
    created,
    skipped,
    merged,
    ids,
    batch_id: batchId,
    items,
    md_errors: mdErrors,
    paper_attached: paperAttached,
    paper_id: opts.paper?.paper.paper_id ?? '',
  }
}
