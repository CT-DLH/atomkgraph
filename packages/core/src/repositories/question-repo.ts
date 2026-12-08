// 题库 Repository：question 表（计划书 5.2）
// 知识库与题库两库分离，通过 relate_knowledge_ids 做多对多关联。

import type {
  Question,
  QuestionAnalysis,
  QuestionAttempt,
  QuestionRevision,
  QuestionSource,
  QuestionType,
  ReviewStatus,
  SubQuestion,
  MasteryFlag,
} from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { newId, nowIso, parseJsonArray } from '../db/util.js'
import { clampDifficulty, DEFAULT_DIFFICULTY } from '../difficulty.js'
import {
  normalizeAnalyses,
  normalizeQuestionFields,
  normalizeSubQuestions,
  questionFingerprint,
  questionSkeleton,
} from '../question-normalize.js'
// R28：题目正文同样按 Markdown 渲染（题干/选项/解析/易错点都会出现 $公式$），
// 写入后立刻体检，让 AI 知道有没有 LaTeX 语法错。
import {
  checkMarkdownFields,
  normalizeFullScore,
  applyTextAppend,
  applyTextSearchReplace,
  applyItemSearchReplace,
  applyItemUpsert,
  applyItemRemove,
  FieldOpError,
  QUESTION_DEPTH_CTE_SQL,
  QUESTION_OWNER_SUBQUERY_PARAM,
  type ItemAdapter,
  type ItemSearchReplace,
  type ItemRemove,
  type TextSearchReplace,
  type MarkdownCheckResult,
  type MarkdownField,
} from '@atomkgraph/shared'

/**
 * 题目里**会按 Markdown 渲染**的字段（与 `apps/web/src/components/QuestionPanel.tsx`
 * 里套 `MarkdownView` 的位置一一对应）。
 *
 * 只在这些字段被写入时才做渲染体检——回写 `review_status`、`difficulty`
 * 这类纯数值字段完全不必解析正文。
 */
const QUESTION_MARKDOWN_FIELDS = [
  'content',
  'options',
  'answer',
  'analysis',
  'analyses',
  'sub_questions',
  'pitfall',
  'diagnosis_hint',
] as const

/** v25：手动掌握度标记的合法值。前端只允许 'unfamiliar' / 'weak'，空串表示未标记。 */
const MASTERY_FLAG_VALUES = ['unfamiliar', 'weak'] as const

/** 归一化手动掌握度标记：非法值直接抛错（不静默丢弃，否则前端以为标上了、库里没动）。 */
function normalizeMasteryFlag(v: string | undefined): string {
  if (v === undefined || v === '') return ''
  if (!MASTERY_FLAG_VALUES.includes(v as MasteryFlag)) {
    throw new FieldOpError(`mastery_flag 的值必须是 ${MASTERY_FLAG_VALUES.join(' / ')} 或空串（取消标记）`, 'BAD_MASTERY_FLAG')
  }
  return v
}

/** R28：题目写路径返回值——实体 + 渲染体检（`md_check`）。 */
export type QuestionWithCheck = Question & { md_check?: MarkdownCheckResult }

/** 把一道题里所有 Markdown 字段摊平成体检入参（字段名要能让 AI 直接定位）。 */
function markdownFieldsOf(q: Question): MarkdownField[] {
  const fields: MarkdownField[] = [{ field: 'content', text: q.content }]
  q.options.forEach((o, i) => fields.push({ field: `options[${i}]`, text: o }))
  fields.push({ field: 'answer', text: q.answer })
  fields.push({ field: 'analysis', text: q.analysis })
  ;(q.analyses ?? []).forEach((a, i) =>
    fields.push({ field: `analyses[${i}].content`, text: a.content }),
  )
  // R29：小问的正文/选项/答案/解析同样按 Markdown 渲染，逐项摊平——
  // 否则「第 (2) 问的公式写错了」在体检里查不出来（它不在 content 里）。
  ;(q.sub_questions ?? []).forEach((sq, i) => {
    fields.push({ field: `sub_questions[${i}].content`, text: sq.content })
    ;(sq.options ?? []).forEach((o, j) =>
      fields.push({ field: `sub_questions[${i}].options[${j}]`, text: o }),
    )
    if (sq.answer) fields.push({ field: `sub_questions[${i}].answer`, text: sq.answer })
    if (sq.analysis) fields.push({ field: `sub_questions[${i}].analysis`, text: sq.analysis })
    ;(sq.analyses ?? []).forEach((a, k) =>
      fields.push({ field: `sub_questions[${i}].analyses[${k}].content`, text: a.content }),
    )
  })
  fields.push({ field: 'pitfall', text: q.pitfall })
  fields.push({ field: 'diagnosis_hint', text: q.diagnosis_hint })
  return fields
}

interface QuestionRow {
  question_id: string
  type: string
  content: string
  options: string
  answer: string
  analysis: string
  summary: string
  analyses: string
  sub_questions: string
  /** v21（R41）才有的列：老库的行取出来是 undefined，读取处统一归一成 0（= 未声明） */
  full_score?: number
  difficulty: number
  relate_knowledge_ids: string
  diagnosis_hint: string
  pitfall: string
  review_status: string
  content_hash: string
  deleted_at: string | null
  source: string
  source_detail: string
  import_batch?: string
  /** v19 才有的列：老库的行取出来是 undefined，读取处统一 `?? ''` */
  content_skeleton?: string
  variant_of?: string
  /** v24（R61）才有的列：老库的行取出来是 undefined，读取处统一 `?? ''` / `?? 0` */
  paper_id?: string
  paper_part_id?: string
  paper_no?: string
  paper_order?: number
  /** v25 手动掌握度标记。老库无此列 → undefined，归一成空串（= 未标记）。 */
  mastery_flag?: string
  create_time: string
  update_time: string
}

/**
 * 归一化多解析数组。实现已迁到 `question-normalize.ts`（R29：小问内部也要复用同一套规则，
 * 两处各写一份必然漂）；这里保留 import 是为了 create/update/rollback 五条入口共用同一份。
 */

function rowToQuestion(r: QuestionRow, knowledgeIds?: string[]): Question {
  return {
    question_id: r.question_id,
    type: r.type as QuestionType,
    content: r.content,
    options: parseJsonArray(r.options),
    answer: r.answer,
    analysis: r.analysis,
    summary: r.summary ?? '',
    analyses: normalizeAnalyses(r.analyses),
    // 老库的行在迁移前没有这一列 → undefined，归一后是 []（= 单问题，行为不变）
    sub_questions: normalizeSubQuestions(r.sub_questions),
    // 老库的行在迁移前没有这一列 → undefined，归一成 0（= 未声明，各小问按 1 分等权）
    full_score: normalizeFullScore(r.full_score),
    difficulty: r.difficulty,
    relate_knowledge_ids: knowledgeIds ?? parseJsonArray(r.relate_knowledge_ids),
    diagnosis_hint: r.diagnosis_hint ?? '',
    pitfall: r.pitfall ?? '',
    review_status: r.review_status as ReviewStatus,
    content_hash: r.content_hash,
    deleted_at: r.deleted_at,
    source: r.source ?? 'manual',
    source_detail: r.source_detail ?? '',
    // 老库的行在迁移前没有这一列 → undefined，归一成空串（= 非批量导入）
    import_batch: r.import_batch ?? '',
    content_skeleton: r.content_skeleton ?? '',
    variant_of: r.variant_of ?? '',
    // v24（R61）卷归属：老库的行没有这几列 → 空串/0 = 散题池
    paper_id: r.paper_id ?? '',
    paper_part_id: r.paper_part_id ?? '',
    paper_no: r.paper_no ?? '',
    paper_order: r.paper_order ?? 0,
    // v25 手动掌握度标记：老库无此列 → 空串 = 未标记
    mastery_flag: r.mastery_flag ?? '',
  }
}

