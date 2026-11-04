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

export interface MergeInputNode {
  title: string
  content: string
  knowledge_type?: string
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
   * 跨层认领（默认开）：同父下找不到同名节点时，在本节子树内按标题找**唯一**候选。
   * 关掉就回到「只按同父匹配」的保守行为（重跑必翻倍，只在排查时用）。
   */
  crossLevel?: boolean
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
}

const MAX_MISSING_ITEMS = 50
/** 容器签名阈值：子标题重合到这个比例就认作同一个容器（按较小一侧算） */
const CONTAINER_SIG_MIN = 0.6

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
  const small = a.size <= b.size ? a : b
  if (small.size === 0) return 0
  let inter = 0
  for (const k of small) if (b.has(k)) inter++
  return inter / small.size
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
        let hit: Knowledge | undefined = byKey.get(key)
        if (hit && claimed.has(hit.knowledge_id)) hit = undefined
        // 同父找不到时，先看「子节点集合」这个比标题稳得多的信号：
        // 整形每轮都会给分组换个说法（`导向传输介质`→`导向介质`、`信息、信号与码元`→
        // `信息表示与传输单位`），但**它的孩子们没变**。标题对不上就重建一套分组，
        // 结果是同一层意思在库里存两遍。
        let crossNote = ''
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
          // 再看「本节内同名唯一」（叶子改名/换层走这条）
          if (!hit) {
            const cands = (subtreeIndex(scopeId).get(key) ?? []).filter(
              (c) => !claimed.has(c.knowledge_id),
            )
            if (cands.length === 1) {
              hit = cands[0]
              crossMatched++
              crossNote = '；父节点换名/换层，按本节内同名节点认领并改挂'
            } else if (cands.length > 1) {
              crossNote = `；本节子树内有 ${cands.length} 个同名节点，无法判断挂哪个，按新建处理`
            }
          }
        }
        const item: MergeItem = {
          action: 'create',
          path: pathJoin(prefix, node.title),
          title: node.title,
          parent_id: curParentId,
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
          if (crossNote && hit.parent_id !== curParentId) {
            item.moved_from = hit.parent_id ?? ''
            item.reason = crossNote
          }
          const moved = item.moved_from !== undefined
          const rel = relateContent(hit.content, node.content)
          // 两边都是容器、且库里这份从没被人工编辑过 → 正文是导读，子节点变了就该跟着变
          const refreshable =
            refreshContainers &&
            (node.children?.length ?? 0) > 0 &&
            this.repo.findChildren(hit.knowledge_id).length > 0 &&
            (hit.edit_count ?? 0) === 0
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
          } else {
            // 跨层认领的冲突：内容一个字不动，只把节点挪到新父下（留着不挪等于丢掉这个知识点）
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

        counts[item.action]++
        items.push(item)
        if (item.action === 'create' || item.action === 'update') {
          ops.push({ action: item.action, item, node })
        }

        // 递归：新建节点用「路径」当占位键（标题会重复，路径不会），apply 时换成真实 id
        const isCreate = item.action === 'create'
        walk(
          isCreate ? newKey(item.path) : hit!.knowledge_id,
          node.children ?? [],
          item.path,
          // 新建分支的子树在库里不存在，跨层索引继续用上一层的真实祖先
          isCreate ? scopeId : hit!.knowledge_id,
        )
      }
    }

    walk(parentId, nodes, parent.title, parentId)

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
   */
  apply(plan: MergePlan, opts: { dryRun?: boolean } = {}): MergeApplyResult {
    const dryRun = opts.dryRun !== false
    if (dryRun) {
      return { created: 0, updated: 0, ids: [], by_path: new Map(), mismatch: [], md_errors: 0 }
    }

    const ids: string[] = []
    const byPath = new Map<string, string>()
    const mismatch: string[] = []
    let created = 0
    let updated = 0
    let mdErrors = 0
    /** 新建节点：`__new__标题` → 真实 id，供其子节点挂接 */
    const draftIds = new Map<string, string>()

    const run = (): void => {
      for (const op of plan.ops) {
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
          if (!op.item.keep_content) patch.content = op.node.content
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
      }
    }

    this.db.transaction(run)()

    // 预检说多少就该是多少
    if (created !== plan.counts.create) {
      mismatch.push(`create 预期 ${plan.counts.create}，实际 ${created}`)
    }
    if (updated !== plan.counts.update) {
      mismatch.push(`update 预期 ${plan.counts.update}，实际 ${updated}`)
    }

    return { created, updated, ids, by_path: byPath, mismatch, md_errors: mdErrors }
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
