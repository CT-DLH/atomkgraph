// 统一知识录入：一份文档 → 知识点树 + 题目（含答案），一份计划。
//
// 为什么合并成一条线：原来的「知识点入库」只消费 `content` 段、把 `exercise/answer`
// 直接丢掉；「题目入库」不认章节、按字数切，会把讲解正文当题抽。于是「讲解+习题+答案」
// 同册的教材永远只能跑对一半——要么题目丢，要么讲解污染题库。
//
// 分派规则（`outline.ts` 的 `kind`，纯字符判据，不需要模型）：
//   content 叶子 → 知识点抽取（LLM 重述，规范见 llm/ingest-spec-prompt.ts）
//   content 容器 → 导读（父节点必须解释「为什么」，不是目录）
//   summary      → 同 content 叶子（小结/疑难点本身就是复习型知识点）
//   exercise     → 题目（确定性切分，见 exercise-sheet.ts）
//   answer       → 不作为节点，按「题型 + 题号」回填到相邻习题节的题上
//
// 确定性优先：题目边界、选项、答案是原文里就有的结构，交给正则；只有「把讲解重述成
// 知识点」需要模型。这条分工决定了重跑同一份文档能得到同一批题（查重才有意义）。

import type { DB } from '../db/connection.js'
import type { LLMConfig } from '../llm/client.js'
import { LLMError } from '../llm/client.js'
import {
  KnowledgeMerger,
  buildKnowledgeTree,
  type ExtractedSection,
  type MergeApplyResult,
  type MergeInputNode,
  type MergePlan,
} from './knowledge-merge.js'
import { extractSectionKnowledge, extractSectionGuide, sectionCacheKey, guideCacheKey } from './extract-knowledge.js'
import type { ExtractCheckpoint } from './extract-checkpoint.js'
import {
  buildOutline,
  selectChapters,
  type FlatSection,
  type OutlineSection,
  type SectionKind,
} from './outline.js'
import type { ParsedDocument } from './parse.js'
import { applyQuestions } from './apply.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { parseSheet, bindAnswers, buildQuestions, type BuiltQuestion } from './exercise-sheet.js'
import { cutSheetWithLlm, type SheetCutResult } from './sheet-llm.js'
import { PaperPlanner, type PaperContext } from './paper-plan.js'
import type { PaperKind } from '@atomkgraph/shared'
import { linkQuestions, applyLinks, type LinkInput } from './link.js'
import { alignTitles, applyAlign, type ExistingNode } from './align-titles.js'
import { semanticReconcile } from './semantic-match.js'
import { reconcileUpdates } from './reconcile-update.js'
import { mergeKey, type SemDecision } from './knowledge-merge.js'
import {
  GraphContext,
  graphOutlineHash,
  type GraphContextNode,
  type SerializedGraphContext,
} from './graph-context.js'
import type { ChatFn } from './extract.js'

/**
 * 挂载点子树里已有的节点（给标题对齐当对照表）。
 *
 * 带 `isContainer`：容器只能对容器——库里一个叶子（一段讲解）被新树的某个分组认领，
 * 合并时正文必然两边各有独有，只会得到一条 conflict，白折腾。
 */
export function collectExistingNodes(db: DB, parentId: string, topTitles: string[]): ExistingNode[] {
  const repo = new KnowledgeRepository(db)
  const parent = repo.findById(parentId)
  if (!parent) return []
  const out: ExistingNode[] = []
  const walk = (id: string, prefix: string): void => {
    for (const k of repo.findChildren(id)) {
      const path = prefix ? `${prefix} / ${k.title}` : k.title
      const kids = repo.findChildren(k.knowledge_id)
      out.push({
        path,
        title: k.title,
        isContainer: kids.length > 0,
        brief: (k.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 60),
      })
      walk(k.knowledge_id, path)
    }
  }
  // 只取**本次真的要处理的那几章**。整本书的标题一起喂进去，模型会把别的章的
  // 同名概念当成本章的（实测 `信道容量与信噪比` 被从「本章小结」里拉出来对齐）。
  const wanted = new Set(topTitles.map((t) => mergeKey(t)))
  /**
   * 挂载点**本身就是本次那一章**：`--parent 数据链路层` + 材料根节点也叫「数据链路层」，
   * 这时库里并不存在「数据链路层 / 数据链路层」这一层，`wanted` 一个都匹配不上 →
   * 对照表是空的 → 对齐**静默空跑**（连模型都不调，日志里只有一句「本次没有模型调用」）。
   * 对照组要换成它自己的子树，和「挂载点=计算机网络、章节点=数据链路层」等价。
   */
  if (wanted.has(mergeKey(parent.title))) walk(parentId, parent.title)
  for (const k of repo.findChildren(parentId)) {
    if (!wanted.has(mergeKey(k.title))) continue
    if (mergeKey(k.title) === mergeKey(parent.title)) continue // 上面已经走过一遍
    walk(k.knowledge_id, `${parent.title} / ${k.title}`)
  }
  return out
}

/**
 * 语义召回的范围：**本次要处理的那一章**，不是挂载点。
 *
 * 挂载点常是「计算机网络」这种书级容器（实测其子树 343 个节点、含 4 章）。
 * 拿它当召回池会把本章节点和其他章的同名概念混在一起：既慢（多向量化 ~250 个节点），
 * 又会把「本章确实新增」的节点判成「库里已有」而**跳过创建**——那种丢失不会报错。
 * 新树顶层能唯一对上库里某个子容器时，就收在它下面。
 */
function semanticScopeId(db: DB, parentId: string, nodes: MergeInputNode[]): string {
  if (nodes.length !== 1) return parentId
  const title = mergeKey(nodes[0]!.title)
  const hits = new KnowledgeRepository(db)
    .findChildren(parentId)
    .filter((k) => mergeKey(k.title) === title)
  return hits.length === 1 ? hits[0]!.knowledge_id : parentId
}

/**
 * 把本次材料的大纲预种进上下文包：库里已有的章容器直接复用，
 * 没有的标成 planned。这样抽取第一节时，模型看到的就不只是「库里现状」，
 * 还有「这份材料打算建哪些节」——后面每节抽完再把自己的知识点挂到对应节下。
 */
function seedGraphOutline(
  graph: GraphContext,
  chapters: OutlineSection[],
): Map<string, GraphContextNode> {
  const byPath = new Map<string, GraphContextNode>()
  const walk = (list: OutlineSection[], parentRef: string, prefix: string): void => {
    for (const sec of list) {
      // 习题/答案不是知识点，不进骨架，免得模型把它们当成要建的树节点
      if (sec.kind === 'exercise' || sec.kind === 'answer') continue
      const path = prefix ? `${prefix} / ${sec.title}` : sec.title
      const hit = graph.findChildByTitle(parentRef, sec.title)
      const node = hit ?? graph.addPlanned(parentRef, sec.title)
      if (!node) continue
      byPath.set(path, node)
      walk(sec.children, node.alias, path)
    }
  }
  walk(chapters, graph.rootId, '')
  return byPath
}

/** 把 SplitNode 树挂到某个节节点下；返回挂了几个（只计顶层，子树跟随） */
function seedExtractedNodes(
  graph: GraphContext,
  parentRef: string,
  nodes: Array<{ title: string; content: string; children?: unknown[] }>,
): number {
  let n = 0
  for (const node of nodes) {
    if (!graph.addPlanned(parentRef, node.title, node.content)) continue
    n++
  }
  return n
}

