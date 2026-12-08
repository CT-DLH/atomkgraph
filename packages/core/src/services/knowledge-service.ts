// 知识库服务（唯一业务实现处，计划书模块1/3）
// 职责：编排 Repository + 布局算法，提供构建、树/列表查询、讲解取数等业务能力。

import type {
  Knowledge,
  KnowledgeType,
  KnowledgeSource,
  KnowledgeRevision,
  KnowledgeVisual,
  KnowledgeNav,
  KnowledgeNavNode,
  Relation,
  ReferenceMatch,
  ReferenceSearchHit,
  ReferenceSearchResult,
} from '@atomkgraph/shared'
// R24：参考文献归一（纯函数，放 shared 是因为 web 读侧也要用同一套合成规则）
// R27：再加检索匹配——同样必须让 core（写）与 web（读）共用一套规则。
// R28：Markdown/LaTeX 渲染体检——写路径返回 `md_check`，让 AI 立刻知道正文渲染是否正常。
// R53：交互可视化归一——与 references 同理，写路径唯一入口，读侧不归一（R23 的教训）。
import {
  normalizeReferences,
  normalizeVisualizations,
  MAX_VISUALIZATIONS,
  matchReferences,
  checkContentMarkdown,
  type MarkdownCheckResult,
  applyTextAppend,
  applyTextSearchReplace,
  applyItemSearchReplace,
  applyItemUpsert,
  applyItemRemove,
  FieldOpError,
  type ItemAdapter,
} from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository, type UpdateKnowledgeInput } from '../repositories/knowledge-repo.js'
import { QuestionRepository, type QuestionReassignPlan } from '../repositories/question-repo.js'
import { TagRepository } from '../repositories/tag-repo.js'
import {
  RelationRepository,
  type CreateRelationInput,
  type UpdateRelationInput,
} from '../repositories/relation-repo.js'
import { RevisionRepository } from '../repositories/revision-repo.js'
import { contentHash } from '../db/util.js'
import { assignPosition, assignOrphanPosition, SpatialGrid, type PositionedNode } from '../layout.js'

// ---------------------------------------------------------------------------
// R18：字段级操作的共用定义
//
// 这三件事此前只能「整体读-改-写」，是最频繁踩到的摩擦点：
//   1. 给已有标签的节点**追加**一个标签 → tag_mode: "add"（不必先读出来合并）；
//   2. 改长文里一个系数 → content_search_replace（不必重发整篇）；
//   3. knowledge_type 到底有哪些合法值 → 不再靠猜，非法值直接 400。
// ---------------------------------------------------------------------------

/**
 * 合法的知识形态枚举（与 `@atomkgraph/shared` 的 `KnowledgeType` 保持一致，
 * 也与 `db/schema.ts` 的默认值注释、`llm/split-prompt.ts` 的拆解规范一致）。
 *
 * 写入时会做「去空白 + 转小写」归一；不在表内则拒绝（400），
 * 避免 AI 随手写 `concept` / `method` / `theorem` 被静默存进库污染分类。
 */
export const KNOWLEDGE_TYPES = ['mechanism', 'derivation', 'fact', 'argument', 'skill'] as const

/**
 * 常见「模型会写但库不接受」的 knowledge_type，映射到最接近的合法值。
 *
 * 只用于**报错时的建议**，不用于静默改写：这些词各有明确语义（`method` 是方法、
 * `theorem` 是定理），自动改写会把「方法」悄悄压成「技能」，污染分类且不可逆。
 * 但报错只列 5 个合法值也不够——实测模型被拒后并不总能自己选对，
 * 日志里同一个 `method` 连错两次。所以给一句「你要的是不是 X」。
 *
 * 为什么模型会记成这些词：库中历史上确实存过 `concept`(13) / `method`(9) / `theorem`(3)，
 * 且通用教材普遍用「概念/方法/定理」三分——它记住的是旧口径，不是瞎编。
 */
const KNOWLEDGE_TYPE_HINTS: Record<string, string> = {
  concept: 'fact',
  theorem: 'fact',
  definition: 'fact',
  method: 'skill',
  technique: 'skill',
  procedure: 'skill',
  algorithm: 'mechanism',
  process: 'mechanism',
  proof: 'derivation',
  problem: 'skill',
  exercise: 'skill',
  example: 'fact',
  principle: 'mechanism',
  rule: 'fact',
  model: 'mechanism',
  theory: 'argument',
}

/**
 * 非法 `knowledge_type` 时给出最接近的合法值（没有对应项则返回空串）。
 *
 * 只返回**值**、不返回整句：消息的措辞属于调用点的事，这里保持成一个可断言的纯映射。
 */
export function suggestKnowledgeType(value: unknown): string {
  if (typeof value !== 'string') return ''
  return KNOWLEDGE_TYPE_HINTS[value.trim().toLowerCase()] ?? ''
}

/** 由 {@link suggestKnowledgeType} 拼出可直接接在报错后面的一句（无建议则空串）。 */
export function knowledgeTypeHint(value: unknown): string {
  const hit = suggestKnowledgeType(value)
  return hit ? `；你要的是不是 "${hit}"？` : ''
}

/** 兄弟节点排序步长：新建子节点按 10/20/30… 递减分配，留出插入空间。 */
export const SORT_ORDER_STEP = 10

/** 把任意输入归一为合法 `KnowledgeType`；非法/缺省返回 undefined。 */
export function normalizeKnowledgeType(value: unknown): KnowledgeType | undefined {
  if (typeof value !== 'string') return undefined
  const t = value.trim().toLowerCase()
  return (KNOWLEDGE_TYPES as readonly string[]).includes(t) ? (t as KnowledgeType) : undefined
}

/**
 * 字段级操作的入参校验失败时抛出。HTTP 层捕获后回落 400（调用方传错参数，
 * 不是服务端故障），并带上 `code` 便于程序化处理。
 */
export class KnowledgeValidationError extends Error {
  constructor(
    message: string,
    public code: string = 'INVALID_INPUT',
  ) {
    super(message)
    this.name = 'KnowledgeValidationError'
  }
}

/** `tag_ids` 的三种写入语义。默认（不传 `tag_mode`）为 `replace`，向后兼容。 */
export type TagMode = 'replace' | 'add' | 'remove'

/** `content_search_replace` 的规格：外科手术式替换一处/多处文本。 */
export interface ContentSearchReplace {
  /** 要被替换的**原文片段**（非空，必须精确匹配，含空白与标点）。 */
  old: string
  /** 替换成的文本。 */
  new: string
  /** 是否替换全部出现处，默认 true；`false` 只换第一处。 */
  all?: boolean
}

/**
 * R54 `visualization_search_replace` 的规格：定位**一条**可视化（按 id），
 * 只改它 html 里的一处，不必把整组可视化重发一遍。
 *
 * 与 `content_search_replace` 同一套手感：`old` 找不到就报 400，绝不静默不动。
 */
export interface VisualizationSearchReplace {
  /** 目标可视化的 id（必填）。 */
  id: string
  /** 要被替换的**原文片段**（非空，必须与目标 html 精确匹配）。 */
  old: string
  /** 替换成的文本。 */
  new: string
  /** 是否替换全部出现处，默认 true；`false` 只换第一处。 */
  all?: boolean
}

/**
 * R54 `visualization_upsert` 的规格：按 id **新增或替换一条**可视化，其余不动。
 *
 * - 给了 `id` 且命中：替换那一条（只覆盖传入字段，未传的保持原值）；
 * - 省略 `id`（或 id 不存在）：**追加**一条，自动补一个不冲突的 id。
 *
 * 用途：往节点里补一条演示、或整体重写某一条 html，而不必把其余可视化
 * 一并重发（这正是「整组替换」最烦人的地方）。
 */
export interface VisualizationUpsert {
  /** 目标 id：命中则替换那一条；省略则追加一条新的。 */
  id?: string
  /** 标题；省略则沿用原值（新增时为空白）。 */
  title?: string
  /** 这一条的 HTML 源码（必填）。 */
  html: string
  /** 期望高度（像素）；省略则沿用原值（新增时为默认 16:9）。 */
  height?: number
  /** 一句话说明；省略则沿用原值（新增时为空白）。 */
  description?: string
}

/** R54 `visualization_remove` 的规格：按 id 删掉**一条**可视化，其余不动。 */
export interface VisualizationRemove {
  /** 要删除的可视化 id（必填）。 */
  id: string
}

/**
 * `update()` 的入参：普通可写字段 + R18 的「字段级操作」虚拟字段。
 *
 * 虚拟字段在写库前会被归约成普通字段，不会进入 `knowledge` 表：
 * - `tag_mode` + `tag_ids` —— 标签增 / 删 / 整体替换
 * - `content_append` —— 追加一节（正文最常用的增量操作）
 * - `content_search_replace` —— 只改正文里的一处，不必重发整篇
 * - `before_id` / `after_id` —— 精确插到某个兄弟的前 / 后（自动重排 10/20/30）
 */
export type UpdateKnowledgePatch = UpdateKnowledgeInput & {
  tag_mode?: TagMode
  content_append?: string
  content_search_replace?: ContentSearchReplace
  before_id?: string
  after_id?: string
  /**
   * 对**某一条**可视化（按 id）的 html 做外科手术式替换——不必整组重发。
   * 与 `visualizations`（整体替换）互斥；`old` 找不到会报 400。
   */
  visualization_search_replace?: VisualizationSearchReplace
  /** 按 id 新增 / 替换**一条**可视化，其余保持原值。与 `visualizations` 互斥。 */
  visualization_upsert?: VisualizationUpsert
  /** 按 id 删掉**一条**可视化，其余保持原值。与 `visualizations` 互斥。 */
  visualization_remove?: VisualizationRemove
}

/** 去重并保持首次出现顺序。 */
function dedupe(list: string[]): string[] {
  return [...new Set(list.filter((x) => typeof x === 'string'))]
}

/**
 * 把 shared 原语抛出的 `FieldOpError` 翻译成知识点的 `KnowledgeValidationError`
 * （HTTP 层据此回落 400 并带 `code`）。逻辑本身在 shared，这里只做错误类型对齐。
 */
function translateFieldOp<T>(fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    if (e instanceof FieldOpError) throw new KnowledgeValidationError(e.message, e.code)
    throw e
  }
}

/** 正文外科手术式替换（R55：委托 shared 的 applyTextSearchReplace）。 */
function applySearchReplace(content: string, spec: ContentSearchReplace): string {
  return translateFieldOp(() =>
    applyTextSearchReplace(content, spec, { field: 'content_search_replace', subject: '正文' }),
  )
}

/**
 * R54/R55：可视化的「数组条目」适配器。
 *
 * 三件套（search_replace / upsert / remove）的逻辑全在 shared 的
 * `applyItemSearchReplace` / `applyItemUpsert` / `applyItemRemove` 里实现一次，
 * 这里只描述「可视化」这一实体怎么取 id、怎么读改 html、错误码叫什么。
 * 题目侧的选项 / 多解 / 小问走同一套原语（见 question-repo），不再各写一份。
 */
const VIZ_ADAPTER: ItemAdapter<KnowledgeVisual> = {
  label: '可视化',
  keyOf: (v) => v.id,
  genKey: (list) => {
    let n = list.length + 1
    while (list.some((v) => v.id === `viz-${n}`)) n++
    return `viz-${n}`
  },
  maxItems: MAX_VISUALIZATIONS,
  textOf: (v) => v.html,
  withText: (v, html) => ({ ...v, html }),
  codes: {
    notFound: 'VISUALIZATION_NOT_FOUND',
    emptyKey: 'EMPTY_VISUALIZATION_ID',
    limit: 'VISUALIZATIONS_LIMIT',
  },
}

/** R54：对某一条可视化的 html 做 search/replace（逻辑在 shared）。 */
function applyVisualizationSearchReplace(
  list: KnowledgeVisual[],
  spec: VisualizationSearchReplace,
): KnowledgeVisual[] {
  return translateFieldOp(() => applyItemSearchReplace(list, spec, VIZ_ADAPTER))
}

