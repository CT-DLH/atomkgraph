// LLM 驱动的逐层结构整理（第 4 步）。
//
// 为什么不能一次判完整棵树：塌缩会改变父子关系。处理完第 N 层后，第 N+1 层的
// 「父容器是谁」已经变了，拿旧快照继续判会把节点挂到不存在的父上。所以是
// **一层一个 plan、执行完再进下一层**，由人控制节奏（也顺便让每层都能回滚）。
//
// 与 kg-optimizer 的扁平化启发式分工：
//   它用 `namingVariant`（剥括注后相等 / 只多「概述」）判父子是否同义，判的是标题；
//   这里把「容器 + 子节点标题 + 容器正文摘要」交给模型，判的是**结构语义**。
//   典型它判不出、模型能判出的：「随机访问介质访问控制」与它的两个带英文括注的副本，
//   分处两条分支，标题只差括注但与上游容器的关系不同。
//
// 执行仍走已有的 collapse 动作（RepairService，apply_batch 可回滚），本模块只出提案。
// 容器有实质正文时**不直接塌**（信息损失不可回滚），转 observe + needs-content-merge，
// 与启发式层保持同一条护栏。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DB } from '../db/connection.js'
import type { ChatFn } from './extract.js'
import { loadConfig, type LLMConfig } from '../llm/client.js'
import { createRotatingChat, resolveModelChain } from '../llm/rotate.js'
import { repairJsonText } from '../llm/json-repair.js'
import {
  collapseProposal,
  graphFingerprint,
  type FlattenCandidate,
  type OptimizePlan,
  type OptimizeProposal,
  type OptimizeTier,
  type ScopeResolution,
} from './kg-optimizer.js'
import { LLM_OPTIMIZER_VERSION } from './kg-llm-optimize.js'

export const REFINE_PROMPT_VERSION = 1

export interface RefineNode {
  id: string
  title: string
  parentId: string | null
  content: string
  chars: number
}

export interface ContainerAtLevel {
  container: RefineNode
  children: RefineNode[]
}

export interface RefineOptions {
  scope: ScopeResolution
  /** 相对 scope 根的第几层：1 = 根本身，2 = 直接子节点 */
  level?: number
  chat?: ChatFn
  cfg?: LLMConfig
  models?: string[]
  cache?: boolean
  cacheDir?: string
  onProgress?: (msg: string) => void
}

/** 容器正文给模型看的长度：够判断「是导读还是独立正文」，又不挤掉同层其他容器。 */
const CONTAINER_PREVIEW = 300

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
    // 缓存失败不影响主流程
  }
}

/**
 * 取指定层的容器（有直接子节点的节点）。
 *
 * `scope.depth` 限制在这层之前生效：范围外的节点不改、也不作为子节点候选。
 */
export function containersAtLevel(db: DB, scope: ScopeResolution, level: number): ContainerAtLevel[] {
  const kids = new Map<string, RefineNode[]>()
  const rows = db
    .prepare(
      `SELECT knowledge_id, title, parent_id, content
       FROM knowledge WHERE deleted_at IS NULL ORDER BY create_time, knowledge_id`,
    )
    .all() as Array<{ knowledge_id: string; title: string; parent_id: string | null; content: string }>
  const nodeOf = (r: (typeof rows)[number]): RefineNode => ({
    id: r.knowledge_id,
    title: r.title,
    parentId: r.parent_id,
    content: r.content,
    chars: r.content.trim().length,
  })
  const byId = new Map(rows.map((r) => [r.knowledge_id, nodeOf(r)]))
  for (const r of rows) {
    if (!r.parent_id) continue
    const list = kids.get(r.parent_id)
    const n = nodeOf(r)
    if (list) list.push(n)
    else kids.set(r.parent_id, [n])
  }

  let frontier = scope.roots.map((r) => r.id)
  for (let l = 1; l < level; l++) {
    const next: string[] = []
    for (const id of frontier) {
      for (const k of kids.get(id) ?? []) next.push(k.id)
    }
    frontier = next
    if (frontier.length === 0) break
  }

  const out: ContainerAtLevel[] = []
  for (const id of frontier) {
    if (!scope.ids.has(id)) continue
    const n = byId.get(id)
    if (!n) continue
    const children = (kids.get(id) ?? []).filter((k) => scope.ids.has(k.id))
    if (children.length === 0) continue
    out.push({ container: n, children })
  }
  return out
}

