// 批量操作执行器（`/api/knowledge/batch`）
//
// 存在的理由：一次树形重组要发十几个请求。逐条发有三个问题——
//   1. 只回最后一个结果，无法确认哪些成功哪些失败；
//   2. 并发发会撞 SQLite 写锁（SQLITE_BUSY），随机失败；
//   3. 后面的步骤要用到前面新建出来的 id，只能等前一轮返回。
//
// 这里把「多步编排」收进一个请求：串行执行、逐项结果、并支持 `$ref`
// 引用前序步骤的产物，于是「建 9 个节点 + 连 7 条关系」一次写完。
//
// R22：题目 op（`question_create` / `question_update` / `question_delete`）也走同一条通道。
// 原因和上面一样——「导入一份卷子：建 20 道题 + 各自挂到知识点 + 补一句概述」逐个发请求
// 既慢又会被 SQLite 写锁随机打断，且后面步骤要引用前面新建出来的 question_id。

import type { KnowledgeService, QuestionRepository } from '@atomkgraph/core'
import type { MarkdownCheckResult } from '@atomkgraph/shared'

/**
 * 支持的操作类型。
 *
 * 知识点 op 用裸动词（`create` / `update` / …），题目 op 一律带 `question_` 前缀——
 * 两种主体共用一个 `op` 字段，前缀是唯一能让「这不是同一个东西」在调用处一眼可见的办法：
 * `create` 建的是知识点，`question_create` 建的是题，混起来读会出事故。
 */
export type BatchOpName =
  | 'create'
  | 'update'
  | 'delete'
  | 'move'
  | 'reparent_subtree'
  | 'relation'
  | 'migrate_relations'
  | 'question_create'
  | 'question_update'
  | 'question_delete'

/**
 * 一条批量操作。字段按 op 取用，多余的忽略。
 *
 * id 类字段支持两种 `$ref` 写法（由前序 op 的 `ref` 产出）：
 * - `{ "$ref": "step1" }`
 * - `"$step1"`（文本调用时更省事）
 */
/**
 * 可写 `$ref` 的字段类型：要么直接给 id，要么引用前序步骤的产物。
 * 两种写法等价：`{ "$ref": "step1" }` 与 `"$step1"`（后者是字符串的天然形态）。
 */
type RefOr<T> = T | { $ref: string }

export interface BatchOp {
  op: BatchOpName
  /** 本步产物的名字，供后续步骤用 `$ref` 引用。 */
  ref?: string
  // create
  title?: string
  content?: string
  knowledge_type?: string
  tag_ids?: string[]
  weight?: number
  difficulty?: number
  sort_order?: number
  is_orphan?: boolean
  copy_from?: RefOr<string>
  /** R24 参考文献（知识点）。update op 会随 `...rest` 一起进 patch，create op 显式转发。 */
  references?: string[]
  // 目标 / 关联（均可写 $ref）
  knowledge_id?: RefOr<string>
  parent_id?: RefOr<string> | null
  source_id?: RefOr<string>
  target_id?: RefOr<string>
  relation_type?: string
  from_id?: RefOr<string>
  to_id?: RefOr<string>
  // update：也可整体写在 patch 里
  patch?: Record<string, unknown>
  // update：R18 字段级操作（tag_ids 增量 / 正文局部更新 / 排序锚点）
  tag_mode?: 'replace' | 'add' | 'remove'
  content_append?: string
  content_search_replace?: { old: string; new: string; all?: boolean }
  before_id?: RefOr<string>
  after_id?: RefOr<string>
  // reparent_subtree
  mode?: 'with_self' | 'children_only'
  // ---- 题目 op（R22）：`content` / `difficulty` 与知识点同名，按 op 区分解释 ----
  question_id?: RefOr<string>
  /** 题目题型；不复用 `type`（那个名字太泛，读起来分不清是题型还是关系类型）。 */
  question_type?: 'judge' | 'single' | 'multiple' | 'short'
  options?: string[]
  answer?: string
  analysis?: string
  summary?: string
  analyses?: Array<{ title?: string; content: string }>
  /** R29：一题多问的各小问（整体替换）。 */
  sub_questions?: Array<Record<string, unknown>>
  /** R41：母题满分（一题多问判分用）。省略 = 0（未声明 → 各小问按 1 分等权）。 */
  full_score?: number
  relate_knowledge_ids?: string[]
  diagnosis_hint?: string
  pitfall?: string
  source?: 'ai' | 'manual'
  source_detail?: string
  /** R55：字段级虚拟字段（与单条 PATCH 同口径），按键（数组用下标）逐条手术。 */
  option_search_replace?: { id: string; old: string; new: string; all?: boolean }
  option_upsert?: { index?: string; text: string }
  option_remove?: { id: string }
  analysis_search_replace?: { id: string; old: string; new: string; all?: boolean }
  analysis_upsert?: { index?: string; title?: string; content: string }
  analysis_remove?: { id: string }
  sub_question_search_replace?: { id: string; old: string; new: string; all?: boolean }
  sub_question_upsert?: Record<string, unknown>
  sub_question_remove?: { id: string }
}

