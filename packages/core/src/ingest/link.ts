// L3.6 题目 → 知识点挂载（R40）
//
// 目标：题目落库之后，判断它该挂在知识树的哪些节点上。
//
// 为什么不让模型自己「凭印象」说知识点名，再由代码去 __字符串匹配__：
// 模型对同一个概念会给出十种说法（「二重积分换元」「极坐标变换」「变量代换」），
// 匹配不上就是静默漏挂。所以反过来——**代码把整棵树的编号摊开给模型看，模型只需回答编号**。
// 这样「选哪个节点」是一个封闭选择题，不存在「说了个库里没有的名字」这种失败模式。
//
// 召回与判定合一的代价是 prompt 大小：知识树 782 个节点约 2 万字。这是当前刻意的取舍——
// 分两段（先选章节再选叶子）要多一次往返，而且章节选错就再也救不回来。
// 超过 `maxOutlineChars` 时**直接报错**要求收敛范围（--link-scope），不做静默降级：
// 悄悄只喂半棵树，表现是「有些题永远挂不上」，比报错难查得多。
//
// 保守原则与查重相反：查重宁可多挂（多一条能删的边），挂载宁可少挂——
// 挂错知识点会污染掌握度统计和复习计划，而漏挂只是这道题暂时不在树里出现。

import type { LLMConfig } from '../llm/client.js'
import { chatDetailed, loadConfig } from '../llm/client.js'
import { withTransientRetry } from '../llm/retry.js'
import type { DB } from '../db/connection.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import type { ChatFn } from './extract.js'

/** 送去挂载的题目。`question_id` 可省略：dry-run 时题目还没落库。 */
export interface LinkInput {
  question_id?: string
  content: string
  options?: string[]
  answer?: string
  type?: string
}

export interface KnowledgePick {
  knowledge_id: string
  title: string
  /** 从根到该节点的标题路径，便于人核对 */
  path: string
  confidence: number
  reason: string
}

export interface LinkDrop {
  /** 模型给出的编号（原样保留，便于排查） */
  alias: string
  why: 'not_found' | 'low_confidence' | 'ancestor' | 'over_limit'
}

export interface LinkDecision {
  index: number
  picks: KnowledgePick[]
  /** 被丢弃的候选及原因，用于「为什么这题只挂了一条」 */
  dropped: LinkDrop[]
  /** 为空时的说明：无合适节点 / 已有挂载 / 调用失败 */
  note: string
}

export interface LinkOptions {
  /**
   * 复用外部已构建的编号树（GraphContext::outlineTree）。
   * 省略时仍走 buildKnowledgeOutline(db)——单文件入口与旧测试零回归。
   */
  tree?: Tree
  cfg?: LLMConfig
  /** 注入替代 chat（测试用） */
  chat?: ChatFn
  /** 一次送几道题。默认 5 */
  batchSize?: number
  /** 单题最多挂几个节点。默认 3 */
  maxPicks?: number
  /** 低于这个把握就不挂。默认 0.4——挂错比漏挂贵 */
  minConfidence?: number
  /**
   * 知识树编号后文本的上限（字符）。默认 120000。
   *
   * 2026-12-07 真库实测 1935 个节点 / 65015 字—— 旧默认 60000 已经**装不下现库**，
   * 于是重挂功能在真库上必然抛「超过预算」，只剩 `--link-scope` 一条路。
   * 120000 约容 3600 节点，仍远低于模型上下文窗口；再大就应显式收敛 scope。
   */
  maxOutlineChars?: number
  /** 只在这棵子树里选（节点 id）。树太大时用来收敛范围 */
  scopeId?: string
  /** true = 覆盖该题已有的 AI 挂载（manual 永远不动）。默认 false */
  overwrite?: boolean
  /** 模型采样温度，默认 0 */
  temperature?: number
  /**
   * 单批挂载超时，默认 300s。
   *
   * 默认的 180s 在这台端点上实测**整批必超时**（7/7 题挂载失败、0 条边），
   * 而失败被记成「未挂载」——看起来像「模型觉得这题没知识点」，实际是没跑到。
   */
  timeoutMs?: number
}

