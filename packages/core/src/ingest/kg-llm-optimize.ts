// LLM 驱动的存量优化判定层（标题级判重）。
//
// 为什么另起一层，而不是给 kg-optimizer 的阈值换个参数：
//   那一层是「先用归一键筛候选、再按字符相似度分档」，判的是**字符串**：
//     - 低相似但同义的两份（一份被改写过、一份是缩写版）会漏；
//     - 模板化的高相似（各章「小结」写法一个模子）会误合；
//     - mergeKey 把括号当英文注解删掉，`含 √(x²+a²) 的积分` 与 `含 √(x²−a²) 的积分`
//       三个不同公式族撞成一个键。
//   本层反过来：把**整棵树的标题清单**交给模型，让它先说「哪几处是同一个知识点」，
//   再逐组读正文决定留谁、怎么并。模型看到的是位置与命名，不是某个归一键。
//
// 职责边界：
//   - 只读、只产出提案。执行仍走 RepairService.run（apply_batch，可整批回滚）。
//   - LLM 不可用 / 调用失败 / 返回坏 JSON 时**不产出任何提案**，绝不回退到字面阈值
//     —— 那等于用被否掉的判据冒充结果，而且没人看得出它是猜的。
//   - 父子同名不在这里处理：那是结构冗余（collapse），混进来会让「重复节点」
//     变成「整层塌缩」，两条动作的回滚语义完全不同。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DB } from '../db/connection.js'
import type { ChatFn } from './extract.js'
import { chatDetailed, loadConfig, type LLMConfig } from '../llm/client.js'
import { createRotatingChat, resolveModelChain } from '../llm/rotate.js'
import { repairJsonText } from '../llm/json-repair.js'
import {
  minRewriteChars,
  REWRITE_MIN_CHARS,
  REWRITE_MIN_RATIO,
} from '../services/repair-service.js'
import {
  graphFingerprint,
  type OptimizePlan,
  type OptimizeProposal,
  type OptimizeTier,
  type ScopeResolution,
} from './kg-optimizer.js'

/** 改了判重 prompt / 清单格式就 +1（进入缓存 key，旧结果自动失效）。 */
export const LLM_OPTIMIZER_VERSION = 1
export const DEDUP_PROMPT_VERSION = 2
export const VERDICT_PROMPT_VERSION = 1

/** 单批标题清单的字符上限。全库 1139 节点约 3.4 万字符，默认一批装得下。 */
export const INVENTORY_MAX_CHARS = 45_000
/** 裁决时每个节点给多少字正文。太短看不出互补，太长挤掉同组其他节点。 */
const VERDICT_NODE_CHARS = 1200

export interface InventoryEntry {
  /** 清单里的序号，模型引用它；不暴露 knowledge_id，省 token 也少一个幻觉面 */
  no: number
  id: string
  title: string
  parentId: string | null
  parentNo: number | null
  depth: number
  /** 正文字符数（判「哪份更全」的直接依据） */
  chars: number
  childCount: number
  inScope: boolean
}

export interface TitleInventory {
  entries: InventoryEntry[]
  byNo: Map<number, InventoryEntry>
  byId: Map<string, InventoryEntry>
  /** 树形缩进文本，直接进 prompt */
  text: string
  chars: number
  /** 超过上限时按顶层根切批，跨批重复看不到（会有 warning） */
  batches: InventoryEntry[][]
  warnings: string[]
}

/** 一行清单：缩进 + 序号 + 标题 + 字数 + 子节点数。导出供测试核对格式。 */
export function renderLine(e: InventoryEntry): string {
  const pad = '  '.repeat(Math.max(0, e.depth - 1))
  const kids = e.childCount > 0 ? ` | 子${e.childCount}` : ''
  const out = e.inScope ? '' : '  [范围外]'
  return `${pad}[${e.no}] ${e.title}  ${e.chars}字${kids}${out}`
}

/**
 * 构造整树标题清单。
 *
 * `scope` **不缩小清单**，只决定哪些节点带 `[范围外]` 标记：
 * 判重必须看得见全库，否则「只在数据链路层里找重复」会漏掉跨树的双挂载。
 */
export function buildTitleInventory(
  db: DB,
  scope?: ScopeResolution,
  maxChars = INVENTORY_MAX_CHARS,
): TitleInventory {
  const rows = db
    .prepare(
      `SELECT knowledge_id, title, parent_id, length(content) AS chars
       FROM knowledge WHERE deleted_at IS NULL ORDER BY create_time, knowledge_id`,
    )
    .all() as Array<{
    knowledge_id: string
    title: string
    parent_id: string | null
    chars: number
  }>

  const byIdRaw = new Map(rows.map((r) => [r.knowledge_id, r]))
  const kids = new Map<string, string[]>()
  for (const r of rows) {
    if (!r.parent_id || !byIdRaw.has(r.parent_id)) continue
    const list = kids.get(r.parent_id)
    if (list) list.push(r.knowledge_id)
    else kids.set(r.parent_id, [r.knowledge_id])
  }
  const roots = rows.filter((r) => !r.parent_id || !byIdRaw.has(r.parent_id)).map((r) => r.knowledge_id)

  const entries: InventoryEntry[] = []
  const byNo = new Map<number, InventoryEntry>()
  const byId = new Map<string, InventoryEntry>()
  const stack: Array<{ id: string; depth: number; parentNo: number | null }> = []
  for (let i = roots.length - 1; i >= 0; i--) stack.push({ id: roots[i]!, depth: 1, parentNo: null })

  while (stack.length > 0) {
    const cur = stack.pop()!
    if (byId.has(cur.id)) continue // 脏数据成环时保命
    const r = byIdRaw.get(cur.id)
    if (!r) continue
    const childIds = kids.get(cur.id) ?? []
    const e: InventoryEntry = {
      no: entries.length + 1,
      id: r.knowledge_id,
      title: r.title,
      parentId: r.parent_id,
      parentNo: cur.parentNo,
      depth: cur.depth,
      chars: Number(r.chars ?? 0),
      childCount: childIds.length,
      inScope: scope ? scope.ids.has(r.knowledge_id) : true,
    }
    entries.push(e)
    byNo.set(e.no, e)
    byId.set(e.id, e)
    for (let i = childIds.length - 1; i >= 0; i--) {
      stack.push({ id: childIds[i]!, depth: cur.depth + 1, parentNo: e.no })
    }
  }

  const lines = entries.map(renderLine)
  const text = lines.join('\n')

  // 按顶层根切批：同一条根的全后代必须留在同一批，否则「这一章内部两处重复」会看不到。
  const batches: InventoryEntry[][] = []
  const warnings: string[] = []
  let cur: InventoryEntry[] = []
  let size = 0
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    const len = lines[i]!.length + 1
    if (e.depth === 1 && cur.length > 0 && size + len > maxChars) {
      batches.push(cur)
      cur = []
      size = 0
    }
    cur.push(e)
    size += len
  }
  if (cur.length > 0) batches.push(cur)
  if (batches.length > 1) {
    warnings.push(
      `标题清单 ${text.length} 字符超过单批上限 ${maxChars}，已按顶层根切成 ${batches.length} 批；` +
        `跨批的重复（不同根之间的双挂载）本轮看不到`,
    )
  }

  return { entries, byNo, byId, text, chars: text.length, batches, warnings }
}

