// 知识点比对与合并（L3 的 material 分支）：把「这一节抽出来的知识点」对齐到库里已有的树。
//
// 三条原则，都是为了「不破坏已有笔记」：
//   1. **先跟同父节点下的兄弟比**（等价于按路径比）；认不出时才**在同一节子树内**按标题认领。
//      同名不同父是两个不同知识点，所以跨层只在「本节内、且唯一命中」时生效，
//      绝不拿全库标题去匹配（「网络层」这种通用词会乱挂）。
//   2. **内容比对四态**，只有「新内容包含旧内容」才覆盖；两边各有独家内容一律算冲突、默认不动。
//      LLM 重写过的段落几乎不可能与手写笔记逐字相同，直接覆盖等于删掉人家写的东西。
//   3. **missing 只报告不删**。本次没抽到不等于该知识点不存在（LLM 漏抽、OCR 丢页），
//      删节点是不可逆的破坏性操作，必须人工确认。
//
// 为什么需要「跨层认领」：结构整形（shape-tree）会重命名/增删中间层，同一批知识点
// 第二轮的父节点名往往与第一轮不同（实测第二章重跑：56 个节点判 create，其中 31 个
// 在库里标题完全一样）。只按「同父+同标题」匹配，每次重跑都会把整章重建一遍。
//
// dry_run 与真实执行走**同一份 plan**：预检说会改 3 个、执行就必须只改 3 个，
// 否则预检就是骗人的（R26 约定）。

import type { DB } from '../db/connection.js'
import type { Knowledge, KnowledgeType } from '@atomkgraph/shared'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { KnowledgeService } from '../services/knowledge-service.js'
import { titleKey, type OutlineSection, type SectionKind } from './outline.js'
import type { SplitNode } from '../services/import-service.js'

export type MergeAction = 'create' | 'unchanged' | 'update' | 'conflict' | 'missing'

/**
 * 语义对回给出的关系（由 `semantic-match.ts` 判定，合并器只负责执行）。
 *
 * 为什么类型放在这里而不是 semantic-match：合并器要用它，而 semantic-match 反过来要用
 * `MergeInputNode`。定义在合并器侧、让 semantic-match 单向依赖，避免循环 import。
 */
export type SemRelation = 'same' | 'part_of' | 'contains' | 'none'

export interface SemDecision {
  relation: Exclude<SemRelation, 'none'>
  /** same / part_of 只一个；contains 可多个 */
  target_ids: string[]
  reason: string
  /**
   * 增量比对的强制认领：LLM 拿材料正文与库节点正文逐字比对后确认「同一知识点」。
   *
   * 只放行「同名正主预留」这一道护栏——那一道挡的是「新树里另有节点也叫 X，
   * 语义别抢它的正主」；但当 LLM 已经比对正文确认是同一个时，抢是对的：
   * 库里那个重名节点往往是历史抽取重复（「字符计数法」和「字符计数法（English）」），
   * 不放行就会导致两个都不认领、再建第三份。粒度护栏、跨父不改挂、claimed 去重仍然生效。
   */
  force?: boolean
}

export interface MergeInputNode {
  title: string
  content: string
  knowledge_type?: string
  /**
   * 稳定标识：语义对回的决策按它挂靠。
   *
   * 不能用 path 当键——`part_of` 会把节点改挂到别处，path 随之变化，子节点的键就全失效了。
   * `buildKnowledgeTree` 生成；外部构造的节点由 `flattenWithUid` 兜底补。
   */
  uid?: string
  children?: MergeInputNode[]
  /** 溯源：来自哪一节（写进 source_detail 用） */
  source_path?: string
  page_from?: number
  page_to?: number
}

export interface MergeItem {
  action: MergeAction
  /** 展示用路径：`计算机网络 / 第1章 … / 1.1.1 … / 标题` */
  path: string
  title: string
  knowledge_id?: string
  parent_id: string | null
  /** 为什么是这个结论（冲突/留旧都写清楚，否则用户没法判断） */
  reason: string
  new_chars: number
  old_chars: number
  /** 跨层认领：命中的旧节点原本挂在别处（`moved_from` 是旧父 id），本次要挪到 `parent_id` 下 */
  moved_from?: string
  /**
   * 只改挂、不写正文。跨层认领时「正文一致」「库里更全」「两边各有独有」三种情况都不该覆盖，
   * 但**必须产生一次 update** 把节点挪到新父下——否则它留在即将被替换掉的旧分组里，
   * 新结构里这个知识点就凭空消失了。
   */
  keep_content?: boolean
  /**
   * 正文被新材料覆盖时，库里标题同步换成新标题。
   *
   * 只留正文不留标题会造出「旧标题 + 新正文」的错位节点（实测库里
   * 「链路、数据链路与帧的基本概念」装着「点对点信道基本概念」的正文）。
   * `old_title` 一起记下来是为了让 dry-run 清单能显示「旧 → 新」，供人工审阅。
   */
  rename_to?: string
  old_title?: string
  /**
   * 段落级合并后的正文（`differ` 的叶子才用）。
   *
   * 语义是「库里原文一个字不动，把新材料里**库里没有的段落**追加在后面」。
   * 为什么不在 `apply` 里现算：dry-run 与真跑必须走同一份计划（R26），
   * 现算会让预检看到的字数与落库后的正文不一致。
   */
  merged_content?: string
  /** 合并进现有节点时保留库里标题（不因「正文变了」把标题也换掉） */
  keep_title?: boolean
  page_from?: number
  page_to?: number
}

export interface MergePlan {
  parent_id: string
  counts: Record<MergeAction, number>
  items: MergeItem[]
  /** 待落库的操作（与 items 一一对应，只含 create/update）；不下发给 HTTP */
  ops: MergeOp[]
  /** missing 明细被截断时的真实总数 */
  missing_total: number
  /** 靠跨层认领救回来的节点数（父节点换了名字/层级） */
  cross_level: number
}

export interface MergeOp {
  action: 'create' | 'update'
  item: MergeItem
  node: MergeInputNode
}

/**
 * `containerRefresh`（默认开）：容器节点的正文是**子节点摘要**（LLM 导读），
 * 子节点一变它就过期。旧版若从未被人工编辑（`edit_count === 0`），
 * 就用新版覆盖，而不是判 conflict / 保留旧版——
 * 否则每重跑一次、每个容器都卡在第一次那份导读上，越跑越不准。
 *
 * 覆盖会进版本历史（`knowledge_revision`），可回滚。
 */