/**
 * R54：按 id 单条 upsert。id 命中就替换那一条（只覆盖传入字段），
 * 没给 id（或不存在）就**追加**一条并补一个不冲突的 id。其余可视化纹丝不动。
 */
function applyVisualizationUpsert(
  list: KnowledgeVisual[],
  spec: VisualizationUpsert,
): KnowledgeVisual[] {
  return translateFieldOp(() =>
    applyItemUpsert(list, spec, {
      ...VIZ_ADAPTER,
      keyOfSpec: (s) => s.id,
      validate: (s) => {
        if (typeof s.html !== 'string' || s.html.trim() === '') {
          throw new KnowledgeValidationError(
            'visualization_upsert.html 必须是非空字符串',
            'EMPTY_VISUALIZATION_HTML',
          )
        }
      },
      merge: (target, s) => ({
        ...target,
        html: s.html,
        title: s.title !== undefined ? s.title : target.title,
        description: s.description !== undefined ? s.description : target.description,
        ...(s.height !== undefined ? { height: s.height } : {}),
      }),
      build: (id, s) => ({
        id,
        title: s.title ?? '',
        html: s.html,
        ...(s.height !== undefined ? { height: s.height } : {}),
        description: s.description ?? '',
      }),
    }),
  )
}

/** R54：按 id 删掉单条可视化（逻辑在 shared）。 */
function applyVisualizationRemove(
  list: KnowledgeVisual[],
  spec: VisualizationRemove,
): KnowledgeVisual[] {
  return translateFieldOp(() => applyItemRemove(list, spec, VIZ_ADAPTER))
}

/** 同父节点下下一个可用的 `sort_order`（稀疏约定：10/20/30…）。 */
function nextSortOrder(nodes: Knowledge[], parentId: string | null): number {
  let max = 0
  for (const n of nodes) {
    if ((n.parent_id ?? null) === parentId) max = Math.max(max, n.sort_order)
  }
  return max + SORT_ORDER_STEP
}

/** 树视图节点（含子节点递归）。 */
export interface KnowledgeTreeNode {
  knowledge: Knowledge
  children: KnowledgeTreeNode[]
}

/**
 * 树视图的「瘦身版」节点：**只给名称与结构，不给讲解正文**。
 *
 * 为什么需要它：完整 `KnowledgeTreeNode` 每个节点都带 `content`（Markdown 讲解）、
 * `content_hash`、SM-2 参数、阅读计数、时间戳等 20+ 字段。浏览一个几百节点的
 * 知识体系时，正文占返回体积的 95% 以上，而调用方（AI / MCP）此时只想知道
 * 「有哪些节点、怎么组织」——正文需要时再用 `detail(id)` 单点取。
 *
 * 字段全部短名（`id` / `title` / `child_count`），因为这个结构会被直接
 * 序列化进模型上下文，键名本身也是上下文成本。
 */
export interface KnowledgeOutlineNode {
  id: string
  title: string
  /** 直接子节点总数（不受 maxChildren 截断影响，用于判断「下面还有多少」） */
  child_count: number
  knowledge_type: KnowledgeType
  /** R10：未归档的孤立点（渐进式建树暂存区） */
  is_orphan?: true
  /** 标签名（不是 ID）——「#数学 #级数」是判断该挂哪儿的直接线索 */
  tags?: string[]
  /** 仅 includeContent 时返回；默认全文，显式给 contentChars 时才截断 */
  content?: string
  content_truncated?: true
  children?: KnowledgeOutlineNode[]
  /** 子节点因 maxChildren / filter 被截断（还有更多没列出来） */
  truncated?: true
}

/** 树视图瘦身版的返回体（含统计，便于调用方判断要不要继续下钻）。 */
export interface KnowledgeOutline {
  roots: KnowledgeOutlineNode[]
  /** 图谱中未删除的知识点总数 */
  total_nodes: number
  /** 本次实际返回的节点数 */
  returned_nodes: number
  /** 生效的深度上限（null = 不限） */
  depth_limit: number | null
  /** 生效的每节点子节点上限（null = 不限） */
  children_limit: number | null
  /** 生效的标题关键词过滤（null = 无） */
  filter: string | null
}

export interface KnowledgeOutlineOptions {
  /** 展开的最大深度（根为第 1 层）。默认 2；<=0 视为不限。 */
  maxDepth?: number
  /** 每个节点最多返回的子节点数。默认 20；<=0 视为不限。 */
  maxChildren?: number
  /** 标题关键词（大小写不敏感）：只保留标题命中的节点及其祖先链。 */
  filter?: string
  /** 是否带回讲解正文（默认 false）。 */
  includeContent?: boolean
  /** includeContent 时的正文截断长度；**省略 = 不截断**（返回全文）。正整数才截断。 */
  contentChars?: number
}

/** 列表瘦身版：只给「定位 + 判断」所需字段，不含正文。 */
export interface KnowledgeBrief {
  id: string
  title: string
  parent_id: string | null
  knowledge_type: KnowledgeType
  is_orphan: boolean
  tags: string[]
  /** 正文长度（0 = 还没写讲解），提示是否值得再取 detail */
  content_length: number
}

/**
 * 发现页卡片（R13 后续阶段）：列表流用的轻量结构 —— 含面包屑路径、摘要、标签，
 * **不含完整正文**（正文按需用 `detail()` 单点取）。
 */
export interface KnowledgeFeedItem {
  knowledge_id: string
  title: string
  knowledge_type: KnowledgeType
  /** 未归档的孤立点（暂存区条目）。 */
  is_orphan: boolean
  /** 标签名（不是 ID）。 */
  tags: string[]
  /** 从根到父节点的面包屑，如「数学 / 微积分」；顶层节点为空字符串。 */
  path: string
  /** 正文前 N 字（纯文本化后截断），用于卡片摘要。 */
  excerpt: string
  content_length: number
  /** 尚未人工编辑过的（edit_count=0）标记为待审。 */
  edit_count: number
  create_time: string
  update_time: string
}

/** 发现页 feed 的返回体。 */
export interface KnowledgeFeed {
  items: KnowledgeFeedItem[]
  /** 符合条件的总数（不受 limit 限制，用于「加载更多」与计数显示）。 */
  total: number
  limit: number
  offset: number
  sort: 'recent' | 'updated'
}

/**
 * 邻域图上的一个节点（知识点详情页的「小图谱」用）。
 *
 * **不含正文**：详情页已经有正文了，这里只要「谁在谁的上下」这点结构信息。
 */
export interface NeighborhoodNode {
  id: string
  title: string
  knowledge_type: KnowledgeType
  /** 未归档的孤立点（R10 暂存区）。 */
  is_orphan: boolean
  /** 该节点有多少直接子节点（用于绘制「还有更多」的截断标记）。 */
  child_count: number
}

/**
 * 知识点邻域（详情页小图谱）：**祖先链 + 自身 + 一层子节点**。
 *
 * 为什么只取一层子节点、不取整个子树：详情页宽度有限，树一宽就爆版；
 * 而「父在上、子在下」的竖直分层恰好契合阅读直觉。要下钻时点节点即可跳转，
 * 跳转后以新节点为中心重新取邻域——**用跳转代替一次画全**。
 *
 * 孤立点（`is_orphan` 且无父无子）的 `ancestors` 与 `children` 都为空，
 * 前端只画它自己一个框，并给出「去挂载」引导。
 */
export interface Neighborhood {
  /** 中心节点 ID。 */
  center: string
  /** 从根到父节点的祖先链（不含自身），已按层级排好序。 */
  ancestors: NeighborhoodNode[]
  /** 中心节点自身。 */
  node: NeighborhoodNode
  /** 直接子节点（最多 `childLimit` 个）。 */
  children: NeighborhoodNode[]
  /** 子节点真实总数（可能 > children.length，用于「+N 更多」）。 */
  child_total: number
  /** 从根到自身的面包屑标题，如「数学 / 微积分 / 泰勒展开」。 */
  path: string
}

/** `neighborhood()` 的可选项。 */
export interface NeighborhoodOptions {
  /** 向上回溯的最大层数（默认 2，钳制到 [0, 8]）。0 = 不带祖先。 */
  depth?: number
  /** 最多返回多少个子节点（默认 20，钳制到 [1, 100]）。 */
  childLimit?: number
}

export interface CreateKnowledgeWithLayoutInput {
  title: string
  content?: string
  parent_id?: string | null
  tag_ids?: string[]
  knowledge_type?: KnowledgeType
  weight?: number
  difficulty?: number
  source?: KnowledgeSource
  /**
   * R10「渐进式建树」：显式存为未归档的孤立点（走未归档岛落位）。
   *
   * 三态语义（对应三种录入意图）：
   * - `false`（默认）—— 有 `parent_id` → 挂在该父节点下；无 `parent_id` → 它就是**顶层根**（如 数学）
   * - `true` —— 明确标记为未归档：即便将来有了 `parent_id`，在挂接前仍归入「未归档岛」
   * - 挂接后（设了 `parent_id` 并把 `is_orphan` 置 false）自动升级为树中节点
   */
  is_orphan?: boolean
  /** 兄弟节点间的显示顺序（小的在前）。省略则由 `sort_order` 默认 0 + 创建时间兜底。 */
  sort_order?: number
  /** R24 参考文献（引用来源清单）。脏清单会被就地归一（剥列表标记 / 去重 / 去空行）。 */
  references?: string[]
  /** R53 交互可视化（正文下方的可执行 HTML 块）。写入前由服务层归一（剔脏 / 限条数 / 限字节）。 */
  visualizations?: KnowledgeVisual[]
  /**
   * 从既有知识点**继承学习状态**（SM-2 参数 + 阅读统计），用于「重建节点」。
   *
   * 背景：过去要挪一个节点只能「新建 → 搬内容 → 删旧 → 重连关系」，新节点的
   * `repetitions` / `read_count` / `ease_factor` 一律归零，等于把复习进度清空。
   * 传 `copy_from` 让新节点从第一天起就带着旧节点的进度。
   *
   * 除了学习状态，还会继承**本次没有显式指定**的 `difficulty` / `knowledge_type` /
   * `tag_ids`——重建时这些通常也是要跟着走的。`title` / `content` / `parent_id`
   * 永远以入参为准（重建的意义就是改这些）。
   */
  copy_from?: string
}

/** 阅读计数冷却窗口：同一知识点每小时最多计入一次（防刷）。 */
export const READ_COOLDOWN_MS = 60 * 60 * 1000

/** 一次阅读上报的结果。 */
export interface ReadResult {
  knowledge_id: string
  /** 本次是否计入阅读次数（冷却窗口内为 false，仅累加时长） */
  counted: boolean
  read_count: number
  last_read_at: string | null
  read_duration_sec: number
}

/**
 * 移动/改父节点失败时抛出。HTTP 层捕获后回落 400（不是 500——这是调用方
 * 传错了参数，不是服务端故障）。
 */
export class KnowledgeMoveError extends Error {
  constructor(
    message: string,
    public code: 'SELF_PARENT' | 'PARENT_NOT_FOUND' | 'CYCLE' = 'CYCLE',
  ) {
    super(message)
    this.name = 'KnowledgeMoveError'
  }
}

/**
 * 写入**没有真正落库**时抛出。HTTP 层回落 **500**（这是服务端/传输故障，
 * 不是调用方传错参数）。
 *
 * 为什么需要它：曾反复观察到「接口返回成功、`edit_count` 照增、但
 * `content_hash` 纹丝不动」——调用方以为正文写进去了，其实没进库。
 * 这类**静默失败**比直接报错危险得多：不细心的调用方会以为写成功了。
 * 现在服务层在写完后**回读并比对**，不一致就抛这个错，让失败立刻可见。
 */
export class KnowledgeWriteError extends Error {
  constructor(
    message: string,
    public code:
      | 'CONTENT_WRITE_MISMATCH'
      | 'CONTENT_HASH_MISMATCH'
      | 'WRITE_NOT_READABLE'
      | 'REFERENCES_WRITE_MISMATCH'
      | 'VISUALIZATIONS_WRITE_MISMATCH' = 'CONTENT_WRITE_MISMATCH',
  ) {
    super(message)
    this.name = 'KnowledgeWriteError'
  }
}