// ─────────────────────────── 缓存 ───────────────────────────

export interface LlmOptimizeOptions {
  scope?: ScopeResolution
  chat?: ChatFn
  cfg?: LLMConfig
  /** 关缓存（调试 prompt 时用） */
  cache?: boolean
  cacheDir?: string
  maxChars?: number
  /** 组数上限：先花小钱看模型判断得对不对 */
  maxGroups?: number
  /** 只做标题判重，不做正文裁决（提案一律 observe） */
  onlyTitle?: boolean
  /** 模型链，默认 resolveModelChain()（现役 + 备胎）；批量任务不能让一个挂掉的模型拖死 */
  models?: string[]
  onProgress?: (msg: string) => void
}

function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex')
}

function readCache<T>(dir: string, key: string): T | null {
  const p = join(dir, `${key}.json`)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T
  } catch {
    return null
  }
}

function writeCache(dir: string, key: string, value: unknown): void {
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${key}.json`), JSON.stringify(value, null, 2), 'utf8')
  } catch {
    // 缓存写不进去不影响主流程
  }
}

// ─────────────────────────── 第 1 步：标题判重 ───────────────────────────

export const DEDUP_SYSTEM_PROMPT = `你在给一棵知识图谱做去重体检。给你**整棵树**的节点清单：序号、标题、正文字数、子节点数，缩进表示层级。

只靠标题与位置，找出**可能重复**的节点组。

算重复：
- 同一父下的两个节点其实是一个知识点（标题相同，或只是中英对照、简称全称、带不带括注的差别）
- 同一个知识点挂在两个不同父节点下（双挂载）
- 标题是近义改写，指的仍是同一个知识点

不算重复，不要报：
- **父子同名**：那是结构冗余（该塌缩容器），不属于重复节点，报了会被整组丢弃
- 「本章小结」「习题」「总结」这类章级通用标题：不同章各有一份是正常的
- 上位主题与它下面的分支（「中值定理」/「多中值点问题」、「泰勒公式」/「泰勒公式的一般形式」）
- 只是共享一个词但指不同东西（「流量控制」/「拥塞控制」）
- 同一主题的不同层次（「差错控制」/「检错编码」/「CRC」）

判据是**这个节点代表的知识点是否同一个**，不是字符串像不像。
拿不准就不要报——错合并会让两个知识点互相覆盖，比留一份重复严重得多。

输出里**只能有确信重复的组**：
- 拿不准、觉得「层级不同」「属上位主题与分支」「不确定」的，**不要出现在数组里**，一句解释也不用给。
- reason 只写「为什么是同一个知识点」，不要写分析过程，不要写「不报告 / 不确定 / 二者不同」这类结论——
  代码会把这类自述视为「模型自己承认不构成重复」，整组丢弃。

输出 JSON（不要解释，不要 markdown 代码块）：
{"duplicates":[{"no":[12,45],"relation":"same|variant|cross_parent","reason":"一句话说清为什么是同一个知识点"}]}

- no 必须是清单里出现过的序号，一组至少 2 个，最多 5 个
- relation：same=标题相同或几乎相同；variant=同一概念的两种写法；cross_parent=同一内容挂在两处
- 没有重复就输出 {"duplicates":[]}`

export type DupRelation = 'same' | 'variant' | 'cross_parent'

export interface DuplicateGroup {
  nos: number[]
  ids: string[]
  relation: DupRelation
  reason: string
}

function pickArray(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === 'object') {
    // verdicts 是第 2 步的输出键；漏了它，模型答对的裁决会被静默丢光
    for (const k of ['duplicates', 'verdicts', 'groups', 'items', 'results', 'data']) {
      const v = (parsed as Record<string, unknown>)[k]
      if (Array.isArray(v)) return v
    }
  }
  return []
}

function toNum(x: unknown): number | null {
  if (typeof x === 'number' && Number.isFinite(x)) return Math.trunc(x)
  if (typeof x === 'string') {
    const m = x.match(/\d+/)
    if (m) return Number(m[0])
  }
  return null
}

/**
 * 模型可能给序号数组、单个序号、或直接给知识 id —— 三种都收。
 *
 * 字符串必须先按 id 精确查、再按**纯数字**转序号：`kn_12ab` 里也能抠出 12，
 * 先转数字会让一个幻觉 id 静默命中第 12 号节点。
 */
function resolveRefs(raw: unknown, inv: TitleInventory): InventoryEntry[] {
  const vals: unknown[] = Array.isArray(raw) ? raw : [raw]
  const out: InventoryEntry[] = []
  for (const v of vals) {
    if (typeof v === 'string') {
      const byId = inv.byId.get(v.trim())
      if (byId) {
        out.push(byId)
        continue
      }
      if (!/^\s*\d+\s*$/.test(v)) continue
    }
    const n = toNum(v)
    const hit = n !== null ? inv.byNo.get(n) : undefined
    if (hit) out.push(hit)
  }
  return out
}

function isAncestorOf(aId: string, bId: string, parentOf: Map<string, string | null>): boolean {
  let cur = parentOf.get(bId) ?? null
  const guard = new Set<string>()
  while (cur) {
    if (cur === aId) return true
    if (guard.has(cur)) return false
    guard.add(cur)
    cur = parentOf.get(cur) ?? null
  }
  return false
}

export interface SanitizeResult {
  groups: DuplicateGroup[]
  /** 被丢掉的原因，逐条留痕（模型报了但不合规，不能静默吞掉） */
  dropped: string[]
}

/**
 * 模型把「判断过程」写进 reason 的痕迹。实测 minimax 会输出
 * 「Stop-and-Wait 与 Sliding Window 不同，不报告」却仍然把这一组放进数组。
 *
 * 这不是措辞问题：它说明模型自己认为**不构成重复**。放进来会让人在审阅稿里
 * 逐条重判一遍，等于把过滤成本转给人；再调一次模型去判它也没意义（它已经说过不报）。
 */
const SELF_DENIED = /不报告|不再报告|不确定|无法确定|不是同一|不属于同一|不算重复|不是重复|二者不同|两者不同|不同知识点|不应合并|无需处理|不需处理/

/**
 * 校验模型报的重复组。
 *
 * 四类必须丢：
 *   ① 序号不存在（幻觉）
 *   ② 组内不足 2 个 / 有重复
 *   ③ 组内存在祖先关系 —— 那是结构冗余，不是重复节点
 *   ④ 整组都在范围外（本轮不允许改动）
 * 另外同一节点被多组认领时，只保留第一组：否则两个 merge 会抢同一个吸收方。
 */
export function sanitizeGroups(raw: unknown[], inv: TitleInventory): SanitizeResult {
  const dropped: string[] = []
  const parentOf = new Map(inv.entries.map((e) => [e.id, e.parentId]))
  const seenGroup = new Set<string>()
  const claimed = new Set<string>()
  const out: DuplicateGroup[] = []

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const it = item as Record<string, unknown>
    const refs = resolveRefs(it.no ?? it.nos ?? it.ids ?? it.index ?? it.indices, inv)
    const uniq = [...new Map(refs.map((r) => [r.id, r])).values()]
    const titleOf = uniq.map((u) => u.title).join(' / ')

    if (uniq.length < 2) {
      dropped.push(`「${titleOf || JSON.stringify(it.no ?? '')}」不足 2 个有效节点，丢弃`)
      continue
    }
    // 模型自述「不报告 / 不确定 / 二者不同」却仍放进数组 —— 视为撤回，整组丢弃
    const reasonText = String(it.reason ?? '')
    if (SELF_DENIED.test(reasonText)) {
      dropped.push(`「${titleOf}」模型自述不构成重复（${reasonText.slice(0, 60)}），按撤回处理`)
      continue
    }
    let ancestorHit = false
    for (let i = 0; i < uniq.length && !ancestorHit; i++) {
      for (let j = i + 1; j < uniq.length; j++) {
        if (isAncestorOf(uniq[i]!.id, uniq[j]!.id, parentOf) || isAncestorOf(uniq[j]!.id, uniq[i]!.id, parentOf)) {
          ancestorHit = true
          break
        }
      }
    }
    if (ancestorHit) {
      dropped.push(`「${titleOf}」含父子关系，属结构冗余（collapse 管辖），不是重复节点，丢弃`)
      continue
    }
    if (!uniq.some((u) => u.inScope)) {
      dropped.push(`「${titleOf}」全在范围外，本轮不允许改动，丢弃`)
      continue
    }

    const ids = uniq.map((u) => u.id)
    const key = [...ids].sort().join(',')
    if (seenGroup.has(key)) continue
    seenGroup.add(key)

    const kept = uniq.filter((u) => !claimed.has(u.id))
    if (kept.length < 2) {
      const why = uniq.filter((u) => claimed.has(u.id)).map((u) => u.title)
      dropped.push(`「${titleOf}」的节点已被前面的组认领（${why.join('、')}），避免两个合并抢同一吸收方，丢弃`)
      continue
    }
    for (const k of kept) claimed.add(k.id)

    const rel = String(it.relation ?? 'same')
    const relation: DupRelation =
      rel === 'variant' || rel === 'cross_parent' ? rel : 'same'
    out.push({
      nos: kept.map((k) => k.no),
      ids: kept.map((k) => k.id),
      relation,
      reason: String(it.reason ?? '').trim() || '（模型未给理由）',
    })
  }
  return { groups: out, dropped }
}

// ─────────────────────────── 第 2 步：读正文裁决 ───────────────────────────

export type VerdictRelation = 'same' | 'variant' | 'distinct'
export type MergePolicy = 'longest' | 'union' | 'rewrite'

export interface Verdict {
  ids: string[]
  relation: VerdictRelation
  keepId: string | null
  policy: MergePolicy
  /** policy=rewrite 时模型给的合并稿 */
  mergedContent: string
  renames: Array<{ id: string; title: string }>
  confidence: 'high' | 'medium' | 'low'
  reason: string
}

interface NodeDetail {
  id: string
  title: string
  parentTitle: string | null
  chars: number
  content: string
  contentHash: string
  questionCount: number
  inScope: boolean
}

function loadDetails(db: DB, ids: string[], inScope: Set<string> | null): NodeDetail[] {
  const out: NodeDetail[] = []
  for (const id of ids) {
    const r = db
      .prepare(
        `SELECT knowledge_id, title, content, content_hash, edit_count
         FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL`,
      )
      .get(id) as
      | { knowledge_id: string; title: string; content: string; content_hash: string; edit_count: number }
      | undefined
    if (!r) continue
    let questionCount = 0
    try {
      const q = db
        .prepare(`SELECT COUNT(*) AS n FROM question_knowledge WHERE knowledge_id = ?`)
        .get(id) as { n: number } | undefined
      questionCount = Number(q?.n ?? 0)
    } catch {
      // 没装题库的库没有这张表
    }
    const parent = db
      .prepare(`SELECT title FROM knowledge WHERE knowledge_id = (SELECT parent_id FROM knowledge WHERE knowledge_id = ?)`)
      .get(id) as { title: string } | undefined
    out.push({
      id,
      title: r.title,
      parentTitle: parent?.title ?? null,
      chars: r.content.trim().length,
      content: r.content,
      contentHash: r.content_hash,
      questionCount,
      inScope: inScope ? inScope.has(id) : true,
    })
  }
  return out
}

export const VERDICT_SYSTEM_PROMPT = `你在裁决一组疑似重复的知识节点。给你这一组每个节点的标题、位置、正文字数、正文（可能被截断）。

只回答三件事：是不是同一个知识点、留哪个、正文怎么处置。

1) relation
   - same     讲的是同一件事，合并后不会丢知识点
   - variant  同一概念的两种写法，各自有独立信息，可合并成一个更全的节点
   - distinct 不是一回事（只是标题撞了），**绝不能合并**