export interface UnifiedOptions {
  /** 库连接：预检要与同父兄弟比对，没有库就只能「全部 create」，那是假结论 */
  db: DB
  /** 挂载点：新章节树建在这个节点下 */
  parentId: string
  /** 溯源书名，写进题目的 source_detail */
  sourceName: string
  maxLevel?: number
  /** `第1章` / `第1章 计算机网络体系结构` */
  chapter?: string
  /**
   * 只跑指定的节（标签精确匹配，或路径包含）。用于**单节重跑**——
   * 整章跑下来一节失败时，补跑那一节不该把其余 8 节再花一遍 token。
   */
  sections?: string[]
  /** 只抽前 N 个正文叶（分批试跑用） */
  limitSections?: number
  cfg?: LLMConfig
  /**
   * 注入替身（测试用假模型）。透传给导读与知识点抽取——没有它，任何
   * 「某节抽取失败会发生什么」的断言都得真打一次模型，结果随网络抖动。
   */
  chat?: ChatFn
  /** 只跑知识点 / 只跑题目 */
  skipKnowledge?: boolean
  skipQuestions?: boolean
  /**
   * 关掉「LLM 切分题目」主路径，只用正则。
   *
   * 正则要求题号被正确读出来，OCR 错一位就会整道题丢失且不报错
   * （第4章 4.2 节把「10.」读成「30.」，丢了 3 道题）。只在调试或成本敏感时才关。
   */
  noSheetLlm?: boolean
  /** 容器节也生成导读（默认开；关掉后父节点会退化成「本节包含…」） */
  containerGuides?: boolean
  /**
   * 认领到的库节点跟随新材料的结构改挂（默认**关**）。
   * 关着才叫「合并进现有树」：正文并进去，节点留在原来的位置。
   */
  reparent?: boolean
  /** 结构整形：折叠冗余包装层 + 给平铺过多的兄弟分组（默认开） */
  shape?: boolean
  /**
   * 标题对齐（默认开）：整形是模型做的，同一节跑两遍会得到两套叫法。
   * 先让模型把「换了说法」的标题改回库里原标题，合并器才认得出来。
   * 库里这棵子树是空的（首次录入）时自动跳过，不花这次调用。
   */
  align?: boolean
  /**
   * 语义对回（默认开）：库里已经有这棵子树时，用向量召回 + 模型判决补上
   * 「同一个知识换了名字/换了粒度」「新材料是库里几个节点的上位分组」这两种情况。
   * 结构匹配已经能对上的节点不受影响——语义层只在结构匹配落空时才发言。
   * 首次录入（子树为空）自动跳过；embedding 不可用时降级为纯结构匹配。
   */
  semantic?: boolean
  /**
   * 增量比对认领（默认开）：语义对回判 same 后，合并器的「同名正主预留」会把
   * 命中挡回去、落到新建——库里有历史重名节点（「字符计数法」与它的英文版）时必现。
   * 这一层对 probe 判为 create 的节点再拿正文逐字比对一次，确认同义则放行认领。
   * 不碰粒度护栏、不改挂、不改正文（仍走 unionContent）。`--no-reconcile` 关。
   */
  reconcile?: boolean
  /**
   * 全覆盖模式（默认开）：认领后正文整段重写导致低重合时，跳过并集门槛把新材料独有内容
   * 追加进来，而不是判 conflict。增量流水线保证不遗漏；同义去重留给存量优化。`--no-full-coverage` 关。
   */
  fullCoverage?: boolean
  /** 习题节切不出题时，是否需要上层注意（这里只记录，不自动降级到模型） */
  onProgress?: (msg: string) => void
  /**
   * 抽取检查点：每节抽完立刻落盘，重跑时直接复用。
   *
   * 省的是**最贵也最脆**的那一段：全章 33 节串行约 20 分钟，中途一次超时/429/被 Ctrl-C
   * 就会整章白跑。检查点让重跑只花失败那几节的 token。
   * 省略 = 不复用也不落盘（测试默认走这条，行为与以前完全一致）。
   */
  checkpoint?: ExtractCheckpoint
  /**
   * 外部预构建的图谱上下文包（侧边对话 / 长驻进程用）。
   * 省略时在 planUnifiedIngest 里按 parentId 现建一份。
   */
  graphContext?: GraphContext
}

export interface AttachedQuestion {
  /** 习题节路径（相对挂载点） */
  exercise_path: string
  /** 兜底节点（相对挂载点）：模型一个都没选中时，题退回到它所属的节 */
  attach_path: string
  question: BuiltQuestion
}

/**
 * 把 `BuiltQuestion` 的卷面字段名（`group` / `no`）翻成 `ExtractedQuestion` 的字段名
 * （`paper_part` / `question_no`）。
 *
 * **为什么必须抽成函数**：这两个字段有两条进入 `applyQuestions` 的路径——
 *
 *   ① 正常路径：`planUnifiedIngest` 建计划时逐个题映射（原来写在这段循环里）；
 *   ② `applyUnifiedPlan` 落库：`plan.questions.map((q) => q.question)` 直接喂给
 *      `applyQuestions`（**计划是从 JSON 读回来的，题里仍然只有 `group`/`no`**）。
 *
 * 原先只有 ① 做了映射，② 没做。表现是 `know-ingest --from-plan … --apply` 落库时
 * `paper_part_id` 与 `paper_no` **全为空**——卷建起来了、大题也建好了，但**每道题都
 * 不属于任何大题**（实测 5 题落库后 `paper_part_id` 全是 `''`），
 * 而 `paper_no` 空掉意味着卷面题号这个「排版事实」直接丢失。
 * 更隐蔽的是它不报错：`placeInPaper` 对匹配不上的题是**故意**降级成「挂在卷上、
 * 但无大题归属」的（见 apply.ts），所以静默通过。
 *
 * 两条路径共用这一个函数，就不会再出现「一边映射、一边不映射」的分叉——
 * 这正是 `paper-plan.ts` 头注释里反对的那种「两份实现迟早分叉」。
 */
function attachPaperFields(q: BuiltQuestion): BuiltQuestion & {
  paper_part?: string
  question_no?: string
} {
  return {
    ...q,
    // 「一、单项选择题」这一层带给落库层，供它建 paper_part。
    // 确定性切分的 `group` 是原文里的题头，两次导入必然一致——
    // 这正是卷可以「只在录入时设置」的前提。
    ...(q.group ? { paper_part: q.group } : {}),
    // 卷面题号原样保留（`01` / `1`）——排序用 paper_order（整数），
    // 这个只是给人看的排版事实。
    ...(q.no ? { question_no: q.no } : {}),
  }
}

