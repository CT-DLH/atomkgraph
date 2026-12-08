// 统一录入编排服务：教材/讲义 → 解析 → （视觉重转录）→ 计划 → 落库 → 挂题。
//
// 为什么在 core 而不在 scripts：
//   这条链路的每一步（parseFile / upgradeExercisePages / planUnifiedIngest /
//   applyUnifiedPlan / linkIngestedQuestions）早就都是 core 函数了，缺的只是
//   「把它们按正确顺序串起来」这一层。以前它写在 know-ingest.ts 的 main() 里，
//   CLI、HTTP、MCP 想复用只能复制那 340 行——复制出来的编排迟早与原版分叉。
//   现在服务持有编排，CLI / API / MCP 只是**参数解析 + 事件订阅**。
//
// 设计约定：
//   - 不打印：所有进度通过 `onEvent` 抛出，调用方自己决定打到控制台、SSE 还是日志。
//   - dryRun 是**一等参数**：prepare() 只做计划，commit() 才写库；与 CLI 的
//     「不加 --apply」语义完全一致，不存在「演练路径与真跑路径不同代码」。
//   - 不加载 .env、不读 process.argv：那是入口层的事，core 保持零环境耦合。

import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { DB } from '../db/connection.js'
import type { ParsedDocument } from '../ingest/parse.js'
import { defaultCacheDir, loadParsed, parseFile } from '../ingest/parse.js'
import { ExtractCheckpoint, sourceCheckpointKey } from '../ingest/extract-checkpoint.js'
import { upgradeExercisePages } from '../ingest/upgrade-pages.js'
import {
  applyUnifiedPlan,
  incompletePlanReason,
  linkIngestedQuestions,
  planUnifiedIngest,
  type UnifiedApplyResult,
  type UnifiedPlan,
} from '../ingest/unified.js'
import { GraphContext } from '../ingest/graph-context.js'
import type { ChatFn } from '../ingest/extract.js'

export interface IngestEvent {
  /** 阶段名：load / vision / plan / apply / link */
  phase: 'load' | 'vision' | 'plan' | 'apply' | 'link'
  level: 'info' | 'warn'
  message: string
}

export interface IngestServiceOptions {
  db: DB
  /** 进度回调。不传就完全静默（MCP / API 场景常用）。 */
  onEvent?: (e: IngestEvent) => void
}

/** 文档来源：三选一。fromPlan 时不需要文件，也不需要 LLM。 */
export type IngestSource =
  | { kind: 'file'; file: string; token?: string }
  | { kind: 'token'; token: string; file?: string }
  | { kind: 'plan'; plan: UnifiedPlan }

export interface PrepareOptions {
  source: IngestSource
  /** 挂载点知识点 id */
  parentId: string
  /** 源名（建卷标题、sourceName 用）；缺省从文件名/文档标题推 */
  sourceName?: string
  chapter?: string
  /** 只跑指定节（标签精确匹配或路径包含） */
  sections?: string[]
  limitSections?: number
  maxLevel?: number

  // ── 抽取开关（默认全开，传 false 显式关掉） ──
  containerGuides?: boolean
  shape?: boolean
  align?: boolean
  semantic?: boolean
  reconcile?: boolean
  fullCoverage?: boolean
  reparent?: boolean
  skipKnowledge?: boolean
  skipQuestions?: boolean
  noSheetLlm?: boolean

  // ── 视觉重转录 ──
  vision?: boolean
  visionForce?: boolean
  visionPages?: number[]
  visionMaxTokens?: number
  visionNative?: boolean
  cacheDir?: string
  /** 抽取检查点目录；传 null 显式关掉 */
  checkpointDir?: string | null

  /** LLM 调用（轮换后的 chat）。不传则 core 用默认配置。 */
  chat?: ChatFn
}

export interface PreparedIngest {
  plan: UnifiedPlan
  doc: ParsedDocument | null
  /** 稳定的材料身份：token / 文档 hash / 计划 hash 三选一，用于题目查重与卷 identity */
  sourceHash?: string
  /** 计划里有失败节、缺答案等，落库前由调用方决定是否放行 */
  incompleteReason: string | null
  elapsedMs: number
}

export interface CommitOptions {
  /** 是否建卷（默认建；只跑知识点时应传 false） */
  paper?:
    | false
    | {
        title: string
        kind: 'exam' | 'collection'
        sourceFile: string
        confirmed?: boolean
      }
  /** 落库后立刻挂题（默认 true） */
  link?: boolean
  /** 计划不完整时仍落库 */
  allowPartial?: boolean
}

export interface IngestResult {
  apply: UnifiedApplyResult
  link: Awaited<ReturnType<typeof linkIngestedQuestions>> | null
  elapsedMs: number
}

export class IngestService {
  constructor(private opts: IngestServiceOptions) {}