export interface LinkStats {
  /** 树里参与选择的节点数 */
  nodes: number
  /** 模型调用次数（按批） */
  llm_calls: number
  /** 至少挂上一条的题数 */
  linked: number
  /** 一个节点都没选中的题数 */
  unlinked: number
  /** 写出的边数（不含 apply 阶段的过滤） */
  links: number
  /** 模型给了树里不存在的编号的条数 */
  invalid: number
  /** 把握不足被丢弃的条数 */
  low_confidence: number
  /** 因为选了祖先节点而被丢弃的条数（同一分支只留最具体的） */
  dropped_ancestor: number
  /** 整批调用失败（超时 / 502 / 截断）的批次数 */
  judge_failed: number
  /** 模型跳读（整题没返回编号）的题数——不等于「没有合适的节点」，还能再补 */
  skipped_question: number
  /** 用 0 基编号回答的批次数（prompt 要求 1 基，出现就说明模型没守约定） */
  zero_based_batches: number
}

export interface LinkResult {
  decisions: LinkDecision[]
  stats: LinkStats
}

/** 知识树超出预算 / 题目为空等「用错了」的情况：直接报错，不静默降级。 */
export class LinkError extends Error {}

interface KNode {
  id: string
  title: string
  parent: string | null
  depth: number
  alias: string
}

interface Tree {
  nodes: KNode[]
  byId: Map<string, KNode>
  byAlias: Map<string, KNode>
  text: string
}

/**
 * `--link-scope` 允许写节点 id 或标题（标题更顺手，但可能重名）。
 * 重名时必须报错让人写 id——静默取第一个会让「挂到了另一个同名章节」变得无法解释。
 */
export function resolveScopeId(db: DB, ref: string): string {
  const key = ref.trim()
  if (!key) throw new LinkError('--link-scope 不能为空')
  const byId = db
    .prepare('SELECT knowledge_id AS id FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL')
    .get(key) as { id: string } | undefined
  if (byId) return byId.id
  const rows = db
    .prepare('SELECT knowledge_id AS id FROM knowledge WHERE title = ? AND deleted_at IS NULL')
    .all(key) as Array<{ id: string }>
  if (rows.length === 1) return rows[0]!.id
  if (rows.length === 0) throw new LinkError(`找不到知识点「${key}」——写标题或 kn_ 开头的 id`)
  throw new LinkError(`知识点「${key}」有 ${rows.length} 个同名节点，请改用 id 指定：${rows.map((r) => r.id).join('、')}`)
}

/**
 * 把知识树摊平成「编号 + 缩进标题」的文本。
 *
 * 编号用 `K1…Kn` 而不是真实 id：真实 id 是 `kn_xxxxxxx`（10 位），782 个节点光编号就要
 * 多花 8k 字符；短编号还能降低模型抄错 id 的概率。
 */
export function buildKnowledgeOutline(
  db: DB,
  opts: { scopeId?: string; maxChars?: number } = {},
): Tree {
  const maxChars = opts.maxChars ?? 120000
  const rows = db
    .prepare(
      `SELECT knowledge_id AS id, title, parent_id AS parent
         FROM knowledge
        WHERE deleted_at IS NULL
        ORDER BY sort_order, title`,
    )
    .all() as Array<{ id: string; title: string; parent: string | null }>

  const known = new Set(rows.map((r) => r.id))
  if (opts.scopeId && !known.has(opts.scopeId)) {
    throw new LinkError(`--link-scope 指向的知识点不存在：${opts.scopeId}`)
  }
  // 父节点被删 / 指向不存在 id 的节点按根处理：否则整棵子树会从目录里消失
  const children = new Map<string | null, Array<{ id: string; title: string }>>()
  for (const r of rows) {
    const p = r.parent && known.has(r.parent) ? r.parent : null
    const list = children.get(p) ?? []
    list.push({ id: r.id, title: r.title })
    children.set(p, list)
  }

  const nodes: KNode[] = []
  const byId = new Map<string, KNode>()
  const byAlias = new Map<string, KNode>()
  const lines: string[] = []
  let n = 0
  const walk = (parent: string | null, depth: number): void => {
    for (const c of children.get(parent) ?? []) {
      n++
      const node: KNode = { id: c.id, title: c.title, parent, depth, alias: `K${n}` }
      nodes.push(node)
      byId.set(node.id, node)
      byAlias.set(node.alias, node)
      lines.push(`${'  '.repeat(depth)}${node.alias} ${c.title}`)
      walk(c.id, depth + 1)
    }
  }
  if (opts.scopeId) {
    // scope 节点自己也要算进目录：只展开子树的话，模型看不到「这是哪一章下面的概念」，
    // 而且路径会从子节点开始，人核对时看不出上下文。
    const scopeRow = rows.find((r) => r.id === opts.scopeId)
    if (scopeRow) {
      n++
      const node: KNode = { id: scopeRow.id, title: scopeRow.title, parent: null, depth: 0, alias: `K${n}` }
      nodes.push(node)
      byId.set(node.id, node)
      byAlias.set(node.alias, node)
      lines.push(`${node.alias} ${scopeRow.title}`)
    }
    walk(opts.scopeId, 1)
  } else walk(null, 0)

  if (nodes.length === 0) throw new LinkError('知识点树是空的——先把知识点建起来再挂题')

  const text = lines.join('\n')
  if (text.length > maxChars) {
    throw new LinkError(
      `知识点树 ${nodes.length} 个节点 / ${text.length} 字，超过预算 ${maxChars}。` +
        '用 --link-scope <知识点标题> 收敛到子树再跑。',
    )
  }
  return { nodes, byId, byAlias, text }
}