/**
 * R28：知识点写路径的返回值——实体 + **Markdown/LaTeX 渲染体检**。
 *
 * 为什么挂在返回值上而不是另开一个「检查」接口：写完之后最需要立刻知道的
 * 是「这段正文渲染出来会不会是红色报错 / 原样吐出 `$$`」。让调用方（MCP 的 AI、
 * CLI、web 编辑器）**多打一次请求**去体检，实际上就是没人会去体检。
 *
 * `md_check` 只在**本次确实写了正文**时出现（create 总是出现；update 只在
 * 传了 content / content_append / content_search_replace 时出现）——
 * 只改标签/标题却回一份正文体检，既浪费又容易让人误以为正文被改过。
 */
export type KnowledgeWithCheck = Knowledge & { md_check?: MarkdownCheckResult }

/**
 * 写入后自检：回读的行必须与「本次意图」一致。
 *
 * 这是**写入路径的后置条件**。之所以要在服务层做，是因为「静默丢弃」从返回值上
 * 完全看不出来——返回的字段看起来都是对的，只有比对才能发现正文没进去。
 *
 * 只比对**本次显式提供**的字段：PATCH 没给 `content` 就是「不改正文」，
 * 此时正文不同是正常的（否则每次改标题都会误报）。
 * R24 的 `references` 同理——没给就不比，给了就必须逐条对上。
 * 同理，`content_hash` 自洽性只在本次确实重算过 hash（改了 title 或 content）时校验——
 * 历史行 / 导入行的旧 hash 不在本函数的管辖范围内，不能拿它误伤。
 * （改参考文献**不**重算 hash：hash 只代表正文，见 `KnowledgeRepository.update`。）
 */
function assertWriteLanded(
  row: Knowledge,
  intended: {
    title?: string
    content?: string
    references?: string[]
    visualizations?: KnowledgeVisual[]
  } = {},
): void {
  if (intended.title !== undefined && row.title !== intended.title) {
    throw new KnowledgeWriteError(
      `标题未按预期落库（节点 ${row.knowledge_id}）：期望「${intended.title}」，实际「${row.title}」。`,
    )
  }
  if (intended.content !== undefined && row.content !== intended.content) {
    throw new KnowledgeWriteError(
      `正文未按预期落库（节点 ${row.knowledge_id}）：` +
        `期望 ${intended.content.length} 字符，实际 ${row.content.length} 字符。` +
        `写入可能被静默丢弃，请重试；长文可改用 content_append / content_search_replace 分段写入。`,
    )
  }
  // R24 参考文献：与正文同一条不变量——「返回成功但没写进去」绝不允许。
  // 只比「本次显式给了 references」的情况（PATCH 没给就是不改）。
  if (intended.references !== undefined) {
    const got = row.references ?? []
    if (JSON.stringify(got) !== JSON.stringify(intended.references)) {
      throw new KnowledgeWriteError(
        `参考文献未按预期落库（节点 ${row.knowledge_id}）：` +
          `期望 ${intended.references.length} 条，实际 ${got.length} 条。` +
          `写入可能被静默丢弃，请重试。`,
        'REFERENCES_WRITE_MISMATCH',
      )
    }
  }
  // R53 交互可视化：与参考文献同一条不变量。比对用 JSON 深比较——可视化是对象数组，
  // 逐字段手写比对容易漏掉新增字段（`id`/`height` 之类），JSON.stringify 恰好是
  // 「按同一顺序序列化再比」的等价形式（归一后字段顺序稳定）。
  if (intended.visualizations !== undefined) {
    const got = row.visualizations ?? []
    if (JSON.stringify(got) !== JSON.stringify(intended.visualizations)) {
      throw new KnowledgeWriteError(
        `交互可视化未按预期落库（节点 ${row.knowledge_id}）：` +
          `期望 ${intended.visualizations.length} 条，实际 ${got.length} 条。` +
          `写入可能被静默丢弃，请重试。`,
        'VISUALIZATIONS_WRITE_MISMATCH',
      )
    }
  }
  if (intended.title !== undefined || intended.content !== undefined) {
    const expectHash = contentHash(`${row.title}\n${row.content}`)
    if (row.content_hash !== expectHash) {
      throw new KnowledgeWriteError(
        `写入后 content_hash 与正文不自洽（节点 ${row.knowledge_id}）：` +
          `期望 ${expectHash}，实际 ${row.content_hash}。正文可能未完整落库，请重试。`,
        'CONTENT_HASH_MISMATCH',
      )
    }
  }
}

/**
 * 移动/改挂失败的机器可读原因。
 * 前四个来自环路校验；`ANCHOR_*` 来自 R18 的排序锚点（`before_id`/`after_id`）。
 */
export type MoveErrorCode =
  | 'NOT_FOUND'
  | 'SELF_PARENT'
  | 'PARENT_NOT_FOUND'
  | 'CYCLE'
  | 'ANCHOR_NOT_FOUND'
  | 'ANCHOR_NOT_SIBLING'
  | 'ANCHOR_IS_SELF'

/** `move()` 的结果。 */
export interface MoveResult {
  ok: boolean
  /** 移动后的节点（失败时为 undefined）。 */
  knowledge?: Knowledge
  /** 跟随移动的后代数量（不含自身）。子树越大，这个值越大。 */
  moved_descendants?: number
  error?: string
  code?: MoveErrorCode
}

/** `reparentSubtree()` 的结果。 */
export interface ReparentResult {
  ok: boolean
  mode: 'with_self' | 'children_only'
  /** 实际被改挂的节点 id（`with_self` 时只有一个，就是它自己）。 */
  moved?: string[]
  /** 连带移动的后代总数（含被改挂的那些节点本身）。 */
  moved_descendants?: number
  knowledge?: Knowledge
  error?: string
  code?: MoveErrorCode
}

/** `migrateRelations()` 的结果。 */
export interface MigrateRelationsResult {
  ok: boolean
  /** 成功改指的关系条数。 */
  moved?: number
  /** 因「目标已存在等价关系」或「迁移后变成自环」而删除的条数。 */
  dropped?: number
  error?: string
}

/** `createRelations()` 的逐项结果（与输入同序）。 */
export interface CreateRelationsResult {
  ok: boolean
  results: Array<
    | ({ ok: true; relation: Relation } & { duplicated: boolean })
    | { ok: false; error: string }
  >
}

/** `updateRelation()` 的结果。 */
export interface UpdateRelationServiceResult {
  ok: boolean
  relation?: Relation
  /** 真正发生变化的字段名（值与现状相同的不计入）。 */
  changed?: string[]
  error?: string
}

/** `deleteRelation()` 的结果：把被删的关系**快照**带回来，便于确认与重建。 */
export interface DeleteRelationResult {
  ok: boolean
  relation?: Relation
  error?: string
}

// 文献检索的结果类型定义在 shared（`ReferenceSearchHit` / `ReferenceSearchResult`）：
// web 读侧要按同一形状解析响应，而 web 不依赖 core。这里转出以便调用方沿用。
export type { ReferenceSearchHit, ReferenceSearchResult } from '@atomkgraph/shared'

/** `remove()` 的结果：删除本身成功与否，外加「这一刀下去影响了什么」。 */
export interface RemoveResult {
  ok: boolean
  /** 被上提到祖父节点的直接子节点 id（删除会把子节点上提，不留孤儿）。 */
  reparented_children: string[]
  /**
   * 删除前挂在该节点上的关系（出边 + 入边）。
   *
   * 这些边现在指向一个软删节点，**已经失效但没有被清理**——返回出来是为了
   * 让调用方有机会调 `migrateRelations` 把它们接管到新节点上，而不是静默丢失。
   */
  affected_relations: Relation[]
  /** R26：`dry_run` 预检时为 true——影响面已算出，但**什么都没删**。 */
  dry_run?: boolean
  /**
   * 挂在该节点上的存活题目数（删除前快照）。
   *
   * 不再是「删除阻碍」——节点挂题照删，删除时自动处置这些题目的关联：
   * - 只挂本节点 → 改挂父节点（顶层/父已删则变未关联）
   * - 还挂别的节点 → 只删本节点这条边
   * dry-run 时回填本字段供调用方预检影响面。
   */
  blocked_by_questions?: number
  /**
   * 题目关联的处置方案（dry_run 与真实删除都回填）。
   * 调用方可据此向用户展示「几道题改挂父节点 / 几道变未关联 / 几道只删本节点边」。
   */
  question_reassign?: QuestionReassignPlan
}

/**
 * 一次分裂请求里的一段：从某个分割点起、到下一个分割点前的内容。
 *
 * `title` 必填——分裂出来的子节点必须有自己的名字，否则会得到一堆
 * 「原节点名（2）」，在树里根本认不出是讲什么的。
 */
export interface SplitSegmentInput {
  /** 新子节点的标题（必填，会去空白） */
  title: string
  /**
   * 这一段的内容。省略时按 `split_at` 从原文自动切（见 `KnowledgeService.split`）。
   * 显式给 content 时以它为准——调用方自己切好了更精确的边界。
   */
  content?: string
  /**
   * 分割位置：从原文第几个字符开始算这一段（0 起）。
   *
   * 与 `marker` 二选一，都省略时按 `titles` 顺序均分不行——没有可靠依据，
   * 宁可报错让调用方给准。`marker` 优先。
   */
  split_at?: number
  /**
   * 分割标记：原文里某一行的开头（如 `## 三、展开三个分量`）。
   * 命中第一处作为本段起点，命中不到则报错（不静默落到别的分割点）。
   */
  marker?: string
  /** 本段子节点的知识形态，省略则继承原节点 */
  knowledge_type?: KnowledgeType
}

/**
 * `split()` 的结果。
 *
 * 分裂是「一步多写」的操作（改原节点 + 建 N 个子节点），中途失败必须能看清
 * 已经落了哪些，否则重试会重复建节点。
 */
export interface SplitResult {
  ok: boolean
  /** 原节点（已变成空壳：正文清空、标题保留）。失败时为 undefined。 */
  parent?: Knowledge
  /** 新建出来的子节点（按内容顺序）。 */
  children?: Knowledge[]
  /** 原节点正文被搬走了多少字符（= 切给子节点的总量）。 */
  moved_chars?: number
  /** 原节点剩余正文的字符数（正常分裂应为 0）。 */
  leftover_chars?: number
  /** 各子节点的渲染体检，便于一眼看出公式/表格有没有在切分处被切断。 */
  md_check?: Array<{ knowledge_id: string; title: string; md_check: unknown }>
  /** 失败原因（人类可读）。 */
  error?: string
  /** 失败分类：参数不合法 / 节点不存在 / 分割点非法。 */
  code?: 'NOT_FOUND' | 'NO_SEGMENTS' | 'INVALID_MARKER' | 'EMPTY_SEGMENT' | 'WRITE_FAILED'
}

export class KnowledgeService {
  private repo: KnowledgeRepository
  private questions: QuestionRepository
  private tags: TagRepository
  private relations: RelationRepository
  private revisions: RevisionRepository

  constructor(db: DB) {
    this.repo = new KnowledgeRepository(db)
    this.questions = new QuestionRepository(db)
    this.tags = new TagRepository(db)
    this.relations = new RelationRepository(db)
    this.revisions = new RevisionRepository(db)
  }

