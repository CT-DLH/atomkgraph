// 知识树结构整形（R46）：把「按教材顺序平铺」的层级改成「按知识结构组织」的层级。
//
// 为什么单独一个 LLM 调用而不是写进拆解提示词：
//   · 拆解只看得到 2600 字一块，11 个并列指标可能来自不同块，拆的时候谁也看不见全貌；
//   · 拆解要同时管粒度、正文质量、JSON 格式，再加「顺便想清楚层级」只会两头都松
//     （`extractSectionGuide` 单独调用也是这个理由，实测有效）。
//
// 与拆解的分工是硬的：**整形不动正文**。它只能
//   ① 折叠冗余包装层（`fold`）② 新建分组层（`title` + `children`）③ 原样保留（`keep`）。
// 叶子节点的 title / content 一律由编号指回原对象，模型改不了——这样「结构变好」与
// 「内容被悄悄改写」这两件事不会混在一次调用里，出问题也查得清是哪一步。
//
// 两类问题都来自实际返工：
//   · 1.1.5「计算机网络的分类」下多一层「网络分类维度（Classification Dimensions）」，
//     标题没增加任何限定，只是把本节主题换个说法；
//   · 1.1.6「计算机网络的性能指标」平铺 11 个指标（速率/带宽/吞吐量 + 5 种时延 + 2 个综合量），
//     读者一次要扫 11 行，而它们本来分成三组。

import { chatDetailed, loadConfig, LLMError, type LLMConfig } from '../llm/client.js'
import { repairJsonText } from '../llm/json-repair.js'
import { titleKey } from './outline.js'
import type { ChatFn } from './extract.js'
import type { SplitNode } from '../services/import-service.js'

/** 并列子节点达到这个数才考虑分组（少于它，分组比平铺更难扫读） */
export const GROUP_MIN = 6
/** 单节节点总数上限：再多就不整形（输入太长模型会漏编号，得不偿失） */
export const SHAPE_MAX_NODES = 48
/** 整形协议版本。改提示词或输出格式必须 +1——计划缓存要跟着失效。 */
export const SHAPE_VERSION = 1

export interface ShapeEntry {
  /** 原样保留这个编号 */
  keep?: number
  /** 折叠掉这一层（它的子节点必须自己出现在别处）；内容由 container_note 承接 */
  fold?: number
  /** 新建分组层 */
  title?: string
  content?: string
  children?: ShapeEntry[]
}

export interface ShapePlan {
  nodes?: ShapeEntry[]
  /** 折叠掉的那一层里没被导读覆盖的实质内容 */
  container_note?: string
}

export interface ShapeResult {
  nodes: SplitNode[]
  /** 被折叠掉的包装层标题 */
  collapsed: string[]
  /** 新建的分组标题 */
  groups: string[]
  /** 要补进容器正文的说明（可能为空） */
  note: string
  warnings: string[]
}

export interface ShapeOptions {
  cfg?: LLMConfig
  /** 注入替身（测试用假模型） */
  chat?: ChatFn
  groupMin?: number
  maxTokens?: number
}

export interface ShapeContext {
  /** 本节标题（判断「这一层是不是本节主题的同义重述」要它） */
  title: string
  /** 本节路径，给模型一点上下文 */
  path?: string
  /** 本节导读：模型要据此判断折叠掉的内容是否已被覆盖 */
  guide?: string
}

/**
 * 这一节值不值得整形。
 *
 * 两个判据都是结构性的，不看标题字面（用正则认「维度/概述/基本概念」迟早误伤）：
 *   · 有嵌套 → 可能藏着包装层；
 *   · 顶层并列 ≥6 → 平铺过多。
 * 4 个并列叶子、单叶子这类结构无论怎么整形都不会更好，省掉这次调用。
 */
export function needsShape(nodes: SplitNode[], opts: { groupMin?: number } = {}): boolean {
  if (nodes.length >= (opts.groupMin ?? GROUP_MIN)) return true
  return nodes.some((n) => (n.children?.length ?? 0) > 0)
}