export interface CreateQuestionInput {
  content: string
  type?: QuestionType
  options?: string[]
  answer?: string
  analysis?: string
  summary?: string
  analyses?: QuestionAnalysis[]
  /** R29：一题多问的各小问。空/省略 = 普通单问题。 */
  sub_questions?: SubQuestion[]
  /**
   * R41：母题满分。**只在一题多问时参与判分**——给没写 `score` 的小问做均分。
   * 省略 = 0（未声明）→ 各小问按 1 分等权。
   */
  full_score?: number
  difficulty?: number
  relate_knowledge_ids?: string[]
  diagnosis_hint?: string
  pitfall?: string
  /**
   * 来源类别。**宽松 string**（R61）：库里存在 `exam` 等历史取值，
   * 类型若收窄成联合类型，筛选路径就会白名单丢弃、静默失效。
   */
  source?: QuestionSource
  source_detail?: string
  /** 复核状态。AI 抽题带「待确认」信号时传 'pending'（见 shared ReviewStatus）；省略 = default。 */
  review_status?: ReviewStatus
  /** v18 导入批次号（docs/15 §7.3）：批量落库时传入，用于整批撤销。省略 = 空串。 */
  import_batch?: string
  /**
   * v19 变式来源：本题由哪道题变出来（改数字/改条件的变式）。省略 = 非变式。
   * 只在查重判定为 `variant` 时由 L3 传入，手工创建路径不用管。
   */
  variant_of?: string
  /**
   * v24（R61）卷归属。省略 = 散题池。
   *
   * `paper_order` **由落库层顺序生成，不由调用方（更不由模型）给**——
   * 见 `applyQuestions` 里按 part 递增序号的实现。
   */
  paper_id?: string
  paper_part_id?: string
  paper_no?: string
  paper_order?: number
  /** v25 手动掌握度标记。省略 = 未标记。 */
  mastery_flag?: string
}

export type UpdateQuestionInput = Partial<
  Pick<
    Question,
    | 'content'
    | 'type'
    | 'options'
    | 'answer'
    | 'analysis'
    | 'summary'
    | 'analyses'
    | 'sub_questions'
    | 'full_score'
    | 'difficulty'
    | 'relate_knowledge_ids'
    | 'diagnosis_hint'
    | 'pitfall'
    | 'review_status'
    | 'source'
    | 'source_detail'
    // v24（R61）卷归属：允许人工把散题挂进某卷（`paper_no` / `paper_order` 由服务层算）
    | 'paper_id'
    | 'paper_part_id'
    | 'paper_no'
    | 'paper_order'
    /**
     * R61-P5 变式来源。**允许 PATCH**（含清空 `''`）：
     * `backfillVariants` 是机器推断，可能有错——人必须能改掉/撤销它。
     * 若这一列只能由系统写，一次误判就永久留在库里（与 `source` 可改同一个理由）。
     */
    | 'variant_of'
    /**
     * v25 手动掌握度标记。**允许 PATCH**（含清空 `''` = 取消标记）：
     * 这是用户自己打的状态，必须能随时改、随时撤销——只读的字段一旦打错就改不回来。
     * 归一在 `normalizeMasteryFlag`：非法值报错（不静默丢弃，否则前端以为标上了、库里没动）。
     */
    | 'mastery_flag'
  >
>

/**
 * R55：题目 update 入参 = 普通可写字段 + 字段级虚拟字段（与知识点侧同一套设计）。
 *
 * 数组类字段不必整组重发：按键（**下标**，从 0 起）定位到某一条，改一处
 * （`*_search_replace`）/ 新增替换（`*_upsert`）/ 删除（`*_remove`）。
 * 每个数组的四种写法（整体替换 / 三种逐条操作）互斥；找不到一律报 400。
 * ⚠️ options 下标即选项字母（0=A），增删后请核对 answer。
 */
export type UpdateQuestionPatch = UpdateQuestionInput & {
  content_append?: string
  content_search_replace?: TextSearchReplace
  option_search_replace?: ItemSearchReplace
  option_upsert?: OptionUpsert
  option_remove?: ItemRemove
  analysis_search_replace?: ItemSearchReplace
  analysis_upsert?: AnalysisUpsert
  analysis_remove?: ItemRemove
  sub_question_search_replace?: ItemSearchReplace
  sub_question_upsert?: SubQuestionUpsert
  sub_question_remove?: ItemRemove
}

/** `option_upsert`：按下标替换一条选项；省略下标则追加到末尾。 */
export interface OptionUpsert {
  index?: string
  text: string
}

/** `analysis_upsert`：按下标替换一条解析；省略下标则追加。只覆盖传入字段。 */
export interface AnalysisUpsert {
  index?: string
  title?: string
  content: string
}

/** `sub_question_upsert`：按下标替换一个小问；省略下标则追加。只覆盖传入字段。 */
export interface SubQuestionUpsert {
  index?: string
  label?: string
  content: string
  type?: QuestionType
  options?: string[]
  answer?: string
  score?: number
  analysis?: string
  analyses?: QuestionAnalysis[]
}

/** 选项适配器：下标即字母；选项是纯字符串数组，文本字段就是它自己。 */
const OPTION_ADAPTER: ItemAdapter<string> = {
  label: '选项',
  keyOf: (_o, i) => String(i),
  genKey: (list) => String(list.length),
  maxItems: 26,
  textOf: (o) => o,
  withText: (_o, text) => text,
  codes: { notFound: 'OPTION_NOT_FOUND', emptyKey: 'EMPTY_OPTION_INDEX', limit: 'OPTIONS_LIMIT' },
}

/** 解析适配器：按下标定位，文本字段是 content。 */
const ANALYSIS_ADAPTER: ItemAdapter<QuestionAnalysis> = {
  label: '解析',
  keyOf: (_a, i) => String(i),
  genKey: (list) => String(list.length),
  maxItems: 20,
  textOf: (a) => a.content,
  withText: (a, content) => ({ ...a, content }),
  codes: { notFound: 'ANALYSIS_NOT_FOUND', emptyKey: 'EMPTY_ANALYSIS_INDEX', limit: 'ANALYSES_LIMIT' },
}

/** 小问适配器：按下标定位，文本字段是 content。 */
const SUBQ_ADAPTER: ItemAdapter<SubQuestion> = {
  label: '小问',
  keyOf: (_s, i) => String(i),
  genKey: (list) => String(list.length),
  maxItems: 50,
  textOf: (s) => s.content,
  withText: (s, content) => ({ ...s, content }),
  codes: { notFound: 'SUB_QUESTION_NOT_FOUND', emptyKey: 'EMPTY_SUB_QUESTION_INDEX', limit: 'SUB_QUESTIONS_LIMIT' },
}

/** 同一数组的多种写法互斥；给多了直接报错（避免「谁生效」含糊）。 */
function assertSingleForm(label: string, forms: boolean[], code: string): void {
  if (forms.filter(Boolean).length > 1) {
    throw new FieldOpError(
      `${label} 的多种写法（整体替换 / search_replace / upsert / remove）互斥，一次只能给一个`,
      code,
    )
  }
}