export const REFINE_SYSTEM_PROMPT = `你在逐层整理一棵知识树的结构。给你某一层的容器，每个容器带它的直接子节点（含字数和正文开头）。

判断每个容器：它是不是只是「同一个概念的空壳」，应该让某个子节点顶替它的位置？

**该塌缩（collapse）**——容器与子节点代表同一个知识点：
- 容器和它唯一的子节点是同一概念的两种写法：中英对照、简称全称、加不加「概述/简介/原理」
- 容器自己没有正文，或只有一句「本节将介绍…」的导读
- 容器比子节点多出来的只是「的组成」「的相关概念」这类空泛限定词

**不该塌缩（none）**——容器是上位主题：
- 容器是分类层级，子节点是它下面的分支（「中值定理」→「多中值点问题」）
- 容器有独立正文，讲了子节点没覆盖的内容
- 子节点是并列的多个知识点，不是同一概念的副本

**merge_children**——容器本身没问题，但它的子节点之间彼此重复。只报告，本轮不动。

硬规则：
- **容器有 2 个以上子节点时不能塌缩**（会丢掉其他分支）。若它也符合塌缩条件，报 collapse 并在 reason 里说明「多子节点」，系统会转人工。
- 容器有实质正文（超过 80 字且不是导读）时，塌缩会丢内容；仍可报 collapse，系统也会转人工。
- 拿不准就 none。塌错会把一整层主题拆掉，比多留一层壳严重得多。

输出 JSON（不要解释，不要 markdown 代码块）：
{"decisions":[{"no":1,"action":"collapse|merge_children|none","child":1,"reason":"一句话"}]}

- no 是容器编号
- child 是**该容器子节点列表里的第几个**（从 1 开始），action=collapse 时必填
- none 也必须输出（每条一行），不要省略`

export type RefineAction = 'collapse' | 'merge_children' | 'none'

export interface RefineDecision {
  containerId: string
  action: RefineAction
  childId: string | null
  reason: string
}

function buildPrompt(containers: ContainerAtLevel[]): string {
  const lines: string[] = [`【第 N 层容器】（共 ${containers.length} 个，缩进表示容器与它的子节点）`]
  for (let i = 0; i < containers.length; i++) {
    const c = containers[i]!
    lines.push('')
    lines.push(`#${i + 1} 容器：${c.container.title}（${c.container.chars} 字）`)
    const body = c.container.content.replace(/\s+/g, ' ').trim()
    lines.push(
      body
        ? `   正文开头：${body.slice(0, CONTAINER_PREVIEW)}${body.length > CONTAINER_PREVIEW ? '…' : ''}`
        : '   正文：（空）',
    )
    for (let j = 0; j < c.children.length; j++) {
      const k = c.children[j]!
      lines.push(`   ${j + 1}) ${k.title}（${k.chars} 字）`)
    }
  }
  lines.push('')
  lines.push('逐个判断，每个容器输出一条 decision。')
  return lines.join('\n')
}

/** 校验模型的结构判断：编号、动作、子节点归属三类幻觉都要拦。 */
export function sanitizeDecisions(
  raw: unknown[],
  containers: ContainerAtLevel[],
): { decisions: RefineDecision[]; dropped: string[] } {
  const dropped: string[] = []
  const out: RefineDecision[] = []
  const claimedChild = new Set<string>()
  const claimedContainer = new Set<string>()

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const it = item as Record<string, unknown>
    const no = Number(it.no ?? it.index ?? it.container)
    const c = Number.isFinite(no) ? containers[no - 1] : undefined
    if (!c) {
      dropped.push(`容器编号 ${String(it.no)} 不存在，丢弃`)
      continue
    }
    if (claimedContainer.has(c.container.id)) {
      dropped.push(`容器「${c.container.title}」被多条 decision 认领，只保留第一条`)
      continue
    }
    const actionRaw = String(it.action ?? 'none')
    const action: RefineAction =
      actionRaw === 'collapse' || actionRaw === 'merge_children' ? actionRaw : 'none'
    if (action === 'none') continue

    let childId: string | null = null
    if (action === 'collapse') {
      const cn = Number(it.child ?? it.child_no ?? it.to)
      const child = Number.isFinite(cn) ? c.children[cn - 1] : undefined
      if (!child) {
        dropped.push(`容器「${c.container.title}」的子节点编号 ${String(it.child)} 不存在，丢弃`)
        continue
      }
      if (claimedChild.has(child.id)) {
        dropped.push(`子节点「${child.title}」已被别的容器认领为顶替者，丢弃`)
        continue
      }
      childId = child.id
    }

    claimedContainer.add(c.container.id)
    if (childId) claimedChild.add(childId)
    out.push({
      containerId: c.container.id,
      action,
      childId,
      reason: String(it.reason ?? '').trim() || '（模型未给理由）',
    })
  }
  return { decisions: out, dropped }
}

