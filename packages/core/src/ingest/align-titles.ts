// 标题对齐：把「这一轮新抽出来的节点」里那些**只是换了说法**的标题，改回库里已有的原标题。
//
// 为什么需要它：结构整形（shape-tree）是模型做的，同一节跑两遍会得到两套叫法
// （`导向传输介质`→`导向介质`、`码元速率与信息速率`→`码元传输速率`）。
// 合并器能靠「子节点重合」认出改了名的**容器**，但叶子没有子节点可依，
// 字符串也八竿子打不着 → 每个叶子都当新节点建一遍，旧的那个变成没人管的僵尸。
//
// 分工：这一步只**改标题**，一个字节正文都不碰；改完再走 KnowledgeMerger 的正常匹配。
// 这样「认不认得出是同一个」和「内容该不该覆盖」两件事各自独立，出问题好定位。
//
// 保守原则：宁可漏对齐，不可错对齐。漏了只是多一条记录；错了会让两个知识点互相覆盖
// （`奈氏准则` 与 `香农定理` 长得很像，但绝不能并成一个）。

import { chatDetailed, loadConfig, LLMError, type LLMConfig } from '../llm/client.js'
import { repairJsonText } from '../llm/json-repair.js'
import { indexedItems, pickIndex, pickString } from './indexed-json.js'
import { mergeKey } from './knowledge-merge.js'
import type { ChatFn } from './extract.js'
import type { MergeInputNode } from './knowledge-merge.js'

/** 库里已有的一个节点（给模型当对照表用） */
export interface ExistingNode {
  /** 从挂载点起的完整路径 */
  path: string
  title: string
  /** 有没有子节点：容器只能对容器，叶子只能对叶子 */
  isContainer: boolean
  /**
   * 正文开头一小段。只给标题时，模型会把**并列的同级概念**认成同一个
   * （实测 `红外与激光通信` 被对齐到 `卫星通信`、`模拟数据编码` 被对齐到 `模拟数据数字化（PCM）`）——
   * 一串并列名词之间没有语义差别，给了正文才看得出「它讲的是哪件事」。
   */
  brief?: string
}

export interface AlignRename {
  index: number
  title: string
}

export interface AlignPlan {
  renames: AlignRename[]
  warnings: string[]
}

export interface AlignOptions {
  chat?: ChatFn
  cfg?: LLMConfig
  maxTokens?: number
  /** 旧清单超过这个条数就不对齐（模型会漏看，得不偿失） */
  maxExisting?: number
}

/** 单个旧标题最多被认领一次，避免两处新节点都改成同一个名字 */
export const ALIGN_MAX_EXISTING = 400

export const ALIGN_SYSTEM_PROMPT = `你在校对「同一份教材的新旧两版知识点标题」，任务是找出**同一知识点被换了说法**的对子。

判定标准（必须严格）：
- 指的是同一个知识对象，只是叫法不同：同义改写、增删英文括注、换个词序。
  例：「导向传输介质」与「导向介质」；「码元速率与信息速率（Symbol Rate and Bit Rate）」与「码元传输速率（Symbol Rate）」。
- 只是「相关」「上下位」「同一节里并列」的**不算**：
  「奈氏准则」与「香农定理」是两个定理；「双绞线」与「同轴电缆」是两种介质；「采样」与「量化」是两步。
- **同一组并列项之间一律不算**：无线电/微波/卫星/红外是四种不同的传输方式，
  归零/非归零/曼彻斯特是三种不同的编码，采样/量化是两步——哪怕名字里有两个字一样。
- 正文片段只用来**排除明显不是一回事**的（一段讲卫星、另一段讲红外）。
  正文是模型重写过的，措辞与新标题不同很正常，**不要因此放弃对齐**。
- 同一节里同一个知识点换措辞很常见，该对齐就对齐：漏了图谱里就存两份。
- **只对齐叶子**：带 [容器 N] 的编号一律不要输出。容器的改名由结构自己认（子节点集合没变就能认出来），
  再猜一遍只会把「一整类」对到它的某一个子题上。
- 库里标题必须**逐字照抄**，不要合并两个、不要自己改写。
- 一个库里标题最多用一次。
- **拿不准就不要输出**。漏对齐只是多一条记录；错对齐会让两个知识点互相覆盖。

输出 JSON（**以编号为键**，编号就是上面 # 后面的整数）：
{"renames":{"12":"库里那个标题的原样文字"}}
也可以输出数组：{"renames":[{"index":12,"title":"库里那个标题的原样文字"}]}
但**每一条都必须带编号**——没有编号的条目会被整条丢弃。`

