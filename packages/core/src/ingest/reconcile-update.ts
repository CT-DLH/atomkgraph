// 增量比对认领：新材料里「本该更新、却被判新建/冲突」的节点，在这里按正文比对捞回正主。
//
// 为什么需要单独一层（semantic-match 已经在做召回+判决了）：
//   semantic 判 same 后，合并器有两道护栏会把认领挡回去、结果仍是新建：
//     ① 同名正主预留——新树里另有节点与命中目标同名时，语义命中不许抢；
//     ② 粒度护栏——容器/叶子形态不符时不认。
//   ② 是对的，绝不能放（放了大子树会挂进一个叶子，树当场烂掉）。
//   ① 在「库里存在历史重名节点」（「字符计数法」/「字符计数法（English）」）时会误伤：
//   两个都不认领，再建第三份。本模块用 LLM **拿正文逐字比对**确认同义后，
//   产出带 `force` 的 same 决策，只放行 ①，不碰 ② 和 claimed 去重。
//
// 职责边界：只读、只产出决策，不改节点、不写库。正文合并仍走 knowledge-merge 的
// unionContent（旧正文一个字节不动，新材料独有段落追加）——比对层不碰正文。

import type { DB } from '../db/connection.js'
import type { ChatFn } from './extract.js'
import { chatDetailed, loadConfig, LLMError, type LLMConfig } from '../llm/client.js'
import {
  embedTexts,
  loadEmbeddingConfig,
  type EmbeddingConfig,
} from '../llm/embedding.js'
import { repairJsonText } from '../llm/json-repair.js'
import { indexedItems, pickIndex, pickString } from './indexed-json.js'
import type { MergeInputNode, SemDecision } from './knowledge-merge.js'
import {
  type SubTreeNode,
  collectSubtree,
  flattenWithUid,
  recallTopK,
} from './semantic-match.js'

/** 改了下面的 prompt 或召回判据就 +1（日志与测试会带上）。 */
export const RECONCILE_VERSION = 1

/** 向量文本：与 semantic-match 同构（标题权重最高，正文取开头），避免图注稀释相似度。 */
function vecTextForReconcile(title: string, content: string): string {
  return `${title}\n${String(content ?? '').slice(0, 400)}`
}

export interface ReconcileOptions {
  /** 复用外部已构建的候选池（GraphContext 的子树视图）；省略时仍从库里读 */
  subtree?: SubTreeNode[]
  chat?: ChatFn
  cfg?: LLMConfig
  embed?: (texts: string[], role?: 'query' | 'passage') => Promise<number[][]>
  embCfg?: EmbeddingConfig
  topK?: number
  minScore?: number
  batchSize?: number
  onProgress?: (msg: string) => void
}

export interface ReconcileResult {
  /** key = MergeInputNode.uid；值均为 force=true 的 same 决策 */
  decisions: Map<string, SemDecision>
  /** 送进比对、但 LLM 判定「不是同一个」或没找到候选的节点数 */
  rejected: number
  warnings: string[]
  stats: { candidates: number; compared: number; adopted: number }
}

/**
 * 比对 prompt。与 semantic 的四态不同，这里只问一个是非题：
 * 「这段新材料是不是在更新库里这个节点的正文？」——因为调用方已经把它限定在
 * probe plan 判 create/conflict 的节点上，只有确认同义才值得放行预留护栏。
 */
export const RECONCILE_SYSTEM_PROMPT = `你在把教材新材料里的一个知识点，对回知识图谱里已有的节点。只判「是不是同一个知识点」，不写正文。

判据是**正文讲的内容**，不是标题像不像：
- 同一个知识点被换了说法、粗细粒度不同（库里一个合集 ↔ 材料拆成两三点）→ 算同一个。
- 只是同一流程的相邻两步、并列的两种协议、上下位关系 → 不算同一个。
- 材料正文讲的内容被库节点正文**涵盖**，或两者各有一部分、明显互补 → 算同一个。
- **拿不准就不认**：认错会让两个知识点互相覆盖，比多建一个节点严重。

每个编号输出一条 JSON：
{"results":{"1":{"same":true,"target":"kn_xxxx","reason":"一句话"},"2":{"same":false}}}
或数组：[{"index":1,"same":true,"target":"kn_xxxx","reason":"一句话"}]
每条必须带编号；target 必须逐字照抄候选里的 knowledge_id。`

function buildPrompt(
  batch: Array<{ index: number; node: MergeInputNode; candidates: Array<{ knowledge_id: string; path: string; content: string; score: number }> }>,
): string {
  const lines: string[] = ['【新材料抽出的知识点】（本来判为新建或冲突）']
  for (const b of batch) {
    lines.push(`#${b.index} 标题：${b.node.title}`)
    lines.push(`正文：${String(b.node.content ?? '').replace(/\s+/g, ' ').slice(0, 700)}`)
    lines.push('')
  }
  lines.push('【图谱里的候选节点】（路径 + 现有正文）')
  for (const b of batch) {
    lines.push(`#${b.index} 的候选：`)
    for (const c of b.candidates) {
      lines.push(`- ${c.knowledge_id}｜${c.path}｜相似 ${c.score.toFixed(2)}`)
      lines.push(`  正文：${String(c.content ?? '').replace(/\s+/g, ' ').slice(0, 600)}`)
    }
  }
  lines.push('')
  lines.push('逐个判断是否为同一个知识点，输出 JSON。没把握的给 {"same":false}。')
  return lines.join('\n')
}