export interface LlmRefinePlan extends OptimizePlan {
  engine: 'llm-refine'
  llmVersion: number
  model: string
  level: number
  containers: number
  dropped: string[]
}

export interface LlmRefineResult {
  plan: LlmRefinePlan
  warnings: string[]
  stats: { level: number; containers: number; decisions: number; proposals: number; cached: number }
}

function proposalId(kind: string, ids: string[]): string {
  return `op_${sha1(`${kind}|${[...ids].sort().join(',')}`).slice(0, 10)}`
}

export async function refineLevel(db: DB, opts: RefineOptions): Promise<LlmRefineResult> {
  const level = opts.level ?? 1
  const cfg = opts.cfg ?? loadConfig('CHAT')
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    throw new Error(
      'LLM 结构判断需要可用的对话模型：当前 LLM_CHAT_PROVIDER/LLM_CHAT_MODEL 未配置或为 mock。' +
        '本流水线不会回退到标题前缀启发式。',
    )
  }

  const containers = containersAtLevel(db, opts.scope, level)
  const warnings: string[] = []
  const dropped: string[] = []
  let cached = 0

  if (containers.length === 0) {
    const deeper = containersAtLevel(db, opts.scope, level + 1).length
    return {
      plan: emptyPlan(db, opts, level, 0),
      warnings: [
        `第 ${level} 层没有容器（该层都是叶子或超出 --depth）` +
          (deeper > 0 ? `；下一层有 ${deeper} 个容器，试试 --level ${level + 1}` : ''),
      ],
      stats: { level, containers: 0, decisions: 0, proposals: 0, cached: 0 },
    }
  }

  let chat: ChatFn
  if (opts.chat) chat = opts.chat
  else {
    const rot = createRotatingChat({
      models: opts.models ?? resolveModelChain(),
      base: cfg,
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

  const promptText = buildPrompt(containers)
  const cacheDir = opts.cacheDir ?? join(process.cwd(), '.cache', 'optimize-llm')
  const key = `refine-v${REFINE_PROMPT_VERSION}-${sha1(cfg.model).slice(0, 6)}-${sha1(promptText).slice(0, 16)}`
  let parsed: unknown = null
  if (opts.cache !== false) {
    const hit = readCache<unknown>(cacheDir, key)
    if (hit) {
      parsed = hit
      cached++
    }
  }
  if (!parsed) {
    opts.onProgress?.(`第 ${level} 层：${containers.length} 个容器，请求模型判断`)
    try {
      const r = await chat(cfg, [
        { role: 'system', content: REFINE_SYSTEM_PROMPT },
        { role: 'user', content: promptText },
      ], { json: true })
      const raw = (r.content ?? '').trim()
      if (!raw) throw new Error('返回空正文')
      const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/)
      parsed = JSON.parse(repairJsonText(fence ? fence[1]!.trim() : raw))
      if (opts.cache !== false) writeCache(cacheDir, key, parsed)
    } catch (err) {
      throw new Error(`第 ${level} 层结构判断失败：${(err as Error).message.slice(0, 200)}`)
    }
  }

  const arr =
    Array.isArray(parsed)
      ? parsed
      : ((parsed as Record<string, unknown>)?.decisions ??
          (parsed as Record<string, unknown>)?.results ??
          (parsed as Record<string, unknown>)?.items ??
          [])
  const clean = sanitizeDecisions(Array.isArray(arr) ? arr : [], containers)
  dropped.push(...clean.dropped)

  const byContainer = new Map(containers.map((c) => [c.container.id, c]))
  const proposals: OptimizeProposal[] = []

  for (const d of clean.decisions) {
    const c = byContainer.get(d.containerId)!
    const ids = [c.container.id, ...c.children.map((k) => k.id)]

    if (d.action === 'merge_children') {
      proposals.push({
        id: proposalId('observe', ids),
        kind: 'observe',
        tier: 'observe',
        reason: `容器「${c.container.title}」的子节点之间彼此重复：${d.reason}；结构本身不动，先做判重`,
        evidence: { level, containerId: c.container.id, children: c.children.map((k) => k.title) },
        warnings: ['跑 kg-optimize dedup 处理子节点重复，合并后再回来看这一层是否该塌'],
        targetIds: ids,
      })
      continue
    }

    // action === 'collapse'
    if (c.children.length > 1) {
      proposals.push({
        id: proposalId('observe', ids),
        kind: 'observe',
        tier: 'manual',
        reason:
          `模型认为容器「${c.container.title}」与「${c.children.find((k) => k.id === d.childId)?.title}」是同一概念，` +
          `但容器有 ${c.children.length} 个子节点，塌缩会丢掉其余 ${c.children.length - 1} 个分支`,
        evidence: { level, containerId: c.container.id, childId: d.childId, children: c.children.map((k) => k.title) },
        warnings: ['先把重复的子节点合并（dedup），剩一个存活子节点后再塌缩容器'],
        targetIds: ids,
        blocked: 'multiple-children',
      })
      continue
    }

    const child = c.children[0]!
    const f: FlattenCandidate = {
      container: {
        knowledge_id: c.container.id,
        title: c.container.title,
        parent_id: c.container.parentId,
        content: c.container.content,
        edit_count: 0,
        depth: 0,
        inScope: true,
        content_hash: '',
      },
      child: {
        knowledge_id: child.id,
        title: child.title,
        parent_id: child.parentId,
        content: child.content,
        edit_count: 0,
        depth: 0,
        inScope: true,
        content_hash: '',
      },
      containerHasContent: c.container.chars > 0,
      reason: d.reason,
    }
    // trustTitle：模型已确认父子同义，跳过 namingVariant；
    // 「容器有实质正文不能直接塌」那道护栏仍在 collapseProposal 内部生效
    const p = collapseProposal(f, { trustTitle: true })
    if (!p) {
      warnings.push(`容器「${c.container.title}」的塌缩提案未生成，跳过`)
      continue
    }
    proposals.push({
      ...p,
      evidence: { ...p.evidence, level, llmReason: d.reason, llmVerdict: 'collapse' },
    })
  }

  const plan = emptyPlan(db, opts, level, containers.length, proposals, cfg.model, dropped)
  opts.onProgress?.(
    `第 ${level} 层：${containers.length} 个容器 → ${proposals.length} 条提案` +
      (dropped.length > 0 ? `（${dropped.length} 条判断被丢弃）` : ''),
  )
  return {
    plan,
    warnings,
    stats: {
      level,
      containers: containers.length,
      decisions: clean.decisions.length,
      proposals: proposals.length,
      cached,
    },
  }
}

function emptyPlan(
  db: DB,
  opts: RefineOptions,
  level: number,
  containerCount: number,
  proposals: OptimizeProposal[] = [],
  model = '',
  dropped: string[] = [],
): LlmRefinePlan {
  const order: Record<OptimizeTier, number> = { auto: 0, review: 1, manual: 2, observe: 3 }
  proposals.sort((a, b) => order[a.tier] - order[b.tier] || a.id.localeCompare(b.id))
  const stats: Record<OptimizeTier, number> = { auto: 0, review: 0, manual: 0, observe: 0 }
  for (const p of proposals) stats[p.tier]++
  const fp = graphFingerprint(db)
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    scope: { roots: opts.scope.roots, depth: opts.scope.depth },
    nodes: 0,
    scopedNodes: opts.scope.ids.size,
    graphFingerprint: fp,
    planHash: sha1(proposals.map((p) => p.id).join(',') + '|' + fp).slice(0, 16),
    proposals,
    stats,
    engine: 'llm-refine',
    llmVersion: LLM_OPTIMIZER_VERSION,
    model,
    level,
    containers: containerCount,
    dropped,
  }
}