/** 全树前序编号。模型只认编号，不认路径——路径里一个空格不同就指错人。 */
export function flattenForAlign(nodes: MergeInputNode[]): {
  text: string
  index: Map<number, MergeInputNode>
} {
  const index = new Map<number, MergeInputNode>()
  let seq = 0
  const lines: string[] = []
  const walk = (list: MergeInputNode[], depth: number): void => {
    for (const n of list) {
      seq++
      index.set(seq, n)
      const pad = '  '.repeat(depth)
      const badge = (n.children?.length ?? 0) > 0 ? ` [容器 ${n.children!.length}]` : ''
      lines.push(`${pad}#${seq} ${n.title}${badge}`)
      if (n.children?.length) walk(n.children, depth + 1)
    }
  }
  walk(nodes, 0)
  return { text: lines.join('\n'), index }
}

export function buildAlignUserPrompt(
  nodes: MergeInputNode[],
  existing: ExistingNode[],
): string {
  const old = existing
    .map((e) => {
      const tail = e.brief ? ` — ${e.brief}` : ''
      return `- ${e.path}${e.isContainer ? ' [容器]' : ''}${tail}`
    })
    .join('\n')
  const { text } = flattenForAlign(nodes)
  return [
    `【库里已有】共 ${existing.length} 个节点（完整路径；标题在最后一段）：`,
    old,
    '',
    '【这次新抽出的】按全树前序编号（缩进表示层级；标题后的方括号是我标注的子节点数）：',
    text,
    '',
    '请找出「同一个知识点换了说法」的对子，输出 JSON。没有就输出 {"renames":[]}。',
  ].join('\n')
}

/**
 * 让模型把新树里「换了说法」的标题对齐到库里的原标题。
 *
 * 只返回计划，不改入参——调用方拿 `applyAlign` 落。
 */