export interface UnifiedPlan {
  parent_id: string
  knowledge: MergePlan
  questions: AttachedQuestion[]
  /**
   * 本次录入使用的图谱上下文快照（planned 节点 + 变更日志）。
   * 落库后由 `applyUnifiedPlan` 回填真实 id，供同一次会话的后续步骤继续用。
   */
  graph_context?: SerializedGraphContext
  /** 每个习题节的切分与配对结果，用于「预检说多少就该是多少」 */
  sheets: Array<{
    path: string
    questions: number
    matched: number
    missing: string[]
    extra: string[]
    warnings: string[]
    /** 这一节的题目是怎么切出来的：llm 主路径，还是降级回 regex */
    via?: 'llm' | 'regex'
  }>
  counts: Record<SectionKind, number>
  warnings: string[]
  /**
   * 抽取失败的节。**这不是「没抽到」而是「没抽出」**：网络断、模型超时、JSON 坏掉都会落到
   * 这里，而那一节的原有结构会原样留在库里。计划里混着它落库，看起来「整章跑完了」，
   * 实际上一节还是旧的——所以必须单列出来，由调用方决定是补跑还是显式接受。
   */
  failed_sections: Array<{ path: string; code: string; message: string }>
  stats: {
    knowledge_sections: number
    knowledge_nodes: number
    questions: number
    answers_missing: number
    needs_review: number
    /** 失败的节数（= `failed_sections.length`，写在 stats 里便于一眼看到） */
    sections_failed: number
    /** 标题对齐改回库里原标题的节点数 */
    aligned: number
    /** 语义对回的命中数（同一知识换名字/换粒度、或新节点该吞并旧节点） */
    semantic_matched: number
    /** 增量正文比对认领数（放行同名正主预留、把本会新建的节点并回库里正主） */
    reconcile_matched: number
    /**
     * 本次从检查点复用的节数（叶抽取）。
     * 它同时是「重跑有多便宜」的度量：这些节一次模型调用都没花。
     */
    cached_sections: number
    /** 本次从检查点复用的容器导读数 */
    cached_guides: number
  }
}

interface Entry {
  sec: OutlineSection
  path: string
  parentPath: string | null
}

function collectEntries(chapters: OutlineSection[]): Entry[] {
  const out: Entry[] = []
  const walk = (sec: OutlineSection, prefix: string, parentPath: string | null): void => {
    const path = prefix ? `${prefix} / ${sec.title}` : sec.title
    out.push({ sec, path, parentPath })
    for (const c of sec.children) walk(c, path, path)
  }
  for (const ch of chapters) walk(ch, '', null)
  return out
}

/**
 * 剪出「只含指定叶子」的子树（祖先自动保留）。
 *
 * 为什么必须连祖先一起剪：`buildKnowledgeTree` 是按整棵章节树建节点的，
 * 若只把叶子过滤掉而树不动，未选中的节会以「空容器 + 导读」的身份进入计划，
 * 于是它们的容器正文被重新生成一遍——一次单节补跑顺带改掉 8 个父节点的正文。
 *
 * 返回的是**浅拷贝**：`sec.children` 换成剪过的数组，原树不动（同一份 doc 可能被
 * 多次计划复用，改原树会让第二次跑看到被剪过的树）。
 */
export function pruneToSections(chapters: OutlineSection[], keep: Set<OutlineSection>): OutlineSection[] {
  const out: OutlineSection[] = []
  for (const ch of chapters) {
    const kids = pruneToSections(ch.children, keep)
    if (keep.has(ch)) out.push(ch)
    else if (kids.length) out.push({ ...ch, children: kids })
  }
  return out
}

/** 习题与答案按「同一个父节下、出现顺序」配对。 */
function pairSheets(entries: Entry[]): Array<{ exercise: Entry; answer?: Entry }> {
  const byParent = new Map<string, { ex: Entry[]; an: Entry[] }>()
  for (const e of entries) {
    const key = e.parentPath ?? '__root__'
    const bucket = byParent.get(key) ?? { ex: [], an: [] }
    if (e.sec.kind === 'exercise') bucket.ex.push(e)
    if (e.sec.kind === 'answer') bucket.an.push(e)
    byParent.set(key, bucket)
  }
  const out: Array<{ exercise: Entry; answer?: Entry }> = []
  for (const { ex, an } of byParent.values()) {
    ex.forEach((e, i) => out.push({ exercise: e, ...(an[i] ? { answer: an[i] } : {}) }))
  }
  return out
}

/**
 * 生成计划：跑抽取 + 切题，**一个字节不写库**。
 *
 * 抽题会调用模型，所以这一步不是免费的；但它是可重放的——同样的输入得到同样的计划
 * （`temperature` 在抽取侧固定 0），落库前可以逐条核对。
 */