/** upsert 命中时只覆盖传入字段，未传的沿用原值。 */
function mergeSubQuestion(cur: SubQuestion, s: SubQuestionUpsert): SubQuestion {
  return {
    label: s.label !== undefined ? s.label : cur.label,
    content: s.content,
    ...(s.type !== undefined ? { type: s.type } : cur.type !== undefined ? { type: cur.type } : {}),
    ...(s.options !== undefined ? { options: s.options } : cur.options !== undefined ? { options: cur.options } : {}),
    ...(s.answer !== undefined ? { answer: s.answer } : cur.answer !== undefined ? { answer: cur.answer } : {}),
    ...(s.score !== undefined ? { score: s.score } : cur.score !== undefined ? { score: cur.score } : {}),
    ...(s.analysis !== undefined ? { analysis: s.analysis } : cur.analysis !== undefined ? { analysis: cur.analysis } : {}),
    ...(s.analyses !== undefined ? { analyses: s.analyses } : cur.analyses !== undefined ? { analyses: cur.analyses } : {}),
  }
}

/** 追加一个小问：未传的可选字段不带键（与归一规则一致）。 */
function buildSubQuestion(s: SubQuestionUpsert): SubQuestion {
  return {
    label: s.label ?? '',
    content: s.content,
    ...(s.type !== undefined ? { type: s.type } : {}),
    ...(s.options !== undefined ? { options: s.options } : {}),
    ...(s.answer !== undefined ? { answer: s.answer } : {}),
    ...(s.score !== undefined ? { score: s.score } : {}),
    ...(s.analysis !== undefined ? { analysis: s.analysis } : {}),
    ...(s.analyses !== undefined ? { analyses: s.analyses } : {}),
  }
}

/**
 * R55：把题目侧的字段级虚拟字段（`*_append` / `*_search_replace` / `*_upsert` / `*_remove`）
 * 归约成普通可写字段。
 *
 * 与知识点侧 `KnowledgeService.update` 里那段「vizOps / contentForms」是同一套设计：
 * 每个数组的四种写法（整体替换 + 三种逐条手术）互斥，一次只能给一个；找不到目标
 * 一律抛 `FieldOpError`（HTTP 层据 `code` 回落 400），绝不静默不动。
 *
 * 具体的「按键定位 / 读改文本 / 到上限」都复用 shared 的 `applyItem*` 原语，
 * 这里只描述题目的选项 / 多解 / 小问怎么取键、怎么读改文本。
 */
function resolveQuestionFieldOps(
  current: Question,
  patch: UpdateQuestionPatch,
): UpdateQuestionInput {
  const {
    content_append,
    content_search_replace,
    option_search_replace,
    option_upsert,
    option_remove,
    analysis_search_replace,
    analysis_upsert,
    analysis_remove,
    sub_question_search_replace,
    sub_question_upsert,
    sub_question_remove,
    ...rest
  } = patch

  const fields: UpdateQuestionInput = { ...rest }

  // content：整体 / 追加 / 局部替换 三选一
  assertSingleForm(
    '题干',
    [rest.content !== undefined, content_append !== undefined, content_search_replace !== undefined],
    'CONTENT_OPS_CONFLICT',
  )
  if (content_append !== undefined) {
    fields.content = applyTextAppend(current.content, content_append)
  } else if (content_search_replace !== undefined) {
    fields.content = applyTextSearchReplace(current.content, content_search_replace, {
      field: 'content_search_replace',
      subject: '题干',
    })
  }

  // options：整体替换 / 三种逐条操作 四选一
  assertSingleForm(
    '选项',
    [
      rest.options !== undefined,
      option_search_replace !== undefined,
      option_upsert !== undefined,
      option_remove !== undefined,
    ],
    'OPTION_OPS_CONFLICT',
  )
  if (option_search_replace !== undefined) {
    fields.options = applyItemSearchReplace(current.options, option_search_replace, OPTION_ADAPTER)
  } else if (option_upsert !== undefined) {
    fields.options = applyItemUpsert(current.options, option_upsert, {
      ...OPTION_ADAPTER,
      keyOfSpec: (s) => s.index,
      validate: (s) => {
        if (typeof s.text !== 'string' || s.text.trim() === '') {
          throw new FieldOpError('option_upsert.text 必须是非空字符串', 'EMPTY_OPTION_TEXT')
        }
      },
      merge: (_cur, s) => s.text,
      build: (_key, s) => s.text,
    })
  } else if (option_remove !== undefined) {
    fields.options = applyItemRemove(current.options, option_remove, OPTION_ADAPTER)
  }

  // analyses：整体替换 / 三种逐条操作 四选一
  assertSingleForm(
    '解析',
    [
      rest.analyses !== undefined,
      analysis_search_replace !== undefined,
      analysis_upsert !== undefined,
      analysis_remove !== undefined,
    ],
    'ANALYSIS_OPS_CONFLICT',
  )
  if (analysis_search_replace !== undefined) {
    fields.analyses = applyItemSearchReplace(current.analyses ?? [], analysis_search_replace, ANALYSIS_ADAPTER)
  } else if (analysis_upsert !== undefined) {
    fields.analyses = applyItemUpsert(current.analyses ?? [], analysis_upsert, {
      ...ANALYSIS_ADAPTER,
      keyOfSpec: (s) => s.index,
      validate: (s) => {
        if (typeof s.content !== 'string' || s.content.trim() === '') {
          throw new FieldOpError('analysis_upsert.content 必须是非空字符串', 'EMPTY_ANALYSIS_CONTENT')
        }
      },
      merge: (cur, s) => ({ title: s.title !== undefined ? s.title : cur.title, content: s.content }),
      build: (_key, s) => ({ title: s.title ?? '', content: s.content }),
    })
  } else if (analysis_remove !== undefined) {
    fields.analyses = applyItemRemove(current.analyses ?? [], analysis_remove, ANALYSIS_ADAPTER)
  }

  // sub_questions：整体替换 / 三种逐条操作 四选一
  assertSingleForm(
    '小问',
    [
      rest.sub_questions !== undefined,
      sub_question_search_replace !== undefined,
      sub_question_upsert !== undefined,
      sub_question_remove !== undefined,
    ],
    'SUB_QUESTION_OPS_CONFLICT',
  )
  if (sub_question_search_replace !== undefined) {
    fields.sub_questions = applyItemSearchReplace(
      current.sub_questions ?? [],
      sub_question_search_replace,
      SUBQ_ADAPTER,
    )
  } else if (sub_question_upsert !== undefined) {
    fields.sub_questions = applyItemUpsert(current.sub_questions ?? [], sub_question_upsert, {
      ...SUBQ_ADAPTER,
      keyOfSpec: (s) => s.index,
      validate: (s) => {
        if (typeof s.content !== 'string' || s.content.trim() === '') {
          throw new FieldOpError('sub_question_upsert.content 必须是非空字符串', 'EMPTY_SUB_QUESTION_CONTENT')
        }
      },
      merge: (cur, s) => mergeSubQuestion(cur, s),
      build: (_key, s) => buildSubQuestion(s),
    })
  } else if (sub_question_remove !== undefined) {
    fields.sub_questions = applyItemRemove(current.sub_questions ?? [], sub_question_remove, SUBQ_ADAPTER)
  }

  return fields
}

// ---- 题目版本历史（R22，对齐 knowledge_revision） ----

interface QuestionRevisionRow {
  revision_id: string
  question_id: string
  snapshot: string
  change_note: string
  create_time: string
}