export interface MergePlanOptions {
  reportMissing?: boolean
  containerRefresh?: boolean
  /**
   * 全覆盖模式（默认开）：认领后的节点若因正文整段重写（字面重合 <0.3）而并集为空，
   * 跳过整体门槛、只靠段落级去重再并一次，把库里没有的内容追加进来。
   * 增量流水线的职责是「不遗漏」，同义去重/树结构优化交给存量优化流水线。
   * 关掉（`fullCoverage:false`）则低重合仍判 conflict、等人工裁决。
   */
  fullCoverage?: boolean
  /**
   * 跨层认领（默认开）：同父下找不到同名节点时，在本节子树内按标题找**唯一**候选。
   * 关掉就回到「只按同父匹配」的保守行为（重跑必翻倍，只在排查时用）。
   */
  crossLevel?: boolean
  /**
   * 语义对回的结论（默认不传 = 只用结构匹配）。
   *
   * key 是 `MergeInputNode.uid`。合并器按结论执行三种动作，都**不删、不覆盖正文**：
   *   - `same`      → 当命中处理，正文仍走四态裁决（该 conflict 还是 conflict）
   *   - `part_of`   → 新节点照建，但挂到库里节点下面（库里节点因此变成容器）
   *   - `contains`  → 新节点照建，把库里那几个节点改挂到它下面（整棵子树跟随）
   */
  semantic?: Map<string, SemDecision>
  /**
   * 认领到的库节点是否跟着新材料的结构**改挂**（默认 `false`）。
   *
   * 默认关：目标是「把内容合并进现有树」，不是「按新书重排库里的树」。
   * 开着的时候，新材料把某一节放在别处，库里那个节点就被整体搬走——实测
   * `奇偶校验码` 从 `典型差错编码方法` 被搬进 `纠错编码`（奇偶校验是检错，不是纠错）、
   * `滑动窗口协议` 从 `可靠数据传输` 被搬进 `流量控制原理`，原分组当场少一块。
   * 认领但不动位置，新内容并进正文，新子节点挂在它原来的位置下面。
   */
  reparent?: boolean
}

export interface MergeApplyResult {
  created: number
  updated: number
  ids: string[]
  /** 本次操作涉及**新建节点**的 `路径 → knowledge_id`（题目挂载要靠它定位到具体节点） */
  by_path: Map<string, string>
  /** 执行结果与 plan 不一致时（说明预检骗人）这里会有值 */
  mismatch: string[]
  md_errors: number
  /**
   * 逐条容错模式下没写进去的节点。空数组 = 全部成功。
   *
   * 为什么需要它：整章落库是一条事务，任何一条 `create/update` 抛错（约束、类型、
   * 并发的删除）都会**把整章回滚**，于是「抽了 33 节、写了 0 节」，而失败原因只是
   * 一行异常。现在坏的那条连同它的子树跳过，其余照写——代价是要显式报告，
   * 否则就变成「静默少了一棵子树」，比整批失败更难查。
   */
  failed: Array<{ path: string; error: string }>
}

const MAX_MISSING_ITEMS = 50
/** 容器签名阈值：子标题重合到这个比例就认作同一个容器（按较小一侧算） */
const CONTAINER_SIG_MIN = 0.6
/**
 * 「库里已覆盖新材料」的字面重合下限。
 *
 * 并集算下来一段都加不进去时，有两种完全不同的情况：**措辞不同但讲的是同一件事**
 * （重合度高 → `unchanged`，没什么可做）和**讲的压根不是一回事**（重合度低 → `conflict`，
 * 要人来看）。不区分就会把整章报成一片红冲突，真问题反而被淹掉。
 */
const COVERED_OVERLAP = 0.6
/**
 * 只有**足够长**的两段正文才允许按「字面重合度」判成已覆盖。
 * 短正文（几十字以内）二元组重合度天然虚高：`同轴电缆旧正文` / `同轴电缆新正文`
 * 重合 0.8，但它们是两份不同的稿子，那种必须留给人工。
 */
const COVERED_MIN_CHARS = 120
/** 容器导读刷新时，新导读至少要达到旧导读的这个比例（防「导读生成失败」的兜底覆盖好内容） */
const NEW_GUIDE_MIN_RATIO = 0.6
/**
 * 容器导读刷新的**绝对下限**（字符数）。
 *
 * 只卡比例不够：小容器的旧导读本来就短（实测 31 字），导读生成失败时正文退化成
 * `本节包含：链路管理` 这种 21 字兜底，比例 21/31=0.68 反而过了 0.6 的关，
 * 于是拿一句废话覆盖掉真导读。兜底永远不超过几十字，正牌导读不会低于这个门槛。
 */
const NEW_GUIDE_MIN_CHARS = 80
/**
 * 「新正文明显更全」就覆盖的判据。
 *
 * 用户要的语义是「库里这份不全，就用新材料的」。字面包含判据（`new.includes(old)`）
 * 只认逐字包含，LLM 重写过一遍就永远落 `differ`→冲突保留旧版，于是「库里那份缺了一半」
 * 也照旧不更新。这里给一条保守的量化出口：**既长 50% 又多 100 字**才认为新材料更全。
 * 反例（实测）：章导读 259 字 vs 库里 1287 字 → 不满足，仍走冲突保留旧版。
 * 覆盖前旧正文会进版本历史，可回滚。
 */
const ADOPT_WIDER_RATIO = 1.5
const ADOPT_WIDER_DELTA = 100

/**
 * 合并匹配用的标题键：在 `titleKey` 之上**再剥掉括注内容**。
 *
 * `titleKey` 只删括号符号、括注文字仍参与比较，于是
 * `数据与信号（Data and Signal）` 与 `数据与信号` 是两个键；
 * 而 LLM 每轮给的括注都不一样（`曼彻斯特编码（Manchester）` /
 * `（Manchester Encoding）`），照原样比就是「每次都是新节点」。
 *
 * 剥完为空（标题本身就是 `（一）` 这种）时回落 `titleKey`，避免把所有空键并成一个。
 */
export function mergeKey(title: string): string {
  const stripped = titleKey(String(title ?? '').replace(/[（(][^（()）]*[）)]/g, ''))
  return stripped || titleKey(title)
}

/** 两个标题集合的重合度：按**较小**那侧算，允许「这轮多抽/少抽了几个子节点」。 */
export function childOverlap(a: Set<string>, b: Set<string>): number {
  // 小的那侧当分母；**必须拿另一侧查**——`small === b` 时还查 `b` 会恒等于 1.0，
  // 实测把「局域网」认成了「链路虚拟化」（子节点重合 100%），连带整棵子树重复新建。
  const [small, other] = a.size <= b.size ? [a, b] : [b, a]
  if (small.size === 0) return 0
  let inter = 0
  for (const k of small) if (other.has(k)) inter++
  return inter / small.size
}

/**
 * 新节点**所有后代**（含多层）的标题键。
 *
 * 粒度护栏要用它：「容器认领了自己后代里的叶子」在任何层级都是错的，
 * 只看直接子节点会漏掉隔一层的（实测 `差错控制` 抢走孙子层的 `汉明距离与检错纠错能力`）。
 */
export function descendantKeys(node: MergeInputNode): Set<string> {
  const out = new Set<string>()
  const stack = [...(node.children ?? [])]
  while (stack.length > 0) {
    const cur = stack.pop()!
    out.add(mergeKey(cur.title))
    stack.push(...(cur.children ?? []))
  }
  return out
}

/** 内容归一：压空白、去首尾。只用于"是否同一份内容"的判断，不改写正文。 */
function normContent(s: string): string {
  return (s ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export type ContentRelation = 'same' | 'new_wider' | 'old_wider' | 'differ' | 'old_empty'

/**
 * 新旧正文关系。
 *
 * `new_wider`（新内容包含旧内容）才允许覆盖——手工笔记通常是旧内容的子集扩充，
 * 反过来「库里更全」就保留库里的，绝不缩水。
 */
export function relateContent(oldC: string, newC: string): ContentRelation {
  const a = normContent(oldC)
  const b = normContent(newC)
  if (!a) return 'old_empty'
  if (a === b) return 'same'
  if (!b) return 'old_wider'
  if (b.includes(a)) return 'new_wider'
  if (a.includes(b)) return 'old_wider'
  return 'differ'
}

/** 段落切块：按行切（md 的标题/列表/表格都是行），忽略空行 */
function contentBlocks(s: string): string[] {
  return s
    .split(/\n+/)
    .map((x) => x.trim())
    .filter((x) => x.length > 0)
}

/** 字符二元组（去掉空白后再切，避免换行/空格把同一句话切成不同集合） */
function bigrams(s: string): Set<string> {
  const out = new Set<string>()
  const t = s.replace(/\s+/g, '')
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2))
  return out
}