export async function planUnifiedIngest(doc: ParsedDocument, opts: UnifiedOptions): Promise<UnifiedPlan> {
  const tree = buildOutline(doc, { maxLevel: opts.maxLevel ?? 2 })
  let chapters = opts.chapter ? selectChapters(tree, opts.chapter) : tree
  if (opts.chapter && chapters.length === 0) {
    throw new Error(
      `--chapter「${opts.chapter}」没匹配到任何章。可选：${tree.map((ch) => `${ch.label} ${ch.title}`).join(' | ')}`,
    )
  }
  // 单节重跑：按其标签或路径挑叶子，再把树剪到只剩这些叶子（祖先保留）
  const sectionTokens = (opts.sections ?? []).map((s) => s.trim()).filter(Boolean)
  // 传了 --section 却全是空串：当「没传」处理就等于整章静默重跑（最贵的那个后果）
  if ((opts.sections?.length ?? 0) > 0 && sectionTokens.length === 0) {
    throw new Error('--section 里没有有效值（空字符串会让过滤条件失效，等于整章重跑）')
  }
  if (sectionTokens.length) {
    const wanted = new Set<OutlineSection>()
    for (const e of collectEntries(chapters)) {
      if (e.sec.children.length > 0) continue
      // 空串不能进这里：`path.includes('')` 恒真，等于把整章都选中（参数静默失效）
      if (sectionTokens.some((t) => e.sec.label === t || e.path.includes(t))) wanted.add(e.sec)
    }
    if (wanted.size === 0) {
      const all = collectEntries(chapters)
        .filter((e) => e.sec.children.length === 0)
        .map((e) => `${e.sec.label} ${e.sec.title}`)
      throw new Error(`--section「${sectionTokens.join(',')}」没匹配到任何节。可选：${all.join(' | ')}`)
    }
    chapters = pruneToSections(chapters, wanted)
  }
  const entries = collectEntries(chapters)
  const counts: Record<SectionKind, number> = { content: 0, exercise: 0, answer: 0, summary: 0 }
  for (const e of entries) counts[e.sec.kind]++

  const warnings: string[] = []

  // L2 图谱上下文：一次读树，抽取 / 对齐 / 语义 / 挂载共用。
  // 挂载点不存在时退回旧路径（collectExistingNodes 会返回空），不让上下文层变成单点故障。
  let graph: GraphContext | undefined
  try {
    graph = opts.graphContext ?? new GraphContext(opts.db, opts.parentId)
  } catch (err) {
    warnings.push(`图谱上下文构建失败，按旧路径继续：${(err as Error).message.slice(0, 160)}`)
  }
  // key 用「构建瞬间的静态骨架」：planned 节点是抽取过程的中间态，若算进 key，
  // 补跑一节就会让后面已成功的节全部失效——那正好毁掉 R66 检查点的意义。
  const stableGraphHash = graph ? graphOutlineHash(graph.skeleton().text) : undefined
  const graphPaths = graph ? seedGraphOutline(graph, chapters) : new Map<string, GraphContextNode>()
  const graphOutline = (): string | undefined => {
    if (!graph) return undefined
    const s = graph.skeleton()
    return s.ok ? s.text : undefined
  }
  const graphHash = (): string | undefined => stableGraphHash

  const extracted = new Map<string, ExtractedSection>()
  const failedSections: UnifiedPlan['failed_sections'] = []
  let knowledgeSections = 0
  let cachedSections = 0
  let cachedGuides = 0

  if (!opts.skipKnowledge) {
    // 分批试跑时先定下要抽的叶子：**容器导读也必须跟着收窄**。
    // 否则 `--limit 2` 只省下 2 次叶子调用，9 个容器的导读照跑——实测 10 分钟一行输出都没有，
    // 看起来像卡死，实际在烧「章 + 每个节」的导读。
    const leaves = entries.filter(
      (e) => (e.sec.kind === 'content' || e.sec.kind === 'summary') && e.sec.children.length === 0 && e.sec.body.trim(),
    )
    const targets = opts.limitSections ? leaves.slice(0, opts.limitSections) : leaves
    const keepContainers = new Set<string>()
    if (opts.limitSections) {
      for (const t of targets) {
        const parts = t.path.split(' / ')
        for (let i = 1; i < parts.length; i++) keepContainers.add(parts.slice(0, i).join(' / '))
      }
    }

    // 容器导读：正文为空但要有「为什么」，否则父节点是目录
    if (opts.containerGuides !== false) {
      for (const e of entries) {
        if (e.sec.kind === 'exercise' || e.sec.kind === 'answer') continue
        if (e.sec.children.length === 0) continue
        if (opts.limitSections && !keepContainers.has(e.path)) continue
        // 导读是**串行**的模型调用，一条要几十秒；不打印就完全看不出在跑还是在挂
        const flat = toFlat(e)
        const gKey = opts.checkpoint ? guideCacheKey(flat) : ''
        const cachedGuide = gKey ? opts.checkpoint!.getGuide(gKey) : undefined
        if (cachedGuide !== undefined) {
          // 复用的导读照样进 `extracted`：容器正文的取材路径必须只有一条，
          // 「有缓存时走另一条」迟早会分叉成两套内容。
          extracted.set(e.path, { nodes: [], guide: cachedGuide })
          cachedGuides++
          opts.onProgress?.(`导读 ${e.path}（检查点复用）`)
          continue
        }
        opts.onProgress?.(`导读 ${e.path}`)
        try {
          const guide = await extractSectionGuide(flat, {
            ...(opts.cfg ? { cfg: opts.cfg } : {}),
            ...(opts.chat ? { chat: opts.chat } : {}),
          })
          extracted.set(e.path, { nodes: [], guide })
          if (gKey) opts.checkpoint!.putGuide(gKey, guide)
        } catch (err) {
          warnings.push(`导读失败 ${e.path}：${(err as Error).message.slice(0, 160)}`)
        }
      }
    }

    let done = 0
    for (const e of targets) {
      done++
      const flat = toFlat(e)
      // 检查点命中就跳过模型：这是「重跑只花失败那几节」的全部实现。
      // key 里带正文与整形开关，所以正文改过的节不会误命中。
      const outline = graphOutline()
      const key = opts.checkpoint
        ? sectionCacheKey(flat, { shape: opts.shape !== false, ...(outline ? { graphHash: graphHash() } : {}) })
        : ''
      const cached = key ? opts.checkpoint!.getSection(key) : undefined
      if (cached) {
        extracted.set(e.path, {
          nodes: cached.nodes,
          ...(cached.guide ? { guide: cached.guide } : {}),
        })
        if (graph && graphPaths.has(e.path)) seedExtractedNodes(graph, graphPaths.get(e.path)!.alias, cached.nodes)
        knowledgeSections++
        cachedSections++
        opts.onProgress?.(`[${done}/${targets.length}] ${e.sec.label} ${e.sec.title}（检查点复用）`)
        continue
      }
      opts.onProgress?.(`[${done}/${targets.length}] ${e.sec.label} ${e.sec.title}`)
      try {
        const r = await extractSectionKnowledge(flat, {
          ...(opts.cfg ? { cfg: opts.cfg } : {}),
          ...(opts.chat ? { chat: opts.chat } : {}),
          ...(opts.shape === false ? { shape: false } : {}),
          ...(outline ? { graphOutline: outline } : {}),
        })
        if (graph && graphPaths.has(e.path)) {
          const seeded = seedExtractedNodes(graph, graphPaths.get(e.path)!.alias, r.nodes)
          if (seeded > 0) opts.onProgress?.(`  ↳ 上下文：本节新增 ${seeded} 个 planned 节点，后续节可见`)
        }
        const prev = extracted.get(e.path)
        extracted.set(e.path, {
          nodes: r.nodes,
          ...(r.guide ? { guide: r.guide } : prev?.guide ? { guide: prev.guide } : {}),
        })
        // 落检查点：放在 warnings 之前、成功之后。失败与半成品不进检查点——
        // 「抽坏了也存下来」会让下一次重跑以为这节已经好了。
        if (key) {
          opts.checkpoint!.putSection(key, {
            nodes: r.nodes,
            ...(r.guide ? { guide: r.guide } : {}),
            ms: r.ms,
            warnings: r.warnings,
            ...(r.shape ? { shape: r.shape } : {}),
          })
        }
        for (const w of r.warnings) warnings.push(`${e.sec.label} ${w}`)
        if (r.shape && (r.shape.collapsed.length || r.shape.groups.length)) {
          const bits: string[] = []
          if (r.shape.collapsed.length) bits.push(`折叠 ${r.shape.collapsed.join('、')}`)
          if (r.shape.groups.length) bits.push(`分组 ${r.shape.groups.join(' / ')}`)
          opts.onProgress?.(`  ↳ 结构整形：${bits.join('；')}`)
        }
        knowledgeSections++
      } catch (err) {
        const code = err instanceof LLMError ? err.code : 'EXTRACT_FAILED'
        const message = (err as Error).message.slice(0, 200)
        warnings.push(`${e.path} ${code}：${message}`)
        // 失败不能只留一条警告：这一节的结构会原样留在库里，而计划看上去是完整的
        failedSections.push({ path: e.path, code, message })
      }
    }
  }

  // 题目侧：习题节切分 + 相邻答案节配对
  //
  // 主路径走 LLM（sheet-llm.ts）：模型只输出字符区间，正文从原文切。
  // 这样题号只是展示标签，OCR 把「10.」读成「30.」也不会再把整道题弄丢
  // （第4章 4.2 节就是这么丢了 3 道题）。正则路线留作对照与兜底：
  // LLM 不可用 / 校验不通过时自动降级，降级原因进报告，不静默。
  const questions: AttachedQuestion[] = []
  const sheets: UnifiedPlan['sheets'] = []
  let answersMissing = 0
  const cutCache = new Map<string, SheetCutResult>()
  let sheetLlmUsed = 0
  let sheetLlmFallback = 0
  if (!opts.skipQuestions) {
    for (const { exercise, answer } of pairSheets(entries)) {
      const regexSheet = parseSheet(exercise.sec.body)
      const regexAnswer = answer
        ? parseSheet(answer.sec.body)
        : { groups: [], header_lines: 0, preamble: '', warnings: [] }
      const regexBinding = bindAnswers(regexSheet, regexAnswer)
      const meta = {
        source_detail: `${opts.sourceName} · ${opts.chapter ?? ''}`.replace(/\s·\s$/, '') + ` / ${exercise.sec.label} ${exercise.sec.title}`,
      }

      let built = buildQuestions(regexSheet, regexBinding, meta)
      let usedLlm = false
      const sheetProblems: string[] = []

      if (!opts.noSheetLlm && answer) {
        try {
          const cut = await cutSheetWithLlm(exercise.sec.body, answer.sec.body, {
            // 优先用调用方注入的 chat（CLI 传入的是整条轮换链，失败会自动换模型），
            // 其次才用 cfg 自建轮换。早期版本只传 cfg，而 CLI 从不传 cfg，
            // 于是 LLM 主路径永远拿到 undefined → 全部静默降级回正则（第4章实测 7/7 降级）。
            ...(opts.chat ? { chat: opts.chat } : {}),
            ...(opts.cfg ? { cfg: opts.cfg } : {}),
            cache: cutCache,
            sourceDetail: meta.source_detail,
            ...(opts.onProgress
              ? { onProgress: (m: string) => opts.onProgress?.(`  ↳ ${exercise.sec.label} ${m}`) }
              : {}),
          })
          if (cut) {
            usedLlm = true
            sheetLlmUsed++
            built = cut.questions
            // 有些 LLM 把多道题挤进单条 analysis 里（实测第5章 29-38 题嵌在 Q22-Q28 的解析中），
            // 需要拆出来作为独立题目，否则永远丢失。
            built = extractEmbeddedQuestions(built)
            sheetProblems.push(...cut.problems)
            if (cut.dropped > 0) {
              // 锚点协议：模型抄的锚点在原文里搜不到才会丢。原因通常是原文该处 OCR 已损坏，
              // 模型按语义「补」出了一句通顺的话——我们宁可丢，也不拿它顶替原文。
              sheetProblems.push(
                `${cut.dropped} 道题的锚点在原文中搜不到被丢弃（多为该段 OCR 已损坏，模型据语义补写，不能采信）`,
              )
            }
            // 对照：把正则结果和 LLM 结果并排列进报告，差异靠人看
            const regexTotal = regexSheet.groups.reduce((n, g) => n + g.questions.length, 0)
            if (cut.questionCount !== regexBinding.matched + regexBinding.missing.length) {
              sheetProblems.push(
                `与正则对照：正则切出 ${regexTotal} 题、配上 ${regexBinding.matched} 个答案；` +
                  `LLM 切出 ${cut.questionCount} 题、配上 ${cut.answerCount} 个答案`,
              )
            }
            // 数量闸门：锚点协议要模型**逐题**抄录题干/答案开头，小模型会跳读。
            // 实测 2026-12-07 第六章（bolt-e4b）：域名系统 16 题只切 2 题、文件传输 18→4、
            // 电子邮件 15→12、万维网 23→4，72 题丢了 50 道，而报告只有一行「与正则对照」，
            // 看起来像正常差异。丢题是静默的，必须按数量回退，宁可走正则也不接受腰斩。
            // 阈值 0.7：正则口径会把「例 6-1」之类非题也数进去，所以留 30% 余量。
            if (regexTotal > 0 && built.length < Math.floor(regexTotal * 0.7)) {
              built = buildQuestions(regexSheet, regexBinding, meta)
              usedLlm = false
              sheetLlmUsed-- // 上面已经计过一次「走了 LLM」，回退后要撤回，否则统计说谎
              sheetLlmFallback++
              sheetProblems.push(
                `LLM 只切出 ${cut.questionCount} 题（正则口径 ${regexTotal} 题，低于 70%）→ 本节改用正则切分，避免静默丢题`,
              )
            }
          } else {
            sheetLlmFallback++
            sheetProblems.push('LLM 切分未通过（调用失败或校验不过），本节已降级回正则切分')
          }
        } catch (err) {
          sheetLlmFallback++
          sheetProblems.push(`LLM 切分异常降级回正则：${(err as Error).message.slice(0, 160)}`)
        }
      } else if (!answer) {
        sheetLlmFallback++
      }

      answersMissing += built.filter((q) => q.answer_origin === 'missing').length
      for (const q of built) {
        questions.push({
          exercise_path: exercise.path,
          attach_path: exercise.parentPath ?? exercise.path,
          question: attachPaperFields(q),
        })
      }
      sheets.push({
        path: exercise.path,
        questions: built.length,
        matched: usedLlm ? built.filter((q) => q.answer_origin !== 'missing').length : regexBinding.matched,
        missing: regexBinding.missing,
        extra: regexBinding.extra,
        warnings: [...regexSheet.warnings, ...(answer ? [] : []), ...sheetProblems],
        via: usedLlm ? 'llm' : 'regex',
      })
      if (built.length === 0) {
        warnings.push(`习题节「${exercise.path}」一题都没切出来（结构可能不是「题号 + 选项」）`)
      }
      for (const p of sheetProblems) warnings.push(`${exercise.path}：${p}`)
      if (!answer) {
        // 按「材料一定有答案」的前提，这里不是「这份材料没答案」，而是流水线没接上答案节：
        // 要么章节分类没认出答案节，要么它和习题节没配成对。报成缺陷口吻，别当常态。
        warnings.push(
          `习题节「${exercise.path}」没有配套的答案节，${built.length} 道题全被标成 answer_missing —— ` +
            `材料通常是有答案的，这属于流水线缺陷（答案节未被识别 / 未与习题节配对），请检查目录切分`,
        )
      }
    }
    if (sheetLlmUsed > 0 || sheetLlmFallback > 0) {
      opts.onProgress?.(`  ↳ 题目切分：LLM ${sheetLlmUsed} 节，降级正则 ${sheetLlmFallback} 节`)
    }
  }

  const nodes = buildKnowledgeTree(chapters, extracted, { skipKinds: ['exercise', 'answer'] })
  // 标题对齐：整形每轮都给同一批节点换个说法，先让模型把「换了说法的」改回库里原标题，
  // 后面的同父/跨层匹配才认得出来。只改标题，正文比对仍由 KnowledgeMerger 独立负责。
  let alignedNodes = nodes
  let aligned = 0
  if (opts.align !== false) {
    const existing = graph
      ? graph.existingNodes(nodes.map((n) => n.title))
      : collectExistingNodes(opts.db, opts.parentId, nodes.map((n) => n.title))
    if (existing.length > 0) {
      try {
        const ap = await alignTitles(alignedNodes, existing, {
          ...(opts.cfg ? { cfg: opts.cfg } : {}),
          ...(opts.chat ? { chat: opts.chat } : {}),
        })
        warnings.push(...ap.warnings)
        const r = applyAlign(alignedNodes, ap)
        alignedNodes = r.nodes
        aligned = r.applied
        if (aligned > 0) opts.onProgress?.(`  ↳ 标题对齐：${aligned} 个节点改回库里原标题`)
      } catch (err) {
        // 对齐是「锦上添花」，失败不该让整章录不进去——但要留下痕迹
        const code = err instanceof LLMError ? err.code : 'ALIGN_FAILED'
        warnings.push(`标题对齐失败（${code}），本次按原样匹配：${(err as Error).message.slice(0, 160)}`)
      }
    }
  }

  // 语义对回：结构匹配（同父同名 / 子节点签名 / 本节同名）认不出的两类情况在这里补——
  // ① 同一个知识换了名字或换粒度（库里一个合集 ↔ 新材料拆成几个单点）；
  // ② 新材料的长节点其实是库里几个节点的上位分组（该把旧的挂过来，而不是并排建）。
  // 只在结构匹配落空时发言，所以能对上的节点一条都不会被改判。
  let semantic: Map<string, SemDecision> | undefined
  let semanticMatched = 0
  let reconcileMatched = 0
  const wantSemantic = opts.semantic !== false && !opts.skipKnowledge
  const wantReconcile = opts.reconcile !== false && !opts.skipKnowledge

  // 一次 probe 同时服务语义对回与增量比对：两者都只关心「结构匹配没认出来的节点」。
  // 整棵子树的 embedding 实测要三分钟（343 个节点、3 批），先探一眼再决定花不花。
  let createUids = new Set<string>()
  if ((wantSemantic || wantReconcile) && !opts.skipKnowledge) {
    const probe = new KnowledgeMerger(opts.db).plan(opts.parentId, alignedNodes, {
      reportMissing: false,
      ...(opts.reparent ? { reparent: true } : {}),
    })
    // ops 里的 node 带稳定 uid；conflict 不在 ops，但它的 item 有 title——按标题回查补齐
    for (const op of probe.ops ?? []) {
      if (op.action === 'create' && op.node?.uid) createUids.add(op.node.uid)
    }
    if (probe.counts.create === 0) {
      opts.onProgress?.('  ↳ 语义对回：本次没有新建候选，跳过（省一次全子树 embedding）')
    } else {
      // 召回池收窄到本章容器（找不到就退回挂载点）：跨章的「同名概念」不该参与本章判决
      const scope = semanticScopeId(opts.db, opts.parentId, alignedNodes)
      if (wantSemantic) {
        try {
          const sr = await semanticReconcile(opts.db, scope, alignedNodes, {
            ...(graph ? { subtree: graph.subtreeUnder(scope) } : {}),
            ...(opts.cfg ? { cfg: opts.cfg } : {}),
            ...(opts.chat ? { chat: opts.chat } : {}),
            ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
          })
          warnings.push(...sr.warnings)
          if (sr.decisions.size > 0) semantic = new Map(sr.decisions)
          semanticMatched = sr.decisions.size
          if (sr.stats.recalled > 0) {
            opts.onProgress?.(
              `  ↳ 语义对回：召回 ${sr.stats.recalled} 个候选 / 命中 ${sr.decisions.size} / 判否 ${sr.rejected}`,
            )
          }
        } catch (err) {
          // 语义层是增强，失败不该让整章录不进去——留痕后按纯结构匹配继续
          warnings.push(`语义对回失败（${(err as Error).message.slice(0, 160)}），本次只用结构匹配`)
        }
      }
      // 增量比对认领：只对 probe 判 create 的节点做正文级比对，确认同义后放行同名正主预留。
      // 决策覆盖 semantic 的同 uid 结果（force 版更可信：正文逐字比对过）。
      if (wantReconcile && createUids.size > 0) {
        try {
          const rr = await reconcileUpdates(opts.db, scope, alignedNodes, createUids, {
            ...(graph ? { subtree: graph.subtreeUnder(scope) } : {}),
            ...(opts.cfg ? { cfg: opts.cfg } : {}),
            ...(opts.chat ? { chat: opts.chat } : {}),
            ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
          })
          warnings.push(...rr.warnings)
          const merged = new Map(semantic ?? [])
          for (const [uid, d] of rr.decisions) merged.set(uid, d)
          if (merged.size > 0) semantic = merged
          reconcileMatched = rr.stats.adopted
          if (rr.stats.compared > 0) {
            opts.onProgress?.(
              `  ↳ 增量比对：${rr.stats.compared} 个新建候选正文比对，认领 ${rr.stats.adopted} / 保持新建 ${rr.rejected}`,
            )
          }
        } catch (err) {
          warnings.push(`增量比对失败（${(err as Error).message.slice(0, 160)}），本次不放行同名正主预留`)
        }
      }
    }
  }

  // reportMissing 关掉：这是按章分批的录入，库里其余章节本来就不在本批范围内
  const knowledge = new KnowledgeMerger(opts.db).plan(opts.parentId, alignedNodes, {
    reportMissing: false,
    ...(opts.reparent ? { reparent: true } : {}),
    ...(semantic ? { semantic } : {}),
    // 增量流水线：认领后只有追加/新建，不留 conflict。`--no-full-coverage` 才恢复冲突裁决
    ...(opts.fullCoverage === false ? {} : { fullCoverage: true }),
  })

  const knowledgeNodes = knowledge.items.filter((i) => i.action !== 'missing').length
  return {
    parent_id: opts.parentId,
    knowledge,
    questions,
    sheets,
    counts,
    warnings,
    ...(graph ? { graph_context: graph.snapshot() } : {}),
    failed_sections: failedSections,
    stats: {
      knowledge_sections: knowledgeSections,
      knowledge_nodes: knowledgeNodes,
      questions: questions.length,
      answers_missing: answersMissing,
      needs_review: questions.filter((q) => q.question.needs_review).length,
      sections_failed: failedSections.length,
      aligned,
      semantic_matched: semanticMatched,
      reconcile_matched: reconcileMatched,
      cached_sections: cachedSections,
      cached_guides: cachedGuides,
    },
  }
}