function pathOf(tree: Tree, id: string): string {
  const parts: string[] = []
  let cur: string | null = id
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const node = tree.byId.get(cur)
    if (!node) break
    parts.unshift(node.title)
    cur = node.parent
  }
  return parts.join(' › ')
}

function isAncestor(tree: Tree, ancestorId: string, id: string): boolean {
  let cur: string | null = tree.byId.get(id)?.parent ?? null
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    if (cur === ancestorId) return true
    seen.add(cur)
    cur = tree.byId.get(cur)?.parent ?? null
  }
  return false
}

/** 单题送进模型的最大字符数：整段材料题截断，挂载只依赖开头的主干。 */
const MAX_CONTENT_CHARS = 800

function clip(s: string, n = MAX_CONTENT_CHARS): string {
  const t = s ?? ''
  return t.length <= n ? t : `${t.slice(0, n)}…（后略）`
}

function describeQuestion(q: LinkInput): string {
  const opts = q.options?.length ? `\n选项：${q.options.join(' / ')}` : ''
  const ans = q.answer ? `\n答案：${q.answer}` : ''
  return `${clip(q.content)}${opts}${ans}`
}

const SYSTEM_PROMPT = `你是题库管理员。下面是一棵知识点树（每行「编号 标题」，缩进表示层级）。
接到若干道题后，为每道题挑出它考查的知识点。

规则：
- 1 到 3 个节点。能在深层找到对应概念就不要只选上层容器；只有当题目确实横跨多个子概念时才选容器。
- 编号必须来自给出的树，**不要编造**。拿不准的题宁可只选 1 个，或返回空数组——挂错知识点比漏挂代价更大。
- confidence 是 0-1 的小数，表示你有多大把握这道题该挂在这个节点上。
- reason 一句话，说清题目里的哪个条件/问法对应这个节点。

只输出 JSON，不要解释：
{"picks":[{"q":1,"nodes":[{"id":"K123","confidence":0.9,"reason":"一句话"}]}]}`

/** 模型跳读（整题没返回编号）的 note。补跑逻辑靠这个前缀识别，改文案要一起改。 */
const SKIP_NOTE = '模型跳过了这题（未返回该题编号）'

