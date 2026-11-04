// 导入导出服务（计划书模块6 / Phase 4）：JSON 全库备份 + Markdown 导出。
// 计划书 8B：「数据导出格式 JSON + Markdown 优先」。

import type { Knowledge, Question, Relation, Tag } from '@atomkgraph/shared'
import { composeReferencesMarkdown } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { RelationRepository } from '../repositories/relation-repo.js'
import { TagRepository } from '../repositories/tag-repo.js'

export interface ExportBundle {
  version: number
  exported_at: string
  knowledge: Knowledge[]
  questions: Question[]
  relations: Relation[]
  tags: Tag[]
}

export interface RestoreResult {
  knowledge: number
  questions: number
  relations: number
  tags: number
  skipped: number
}

/** 导出版式选项：题目位置（随节点/文末）与答案位置（附题后/统一末/不导）解耦，组合出 4 种版式。 */
export type QuestionLayout = 'inline' | 'appendix'
export type AnswerLayout = 'inline' | 'appendix' | 'exclude'

export interface ExportOptions {
  /** 题目位置：随所属节点(inline) / 汇总到文末(appendix)。默认 inline。 */
  questions?: QuestionLayout
  /** 答案位置：附题后(inline) / 统一文末(appendix) / 不导(exclude)。默认 inline。 */
  answers?: AnswerLayout
  /** 是否导出参考文献。默认 true。 */
  refs?: boolean
  /** 文件头是否写 YAML frontmatter（范围/时间/计数）。默认 false。 */
  frontmatter?: boolean
  /** 是否在每个标题后写 `<!-- kn_xxx -->` 锚点（为 md→图谱 回灌留接口）。默认 false。 */
  anchors?: boolean
  /** 仅导出前 N 层（null=全部）。 */
  maxDepth?: number | null
}

const DEFAULT_EXPORT: Required<Omit<ExportOptions, 'maxDepth'>> & { maxDepth: number | null } = {
  questions: 'inline',
  answers: 'inline',
  refs: true,
  frontmatter: false,
  anchors: false,
  maxDepth: null,
}

const Q_TYPE_LABEL: Record<string, string> = {
  single: '单选',
  multiple: '多选',
  judge: '判断',
  short: '简答',
  blank: '填空',
}

/** 子树里的一条节点（前序位置 + 深度）。 */
export interface TreeNodeBundle {
  node: Knowledge
  depth: number
}

/** 子树取数结果：导出类功能（Markdown / PDF）共用的中间层。 */
export interface TreeBundle {
  rootId: string | null
  title: string
  /** 前序排列，**含根**，保留全深度（调用方按 maxDepth 自行过滤）。 */
  nodes: TreeNodeBundle[]
  /** 知识点 id → 挂在该节点上的题目（一题多挂时每个节点都有一份）。 */
  byNode: Map<string, Question[]>
  /** 子树内全部题目（已去重，按题号排序）。 */
  questions: Question[]
  nodeCount: number
  questionCount: number
}

export class ExportService {
  private knowledge: KnowledgeRepository
  private questions: QuestionRepository
  private relations: RelationRepository
  private tags: TagRepository

  constructor(private db: DB) {
    this.knowledge = new KnowledgeRepository(db)
    this.questions = new QuestionRepository(db)
    this.relations = new RelationRepository(db)
    this.tags = new TagRepository(db)
  }

  /** 导出全库为 JSON bundle。 */
  exportJson(): ExportBundle {
    return {
      version: 1,
      exported_at: new Date().toISOString(),
      knowledge: this.knowledge.findAll(),
      questions: this.questions.findAll(),
      relations: this.relations.findAll(),
      tags: this.tags.findAll(),
    }
  }