export async function alignTitles(
  nodes: MergeInputNode[],
  existing: ExistingNode[],
  opts: AlignOptions = {},
): Promise<AlignPlan> {
  const warnings: string[] = []
  const maxExisting = opts.maxExisting ?? ALIGN_MAX_EXISTING
  if (existing.length === 0) return { renames: [], warnings }
  if (existing.length > maxExisting) {
    warnings.push(`库里已有 ${existing.length} 个节点，超过对齐上限 ${maxExisting}，本次不做标题对齐`)
    return { renames: [], warnings }
  }
  const { text, index } = flattenForAlign(nodes)
  if (index.size === 0) return { renames: [], warnings }

  const conf = opts.cfg ?? loadConfig('CHAT')
  const msgs = [
    { role: 'system' as const, content: ALIGN_SYSTEM_PROMPT },
    { role: 'user' as const, content: buildAlignUserPrompt(nodes, existing) },
  ]
  const run = opts.chat ?? chatDetailed
  const r = await run(conf, msgs, { json: true, maxTokens: opts.maxTokens ?? 4096 })
  const raw = r.content ?? ''
  if (!raw.trim()) {
    throw new LLMError('LLM_EMPTY', '标题对齐返回空内容', {})
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(repairJsonText(raw))
  } catch {
    warnings.push(`标题对齐返回的不是合法 JSON（前 120 字：${raw.slice(0, 120)}），本次不对齐`)
    return { renames: [], warnings }
  }
  // `valueKey='title'`：模型常把 renames 写成「编号 → 库里原标题」的映射
  const items = indexedItems(parsed, ['renames', 'items', 'results', 'data'], 'title')
  if (items.length === 0) {
    warnings.push(
      `标题对齐结果里没有可解析的 renames（原始前 120 字：${JSON.stringify(parsed).slice(0, 120)}），本次不对齐`,
    )
    return { renames: [], warnings }
  }

  // 逐条校验：编号必须存在、标题必须来自旧清单、不能重复用同一个旧标题。
  //
  // 标题的比对放宽成 `mergeKey`（剥掉英文括注与标点）：模型经常把
  // `CSMA/CD 协议（CSMA/CD Protocol）` 抄成 `CSMA/CD协议`，逐字比对会判「模型自己造的名字」；
  // 但落库时**一律写回库里的原标题**（`target.title`），不会把模型的措辞带进库。
  const byTitle = new Map(existing.map((e) => [e.title, e]))
  const byKey = new Map<string, ExistingNode>()
  for (const e of existing) {
    const k = mergeKey(e.title)
    if (!byKey.has(k)) byKey.set(k, e)
  }
  const used = new Set<string>()
  const renames: AlignRename[] = []
  for (const it of items) {
    const idx = pickIndex(it)
    if (idx === undefined) continue
    const node = index.get(idx)
    if (!node) {
      warnings.push(`对齐结果里的编号 #${idx} 不存在，已忽略`)
      continue
    }
    const rawTitle = pickString(it, [
      'title',
      'new_title',
      'old_title',
      'library_title',
      'target_title',
      'rename_to',
      'to',
      'name',
      'value',
      '库里标题',
      '库标题',
      '标题',
    ])
    if (!rawTitle) {
      warnings.push(`对齐结果 #${idx} 没给标题，已忽略`)
      continue
    }
    const target = byTitle.get(rawTitle) ?? byKey.get(mergeKey(rawTitle))
    if (!target) {
      warnings.push(`对齐结果里的标题「${rawTitle}」不在库清单里（模型自己造的名字），已忽略`)
      continue
    }
    if (used.has(target.title)) {
      warnings.push(`标题「${target.title}」被指认了两次，只保留第一次`)
      continue
    }
    if (mergeKey(node.title) === mergeKey(target.title)) {
      // 标题本来就一样（只差括注），改不改都不影响匹配，白改还可能丢信息
      continue
    }
    const isContainer = (node.children?.length ?? 0) > 0
    if (isContainer) {
      // 容器改名交给合并器的「子节点重合」判据，比标题语义可靠
      continue
    }
    if (isContainer !== target.isContainer) {
      warnings.push(
        `「${node.title}」是${isContainer ? '容器' : '叶子'}、库里「${target.title}」是${target.isContainer ? '容器' : '叶子'}，不合并`,
      )
      continue
    }
    used.add(target.title)
    // 用**库里原标题**，不是模型抄回来的那个：模型可能漏了括注或改了空格
    renames.push({ index: idx, title: target.title })
  }

  // 真改了却一个都没匹配上的，说明对齐方向可能整体错了——报出来
  if (items.length > 0 && renames.length === 0) {
    warnings.push(`对齐结果 ${items.length} 条全部没通过校验（详见上面的逐条说明）`)
  }
  void text
  return { renames, warnings }
}

/** 落对齐计划：只改标题。返回新树（浅拷贝链，不改入参）。 */
export function applyAlign(
  nodes: MergeInputNode[],
  plan: AlignPlan,
): { nodes: MergeInputNode[]; applied: number; dropped: string[] } {
  const dropped: string[] = []
  if (plan.renames.length === 0) return { nodes, applied: 0, dropped }
  const { index } = flattenForAlign(nodes)
  const byIndex = new Map<number, string>()
  for (const r of plan.renames) {
    if (!index.has(r.index)) {
      dropped.push(`#${r.index}`)
      continue
    }
    byIndex.set(r.index, r.title)
  }
  // 重建一条浅拷贝链：命中编号的节点换标题，其余原样
  let seq = 0
  let applied = 0
  const walk = (list: MergeInputNode[]): MergeInputNode[] =>
    list.map((n) => {
      seq++
      const title = byIndex.get(seq)
      const children = n.children?.length ? walk(n.children) : n.children
      if (title === undefined) {
        return children === n.children ? n : { ...n, children }
      }
      applied++
      return { ...n, title, children }
    })
  const out = walk(nodes)
  return { nodes: out, applied, dropped }
}