/** 包含度 = 交集 / 较小集合。比 Jaccard 更适合「短段落是否已被长段落覆盖」 */
function containment(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  let inter = 0
  for (const x of small) if (large.has(x)) inter++
  return inter / small.size
}

/**
 * 段落级并集：保留 `oldC` 原文，把 `newC` 里**旧正文没有的段落**追加到末尾。
 *
 * 为什么需要它：`differ` 原先一律落 `conflict`（保留旧版、新材料白抽），
 * 而用户的诉求是「把内容合并到现有节点，现有的内容没有的再新增」。
 * 覆盖会删掉手工笔记，并集不会——最坏情况是少追加，不会丢已有内容。
 *
 * 去重按**字符二元组包含度**（阈值 0.8）：LLM 重写过的同一句话字面不同，
 * 但用词高度重合，能被认出是重复；真正新增的段落（新协议、新公式）重合度低，会留下。
 */
export function unionContent(
  oldC: string,
  newC: string,
  opts: {
    dupRatio?: number; minBlockChars?: number; minAddedChars?: number; minOverlap?: number
    /**
     * 增量流水线的「全覆盖」模式：把整体 minOverlap 门槛从 0.3 降到 0.1。
     *
     * 为什么需要：节点已被认领（同一 id = 同一个知识点），新材料正文若被整段重写，
     * 字面重合会落在 0.1~0.3（实测同义重写 0.148）→ 老逻辑判 conflict、新材料白抽。
     * 但完全无关的内容重合是 0.000（实测「同名但讲另一件事」）→ 0.1 这道低门槛
     * 仍能挡住它，不会把两个不同知识点硬并。段落去重 dupRatio 保留。
     */
    skipOverlapGate?: boolean
    /**
     * 强制追加：连 0.1 的门槛也跳过。只用于「已认领节点、兜底分支」——
     * 认领已由 LLM/结构确认是同一知识点，字面重合再低也该把新材料并进来。
     */
    forceAppend?: boolean
  } = {},
): { content: string; added_blocks: number; added_chars: number; overlap: number } {
  const dupRatio = opts.dupRatio ?? 0.8
  const minBlockChars = opts.minBlockChars ?? 12
  const minAddedChars = opts.minAddedChars ?? 40
  /** 新旧正文的整体字面重合下限。全覆盖 0.1（捞回同义重写 0.148）；forceAppend 连 0 都不过滤 */
  const minOverlap = opts.forceAppend ? 0 : (opts.skipOverlapGate ? 0.1 : (opts.minOverlap ?? 0.3))
  const oldN = normContent(oldC)
  const newN = normContent(newC)
  if (!oldN) {
    const blocks = contentBlocks(newN)
    return { content: newN, added_blocks: blocks.length, added_chars: newN.length, overlap: 0 }
  }
  // 新材料比旧材料窄（或完全一样）：没有可追加的东西
  if (!newN || oldN.includes(newN)) return { content: oldN, added_blocks: 0, added_chars: 0, overlap: 1 }

  const oldSets = contentBlocks(oldN).map(bigrams)
  const oldAll = bigrams(oldN)
  const overlap = containment(bigrams(newN), oldAll)
  if (overlap < minOverlap) {
    return { content: oldN, added_blocks: 0, added_chars: 0, overlap }
  }

  const kept: string[] = []
  const keptSets: Set<string>[] = []
  for (const block of contentBlocks(newN)) {
    if (block.length < minBlockChars) continue
    if (oldN.includes(block)) continue
    const s = bigrams(block)
    if (oldSets.some((o) => containment(s, o) >= dupRatio)) continue
    // 新材料自己也可能重复（同一句话出现两遍）
    if (keptSets.some((k) => containment(s, k) >= dupRatio)) continue
    kept.push(block)
    keptSets.push(s)
  }
  const added = kept.join('\n\n')
  // 只多出零星几个字不值得改一次库（还会平白多一条版本历史）
  if (kept.length === 0 || added.length < minAddedChars) {
    return { content: oldN, added_blocks: 0, added_chars: 0, overlap }
  }
  return { content: `${oldN}\n\n${added}`, added_blocks: kept.length, added_chars: added.length, overlap }
}

function pathJoin(prefix: string, title: string): string {
  return prefix ? `${prefix} / ${title}` : title
}

/** 新建节点的临时父键：用路径而不是标题（标题会重复，同一节里两个「特点」很常见）。 */
function newKey(path: string): string {
  return `__new__${path}`
}

export class KnowledgeMerger {
  private repo: KnowledgeRepository
  private service: KnowledgeService

  constructor(private db: DB) {
    this.repo = new KnowledgeRepository(db)
    this.service = new KnowledgeService(db)
  }