  /**
   * 创建知识点并自动分配固定位置（计划书模块2「固定位置增量布局」）。
   *
   * 两条落位路径（R10）：
   * - **有父节点**：以父节点为中心做黄金角螺旋采样，落在父节点周边空地；
   * - **孤立节点**（`parent_id` 为空）：走 `assignOrphanPosition`——以「已有
   *   孤立节点簇的质心」为中心落位，使孤立点自聚成「未归档岛」，与树区域分离。
   *   若沿用普通路径，所有孤立点会在原点 (0,0) 打转并压住树的首根位置。
   *
   * 两种路径都保证局部稳定、不重排已有节点。
   */
  create(input: CreateKnowledgeWithLayoutInput): KnowledgeWithCheck {
    // knowledge_type 校验（R18）：非法值直接拒绝，不静默落库。
    const explicitType = normalizeKnowledgeType(input.knowledge_type)
    if (
      input.knowledge_type !== undefined &&
      input.knowledge_type !== null &&
      explicitType === undefined
    ) {
      throw new KnowledgeValidationError(
        `非法 knowledge_type: ${JSON.stringify(input.knowledge_type)}。` +
          `允许值：${KNOWLEDGE_TYPES.join(' / ')}` +
          knowledgeTypeHint(input.knowledge_type),
        'INVALID_KNOWLEDGE_TYPE',
      )
    }

    // copy_from：从旧节点继承学习状态 + 未显式指定的 difficulty/type/tags。
    // 节点不存在时**静默降级**为不继承（重建源可能已被删），不该因一个可选
    // 便利参数让整个创建失败。
    const donor = input.copy_from ? this.repo.findById(input.copy_from) : null
    const inherited = donor
      ? {
          ease_factor: donor.ease_factor,
          interval_days: donor.interval_days,
          repetitions: donor.repetitions,
          last_review_at: donor.last_review_at,
          read_count: donor.read_count,
          last_read_at: donor.last_read_at,
          read_duration_sec: donor.read_duration_sec,
          difficulty: input.difficulty ?? donor.difficulty,
          knowledge_type: input.knowledge_type ?? donor.knowledge_type,
          tag_ids: input.tag_ids ?? donor.tag_ids,
        }
      : {}

    const existing = this.repo.findAll()
    const positioned: PositionedNode[] = existing.map((k) => ({
      knowledge_id: k.knowledge_id,
      parent_id: k.parent_id,
      pos_x: k.pos_x,
      pos_y: k.pos_y,
      is_orphan: k.is_orphan,
    }))
    const grid = new SpatialGrid()
    for (const p of positioned) grid.add({ x: p.pos_x, y: p.pos_y })

    // 落位路径由 is_orphan 决定（R10），而非「parent_id 是否为空」——
    // 顶层根（数学 / 计算机）与未归档孤立点都是 parent_id=null，但前者要落在
    // 树区域、后者要落在「未归档岛」，必须显式区分。
    const isOrphan = input.is_orphan === true
    let parentCenter: { x: number; y: number } | undefined
    if (input.parent_id) {
      const parent = existing.find((k) => k.knowledge_id === input.parent_id)
      if (parent) parentCenter = { x: parent.pos_x, y: parent.pos_y }
    }

    const pos = isOrphan
      ? assignOrphanPosition(positioned, grid)
      : assignPosition(input.parent_id ?? null, positioned, grid, parentCenter)

    // 兄弟间顺序：未显式指定时按 10/20/30… 递增分配（稀疏约定，给「插到中间」留空间）。
    const sortOrder = input.sort_order ?? nextSortOrder(existing, input.parent_id ?? null)
    // 归一化类型：显式值优先；否则继承值（可能是历史脏数据）也归一，非法则回落默认。
    const finalType = explicitType ?? normalizeKnowledgeType(inherited.knowledge_type)

    const created = this.repo.create({
      title: input.title,
      content: input.content,
      parent_id: input.parent_id ?? null,
      tag_ids: input.tag_ids ?? inherited.tag_ids,
      knowledge_type: finalType,
      weight: input.weight,
      difficulty: input.difficulty ?? inherited.difficulty,
      sort_order: sortOrder,
      pos_x: pos.x,
      pos_y: pos.y,
      source: input.source,
      is_orphan: isOrphan,
      // R24 参考文献：入口处归一一次，之后的写路径与读路径都只面对干净清单。
      references: normalizeReferences(input.references),
      // R53 交互可视化：与参考文献同一套处理——入口归一，读侧不再动。
      visualizations: normalizeVisualizations(input.visualizations),
      // 学习状态：只有 copy_from 命中时才带值，否则这些键是 undefined → 走默认
      ease_factor: inherited.ease_factor,
      interval_days: inherited.interval_days,
      repetitions: inherited.repetitions,
      last_review_at: inherited.last_review_at,
      read_count: inherited.read_count,
      last_read_at: inherited.last_read_at,
      read_duration_sec: inherited.read_duration_sec,
    })

    // 写后自检：`repo.create` 返回的是**内存实体**，必须回读一次确认真的落库。
    // 只信内存对象的话，「写进去但没持久化」这种失败会被完全掩盖。
    const persisted = this.repo.findById(created.knowledge_id)
    if (!persisted) {
      throw new KnowledgeWriteError(
        `知识点创建后无法回读（${created.knowledge_id}），写入未落库。`,
        'WRITE_NOT_READABLE',
      )
    }
    assertWriteLanded(persisted, {
      title: input.title,
      content: input.content,
      references: normalizeReferences(input.references),
      visualizations: normalizeVisualizations(input.visualizations),
    })
    // R28：拿**落库后的正文**做渲染体检（不是入参）——入参可能被归一过，
    // 检查用户真正会看到的那一份才有意义。
    return { ...created, md_check: checkContentMarkdown(persisted.content) }
  }

  get(id: string): Knowledge | null {
    return this.repo.findById(id)
  }

  list(): Knowledge[] {
    return this.repo.findAll()
  }

  /**
   * 孤立知识点列表（R10「未归档岛」）：`parent_id` 为空、尚未归入树的节点。
   *
   * 这些节点是**渐进式建树的暂存区**——用户学到一条知识但还不知道挂在哪个
   * 分支时先记在这里，后续通过标签建议归并或手动挂接升级为树中的节点。
   * 附带其标签名，供侧栏直接展示「#数学 #级数」这样的归属线索。
   */
  orphans(): Array<{ knowledge: Knowledge; tags: Array<{ tag_id: string; name: string }> }> {
    return this.repo
      .findOrphans()
      .map((knowledge) => ({
        knowledge,
        tags: knowledge.tag_ids
          .map((tid) => this.tags.findById(tid))
          .filter((t): t is NonNullable<typeof t> => t !== null)
          .map((t) => ({ tag_id: t.tag_id, name: t.name })),
      }))
      .sort((a, b) => a.knowledge.create_time.localeCompare(b.knowledge.create_time))
  }

  /** 列表视图：扁平数组按 parent_id 组织成森林。 */
  tree(rootId: string | null = null): KnowledgeTreeNode[] {
    const all = this.repo.findAll()
    const byParent = new Map<string | null, Knowledge[]>()
    for (const k of all) {
      const key = k.parent_id
      const arr = byParent.get(key)
      if (arr) arr.push(k)
      else byParent.set(key, [k])
    }
    const build = (parentId: string | null): KnowledgeTreeNode[] =>
      (byParent.get(parentId) ?? [])
        .sort((a, b) => a.sort_order - b.sort_order || a.create_time.localeCompare(b.create_time))
        .map((k) => ({ knowledge: k, children: build(k.knowledge_id) }))
    if (rootId === null) return build(null)
    const root = this.repo.findById(rootId)
    return root ? [{ knowledge: root, children: build(rootId) }] : []
  }

  /**
   * 树视图的导航版：**结构与 `tree()` 逐位相同，只把每个节点裁成 `KnowledgeNav`**。
   *
   * 从 `tree()` 的输出投影（而不是另写一遍 byParent + build），是为了让
   * 「排序规则」「根顺序」只有一份实现——两处各写一份迟早漂成
   * 「侧栏的顺序和详情页的兄弟顺序不一样」。
   *
   * 存在的理由是字节：完整树 995 节点 = 2023KB，其中正文占 80.2%，而侧栏只需要
   * id/title/edit_count。投影后约 162KB。约束见 `KnowledgeNav` 的注释——
   * 这个形状里**没有** content，所以它不可能被误当详情用（也进不了失焦保存的写路径）。
   */
  treeNav(rootId: string | null = null): KnowledgeNavNode[] {
    const nav = (k: Knowledge): KnowledgeNav => ({
      knowledge_id: k.knowledge_id,
      title: k.title,
      parent_id: k.parent_id,
      knowledge_type: k.knowledge_type,
      sort_order: k.sort_order,
      ...(k.is_orphan ? { is_orphan: true } : {}),
      edit_count: k.edit_count,
    })
    const strip = (nodes: KnowledgeTreeNode[]): KnowledgeNavNode[] =>
      nodes.map((n) => ({ knowledge: nav(n.knowledge), children: strip(n.children) }))
    return strip(this.tree(rootId))
  }

  /**
   * 树视图「瘦身版」：只返回名称 / 结构 / 标签，不返回讲解正文。
   *
   * 与 `tree()` 的分工：
   * - `tree()` —— 完整实体（含 content），给 Web 前端渲染详情用；
   * - `outline()` —— 精简骨架，给 AI / MCP 浏览图谱用，正文按需再取 detail。
   *
   * 三道省上下文的闸门：
   * 1. **字段裁剪**：每节点只留 id/title/child_count/type/tags；
   * 2. **深度与广度截断**：`maxDepth`（默认 2 层）+ `maxChildren`（默认 20），
   *    避免宽扇出的大分支一次性灌满上下文；
   * 3. **关键词剪枝**：`filter` 命中标题的节点及其**祖先链**才保留——
   *    找「级数」时不会把整个数学体系都搬回来。
   */
  outline(rootId: string | null = null, opts: KnowledgeOutlineOptions = {}): KnowledgeOutline {
    const all = this.repo.findAll()
    const byParent = new Map<string | null, Knowledge[]>()
    for (const k of all) {
      const arr = byParent.get(k.parent_id)
      if (arr) arr.push(k)
      else byParent.set(k.parent_id, [k])
    }
    const sortSiblings = (arr: Knowledge[]): Knowledge[] =>
      [...arr].sort((a, b) => a.sort_order - b.sort_order || a.create_time.localeCompare(b.create_time))

    const rawMaxDepth = opts.maxDepth ?? 2
    const rawMaxChildren = opts.maxChildren ?? 20
    const depthLimit = rawMaxDepth > 0 ? Math.floor(rawMaxDepth) : null
    const childrenLimit = rawMaxChildren > 0 ? Math.floor(rawMaxChildren) : null
    const filter = opts.filter?.trim().toLowerCase() || null
    const includeContent = opts.includeContent === true
    // 默认**不截断**：省略 contentChars 时返回整篇正文。
    // 此前默认 200 会把长文切成「…所截得的部」这种半截话，调用方（AI）看到
    // 截断标记后往往**直接丢弃**被截掉的部分。传了正整数才截断（并标 content_truncated）。
    const contentLimit =
      opts.contentChars != null && opts.contentChars > 0 ? Math.floor(opts.contentChars) : null

    // 标签名缓存：outline 会遍历大量节点，逐个查库会放大 N 次查询
    const tagNameCache = new Map<string, string>()
    const tagNames = (ids: string[]): string[] =>
      ids
        .map((tid) => {
          if (!tagNameCache.has(tid)) {
            const t = this.tags.findById(tid)
            tagNameCache.set(tid, t?.name ?? '')
          }
          return tagNameCache.get(tid) ?? ''
        })
        .filter((n) => n !== '')

    /**
     * 判断某节点的整棵子树里是否存在标题命中 filter 的节点。
     * 用后序遍历 + 记忆化，命中即短路，代价与命中数成正比而非全树。
     */
    const subtreeHasHit = new Map<string, boolean>()
    const hasHit = (k: Knowledge, guard: Set<string>): boolean => {
      if (filter === null) return true
      const cached = subtreeHasHit.get(k.knowledge_id)
      if (cached !== undefined) return cached
      // 防御脏数据造成的环：环上的节点视为不命中，避免无限递归
      if (guard.has(k.knowledge_id)) return false
      guard.add(k.knowledge_id)
      let hit = k.title.toLowerCase().includes(filter)
      if (!hit) {
        for (const c of byParent.get(k.knowledge_id) ?? []) {
          if (hasHit(c, guard)) {
            hit = true
            break
          }
        }
      }
      guard.delete(k.knowledge_id)
      subtreeHasHit.set(k.knowledge_id, hit)
      return hit
    }

    let returned = 0

    /**
     * 展开路径上的节点 id：用于防御「父指针成环」的脏数据。
     *
     * `hasHit` 只在 filter 生效时才有环保护，但 `build`/`makeNode` 的递归展开
     * 在任何 filter 下都可能顺着环无限下去（脏数据或并发改 parent_id 都可能
     * 造成 A→B→C→A）。因此这里独立维护一条路径集合：节点若已在当前路径上，
     * 就不再展开它的子节点，保留该节点但截断子树。
     */
    const path = new Set<string>()

    /** 构造单个精简节点（含可选子节点递归）。level 为该节点自身所在层（根 = 1）。 */
    const makeNode = (k: Knowledge, level: number): KnowledgeOutlineNode => {
      returned++
      const kids = byParent.get(k.knowledge_id) ?? []
      const node: KnowledgeOutlineNode = {
        id: k.knowledge_id,
        title: k.title,
        child_count: kids.length,
        knowledge_type: k.knowledge_type,
      }
      if (k.is_orphan) node.is_orphan = true
      const tags = tagNames(k.tag_ids)
      if (tags.length > 0) node.tags = tags
      if (includeContent && k.content) {
        if (contentLimit !== null && k.content.length > contentLimit) {
          node.content = `${k.content.slice(0, contentLimit)}…`
          node.content_truncated = true
        } else {
          node.content = k.content
        }
      }
      const inCycle = path.has(k.knowledge_id)
      const mayExpand = !inCycle && (depthLimit === null || level < depthLimit)
      if (mayExpand && kids.length > 0) {
        // 先按 filter 剪枝，再按广度上限截断——两者含义不同，标注也不同
        const kept = kids.filter((c) => hasHit(c, new Set()))
        path.add(k.knowledge_id)
        const children = build(k.knowledge_id, level + 1)
        path.delete(k.knowledge_id)
        if (children.length > 0) {
          node.children = children
          // 因广度上限被砍掉 → 还有更多兄弟节点没列出来
          if (children.length < kept.length) node.truncated = true
        }
      } else if (kids.length > 0) {
        // 深度到底（或成环）但确实还有子节点：明确告诉调用方「还有没列出来的」
        node.truncated = true
      }
      return node
    }

    const build = (parentId: string | null, level: number): KnowledgeOutlineNode[] => {
      const siblings = sortSiblings(byParent.get(parentId) ?? []).filter((k) => hasHit(k, new Set()))
      const shown = childrenLimit === null ? siblings : siblings.slice(0, childrenLimit)
      return shown.map((k) => makeNode(k, level))
    }

    let roots: KnowledgeOutlineNode[]
    if (rootId === null) {
      roots = build(null, 1)
    } else {
      const root = this.repo.findById(rootId)
      roots = root ? [makeNode(root, 1)] : []
    }

    return {
      roots,
      total_nodes: all.length,
      returned_nodes: returned,
      depth_limit: depthLimit,
      children_limit: childrenLimit,
      filter,
    }
  }