  /**
   * 把子树拉平成**前序**列表 —— 导出类功能共用的取数层。
   *
   * 抽出来的原因：Markdown 与 PDF 两条出口必须对「哪些节点、按什么顺序、每个节点挂哪些题」
   * 给出同一个答案，否则同一份数据在两个格式里能数出两个数。这里只做取数，不做排版。
   *
   * 两处容易写错的地方，都在这里收口：
   * - **根节点要算进去**：指定 rootId 时导出的是「根 + 子树」，不是「子树」。
   * - **兄弟按 `sort_order` 排**：`findAll()` 走的是 `create_time`，直接拿来渲染
   *   会让手动拖过的顺序在导出件里失效（与界面不一致）。
   *
   * `nodes` 保留全深度（由调用方按 `maxDepth` 自行过滤），`byNode` 也按全深度挂题：
   * 文末版式（appendix）本来就是全深度出题，历史行为如此。
   */
  collectTree(rootId?: string): TreeBundle | null {
    const byParent = new Map<string | null, Knowledge[]>()
    for (const k of this.knowledge.findAll()) {
      const arr = byParent.get(k.parent_id)
      if (arr) arr.push(k)
      else byParent.set(k.parent_id, [k])
    }
    for (const arr of byParent.values()) {
      arr.sort((a, b) => a.sort_order - b.sort_order || a.create_time.localeCompare(b.create_time))
    }

    const rootNode = rootId ? this.knowledge.findById(rootId) : null
    if (rootId && !rootNode) return null
    const roots = rootNode ? [rootNode] : (byParent.get(null) ?? [])

    const nodes: TreeNodeBundle[] = []
    const walk = (n: Knowledge, depth: number): void => {
      nodes.push({ node: n, depth })
      for (const c of byParent.get(n.knowledge_id) ?? []) walk(c, depth + 1)
    }
    for (const r of roots) walk(r, 0)

    const ids = new Set(nodes.map((n) => n.node.knowledge_id))
    const questions = this.questions.list({ knowledgeIds: [...ids] })
    const byNode = new Map<string, Question[]>()
    for (const q of questions) {
      for (const kid of q.relate_knowledge_ids) {
        if (!ids.has(kid)) continue
        const arr = byNode.get(kid) ?? []
        arr.push(q)
        byNode.set(kid, arr)
      }
    }

    return {
      rootId: rootNode?.knowledge_id ?? null,
      title: rootNode?.title ?? '全库',
      nodes,
      byNode,
      questions,
      nodeCount: nodes.length,
      questionCount: questions.length,
    }
  }