  /**
   * 生成合并计划（纯读，一个字节不写）。
   *
   * @param parentId 挂载点：新节点都建在这个节点下，比对也从它的子节点开始
   */
  plan(parentId: string, nodes: MergeInputNode[], opts: MergePlanOptions = {}): MergePlan {
    // 分批试跑时库里必然有大量「本次没抽到」的节点，全列出来会淹没真正的结论
    const reportMissing = opts.reportMissing !== false
    const refreshContainers = opts.containerRefresh !== false
    const crossLevel = opts.crossLevel !== false
    const parent = this.repo.findById(parentId)
    if (!parent) {
      throw new Error(`挂载点不存在：${parentId}`)
    }
    const items: MergeItem[] = []
    const ops: MergeOp[] = []
    const counts: Record<MergeAction, number> = {
      create: 0,
      unchanged: 0,
      update: 0,
      conflict: 0,
      missing: 0,
    }
    let missingTotal = 0
    let crossMatched = 0
    /**
     * 全局已认领的库节点。缺了它会有两个后果：
     * ① 同一个旧节点被两处新节点认领，落库时 update 两次（counts 与实际不符）；
     * ② 跨层认领走的节点，在它**原来的父层**仍会被当成「本次没抽到」报 missing。
     */
    const claimed = new Set<string>()
    /**
     * 访问过的旧层级。missing 必须**等整棵树都走完**再统计：
     * 跨层认领可能在「后一层」才发生（新树把节点提到了节级），
     * 边走边报会让同一节点既被认领、又在旧父下报一条 missing，而且结果取决于兄弟顺序。
     */
    const levels: Array<{ parentId: string; existing: Knowledge[]; prefix: string }> = []

    /**
     * 新材料自己的 `mergeKey → 节点` 索引（全树）。
     *
     * 只给「同名正主预留」用：语义 `same` 想认领某个库节点时，先看新树里有没有**另一个**
     * 节点与它同名；有就说明那个节点才是正主，语义不该抢（抢了同名节点只能重复新建）。
     */
    const reservedBySameTitle = new Map<string, MergeInputNode[]>()
    {
      const stack = [...nodes]
      while (stack.length > 0) {
        const cur = stack.pop()!
        const key = mergeKey(cur.title)
        const list = reservedBySameTitle.get(key)
        if (list) list.push(cur)
        else reservedBySameTitle.set(key, [cur])
        stack.push(...(cur.children ?? []))
      }
    }

    /** 某节点下**所有后代**的 `mergeKey → 节点` 索引（懒建；只在同父匹配失败时才需要） */
    const subtreeCache = new Map<string, Map<string, Knowledge[]>>()
    const subtreeIndex = (rootId: string): Map<string, Knowledge[]> => {
      const cached = subtreeCache.get(rootId)
      if (cached) return cached
      const idx = new Map<string, Knowledge[]>()
      const queue = [...this.repo.findChildren(rootId)]
      while (queue.length) {
        const n = queue.shift()!
        const key = mergeKey(n.title)
        const bucket = idx.get(key)
        if (bucket) bucket.push(n)
        else idx.set(key, [n])
        queue.push(...this.repo.findChildren(n.knowledge_id))
      }
      subtreeCache.set(rootId, idx)
      return idx
    }

    /**
     * @param scopeId 最近一个**库里真实存在**的祖先。跨层索引必须挂在它上面，不能挂在
     *   `curParentId`：新分组是本次才建的，它的子树在库里是空的，索引自然一个都找不到
     *   （实测第一次接跨层认领时 cross_level 恒为 0，就是这个原因）。
     */
    /** 旧节点的子标题键集合（容器签名用；同一节点会被反复比较，必须缓存） */
    const childKeyCache = new Map<string, Set<string> | null>()
    const oldChildKeys = (id: string): Set<string> | null => {
      if (childKeyCache.has(id)) return childKeyCache.get(id) ?? null
      const kids = this.repo.findChildren(id)
      const set = kids.length >= 2 ? new Set(kids.map((k) => mergeKey(k.title))) : null
      childKeyCache.set(id, set)
      return set
    }
    const newChildKeys = (n: MergeInputNode): Set<string> | null =>
      (n.children?.length ?? 0) >= 2 ? new Set(n.children!.map((c) => mergeKey(c.title))) : null

    const walk = (
      curParentId: string | null,
      list: MergeInputNode[],
      prefix: string,
      scopeId: string,
      topLevel = false,
    ): void => {
      const existing = this.repo.findChildren(curParentId)
      if (curParentId !== null && reportMissing) levels.push({ parentId: curParentId, existing, prefix })
      const byKey = new Map<string, Knowledge>()
      for (const k of existing) {
        const key = mergeKey(k.title)
        // 同父同名多条（历史遗留）：取第一条参与比对，其余留给 missing 报告
        if (!byKey.has(key)) byKey.set(key, k)
      }

      for (const node of list) {
        const key = mergeKey(node.title)
        const sem = node.uid ? opts.semantic?.get(node.uid) : undefined
        let hit: Knowledge | undefined = byKey.get(key)
        if (hit && claimed.has(hit.knowledge_id)) hit = undefined
        /**
         * 挂载点**本身就是这一章**（`--parent` 选的是「数据链路层」，材料抽出来的章也叫
         * 「数据链路层」）。不认这一条就会在它底下再建一层同名节点
         * （实测：`数据链路层 / 数据链路层 / 数据链路层的功能`），整棵树白多一层。
         */
        let hitSelf = false
        if (!hit && topLevel && curParentId === parentId && mergeKey(node.title) === mergeKey(parent.title)) {
          hit = parent
          hitSelf = true
        }
        // 语义判定为 part_of：新节点照建，但父换成库里那个节点（它因此变成容器）
        let forceParent: string | null = null
        let crossNote = ''
        /**
         * 语义 `same` 命中的是**别的分支下**的节点（实测：新材料的「点对点信道与广播信道」
         * 对上了「多路访问控制协议 / 两类链路与冲突」）。
         *
         * 这种命中只说明「库里已经有这个知识点」，**不能据此改挂**——那会把 3.4 的节点
         * 搬进 3.1，章节结构就烂了。所以跨父的语义命中一律只做「不另建」：
         * 不设 moved_from、不刷新容器导读，正文该怎么裁决还怎么裁决。
         */
        let semCrossParent = false
        // ── 结构优先：先看「子节点集合」和「本节内同名」，对不上才问语义 ──
        // 顺序很重要：语义 `same` 一旦先认领，真正的同名节点就抢不到它，只能新建重复
        // （实测：「停止等待协议」先抢走「停等协议的信道利用率」，后者再建一份）。
        // 同父找不到时，先看「子节点集合」这个比标题稳得多的信号：
        // 整形每轮都会给分组换个说法（`导向传输介质`→`导向介质`、`信息、信号与码元`→
        // `信息表示与传输单位`），但**它的孩子们没变**。标题对不上就重建一套分组，
        // 结果是同一层意思在库里存两遍。
        if (!hit && crossLevel) {
          const sig = newChildKeys(node)
          if (sig) {
            const scored: Array<{ k: Knowledge; score: number }> = []
            for (const o of existing) {
              if (claimed.has(o.knowledge_id) || o.knowledge_id === curParentId) continue
              const os = oldChildKeys(o.knowledge_id)
              if (!os) continue
              const score = childOverlap(sig, os)
              if (score >= CONTAINER_SIG_MIN) scored.push({ k: o, score })
            }
            scored.sort((x, y) => y.score - x.score)
            // 并列第一 = 两个旧容器都像，宁可新建也不猜
            if (scored.length > 0 && (scored.length === 1 || scored[0]!.score > scored[1]!.score)) {
              hit = scored[0]!.k
              crossMatched++
              crossNote = `；子节点重合 ${Math.round(scored[0]!.score * 100)}%，判定为同一容器（标题被改写，以库里为准）`
            }
          }
          // 再看「同名唯一」（叶子改名/换层走这条）
          if (!hit) {
            const findUnique = (rootId: string): { hit?: Knowledge; count: number } => {
              const cands = (subtreeIndex(rootId).get(key) ?? []).filter(
                (c) => !claimed.has(c.knowledge_id),
              )
              return { count: cands.length, ...(cands.length === 1 ? { hit: cands[0] } : {}) }
            }
            // 先在本节子树里找（最近的真实祖先），找不到再退到整章
            let r = findUnique(scopeId)
            let where = '本节'
            if (r.count === 0 && scopeId !== parentId) {
              // 跨节回退：新材料的组织结构与库里不同（实测「时隙 ALOHA」在库里是
              // 「多路访问控制协议 / 随机访问MAC协议」下的叶子，新材料把它挂在
              // 「随机访问MAC / 纯ALOHA」下），只在本书范围内找一次，不跨书
              r = findUnique(parentId)
              where = '本章'
            }
            if (r.hit) {
              hit = r.hit
              crossMatched++
              crossNote =
                where === '本章'
                  ? `；本章内同名唯一（跨节），按该节点认领${opts.reparent ? '并改挂' : '（保留原位）'}`
                  : `；父节点换名/换层，按本节内同名节点认领${opts.reparent ? '并改挂' : '（保留原位）'}`
            } else if (r.count > 1) {
              crossNote = `；${where}子树内有 ${r.count} 个同名节点，无法判断挂哪个，按新建处理`
            }
          }
        }
        // 结构都对不上，才轮到语义
        if (!hit && !forceParent && sem) {
          const tid = sem.target_ids[0]
          const tk = tid ? this.repo.findById(tid) : undefined
          /**
           * 「同名正主」预留：语义 `same` 命中库里的 X，而新树里**另有一个节点就叫 X**，
           * 那 X 应该留给那个同名节点认领（结构匹配比语义更可靠），这里不能抢。
           * 实测：新材料把「信道利用率」拆成「信道利用率的定义与停等协议分析」+「停等协议的信道利用率」，
           * 库里只有一个「停等协议的信道利用率」；前者被语义判 same 抢先认领，后者只能新建 ——
           * 库里出现两个同名节点，而前者的正文和标题本来就不是一回事。
           */
          const reserved = tk ? reservedBySameTitle.get(mergeKey(tk.title))?.filter((n) => n !== node) ?? [] : []
          if (sem.relation === 'same' && tk && reserved.length > 0 && !sem.force) {
            crossNote = `；语义判为同一知识，但另有同名节点「${reserved[0]!.title}」应当认领它，此处不抢占`
          } else if (sem.relation === 'same' && tk && !claimed.has(tk.knowledge_id)) {
            hit = tk
            crossNote = sem.force && reserved.length > 0
              ? `；增量比对确认同义（放行同名正主预留，正主「${tk.title}」）：${sem.reason}`
              : `；语义对回：${sem.reason}`
            if (tk.parent_id !== curParentId) {
              semCrossParent = true
              const up = tk.parent_id ? this.repo.findById(tk.parent_id) : undefined
              crossNote += `（该知识点在库里位于「${up?.title ?? '其他位置'}」下，只跳过重建、不改挂）`
            }
          } else if (sem.relation === 'part_of' && tk) {
            forceParent = tk.knowledge_id
            crossNote = `；语义对回：${sem.reason}`
          } else if (sem.relation === 'contains') {
            crossNote = `；语义对回：${sem.reason}`
          }
        }
        /**
         * 粒度对齐：**容器只认领容器，叶子只认领叶子**。
         *
         * 新材料把每一节抽成容器（有子节点），它认领的库节点却可能是一个叶子——
         * 一旦认领，`walk` 就会把整棵子树挂进那个叶子（第 802 行 `hit.knowledge_id`）。
         * 实测（第 3 章 v4 第一次落库）：`差错控制`（节容器）认领了
         * `汉明距离与检错纠错能力`（讲码距的叶子），库里立刻长出
         * `汉明距离… / 纠错编码 / 差错编码基本原理` 这种层级；`广域网` 认领
         * `PPP链路配置与状态机` 后，`点对点协议` 被挂进了 PPP 那一节。整棵树直接烂掉。
         *
         * 唯一例外：标题字面一致（同一知识点被细化成容器，认领是合理的演进）。
         */
        if (hit && !hitSelf) {
          const newIsContainer = (node.children?.length ?? 0) > 0
          const oldIsContainer = this.repo.findChildren(hit.knowledge_id).length > 0
          if (newIsContainer !== oldIsContainer && mergeKey(hit.title) !== mergeKey(node.title)) {
            crossNote += `；粒度不符（新材料这一节是${newIsContainer ? '容器' : '叶子'}，库里「${hit.title}」是${oldIsContainer ? '容器' : '叶子'}），认领会把子树塞错位置，改按新建`
            hit = undefined
            forceParent = null
            semCrossParent = false
          }
        }
        /**
         * 粒度对齐（同一个病的 `part_of` 侧）：**自带子节点的新节，不该被塞进库里的容器**。
         *
         * `part_of` 的正当用法是「新节点是库里某节点的一部分」（通常是叶子）。
         * 一旦新节点自己带着一整棵子树，`part_of` 等于把这一节整体挪进别人的容器里——
         * 实测（第 3 章 v4）：`共享式以太网`（一节，2 个子）被判成 `以太网交换机` 的一部分，
         * `可靠传输机制`（一节）被判成 `滑动窗口协议` 的一部分，两棵子树都挂错了地方。
         */
        if (forceParent) {
          const fp = this.repo.findById(forceParent)
          if (
            fp &&
            (node.children?.length ?? 0) > 0 &&
            this.repo.findChildren(fp.knowledge_id).length > 0 &&
            mergeKey(fp.title) !== mergeKey(node.title)
          ) {
            crossNote += `；粒度不符（新材料这一节自带子节点，不塞进「${fp.title}」里），改按新建`
            forceParent = null
          }
        }
        /**
         * 粒度护栏：**容器不该认领一个本来属于它自己后代的叶子**。
         *
         * 新结构把某一节提成了容器（`字符计数法` → 子 `字节计数法`），库里只有一个叶子
         * `字节计数法`。容器把它抢走，真正的同名子节点就只能新建，库里同一知识点存两份。
         * 放它过去：容器新建，子节点凭同名认领那个叶子。
         *
         * 必须看**整棵子树**，不能只看直接子节点：实测 `差错控制`（容器，语义判 same）
         * 抢走了它孙子层的 `汉明距离与检错纠错能力`（库里那个叶子就在 `差错检测与纠正` 下），
         * 真正的同名叶子随即判成新建——一份内容在库里存两遍。
         */
        if (
          hit &&
          !hitSelf &&
          (node.children?.length ?? 0) > 0 &&
          this.repo.findChildren(hit.knowledge_id).length === 0
        ) {
          const hitKey = mergeKey(hit.title)
          if (descendantKeys(node).has(hitKey)) {
            hit = undefined
            forceParent = null
            semCrossParent = false
            crossNote = ''
          }
        }
        const item: MergeItem = {
          action: 'create',
          // 章节点与挂载点重合时它就是那个节点本身，别再拼一层同名路径
          path: hitSelf ? prefix : pathJoin(prefix, node.title),
          title: node.title,
          parent_id: forceParent ?? curParentId,
          reason: '',
          new_chars: normContent(node.content).length,
          old_chars: 0,
          ...(node.page_from !== undefined ? { page_from: node.page_from } : {}),
          ...(node.page_to !== undefined ? { page_to: node.page_to } : {}),
        }

        if (hit) {
          claimed.add(hit.knowledge_id)
          item.knowledge_id = hit.knowledge_id
          item.old_chars = (hit.content ?? '').length
          if (opts.reparent && !hitSelf && !semCrossParent && crossNote && hit.parent_id !== curParentId) {
            item.moved_from = hit.parent_id ?? ''
            item.reason = crossNote
          }
          const moved = item.moved_from !== undefined
          const rel = relateContent(hit.content, node.content)
          const newLen = normContent(node.content).length
          const oldLen = normContent(hit.content).length
          /** 两边都是容器：正文是「导读」，比对语义与叶子不同 */
          const bothContainers =
            (node.children?.length ?? 0) > 0 && this.repo.findChildren(hit.knowledge_id).length > 0
          /**
           * 认领后正文只有两种结果：**追加**（库里没有的段落并进来）或**不动**（库里已全）。
           * 认不出来才新建——不留「conflict」第三态。
           *
           * 段落级并集：保留库里原文一个字不动，只把新材料里库里没有的段落追加到末尾。
           * 容器正文（导读）同样适用：增量流水线负责不遗漏，导读里的新信息也该并进来。
           */
          let union =
            rel === 'differ' && !hitSelf
              ? unionContent(hit.content, node.content)
              : { content: '', added_blocks: 0, added_chars: 0, overlap: 0 }
          /**
           * 全覆盖模式（默认开）：节点已认领 = 同一个知识点，新材料整段重写导致整体重合 <0.3
           * 时，第一次 union 会空手而归。这里降到 0.1 门槛再并一次（0.000 的无关内容仍挡住），
           * 只靠段落级去重防重复。结构优化（同义去重/重排）交给存量流水线。
           * `--no-full-coverage` 关（保留旧行为：低重合直接 conflict）。
           */
          let fullCoverage = false
          if (
            opts.fullCoverage === true &&
            rel === 'differ' && !hitSelf &&
            union.added_blocks === 0 && union.overlap < 0.3
          ) {
            const retry = unionContent(hit.content, node.content, { skipOverlapGate: true })
            if (retry.added_blocks > 0) { union = retry; fullCoverage = true }
          }
          const hasUnion = union.added_blocks > 0
          /**
           * 两边都是容器、且库里这份从没被人工编辑过 → 正文是导读，子节点变了就该跟着变。
           *
           * 但要防「导读生成失败」把好内容冲掉：失败时正文会退化成 `本节包含：…` 这种
           * 二十来字的兜底（实测 21 字 vs 库里 31 字，比例 0.68 反而过了 0.6 的关），
           * 所以除了比例还要卡绝对字数。跨父的语义命中也要排除：
           * 新材料那一节的导读不该覆盖另一章的容器导读。
           */
          const refreshable =
            refreshContainers &&
            !semCrossParent &&
            bothContainers &&
            (hit.edit_count ?? 0) === 0 &&
            newLen >= oldLen * NEW_GUIDE_MIN_RATIO &&
            newLen >= NEW_GUIDE_MIN_CHARS
          /** 新导读短到像兜底：宁可什么都不做，也不要把旧导读换成一句「本节包含：…」 */
          const guideTooShort = bothContainers && newLen < NEW_GUIDE_MIN_CHARS
          /**
           * 字面不包含、但新正文明显更全 → 覆盖（旧版进版本历史）。
           * 人工编辑过的容器不动：那种「更长」多半是人工补的，不该被教材原文冲掉。
           */
          const adoptWider =
            newLen >= oldLen * ADOPT_WIDER_RATIO &&
            newLen - oldLen >= ADOPT_WIDER_DELTA &&
            !(bothContainers && (hit.edit_count ?? 0) > 0)
          if (rel === 'same') {
            item.action = moved ? 'update' : 'unchanged'
            item.keep_content = moved
            item.reason = `正文一致${moved ? '，仅按新结构改挂' : ''}${crossNote}`
          } else if (rel === 'old_empty') {
            item.action = 'update'
            item.reason = `库里是空节点，用新正文填充${crossNote}`
          } else if (rel === 'new_wider') {
            item.action = 'update'
            item.reason = `新正文包含旧正文（新增了内容），覆盖${crossNote}`
          } else if (rel === 'old_wider') {
            if (refreshable) {
              item.action = 'update'
              item.reason = `容器导读随子节点重新生成（旧版未人工编辑），覆盖；旧版已存版本历史${crossNote}`
            } else {
              item.action = moved ? 'update' : 'unchanged'
              item.keep_content = moved
              item.reason = `库里正文更全（新正文是它的子集），保留原样${crossNote}`
            }
          } else if (refreshable) {
            item.action = 'update'
            item.reason = `容器导读随子节点重新生成（旧版未人工编辑），覆盖；旧版已存版本历史${crossNote}`
          } else if (guideTooShort && opts.fullCoverage !== true) {
            // 全覆盖模式下不拦短导读：哪怕只有一句话，也是新材料带来的内容，照样追加
            item.action = moved ? 'update' : 'unchanged'
            item.keep_content = moved
            item.reason = `新导读只有 ${newLen} 字（疑似导读生成失败的兜底），保留库里 ${oldLen} 字的旧版${crossNote}`
          } else if (adoptWider) {
            item.action = 'update'
            item.reason = `新正文明显更全（${newLen} 字 vs 库里 ${oldLen} 字，字面不是包含关系但讲的是同一处），用新材料覆盖；旧版已存版本历史${crossNote}`
          } else if (hasUnion) {
            // 合并到现有节点：库里的正文原样保留，只追加新材料独有的段落
            item.action = 'update'
            item.merged_content = union.content
            item.keep_title = true
            item.new_chars = normContent(union.content).length
            item.reason = `两边各有独有内容，已按段落合并（保留库里 ${oldLen} 字，追加新材料独有的 ${union.added_blocks} 段 / ${union.added_chars} 字${fullCoverage ? '，整段重写按全覆盖追加' : ''}）${crossNote}`
          } else if (union.overlap >= COVERED_OVERLAP && Math.min(oldLen, newLen) >= COVERED_MIN_CHARS) {
            /**
             * 并集算下来一段都加不进去、但两边字面高度重合 → **库里这份已经把新材料覆盖了**，
             * 只是措辞不同。这不该报 conflict（那是要人处理的信号），否则整章一堆假冲突，
             * 真需要人看的反而被埋掉。
             */
            item.action = moved ? 'update' : 'unchanged'
            item.keep_content = moved
            item.reason = `库里正文已覆盖新材料（字面重合 ${Math.round(union.overlap * 100)}%，没有可追加的段落）${moved ? '，仅按新结构改挂' : ''}${crossNote}`
          } else if (opts.fullCoverage === true) {
            /**
             * 增量流水线不留 conflict 第三态：认领成功（同一节点）而正文一段都并不进来、
             * 字面重合又低 → 说明新材料带来的全是库里没有的内容，整段追加，
             * 交给存量优化流水线去重/重排。`--no-full-coverage` 才保留 conflict 给人裁决。
             */
            const appended = unionContent(hit.content ?? '', node.content, { forceAppend: true, dupRatio: 1 })
            if (appended.added_blocks > 0) {
              item.action = 'update'
              item.merged_content = appended.content
              item.keep_title = true
              item.new_chars = normContent(appended.content).length
              item.reason = `两边正文各讲各的，按全覆盖整段追加新材料（${appended.added_blocks} 段 / ${appended.added_chars} 字），去重交存量优化${crossNote}`
            } else {
              item.action = moved ? 'update' : 'unchanged'
              item.keep_content = moved
              item.reason = `无新增内容，保留库里正文${crossNote}`
            }
          } else {
            // 关掉全覆盖：保留旧行为，conflict 留人工裁决
            item.action = moved ? 'update' : 'conflict'
            item.keep_content = moved
            item.reason = moved
              ? `两边各有独有内容，正文保留库里的版本，仅按新结构改挂${crossNote}`
              : `两边各有独有内容，默认不覆盖（需人工合并）${crossNote}`
          }
        } else {
          item.action = 'create'
          item.reason = `同父下没有同名节点${crossNote}`
        }

        /**
         * 正文换成新材料 → 标题也要同步换，否则库里留下「旧标题 + 新正文」的错位节点。
         *
         * 三个不动的情况：
         * - `keep_content`（只改挂 / 保留旧版 / 冲突）：正文一个字没写，标题当然不能动；
         * - `hitSelf`：挂载点本身是调用方指定的锚点，导入不该把章节点改名；
         * - 只有英文括注 / 标点 / 空白不同（`mergeKey` 相同）：那是 LLM 每轮的措辞抖动，
         *   写进库只会让标题反复横跳，还会平白多一次 edit_count。
         *
         * 旧标题不会被丢掉：`KnowledgeService.update` 在写之前把整行存进
         * `knowledge_revision`，回滚能连标题一起还原。
         */
        if (item.action === 'update' && !item.keep_content && !item.keep_title && !hitSelf && hit) {
          if (mergeKey(node.title) !== mergeKey(hit.title)) {
            item.rename_to = node.title
            item.old_title = hit.title
          }
        }

        counts[item.action]++
        items.push(item)
        if (item.action === 'create' || item.action === 'update') {
          ops.push({ action: item.action, item, node })
        }

        /**
         * 语义判定为 contains：新节点是库里若干节点的上位分组。
         * 这些节点要挂到**本次新建的**新节点下（整棵子树跟随），正文一个字不动——
         * 复用 `moved_from` 那条「改挂」通路：parent_id 先用新建节点的占位键，
         * apply 时占位键已换成真实 id，正好接上。
         */
        if (item.action === 'create' && sem?.relation === 'contains') {
          const hostKey = newKey(item.path)
          for (const tid of sem.target_ids) {
            const old = this.repo.findById(tid)
            if (!old || old.deleted_at || claimed.has(tid)) continue
            claimed.add(tid)
            const absorbItem: MergeItem = {
              action: 'update',
              path: pathJoin(item.path, old.title),
              title: old.title,
              knowledge_id: tid,
              parent_id: hostKey,
              reason: `库里已有该节点，改挂到本次新建的上位分组下（正文不动）：${sem.reason}`,
              new_chars: 0,
              old_chars: (old.content ?? '').length,
              keep_content: true,
              moved_from: old.parent_id ?? '',
            }
            counts.update++
            items.push(absorbItem)
            ops.push({ action: 'update', item: absorbItem, node: { title: old.title, content: old.content } })
          }
        }

        // 递归：新建节点用「路径」当占位键（标题会重复，路径不会），apply 时换成真实 id
        const isCreate = item.action === 'create'
        walk(
          isCreate ? newKey(item.path) : hit!.knowledge_id,
          node.children ?? [],
          item.path,
          // 新建分支的子树在库里不存在，跨层索引继续用上一层的真实祖先；
          // part_of 挂进库里节点后，它的子树就在那个节点下面，索引要从那里找
          isCreate ? (forceParent ?? scopeId) : hit!.knowledge_id,
        )
      }
    }

    walk(parentId, nodes, parent.title, parentId, true)

    // 库里多出来的（本次没抽到）：只报告，不删
    for (const lv of levels) {
      for (const k of lv.existing) {
        if (claimed.has(k.knowledge_id)) continue
        missingTotal++
        if (counts.missing >= MAX_MISSING_ITEMS) continue
        counts.missing++
        items.push({
          action: 'missing',
          path: pathJoin(lv.prefix, k.title),
          title: k.title,
          knowledge_id: k.knowledge_id,
          parent_id: lv.parentId,
          reason: '库里有、本次没抽到（可能是 LLM 漏抽或原文缺页），不删除',
          new_chars: 0,
          old_chars: (k.content ?? '').length,
        })
      }
    }

    return {
      parent_id: parentId,
      counts,
      items,
      ops,
      missing_total: missingTotal,
      cross_level: crossMatched,
    }
  }