function rowToQuestionRevision(r: QuestionRevisionRow): QuestionRevision {
  return {
    revision_id: r.revision_id,
    question_id: r.question_id,
    snapshot: r.snapshot,
    change_note: r.change_note,
    create_time: r.create_time,
  }
}

/**
 * 题目版本历史仓库：每次编辑前存一份完整快照。
 *
 * 与 `RevisionRepository`（知识点）逐字同构，只是表与外键不同——
 * 刻意保持同形，让两侧的 list / rollback 语义可以互相参照，而不是各写一套。
 */
export class QuestionRevisionRepository {
  constructor(private db: DB) {}

  /** 存一份题目快照。 */
  create(question: Question, changeNote = ''): QuestionRevision {
    const revision: QuestionRevision = {
      revision_id: newId('qrev'),
      question_id: question.question_id,
      snapshot: JSON.stringify(question),
      change_note: changeNote,
      create_time: nowIso(),
    }
    this.db
      .prepare(
        `INSERT INTO question_revision (revision_id, question_id, snapshot, change_note, create_time)
         VALUES (@revision_id, @question_id, @snapshot, @change_note, @create_time)`,
      )
      .run(revision)
    return revision
  }

  /** 某题的全部历史版本，最近优先。 */
  findByQuestion(questionId: string): QuestionRevision[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM question_revision WHERE question_id = ? ORDER BY create_time DESC, rowid DESC',
      )
      .all(questionId) as QuestionRevisionRow[]
    return rows.map(rowToQuestionRevision)
  }

  findById(revisionId: string): QuestionRevision | null {
    const row = this.db
      .prepare('SELECT * FROM question_revision WHERE revision_id = ?')
      .get(revisionId) as QuestionRevisionRow | undefined
    return row ? rowToQuestionRevision(row) : null
  }

  /** 快照解析回题目对象。 */
  static parseSnapshot(revision: QuestionRevision): Question {
    return JSON.parse(revision.snapshot) as Question
  }

  countByQuestion(questionId: string): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS n FROM question_revision WHERE question_id = ?')
        .get(questionId) as { n: number }
    ).n
  }

  /** 题目被删除时清理其版本历史（软删的题目无处可回滚）。 */
  removeByQuestion(questionId: string): number {
    return this.db.prepare('DELETE FROM question_revision WHERE question_id = ?').run(questionId).changes
  }
}

/**
 * R26：`mode: 'summary'` 用的轻量投影。
 *
 * 全库列表一次刷屏 20 道「完整题干 + 全套解析」既浪费上下文又容易迷路
 * （优化待办「akg_list_questions 全库返回巨大」）。摘要保留**定位与初判**
 * 需要的字段，砍掉长篇解析；题干截断到 80 字（要全文再用详情端点）。
 */
function toQuestionBrief(q: Question): Question {
  return {
    ...q,
    content: q.content.length > 80 ? `${q.content.slice(0, 80)}…` : q.content,
    analysis: '',
    analyses: [],
    // R29：小问**保留结构、砍掉长文本**。整块清空会让「这题其实是三个小问」
    // 这个定位信息消失；全量保留又会把摘要模式变成和详情一样大。
    sub_questions: (q.sub_questions ?? []).map((sq) => ({
      ...sq,
      content: sq.content.length > 40 ? `${sq.content.slice(0, 40)}…` : sq.content,
      answer: '',
      analysis: '',
      analyses: [],
    })),
  }
}

/**
 * 删除知识点时题目关联的处置方案（只规划不写库）。
 *
 * 背景：过去节点挂题就拒绝删除，逼用户手工搬题。现在改成删除时自动处置：
 * - 题目只挂了这一个节点 → 改挂父节点（顶层/父已删则变成未关联）
 * - 题目还挂着别的节点 → 只删掉指向被删节点的那条边
 */
export interface QuestionReassignPlan {
  knowledge_id: string
  /** 只挂本节点、已改挂到父节点的题 */
  relinked: Array<{ question_id: string; to_knowledge_id: string }>
  /** 只挂本节点、但无可用父节点，关联被删（题变未关联） */
  unlinked: string[]
  /** 还挂着别的节点、仅删掉本节点这条边的题 */
  edge_removed: string[]
  total: number
}

export class QuestionRepository {
  private revisions: QuestionRevisionRepository

  constructor(private db: DB) {
    this.revisions = new QuestionRevisionRepository(db)
  }

  create(input: CreateQuestionInput): QuestionWithCheck {
    const now = nowIso()
    // R23：题型 / 题干 / 选项三者互相影响（内嵌选项要挪进 options），整体归一再落库。
    // 默认题型仍是 'single'（不归一的话 `normalizeQuestionType(undefined)` 会落到 'short'）。
    const norm = normalizeQuestionFields({
      type: input.type ?? 'single',
      content: input.content,
      options: input.options,
    })
    const entity: Question = {
      question_id: newId('q'),
      type: norm.type,
      content: norm.content,
      options: norm.options,
      answer: input.answer ?? '',
      analysis: input.analysis ?? '',
      summary: input.summary ?? '',
      analyses: normalizeAnalyses(input.analyses),
      // R29：小问只做归一，**不**从题干自动拆（题干里的 (1) 可能是普通编号）
      sub_questions: normalizeSubQuestions(input.sub_questions),
      // R41：母题满分（一题多问判分用）。0 = 未声明 → 各小问按 1 分等权。
      full_score: normalizeFullScore(input.full_score),
      // R22：难度系数 = 得分期望比例（0-1），越大越简单。写入即收敛。
      difficulty: clampDifficulty(input.difficulty ?? DEFAULT_DIFFICULTY),
      relate_knowledge_ids: input.relate_knowledge_ids ?? [],
      diagnosis_hint: input.diagnosis_hint ?? '',
      pitfall: input.pitfall ?? '',
      review_status: input.review_status ?? 'default',
      content_hash: questionFingerprint({
        content: norm.content,
        options: norm.options,
        answer: input.answer ?? '',
      }),
      deleted_at: null,
      source: input.source ?? 'manual',
      source_detail: input.source_detail ?? '',
      import_batch: input.import_batch ?? '',
      // 骨架在**归一之后**的题干上算：内嵌选项搬走、题型别名收敛都完成后再取，
      // 否则「同一题走不同入口」会得到不同骨架（与 content_hash 的坑同源）。
      content_skeleton: questionSkeleton(norm.content),
      variant_of: input.variant_of ?? '',
      // v24（R61）卷归属：省略 = 散题池
      paper_id: input.paper_id ?? '',
      paper_part_id: input.paper_part_id ?? '',
      paper_no: input.paper_no ?? '',
      paper_order: input.paper_order ?? 0,
      // v25 手动掌握度标记：省略 = 未标记
      mastery_flag: normalizeMasteryFlag(input.mastery_flag),
    }
    this.db
      .prepare(
        `INSERT INTO question (question_id, type, content, options, answer, analysis, summary, analyses, sub_questions, full_score, difficulty,
          relate_knowledge_ids, diagnosis_hint, pitfall, review_status, content_hash, content_skeleton, variant_of, deleted_at, source, source_detail, import_batch,
          paper_id, paper_part_id, paper_no, paper_order, mastery_flag, create_time, update_time)
         VALUES (@question_id, @type, @content, @options, @answer, @analysis, @summary, @analyses, @sub_questions, @full_score, @difficulty,
          @relate_knowledge_ids, @diagnosis_hint, @pitfall, @review_status, @content_hash, @content_skeleton, @variant_of, @deleted_at, @source, @source_detail, @import_batch,
          @paper_id, @paper_part_id, @paper_no, @paper_order, @mastery_flag, @create_time, @update_time)`,
      )
      .run({
        ...entity,
        options: JSON.stringify(entity.options),
        analyses: JSON.stringify(entity.analyses),
        sub_questions: JSON.stringify(entity.sub_questions),
        relate_knowledge_ids: JSON.stringify(entity.relate_knowledge_ids),
        mastery_flag: entity.mastery_flag,
        create_time: now,
        update_time: now,
      })
    this.syncKnowledgeLinks(entity.question_id, entity.relate_knowledge_ids, 'manual')
    // R28：落库内容 = entity（`syncKnowledgeLinks` 只动关联表），直接体检。
    return { ...entity, md_check: checkMarkdownFields(markdownFieldsOf(entity)) }
  }