/**
 * 对指定节点做增量正文比对。
 *
 * @param db      只读数据库
 * @param rootId  召回范围（本章子树）
 * @param nodes   全部待合并节点（用来展开 uid；只处理其中 uid ∈ focusUids 的）
 * @param focusUids  probe plan 判为 create/conflict 的节点 uid
 */
export async function reconcileUpdates(
  db: DB,
  rootId: string,
  nodes: MergeInputNode[],
  focusUids: Set<string>,
  opts: ReconcileOptions = {},
): Promise<ReconcileResult> {
  const warnings: string[] = []
  const decisions = new Map<string, SemDecision>()
  const result: ReconcileResult = { decisions, rejected: 0, warnings, stats: { candidates: 0, compared: 0, adopted: 0 } }
  if (focusUids.size === 0) return result

  const all = flattenWithUid(nodes)
  const targets = all.filter((t) => focusUids.has(t.uid))
  if (targets.length === 0) return result

  const subtree = opts.subtree ?? collectSubtree(db, rootId)
  if (subtree.length === 0) return result

  let embed = opts.embed
  if (!embed) {
    const cfg = opts.embCfg ?? loadEmbeddingConfig()
    if (cfg.provider === 'mock' || !cfg.apiKey) {
      warnings.push('增量比对已跳过：未配置 embedding')
      return result
    }
    embed = (texts, role) =>
      embedTexts(cfg, texts, role ?? 'passage', (done, total) =>
        opts.onProgress?.(`  ↳ 增量比对：向量化 ${done}/${total}`), (m) => warnings.push(m))
  }

  let oldVecs: number[][]
  let newVecs: number[][]
  try {
    oldVecs = await embed(subtree.map((s) => vecTextForReconcile(s.title, s.content)), 'passage')
    newVecs = await embed(targets.map((t) => vecTextForReconcile(t.node.title, t.node.content)), 'query')
  } catch (err) {
    warnings.push(`增量比对已跳过：embedding 失败（${(err as Error).message.slice(0, 120)}）`)
    return result
  }
  if (oldVecs.length !== subtree.length || newVecs.length !== targets.length) {
    warnings.push('增量比对已跳过：embedding 返回条数与输入不一致')
    return result
  }

  const pool = subtree.map((s, i) => ({ ...s, vec: oldVecs[i]! }))
  const topK = opts.topK ?? 5
  const minScore = opts.minScore ?? 0.5
  const batchSize = opts.batchSize ?? 4
  const compared: Array<{
    index: number; uid: string; node: MergeInputNode;
    candidates: Array<{ knowledge_id: string; path: string; content: string; score: number }>
  }> = []
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!
    const cands = recallTopK(newVecs[i]!, pool, topK, minScore).map((c) => {
      const src = pool.find((p) => p.knowledge_id === c.knowledge_id)!
      return { knowledge_id: c.knowledge_id, path: src.path, content: src.content, score: c.score }
    })
    if (cands.length === 0) { result.rejected++; continue }
    compared.push({ index: compared.length + 1, uid: t.uid, node: t.node, candidates: cands })
  }
  result.stats.candidates = compared.length
  if (compared.length === 0) return result

  const chat: ChatFn = opts.chat ?? chatDetailed
  const cfg = opts.cfg ?? loadConfig('CHAT')
  for (let i = 0; i < compared.length; i += batchSize) {
    const batch = compared.slice(i, i + batchSize)
    opts.onProgress?.(`  ↳ 增量比对：判定 ${Math.min(i + batchSize, compared.length)}/${compared.length}`)
    const msgs: Array<{ role: 'system' | 'user'; content: string }> = [
      { role: 'system', content: RECONCILE_SYSTEM_PROMPT },
      { role: 'user', content: buildPrompt(batch) },
    ]
    let raw: string
    try {
      const r = await chat(cfg, msgs, { json: true })
      raw = r.content ?? ''
    } catch (err) {
      warnings.push(`增量比对调用失败（${(err as Error).message.slice(0, 120)}），本批按不认处理`)
      result.rejected += batch.length
      continue
    }
    if (!raw.trim()) {
      warnings.push('增量比对返回空正文，本批按不认处理')
      result.rejected += batch.length
      continue
    }
    let parsed: unknown
    try { parsed = JSON.parse(repairJsonText(raw)) } catch {
      warnings.push(`增量比对返回坏 JSON（前 120 字：${raw.slice(0, 120)}），本批按不认处理`)
      result.rejected += batch.length
      continue
    }
    const items = indexedItems(parsed, ['results', 'relations', 'items', 'data'], 'target')
    const byIndex = new Map(batch.map((b) => [b.index, b]))
    for (const it of items) {
      const idx = pickIndex(it)
      const b = idx !== undefined ? byIndex.get(idx) : undefined
      if (!b) continue
      const same = (it as Record<string, unknown>).same
      if (same !== true && same !== 'true') continue
      const target = pickString(it, ['target', 'target_id', 'knowledge_id', 'kid', 'id'])
      if (!target || !b.candidates.some((c) => c.knowledge_id === target)) continue
      decisions.set(b.uid, {
        relation: 'same',
        target_ids: [target],
        reason: `${pickString(it, ['reason', 'why']) || '正文比对确认同一知识点'}（增量比对 v${RECONCILE_VERSION}）`,
        force: true,
      })
      result.stats.adopted++
    }
    // 本批里没有任何有效结果的节点计入 rejected
    for (const b of batch) {
      if (!decisions.has(b.uid)) result.rejected++
    }
  }
  result.stats.compared = compared.length
  if (result.stats.adopted === 0 && warnings.length === 0) {
    warnings.push(`增量比对：${compared.length} 个候选节点无一确认同义，保持原判定`)
  }
  return result
}