/**
 * 计划能不能落库。返回 null 表示可以，否则返回要打印的拒绝理由。
 *
 * 为什么要拦：一次「抽了 10 节、其中 1 节网络断了」的计划，落库后库里是
 * 8 节新结构 + 1 节旧结构的混合体，而 CLI 只会在滚动日志里留一行警告；
 * 下次再跑，那节要么被当成 conflict（正文都有内容），要么整章重来。
 * 显式 `--allow-partial` 才能过——把手动接受变成一个动作，而不是一个疏忽。
 */
export function incompletePlanReason(plan: UnifiedPlan): string | null {
  const failed = plan.failed_sections ?? []
  if (failed.length === 0) return null
  const lines = failed.map((f) => `  · ${f.path}（${f.code}）`)
  // 有检查点时，补跑是**便宜**的（成功的那几节不花 token），所以优先推荐「整条命令再跑一次」；
  // 没有检查点（老计划 / --no-extract-cache）才退回到单节补跑。
  const cached = plan.stats?.cached_sections ?? 0
  const guidance =
    cached > 0
      ? `直接再跑一次同一命令：已抽好的 ${cached} 节走检查点，只会重试失败的那 ${failed.length} 节。`
      : `先补跑（--section <标签>）再落库；确实要接受半成品就加 --allow-partial。`
  return (
    `计划不完整：${failed.length} 节抽取失败，落库后这些节会保留库里的旧结构。\n` +
    `${lines.join('\n')}\n` +
    guidance
  )
}