  /** `id` 是不是 `ancestorId` 的后代（含自身）。用来拦住「改挂成环」。 */
  private isDescendantOf(id: string, ancestorId: string): boolean {
    let cur: string | null = id
    let guard = 0
    while (cur) {
      if (cur === ancestorId) return true
      if (++guard > 10000) return true // 库里已经有环：保守当成「是」，别再往上挂
      cur = this.repo.findById(cur)?.parent_id ?? null
    }
    return false
  }

  /**
   * 执行计划。默认 dry_run=true（只返回计划，不落库）——写入不可逆，
   * 调用方必须显式传 `dryRun: false` 才动数据。
   *
   * `tolerateItemErrors`：一条写失败时跳过它（连同它的子树）继续写其余，失败进 `failed`。
   * 录入用它——「一章 33 节里 1 个节点坏掉」不该等于整章 0 节；
   * 修复/回滚类调用不要用，那里半套结构比不写更糟。
   */
  apply(
    plan: MergePlan,
    opts: { dryRun?: boolean; tolerateItemErrors?: boolean } = {},
  ): MergeApplyResult {
    const dryRun = opts.dryRun !== false
    if (dryRun) {
      return { created: 0, updated: 0, ids: [], by_path: new Map(), mismatch: [], md_errors: 0, failed: [] }
    }

    const ids: string[] = []
    const byPath = new Map<string, string>()
    const mismatch: string[] = []
    let created = 0
    let updated = 0
    let mdErrors = 0
    /** 新建节点：`__new__标题` → 真实 id，供其子节点挂接 */
    const draftIds = new Map<string, string>()
    /** 逐条容错：写失败的节点（report 用） */
    const failed: MergeApplyResult['failed'] = []
    /**
     * 只有 **create 失败**才封它的子树：父节点不存在，子节点无处可挂，
     * 而且占位键永远换不到真实 id（会抛「计划与 ops 不一致」，把一个局部失败升级成整批）。
     * update 失败不封：那个节点在库里本来就在，它的子节点照样能建。
     */
    const failedCreates: string[] = []
    const blocked = (p: string): boolean =>
      failedCreates.some((f) => p === f || p.startsWith(`${f} / `))

    const run = (): void => {
      for (const op of plan.ops) {
        const opPath = op.item.path
        // 父节点没建起来：这一条也无处可挂。**必须留痕**——静默跳过就是
        // 「库里少了一棵子树而日志说成功」，事后只能靠数节点才发现。
        if (blocked(opPath)) {
          failed.push({ path: opPath, error: '父节点未写入，连同子树跳过' })
          continue
        }
        try {
          const parentKey = op.item.parent_id
          // 父节点是本次新建的：用占位键换真实 id（plan 阶段不知道 id）
          let realParent: string | null = parentKey
          if (parentKey !== null && parentKey.startsWith('__new__')) {
            const resolved = draftIds.get(parentKey)
            if (!resolved) {
              // **不能回落成 null**：那会让整棵子树静默变成根节点（2026-10-28 实测：
              // 手工裁剪计划时删掉了父节点的 op，7 个 OSI 层节点直接飞到了根级）。
              // 这是编程错误（计划与 ops 不一致），必须回滚而不是留半棵树。
              throw new Error(`父节点占位键没有对应的创建操作：${parentKey}（计划与 ops 不一致）`)
            }
            realParent = resolved
          }

          if (op.action === 'create') {
            const k = this.service.create({
              title: op.node.title,
              content: op.node.content,
              parent_id: realParent,
              knowledge_type: (op.node.knowledge_type ?? 'fact') as KnowledgeType,
              source: 'import',
            })
            created++
            ids.push(k.knowledge_id)
            byPath.set(op.item.path, k.knowledge_id)
            draftIds.set(newKey(op.item.path), k.knowledge_id)
            if (k.md_check && !k.md_check.ok) mdErrors += k.md_check.errors.length
          } else {
            const k0 = op.item.knowledge_id
            if (!k0) {
              mismatch.push(`${op.item.path}：标记为 update 却没有 knowledge_id`)
              continue
            }
            const patch: Parameters<KnowledgeService['update']>[1] = {}
            // 段落级合并的正文来自计划，不是 `node.content`：dry-run 看到多少字，落库就写多少字
            if (!op.item.keep_content) patch.content = op.item.merged_content ?? op.node.content
            // 正文换成新材料时，标题跟着换，避免「旧标题 + 新正文」的错位节点。
            // 旧标题已在 service.update 里随整行进 knowledge_revision，可回滚。
            // `keep_title`：合并进现有节点时保留库里标题（正文是「旧 + 新增」，标题仍然成立）。
            if (op.item.rename_to && !op.item.keep_title) patch.title = op.item.rename_to
            // 跨层认领的节点要一并改挂：只更正文不改父，会在旧分组下留一份「已更新但位置过期」的副本
            if (op.item.moved_from) {
              // 防环。服务层（`assertParentChangeOk`）已经会抛 KnowledgeMoveError，
              // 但它抛在事务里 → **整批回滚**：计划里一条坏操作会让整章一个字都写不进去。
              // 这里提前拦成 mismatch，坏的那条跳过、其余照写。
              if (realParent && this.isDescendantOf(realParent, k0)) {
                mismatch.push(`${op.item.path}：改挂会让「${op.node.title}」成为自己后代的子节点，已跳过`)
                continue
              }
              patch.parent_id = realParent
            }
            if (Object.keys(patch).length === 0) {
              // 既不用改正文也不用改挂（理论上不会发生）——别用空 patch 调 update，那是 EMPTY_UPDATE
              updated++
              continue
            }
            const k = this.service.update(k0, patch)
            if (!k) {
              mismatch.push(`${op.item.path}：update 目标已不存在（${k0}）`)
              continue
            }
            updated++
            ids.push(k.knowledge_id)
            byPath.set(op.item.path, k.knowledge_id)
          }
        } catch (e) {
          // 默认（严格模式）照旧整批回滚：修复/回滚类调用要的是「要么全成、要么全不成」。
          // 只有录入显式打开 tolerateItemErrors，才把这一条降级成「一条失败」。
          if (!opts.tolerateItemErrors) throw e
          failed.push({ path: opPath, error: (e as Error).message })
          if (op.action === 'create') failedCreates.push(opPath)
        }
      }
    }

    this.db.transaction(run)()

    // 预检说多少就该是多少。有失败条目时不再报 mismatch：
    // 差值已经由 `failed` 逐条解释过了，再叠一行「create 预期 120，实际 118」只是噪音。
    if (failed.length === 0) {
      if (created !== plan.counts.create) {
        mismatch.push(`create 预期 ${plan.counts.create}，实际 ${created}`)
      }
      if (updated !== plan.counts.update) {
        mismatch.push(`update 预期 ${plan.counts.update}，实际 ${updated}`)
      }
    }

    return { created, updated, ids, by_path: byPath, mismatch, md_errors: mdErrors, failed }
  }
}