  /**
   * 导出知识点树为 Markdown（层级 = 节点深度）。
   *
   * 版式矩阵：题目位置（随节点 inline / 文末 appendix）× 答案位置（附题后 inline / 统一末 appendix / 不导 exclude）。
   * 默认 inline+inline 与历史行为一致（含 `**配套题目**` 段、类型/难度行、参考文献）。
   *
   * 题目不是节点，是挂在 `question_knowledge` 上的叶子；文末版式按树前序遍历，
   * 每个含题节点出小标题，一题多挂只在其首个出现的节点下输出，避免重复。
   */
  exportTreeMarkdown(rootId?: string, options: ExportOptions = {}): string {
    const o = { ...DEFAULT_EXPORT, ...options }
    const tree = this.collectTree(rootId)
    if (!tree) return ''
    const { nodes, byNode, questions } = tree

    const lines: string[] = []
    if (o.frontmatter) {
      lines.push(
        [
          '---',
          `title: ${tree.title}`,
          `exported_at: ${new Date().toISOString().slice(0, 10)}`,
          `nodes: ${tree.nodeCount}`,
          `questions: ${questions.length}`,
          `questions_layout: ${o.questions}`,
          `answers_layout: ${o.answers}`,
          '---',
        ].join('\n'),
      )
    }

    const heading = (depth: number, title: string, anchor?: string): string => {
      const hashes = '#'.repeat(Math.min(6, depth + 1))
      return anchor ? `${hashes} ${title}  <!-- ${anchor} -->` : `${hashes} ${title}`
    }
    const renderQuestion = (q: Question, idx: number, includeAnswer: boolean): string => {
      const label = Q_TYPE_LABEL[q.type] ?? q.type
      const out: string[] = [`${idx}. [${label}] ${q.content.trim()}`]
      if (q.options?.length) q.options.forEach((op, i) => out.push(`   ${String.fromCharCode(65 + i)}. ${op.trim()}`))
      const blocks: Array<{ title: string; content: string }> = []
      if (q.analyses?.length) for (const a of q.analyses) if (a.content?.trim()) blocks.push({ title: a.title ?? '', content: a.content.trim() })
      if (!blocks.length && q.analysis.trim()) blocks.push({ title: '', content: q.analysis.trim() })
      if (includeAnswer) {
        if (q.answer.trim()) out.push(`   答案：${q.answer.trim()}`)
        for (const b of blocks) out.push(`   解析${b.title ? `（${b.title}）` : ''}：${b.content}`)
        for (const sq of q.sub_questions ?? []) {
          const si = (q.sub_questions?.indexOf(sq) ?? 0) + 1
          out.push(`   （${si}）${sq.content?.trim() ?? ''}`)
          if (sq.options?.length) sq.options.forEach((op, j) => out.push(`      ${String.fromCharCode(65 + j)}. ${op.trim()}`))
          if (sq.answer?.trim()) out.push(`      答案：${sq.answer.trim()}`)
          if (sq.analysis?.trim()) out.push(`      解析：${sq.analysis.trim()}`)
        }
      }
      return out.join('\n')
    }

    const emitted = new Set<string>()
    const renderNode = (node: Knowledge, depth: number): void => {
      lines.push(heading(depth, node.title, o.anchors ? node.knowledge_id : undefined))
      lines.push('')
      lines.push(`> 类型：${node.knowledge_type} · 难度：${node.difficulty}`)
      lines.push('')
      if (node.content) {
        lines.push(node.content)
        lines.push('')
      }
      // R24 参考文献：附在正文之后、配套题目之前——与页面上看到的顺序一致。
      if (o.refs) {
        const refsSection = composeReferencesMarkdown(node.references)
        if (refsSection) {
          lines.push(refsSection)
          lines.push('')
        }
      }
      if (o.questions === 'inline') {
        const qs = byNode.get(node.knowledge_id)
        if (qs?.length) {
          lines.push(`**配套题目（${qs.length}）**`)
          lines.push('')
          qs.forEach((q, i) => {
            lines.push(renderQuestion(q, i + 1, o.answers === 'inline'))
            lines.push('')
          })
        }
      }
    }
    // 遍历改成「前序列表 + 深度过滤」：效果与原先的递归一致，但顺序不再依赖递归实现。
    for (const { node, depth } of nodes) {
      if (o.maxDepth != null && depth > o.maxDepth) continue
      renderNode(node, depth)
    }

    if (o.questions === 'appendix') {
      lines.push('# 习题')
      for (const { node } of nodes) {
        const qs = byNode.get(node.knowledge_id)
        if (!qs?.length) continue
        lines.push(`## ${node.title}`)
        let idx = 0
        for (const q of qs) {
          if (emitted.has(q.question_id)) continue
          emitted.add(q.question_id)
          idx += 1
          lines.push(renderQuestion(q, idx, o.answers === 'inline'))
          lines.push('')
        }
      }

      if (o.answers === 'appendix') {
        lines.push('# 答案')
        const answerEmitted = new Set<string>()
        for (const { node } of nodes) {
          const qs = byNode.get(node.knowledge_id)
          if (!qs?.length) continue
          lines.push(`## ${node.title}`)
          let idx = 0
          for (const q of qs) {
            if (answerEmitted.has(q.question_id)) continue
            answerEmitted.add(q.question_id)
            idx += 1
            const ans = [q.answer.trim(), ...(q.analyses ?? []).map((a) => a.content?.trim() ?? '')]
              .filter(Boolean)
              .join(' / ')
            lines.push(`${idx}. ${ans || '（无答案）'}`)
            lines.push('')
          }
        }
      }
    }

    return lines.join('\n')
  }