/**
 * `plan` 需要 DB 连接（要读同父兄弟做比对），所以 `UnifiedOptions.db` 是必填——
 * 没有库的计划只能「全部 create」，那是骗人的预检结论。
 */

function toFlat(e: Entry): FlatSection {
  return {
    ...e.sec,
    path: e.path,
    path_key: e.path,
    depth: e.path.split(' / ').length,
  }
}

export interface UnifiedApplyResult {
  knowledge: MergeApplyResult
  questions: {
    created: number
    skipped: number
    merged: number
    ids: string[]
    batch_id: string
    /**
     * 待挂载的题。落库阶段**不建挂载边**——归属由挂载阶段（模型判）决定，
     * 这里只留下「万一模型也说不上来该挂哪」时的兜底目标（题目所属的节）。
     */
    pending_link: PendingLink[]
  }
  /** R61：卷落库结果。`paper_id` 为空 = 本次没建卷（题全进散题池）。 */
  paper: {
    paper_id: string
    /** 挂进卷的题数 */
    attached: number
    /** 卷相关的告知（如「复用了上次预检留下的卷」），调用方应转成 warnings 展示 */
    warnings: string[]
  }
}

export interface PendingLink {
  /** 在 `plan.questions` 里的下标 */
  index: number
  question_id: string
  /** 兜底节点：题目所属的节（模型一个都没选中时退回这里） */
  fallback_id: string
  /** 兜底节点路径，打印用 */
  attach_path: string
}