  private emit(level: IngestEvent['level'], phase: IngestEvent['phase'], message: string): void {
    this.opts.onEvent?.({ level, phase, message })
  }

  /** 阶段一：解析 + 视觉重转录 + 出计划。** 只读，一行都不写库。 */
  async prepare(o: PrepareOptions): Promise<PreparedIngest> {
    const t0 = Date.now()
    let doc: ParsedDocument | null = null
    let token: string | undefined
    let externalPlan: UnifiedPlan | null = null

    // 用判别联合本身收窄，不要用 `const fromPlan = kind === 'plan'` 再判断：
    // TS 不会把布尔别名当判别式，后面所有 `o.source.plan/token` 都会报属性不存在。
    if (o.source.kind === 'plan') {
      externalPlan = o.source.plan
      this.emit('info', 'load', '使用外部计划（跳过解析与模型抽取）')
    } else {
      token = 'token' in o.source ? o.source.token : o.source.token
      const file = 'file' in o.source ? o.source.file : undefined
      const cacheDir = o.cacheDir ?? defaultCacheDir()
      if (token) doc = await loadParsed(token, cacheDir)
      if (!doc) {
        if (!file) throw new Error('文档缓存未命中，且没有文件路径可重新解析')
        this.emit('info', 'load', `解析文档：${file}`)
        doc = await parseFile(file, { cacheDir })
      } else {
        this.emit('info', 'load', `命中解析缓存：${doc.title}（${doc.pages.length} 页）`)
      }
      if (o.vision) {
        try {
          const up = await upgradeExercisePages(doc, {
            filePath: file ?? doc.file_path,
            force: o.visionForce ?? false,
            cacheDir: join(cacheDir, '..', 'vision'),
            withNative: o.visionNative !== false,
            ...(o.chapter ? { chapter: o.chapter } : {}),
            ...(o.visionPages ? { pages: o.visionPages } : {}),
            ...(o.visionMaxTokens ? { maxTokens: o.visionMaxTokens } : {}),
            log: (m) => this.emit('info', 'vision', m),
          })
          doc = up.doc
          if (up.suspicious.length) {
            this.emit(
              'warn',
              'vision',
              `视觉转录后字数明显变少的页：${up.suspicious.map((s) => `p${s.page}(${s.before}→${s.after})`).join(', ')}`,
            )
          }
        } catch (e) {
          // 视觉重转录失败不阻断：原始 OCR 文本仍可用
          this.emit('warn', 'vision', `视觉重转录不可用，继续用原 OCR 文本：${(e as Error).message}`)
        }
      }
    }

    let plan: UnifiedPlan
    if (externalPlan) {
      plan = externalPlan
    } else {
      if (!doc) throw new Error('内部错误：非 plan 路径缺少解析结果')
      const checkpoint =
        o.checkpointDir === null
          ? undefined
          : new ExtractCheckpoint(
              o.checkpointDir ?? join(dirname(defaultCacheDir()), 'extract'),
              sourceCheckpointKey(doc.file_path || doc.title || doc.content_hash),
            )
      if (checkpoint) this.emit('info', 'plan', `抽取检查点：${checkpoint.file}`)
      this.emit('info', 'plan', '计划中…（知识点 + 题目）')
      plan = await planUnifiedIngest(doc, {
        db: this.opts.db,
        parentId: o.parentId,
        sourceName: o.sourceName ?? this.defaultSourceName(doc, o.source),
        ...(o.chapter ? { chapter: o.chapter } : {}),
        ...(o.sections ? { sections: o.sections } : {}),
        ...(o.limitSections ? { limitSections: o.limitSections } : {}),
        ...(o.maxLevel ? { maxLevel: o.maxLevel } : {}),
        ...(o.containerGuides === false ? { containerGuides: false } : {}),
        ...(o.shape === false ? { shape: false } : {}),
        ...(o.align === false ? { align: false } : {}),
        ...(o.semantic === false ? { semantic: false } : {}),
        ...(o.reconcile === false ? { reconcile: false } : {}),
        ...(o.fullCoverage === false ? { fullCoverage: false } : {}),
        ...(o.reparent ? { reparent: true } : {}),
        ...(o.skipKnowledge ? { skipKnowledge: true } : {}),
        ...(o.skipQuestions ? { skipQuestions: true } : {}),
        ...(o.noSheetLlm ? { noSheetLlm: true } : {}),
        ...(o.chat ? { chat: o.chat } : {}),
        ...(checkpoint ? { checkpoint } : {}),
        onProgress: (m) => this.emit('info', 'plan', m),
      })
      if (checkpoint) this.emit('info', 'plan', checkpoint.summary())
    }

    // 稳定身份：与旧 CLI 的三分支口径一致（from-plan 用计划本体 hash）
    const sourceHash =
      token ??
      (doc ? createHash('sha256').update(doc.markdown).digest('hex') : undefined) ??
      (externalPlan ? createHash('sha256').update(JSON.stringify(plan)).digest('hex') : undefined)

    return {
      plan,
      doc,
      sourceHash,
      incompleteReason: incompletePlanReason(plan),
      elapsedMs: Date.now() - t0,
    }
  }