  /** 列表瘦身版：只给定位与判断所需字段（不含正文），见 `KnowledgeBrief`。 */
  listBrief(): KnowledgeBrief[] {
    return this.repo.findAll().map((k) => ({
      id: k.knowledge_id,
      title: k.title,
      parent_id: k.parent_id,
      knowledge_type: k.knowledge_type,
      is_orphan: k.is_orphan === true,
      tags: k.tag_ids
        .map((tid) => this.tags.findById(tid)?.name)
        .filter((n): n is string => typeof n === 'string' && n !== ''),
      content_length: k.content.length,
    }))
  }

  /**
   * 发现页 feed（R13 后续阶段）：按时间倒序返回知识卡片，供「最近入库」推荐流。
   *
   * 与 `listBrief()` 的区别：本方法多了排序 + 分页 + 面包屑 + 摘要，且**不返回正文**，
   * 因此图谱变大时不会把全部 content 拉到前端。
   *
   * @param sort  `recent` 按入库时间；`updated` 按最后更新时间
   * @param excludeOrphans 是否过滤掉未归档的孤立点（默认 false，暂存区内容也值得被看到）
   */
  feed(opts: {
    limit?: number
    offset?: number
    sort?: 'recent' | 'updated'
    excludeOrphans?: boolean
    excerptChars?: number
  } = {}): KnowledgeFeed {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100)
    const offset = Math.max(opts.offset ?? 0, 0)
    const sort = opts.sort ?? 'recent'
    const excerptChars = Math.max(opts.excerptChars ?? 120, 0)

    const all = this.repo.findAll()
    const alive = opts.excludeOrphans ? all.filter((k) => !k.is_orphan) : [...all]

    // findAll() 已按 create_time 升序返回。同一时刻批量入库的条目（常见于 AI 拆解一次性
    // 落几十个节点）时间戳完全相同，此时「谁更新」没有时间信息可用 —— 但它们在原数组里
    // 是按入库先后排的。故先反转使「后入库在前」，再用 stable sort（ES2019+ Array.sort
    // 保证稳定）按选定时间倒序：时间戳相等时返回 0，保持反转后的相对顺序。
    // 分页也因此稳定，不会翻页错位或重复。
    const byTime = [...alive].reverse().sort((a, b) => {
      const av = sort === 'updated' ? a.update_time : a.create_time
      const bv = sort === 'updated' ? b.update_time : b.create_time
      if (av === bv) return 0
      return av < bv ? 1 : -1
    })

    // 面包屑用一次性构建的 id → 标题 映射回溯，避免每条 O(depth) 次 repo 查询
    const byId = new Map(all.map((k) => [k.knowledge_id, k]))
    const pathOf = (k: Knowledge): string => {
      const chain: string[] = []
      let cur = k.parent_id ? byId.get(k.parent_id) : undefined
      let guard = 0
      while (cur && guard++ < 64) {
        chain.unshift(cur.title)
        cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
      }
      return chain.join(' / ')
    }

    const items = byTime.slice(offset, offset + limit).map((k) => ({
      knowledge_id: k.knowledge_id,
      title: k.title,
      knowledge_type: k.knowledge_type,
      is_orphan: k.is_orphan === true,
      tags: k.tag_ids
        .map((tid) => this.tags.findById(tid)?.name)
        .filter((n): n is string => typeof n === 'string' && n !== ''),
      path: pathOf(k),
      excerpt: toExcerpt(k.content, excerptChars),
      content_length: k.content.length,
      edit_count: k.edit_count,
      create_time: k.create_time,
      update_time: k.update_time,
    }))