/**
 * 落库：先建/更新知识点树，再建题。
 *
 * **建题时不建挂载边**。早先的写法是按文档结构直接写一条 `source='import'` 的边
 * （习题节 1.1.7 归 1.1），结果是 20 道题全挂在「1.1 计算机网络概述」这一个容器上，
 * 下面的原子点一道题都没有；而且这条粗边排在 `question_knowledge` 最前面，
 * 答题记掌握度取「第一条边」时永远落在容器上。
 *
 * 现在归属交给挂载阶段（`linkIngestedQuestions`，模型从知识点树里挑），
 * 没挂上的题才退回这里留下的兜底边。
 */
export function applyUnifiedPlan(
  db: DB,
  plan: UnifiedPlan,
  opts: {
    sourceHash?: string
    /**
     * R61：卷信息。传了才建卷 + 给题写卷归属；省略 = 全进散题池（老行为，零回归）。
     *
     * `kind` 由调用方按材料性质给（试卷 → `exam`、讲义习题集 → `collection`）。
     * 不在这里自动判断：同一份 PDF 既可能是期末卷也可能是练习册，猜错会让
     * 「按卷」视图里出现一张性质相反的卷。
     */
    paper?: {
      title: string
      kind?: PaperKind
      year?: number | null
      term?: string
      subject?: string
      org?: string
      sourceFile?: string
      confirmed?: boolean
    }
  } = {},
): UnifiedApplyResult {
  // 录入路径显式打开逐条容错：一个节点写失败（约束/类型/并发删除）不该把整章回滚成 0 节。
  // 失败的节点连同其子树跳过，逐条进 `failed`，由调用方打印并决定是否退出码非零。
  const kr = new KnowledgeMerger(db).apply(plan.knowledge, { dryRun: false, tolerateItemErrors: true })

  const parentTitle = new KnowledgeRepository(db).findById(plan.parent_id)?.title ?? ''
  const idByPath = new Map<string, string>()
  for (const it of plan.knowledge.items) {
    if (it.knowledge_id && it.action !== 'missing') idByPath.set(it.path, it.knowledge_id)
  }
  for (const [p, id] of kr.by_path) idByPath.set(p, id)

  // 把本次上下文包里的 planned 节点换成真实 id：后续挂载 / 同会话对话看到的是
  // 「刚刚建好的那棵树」，不是一批没有 id 的占位节点。这一步只改内存快照。
  if (plan.graph_context) {
    const ctx = GraphContext.fromSnapshot(plan.graph_context)
    const snap = ctx.snapshot()
    const nodesById = new Map(snap.nodes.map((n) => [n.id, n]))
    const relativePath = (id: string): string => {
      const parts: string[] = []
      let cur: string | null = id
      const seen = new Set<string>()
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        const n = nodesById.get(cur)
        if (!n || n.id === ctx.rootId) break
        parts.unshift(n.title)
        cur = n.parent
      }
      return parts.join(' / ')
    }
    const idMap = new Map<string, string>()
    for (const n of snap.nodes) {
      if (n.state !== 'planned') continue
      const real = kr.by_path.get(relativePath(n.id)) ?? idByPath.get(relativePath(n.id))
      if (real) idMap.set(n.alias, real)
    }
    if (idMap.size > 0) ctx.applyIdMap(idMap)
    plan.graph_context = ctx.snapshot()
  }

  // R61：建卷 + 大题。大题顺序取**计划里题目首次出现的顺序**——
  // 那正是卷面顺序（`exercise-sheet` 切出来的 groups 天然有序）。
  // 不用 `Object.keys` 之类的无序结构，也不重排，否则卷面顺序会漂。
  let paperCtx: PaperContext | null = null
  const paperWarnings: string[] = []
  if (opts.paper && plan.questions.length > 0) {
    const partTitles: string[] = []
    const seenPart = new Set<string>()
    for (const qa of plan.questions) {
      // `BuiltQuestion` 上这个字段叫 `group`（原文里的题头，如「一、单项选择题」）；
      // `ExtractedQuestion` 上叫 `paper_part`。这里在 `plan.questions` 上取，用 group。
      const t = (qa.question.group ?? '').trim()
      if (!t || seenPart.has(t)) continue
      seenPart.add(t)
      partTitles.push(t)
    }
    paperCtx = new PaperPlanner(db).plan(
      {
        db,
        // 卷的 identity_key 与题目的 sourceHash 同一个口径：即「同一份材料」。
        // 这样「这份卷子导过没有」与「这批题导过没有」是同一个判断。
        ...(opts.sourceHash ? { identityKey: opts.sourceHash } : {}),
        title: opts.paper.title,
        ...(opts.paper.kind ? { kind: opts.paper.kind } : {}),
        ...(opts.paper.year !== undefined ? { year: opts.paper.year } : {}),
        ...(opts.paper.term ? { term: opts.paper.term } : {}),
        ...(opts.paper.subject ? { subject: opts.paper.subject } : {}),
        ...(opts.paper.org ? { org: opts.paper.org } : {}),
        ...(opts.paper.sourceFile ? { sourceFile: opts.paper.sourceFile } : {}),
        ...(opts.paper.confirmed !== undefined ? { confirmed: opts.paper.confirmed } : {}),
      },
      partTitles,
    )
    if (paperCtx) paperWarnings.push(...paperCtx.warnings)
  }

  const qr = applyQuestions(
    db,
    // 必须过 `attachPaperFields`：计划可能是从 JSON 读回来的（`know-ingest --from-plan`），
    // 那里题只有 `group`/`no`，没有 `paper_part`/`question_no`。
    plan.questions.map((q) => attachPaperFields(q.question)),
    {
      allowPartial: true,
      ...(opts.sourceHash ? { sourceHash: opts.sourceHash } : {}),
      ...(paperCtx ? { paper: paperCtx } : {}),
    },
  )

  const pending: PendingLink[] = []
  for (const item of qr.items) {
    if (item.status !== 'created' || !item.question_id) continue
    const qa = plan.questions[item.index]
    if (!qa) continue
    const full = parentTitle ? `${parentTitle} / ${qa.attach_path}` : qa.attach_path
    pending.push({
      index: item.index,
      question_id: item.question_id,
      fallback_id: idByPath.get(full) ?? plan.parent_id,
      attach_path: full,
    })
  }

  return {
    knowledge: kr,
    questions: {
      created: qr.created,
      skipped: qr.skipped,
      merged: qr.merged,
      ids: qr.ids,
      batch_id: qr.batch_id,
      pending_link: pending,
    },
    // R61：卷结果（没传 paper 时 paper_id 为空、attached 为 0）
    paper: {
      paper_id: qr.paper_id,
      attached: qr.paper_attached,
      warnings: paperWarnings,
    },
  }
}

export interface LinkStageResult {
  /** 至少挂上一条 AI 边的题数 */
  linked: number
  /** 写出的 AI 边数 */
  links: number
  /** 模型没挂上、退回结构兜底边的题数 */
  fallback: number
  /** 参与选择的树节点数 / 模型调用次数 */
  nodes: number
  llm_calls: number
  /** 整批调用失败的批次数（这些题会走兜底边，但结果要报出来） */
  judge_failed: number
  /** 上下文树复用失败等降级说明（不该改变挂载结论，但要留痕） */
  warnings?: string[]
}