  private defaultSourceName(doc: ParsedDocument | null, source: IngestSource): string {
    if (source.kind === 'plan') return '导入材料'
    return doc?.title || source.file?.split(/[\\/]/).pop() || '导入材料'
  }

  /** 阶段二：把计划写库，可选挂题。** 这是唯一的写路径。 */
  async commit(p: PreparedIngest, o: CommitOptions = {}): Promise<IngestResult> {
    const t0 = Date.now()
    if (p.incompleteReason) {
      if (!o.allowPartial) throw new Error(p.incompleteReason)
      this.emit('warn', 'apply', p.incompleteReason.split('\n')[0] + '（已放行）')
    }
    if (p.plan.stats.questions === 0 && p.plan.stats.knowledge_nodes === 0) {
      throw new Error('计划是空的，不落库（抽取全部失败？看 prepare 的事件）')
    }

    const apply = applyUnifiedPlan(this.opts.db, p.plan, {
      ...(p.sourceHash ? { sourceHash: p.sourceHash } : {}),
      ...(o.paper === false
        ? {}
        : {
            paper: {
              title: o.paper?.title ?? this.defaultSourceName(p.doc, { kind: 'plan', plan: p.plan }),
              kind: o.paper?.kind ?? 'exam',
              sourceFile: o.paper?.sourceFile ?? p.doc?.file_path ?? '',
              confirmed: o.paper?.confirmed ?? true,
            },
          }),
    })
    this.emit(
      'info',
      'apply',
      `已落库：知识点 created=${apply.knowledge.created} updated=${apply.knowledge.updated}；` +
        `题目 created=${apply.questions.created} skipped=${apply.questions.skipped}；批次 ${apply.questions.batch_id}`,
    )
    if (apply.knowledge.failed.length) {
      this.emit('warn', 'apply', `${apply.knowledge.failed.length} 个节点没写进去（连同子树被跳过）`)
    }

    let link: IngestResult['link'] = null
    if (o.link !== false && apply.questions.pending_link.length > 0) {
      this.emit('info', 'link', `挂载中…（${apply.questions.pending_link.length} 道题）`)
      link = await linkIngestedQuestions(this.opts.db, p.plan, apply, {
        ...(p.plan.graph_context
          ? { graphContext: GraphContext.fromSnapshot(p.plan.graph_context) }
          : {}),
      })
      this.emit(
        'info',
        'link',
        `挂载完成：${link.linked} 题 / ${link.links} 条边；兜底 ${link.fallback} 题；模型 ${link.llm_calls} 次`,
      )
    }

    return { apply, link, elapsedMs: Date.now() - t0 }
  }

  /** 一步跑完（prepare + commit）。dryRun 时只 prepare，不写库。 */
  async run(
    o: PrepareOptions & CommitOptions & { dryRun?: boolean },
  ): Promise<{ prepared: PreparedIngest; result: IngestResult | null }> {
    const prepared = await this.prepare(o)
    if (o.dryRun) return { prepared, result: null }
    const result = await this.commit(prepared, o)
    return { prepared, result }
  }
}

/** 给 CLI 用的可读摘要（替代原来散落在 main() 里的打印）。 */
export function summarize(p: PreparedIngest): string[] {
  const s = p.plan.stats
  const out = [
    `范围：内容 ${p.plan.counts.content} 节 / 习题 ${p.plan.counts.exercise} / 答案 ${p.plan.counts.answer} / 小结 ${p.plan.counts.summary}`,
    `知识点：${s.knowledge_sections} 节抽出 ${s.knowledge_nodes} 个节点；题目：${s.questions} 道`,
    `答案缺失 ${s.answers_missing}；待复核 ${s.needs_review}` +
      `${s.aligned ? `；标题对齐 ${s.aligned} 个` : ''}` +
      `${s.semantic_matched ? `；语义对回 ${s.semantic_matched} 个` : ''}` +
      `；计划 ${p.plan.knowledge.counts.create} 新建 / ${p.plan.knowledge.counts.update} 更新 / ` +
      `${p.plan.knowledge.counts.unchanged} 不变 / ${p.plan.knowledge.counts.conflict} 冲突；用时 ${(p.elapsedMs / 1000).toFixed(1)}s`,
  ]
  const failed = p.plan.failed_sections ?? []
  if (failed.length) out.push(`⚠ ${failed.length} 节没抽出知识点：${failed.map((f) => f.path).join(', ')}`)
  return out
}