function parseJson(raw: string): Record<string, unknown> | null {
  const t = (raw ?? '').trim()
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = fenced?.[1]?.trim() ?? t
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

/** 从模型给的编号里取出 K 序号：`K12`、`k12`、`K12 二重积分` 都认。 */
function aliasOf(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return `K${Math.trunc(v)}`
  if (typeof v !== 'string') return null
  const m = v.trim().match(/^[Kk]\s*(\d+)/)
  return m ? `K${m[1]}` : null
}

interface RawPick {
  node: KNode
  confidence: number
  reason: string
}

/**
 * 模型输出 → 合法挂载。
 *
 * 三类丢弃都要计数，否则「这题为什么只挂了一条」无从查起：
 * 编号不在树里（模型编造）、把握不足、选了祖先（同分支只留最具体的）。
 */
function normalizePicks(
  rawNodes: unknown,
  tree: Tree,
  opts: { minConfidence: number; maxPicks: number },
): { picks: KnowledgePick[]; dropped: LinkDrop[]; invalid: number; low: number; ancestor: number } {
  const dropped: LinkDrop[] = []
  let invalid = 0
  let low = 0
  let ancestor = 0
  const parsed: RawPick[] = []
  const seen = new Set<string>()

  for (const item of Array.isArray(rawNodes) ? rawNodes : []) {
    const o = (item ?? {}) as Record<string, unknown>
    const alias = aliasOf(o.id) ?? aliasOf(o.alias) ?? aliasOf(o.knowledge_id)
    const node = alias ? tree.byAlias.get(alias) : undefined
    if (!node) {
      invalid++
      dropped.push({ alias: String(o.id ?? o.alias ?? '(空)').slice(0, 24), why: 'not_found' })
      continue
    }
    const c = Number(o.confidence)
    const confidence = Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : 0.5
    if (confidence < opts.minConfidence) {
      low++
      dropped.push({ alias: node.alias, why: 'low_confidence' })
      continue
    }
    if (seen.has(node.id)) continue
    seen.add(node.id)
    parsed.push({ node, confidence, reason: typeof o.reason === 'string' ? o.reason.trim().slice(0, 200) : '' })
  }

  // 同一分支选了父子两个节点时只留更具体的那个：挂到「微积分」和「二重积分」两条边，
  // 会让掌握度统计把同一份能力算两遍。
  const kept = parsed.filter((p) => {
    const hasDescendant = parsed.some((o) => o.node.id !== p.node.id && isAncestor(tree, p.node.id, o.node.id))
    if (hasDescendant) {
      ancestor++
      dropped.push({ alias: p.node.alias, why: 'ancestor' })
      return false
    }
    return true
  })

  const sorted = kept.sort((a, b) => b.confidence - a.confidence)
  for (const extra of sorted.slice(opts.maxPicks)) {
    dropped.push({ alias: extra.node.alias, why: 'over_limit' })
  }
  const picks = sorted.slice(0, opts.maxPicks).map((p) => ({
    knowledge_id: p.node.id,
    title: p.node.title,
    path: pathOf(tree, p.node.id),
    confidence: p.confidence,
    reason: p.reason,
  }))
  return { picks, dropped, invalid, low, ancestor }
}

/**
 * 对一批题目给出挂载建议。**只读不写**：dry-run 与真写共用同一份决策，
 * 由 `applyLinks` 落库，这样「预览看到的」和「写进去的」不会分叉。
 */
export async function linkQuestions(
  db: DB,
  inputs: LinkInput[],
  opts: LinkOptions = {},
): Promise<LinkResult> {
  const tree = opts.tree ?? buildKnowledgeOutline(db, {
    ...(opts.scopeId ? { scopeId: opts.scopeId } : {}),
    ...(opts.maxOutlineChars !== undefined ? { maxChars: opts.maxOutlineChars } : {}),
  })
  const repo = new QuestionRepository(db)
  const conf = opts.cfg ?? loadConfig('CHAT')
  const chatFn: ChatFn = opts.chat ?? chatDetailed
  const batchSize = Math.max(1, opts.batchSize ?? 5)
  const maxPicks = Math.max(1, opts.maxPicks ?? 3)
  const minConfidence = opts.minConfidence ?? 0.4

  const decisions: LinkDecision[] = inputs.map((q, index) => ({ index, picks: [], dropped: [], note: '' }))
  const stats: LinkStats = {
    nodes: tree.nodes.length,
    llm_calls: 0,
    linked: 0,
    unlinked: 0,
    links: 0,
    invalid: 0,
    low_confidence: 0,
    dropped_ancestor: 0,
    judge_failed: 0,
    skipped_question: 0,
    zero_based_batches: 0,
  }

  // 已经有挂载的题直接跳过（manual / 之前的 ai 建议都算）：重复挂载不会覆盖手工边，
  // 但会不断往同一题上叠 AI 边，越跑越脏。
  //
  // R61：判据必须用 `liveKnowledgeIds`——**只算活的知识点**。
  // 曾用 `findKnowledgeIds`（不过滤软删），于是「关联指向已删节点」的题
  // 被当成「已有挂载」永久跳过，重挂永远轮不到它（实测 6 道题如此）。
  const pending: number[] = []
  for (let i = 0; i < inputs.length; i++) {
    const q = inputs[i]
    if (!q) continue
    if (!q.content.trim()) {
      decisions[i]!.note = '题干为空，跳过'
      stats.unlinked++
      continue
    }
    if (q.question_id && !opts.overwrite && repo.liveKnowledgeIds(q.question_id).length > 0) {
      decisions[i]!.note = '已有挂载，跳过（--link-overwrite 可重挂）'
      continue
    }
    pending.push(i)
  }

  /**
   * 跑一组题，返回「模型跳读了、没给编号」的下标。
   *
   * 抽成闭包是为了补跑复用：同一段代码跑「5 题一批」和「1 题一批」，
   * 不能因为补跑写一份平行实现（那种地方最容易一边改了另一边没改）。
   */
  const runGroup = async (list: number[], size: number): Promise<number[]> => {
    const skipped: number[] = []
    for (let from = 0; from < list.length; from += size) {
      const batch = list.slice(from, from + size)
      const errMsg = await runBatch(db, tree, conf, chatFn, inputs, batch, decisions, stats, {
        minConfidence,
        maxPicks,
        temperature: opts.temperature ?? 0,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        skipped,
      })
      if (errMsg) {
        // 整批失败不拖垮其它批：这批题按「未挂载」处理，并把错误原文留下
        stats.judge_failed++
        for (const i of batch) {
          decisions[i]!.note = `模型调用失败（${errMsg.slice(0, 160)}）`
          stats.unlinked++
        }
      }
    }
    return skipped
  }

  const skippedFirst = await runGroup(pending, batchSize)
  // 跳读要补一轮：小模型一次只答得出其中几题是常态（实测 46 题跳读 20 题，43%）。
  // 跳读被当成「空答案」的直接后果是——漏挂看起来像「模型判断这题没有落点」，
  // 于是这批题永远留在章根兜底边上，谁也不会再去看。
  // 补跑用 1 题一批：提示更短，实测几乎必答。
  if (skippedFirst.length > 0) {
    stats.skipped_question = 0
    for (const i of skippedFirst) {
      if (decisions[i]) decisions[i]!.note = ''
    }
    const stillSkipped = await runGroup(skippedFirst, 1)
    stats.skipped_question = stillSkipped.length
  }

  for (const d of decisions) {
    if (d.picks.length > 0) {
      stats.linked++
      stats.links += d.picks.length
    } else if (!d.note) {
      d.note = '没有合适的知识点节点'
      stats.unlinked++
    } else if (d.note.startsWith(SKIP_NOTE)) {
      // 补跑后仍然跳读：这是「模型没答」而不是「没有合适节点」，单独记账
      stats.unlinked++
    }
  }
  return { decisions, stats }
}

/** 跑一批；返回错误信息（成功则返回 null）。抽出来只为让主流程读起来是线性的。 */
async function runBatch(
  db: DB,
  tree: Tree,
  conf: LLMConfig,
  chatFn: ChatFn,
  inputs: LinkInput[],
  batch: number[],
  decisions: LinkDecision[],
  stats: LinkStats,
  opts: {
    minConfidence: number
    maxPicks: number
    temperature: number
    timeoutMs?: number
    /** 输出：本批里模型跳读的题下标（由主流程决定是否补跑） */
    skipped: number[]
  },
): Promise<string | null> {
  const userMsg =
    `【知识点树】\n${tree.text}\n\n【题目】\n` +
    batch.map((i, k) => `Q${k + 1}：${describeQuestion(inputs[i]!)}`).join('\n\n')
  try {
    // 一批 5 道题，一次 429 / 超时就让这 5 道题全丢挂载边（且丢的边不会补）——
    // 所以这里必须退避重试。确定性错误（鉴权、400）仍然一次就放弃。
    const r = await withTransientRetry(() =>
      chatFn(
        conf,
        [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userMsg },
        ],
        // 同 dedupe：默认 180s 在这台端点上必然超时（实测 7/7 题挂载失败）。
        {
          json: true,
          maxTokens: 2048,
          temperature: opts.temperature,
          timeoutMs: opts.timeoutMs ?? 300_000,
        },
      ),
    )
    stats.llm_calls++
    const parsed = parseJson(r.content)
    if (!parsed) {
      // 解析不出来等同于这批没判：不能把「模型说了废话」当成「这些题没有知识点」
      return '模型输出无法解析'
    }
    const picks = Array.isArray(parsed.picks) ? parsed.picks : []
    const byQ = new Map<number, unknown>()
    for (const p of picks) {
      const o = (p ?? {}) as Record<string, unknown>
      const q = Number(o.q)
      if (Number.isFinite(q)) byQ.set(Math.trunc(q), o.nodes)
    }
    // 编号基准：prompt 写的是 `"q":1`，小模型偶尔从 0 开始。
    //
    // 早先写的是 `byQ.get(k + 1) ?? byQ.get(k)`，两个隐患：
    // ① 0 基输出会把整批答案整体错位一位（第 2 题的答案落到第 1 题上），
    //    而且错得「看起来合理」，没人能发现；
    // ② 模型跳答某题时 `raw` 是 undefined，`normalizePicks(undefined)` 返回空
    //    picks，最后被归成「没有合适的知识点节点」——和「模型明确答了空数组」
    //    完全同形。实测 46 题里 17 题是这个结果，没法判断到底是谁的锅。
    //
    // 判据：出现 `q=0`（1 基里永远不合法）且**最大值没超界**，才认定是 0 基。
    // 只看「有没有 q=1」不够：1 基下模型跳答第一题时也没有 q=1，会和 0 基混淆。
    const keys = [...byQ.keys()]
    const maxKey = keys.length > 0 ? Math.max(...keys) : -1
    const zeroBased = byQ.has(0) && maxKey <= batch.length - 1
    for (let k = 0; k < batch.length; k++) {
      const i = batch[k]!
      const key = zeroBased ? k : k + 1
      if (!byQ.has(key)) {
        // 跳读不是「没有合适节点」：这是模型漏答，题还等着补挂。
        // 记 SKIP_NOTE 并交回主流程补跑（1 题一批）。
        decisions[i] = { index: i, picks: [], dropped: [], note: SKIP_NOTE }
        opts.skipped.push(i)
        continue
      }
      const res = normalizePicks(byQ.get(key), tree, opts)
      stats.invalid += res.invalid
      stats.low_confidence += res.low
      stats.dropped_ancestor += res.ancestor
      decisions[i] = { index: i, picks: res.picks, dropped: res.dropped, note: '' }
    }
    if (zeroBased) stats.zero_based_batches++
    return null
  } catch (e) {
    return (e as Error)?.message ?? String(e)
  }
}