  /**
   * 按整题指纹查重（R12 Stage 0 / docs/15 §7.2）。
   *
   * 指纹口径是「题干 + 选项 + 答案」（v15 起），索引 `idx_question_hash` 早已就位，
   * 之前只是没人查——所以同一份卷子导两次就会变成两份。这里补上缺的那一次查询。
   */
  findByFingerprint(fingerprint: string): Question | null {
    const r = this.db
      .prepare('SELECT * FROM question WHERE content_hash = ? AND deleted_at IS NULL')
      .get(fingerprint) as QuestionRow | undefined
    return r ? rowToQuestion(r) : null
  }

  /**
   * 整批软删（docs/15 §7.3 回滚）。空 batch_id 直接返回 0——
   * 空串是「非批量导入」的合法值，拿它去删会把所有手工题删光。
   */
  softDeleteByBatch(batchId: string): number {
    if (!batchId) return 0
    const rows = this.db
      .prepare('SELECT question_id FROM question WHERE import_batch = ? AND deleted_at IS NULL')
      .all(batchId) as Array<{ question_id: string }>
    let n = 0
    for (const r of rows) if (this.softDelete(r.question_id)) n++
    return n
  }

  /** 同步题目-知识点关联表（整体替换指定 question 的关联；source 默认 manual）。
   *  只写入仍存在的知识点，避免悬空外键。 */
  syncKnowledgeLinks(questionId: string, knowledgeIds: string[], source = 'manual'): void {
    const exists = this.db.prepare(
      'SELECT 1 FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL',
    )
    const del = this.db.prepare('DELETE FROM question_knowledge WHERE question_id = ?')
    const ins = this.db.prepare(
      'INSERT OR IGNORE INTO question_knowledge (question_id, knowledge_id, source, create_time) VALUES (?, ?, ?, ?)',
    )
    const now = nowIso()
    const run = this.db.transaction(() => {
      del.run(questionId)
      for (const kid of knowledgeIds) {
        if (exists.get(kid)) ins.run(questionId, kid, source, now)
      }
    })
    run()
  }

  /** 追加一条题目-知识点关联（不删除已有；用于向量自动关联 / 模型挂载）。 */
  addKnowledgeLink(questionId: string, knowledgeId: string, source = 'vector', confidence = 1): boolean {
    const exists = this.db
      .prepare('SELECT 1 FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL')
      .get(knowledgeId)
    if (!exists) return false
    const r = this.db
      .prepare(
        'INSERT OR IGNORE INTO question_knowledge (question_id, knowledge_id, source, confidence, create_time) ' +
          'VALUES (?, ?, ?, ?, ?)',
      )
      .run(questionId, knowledgeId, source, confidence, nowIso())
    return r.changes > 0
  }

  /**
   * 删除某题的关联。source 省略 = 全删（手工编辑关联时的「整体替换」语义）；
   * 传 source 则只删这一类——重跑 AI 挂载只能删 AI 边，手工边是人的判断。
   */
  clearKnowledgeLinks(questionId: string, source?: string): number {
    const r = source
      ? this.db.prepare('DELETE FROM question_knowledge WHERE question_id = ? AND source = ?').run(questionId, source)
      : this.db.prepare('DELETE FROM question_knowledge WHERE question_id = ?').run(questionId)
    return r.changes
  }

  /**
   * 读取题目关联的知识点 ID（走关联表，非 JSON 字段）。
   *
   * ⚠️ **不过滤 `knowledge.deleted_at`**（R61 保留原语义，供维护命令使用）。
   * 业务读路径请用 `liveKnowledgeIds()`——用这个会让「关联指向已删节点」的题
   * 看起来「已经有挂载」，于是模型重挂被永久跳过（实测 6 道题因此挂不上）。
   */
  findKnowledgeIds(questionId: string): string[] {
    const rows = this.db
      .prepare('SELECT knowledge_id FROM question_knowledge WHERE question_id = ? ORDER BY create_time')
      .all(questionId) as Array<{ knowledge_id: string }>
    return rows.map((r) => r.knowledge_id)
  }