2) keep：relation 不是 distinct 时，选一个保留的节点 id。判据依次是：
   - 正文更完整（覆盖的知识点更多）
   - 位置更合适（挂在更上位、读者更可能找到的那个主题下）
   - 挂载的题目更多（合并会把题目一起迁走，选题目多的少一次搬家）
   **不能选另一个节点的后代**（会让树成环）。

3) policy：合并后 keeper 的正文怎么来
   - longest 直接留最长的那份，其余没有独有信息
   - union   两份各有独有段落，需要都保留（拼接）
   - rewrite 两份是同一主题的两版叙述，需要改写成通顺的一版 → 在 merged_content 给出完整正文
   rewrite 时：保留双方的**全部事实**，不新增原文没有的内容；
   正文里的 Markdown 图片（![...](...)）原样保留，不许删。

4) 如果 relation=distinct：给出改名建议（rename），让两个标题不再撞。
   新标题必须有区分度（点出各自的范围/对象），说不出来就留空。
   章级通用标题（本章小结/习题）不要改名建议。

判据是正文讲的内容，不是标题像不像：
- 一份被另一份完全涵盖 → same + longest
- 各讲一部分、互补 → variant + union（或 rewrite）
- 同一流程的相邻两步、并列的两种协议、上下位关系 → distinct
- 拿不准 → distinct 或 confidence=low。错合并比留一份重复严重得多。