export interface ApplyLinkResult {
  /** 至少写进一条边的题数 */
  questions: number
  /** 写进去的边数 */
  links: number
  /** 找不到 question_id（未落库）而跳过的题数 */
  missing: number
}

/**
 * 把决策写进 question_knowledge（source 默认 'ai'）。
 *
 * `overwrite` 只删该题的 AI 边：手工边是人的判断，任何时候都不能被机器覆盖。
 *
 * `dropSourcesOnSuccess` 用于补挂场景：`unified` 在模型批次失败时会挂一条
 * `source='import'` 的**节级兜底边**，让题不至于失联；补挂成功后必须把这条
 * 兜底边清掉，否则同一道题同时挂在章根和叶子上（覆盖统计虚高、检索命中
 * 章根而不是真正落点）。只对**成功挂上**的题清——没挂上的题若被清掉兜底边
 * 就直接失联了。与写入来源同名的一律跳过，避免刚写进去的边被自己删掉。
 */
export function applyLinks(
  db: DB,
  decisions: LinkDecision[],
  idOf: (index: number) => string | undefined,
  opts: { source?: string; overwrite?: boolean; dropSourcesOnSuccess?: string[] } = {},
): ApplyLinkResult {
  const repo = new QuestionRepository(db)
  const source = opts.source ?? 'ai'
  let questions = 0
  let links = 0
  let missing = 0
  for (const d of decisions) {
    if (d.picks.length === 0) continue
    const qid = idOf(d.index)
    if (!qid) {
      missing++
      continue
    }
    if (opts.overwrite) repo.clearKnowledgeLinks(qid, source)
    let n = 0
    for (const p of d.picks) {
      if (repo.addKnowledgeLink(qid, p.knowledge_id, source, p.confidence)) n++
    }
    if (n > 0) {
      questions++
      links += n
      for (const s of opts.dropSourcesOnSuccess ?? []) {
        if (s !== source) repo.clearKnowledgeLinks(qid, s)
      }
    }
  }
  return { questions, links, missing }
}