  /**
   * R61：只返回**活知识点**的关联 id（过滤已软删的目标）。
   *
   * 为什么必须与 `findKnowledgeIds` 分开：`knowledge` 是软删（可恢复），
   * 所以关联边**刻意不级联删除**——删掉边，恢复知识点就再也拿不回它的题。
   * 代价是所有读路径必须显式过滤。曾经这里不分家，造成三处静默故障：
   *   ① `hydrate` 把死 id 返回给前端，图上去查不存在的节点；
   *   ② `linkQuestions` 的「已有挂载，跳过」判据被死边占住 → **永久跳过重挂**；
   *   ③ `deepestKnowledgeId` 落在已删节点上 → 答题 `recordAnswer` 静默不生效。
   *
   * 计数口径也因此统一：`coverage` = **活关联数**，「未关联题」包含
   * 「零关联」与「只有失效关联」两种——实测分别是 12 与 6，合计 18。
   */
  liveKnowledgeIds(questionId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT qk.knowledge_id AS id
           FROM question_knowledge qk
           JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
          WHERE qk.question_id = ?
          ORDER BY qk.create_time`,
      )
      .all(questionId) as Array<{ id: string }>
    return rows.map((r) => r.id)
  }

  /**
   * R61：失效关联数（指向已软删知识点的边）。
   *
   * 单独暴露而不并进 `liveKnowledgeIds`：「有 0 条活关联」和「有 2 条失效关联」
   * 在 UI 上是两种提示（前者要挂、后者要重挂），合并成一个数字就说不清了。
   */
  staleLinkCount(questionId: string): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM question_knowledge qk
           LEFT JOIN knowledge k ON k.knowledge_id = qk.knowledge_id
          WHERE qk.question_id = ? AND (k.knowledge_id IS NULL OR k.deleted_at IS NOT NULL)`,
      )
      .get(questionId) as { n: number }
    return r.n
  }

  /**
   * 关联节点里**最深**的那个——答题记掌握度的落点。
   *
   * 一道题会同时挂「节」和「原子点」（结构兜底边 + 模型判的语义边），
   * 取第一条等于按插入顺序掷骰子：兜底边先建就永远记在容器上，
   * 掌握度看着有数、实际不区分「会电路交换」和「会整章」。
   *
   * R61：`JOIN knowledge` 显式过滤软删——此前只靠 CTE 的 `LEFT JOIN` 给了
   * `coalesce(depth.d, 0)`，死节点会以「深度 0」参与排序，仍可能被选中，
   * 于是 `recordAnswer` 写进一个查不到的节点、掌握度静默不动。
   *
   * 口径本体在 `QUESTION_OWNER_SUBQUERY_PARAM`（与视图的 `owner_knowledge_id` 同一段正文）：
   * 这里曾经自己抄了一份，抄出来的那份和视图那份必须逐字一致才不会漂成
   * 「视图说属于『数列极限』、答错把掌握度记到别处」。
   */
  deepestKnowledgeId(questionId: string): string | undefined {
    const row = this.db
      .prepare(
        `WITH RECURSIVE ${QUESTION_DEPTH_CTE_SQL}
         SELECT ${QUESTION_OWNER_SUBQUERY_PARAM} AS id`,
      )
      .get(questionId) as { id: string } | undefined
    return row?.id ?? undefined
  }

  /**
   * 用关联表数据填充题目的 `relate_knowledge_ids`（关联表为事实源）。
   *
   * R61：改走 `liveKnowledgeIds`——前端拿到的 ID 必须都能查到节点，
   * 否则「关联知识点」图会渲染一个空节点，且没有任何错误提示。
   */
  private hydrate(q: Question): Question {
    return { ...q, relate_knowledge_ids: this.liveKnowledgeIds(q.question_id) }
  }

  findById(id: string): Question | null {
    const row = this.db
      .prepare('SELECT * FROM question WHERE question_id = ? AND deleted_at IS NULL')
      .get(id) as QuestionRow | undefined
    return row ? this.hydrate(rowToQuestion(row)) : null
  }

  findAll(): Question[] {
    const rows = this.db
      .prepare('SELECT * FROM question WHERE deleted_at IS NULL ORDER BY create_time')
      .all() as QuestionRow[]
    return rows.map((r) => this.hydrate(rowToQuestion(r)))
  }

  /** 按知识点反查关联题目（多对多的一侧）：走关联表 JOIN 索引，替代 LIKE 全表扫。 */
  findByKnowledge(knowledgeId: string): Question[] {
    const rows = this.db
      .prepare(
        `SELECT q.* FROM question q
         JOIN question_knowledge qk ON qk.question_id = q.question_id
         WHERE qk.knowledge_id = ? AND q.deleted_at IS NULL
         ORDER BY q.create_time`,
      )
      .all(knowledgeId) as QuestionRow[]
    return rows.map((r) => this.hydrate(rowToQuestion(r)))
  }

  /** 全部已手动标记掌握度的题目（mastery_flag 非空），用于「方便后续定位复习」。 */
  masteryFlags(): Question[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM question WHERE mastery_flag <> '' AND deleted_at IS NULL ORDER BY create_time`,
      )
      .all() as QuestionRow[]
    return rows.map((r) => this.hydrate(rowToQuestion(r)))
  }

  /**
   * 统计挂在某知识点上的**存活题目**数。
   *
   * 删除知识点前的守卫用：节点挂题时不允许删除，必须先把题目移到别的节点。
   * 只数 `deleted_at IS NULL` 的题——软删的题不算挂载。
   */
  countByKnowledgeId(knowledgeId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM question q
         JOIN question_knowledge qk ON qk.question_id = q.question_id
         WHERE qk.knowledge_id = ? AND q.deleted_at IS NULL`,
      )
      .get(knowledgeId) as { c: number }
    return row.c
  }

  /**
   * 删除知识点时，挂在它上面的题目怎么处置——**只规划、不写库**（供 dry_run 预检）。
   *
   * 规则（与需求确认过的口径一致）：
   * - 题目**只有这一个活关联** → 改挂到 `parentId`；
   *   `parentId` 为空或指向已软删节点（顶层节点/父也没了）→ 删掉这条边，题目变未关联。
   * - 题目**还挂着别的知识点** → 只删掉指向被删节点的那条边，其余关联不动。
   *
   * `parentId === knowledgeId` 视为无可用父节点（防御成环/自挂）。
   */
  planQuestionReassign(knowledgeId: string, parentId: string | null): QuestionReassignPlan {
    const parentOk =
      !!parentId &&
      parentId !== knowledgeId &&
      !!this.db
        .prepare('SELECT 1 FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL')
        .get(parentId)

    const rows = this.db
      .prepare(
        `SELECT q.question_id AS id
           FROM question q
           JOIN question_knowledge qk ON qk.question_id = q.question_id
          WHERE qk.knowledge_id = ? AND q.deleted_at IS NULL`,
      )
      .all(knowledgeId) as Array<{ id: string }>

    const plan: QuestionReassignPlan = {
      knowledge_id: knowledgeId,
      relinked: [],
      unlinked: [],
      edge_removed: [],
      total: rows.length,
    }
    for (const { id: qid } of rows) {
      // liveKnowledgeIds 在知识点尚未软删时包含 knowledgeId——所以 others 为空
      // 才代表「只有这一条关联」。必须在 softDelete 之前调用本方法。
      const others = this.liveKnowledgeIds(qid).filter((k) => k !== knowledgeId)
      if (others.length === 0) {
        if (parentOk) plan.relinked.push({ question_id: qid, to_knowledge_id: parentId! })
        else plan.unlinked.push(qid)
      } else {
        plan.edge_removed.push(qid)
      }
    }
    return plan
  }

  /**
   * 执行 `planQuestionReassign` 的规划（事务内完成）。
   *
   * 同时同步 `question.relate_knowledge_ids` 这个历史兜底字段——虽然读路径已按
   * 关联表 hydrate，但导出/老脚本仍会直接读 JSON，不同步会留下不一致。
   */
  applyQuestionReassign(plan: QuestionReassignPlan): void {
    const kid = plan.knowledge_id
    const del = this.db.prepare(
      'DELETE FROM question_knowledge WHERE question_id = ? AND knowledge_id = ?',
    )
    const ins = this.db.prepare(
      'INSERT OR IGNORE INTO question_knowledge (question_id, knowledge_id, source, confidence, create_time) ' +
        'VALUES (?, ?, ?, ?, ?)',
    )
    const syncJson = this.db.prepare(
      'UPDATE question SET relate_knowledge_ids = ?, update_time = ? WHERE question_id = ?',
    )
    const touch = (qid: string): void => {
      syncJson.run(JSON.stringify(this.liveKnowledgeIds(qid)), nowIso(), qid)
    }

    this.db.transaction(() => {
      for (const r of plan.relinked) {
        del.run(r.question_id, kid)
        ins.run(r.question_id, r.to_knowledge_id, 'manual', 1, nowIso())
        touch(r.question_id)
      }
      for (const qid of plan.unlinked) {
        del.run(qid, kid)
        touch(qid)
      }
      for (const qid of plan.edge_removed) {
        del.run(qid, kid)
        touch(qid)
      }
    })()
  }

  /**
   * R61：库里**实际存在**的来源取值。
   *
   * 给路由层做筛选校验用。为什么按「实际值」而不是写死枚举：
   * 写死枚举正是本 bug 的根源（`'ai' | 'manual'` 把 `exam` 挡在门外）；
   * 按实际值校验则「新来源一落库立刻可筛」，而拼错的值仍能立刻 400。
   */
  distinctSources(): string[] {
    const rows = this.db
      .prepare(
        "SELECT DISTINCT source FROM question WHERE deleted_at IS NULL AND source <> '' ORDER BY source",
      )
      .all() as Array<{ source: string }>
    return rows.map((r) => r.source)
  }

  /**
   * R26：带过滤的题目列表。`GET /api/questions` 与 `akg_list_questions` 共用。
   *
   * 解决优化待做里的两个实测痛点：
   * - **按父节点查题返回空**（`subtree`）：题目关联的是子节点，调用方按父节点
   *   查以为「题没录入」。`subtree: true` 时把 `knowledgeIds` 当作「已展开的
   *   父 + 全部子孙」来匹配（展开由上层做，repo 不依赖知识树）。
   * - **全库列表巨大**（`source` / `since` / `until` / `mode`）：一次刷屏 20 道
   *   完整题干 + 解析，还混其他科目。`mode: 'summary'` 只回定位用的摘要字段。
   */
  list(opts: {
    knowledgeIds?: string[]
    /**
     * R61：**宽松 string，不做白名单**。旧实现写成 `'ai' | 'manual'` 并在
     * WHERE 里只认这两个值，于是 `source='exam'` 的筛选条件被静默丢弃 →
     * 返回全库。合法值校验交给路由层（未知值 400），repo 只如实过滤。
     */
    source?: string
    since?: string
    until?: string
    mode?: 'full' | 'summary'
    limit?: number
  } = {}): Question[] {
    const where: string[] = ['q.deleted_at IS NULL']
    const params: unknown[] = []
    const ids = opts.knowledgeIds ?? []
    if (ids.length > 0) {
      where.push(
        `q.question_id IN (
           SELECT qk.question_id FROM question_knowledge qk WHERE qk.knowledge_id IN (${ids.map(() => '?').join(',')})
         )`,
      )
      params.push(...ids)
    }
    if (opts.source !== undefined && opts.source !== '') {
      where.push('q.source = ?')
      params.push(opts.source)
    }
    if (opts.since) {
      where.push('q.create_time >= ?')
      params.push(opts.since)
    }
    if (opts.until) {
      where.push('q.create_time <= ?')
      params.push(opts.until)
    }
    const limit =
      typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
        ? Math.floor(opts.limit)
        : null
    const rows = this.db
      .prepare(
        // limit 也走参数绑定（SQLite 支持 `LIMIT ?`），别拼字符串
        `SELECT q.* FROM question q WHERE ${where.join(' AND ')} ORDER BY q.create_time${limit !== null ? ' LIMIT ?' : ''}`,
      )
      .all(...params, ...(limit !== null ? [limit] : [])) as QuestionRow[]
    const full = rows.map((r) => this.hydrate(rowToQuestion(r)))
    return opts.mode === 'summary' ? full.map(toQuestionBrief) : full
  }

  update(id: string, patch: UpdateQuestionPatch): QuestionWithCheck | null {
    const current = this.findById(id)
    if (!current) return null
    // R55：先把字段级虚拟字段（*_append / *_search_replace / *_upsert / *_remove）
    // 归约成具体字段。互斥与「找不到就报错」都在 shared 原语里；这里只描述
    // 题目的选项 / 多解 / 小问怎么取键、怎么读改文本。
    const fields = resolveQuestionFieldOps(current, patch)
    // 多解析 / 小问来自 HTTP/CLI 外部输入，先归一化（剔脏元素）再合并
    const safe: UpdateQuestionInput = {
      ...fields,
      ...(fields.analyses !== undefined ? { analyses: normalizeAnalyses(fields.analyses) } : {}),
      ...(fields.sub_questions !== undefined
        ? { sub_questions: normalizeSubQuestions(fields.sub_questions) }
        : {}),
    }
    // R23：题型 / 选项 / 题干三者互相影响（内嵌选项要挪进 options），
    // 只要动了其中任一就整体归一次；没动的字段以**服务端当前值**为基准。
    // 写回条件刻意保守：值没变就不写，免得「一次无实质变化的 update」留下版本噪音。
    if (fields.type !== undefined || fields.options !== undefined || fields.content !== undefined) {
      const norm = normalizeQuestionFields(
        {
          type: fields.type ?? current.type,
          content: fields.content ?? current.content,
          options: fields.options ?? current.options,
        },
        // 「从题干搬选项」只在本次动过 content / options 时才允许：
        // 只改题型不该顺手重写正文（正文改动不可逆）。
        { extractInline: fields.content !== undefined || fields.options !== undefined },
      )
      if (fields.type !== undefined) safe.type = norm.type
      if (
        fields.options !== undefined ||
        JSON.stringify(norm.options) !== JSON.stringify(current.options)
      ) {
        safe.options = norm.options
      }
      if (fields.content !== undefined || norm.content !== current.content) {
        safe.content = norm.content
      }
    }
    // R22：写前存快照（对齐 KnowledgeService.update 的做法）。
    // 空 patch 不留版本——否则「调了一次 update 但什么都没改」也会在历史里堆一条噪音。
    if (Object.keys(safe).length > 0) {
      this.revisions.create(current, `edit #${this.revisions.countByQuestion(id) + 1}`)
    }
    const updated = this.applyUpdate(id, current, safe)
    if (!updated) return null
    // R28：只有本次写到 Markdown 字段时才回渲染体检（改难度/复习状态之类的跳过）。
    // 体检对象是**合并后的整题**，所以 PATCH 只改一个选项也能看到全文的问题。
    const touched = QUESTION_MARKDOWN_FIELDS.some((f) => safe[f] !== undefined)
    return touched
      ? { ...updated, md_check: checkMarkdownFields(markdownFieldsOf(updated)) }
      : updated
  }

  /**
   * 真正的写入（不产生版本）。抽出来是为了让 `rollback` 复用同一条写路径——
   * 否则回滚会先存 "before rollback"、再被 `update` 存一条 "edit #N"，历史里一次操作留两条。
   */
  private applyUpdate(
    id: string,
    current: Question,
    safe: UpdateQuestionInput,
  ): Question | null {
    const merged = { ...current, ...safe }
    this.db
      .prepare(
        `UPDATE question SET type = @type, content = @content, options = @options, answer = @answer, analysis = @analysis,
          summary = @summary, analyses = @analyses, sub_questions = @sub_questions,
          full_score = @full_score,
          difficulty = @difficulty, relate_knowledge_ids = @relate_knowledge_ids,
          diagnosis_hint = @diagnosis_hint, pitfall = @pitfall,
          review_status = @review_status, content_hash = @content_hash,
          content_skeleton = @content_skeleton, variant_of = @variant_of,
          source = @source, source_detail = @source_detail,
          paper_id = @paper_id, paper_part_id = @paper_part_id,
          paper_no = @paper_no, paper_order = @paper_order,
          mastery_flag = @mastery_flag,
          update_time = @update_time
         WHERE question_id = @question_id`,
      )
      .run({
        question_id: id,
        type: merged.type,
        content: merged.content,
        options: JSON.stringify(merged.options),
        answer: merged.answer,
        analysis: merged.analysis,
        summary: merged.summary,
        analyses: JSON.stringify(merged.analyses ?? []),
        sub_questions: JSON.stringify(merged.sub_questions ?? []),
        full_score: normalizeFullScore(merged.full_score),
        difficulty: clampDifficulty(merged.difficulty ?? DEFAULT_DIFFICULTY),
        relate_knowledge_ids: JSON.stringify(merged.relate_knowledge_ids),
        diagnosis_hint: merged.diagnosis_hint,
        pitfall: merged.pitfall,
        review_status: merged.review_status,
        source: merged.source,
        source_detail: merged.source_detail,
        // R27：整题指纹（题干 + 选项 + 答案）。任一变化都会反映；三者都没变时
        // 重算结果与旧值相同（幂等），所以无需再判断「本次是否改过 content」。
        content_hash: questionFingerprint({
          content: merged.content,
          options: merged.options,
          answer: merged.answer,
        }),
        // 与 content_hash 同理：题干没变时重算结果与旧值相同（幂等），无需判断本次是否改过
        content_skeleton: questionSkeleton(merged.content),
        variant_of: merged.variant_of ?? '',
        // v24（R61）卷归属：`safe` 里没写就沿用当前值（merged 已合并），
        // 所以「只改题干」不会把卷归属清掉。
        paper_id: merged.paper_id ?? '',
        paper_part_id: merged.paper_part_id ?? '',
        paper_no: merged.paper_no ?? '',
        paper_order: merged.paper_order ?? 0,
        mastery_flag: normalizeMasteryFlag(merged.mastery_flag),
        update_time: nowIso(),
      })
    if (safe.relate_knowledge_ids !== undefined) {
      this.syncKnowledgeLinks(id, merged.relate_knowledge_ids, 'manual')
    }
    return this.findById(id)
  }

  softDelete(id: string): boolean {
    const r = this.db
      .prepare('UPDATE question SET deleted_at = ?, update_time = ? WHERE question_id = ? AND deleted_at IS NULL')
      .run(nowIso(), nowIso(), id)
    return r.changes > 0
  }

  // ---- 版本历史（R22） ----

  /** 某题的历史版本（最近优先）。 */
  listRevisions(id: string): QuestionRevision[] {
    return this.revisions.findByQuestion(id)
  }

  /**
   * 回滚到指定历史版本：先存当前状态为新版本（回滚本身也可回滚），再套用快照。
   *
   * 版本不属于该题时返回 null——否则 A 题的 revision_id 能改 B 题，
   * 这类跨主体误用一旦静默生效，破坏的是「历史」这个概念本身。
   */
  rollback(id: string, revisionId: string): Question | null {
    const current = this.findById(id)
    if (!current) return null
    const rev = this.revisions.findById(revisionId)
    if (!rev || rev.question_id !== id) return null
    const snap = QuestionRevisionRepository.parseSnapshot(rev)
    this.revisions.create(current, `before rollback to ${revisionId}`)
    return this.applyUpdate(id, current, {
      content: snap.content,
      type: snap.type,
      options: snap.options,
      answer: snap.answer,
      analysis: snap.analysis,
      summary: snap.summary,
      analyses: snap.analyses,
      // R29：**条件式**展开，不能直接写 `sub_questions: snap.sub_questions`。
      // 老快照（v17 之前）没有这个键 → 值是 undefined；而 applyUpdate 用
      // `JSON.stringify(merged.sub_questions ?? [])` 落库，undefined 会被写成 '[]'，
      // 等于「回滚一次就把现有小问全清空」。R25 的 references 就栽在同一处。
      ...(snap.sub_questions !== undefined ? { sub_questions: snap.sub_questions } : {}),
      // R41：同理条件式展开。`normalizeFullScore(undefined)` 会归 0，
      // 无条件展开等于「回滚一次就把母题满分清零」。
      ...(snap.full_score !== undefined ? { full_score: snap.full_score } : {}),
      difficulty: snap.difficulty,
      relate_knowledge_ids: snap.relate_knowledge_ids,
      diagnosis_hint: snap.diagnosis_hint,
      pitfall: snap.pitfall,
      source: snap.source,
      source_detail: snap.source_detail,
      // v24（R61）：卷归属同样**条件式**展开。v24 之前的历史快照没有这四列，
      // 无条件展开会写 undefined → applyUpdate 落库成 ''（order 归 0），
      // 等于「回滚一次内容编辑就把题踢出卷」。R29 的 sub_questions、R41 的
      // full_score 都在这个位置栽过，同一处教训。
      ...(snap.paper_id !== undefined ? { paper_id: snap.paper_id } : {}),
      ...(snap.paper_part_id !== undefined ? { paper_part_id: snap.paper_part_id } : {}),
      ...(snap.paper_no !== undefined ? { paper_no: snap.paper_no } : {}),
      ...(snap.paper_order !== undefined ? { paper_order: snap.paper_order } : {}),
    })
  }
}