/**
 * 挂载候选树的范围：**本次建出来的那一章**，不是挂载点。
 *
 * 挂载点常常是「计算机网络」这种书级容器，下面挂着别的章节（实测 235 个节点）——
 * 拿它当 scope，模型会把第一章的题挂到「可靠数据传输原理」这种别的章的概念上（实测 7 条）。
 * 本次计划里顶层（`parent_id === plan.parent_id`）只建了一个节点时，就收在它下面；
 * 建了多个（多章一起录）或一个都没建（只跑题目）时退回挂载点。
 */
function scopeIdOf(plan: UnifiedPlan, applied: UnifiedApplyResult): string {
  const tops = plan.knowledge.items.filter((i) => i.parent_id === plan.parent_id)
  const ids = tops
    .map((i) => applied.knowledge.by_path.get(i.path) ?? i.knowledge_id)
    .filter((x): x is string => typeof x === 'string' && x.length > 0)
  return ids.length === 1 ? ids[0]! : plan.parent_id
}

/**
 * 挂载阶段：让模型从知识点树里选题该挂在哪。
 *
 * 三条约束都来自 R40 的实测结论：
 *   1. **只回答树里的编号**（整棵树编号摊平喂进去），不让它自由起名再拿标题去匹配；
 *   2. `scopeId` 收敛到本次录进来的子树——整库 800+ 节点既超预算，也会把题挂到别的章节；
 *   3. **宁可少挂**：一个都没选中就退回结构兜底边（题目所属的节），不留孤儿题。
 */
export async function linkIngestedQuestions(
  db: DB,
  plan: UnifiedPlan,
  applied: UnifiedApplyResult,
  opts: {
    cfg?: LLMConfig
    chat?: ChatFn
    minConfidence?: number
    batchSize?: number
    maxPicks?: number
    /** 复用本次录入的上下文包；省略时挂载阶段自己读全库（老行为） */
    graphContext?: GraphContext
  } = {},
): Promise<LinkStageResult> {
  const pending = applied.questions.pending_link
  const empty: LinkStageResult = { linked: 0, links: 0, fallback: 0, nodes: 0, llm_calls: 0, judge_failed: 0 }
  if (pending.length === 0) return empty

  const inputs: LinkInput[] = pending.map((p) => {
    const q = plan.questions[p.index]?.question
    return {
      question_id: p.question_id,
      content: q?.content ?? '',
      ...(q?.options?.length ? { options: q.options } : {}),
      ...(q?.answer ? { answer: q.answer } : {}),
      ...(q?.type ? { type: q.type } : {}),
    }
  })

  const scopeId = scopeIdOf(plan, applied)
  const contextWarnings: string[] = []
  let reusedTree: ReturnType<GraphContext['outlineTree']> | undefined
  if (opts.graphContext) {
    try {
      reusedTree = opts.graphContext.outlineTree(scopeId)
    } catch (err) {
      // 预算/范围不适配时退回读库，不让上下文层改变挂载结果
      contextWarnings.push(`上下文树复用失败，挂载阶段按全库读树：${(err as Error).message.slice(0, 160)}`)
    }
  }
  const res = await linkQuestions(db, inputs, {
    ...(reusedTree ? { tree: reusedTree } : {}),
    ...(opts.cfg ? { cfg: opts.cfg } : {}),
    ...(opts.chat ? { chat: opts.chat } : {}),
    scopeId,
    ...(opts.minConfidence !== undefined ? { minConfidence: opts.minConfidence } : {}),
    ...(opts.batchSize !== undefined ? { batchSize: opts.batchSize } : {}),
    ...(opts.maxPicks !== undefined ? { maxPicks: opts.maxPicks } : {}),
  })
  const written = applyLinks(db, res.decisions, (i) => inputs[i]?.question_id, { source: 'ai' })

  const repo = new QuestionRepository(db)
  let fallback = 0
  for (const d of res.decisions) {
    if (d.picks.length > 0) continue
    const p = pending[d.index]
    if (!p) continue
    // 「已有挂载，跳过」也会得到 `picks: []`——不能把它当成「模型没选中」，
    // 否则同一份计划重跑一次就给每题再叠一条兜底边（16-10 就是钉这个的）。
    // R61：用 `liveKnowledgeIds`——失效边（指向已删节点）不算「已有挂载」，
    // 否则这些题既挂不上新边、又留着死边，永远没归属。
    if (repo.liveKnowledgeIds(p.question_id).length > 0) continue
    if (repo.addKnowledgeLink(p.question_id, p.fallback_id, 'import', 1)) fallback++
  }

  return {
    linked: written.questions,
    links: written.links,
    fallback,
    nodes: res.stats.nodes,
    llm_calls: res.stats.llm_calls,
    judge_failed: res.stats.judge_failed,
    ...(contextWarnings.length ? { warnings: contextWarnings } : {}),
  }
}

/**
 * 把 LLM 把多道题挤进单条 `analysis` 里的情况拆开为独立题目。
 *
 * 现象：模型把原文中连续的若干道题（如第5章的 29-38 题）全部塞进某一道题的
 * `analysis` 字段里，格式如：
 *   ...解析正文...\n\n29. C  \nTCP提供的是可靠的字节流传输服务...\n\n30. C  \n...
 *
 * 算法：扫描每条 BuiltQuestion 的 `analysis`，找到 `\n\n{num}. {letter}\n\n` 这样的
 * 题号+答案标记，把标记前后的内容切分成多条题目。新建题目沿用父题的 group/type/difficulty/source_detail，
 * 但 content/options/answer/analysis 从原文片段重新解析。
 *
 * 注意：options 字段在 LLM 输出里通常已经是数组，嵌入文本里没有选项，所以新题的 options 为空，
 * type 设为 'single'（单选，最常见），answer 从标记后的字母提取。
 */
function extractEmbeddedQuestions(built: BuiltQuestion[]): BuiltQuestion[] {
  const OUT: BuiltQuestion[] = []
  const EMBED_Q_RE = /\n\s*(\d{1,2})\.\s*([ABCD])\s*\n/g // \n 29. C \n (全局，供 matchAll 使用)

  for (const q of built) {
    const analysis = q.analysis ?? ''
    const matches = [...analysis.matchAll(EMBED_Q_RE)]
    let embeddedCount = 0

    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]
      if (!m) continue
      const qNo = m[1]
      const qAns = m[2]

      // 下一个标记或字符串结束作为边界
      const nextMatch = matches[i + 1]
      const postEnd = nextMatch ? nextMatch.index : analysis.length
      const postText = analysis.slice((m.index ?? 0) + m[0].length, postEnd).trim()

      // 嵌入题的题干在标记之后的文本中
      const stem = postText

      if (stem.length >= 6 && qNo && qAns) {
        // 构造嵌入题
        const embedded: BuiltQuestion = {
          no: qNo.padStart(2, '0'),
          group: q.group,
          content: stem,
          options: [],
          type: 'single',
          answer: qAns,
          answer_origin: 'original',
          analysis: '',
          difficulty: q.difficulty,
          source_detail: q.source_detail,
          needs_review: true, // 标记需要人工复核，因为是从解析里拆出来的
          issues: [...q.issues, '从父题解析字段拆分（LLM 打包）'],
        }
        OUT.push(embedded)
        embeddedCount++
      }
    }

    // 保留父题（其 analysis 中嵌入部分已被拆出，但保留原文以便对照）
    OUT.push(q)

    if (embeddedCount > 0) {
      console.error(`[extractEmbeddedQuestions] 父题 ${q.no} 的 analysis 中拆出 ${embeddedCount} 道嵌入题`)
    }
  }

  return OUT
}