    return { items, total: alive.length, limit, offset, sort }
  }

  /** 从某节点向上回溯到根的路径（面包屑导航）。 */
  pathToRoot(id: string): Knowledge[] {
    const path: Knowledge[] = []
    let cur = this.repo.findById(id)
    const guard = new Set<string>()
    while (cur && !guard.has(cur.knowledge_id)) {
      guard.add(cur.knowledge_id)
      path.unshift(cur)
      cur = cur.parent_id ? this.repo.findById(cur.parent_id) : null
    }
    return path
  }

  /**
   * 知识点邻域（详情页小图谱）：祖先链 + 自身 + 一层子节点，见 `Neighborhood`。
   *
   * 取数全走 `findById` / `findChildren` 的索引查询，**不做全表扫描**——
   * 所以即使知识库上万节点，打开详情页也只查「这条链 + 一层子节点」这几行。
   *
   * 孤立点（无父无子）返回 `ancestors: []`、`children: []`，前端只画自身。
   */
  neighborhood(id: string, opts: NeighborhoodOptions = {}): Neighborhood | null {
    const node = this.repo.findById(id)
    if (!node) return null

    const depth = Math.min(Math.max(opts.depth ?? 2, 0), 8)
    const childLimit = Math.min(Math.max(opts.childLimit ?? 20, 1), 100)

    const brief = (k: Knowledge): NeighborhoodNode => ({
      id: k.knowledge_id,
      title: k.title,
      knowledge_type: k.knowledge_type,
      is_orphan: k.is_orphan === true,
      // 每个节点都补一次 child_count：前端据此判断要不要画「下面还有」的指示，
      // 这层信息对「这个子分支还能不能继续下钻」很关键。
      child_count: this.repo.findChildren(k.knowledge_id).length,
    })

    // 祖先链：pathToRoot 已含自身，去掉末位即得。depth=0 时不要祖先。
    const chain = this.pathToRoot(id)
    const ancestorRows = depth > 0 ? chain.slice(Math.max(chain.length - 1 - depth, 0), -1) : []

    // 子节点：repo 已按 (sort_order, create_time) 排序，取前 childLimit 个。
    const allChildren = this.repo.findChildren(id)

    return {
      center: id,
      ancestors: ancestorRows.map(brief),
      node: brief(node),
      children: allChildren.slice(0, childLimit).map(brief),
      child_total: allChildren.length,
      path: chain.map((k) => k.title).join(' / '),
    }
  }

  /** 讲解侧栏取数：知识点 + 其关联关系 + 标签详情。 */
  /**
   * R26：同父同名节点查重（建节点时的**软提示**用）。
   * 不拦——返回既有节点，让调用方决定复用、改名还是坚持新建。
   */
  findSameTitleSiblings(
    parentId: string | null,
    title: string,
  ): Array<{ knowledge_id: string; title: string }> {
    return this.repo.findSameTitleSiblings(parentId, title)
  }

  detail(id: string): {
    knowledge: Knowledge
    relations: ReturnType<RelationRepository['findByKnowledge']>
    tags: ReturnType<TagRepository['findById']>[]
    /** R26：直接子节点的 {id, title}——此前只有 id，想看「下面挂了什么」必须再查一次树。 */
    children: Array<{ knowledge_id: string; title: string }>
    /** R28：这份正文的 Markdown/LaTeX 渲染体检（读侧也能查，不必先写一遍）。 */
    md_check: MarkdownCheckResult
  } | null {
    const knowledge = this.repo.findById(id)
    if (!knowledge) return null
    return {
      knowledge,
      relations: this.relations.findByKnowledge(id),
      tags: knowledge.tag_ids.map((tid) => this.tags.findById(tid)).filter((t) => t !== null),
      children: this.repo.findChildren(id).map((c) => ({
        knowledge_id: c.knowledge_id,
        title: c.title,
      })),
      // R28：把「这段正文能不能正常渲染」变成读侧也能拿到的信息——
      // 于是「体检 → 改 → 再体检」成一个闭环，不必为了复查而先写一次。
      md_check: checkContentMarkdown(knowledge.content),
    }
  }

  /**
   * `newParent` 是否是 `ancestorId` 的后代（含自身）。
   *
   * 移动/改父节点前必查：把「父节点」挪到「自己的子孙」下会形成环，
   * 整棵子树从树上脱落（谁都到不了它），且 SQLite 的外键不会拦（parent_id
   * 是逻辑外键）。一次手滑就是难以察觉的数据损坏。
   */
  isDescendantOf(ancestorId: string, nodeId: string): boolean {
    let cursor: string | null = nodeId
    let guard = 0
    while (cursor && guard < 10_000) {
      if (cursor === ancestorId) return true
      const node: Knowledge | null = this.repo.findById(cursor)
      cursor = node?.parent_id ?? null
      guard++
    }
    return false
  }

  /** 某节点的后代总数（不含自身），用于汇报「这次移动带走了多少节点」。 */
  countDescendants(id: string): number {
    return this.descendantIds(id).length
  }

  /**
   * 某节点的**全部后代 id**（不含自身，BFS，按广度分层）。
   *
   * R26：`akg_list_questions` 的 `subtree: true` 要用它把「父节点」展开成
   * 「父 + 所有子孙」，否则按父节点查题永远返回空——题目关联的是**子节点**，
   * 调用方却以为题目没录入（优化待做「按 knowledge_id 过滤返回空，容易误判」）。
   */
  descendantIds(id: string): string[] {
    const out: string[] = []
    const seen = new Set<string>([id])
    const stack = [id]
    let guard = 0
    while (stack.length > 0 && guard < 100_000) {
      guard++
      const cur = stack.pop()
      if (!cur) break
      for (const child of this.repo.findChildren(cur)) {
        if (seen.has(child.knowledge_id)) continue
        seen.add(child.knowledge_id)
        out.push(child.knowledge_id)
        stack.push(child.knowledge_id)
      }
    }
    return out
  }

  /**
   * 校验一次父节点变更是否合法；不合法时抛 `KnowledgeMoveError`。
   *
   * 三条红线：目标父节点不存在 / 是自己 / 是自己的后代（成环）。
   */
  private assertParentChangeOk(id: string, newParentId: string | null): void {
    if (newParentId === null) return
    if (newParentId === id) {
      throw new KnowledgeMoveError('不能把节点挂到自己下面', 'SELF_PARENT')
    }
    if (!this.repo.findById(newParentId)) {
      throw new KnowledgeMoveError(`目标父节点不存在: ${newParentId}`, 'PARENT_NOT_FOUND')
    }
    if (this.isDescendantOf(id, newParentId)) {
      throw new KnowledgeMoveError(
        `不能把节点移动到自己的子孙下（会成环）: ${id} -> ${newParentId}`,
        'CYCLE',
      )
    }
  }

  /**
   * 重排兄弟：把 `nodeId` 插到 `anchorId` 的前/后，并把该父节点下所有兄弟
   * **重新编号为 10/20/30…**（稀疏约定），返回 `nodeId` 应写入的 `sort_order`。
   *
   * 为什么不「取两个邻居的中点」：历史上兄弟的 `sort_order` 全是 0，没有任何
   * 可用的中间值；反复取中点很快耗尽精度。整组重排一次到位，结果也可读。
   */
  private reorderWithAnchor(
    nodeId: string,
    parentId: string | null,
    anchorId: string,
    side: 'before' | 'after',
  ): number {
    if (anchorId === nodeId) {
      throw new KnowledgeValidationError('排序锚点不能是节点自己', 'ANCHOR_IS_SELF')
    }
    const anchor = this.repo.findById(anchorId)
    if (!anchor) {
      throw new KnowledgeValidationError(`排序锚点不存在: ${anchorId}`, 'ANCHOR_NOT_FOUND')
    }
    if ((anchor.parent_id ?? null) !== parentId) {
      throw new KnowledgeValidationError(
        '排序锚点不是目标父节点下的兄弟节点，无法定位（请确认它和本节点同父）',
        'ANCHOR_NOT_SIBLING',
      )
    }
    const ids = this.repo
      .findChildren(parentId)
      .filter((k) => k.knowledge_id !== nodeId)
      .map((k) => k.knowledge_id)
    const at = ids.indexOf(anchorId)
    if (at < 0) {
      throw new KnowledgeValidationError(
        `排序锚点不在该父节点的子节点里: ${anchorId}`,
        'ANCHOR_NOT_SIBLING',
      )
    }
    const insertAt = side === 'before' ? at : at + 1
    ids.splice(insertAt, 0, nodeId)
    ids.forEach((sid, i) => {
      if (sid === nodeId) return // 本节点由 repo.update 一并写入
      this.repo.setSortOrder(sid, (i + 1) * SORT_ORDER_STEP)
    })
    return (insertAt + 1) * SORT_ORDER_STEP
  }

  /**
   * 更新字段；更新前先把当前状态存为历史版本（便于回滚）。
   *
   * **PATCH 语义**：只更新传入的字段，未传的一律保持原值。空串是**合法值**
   * （`content: ""` 表示清空正文），与「省略字段」不同。
   *
   * R18 起支持三种「字段级操作」（在写库前归约成普通字段）：
   * - `tag_ids` + `tag_mode`（`replace` 默认 / `add` / `remove`）——标签可增量增删，
   *   不必再「读出来 → 合并 → 整体写回」，消除了并发覆盖窗口；
   * - `content_append` / `content_search_replace`——长文**局部**更新，不必重发整篇；
   * - `before_id` / `after_id`——精确插到某兄弟前/后（自动把兄弟重排为 10/20/30）。
   *
   * R10「挂接即升级」：一旦显式设置了 `parent_id`，就自动清除 `is_orphan`——
   * 用户把孤立点挂到某个父节点下，语义上它已经进入树，不再属于「未归档岛」。
   * （位置保持不变：固定位置布局原则，升级归位不重排。）
   *
   * 改 `parent_id` 会走环路校验，非法时抛 `KnowledgeMoveError`（HTTP 400）；
   * 字段级操作参数非法时抛 `KnowledgeValidationError`（HTTP 400，带 `code`）。
   */
  update(id: string, patch: UpdateKnowledgePatch): KnowledgeWithCheck | null {
    const current = this.repo.findById(id)
    if (!current) return null

    // knowledge_type 校验：非法值直接拒绝，不静默落库。
    if (
      patch.knowledge_type !== undefined &&
      normalizeKnowledgeType(patch.knowledge_type) === undefined
    ) {
      throw new KnowledgeValidationError(
        `非法 knowledge_type: ${JSON.stringify(patch.knowledge_type)}。` +
          `允许值：${KNOWLEDGE_TYPES.join(' / ')}` +
          knowledgeTypeHint(patch.knowledge_type),
        'INVALID_KNOWLEDGE_TYPE',
      )
    }

    // --- 1. 普通字段照搬（只挑已知字段，虚拟字段不会漏进 knowledge 表）---
    const effective: UpdateKnowledgeInput = {}
    const PLAIN_KEYS = [
      'title',
      'content',
      'parent_id',
      'knowledge_type',
      'weight',
      'difficulty',
      'sort_order',
      'review_status',
      'pos_x',
      'pos_y',
      'pos_pinned',
      'is_orphan',
      'references',
      'visualizations',
    ] as const
    for (const key of PLAIN_KEYS) {
      if (patch[key] !== undefined) (effective as Record<string, unknown>)[key] = patch[key]
    }
    if (effective.knowledge_type !== undefined) {
      effective.knowledge_type = normalizeKnowledgeType(effective.knowledge_type)
    }
    // R24 参考文献：与 create 同一套归一。传 `[]` = 清空文献（与「省略」不同）。
    if (effective.references !== undefined) {
      effective.references = normalizeReferences(effective.references)
    }
    // R53 交互可视化：与参考文献同一套归一。传 `[]` = 清空（与「省略」不同）。
    // 归一放在写库**之前**，所以回读自检比的是「归一后的意图」而不是原始入参。
    if (effective.visualizations !== undefined) {
      effective.visualizations = normalizeVisualizations(effective.visualizations)
    }

    // R54 可视化逐条手术：四种写法互斥，一次只能给一个，避免「谁生效」含糊。
    //   · visualizations                —— 整体替换（传 [] 清空）
    //   · visualization_search_replace  —— 按 id 改某条 html 的一处
    //   · visualization_upsert          —— 按 id 新增 / 替换一条
    //   · visualization_remove          —— 按 id 删一条
    const vizOps = [
      patch.visualizations !== undefined,
      patch.visualization_search_replace !== undefined,
      patch.visualization_upsert !== undefined,
      patch.visualization_remove !== undefined,
    ].filter(Boolean).length
    if (vizOps > 1) {
      throw new KnowledgeValidationError(
        'visualizations / visualization_search_replace / visualization_upsert / ' +
          'visualization_remove 互斥，一次只能给一个',
        'VISUALIZATION_OPS_CONFLICT',
      )
    }
    if (patch.visualization_search_replace !== undefined) {
      effective.visualizations = normalizeVisualizations(
        applyVisualizationSearchReplace(
          current.visualizations ?? [],
          patch.visualization_search_replace,
        ),
      )
    } else if (patch.visualization_upsert !== undefined) {
      effective.visualizations = normalizeVisualizations(
        applyVisualizationUpsert(current.visualizations ?? [], patch.visualization_upsert),
      )
    } else if (patch.visualization_remove !== undefined) {
      effective.visualizations = normalizeVisualizations(
        applyVisualizationRemove(current.visualizations ?? [], patch.visualization_remove),
      )
    }

    // --- 2. tag_ids + tag_mode（增量增删，替代「读-改-写」）---
    if (patch.tag_mode !== undefined) {
      if (!Array.isArray(patch.tag_ids)) {
        throw new KnowledgeValidationError(
          `tag_mode="${patch.tag_mode}" 需要同时提供 tag_ids`,
          'TAG_MODE_NEEDS_TAG_IDS',
        )
      }
      if (patch.tag_mode === 'replace') {
        effective.tag_ids = dedupe(patch.tag_ids)
      } else if (patch.tag_mode === 'add') {
        effective.tag_ids = dedupe([...current.tag_ids, ...patch.tag_ids])
      } else if (patch.tag_mode === 'remove') {
        const drop = new Set(patch.tag_ids)
        effective.tag_ids = current.tag_ids.filter((t) => !drop.has(t))
      } else {
        throw new KnowledgeValidationError(
          `非法 tag_mode: ${String(patch.tag_mode)}（允许 replace / add / remove）`,
          'INVALID_TAG_MODE',
        )
      }
    } else if (Array.isArray(patch.tag_ids)) {
      effective.tag_ids = dedupe(patch.tag_ids)
    }

    // --- 3. content 的三种写法互斥，避免「谁生效」含糊 ---
    const contentForms = [
      patch.content !== undefined,
      patch.content_append !== undefined,
      patch.content_search_replace !== undefined,
    ].filter(Boolean).length
    if (contentForms > 1) {
      throw new KnowledgeValidationError(
        'content / content_append / content_search_replace 互斥，一次只能给一个',
        'CONTENT_OPS_CONFLICT',
      )
    }
    if (patch.content_append !== undefined) {
      effective.content = applyTextAppend(current.content, patch.content_append)
    } else if (patch.content_search_replace !== undefined) {
      effective.content = applySearchReplace(current.content, patch.content_search_replace)
    }

    // --- 4. parent_id 环路校验 ---
    if (effective.parent_id !== undefined && effective.parent_id !== current.parent_id) {
      this.assertParentChangeOk(id, effective.parent_id ?? null)
    }

    // --- 5. 排序锚点：before_id / after_id（会覆盖显式 sort_order）---
    if (patch.before_id !== undefined || patch.after_id !== undefined) {
      const parentForOrder =
        effective.parent_id !== undefined ? (effective.parent_id ?? null) : current.parent_id
      const anchor = (patch.before_id ?? patch.after_id) as string
      const side: 'before' | 'after' = patch.before_id !== undefined ? 'before' : 'after'
      effective.sort_order = this.reorderWithAnchor(id, parentForOrder, anchor, side)
    }

    // 挂到某个父节点下 = 已入树，自动清除未归档标记（R10）
    if (effective.parent_id != null && effective.is_orphan === undefined) {
      effective.is_orphan = false
    }

    // --- 6. 空 patch：拒绝（而不是「edit_count +1 什么都没改」后返回成功）---
    //
    // 过去 `akg_update_knowledge` 只带 `knowledge_id`（其余参数在传输途中丢失）
    // 时会静默成功：edit_count 涨了、content_hash 没动，调用方以为写进去了。
    // 一次「没有任何可写字段」的更新几乎永远是事故征象，直接报错让失败可见。
    if (Object.keys(effective).length === 0) {
      throw new KnowledgeValidationError(
        '没有可更新的字段：请求里不含任何可写字段。' +
          '若本想更新正文，请确认 content 确实随请求发出（已知 MCP 桥接层偶发丢弃长字符串参数，' +
          '长文可改用 content_append / content_search_replace 分段写入）。' +
          // 实测模型想「换父节点」时会用 update 传 parent_id，而 update 不是移动接口，
          // parent_id 在这里被当作未知字段丢掉 → 落到这条空 patch 报错，它不知道下一步该干什么。
          '若要换父节点/调整位置，update 不是移动接口：请用 move（单节点，子树跟随）' +
          '或 reparent（整棵子树改挂），它们才接受 parent_id。',
        'EMPTY_UPDATE',
      )
    }

    this.revisions.create(current, `edit #${current.edit_count + 1}`)
    const updated = this.repo.update(id, effective)
    if (!updated) return null
    // 写后自检：回读的行必须真的带上了本次要写的内容
    assertWriteLanded(updated, {
      title: effective.title,
      content: effective.content,
      references: effective.references,
      visualizations: effective.visualizations,
    })
    // R28：只有本次**动了正文**才回渲染体检。只改标签/标题/排序时正文没变，
    // 再算一遍既浪费又容易让人误以为正文被改过。
    if (effective.content === undefined) return updated
    return { ...updated, md_check: checkContentMarkdown(updated.content) }
  }

  /**
   * 移动节点（**整棵子树跟随**），替代「建新节点 → 搬内容 → 删旧 → 重连关系」。
   *
   * 与直接 `update({parent_id})` 的区别只有两点：
   * 1. 返回结构化的 `MoveResult`（含带走了几个后代），失败时**给理由**而不是静默 null；
   * 2. 支持同时定位：`sort_order`（排在兄弟中的第几位）或 `before_id` / `after_id`
   *    （精确插到某兄弟的前/后，会自动把兄弟重排为 10/20/30）。
   *
   * 位置（`pos_x/pos_y`）**不动**：图谱是固定位置布局，重排会让人迷失。
   */
  /**
   * 移动节点（**整棵子树跟随**）。
   *
   * R26：`newParentId` **可以省略**（`undefined`）= 保持当前父节点不动，
   * 只做排序 / 改未归档标记。此前 `parent_id` 必填但又允许传 `null`，
   * 「只想排个序却被迫决定父节点」是个反直觉的组合；现在三种写法分工明确：
   * - 省略 → 不动父节点（配 `sort_order` / `before_id` / `after_id` 做纯排序）
   * - `null` → 移到顶层
   * - `"kn_x"` → 挂到该父节点下
   */
  move(
    id: string,
    newParentId?: string | null,
    opts: { sort_order?: number; is_orphan?: boolean; before_id?: string; after_id?: string } = {},
  ): MoveResult {
    const node = this.repo.findById(id)
    if (!node) return { ok: false, error: `知识点不存在: ${id}`, code: 'NOT_FOUND' }
    const targetParent = newParentId === undefined ? node.parent_id : newParentId
    try {
      this.assertParentChangeOk(id, targetParent)
    } catch (e) {
      if (e instanceof KnowledgeMoveError) return { ok: false, error: e.message, code: e.code }
      throw e
    }

    const descendants = this.countDescendants(id)
    const patch: UpdateKnowledgePatch = {}
    // 省略父节点时**不把 parent_id 放进 patch**：否则一次纯排序也会留下
    // 「改过父节点」的版本噪音，还可能触发无谓的 edit_count。
    if (newParentId !== undefined) patch.parent_id = targetParent
    if (opts.sort_order !== undefined) patch.sort_order = opts.sort_order
    if (opts.before_id !== undefined) patch.before_id = opts.before_id
    if (opts.after_id !== undefined) patch.after_id = opts.after_id
    // 挂到某个父节点下 = 已进树，清除未归档标记；移到顶层则保持（仍可能是未归档岛成员）
    if (newParentId !== null && newParentId !== undefined) patch.is_orphan = false
    if (opts.is_orphan !== undefined) patch.is_orphan = opts.is_orphan

    let updated: Knowledge | null
    try {
      updated = this.update(id, patch)
    } catch (e) {
      // 排序锚点非法等字段级错误 → 结构化返回（HTTP 层回落 400）
      if (e instanceof KnowledgeValidationError) {
        return { ok: false, error: e.message, code: e.code as MoveErrorCode }
      }
      throw e
    }
    if (!updated) return { ok: false, error: `知识点不存在: ${id}`, code: 'NOT_FOUND' }
    return { ok: true, knowledge: updated, moved_descendants: descendants }
  }

  /**
   * 子树整体改挂。两种模式：
   *
   * - `with_self`（默认）：等价于 `move()`——该节点带着整棵子树挂到新父节点下。
   * - `children_only`：**解散一个中间分类**——把它的直接子节点整体挂到新父节点，
   *   它自己原地不动（变成空壳，调用方自行决定留着还是删掉）。
   *
   * `children_only` 是「合并/拍平一层」的专用原语，逐节点挪容易漏、也容易在
   * 中途把某个子节点挂到自己兄弟下成环，这里统一校验。
   */
  reparentSubtree(
    id: string,
    newParentId: string | null,
    mode: 'with_self' | 'children_only' = 'with_self',
  ): ReparentResult {
    if (mode === 'with_self') {
      const r = this.move(id, newParentId)
      return r.ok
        ? { ok: true, mode, moved: [id], moved_descendants: r.moved_descendants, knowledge: r.knowledge }
        : { ok: false, mode, error: r.error, code: r.code }
    }

    const node = this.repo.findById(id)
    if (!node) return { ok: false, mode, error: `知识点不存在: ${id}`, code: 'NOT_FOUND' }
    try {
      this.assertParentChangeOk(id, newParentId)
    } catch (e) {
      if (e instanceof KnowledgeMoveError) return { ok: false, mode, error: e.message, code: e.code }
      throw e
    }

    const children = this.repo.findChildren(id)
    const moved: string[] = []
    let movedDesc = 0
    for (const child of children) {
      // 子节点挂到新父下不会成环（已校验新父不是 id 的后代，而子节点是 id 的后代；
      // 唯一例外是新父就是该子节点自己——children_only 时它被排除在外，但保险起见仍校验）
      try {
        this.assertParentChangeOk(child.knowledge_id, newParentId)
      } catch {
        continue
      }
      const updated = this.update(child.knowledge_id, {
        parent_id: newParentId,
        ...(newParentId !== null ? { is_orphan: false } : {}),
      })
      if (updated) {
        moved.push(child.knowledge_id)
        movedDesc += this.countDescendants(child.knowledge_id)
      }
    }
    return { ok: true, mode, moved, moved_descendants: moved.length + movedDesc }
  }

  /**
   * 把某节点上的全部关系（出边 + 入边）改指向另一个节点。
   *
   * 用途：重建节点后旧 ID 的关系会**静默失效**——外键还指着旧 ID，图谱上
   * 那些边看似还在，实际指向一个软删节点。用它一键接管。
   */
  migrateRelations(fromId: string, toId: string): MigrateRelationsResult {
    if (!this.repo.findById(fromId)) {
      return { ok: false, error: `源知识点不存在: ${fromId}` }
    }
    if (!this.repo.findById(toId)) {
      return { ok: false, error: `目标知识点不存在: ${toId}` }
    }
    if (fromId === toId) return { ok: true, moved: 0, dropped: 0 }
    const { moved, dropped } = this.relations.migrate(fromId, toId)
    return { ok: true, moved, dropped }
  }

  /**
   * 批量创建关系（单事务，逐项结果）。
   *
   * 单条失败不影响其他条：`results` 与输入同序，每项独立标注成功/失败原因。
   */
  createRelations(inputs: CreateRelationInput[]): CreateRelationsResult {
    const exists = (kid: string): boolean => this.repo.findById(kid) !== null
    const { ok, results } = this.relations.createMany(inputs, { knowledgeExists: exists })
    return { ok, results }
  }

  /**
   * 修改一条已存在的关系（换类型 / 调权重 / 改端点 / 标审核）。
   *
   * 端点存在性在这里注入——Repository 只碰 `relation` 表，够不着 `knowledge`，
   * 但「改完指向一个不存在的节点」必须在**写库之前**拦掉。
   */
  updateRelation(id: string, patch: UpdateRelationInput): UpdateRelationServiceResult {
    const r = this.relations.update(id, patch, {
      knowledgeExists: (kid: string): boolean => this.repo.findById(kid) !== null,
    })
    return r.ok
      ? { ok: true, relation: r.relation, changed: r.changed }
      : { ok: false, error: r.error }
  }

  /**
   * 删除一条关系（**硬删除**）。
   *
   * 为什么不做软删：一条边只存 4 个字段，删了随时能重建，而建关系是幂等的
   * （同向同类型重发不会产生第二条），所以「撤消」的代价约等于零；反过来，
   * 给边加 `deleted_at` 会让**每一次图谱查询**都多一个过滤条件，是长期负担。
   *
   * 仍然返回被删关系的快照：删完让人能确认「删掉的是不是这一条」，
   * 并顺带给出重建它所需的全部参数。
   */
  deleteRelation(id: string): DeleteRelationResult {
    const current = this.relations.findById(id)
    if (!current) return { ok: false, error: `关系不存在: ${id}` }
    this.relations.delete(id)
    return { ok: true, relation: current }
  }

  /**
   * 按参考文献检索知识点（R27）。
   *
   * 典型问法：「这篇文献录进来了吗？录在哪儿？」。因此返回**命中证据**
   * （命中的是第几条、原文片段）而不只是知识点列表——光给标题无法确认
   * 到底是引用了这本书，还是只是内容相关。
   */
  searchReferences(
    query: string,
    opts: { limit?: number; mode?: 'all' | 'any' } = {},
  ): ReferenceSearchResult {
    const q = String(query ?? '').trim()
    if (!q) return { query: q, mode: opts.mode ?? 'all', results: [], total_knowledge: 0, total_matches: 0 }

    const hits: ReferenceSearchHit[] = []
    for (const k of this.repo.findAll()) {
      const matches = matchReferences(k.references, q, { mode: opts.mode })
      if (matches.length === 0) continue
      hits.push({
        knowledge_id: k.knowledge_id,
        title: k.title,
        match_count: matches.length,
        // 面包屑与 R26 的 search 对齐：只给祖先链，自身字段已在同级
        breadcrumb: this.pathToRoot(k.knowledge_id)
          .slice(0, -1)
          .map((a) => ({ knowledge_id: a.knowledge_id, title: a.title })),
        matches,
      })
    }
    // 命中条数多的排前面，便于「最可能是它」的结果先看到
    hits.sort((a, b) => b.match_count - a.match_count)
    const limited = opts.limit != null ? hits.slice(0, opts.limit) : hits
    return {
      query: q,
      mode: opts.mode ?? 'all',
      results: limited,
      total_knowledge: limited.length,
      total_matches: limited.reduce((n, h) => n + h.match_count, 0),
    }
  }

  /**
   * 记录一次阅读（R5）：打开详情页时调用。
   * - 冷却机制：距上次阅读不足 1 小时只累加停留时长，不增加次数（防刷）。
   * - durationSec：本次停留秒数（前端离开页面/定时上报时回传）。
   */
  recordRead(id: string, opts: { durationSec?: number; now?: Date } = {}): ReadResult | null {
    const current = this.repo.findById(id)
    if (!current) return null
    const now = opts.now ?? new Date()
    const durationSec = Math.max(0, Math.round(opts.durationSec ?? 0))
    const lastMs = current.last_read_at ? Date.parse(current.last_read_at) : NaN
    const withinCooldown = Number.isFinite(lastMs) && now.getTime() - lastMs < READ_COOLDOWN_MS

    if (withinCooldown) {
      this.repo.addReadDuration(id, durationSec)
    } else {
      this.repo.markRead(id, now.toISOString(), durationSec)
    }
    const after = this.repo.findById(id)
    return after
      ? {
          knowledge_id: id,
          counted: !withinCooldown,
          read_count: after.read_count,
          last_read_at: after.last_read_at,
          read_duration_sec: after.read_duration_sec,
        }
      : null
  }

  /** 某知识点的历史版本（最近优先）。 */
  listRevisions(id: string): KnowledgeRevision[] {
    return this.revisions.findByKnowledge(id)
  }

  /** 回滚到指定历史版本：先存当前状态为新版本，再套用快照。 */
  rollback(id: string, revisionId: string): Knowledge | null {
    const current = this.repo.findById(id)
    if (!current) return null
    const rev = this.revisions.findById(revisionId)
    if (!rev || rev.knowledge_id !== id) return null
    const snap = RevisionRepository.parseSnapshot(rev)
    this.revisions.create(current, `before rollback to ${revisionId}`)
    return this.repo.update(id, {
      title: snap.title,
      content: snap.content,
      tag_ids: snap.tag_ids,
      knowledge_type: snap.knowledge_type,
      weight: snap.weight,
      difficulty: snap.difficulty,
      // R24 参考文献也要还原：快照本来就是整实体，回滚却不还它的话，
      // 「回滚到刚才那版」会留下一个正文对了、出处却还是新的半截状态。
      // 这里刻意**条件式**加入：R24 之前的旧快照根本没有这个键，
      // 传 `undefined` 等于「本次不碰」——不能拿 `?? []` 把它们清空，
      // 那会用「快照不知道的事」去销毁用户现有的数据。
      ...(snap.references !== undefined ? { references: snap.references } : {}),
      // R53 交互可视化同理：条件式加入，旧快照没有这个键时不碰现有可视化。
      ...(snap.visualizations !== undefined ? { visualizations: snap.visualizations } : {}),
    })
  }

  /**
   * 软删除（可追溯，防 AI 重复生成）。
   *
   * 删除时一并处置挂载的题目与子节点，不产生孤儿/悬空关联：
   * - 子节点上提挂到它的父节点（顶层节点删除则子节点变顶层）；
   *   子节点的向量只编码 title+content（不含 parent_id），故上提后无需重建索引。
   * - 题目的关联按 `planQuestionReassign` 规则自动改挂：只挂本节点的题改挂父节点
   *   （无父则变未关联），还挂别的节点的题只删掉指向本节点的那条边。
   *   过去这里会**阻止删除**，逼用户手工搬题；现在改为自动处置。
   *
   * `dryRun: true`（R26）= **预检不落刀**：返回与真实删除完全一致的影响面
   * （哪些子节点上提、哪些关系失效、题目怎么处置），但一个字节都不改。
   * 删除是不可逆的结构性操作，调用方（尤其 AI）应该能先看清代价再决定。
   */
  remove(id: string, opts: { dryRun?: boolean } = {}): RemoveResult {
    const node = this.repo.findById(id)
    if (!node) {
      return { ok: false, reparented_children: [], affected_relations: [] }
    }
    // 快照必须在改动**之前**取：关系归属、子节点、题目处置都依赖删除前的状态。
    const affectedRelations = this.relations.findByKnowledge(id)
    const children = this.repo.findChildren(id)
    // 题目处置方案（只规划不写库）——必须在本节点软删之前算，
    // 否则 liveKnowledgeIds 会把本节点过滤掉，误判「只挂本节点」的题已无关联。
    const reassignment = this.questions.planQuestionReassign(id, node.parent_id)
    const linkedQuestions = reassignment.total

    if (opts.dryRun) {
      return {
        ok: true,
        dry_run: true,
        reparented_children: children.map((c) => c.knowledge_id),
        affected_relations: affectedRelations,
        blocked_by_questions: linkedQuestions,
        question_reassign: reassignment,
      }
    }

    // 子节点上提：挂到被删节点的父节点（顶层节点删除则子节点变顶层）
    this.repo.reparentChildren(id, node.parent_id)
    // 题目关联处置（改挂父节点 / 删边），与本节点软删在各自事务里完成；
    // 都为幂等操作，失败时不影响对方。
    this.questions.applyQuestionReassign(reassignment)
    const ok = this.repo.softDelete(id)
    return {
      ok,
      reparented_children: children.map((c) => c.knowledge_id),
      affected_relations: affectedRelations,
      blocked_by_questions: linkedQuestions,
      question_reassign: reassignment,
    }
  }

  /**
   * **分裂**：把一个正文过长的节点按分割点切开，各段变成它的子节点，
   * 原节点自身退化成**空壳容器**（标题保留、正文清空）。
   *
   * 为什么需要它：正文一长，一个节点里塞十几个 `##` 小节，既检索不准
   * （整块 embed 语义被平均化），也没法分别复习。此前的做法是「新建 N 个子节点
   * → 把内容一段段贴过去 → 再回来删掉原节点里的那些段落」——三步手工操作，
   * 极易漏段、也很容易把原节点删掉导致复习进度归零。这里一次做完。
   *
   * 语义（与用户确认过的口径一致）：
   * - **可多刀**：`segments` 给几段就切几刀，全部挂成原节点的子节点。
   * - 每段**必须给标题**——分裂出来的节点要有自己的名字，否则树里认不出讲什么。
   * - 内容的取法三选一，优先级 `content` > `marker` > `split_at`：
   *   1. 显式 `content`（调用方自己切好了，最精确）
   *   2. `marker`：原文中某一行以它开头 → 该行起、到下一段起点前
   *   3. `split_at`：字符偏移
   * - 切完后原节点正文**清空**（`content=''`）。剩余内容不会留在原节点里——
   *   分裂的前提是「整块都要下移」，留一截在原节点的语义会和「新增子节点」混淆。
   * - 原节点标题、标签、复习进度、已挂题目、关系**全部原地保留**
   *   （这正是相比「建新的再删旧的」的核心优势）。
   *
   * 失败即中止：分割点非法时**一个节点都不建**，避免留下半成品让人手工收拾。
   */
  split(id: string, segments: SplitSegmentInput[]): SplitResult {
    const node = this.repo.findById(id)
    if (!node) {
      return { ok: false, error: `知识点不存在: ${id}`, code: 'NOT_FOUND' }
    }
    if (!Array.isArray(segments) || segments.length === 0) {
      return {
        ok: false,
        error: '至少要给一段（segments 不能为空）',
        code: 'NO_SEGMENTS',
      }
    }

    const source = node.content ?? ''

    // ---- 1. 先把每一段的正文和标题全部算出来，全过了才动库 ----
    // 任意一段失败就整体中止：分裂是批量写，半途失败会留下半成品树。
    type Planned = { title: string; content: string; knowledge_type?: KnowledgeType }
    const planned: Planned[] = []
    const usedTitles = new Set<string>()

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!
      const title = (seg.title ?? '').trim()
      if (!title) {
        return {
          ok: false,
          error: `第 ${i + 1} 段缺少标题（title 必填，分裂出的子节点需要名字）`,
          code: 'NO_SEGMENTS',
        }
      }
      // 同一次分裂里出现同名子节点 → 树里两个「同名的兄弟」，几乎肯定是笔误
      if (usedTitles.has(title)) {
        return {
          ok: false,
          error: `第 ${i + 1} 段标题与前面的段重复：「${title}」`,
          code: 'EMPTY_SEGMENT',
        }
      }
      usedTitles.add(title)

      let content: string
      if (typeof seg.content === 'string') {
        // 显式给了正文：以它为准（调用方自己切好了）
        content = seg.content
      } else if (seg.marker) {
        // 按标记行定位：该行起，到「下一段的起点」为止
        const start = findMarkerOffset(source, seg.marker)
        if (start < 0) {
          return {
            ok: false,
            error: `第 ${i + 1} 段的分割标记在原文里找不到：「${seg.marker}」`,
            code: 'INVALID_MARKER',
          }
        }
        content = source.slice(start, this.nextSegmentBoundary(source, segments, i))
      } else if (typeof seg.split_at === 'number') {
        if (seg.split_at < 0 || seg.split_at > source.length) {
          return {
            ok: false,
            error: `第 ${i + 1} 段的 split_at 越界（${seg.split_at}，原文共 ${source.length} 字符）`,
            code: 'INVALID_MARKER',
          }
        }
        content = source.slice(seg.split_at, this.nextSegmentBoundary(source, segments, i))
      } else {
        return {
          ok: false,
          error:
            `第 ${i + 1} 段没有给内容来源：需要 content / marker / split_at 三者之一。` +
            '推荐用 marker（如 "## 三、展开三个分量"）——比字符偏移稳，正文改几个字也不会错位',
          code: 'NO_SEGMENTS',
        }
      }

      content = content.trim()
      if (!content) {
        return {
          ok: false,
          error: `第 ${i + 1} 段（${title}）切出来是空的——分割点可能重合了`,
          code: 'EMPTY_SEGMENT',
        }
      }
      planned.push({
        title,
        content,
        ...(seg.knowledge_type ? { knowledge_type: seg.knowledge_type } : {}),
      })
    }

    // ---- 2. 落库：建子节点（继承标签/类型，复习进度不继承——新节点是新的学习单元）----
    const created: Knowledge[] = []
    try {
      for (const p of planned) {
        const r = this.create({
          title: p.title,
          content: p.content,
          parent_id: id,
          // 标签与形态跟着原节点走：分裂只是拆分粒度，不该改变它的归类
          tag_ids: node.tag_ids,
          knowledge_type: p.knowledge_type ?? node.knowledge_type,
          difficulty: node.difficulty,
          source: 'import',
        })
        created.push(r)
      }
    } catch (e) {
      // 已经建出来的子节点保留（回滚会连它们的正文一起丢），但如实报告失败，
      // 调用方可用返回的 children 接着处理，不会重复建。
      return {
        ok: false,
        children: created,
        error: `建子节点时失败（已建 ${created.length}/${planned.length} 个）：${(e as Error).message}`,
        code: 'WRITE_FAILED',
      }
    }

    // ---- 3. 原节点退化为空壳：正文清空，其余（标题/标签/进度/题目/关系）不动 ----
    const beforeLen = source.length
    let emptied: Knowledge | null
    try {
      emptied = this.update(id, { content: '' })
    } catch (e) {
      return {
        ok: false,
        children: created,
        error:
          `子节点已建好（${created.length} 个），但清空原节点正文失败：${(e as Error).message}。` +
          '原节点正文仍在，可能导致内容重复，请手工清空',
        code: 'WRITE_FAILED',
      }
    }
    if (!emptied) {
      return {
        ok: false,
        children: created,
        error: '子节点已建好，但原节点回读失败',
        code: 'WRITE_FAILED',
      }
    }

    return {
      ok: true,
      parent: emptied,
      children: created,
      moved_chars: beforeLen - (emptied.content?.length ?? 0),
      leftover_chars: emptied.content?.length ?? 0,
      md_check: created.map((c) => ({
        knowledge_id: c.knowledge_id,
        title: c.title,
        md_check: checkContentMarkdown(c.content),
      })),
    }
  }

  /**
   * 第 `i` 段的右边界：取「后面所有段里最靠前的那个分割起点」。
   *
   * 为什么不是「下一段的起点」：调用方可能乱序给 marker，也可能只给部分段
   * 的 marker（其余用 content 显式给）。取后面所有已知起点的最小值，能保证
   * 切出来的各段**不重叠**，也不会因为顺序问题切出一段空内容。
   * 后面都没有起点时切到文末。
   */
  private nextSegmentBoundary(source: string, segments: SplitSegmentInput[], i: number): number {
    let boundary = source.length
    for (let j = i + 1; j < segments.length; j++) {
      const s = segments[j]!
      let at = -1
      if (s.marker) at = findMarkerOffset(source, s.marker)
      else if (typeof s.split_at === 'number') at = s.split_at
      if (at >= 0 && at < boundary) boundary = at
    }
    return boundary
  }
}