// ---- 作答历史（R20） ----

interface AttemptRow {
  attempt_id: string
  question_id: string
  answer: string
  correct: number | null
  grade: number | null
  duration: number
  create_time: string
}

function rowToAttempt(r: AttemptRow): QuestionAttempt {
  return {
    attempt_id: r.attempt_id,
    question_id: r.question_id,
    answer: r.answer,
    correct: r.correct == null ? null : r.correct === 1,
    grade: r.grade,
    duration: r.duration,
    create_time: r.create_time,
  }
}

export interface CreateAttemptInput {
  question_id: string
  answer: string
  correct?: boolean | null
  grade?: number | null
  duration?: number
}

/**
 * 作答历史仓库：同一道题可反复作答，每次落一条。
 *
 * `correct` 用 0/1/NULL 三态存（SQLite 无布尔）：NULL = 该题型不可判分
 * （简答/计算），与「答错」区分开——前者是「没法判」，后者是「判错」。
 */
export class QuestionAttemptRepository {
  constructor(private db: DB) {}

  create(input: CreateAttemptInput): QuestionAttempt {
    const entity: QuestionAttempt = {
      attempt_id: newId('qat'),
      question_id: input.question_id,
      answer: input.answer,
      correct: input.correct ?? null,
      grade: input.grade ?? null,
      duration: input.duration ?? 0,
      create_time: nowIso(),
    }
    this.db
      .prepare(
        `INSERT INTO question_attempt (attempt_id, question_id, answer, correct, grade, duration, create_time)
         VALUES (@attempt_id, @question_id, @answer, @correct, @grade, @duration, @create_time)`,
      )
      .run({
        ...entity,
        correct: entity.correct == null ? null : entity.correct ? 1 : 0,
      })
    return entity
  }