export interface BatchItemResult {
  index: number
  op: BatchOpName
  ok: boolean
  /** 因 `stop_on_error` 未执行。 */
  skipped?: boolean
  ref?: string
  knowledge_id?: string
  /** 题目 op 的产物 id。 */
  question_id?: string
  title?: string
  error?: string
  /** 各 op 的产物摘要（保持轻量，不回灌正文）。 */
  data?: Record<string, unknown>
  /**
   * R28：`create` / `update` / `question_create` / `question_update` 写入正文后的
   * Markdown/LaTeX 渲染体检。**只在有问题时出现**（errors 或 warnings 非空）——
   * 批量场景几十个 op，全绿时每个都回一份报告纯属刷屏；
   * 需要「每项都确认一遍」请用单项工具（`akg_update_knowledge` 等）。
   */
  md_check?: MarkdownCheckResult
}

/** 需要解析 `$ref` 的字段。 */
const REF_FIELDS = [
  'knowledge_id',
  'question_id',
  'parent_id',
  'source_id',
  'target_id',
  'copy_from',
  'from_id',
  'to_id',
  'before_id',
  'after_id',
] as const

/** 从 op 上摘出题目字段。**没出现的键不进对象**，这样 question_update 保持 PATCH 语义。 */
function questionPatchOf(op: BatchOp): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  const put = (key: string, value: unknown): void => {
    if (value !== undefined) patch[key] = value
  }
  put('content', op.content)
  put('type', op.question_type)
  put('options', op.options)
  put('answer', op.answer)
  put('analysis', op.analysis)
  put('summary', op.summary)
  put('analyses', op.analyses)
  put('sub_questions', op.sub_questions)
  put('full_score', op.full_score)
  put('difficulty', op.difficulty)
  put('relate_knowledge_ids', op.relate_knowledge_ids)
  put('diagnosis_hint', op.diagnosis_hint)
  put('pitfall', op.pitfall)
  put('source', op.source)
  put('source_detail', op.source_detail)
  // R55：字段级虚拟字段一并透传（归约在 core 的 QuestionRepository.update 里，
  // 与单条 PATCH 走同一条路径——这里只做转发，不重复实现互斥/找不到报错）。
  put('content_append', op.content_append)
  put('content_search_replace', op.content_search_replace)
  put('option_search_replace', op.option_search_replace)
  put('option_upsert', op.option_upsert)
  put('option_remove', op.option_remove)
  put('analysis_search_replace', op.analysis_search_replace)
  put('analysis_upsert', op.analysis_upsert)
  put('analysis_remove', op.analysis_remove)
  put('sub_question_search_replace', op.sub_question_search_replace)
  put('sub_question_upsert', op.sub_question_upsert)
  put('sub_question_remove', op.sub_question_remove)
  return patch
}

/** 把 `{ "$ref": name }` / `"$name"` 解析成真实 id。 */
function resolveRef(value: unknown, refs: Map<string, string>): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const name = (value as Record<string, unknown>).$ref
    if (typeof name === 'string') {
      const id = refs.get(name)
      if (!id) throw new Error(`未定义的引用: $ref=${name}（引用必须先于使用）`)
      return id
    }
    return value
  }
  if (typeof value === 'string' && value.startsWith('$')) {
    const id = refs.get(value.slice(1))
    if (!id) throw new Error(`未定义的引用: ${value}（引用必须先于使用）`)
    return id
  }
  return value
}

/** 副作用钩子（向量索引/评论等，都是可重建的缓存，失败不影响主流程）。 */
export interface BatchHooks {
  /** 知识点内容变了要重建向量索引。 */
  autoIndex?: (id: string) => void
  /** 知识点删除后清理向量索引与评论。 */
  cleanup?: (id: string) => void
  /** 题目内容变了要重建题目向量索引。 */
  autoIndexQuestion?: (id: string) => void
  /** 题目删除后清理向量索引 / 评论 / 作答历史 / 版本历史。 */
  cleanupQuestion?: (id: string) => void
}