function countNodes(nodes: SplitNode[]): number {
  let n = 0
  for (const node of nodes) {
    n++
    if (node.children?.length) n += countNodes(node.children)
  }
  return n
}

/** 一句话提要：模型靠它判断这层到底在讲什么，不需要读全文 */
export function briefOf(content: string, max = 60): string {
  const flat = (content ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[|#>*`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!flat) return ''
  const m = flat.match(/^.{1,80}?[。！？；]/)
  const s = (m?.[0] ?? flat).trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 摊平成带编号的缩进清单。编号 = 稳定引用，模型只能回编号，不能自由起名再拿标题去匹配。 */
export function flattenForPrompt(nodes: SplitNode[]): { text: string; index: Map<number, SplitNode> } {
  const index = new Map<number, SplitNode>()
  let seq = 0
  const lines: string[] = []
  const walk = (list: SplitNode[], depth: number): void => {
    for (const n of list) {
      seq++
      index.set(seq, n)
      const brief = briefOf(n.content)
      lines.push(
        `${'  '.repeat(depth)}${seq} [${n.knowledge_type}·${(n.content ?? '').length}字] ${n.title}` +
          (brief ? `｜${brief}` : ''),
      )
      if (n.children?.length) walk(n.children, depth + 1)
    }
  }
  walk(nodes, 0)
  return { text: lines.join('\n'), index }
}

export const SHAPE_SYSTEM_PROMPT = `你是知识点树的结构编辑，只做一件事：把「按教材顺序平铺」的层级改成「按知识结构组织」的层级。

你不写知识点正文：不新增叶子、不改写叶子内容、不合并不同概念。只允许调整层级、折叠冗余层、新建分组层。

【必须修的两类问题】

1) 冗余包装层（最常见）
   某个节点的标题只是本节主题的另一种说法，真正的具体内容都在它下面。
   例：本节「计算机网络的分类」，拆出来的却是
       网络分类维度（Classification Dimensions）← 多余的这一层
         ├ 按传输介质分类
         ├ 按覆盖范围分类
         └ …
   正确做法：用 fold 折叠这一层，把它的子节点直接提到本节之下。
   判断标准：这一层的标题没有增加任何新的限定（「维度」「概述」「基本概念」「分类方式」这类套话），
   去掉它以后读者从父节点能直接理解各子节点。折叠时它下面只要有子节点，就一个都不能少地列出来。
   例外：这一层自己承载了不可省的讲解（定义、判据、公式、对比表）→ 保留，但把标题改成能与父节点
   区分的名字，并把它不可省的部分写进 container_note。

2) 平铺过多
   同一父节点下并列子节点 ≥6 个、且能按认知任务分组时，先分组（2~5 组）。
   例：本节「计算机网络的性能指标」平铺了 11 个：数据传输速率、网络带宽、吞吐量、发送时延、传播时延、
   处理时延、排队时延、总时延、往返时延、时延带宽积、信道利用率。它们本来分成三组：
     速率与容量：数据传输速率、网络带宽、吞吐量
     时延构成：发送时延、传播时延、处理时延、排队时延、总时延、往返时延
     综合指标：时延带宽积、信道利用率
   组名按认知任务取（「速率与容量」「时延构成」「分类方式」「检错与纠错」），不要用「其他」「综合」
   「基本概念」这类空名，也不要按教材小节号分组。落单的直接留在顶层，不要为凑组硬塞。
   分组要写一句导语（content），说明这一组为什么放在一起、回答什么问题——不要写成「包含 A、B、C」。

【硬约束】
- 输出必须覆盖输入里的每一个编号，且每个编号只出现一次（keep 或 fold 都算覆盖）。
  漏掉的编号会被系统按原顺序补回顶层，等于这一步白做；重复引用只保留第一次。
- 不允许新增叶子节点；分组层是唯一允许新增的东西，而且只加一层，不要套两层。
- 层级按包含 / 递进关系，不按教材讲授顺序。
- 编号是稳定引用，不要自己重新编号。
- 结构本来就合理（没有包装层、也不用分组）时，原样 keep 全部编号即可。

【输出】严格 JSON，不要解释文字：
{
  "nodes": [
    {"fold": 1},
    {"keep": 2},
    {"title": "时延构成", "content": "组导语，一句话说清为什么放一起", "children": [{"keep": 5}, {"keep": 6}]}
  ],
  "container_note": "（没有就省略）折叠掉的那一层里、导读没覆盖到的实质内容；与导读重复的一律不要"
}`

/**
 * 节点标题是不是「本节主题换个说法」。
 *
 * 先剥英文括注再走 `titleKey`：书上的节点常写成 `编码与调制（Encoding and Modulation）`，
 * 而节标题是 `2.1.3 编码与调制`——不剥括注两边永远不等，包装层就永远折不掉。
 */
export function sameAsSectionTitle(title: string, sectionTitle?: string): boolean {
  if (!sectionTitle) return false
  const bare = (t: string) => titleKey(t.replace(/[（(][^（()）]*[）)]/g, ''))
  const a = bare(title)
  const b = bare(sectionTitle)
  return a.length > 0 && a === b
}

export function buildShapeUserPrompt(ctx: ShapeContext, nodes: SplitNode[]): string {
  const { text } = flattenForPrompt(nodes)
  const guide = (ctx.guide ?? '').trim()
  return [
    `【本节】${ctx.title}`,
    ctx.path && ctx.path !== ctx.title ? `【位置】${ctx.path}` : '',
    `【本节导读】${guide || '（无）'}`,
    `【现有结构】（编号是唯一引用，缩进表示现有层级）`,
    text,
  ]
    .filter(Boolean)
    .join('\n')
}

/** 解析整形结果。坏 JSON 一律抛错——静默返回空树等于把整节知识点丢掉。 */
export function parseShapePlan(raw: string): ShapePlan {
  const cleaned = repairJsonText(raw ?? '')
  let parsed: ShapePlan
  try {
    parsed = JSON.parse(cleaned) as ShapePlan
  } catch (e) {
    throw new LLMError('LLM_BAD_JSON', `结构整形结果不是合法 JSON：${(e as Error).message}`, {
      raw: (raw ?? '').slice(0, 2000),
    })
  }
  if (!Array.isArray(parsed?.nodes)) {
    throw new LLMError('LLM_BAD_JSON', '结构整形结果缺少 nodes 数组', { raw: (raw ?? '').slice(0, 1200) })
  }
  return parsed
}

/**
 * 把整形计划落到树上。
 *
 * 编号语义与喂给模型的那份清单**必须完全一致**（`flattenForPrompt` 的全树前序编号），
 * 否则模型说「保留 #2」指的是「网络分类维度」下的第一个分类方式，代码却去顶层取第 2 个——
 * 这条错位在测试里表现为「计划看着对、树却全散」。
 *
 * `keep` 覆盖整棵子树（保留即原样保留），`fold` 只覆盖自己（它的子节点必须显式出现）。
 * 三道兜底都对着「模型会漏/会重/会乱造编号」：
 *   ① 漏掉的编号按编号顺序补回顶层（宁可层级没变，也不能丢知识点）；
 *   ② 重复引用只留第一次，越界编号忽略；
 *   ③ 只有一个成员的分组、以及「唯一的顶层分组」都摊平——否则又会造出新的包装层。
 */
/**
 * 把若干段正文并进容器导语，**按段去重**。
 *
 * 为什么不能直接 `join('\n\n')`：模型常把同一段话既写进 `container_note`，
 * 又原样留在一个被折叠的包装层里（第 6 章实测 3/47 节点出现整段重复：
 * 「电子邮件系统的组成结构」213 字里有两段一模一样的「用户代理…邮件服务器…」）。
 * 还有更隐蔽的一半重复：note 是完整段落，被折叠层是它的后半截，
 * 直接拼会读成「说了一遍，又说半遍」。
 *
 * 规则：
 *   1. 新段已被现有正文完整包含 → 丢弃；
 *   2. 现有正文里某段（>40 字）被新段包含 → 用新段替换掉那段（新段更全）；
 *   3. 其余照常追加。
 */
function mergeNotes(base: string, extras: string[]): string {
  let out = base.trim()
  for (const raw of extras) {
    const t = raw.trim()
    if (!t) continue
    if (!out) {
      out = t
      continue
    }
    if (out.includes(t)) continue
    const paras = out.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean)
    const covered = paras.filter((p) => p.length > 40 && t.includes(p))
    if (covered.length) {
      out = [...paras.filter((p) => !covered.includes(p)), t].join('\n\n').trim()
      continue
    }
    out = `${out}\n\n${t}`
  }
  return out
}

export function applyShapePlan(
  nodes: SplitNode[],
  plan: ShapePlan,
  opts: { sectionTitle?: string } = {},
): ShapeResult {
  const warnings: string[] = []
  const used = new Set<number>()
  const foldedIdx = new Set<number>()
  const synthetic = new Set<SplitNode>()
  const collapsed: string[] = []
  const groups: string[] = []

  const { index: flat } = flattenForPrompt(nodes)
  const idxOf = new Map<SplitNode, number>()
  for (const [i, n] of flat) idxOf.set(n, i)

  /** keep 一个节点 = 它整棵子树都落地了 */
  const coverSubtree = (n: SplitNode): void => {
    const i = idxOf.get(n)
    if (i !== undefined) used.add(i)
    for (const c of n.children ?? []) coverSubtree(c)
  }

  const take = (raw: unknown, mode: 'keep' | 'fold'): SplitNode | null => {
    const i = typeof raw === 'number' ? raw : Number.NaN
    if (!Number.isInteger(i) || !flat.has(i)) {
      warnings.push(`模型引用了不存在的编号 #${String(raw)}，已忽略`)
      return null
    }
    if (used.has(i)) {
      warnings.push(`编号 #${i} 被重复引用，只保留第一次`)
      return null
    }
    const n = flat.get(i)!
    if (mode === 'fold') {
      // 折叠只去掉这一层，子节点得靠模型自己列。
      // **不能在这里判「子节点列没列」**：模型常把 {"fold":1} 写在子节点之前，
      // 那时 used 里当然还没有它们 —— 会满屏假警报。漏掉的由末尾的补回兜底统一报。
      used.add(i)
      return n
    }
    coverSubtree(n)
    return n
  }

  const build = (entries: ShapeEntry[] | undefined, depth: number): SplitNode[] => {
    const out: SplitNode[] = []
    for (const e of entries ?? []) {
      if (!e || typeof e !== 'object') {
        warnings.push('整形计划里出现非法条目，已跳过')
        continue
      }
      if (typeof e.keep === 'number') {
        const n = take(e.keep, 'keep')
        if (n) out.push(n)
        continue
      }
      if (typeof e.fold === 'number') {
        const n = take(e.fold, 'fold')
        if (n) {
          foldedIdx.add(e.fold)
          collapsed.push(n.title)
        }
        continue
      }
      const title = (e.title ?? '').trim()
      if (!title) {
        warnings.push('分组缺少标题，已忽略')
        continue
      }
      if (depth >= 1) {
        // 只允许加一层分组：再深就是模型自己造层级，把成员直接放到这一层
        warnings.push(`分组「${title}」超过允许深度，成员已上提`)
        out.push(...build(e.children, depth))
        continue
      }
      const kids = build(e.children, depth + 1)
      if (kids.length === 0) {
        warnings.push(`分组「${title}」没有成员，已丢弃`)
        continue
      }
      if (kids.length === 1) {
        warnings.push(`分组「${title}」只有一个成员，已摊平`)
        out.push(kids[0]!)
        continue
      }
      const g: SplitNode = {
        title,
        content: (e.content ?? '').trim(),
        parent_hint: null,
        knowledge_type: 'fact',
        children: kids,
      }
      synthetic.add(g)
      groups.push(title)
      out.push(g)
    }
    return out
  }

  let out = build(plan.nodes, 0)

  // 模型常把「整节内容」包进一个组，等于换个名字重造了包装层——摊平它
  let guard = 0
  while (out.length === 1 && synthetic.has(out[0]!) && guard++ < 8) {
    const g = out[0]!
    warnings.push(`唯一的顶层分组「${g.title}」等于又包了一层，已摊平`)
    collapsed.push(g.title)
    const at = groups.indexOf(g.title)
    if (at >= 0) groups.splice(at, 1)
    synthetic.delete(g)
    out = g.children ?? []
  }

  // 顶层只剩一个**与本节同名**的原节点 = 提示词要求 fold 的同义包装层，模型没照做。
  // 实测反复出现（2.1.3「编码与调制」、2.3.1「中继器」都留了一层），
  // 而模型那次调用同时把子节点 keep 了一遍 → 全是「重复引用」，结构等于没变。
  // 规则兜底：折叠它，子节点上提，它的正文并进容器正文（不静默丢内容）。
  const autoFolded: SplitNode[] = []
  if (out.length === 1 && !synthetic.has(out[0]!)) {
    const w = out[0]!
    if (sameAsSectionTitle(w.title, opts.sectionTitle) && (w.children?.length ?? 0) > 0) {
      warnings.push(`顶层只剩与本节同名的「${w.title}」，折叠这一层`)
      collapsed.push(w.title)
      const i = idxOf.get(w)
      if (i !== undefined) foldedIdx.add(i)
      autoFolded.push(w)
      out = [...(w.children ?? [])]
    }
  }

  /**
   * 摊平「连续单链嵌套」。
   *
   * 模型常把**并列**的功能点写成层层包含，产生很深的单链：
   * ```
   * 支撑功能
   *   └ 时钟管理
   *       └ 中断机制      ← 教材里是并列的「2）中断机制」
   *           └ 原语        ← 教材里是并列的「3）原语」
   * ```
   *
   * ## 判据刻意保守
   *
   * 只在**父节点正文几乎为空**（<30 字）时才摊平——那说明这一层只是模型的包装，
   * 本身没讲任何内容。实测第 1 章那条 9 层链每一层都有 200~600 字正文，
   * 属于「模型把并列关系改写成了包含关系」，是**语义错误**，
   * 结构变换改不动它：把有正文的父节点摊掉，等于打乱真实的内容归属。
   *
   * 这种错误要靠抽取 prompt 或人工修订，不能在这里硬掰。
   * 之前尝试用「单子节点链」直接摊平，结果把 `中断机制` 的子节点整个弄丢过
   * （替换父节点时用了 `{...only}`，覆盖掉了它原有的 children），所以收紧到这个判据。
   *
   * 摊平时把父节点正文并入子节点，**不丢字**。
   */
  let flattenGuard = 0
  const flattenChain = (nodes: SplitNode[]): SplitNode[] =>
    nodes.map((n) => {
      if (!n.children?.length) return n
      let cur: SplitNode = { ...n, children: flattenChain(n.children) }
      while (
        flattenGuard++ < 500 &&
        cur.children?.length === 1 &&
        (cur.content ?? '').trim().length < 30
      ) {
        const only = cur.children[0]!
        // 唯一子节点必须自己有内容或有下级，否则摊平会把它变成空壳
        if (!(only.content ?? '').trim() && !only.children?.length) break
        warnings.push(`「${cur.title}」是无正文的包装层，已摊平`)
        collapsed.push(cur.title)
        cur = {
          ...only,
          // children 必须保留 only 自己的（展开写，别被 ...only 后的覆盖顺序坑到）
          children: only.children ?? [],
          content: mergeNotes(cur.content ?? '', [only.content ?? '']),
        }
      }
      return cur
    })

  out = flattenChain(out)

  if (out.length === 0) {
    return {
      nodes,
      collapsed: [],
      groups: [],
      note: '',
      warnings: [...warnings, '模型没有给出可用结构，保留原样'],
    }
  }

  // 漏掉的编号：补回顶层，编号小的在前（尽量贴近原顺序）
  const missing = [...flat.keys()].filter((i) => !used.has(i)).sort((a, b) => a - b)
  if (missing.length) {
    warnings.push(`模型漏掉了 ${missing.length} 个节点（${missing.map((i) => `#${i}`).join('、')}），已按原顺序补回顶层`)
    out = [...out, ...missing.map((i) => flat.get(i)!)]
  }

  let note = (plan.container_note ?? '').trim()
  // 规则折叠掉的包装层，正文只能由我们自己承接（模型没给 container_note）
  const extra = autoFolded.map((n) => (n.content ?? '').trim()).filter(Boolean)
  if (extra.length) note = mergeNotes(note, extra)

  // 折叠层的正文如果没被 container_note 承接，就是静默丢内容——报出来让人抽查
  const foldedChars = [...foldedIdx].reduce((n, i) => n + (flat.get(i)?.content ?? '').length, 0)
  if (foldedChars > 200 && note.length < foldedChars * 0.4) {
    warnings.push(
      `折叠了 ${foldedChars} 字的内容，但只承接了 ${note.length} 字进容器正文（可能丢了解释，建议抽查）`,
    )
  }

  return { nodes: out, collapsed, groups, note, warnings }
}

export interface ShapeCallResult extends ShapeResult {
  /** true = 结构本来就简单，没调模型 */
  skipped: boolean
  ms: number
}

/**
 * 整形一节的知识点。
 *
 * 只抛「模型没给出可用结果」这类错，由调用方降级成原结构；**任何情况下都不丢节点**——
 * 结构不理想可以下一轮再调，知识点丢了得回 PDF 重跑。
 */
export async function shapeSectionTree(
  ctx: ShapeContext,
  nodes: SplitNode[],
  opts: ShapeOptions = {},
): Promise<ShapeCallResult> {
  const skip = (warnings: string[], ms = 0): ShapeCallResult => ({
    nodes,
    collapsed: [],
    groups: [],
    note: '',
    warnings,
    skipped: true,
    ms,
  })

  if (nodes.length === 0) return skip([])
  if (!needsShape(nodes, opts)) return skip([])
  const total = countNodes(nodes)
  if (total > SHAPE_MAX_NODES) {
    return skip([`本节 ${total} 个节点超过整形上限 ${SHAPE_MAX_NODES}，跳过结构整形（层级可能仍然平铺）`])
  }

  const conf = opts.cfg ?? loadConfig('SPLIT')
  const run = opts.chat ?? chatDetailed
  const t0 = Date.now()
  const r = await run(
    conf,
    [
      { role: 'system', content: SHAPE_SYSTEM_PROMPT },
      { role: 'user', content: buildShapeUserPrompt(ctx, nodes) },
    ],
    { json: true, maxTokens: opts.maxTokens ?? 4096, temperature: 0 },
  )
  if (!r.content.trim()) {
    throw new LLMError('LLM_EMPTY', `「${ctx.title}」的结构整形没有返回正文（finish_reason=${r.finish_reason ?? 'null'}）。`, {
      provider: conf.provider,
      model: conf.model,
      finish_reason: r.finish_reason,
    })
  }
  if (r.truncated) {
    // 截断的整形结果是残树：后面的节点全丢，绝不能当成功
    throw new LLMError('LLM_TRUNCATED', `「${ctx.title}」的结构整形被截断（finish_reason=length）。`, {
      provider: conf.provider,
      model: conf.model,
    })
  }
  const applied = applyShapePlan(nodes, parseShapePlan(r.content), { sectionTitle: ctx.title })
  return { ...applied, skipped: false, ms: Date.now() - t0 }
}