/**
 * 在原文里找「以某行开头」的位置，返回该行首的字符偏移；找不到返回 -1。
 *
 * 用行首匹配而不是 `indexOf`：`## 三、要点` 这种标题在正文里可能被
 * 引用/举例提到，裸 `indexOf` 会切在错误的位置（甚至切在解释文字中间）。
 * 行首匹配能避开绝大多数这类误命中。
 */
function findMarkerOffset(source: string, marker: string): number {
  const m = (marker ?? '').trim()
  if (!m) return -1
  const lines = source.split('\n')
  let offset = 0
  for (const line of lines) {
    if (line.trimStart().startsWith(m)) return offset + (line.length - line.trimStart().length)
    offset += line.length + 1 // +1 为换行符
  }
  return -1
}

/**
 * Markdown 正文 → 卡片摘要：strip 常见标记（标题/引用/列表/强调/代码块/链接/图片），
 * 压缩空白后按字数截断。**只做轻量替换**，不求 Markdown 完全解析——摘要错了也只是
 * 卡片显示难看，不值得为此引入解析器或承担解析开销。
 */
export function toExcerpt(markdown: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const plain = markdown
    .replace(/```[\s\S]*?```/g, ' ') // 代码块整体去掉
    .replace(/`([^`]*)`/g, '$1') // 行内代码去反引号
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // 图片
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接留文字
    .replace(/^\s{0,3}#{1,6}\s+/gm, '') // ATX 标题
    .replace(/^\s{0,3}[>\-*+]\s+/gm, '') // 引用 / 无序列表
    .replace(/^\s{0,3}\d+\.\s+/gm, '') // 有序列表
    .replace(/[*_~]{1,3}/g, '') // 强调 / 删除线
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= maxChars) return plain
  return `${plain.slice(0, maxChars)}…`
}