输出 JSON（不要解释，不要 markdown 代码块）：
{"verdicts":[{"ids":["kn_a","kn_b"],"relation":"same|variant|distinct","keep":"kn_a","policy":"longest|union|rewrite","merged_content":"","rename":{"kn_b":"新标题"},"confidence":"high|medium|low","reason":"一句话"}]}

ids 必须逐字照抄给你的 id；keep 必须是 ids 里的一个。`

function buildVerdictPrompt(group: DuplicateGroup, details: NodeDetail[], inv: TitleInventory): string {
  const nodes = details.filter((d) => group.ids.includes(d.id))
  const lines: string[] = [
    `【第 1 步（只看标题）判定：${group.relation}】`,
    group.reason,
    '',
    `【本组节点】（共 ${nodes.length} 个）`,
  ]
  for (const n of nodes) {
    lines.push('')
    lines.push(`id：${n.id}`)
    lines.push(`标题：${n.title}`)
    lines.push(`位置：${pathOfTitlePlaceholder(n)}`)
    lines.push(`本文 ${n.chars} 字；挂载题目 ${n.questionCount} 道${n.inScope ? '' : '（范围外，不允许改动）'}`)
    lines.push('正文：')
    const body = n.content.replace(/\s+/g, ' ').trim()
    lines.push(body.slice(0, VERDICT_NODE_CHARS) + (body.length > VERDICT_NODE_CHARS ? '…（截断）' : ''))
  }

  // 同名节点还出现在别处：合并前必须知道，否则合成一份后库里仍留着第三份。
  const titles = new Set(nodes.map((n) => n.title))
  const elsewhere = inv.entries.filter(
    (e) => !group.ids.includes(e.id) && [...titles].some((t) => e.title === t || e.title.includes(t)),
  )
  if (elsewhere.length > 0) {
    lines.push('')
    lines.push('【库里还有这些标题相近的节点（不在本组）】')
    for (const e of elsewhere.slice(0, 10)) {
      lines.push(`  ${e.title}（${e.chars}字，${e.inScope ? '范围内' : '范围外'}）`)
    }
    lines.push('如果它们也是同一个知识点，请在 reason 里点出来（本轮不会动它们）。')
  }

  lines.push('')
  lines.push('按系统提示输出 JSON。')
  return lines.join('\n')
}

function pathOfTitlePlaceholder(n: NodeDetail): string {
  return n.parentTitle ? `${n.parentTitle} / ${n.title}` : n.title
}

function pickVerdict(parsed: unknown, group: DuplicateGroup): Verdict | null {
  const arr = pickArray(parsed)
  const raw =
    arr.find((x) => {
      if (!x || typeof x !== 'object') return false
      const it = x as Record<string, unknown>
      const ids = Array.isArray(it.ids) ? it.ids.map(String) : []
      return group.ids.every((id) => ids.includes(id))
    }) ?? arr[0]
  if (!raw || typeof raw !== 'object') return null
  const it = raw as Record<string, unknown>

  const rel = String(it.relation ?? '')
  const relation: VerdictRelation =
    rel === 'same' || rel === 'variant' || rel === 'distinct' ? rel : 'distinct'
  const policyRaw = String(it.policy ?? '')
  const policy: MergePolicy =
    policyRaw === 'union' || policyRaw === 'rewrite' ? policyRaw : 'longest'
  const keep = String(it.keep ?? it.keepId ?? it.keep_id ?? '').trim()
  const conf = String(it.confidence ?? 'medium')
  const confidence = conf === 'high' || conf === 'low' ? conf : 'medium'

  const renames: Array<{ id: string; title: string }> = []
  const rn = it.rename ?? it.renames
  if (rn && typeof rn === 'object' && !Array.isArray(rn)) {
    for (const [k, v] of Object.entries(rn as Record<string, unknown>)) {
      const t = String(v ?? '').trim()
      if (t && group.ids.includes(k)) renames.push({ id: k, title: t })
    }
  } else if (Array.isArray(rn)) {
    for (const x of rn) {
      if (!x || typeof x !== 'object') continue
      const o = x as Record<string, unknown>
      const id = String(o.id ?? o.knowledge_id ?? '')
      const t = String(o.title ?? o.to ?? '').trim()
      if (t && group.ids.includes(id)) renames.push({ id, title: t })
    }
  }

  return {
    ids: group.ids,
    relation,
    keepId: group.ids.includes(keep) ? keep : null,
    policy,
    mergedContent: String(it.merged_content ?? it.mergedContent ?? '').trim(),
    renames,
    confidence,
    reason: String(it.reason ?? '').trim() || '（模型未给理由）',
  }
}

// ─────────────────────────── 提案构造 ───────────────────────────

function proposalId(kind: string, ids: string[]): string {
  return `op_${sha1(`${kind}|${[...ids].sort().join(',')}`).slice(0, 10)}`
}

function tierOf(p: { identical: boolean; policy: MergePolicy; confidence: Verdict['confidence'] }): OptimizeTier {
  // auto 的判据不是「像不像」，而是**合并后一个字节都不会丢**：
  // 所有副本 content_hash 完全相同、且策略是 longest（留哪份都一样）。
  if (p.identical && p.policy === 'longest' && p.confidence !== 'low') return 'auto'
  return 'review'
}

interface BuildCtx {
  details: Map<string, NodeDetail>
  inv: TitleInventory
}

/** 去掉括注与空白后的标题核心，只用于「父容器是不是 keeper 的同名副本」这一道顺序护栏。 */
function coreTitleLite(s: string): string {
  return String(s ?? '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s\u3000]+/g, '')
    .toLowerCase()
}

function verdictProposal(group: DuplicateGroup, v: Verdict, ctx: BuildCtx): OptimizeProposal {
  const nodes = group.ids.map((id) => ctx.details.get(id)).filter((x): x is NodeDetail => Boolean(x))
  const ids = nodes.map((n) => n.id)
  const outside = nodes.filter((n) => !n.inScope)
  const chars = nodes.map((n) => n.chars)
  const parents = nodes.map((n) => n.parentTitle ?? '<根>')
  const identical = new Set(nodes.map((n) => n.contentHash)).size === 1
  const baseEvidence = {
    relation: v.relation,
    confidence: v.confidence,
    keepId: v.keepId,
    policy: v.policy,
    identicalHash: identical,
    chars,
    parents,
    titles: nodes.map((n) => n.title),
    /** 模型的原话，审阅时第一眼看的就是它 */
    llmReason: v.reason,
    llmVersion: LLM_OPTIMIZER_VERSION,
  }
  const warnings: string[] = []
  const mounted = nodes.reduce((s, n) => s + n.questionCount, 0)
  if (mounted > 0) warnings.push(`组内共挂载 ${mounted} 道题，合并会全部迁到 keeper`)

  // ① 范围外：不许动，只报告
  if (outside.length > 0) {
    return {
      id: proposalId('observe', ids),
      kind: 'observe',
      tier: 'observe',
      reason: `模型判为同一知识点（${v.relation}），但 ${outside.length} 个节点在范围外：「${outside
        .map((n) => n.title)
        .join('、')}」，不能改动`,
      evidence: baseEvidence,
      warnings: [...warnings, ...outside.map((n) => `范围外：${n.title}`)],
      targetIds: ids,
    }
  }

  // ② 不是同一个：只给改名建议，且必须人工确认
  if (v.relation === 'distinct') {
    const usable = v.renames.filter((r) => r.title.length > 0)
    if (usable.length === 0 || v.confidence === 'low') {
      return {
        id: proposalId('observe', ids),
        kind: 'observe',
        tier: 'observe',
        reason:
          `模型判为**不同知识点**（标题相撞）：${v.reason}` +
          (usable.length === 0 ? '；未给出可用的改名建议' : '；改名建议置信不足，仅报告'),
        evidence: baseEvidence,
        warnings: [...warnings, '同父同名是录入事故，建议人工核对后改名或调整父节点'],
        targetIds: ids,
      }
    }
    const first = usable[0]!
    return {
      id: proposalId('rename', ids),
      kind: 'rename',
      tier: 'manual',
      reason: `模型判为不同知识点，建议把「${nodes.find((n) => n.id === first.id)?.title ?? first.id}」改为「${first.title}」`,
      evidence: { ...baseEvidence, renames: usable },
      warnings: [
        ...warnings,
        '改名会切断增量流水线的按标题匹配，执行前确认该节点近期不会被重新录入',
        '本版只执行第一条改名建议，其余人工处理',
      ],
      targetIds: ids,
      repair: { kind: 'rename', id: first.id, title: first.title },
      blocked: usable.length > 1 ? 'multiple-renames' : undefined,
    }
  }

  // ③ 同一知识点，但模型没选主 → 人工
  if (!v.keepId) {
    return {
      id: proposalId('merge', ids),
      kind: 'merge',
      tier: 'manual',
      reason: `模型判为同一知识点（${v.relation}），但没有指定保留哪个节点：${v.reason}`,
      evidence: baseEvidence,
      warnings,
      targetIds: ids,
      blocked: 'needs-keeper',
    }
  }

  const absorbIds = ids.filter((id) => id !== v.keepId)
  const keeper = nodes.find((n) => n.id === v.keepId)!

  /**
   * 顺序护栏：被吸收节点的**父容器**是 keeper 的同名副本 → 先做结构，别合并。
   *
   * 实测（随机访问介质访问控制）：容器 `X` 下面挂着 `X（Random Access MAC）`，
   * 另一分支下挂着 `X（Random Access Medium Access Control）` 且已有 918 字正文。
   * 直接把 229 字那份并进 918 字那份，会留下两个并列的 `X` 容器，
   * 原来挂在容器下的 `CSMA/CD协议` 变成一个「同名但没人认领」的分支。
   * 正解是先塌缩容器（第 4 步），让两条分支合成一条，再判内容重复。
   *
   * 放在 rewrite 之前：改写合并同样会留下两个同名容器，不能因为「正文由模型重写」
   * 就绕过结构顺序。
   */
  const blockedByContainer = absorbIds
    .map((id) => nodes.find((n) => n.id === id)!)
    .filter((n) => n.parentTitle && coreTitleLite(n.parentTitle) === coreTitleLite(keeper.title))
  if (blockedByContainer.length > 0) {
    return {
      id: proposalId('merge', ids),
      kind: 'merge',
      tier: 'manual',
      reason:
        `模型判为同一知识点，但被并入方的父容器「${blockedByContainer[0]!.parentTitle}」` +
        `正是 keeper「${keeper.title}」的同名副本，两条分支还没合并——先塌缩容器再合并正文`,
      evidence: { ...baseEvidence, absorbIds, blockedByContainer: blockedByContainer.map((n) => n.id) },
      warnings: [
        ...warnings,
        '直接合并会留下两个并列的同名容器，原容器下的其他子节点会被孤立',
        '顺序：先 kg-optimize refine 做结构塌缩，再对本组重跑 dedup',
      ],
      targetIds: ids,
      blocked: 'needs-container-collapse',
    }
  }

  // ④ 需要改写才能合并：模型给了合并稿 → 生成可执行的 rewrite 合并
  //
  // 两道字数闸门都是**防截断**，不是评价文笔：模型把预算烧在推理上时正文可能只剩半句，
  // 那种稿子一旦落库，被吸收方的独有内容就真的没了（rewrite 不像 union 可逐字追溯）。
  if (v.policy === 'rewrite') {
    const replacement = v.mergedContent.trim()
    const basis = Math.max(...nodes.map((n) => n.chars), 0)
    const hardFloor = minRewriteChars(basis)
    const advisoryFloor = Math.max(80, Math.ceil(basis * 0.6))

    if (!replacement || replacement.length < hardFloor) {
      return {
        id: proposalId('merge', ids),
        kind: 'merge',
        tier: 'manual',
        reason:
          `模型判为同一知识点，提议改写成一版，但合并稿${replacement ? `只有 ${replacement.length} 字` : '是空的'}` +
          `（原文最长 ${basis} 字，下限 ${hardFloor}）——疑似输出被截断，不能落库`,
        evidence: { ...baseEvidence, keepId: v.keepId, absorbIds, mergedContent: replacement },
        warnings: [
          ...warnings,
          `改写稿短于原文的 ${Math.round(REWRITE_MIN_RATIO * 100)}%，更像截断：可重跑该组，或改用 longest/union`,
        ],
        targetIds: ids,
        blocked: 'needs-content-rewrite',
      }
    }

    // 过了硬闸但没到 60%：可能只是写得更紧凑，也可能漏了事实 → 交人看，不自动执行
    const tight = replacement.length < advisoryFloor
    const tier: OptimizeTier = tight || v.confidence === 'low' ? 'manual' : 'review'
    return {
      id: proposalId('merge', ids),
      kind: 'merge',
      tier,
      reason:
        `模型判为同一知识点，并把 ${nodes.length} 版正文改写成一版（${replacement.length} 字，原文最长 ${basis} 字）：` +
        `${v.reason}`,
      evidence: { ...baseEvidence, keepId: v.keepId, absorbIds, mergedContent: replacement },
      warnings: [
        ...warnings,
        '正文将被改写稿**整体替换**：执行前请逐条核对原文的事实是否都保留了（rewrite 不像 union 可逐字追溯）',
        ...(tight ? [`改写稿只有原文最长的 ${Math.round((replacement.length / Math.max(basis, 1)) * 100)}%，确认没漏内容再执行`] : []),
      ],
      targetIds: ids,
      repair: {
        kind: 'merge',
        keepId: v.keepId,
        absorbIds,
        contentPolicy: 'rewrite',
        replacementContent: replacement,
      },
      blocked: tight ? 'needs-content-rewrite' : undefined,
    }
  }

  // ⑤ 机械合并：两者都是原文的子串/拼接，逐字可追溯
  const policy: 'longest' | 'union' = v.policy === 'union' ? 'union' : 'longest'

  return {
    id: proposalId('merge', ids),
    kind: 'merge',
    tier: tierOf({ identical, policy, confidence: v.confidence }),
    reason:
      `模型判为同一知识点（${v.relation}，置信 ${v.confidence}）：保留「${keeper.title}」，` +
      `并入其余 ${absorbIds.length} 份；正文策略 ${policy}`,
    evidence: { ...baseEvidence, absorbIds },
    warnings,
    targetIds: ids,
    repair: { kind: 'merge', keepId: v.keepId, absorbIds, contentPolicy: policy },
  }
}

// ─────────────────────────── 主流程 ───────────────────────────

export interface LlmOptimizePlan extends OptimizePlan {
  engine: 'llm'
  llmVersion: number
  model: string
  inventory: { nodes: number; chars: number; batches: number; scoped: number; text: string }
  /** 模型报了但被判为不合规/重复的组，逐条留痕 */
  dropped: string[]
}

export interface LlmOptimizeResult {
  plan: LlmOptimizePlan
  warnings: string[]
  stats: {
    batches: number
    titleGroups: number
    verified: number
    cached: number
    nodes: number
    scopedNodes: number
  }
}

async function callJson(
  chat: ChatFn,
  cfg: LLMConfig,
  system: string,
  user: string,
  onProgress: ((msg: string) => void) | undefined,
  label: string,
): Promise<unknown> {
  onProgress?.(`  ↳ ${label}：请求中`)
  const r = await chat(cfg, [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ], { json: true })
  const raw = (r.content ?? '').trim()
  if (!raw) throw new Error(`${label}：模型返回空正文`)
  let text = raw
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) text = fence[1]!.trim()
  try {
    return JSON.parse(repairJsonText(text))
  } catch {
    throw new Error(`${label}：返回的不是合法 JSON（前 120 字：${raw.slice(0, 120)}）`)
  }
}

/**
 * 用 LLM 做存量重复检测，产出与其他提案同构的 OptimizePlan。
 *
 * 两个阶段：
 *   ① 整树标题清单 → 模型报「哪几处是同一个知识点」（不看正文，成本低）
 *   ② 逐组读正文 → 判 same/variant/distinct、选 keeper、定合并策略
 *
 * 任何一步失败都不产出该部分提案，并在 warnings 里说明 —— 不做静默降级。
 */
export async function proposeByLlm(
  db: DB,
  opts: LlmOptimizeOptions = {},
): Promise<LlmOptimizeResult> {
  const warnings: string[] = []
  const cfg = opts.cfg ?? loadConfig('CHAT')
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    throw new Error(
      'LLM 判重需要可用的对话模型：当前 LLM_CHAT_PROVIDER/LLM_CHAT_MODEL 未配置或为 mock。' +
        '本流水线不会回退到字面相似度——那是被否掉的判据。',
    )
  }
  // 默认走轮换：`minimax-m3.1-flash` 是配在 .env 里的现役模型，历史上连续两天
  // 「收下请求不回包」，单发会把整批判重拖死。测试注入 chat 时不建轮换。
  let chat: ChatFn
  if (opts.chat) {
    chat = opts.chat
  } else {
    const rot = createRotatingChat({
      models: opts.models ?? resolveModelChain(),
      base: cfg,
      // 判重要读整棵树，输入比单节点抽取大一个数量级，120s 太紧
      timeoutMs: 180_000,
      onEvent: (e) =>
        opts.onProgress?.(
          e.kind === 'switch'
            ? `  ↳ 换模型：${e.from} → ${e.to}（${e.reason}）`
            : `  ↳ 本轮模型全部失败（${e.from}）：${e.reason}`,
        ),
    })
    chat = rot.chat as ChatFn
  }
  const cacheDir = opts.cacheDir ?? join(process.cwd(), '.cache', 'optimize-llm')
  const useCache = opts.cache !== false
  const model = cfg.model

  const inv = buildTitleInventory(db, opts.scope, opts.maxChars)
  warnings.push(...inv.warnings)
  opts.onProgress?.(`标题清单：${inv.entries.length} 个节点 / ${inv.chars} 字符，${inv.batches.length} 批`)

  const groups: DuplicateGroup[] = []
  const dropped: string[] = []
  let cached = 0

  // ---- 第 1 步：标题判重 ----
  for (let bi = 0; bi < inv.batches.length; bi++) {
    const batch = inv.batches[bi]!
    const text = batch.map(renderLine).join('\n')
    const key = `dedup-v${DEDUP_PROMPT_VERSION}-${sha1(model).slice(0, 6)}-${sha1(text).slice(0, 16)}`
    let parsed: unknown = null
    if (useCache) {
      const hit = readCache<unknown>(cacheDir, key)
      if (hit) {
        parsed = hit
        cached++
      }
    }
    if (!parsed) {
      try {
        parsed = await callJson(
          chat,
          cfg,
          DEDUP_SYSTEM_PROMPT,
          `【知识树标题清单】共 ${batch.length} 个节点\n\n${text}\n\n找出可能重复的组，输出 JSON。`,
          opts.onProgress,
          `标题判重 ${bi + 1}/${inv.batches.length}`,
        )
        if (useCache) writeCache(cacheDir, key, parsed)
      } catch (err) {
        warnings.push(`第 ${bi + 1} 批标题判重失败（${(err as Error).message.slice(0, 160)}），该批不产出提案`)
        continue
      }
    }
    const clean = sanitizeGroups(pickArray(parsed), inv)
    groups.push(...clean.groups)
    dropped.push(...clean.dropped)
  }

  const titleGroups = groups.length
  opts.onProgress?.(`标题判重：${titleGroups} 组可能重复${dropped.length > 0 ? `，${dropped.length} 组被丢弃` : ''}`)

  // ---- 只做标题层时，全部转 observe 报告 ----
  if (opts.onlyTitle) {
    const details = loadDetails(db, groups.flatMap((g) => g.ids), opts.scope?.ids ?? null)
    const ctx: BuildCtx = { details: new Map(details.map((d) => [d.id, d])), inv }
    const props = groups.map((g) => {
      const nodes = g.ids.map((id) => ctx.details.get(id)).filter((n): n is NodeDetail => Boolean(n))
      return {
        id: proposalId('observe', g.ids),
        kind: 'observe' as const,
        tier: 'observe' as const,
        reason: `模型（仅看标题）判为可能重复（${g.relation}）：${g.reason}`,
        evidence: { relation: g.relation, llmReason: g.reason, titles: nodes.map((n) => n.title) },
        warnings: ['仅标题层判定，未读正文；要出可执行提案请去掉 --only-title'],
        targetIds: g.ids,
      }
    })
    return finish(db, inv, props, opts, warnings, { titleGroups, verified: 0, cached, batches: inv.batches.length }, dropped)
  }

  // ---- 第 2 步：逐组读正文裁决 ----
  const allIds = [...new Set(groups.flatMap((g) => g.ids))]
  const details = loadDetails(db, allIds, opts.scope?.ids ?? null)
  const ctx: BuildCtx = { details: new Map(details.map((d) => [d.id, d])), inv }
  const proposals: OptimizeProposal[] = []
  let verified = 0
  const maxGroups = opts.maxGroups ?? groups.length

  for (let gi = 0; gi < Math.min(groups.length, maxGroups); gi++) {
    const g = groups[gi]!
    const nodes = g.ids.map((id) => ctx.details.get(id)).filter((x): x is NodeDetail => Boolean(x))
    if (nodes.length < 2) {
      warnings.push(`组 ${g.ids.join(',')} 的节点已不存在，跳过`)
      continue
    }
    const bodyKey = `verdict-v${VERDICT_PROMPT_VERSION}-${sha1(model).slice(0, 6)}-${sha1(
      nodes.map((n) => `${n.id}:${n.contentHash}`).sort().join('|'),
    ).slice(0, 16)}`
    let parsed: unknown = null
    if (useCache) {
      const hit = readCache<unknown>(cacheDir, bodyKey)
      if (hit) {
        parsed = hit
        cached++
      }
    }
    if (!parsed) {
      try {
        parsed = await callJson(
          chat,
          cfg,
          VERDICT_SYSTEM_PROMPT,
          buildVerdictPrompt(g, nodes, inv),
          opts.onProgress,
          `正文裁决 ${gi + 1}/${Math.min(groups.length, maxGroups)}`,
        )
        if (useCache) writeCache(cacheDir, bodyKey, parsed)
      } catch (err) {
        warnings.push(
          `正文裁决失败（组：${nodes.map((n) => n.title).join(' / ')}；${(err as Error).message.slice(0, 160)}），` +
            `该组只按标题层报告`,
        )
        proposals.push({
          id: proposalId('observe', g.ids),
          kind: 'observe',
          tier: 'observe',
          reason: `模型仅看标题判为可能重复（${g.relation}）：${g.reason}；读正文时调用失败，未裁决`,
          evidence: { relation: g.relation, llmReason: g.reason, titles: nodes.map((n) => n.title) },
          warnings: ['正文未裁决：重跑可复用缓存，只需补这一组'],
          targetIds: g.ids,
        })
        continue
      }
    }
    const v = pickVerdict(parsed, g)
    if (!v) {
      warnings.push(`模型返回里找不到组 ${g.ids.join(',')} 的裁决，跳过`)
      continue
    }
    verified++
    proposals.push(verdictProposal(g, v, ctx))
  }
  if (groups.length > maxGroups) {
    warnings.push(`--max-groups ${maxGroups}：还有 ${groups.length - maxGroups} 组未裁决`)
  }

  return finish(db, inv, proposals, opts, warnings, {
    titleGroups,
    verified,
    cached,
    batches: inv.batches.length,
  }, dropped)
}

function finish(
  db: DB,
  inv: TitleInventory,
  proposals: OptimizeProposal[],
  opts: LlmOptimizeOptions,
  warnings: string[],
  s: { titleGroups: number; verified: number; cached: number; batches: number },
  dropped: string[],
): LlmOptimizeResult {
  const order: Record<OptimizeTier, number> = { auto: 0, review: 1, manual: 2, observe: 3 }
  proposals.sort((a, b) => order[a.tier] - order[b.tier] || a.id.localeCompare(b.id))
  const stats: Record<OptimizeTier, number> = { auto: 0, review: 0, manual: 0, observe: 0 }
  for (const p of proposals) stats[p.tier]++
  const fp = graphFingerprint(db)
  const plan: LlmOptimizePlan = {
    version: 1,
    createdAt: new Date().toISOString(),
    scope: opts.scope ? { roots: opts.scope.roots, depth: opts.scope.depth } : null,
    nodes: inv.entries.length,
    scopedNodes: opts.scope ? opts.scope.ids.size : inv.entries.length,
    graphFingerprint: fp,
    planHash: sha1(proposals.map((p) => p.id).join(',') + '|' + fp).slice(0, 16),
    proposals,
    stats,
    engine: 'llm',
    llmVersion: LLM_OPTIMIZER_VERSION,
    model: (opts.cfg ?? loadConfig('CHAT')).model,
    inventory: {
      nodes: inv.entries.length,
      chars: inv.chars,
      batches: inv.batches.length,
      scoped: inv.entries.filter((e) => e.inScope).length,
      text: inv.text,
    },
    dropped,
  }
  return {
    plan,
    warnings,
    stats: {
      batches: s.batches,
      titleGroups: s.titleGroups,
      verified: s.verified,
      cached: s.cached,
      nodes: inv.entries.length,
      scopedNodes: plan.scopedNodes,
    },
  }
}