  /**
   * 从 JSON bundle 导入（恢复/迁移）。
   * 幂等：已存在的 ID 跳过（INSERT OR IGNORE），可重复导入。
   */
  importJson(bundle: ExportBundle): RestoreResult {
    const result: RestoreResult = { knowledge: 0, questions: 0, relations: 0, tags: 0, skipped: 0 }
    const tx = this.db.transaction(() => {
      // 标签
      const insTag = this.db.prepare(
        `INSERT OR IGNORE INTO tag (tag_id, name, parent_tag_id, description, sort_order, create_time, update_time)
         VALUES (@tag_id, @name, @parent_tag_id, @description, 0, @t, @t)`,
      )
      for (const t of bundle.tags ?? []) {
        const r = insTag.run({ ...t, t: new Date().toISOString() })
        r.changes > 0 ? result.tags++ : result.skipped++
      }
      // 知识点
      const insK = this.db.prepare(
        `INSERT OR IGNORE INTO knowledge (
          knowledge_id, title, content, parent_id, tag_ids, knowledge_type, weight, difficulty,
          sort_order, review_status, edit_count, content_hash, deleted_at, pos_x, pos_y, pos_pinned,
          ease_factor, interval_days, last_review_at, repetitions, source, refs, viz,
          create_time, update_time)
         VALUES (@knowledge_id, @title, @content, @parent_id, @tag_ids, @knowledge_type, @weight, @difficulty,
          @sort_order, @review_status, @edit_count, @content_hash, @deleted_at, @pos_x, @pos_y, @pos_pinned,
          @ease_factor, @interval_days, @last_review_at, @repetitions, @source, @refs, @viz,
          @create_time, @update_time)`,
      )
      for (const k of bundle.knowledge ?? []) {
        const r = insK.run({
          ...k,
          tag_ids: JSON.stringify(k.tag_ids ?? []),
          // R24：老 bundle 没有参考文献列，缺命名参数会让**整批导入失败**，
          // 所以这里必须显式兜底（同下面 questions 逐字段兜底的理由）。
          // 列名是 `refs` 而非 `references`（后者是 SQL 保留字，见 db/schema.ts）。
          refs: JSON.stringify(k.references ?? []),
          // R53：与 refs 同理——老 bundle 没有 visualizations 键，缺命名参数会让整批导入失败。
          // 列名是 `viz`（见 db/schema.ts）。
          viz: JSON.stringify(k.visualizations ?? []),
          pos_pinned: k.pos_pinned ? 1 : 0,
        })
        r.changes > 0 ? result.knowledge++ : result.skipped++
      }
      // 题目
      const insQ = this.db.prepare(
        `INSERT OR IGNORE INTO question (
          question_id, type, content, options, answer, analysis, summary, analyses,
          difficulty, relate_knowledge_ids, diagnosis_hint, pitfall,
          review_status, content_hash, deleted_at, source, source_detail, create_time, update_time)
         VALUES (@question_id, @type, @content, @options, @answer, @analysis, @summary, @analyses,
          @difficulty, @relate_knowledge_ids, @diagnosis_hint, @pitfall,
          @review_status, @content_hash, @deleted_at, @source, @source_detail, @t, @t)`,
      )
      for (const q of bundle.questions ?? []) {
        // 逐字段兜底：老 bundle 可能缺 v10/v11 新列（summary/analyses/source_detail），
        // 直接 run({...q}) 会因命名参数缺失而整批导入失败。
        const r = insQ.run({
          question_id: q.question_id,
          type: q.type ?? 'single',
          content: q.content ?? '',
          options: JSON.stringify(q.options ?? []),
          answer: q.answer ?? '',
          analysis: q.analysis ?? '',
          summary: q.summary ?? '',
          analyses: JSON.stringify(q.analyses ?? []),
          difficulty: q.difficulty ?? 3,
          relate_knowledge_ids: JSON.stringify(q.relate_knowledge_ids ?? []),
          diagnosis_hint: q.diagnosis_hint ?? '',
          pitfall: q.pitfall ?? '',
          review_status: q.review_status ?? 'default',
          content_hash: q.content_hash ?? '',
          deleted_at: q.deleted_at ?? null,
          source: q.source ?? 'manual',
          source_detail: q.source_detail ?? '',
          t: new Date().toISOString(),
        })
        r.changes > 0 ? result.questions++ : result.skipped++
      }
      // 关系
      const insR = this.db.prepare(
        `INSERT OR IGNORE INTO relation (relation_id, source_id, target_id, relation_type, weight, source, review_status, create_time)
         VALUES (@relation_id, @source_id, @target_id, @relation_type, @weight, @source, @review_status, @create_time)`,
      )
      for (const rel of bundle.relations ?? []) {
        const r = insR.run(rel)
        r.changes > 0 ? result.relations++ : result.skipped++
      }
    })
    tx()
    return result
  }
}