/**
 * 一节里抽出来的东西：原子点 + 容器导读。
 *
 * 为什么把导读和原子点绑在一起传：两者的 key 都是 `FlatSection.path`，
 * 分成两个 Map 时只要有一处 key 拼法不同（多一个空格、少一层父标题），
 * 就会静默取不到值——而取不到的后果是容器正文又变回 OCR 原文，看起来「正常」。
 */
export interface ExtractedSection {
  nodes: SplitNode[]
  /** 2~4 句导读，当容器正文用。生成失败时为 undefined（退化为子节点清单） */
  guide?: string
}

/**
 * 把「章节树 + 每节抽出的原子点」拼成待合并的树。
 *
 * 为什么保留章节容器：库里的既有惯例是**每个节点都带讲解正文**（父节点不是空壳，
 * 实测 769 个节点里只有 4 个空正文容器）。容器正文用**模型写的导读**，
 * 不是 `sec.body` 原文——原文是 OCR 生料（`顿`/页眉/图片残骸），
 * 直接铺进图谱会让人以为整条链路没走 AI。原文可由 `source_path` 回 PDF 追溯。
 *
 * `习题/答案` 段默认**整节跳过**：那是题库的料，塞进知识树会把题目正文当讲解。
 */
export function buildKnowledgeTree(
  chapters: OutlineSection[],
  extracted: Map<string, ExtractedSection>,
  opts: { skipKinds?: SectionKind[]; prune?: boolean } = {},
): MergeInputNode[] {
  const skip = new Set<SectionKind>(opts.skipKinds ?? ['exercise', 'answer'])
  // 默认只保留「本次真抽到知识点」的分支。否则只抽了 1.1.1、却会把整章 30 多节
  // 连导读一起建出来（实测 2 节 → 118 条 create），完全不是分批试跑的意思。
  const prune = opts.prune !== false
  /** run 内唯一即可：语义对回的决策只在这一次计划里生效，不跨进程复用 */
  let seq = 0
  const nextUid = (): string => `n${++seq}`

  const convert = (sec: OutlineSection, prefix: string): MergeInputNode | null => {
    if (skip.has(sec.kind)) return null
    const path = prefix ? `${prefix} / ${sec.title}` : sec.title
    const hit = extracted.get(path)
    const points = hit?.nodes ?? []
    const guide = hit?.guide?.trim()
    const kids: MergeInputNode[] = []
    // 先放本节提炼出的原子点（比子节更具体），再放子节
    for (const p of points) {
      kids.push({
        title: p.title,
        content: p.content,
        knowledge_type: p.knowledge_type,
        source_path: path,
        uid: nextUid(),
        children: pointChildren(p, path),
      })
    }
    for (const child of sec.children) {
      const c = convert(child, path)
      if (c) kids.push(c)
    }
    const hasBody = (sec.body ?? '').trim().length > 0
    if (!hasBody && kids.length === 0) return null
    if (prune && points.length === 0 && kids.length === 0) return null
    return {
      title: sec.title,
      // 导读优先。**绝不能写 `|| sec.body`**：原文会盖掉导读、把生料带进图谱，
      // 而且它字数更多、比对时恒判 `old_wider`，一旦落库就再也覆盖不掉了。
      content: guide || outlineContent(kids),
      // 章/节是容器：统一 fact（教材正文以事实/机制陈述为主，细节交给原子点自己标）
      knowledge_type: 'fact',
      source_path: path,
      uid: nextUid(),
      page_from: sec.page_from,
      page_to: sec.page_to,
      children: kids,
    }
  }

  const pointChildren = (n: SplitNode, path: string): MergeInputNode[] =>
    (n.children ?? []).map((c) => ({
      title: c.title,
      content: c.content,
      knowledge_type: c.knowledge_type,
      source_path: path,
      uid: nextUid(),
      children: pointChildren(c, path),
    }))

  const out: MergeInputNode[] = []
  for (const ch of chapters) {
    const n = convert(ch, '')
    if (n) out.push(n)
  }
  return out
}

/**
 * 容器节点没有直属正文时的兜底内容。
 *
 * 为什么不给空字符串：库里的惯例是每个节点都能点开看（769 个节点只有 4 个空正文），
 * 一堆空壳子节点在图上和详情页里都像坏数据。一句「本节包含…」既解释了自己，
 * 也让人知道该往下点。
 */
function outlineContent(children: MergeInputNode[]): string {
  if (children.length === 0) return '本节暂无摘要。'
  const names = children.slice(0, 12).map((c) => c.title)
  const more = children.length > names.length ? ` 等 ${children.length} 项` : ''
  return `本节包含：${names.join('、')}${more}。`
}