/** 批量执行器的依赖。 */
export interface BatchDeps {
  knowledge: KnowledgeService
  /**
   * 题目侧仓库。不传时 `question_*` op 会**逐项报错**而不是静默跳过——
   * 「静默跳过」会让调用方以为写成功了，是最坏的一种失败。
   */
  questions?: QuestionRepository
  hooks?: BatchHooks
}

/**
 * R28：把 Markdown/LaTeX 渲染体检挂到逐项结果上。
 *
 * **只在有问题时挂**（有 error，或有 warning）：批量动辄几十个 op，全绿时
 * 每个都回一份报告纯属刷屏；反过来，有问题的项如果被 `response_mode=minimal`
 * 裁掉，那就等于「写进去了但没人知道渲染坏了」——正是本轮要消灭的情况。
 */
function mdCheckOf(md?: MarkdownCheckResult): { md_check?: MarkdownCheckResult } {
  if (!md) return {}
  if (md.ok && md.warnings.length === 0) return {}
  return { md_check: md }
}

/** 执行批量操作。返回逐项结果（与输入同序）。 */
export function runBatchOps(
  deps: BatchDeps,
  ops: BatchOp[],
  stopOnError = false,
): { ok: boolean; results: BatchItemResult[] } {
  const { knowledge, questions } = deps
  const hooks = deps.hooks ?? {}
  const refs = new Map<string, string>()
  const results: BatchItemResult[] = []
  let stopped = false

  ops.forEach((raw, index) => {
    const base: BatchItemResult = { index, op: raw.op, ok: false, ref: raw.ref }
    if (stopped) {
      results.push({ ...base, skipped: true, error: '因前序步骤失败已跳过（stop_on_error）' })
      return
    }
    try {
      // 先解析引用，再按 op 分发
      const op: BatchOp = { ...raw }
      for (const f of REF_FIELDS) {
        if (op[f] !== undefined) {
          (op as unknown as Record<string, unknown>)[f] = resolveRef(op[f], refs)
        }
      }

      switch (op.op) {
        case 'create': {
          if (!op.title) throw new Error('create 缺 title')
          const k = knowledge.create({
            title: op.title,
            content: op.content,
            parent_id: (op.parent_id ?? null) as string | null,
            tag_ids: op.tag_ids,
            knowledge_type: op.knowledge_type as never,
            weight: op.weight,
            difficulty: op.difficulty,
            sort_order: op.sort_order,
            is_orphan: op.is_orphan,
            copy_from: op.copy_from as string | undefined,
            references: op.references,
          })
          if (op.ref) refs.set(op.ref, k.knowledge_id)
          hooks.autoIndex?.(k.knowledge_id)
          results.push({
            ...base,
            ok: true,
            knowledge_id: k.knowledge_id,
            title: k.title,
            data: { parent_id: k.parent_id, sort_order: k.sort_order },
            ...mdCheckOf(k.md_check),
          })
          return
        }
        case 'update': {
          if (!op.knowledge_id) throw new Error('update 缺 knowledge_id')
          const { op: _o, ref: _r, knowledge_id, patch, ...rest } = op
          void _o
          void _r
          const merged = { ...rest, ...(patch ?? {}) } as Record<string, unknown>
          const kid = knowledge_id as string
          const k = knowledge.update(kid, merged as never)
          if (!k) throw new Error(`知识点不存在: ${kid}`)
          hooks.autoIndex?.(kid)
          results.push({ ...base, ok: true, knowledge_id: kid, title: k.title, ...mdCheckOf(k.md_check) })
          return
        }
        case 'delete': {
          if (!op.knowledge_id) throw new Error('delete 缺 knowledge_id')
          const kid = op.knowledge_id as string
          const r = knowledge.remove(kid)
          if (!r.ok) {
            // 挂题被拦不能报「不存在」，否则用户以为是 id 错了
            if ((r.blocked_by_questions ?? 0) > 0) {
              throw new Error(r.error ?? `该知识点挂载了 ${r.blocked_by_questions} 道题目，需先移动题目后才能删除`)
            }
            throw new Error(`知识点不存在: ${kid}`)
          }
          hooks.cleanup?.(kid)
          results.push({
            ...base,
            ok: true,
            knowledge_id: op.knowledge_id as string,
            data: {
              reparented_children: r.reparented_children,
              affected_relations: r.affected_relations.length,
            },
          })
          return
        }
        case 'move': {
          if (!op.knowledge_id) throw new Error('move 缺 knowledge_id')
          const r = knowledge.move(op.knowledge_id as string, (op.parent_id ?? null) as string | null, {
            sort_order: op.sort_order,
            is_orphan: op.is_orphan,
            before_id: op.before_id as string | undefined,
            after_id: op.after_id as string | undefined,
          })
          if (!r.ok) throw new Error(r.error ?? '移动失败')
          results.push({
            ...base,
            ok: true,
            knowledge_id: op.knowledge_id as string,
            data: { moved_descendants: r.moved_descendants, parent_id: r.knowledge?.parent_id },
          })
          return
        }
        case 'reparent_subtree': {
          if (!op.knowledge_id) throw new Error('reparent_subtree 缺 knowledge_id')
          const r = knowledge.reparentSubtree(
            op.knowledge_id as string,
            (op.parent_id ?? null) as string | null,
            op.mode ?? 'with_self',
          )
          if (!r.ok) throw new Error(r.error ?? '子树改挂失败')
          results.push({
            ...base,
            ok: true,
            knowledge_id: op.knowledge_id as string,
            data: { moved: r.moved, moved_descendants: r.moved_descendants },
          })
          return
        }
        case 'relation': {
          if (!op.source_id || !op.target_id) throw new Error('relation 缺 source_id / target_id')
          const r = knowledge.createRelations([
            {
              source_id: op.source_id as string,
              target_id: op.target_id as string,
              relation_type: op.relation_type as never,
            },
          ])
          const first = r.results[0]
          if (!first?.ok) throw new Error(first && !first.ok ? first.error : '建关系失败')
          results.push({
            ...base,
            ok: true,
            data: { relation_id: first.relation.relation_id },
          })
          return
        }
        case 'migrate_relations': {
          if (!op.from_id || !op.to_id) throw new Error('migrate_relations 缺 from_id / to_id')
          const r = knowledge.migrateRelations(op.from_id as string, op.to_id as string)
          if (!r.ok) throw new Error(r.error ?? '关系迁移失败')
          results.push({ ...base, ok: true, data: { moved: r.moved, dropped: r.dropped } })
          return
        }
        // ---- 题目 op（R22）：题库侧也要能「一次编排完」 ----
        case 'question_create': {
          if (!questions) throw new Error('question_create 需要题目侧依赖，但本次执行未注入')
          const patch = questionPatchOf(op)
          if (typeof patch.content !== 'string' || patch.content.length === 0) {
            throw new Error('question_create 缺 content（题干）')
          }
          const q = questions.create(patch as never)
          if (op.ref) refs.set(op.ref, q.question_id)
          hooks.autoIndexQuestion?.(q.question_id)
          results.push({
            ...base,
            ok: true,
            question_id: q.question_id,
            data: { type: q.type, difficulty: q.difficulty },
            ...mdCheckOf(q.md_check),
          })
          return
        }
        case 'question_update': {
          if (!questions) throw new Error('question_update 需要题目侧依赖，但本次执行未注入')
          if (!op.question_id) throw new Error('question_update 缺 question_id')
          const qid = op.question_id as string
          // 顶层题目字段 + patch 里的任意字段：与知识点 update 的合并口径一致
          const patch = { ...questionPatchOf(op), ...(op.patch ?? {}) }
          if (Object.keys(patch).length === 0) {
            throw new Error('question_update 没有可写字段（只给了 question_id）')
          }
          const q = questions.update(qid, patch as never)
          if (!q) throw new Error(`题目不存在: ${qid}`)
          hooks.autoIndexQuestion?.(qid)
          results.push({ ...base, ok: true, question_id: qid, ...mdCheckOf(q.md_check) })
          return
        }
        case 'question_delete': {
          if (!questions) throw new Error('question_delete 需要题目侧依赖，但本次执行未注入')
          if (!op.question_id) throw new Error('question_delete 缺 question_id')
          const qid = op.question_id as string
          if (!questions.softDelete(qid)) throw new Error(`题目不存在或已删除: ${qid}`)
          hooks.cleanupQuestion?.(qid)
          results.push({ ...base, ok: true, question_id: qid })
          return
        }
        default:
          throw new Error(`未知 op: ${String((op as { op: unknown }).op)}`)
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      results.push({ ...base, ok: false, error: msg })
      if (stopOnError) stopped = true
    }
  })

  return { ok: results.every((r) => r.ok), results }
}