  /** 某题的作答历史（时间倒序，最新在前）。 */
  findByQuestion(questionId: string, limit = 20): QuestionAttempt[] {
    // 同一毫秒内的多次作答（脚本/快速重做）create_time 会完全相同，
    // 必须用 rowid 做次级排序，否则「最新在前」是随机的。
    const rows = this.db
      .prepare(
        'SELECT * FROM question_attempt WHERE question_id = ? ORDER BY create_time DESC, rowid DESC LIMIT ?',
      )
      .all(questionId, limit) as AttemptRow[]
    return rows.map(rowToAttempt)
  }

  /** 某题作答次数。 */
  countByQuestion(questionId: string): number {
    return (
      this.db.prepare('SELECT COUNT(*) AS c FROM question_attempt WHERE question_id = ?').get(questionId) as {
        c: number
      }
    ).c
  }

  /**
   * 全部**有过作答记录**的题目 id（用于题库列表一次标记「已作答」）。
   *
   * 为什么 bulk 而不是逐题 `countByQuestion`：题库一页 50 题、全库 291 题，
   * 逐题查就是 50/291 次 SQL；而「某题有没有作答」是一棵小索引上的一次扫描，
   * 一次 `SELECT DISTINCT` 就够（idx_qattempt_q 覆盖）。
   * 只返回 id 不返回次数——列表只需要「做过没有」，次数在卡片展开时按题另取。
   */
  attemptedQuestionIds(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT question_id FROM question_attempt ORDER BY question_id')
      .all() as Array<{ question_id: string }>
    return rows.map((r) => r.question_id)
  }

  /** 题目被删除时清理其作答历史。 */
  removeByQuestion(questionId: string): number {
    return this.db.prepare('DELETE FROM question_attempt WHERE question_id = ?').run(questionId).changes
  }
}
