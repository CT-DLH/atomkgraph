// 语义对回：新抽出的知识点先回库里做一次「向量召回 + 模型判决」，
// 补上纯结构匹配（同父同名 / 子节点签名 / 本节同名）认不出的两类情况：
//
//   ① **同一个知识点换了名字或换了粒度**。库里是 `链路、数据链路与帧的基本概念` 一个合集，
//      新材料把它拆成 `数据链路`、`帧` 两个单点——标题八竿子打不着，结构判据必判 create，
//      结果库里存两份。反过来（新材料写成一个长节点、库里是几个单点）同理。
//   ② **新节点其实是库里若干节点的上位分组**。这时该把旧节点挂到新节点下，而不是并排建。
//
// 为什么召回用向量、判决必须交给模型：
//   2026-11-10 在真实库上量过一组（计网第 3 章）：
//     真·同一节的对子余弦 0.73；库里**父子**节点之间 0.80；语义相近但不同的 0.65。
//   分数高只说明「关系密切」，说明不了「是同一个知识点」——拿阈值判决必错，
//   所以阈值只用来圈候选（默认 0.55），四种关系由模型判。
//
// 降级：embedding 没配 key / 调用失败 → 返回空结果 + 一条 warning，流水线照常走
// （退回原来的纯结构匹配）。语义层是增强，不能变成单点故障。

import type { DB } from '../db/connection.js'
import type { ChatFn } from './extract.js'
import { indexedItems, pickIndex, pickString } from './indexed-json.js'
import { mergeKey, type MergeInputNode, type SemDecision, type SemRelation } from './knowledge-merge.js'
import { chatDetailed, loadConfig, LLMError, type LLMConfig } from '../llm/client.js'
import { withTransientRetry } from '../llm/retry.js'
import {
  embedTexts,
  loadEmbeddingConfig,
  type EmbeddingConfig,
} from '../llm/embedding.js'
import { repairJsonText } from '../llm/json-repair.js'

export type { SemDecision, SemRelation }

export interface SubTreeNode {
  knowledge_id: string
  title: string
  /** 从挂载点起的路径，给模型判上下位用 */
  path: string
  content: string
  is_container: boolean
}

export interface SemCandidate {
  knowledge_id: string
  title: string
  path: string
  is_container: boolean
  score: number
  /** 给 prompt 用的正文摘要；不参与对外结构 */
  content?: string
  /**
   * 候选从哪来：`vector` = 向量召回，`title` = 标题前后缀补召回。
   *
   * 为什么需要补召回：向量对「长短标题」不敏感，库里 `流量控制与双工模式`
   * 与新材料 `流量控制` 实测召不到（标题短、正文只占一部分），于是又建一个同义节点。
   * 补召回只把候选**交给模型判**，不自动合并——判错的风险仍由 `none` 兜住。
   */
  via?: 'vector' | 'title'
}


export interface SemReconcileResult {
  /** key = MergeInputNode.uid */
  decisions: Map<string, SemDecision>
  /** 召回但判 none 的条数：给日志用，便于判断阈值是否合适 */
  rejected: number
  warnings: string[]
  stats: { nodes: number; recalled: number; judged: number }
}

export interface SemReconcileOptions {
  chat?: ChatFn
  cfg?: LLMConfig
  /** 注入用（测试/换 provider）；默认走 embedding.ts 的 HTTP 实现 */
  embed?: (texts: string[], role?: 'query' | 'passage') => Promise<number[][]>
  embCfg?: EmbeddingConfig
  /**
   * 复用外部已构建的候选池（GraphContext 的子树视图）。
   * 省略时仍走 collectSubtree(db, rootId)——单文件入口与旧测试零回归。
   */
  subtree?: SubTreeNode[]
  /** 每个新节点取几个候选，默认 5 */
  topK?: number
  /** 候选分数下限，默认 0.55（实测真实的换措辞对子在 0.63~0.74） */
  minScore?: number
  /** 一次判几个新节点，默认 5 */
  batchSize?: number
  onProgress?: (msg: string) => void
}

/** 向量文本怎么拼：标题权重最高，正文只取开头——整段里图注/题号会把相似度稀释掉 */
function vecText(title: string, content: string): string {
  return `${title}\n${String(content ?? '').slice(0, 400)}`
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0
  let na = 0
  let nb = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/**
 * 标题前后缀包含（去掉括注后 ≥4 字）：`流量控制` vs `流量控制与双工模式`。
 *
 * 只用来**补候选**，绝不据此直接判 same——`差错控制` 与 `差错检测` 也满足前缀关系，
 * 但它们是两件事。判不判由模型看正文决定。
 */
export function titlePrefixMatch(a: string, b: string): boolean {
  const x = mergeKey(a)
  const y = mergeKey(b)
  if (x.length < 4 || y.length < 4) return false
  return x.startsWith(y) || y.startsWith(x)
}

/** 取 top-k 候选（纯函数；同分按库顺序，保证重跑结果一致） */
export function recallTopK(
  query: number[],
  pool: Array<{ knowledge_id: string; title: string; path: string; is_container: boolean; vec: number[] }>,
  k: number,
  minScore: number,
): SemCandidate[] {
  const scored = pool.map((p) => ({
    knowledge_id: p.knowledge_id,
    title: p.title,
    path: p.path,
    is_container: p.is_container,
    score: cosine(query, p.vec),
  }))
  scored.sort((x, y) => y.score - x.score)
  return scored.filter((s) => s.score >= minScore).slice(0, k)
}

export const SEMANTIC_SYSTEM_PROMPT = `你在把「新材料抽出的知识点」对回「库里已有的知识点」。只判关系，不写正文。

四种关系：
- same：同一个知识对象，讲的是同一件事。**允许粒度不同**：库里「链路、数据链路与帧的基本概念」与新材料「数据链路」算 same（前者是后者的合集）；库里「以太网帧结构」与新材料「以太网的帧」也算 same。
- part_of：新节点只是候选节点的一个**组成部分**（候选更宽）。例：候选「CSMA/CD 协议」⊃ 新「二进制指数退避算法」。
- contains：新节点是候选节点（及同组候选）的**上位分组**，候选该挂到新节点下。例：新「随机访问 MAC 协议」⊃ 候选「ALOHA」「时隙 ALOHA」。
- none：相关但不同、并列、上下位但**不该合并**，或拿不准。

判据是**正文讲的内容**，不是标题长得像不像：
- 标题完全不同但正文讲同一件事 → same。
- 标题很像但正文讲的是两件事（并列的两种协议、同一流程的两步）→ none。
- 一个是合集、一个只讲其中一项 → same（粒度不同仍是同一个知识对象），不是 part_of；
  只有当候选的正文**明显更宽、且新材料这一项是它底下独立成节的分支**时才算 part_of。
- **标题只是前后缀差异**、正文讲同一主题（例：「流量控制」与「流量控制与双工模式」）→ same（粒度不同），
  不要因为标题短、或候选标着「标题相近」就判 none。
- **拿不准一律 none**：误合并会让两个知识点互相覆盖，比漏合并严重得多。

输出 JSON（**以编号为键**，一个编号一条，编号就是上面 # 后面的整数）：
{"relations":{"1":{"relation":"same","target":"kn_xxxx","reason":"一句话"},"2":{"relation":"none"}}}
也可以输出数组：{"relations":[{"index":1,"relation":"same","target":"kn_xxxx","reason":"一句话"}]}
但**每一条都必须带编号**——没有编号的条目会被整条丢弃。
target 必须逐字照抄候选里的 knowledge_id。contains 时 target 填最贴切的那个，其余同组候选不用列。`

/** 模型可能用来放 target 的字段名（排除 `id`：它是编号别名，混用会把编号当 id） */
const TARGET_KEYS = ['target', 'target_id', 'knowledge_id', 'kid', 'match', 'old_id', 'to', 'candidate'] as const

export function buildSemanticPrompt(
  batch: Array<{ index: number; node: MergeInputNode; candidates: SemCandidate[] }>,
): string {
  const lines: string[] = ['【新抽出的知识点】']
  for (const b of batch) {
    lines.push(`#${b.index} 标题：${b.node.title}`)
    lines.push(`正文：${String(b.node.content ?? '').replace(/\s+/g, ' ').slice(0, 420)}`)
    lines.push('')
  }
  lines.push('【库里候选】（路径 + 正文摘要）')
  for (const b of batch) {
    lines.push(`#${b.index} 的候选：`)
    for (const c of b.candidates) {
      lines.push(
        `- ${c.knowledge_id}｜${c.path}｜${c.is_container ? '容器' : '叶子'}｜${
          c.via === 'title' ? '标题相近（看正文判断）' : `相似 ${c.score.toFixed(2)}`
        }`,
      )
      lines.push(`  正文：${String(c.content ?? '').replace(/\s+/g, ' ').slice(0, 220)}`)
    }
  }
  lines.push('')
  lines.push('逐个给出关系，输出 JSON。没有可对回的也要输出 {"relations":[]}。')
  return lines.join('\n')
}

/**
 * 从挂载点向下收集整棵子树（不读 deleted）。
 * 用一次广度遍历而不是递归 SQL：子树通常几十到几百个节点，一次拿完比反复查询快。
 */
export function collectSubtree(db: DB, rootId: string): SubTreeNode[] {
  const out: SubTreeNode[] = []
  const kids = db.prepare(
    `SELECT knowledge_id, title, content FROM knowledge
     WHERE parent_id = ? AND deleted_at IS NULL ORDER BY sort_order, create_time`,
  )
  /** 有子节点的 id。递归过程中顺手记，避免再扫一遍全表 */
  const withKids = new Set<string>()
  const walk = (id: string, prefix: string): void => {
    const rows = kids.all(id) as Array<{ knowledge_id: string; title: string; content: string }>
    if (rows.length > 0) withKids.add(id)
    for (const r of rows) {
      const path = prefix ? `${prefix} / ${r.title}` : r.title
      out.push({
        knowledge_id: r.knowledge_id,
        title: r.title,
        path,
        content: r.content ?? '',
        is_container: false,
      })
      walk(r.knowledge_id, path)
    }
  }
  walk(rootId, '')
  for (const n of out) n.is_container = withKids.has(n.knowledge_id)
  return out
}

/**
 * 批内校验：编号要存在、关系合法、target 必须来自该编号的候选。
 *
 * 编号的写法极不稳定（见 `indexed-json.ts` 头注释）：模型常把它写成
 * `{"relations":{"1":{…}}}`、`{"#1":{…}}` 或 `{"id":1,…}`，
 * 直接读 `it.index` 会得到 `Number(undefined)=NaN`，**整批判决被静默丢弃**。
 * 所以这里统一走 `pickIndex`；仍缺编号时，只有「条目数与批大小相等」才按位置兜底
 * （会留一条 warning，便于发现模型又开始不听话）。
 */
export function validateRelations(
  raw: unknown,
  batch: Array<{ index: number; candidates: SemCandidate[] }>,
): { relations: Array<{ index: number; relation: SemRelation; target_ids: string[]; reason: string }>; warnings: string[] } {
  const warnings: string[] = []
  const byIndex = new Map(batch.map((b) => [b.index, b]))
  const items = indexedItems(raw, ['relations', 'items', 'results', 'data'])
  if (items.length === 0) {
    return {
      relations: [],
      warnings: [
        `语义判决没有可解析的 relations（原始前 120 字：${JSON.stringify(raw).slice(0, 120)}）`,
      ],
    }
  }

  const missingIndex = items.filter((it) => pickIndex(it) === undefined)
  const positional = missingIndex.length === items.length && items.length === batch.length
  if (positional) {
    warnings.push(`语义判决的 ${items.length} 条都没带编号，按输出顺序与批次位置对齐（请检查提示词是否被忽略）`)
  } else if (missingIndex.length > 0) {
    // 只报一次形状，不要 17 条重复噪音
    const keys = Object.keys(missingIndex[0]!).join(',') || '(空对象)'
    warnings.push(
      `语义判决里有 ${missingIndex.length} 条缺少编号（字段：${keys}），已忽略；` +
        `编号可用 index/id/no 或直接以编号为键`,
    )
  }

  const out: Array<{ index: number; relation: SemRelation; target_ids: string[]; reason: string }> = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    const idx = pickIndex(it) ?? (positional ? batch[i]!.index : undefined)
    if (idx === undefined) continue
    const b = byIndex.get(idx)
    if (!b) {
      warnings.push(`语义判决里的编号 #${idx} 不在本批，已忽略`)
      continue
    }
    const relation = String(pickString(it, ['relation', 'rel', 'type', '关系']) || 'none') as SemRelation
    if (!['same', 'part_of', 'contains', 'none'].includes(relation)) {
      warnings.push(`#${idx} 的关系「${relation}」不合法，按 none 处理`)
      continue
    }
    let target = pickString(it, TARGET_KEYS)
    let hit = b.candidates.find((c) => c.knowledge_id === target)
    // 模型有时把「标题」当 target 回抄（尤其候选里 id 很长时）。唯一命中才算，含糊不猜。
    if (!hit && target) {
      const k = mergeKey(target)
      const byTitle = b.candidates.filter((c) => c.title === target || mergeKey(c.title) === k)
      if (byTitle.length === 1) {
        hit = byTitle[0]!
        target = hit.knowledge_id
      }
    }
    if (relation !== 'none' && !hit) {
      warnings.push(`#${idx} 的 target「${target}」不在候选里（模型自己造的 id），按 none 处理`)
      continue
    }
    out.push({
      index: idx,
      relation,
      target_ids: relation === 'none' ? [] : [target],
      reason: String(pickString(it, ['reason', 'why', '理由']) || '').slice(0, 200),
    })
  }
  return { relations: out, warnings }
}

/**
 * 主入口：召回 + 判决，返回 uid → 决策。
 *
 * **只读**：一个字节都不写库。
 */
export async function semanticReconcile(
  db: DB,
  rootId: string,
  nodes: MergeInputNode[],
  opts: SemReconcileOptions = {},
): Promise<SemReconcileResult> {
  const warnings: string[] = []
  const decisions = new Map<string, SemDecision>()
  const stats = { nodes: 0, recalled: 0, judged: 0 }
  const topK = opts.topK ?? 5
  const minScore = opts.minScore ?? 0.55
  const batchSize = opts.batchSize ?? 5

  const targets = flattenWithUid(nodes)
  stats.nodes = targets.length
  if (targets.length === 0) return { decisions, rejected: 0, warnings, stats }

  const subtree = opts.subtree ?? collectSubtree(db, rootId)
  if (subtree.length === 0) return { decisions, rejected: 0, warnings, stats }

  // —— 向量 ——
  let embed = opts.embed
  if (!embed) {
    const cfg = opts.embCfg ?? loadEmbeddingConfig()
    if (cfg.provider === 'mock' || !cfg.apiKey) {
      warnings.push('语义查重已跳过：未配置 embedding（EMBEDDING_PROVIDER / *_API_KEY）')
      return { decisions, rejected: 0, warnings, stats }
    }
    embed = (texts, role) =>
      embedTexts(
        cfg,
        texts,
        role ?? 'passage',
        (done, total) => opts.onProgress?.(`  ↳ 语义对回：向量化 ${done}/${total}`),
        // 拆批重试要留痕：它解释了「为什么这一次慢」以及「最后为什么降级」
        (msg) => warnings.push(msg),
      )
  }

  let oldVecs: number[][]
  let newVecs: number[][]
  try {
    // 库里节点当 passage、新材料当 query：nvidia 系列模型要靠 input_type 区分，混用会拉低区分度
    oldVecs = await embed(subtree.map((s) => vecText(s.title, s.content)), 'passage')
    newVecs = await embed(targets.map((t) => vecText(t.node.title, t.node.content)), 'query')
  } catch (err) {
    warnings.push(`语义查重已跳过：embedding 调用失败（${(err as Error).message.slice(0, 120)}）`)
    return { decisions, rejected: 0, warnings, stats }
  }
  if (oldVecs.length !== subtree.length || newVecs.length !== targets.length) {
    warnings.push('语义查重已跳过：embedding 返回条数与输入不一致')
    return { decisions, rejected: 0, warnings, stats }
  }

  const pool = subtree.map((s, i) => ({
    knowledge_id: s.knowledge_id,
    title: s.title,
    path: s.path,
    is_container: s.is_container,
    content: s.content,
    vec: oldVecs[i]!,
  }))

  const recalled: Array<{ index: number; node: MergeInputNode; uid: string; candidates: SemCandidate[] }> = []
  for (let i = 0; i < targets.length; i++) {
    const node = targets[i]!.node
    const vector = recallTopK(newVecs[i]!, pool, topK, minScore).map((c) => ({
      ...c,
      via: 'vector' as const,
    }))
    // 标题前后缀补召回（只补候选，不自动合并）：向量召不到的「长短标题同义」靠它兜
    const seen = new Set(vector.map((c) => c.knowledge_id))
    const label = mergeKey(node.title)
    const byTitle = pool
      .filter((p) => !seen.has(p.knowledge_id) && titlePrefixMatch(p.title, node.title))
      .map((p) => ({
        knowledge_id: p.knowledge_id,
        title: p.title,
        path: p.path,
        is_container: p.is_container,
        score: minScore,
        via: 'title' as const,
      }))
      // 标题长度最接近的优先（`流量控制` 更该先看 `流量控制与双工模式`，而不是更长的变体）
      .sort(
        (x, y) =>
          Math.abs(mergeKey(x.title).length - label.length) -
          Math.abs(mergeKey(y.title).length - label.length),
      )
      .slice(0, 2)
    const cands = [...vector, ...byTitle]
    if (cands.length === 0) continue
    // content 只留给 prompt 用，不参与对外结构
    const withText = cands.map((c) => ({ ...c, content: pool.find((p) => p.knowledge_id === c.knowledge_id)?.content ?? '' }))
    recalled.push({ index: recalled.length + 1, node, uid: targets[i]!.uid, candidates: withText })
  }
  stats.recalled = recalled.length
  if (recalled.length === 0) return { decisions, rejected: 0, warnings, stats }

  // —— 判决 ——
  const chat: ChatFn = opts.chat ?? chatDetailed
  const cfg = opts.cfg ?? loadConfig('CHAT')
  let rejected = 0
  for (let i = 0; i < recalled.length; i += batchSize) {
    const batch = recalled.slice(i, i + batchSize)
    opts.onProgress?.(`  ↳ 语义对回：判定 ${Math.min(i + batchSize, recalled.length)}/${recalled.length}`)
    let raw = ''
    /**
     * 端点偶尔不按格式回，而是吐一串数字（实测 `{"relations":[99]}`、`{"relations":[9575837732928164000]}`）——
     * 这不是判决，是模型走神。整批结论会因此丢失（5/14 批），所以要**带着纠正提示重问一次**，
     * 而不是当成「这批都是 none」。
     */
    const ask = async (nudge: boolean): Promise<string> => {
      const msgs: Array<{ role: 'system' | 'user'; content: string }> = [
        { role: 'system', content: SEMANTIC_SYSTEM_PROMPT },
        { role: 'user', content: buildSemanticPrompt(batch) },
      ]
      if (nudge) {
        msgs.push({
          role: 'user',
          content:
            '上一次的回答不是合法判决（没有 relations 条目，或条目里没有编号）。请**只输出**严格 JSON：' +
            '{"relations":[{"index":1,"relation":"same|part_of|contains|none","target":"kn_xxx","reason":"一句话"}]}。' +
            '每个输入编号都要有一条，不要输出任何解释、不要 markdown 代码块。',
        })
      }
      const r = await withTransientRetry(() => chat(cfg, msgs, { json: true, maxTokens: nudge ? 4096 : 2048 }), {
        onRetry: ({ attempt, kind }) => opts.onProgress?.(`  ↳ 语义判决重试（第 ${attempt} 次，${kind}）`),
      })
      return r.content ?? ''
    }
    let parsed: unknown
    try {
      raw = await ask(false)
      if (raw.trim()) {
        try {
          parsed = JSON.parse(repairJsonText(raw))
        } catch {
          parsed = undefined
        }
      }
      // 空正文 / 解析不出条目 → 认为模型走神，追问一次
      if (!raw.trim() || indexedItems(parsed).length === 0) {
        opts.onProgress?.(`  ↳ 语义判决 ${i / batchSize + 1} 批返回不合法，追问一次`)
        raw = await ask(true)
        try {
          parsed = raw.trim() ? JSON.parse(repairJsonText(raw)) : undefined
        } catch {
          parsed = undefined // 追问后仍不是 JSON → 走下面的「不是合法 JSON」告警，不算调用失败
        }
      }
    } catch (err) {
      const code = err instanceof LLMError ? err.code : 'SEMANTIC_FAILED'
      warnings.push(`语义判决第 ${i / batchSize + 1} 批失败（${code}）：${(err as Error).message.slice(0, 120)}`)
      continue
    }
    if (!raw.trim()) {
      warnings.push(`语义判决第 ${i / batchSize + 1} 批返回空内容，跳过`)
      continue
    }
    if (parsed === undefined) {
      warnings.push(`语义判决第 ${i / batchSize + 1} 批不是合法 JSON（前 80 字：${raw.slice(0, 80)}）`)
      continue
    }
    const v = validateRelations(parsed, batch)
    warnings.push(...v.warnings)
    stats.judged += batch.length
    const byIndex = new Map(batch.map((b) => [b.index, b]))
    for (const rel of v.relations) {
      const b = byIndex.get(rel.index)!
      if (rel.relation === 'none') {
        rejected++
        continue
      }
      decisions.set(b.uid, {
        relation: rel.relation,
        target_ids: rel.target_ids,
        reason: rel.reason,
      })
    }
  }

  // —— 拆分场景的程序化修正 ——
  // 库里一个合集节点被多个新节点判成 same（新材料把它拆成几项）：
  // 全部改判 part_of 挂进去，而不是让第一个覆盖、其余另建一份。
  //
  // **只统计「真·新增」的节点**：标题在库里已经存在的，多半会被结构匹配直接认领
  // （同父同名 / 跨层同名），它们本来就落不到 create，算进来只会把合集无谓地再包一层。
  // 实测：`链路管理` 与 `链路管理（Link Management）` 都被判到「数据链路层连接管理」，
  // 但前者结构上认领了库里的 `链路管理` 容器，真正要建的只有后者——
  // 不排除它，新建的原子点就会被挂到自己的同义节点底下（多出一层）。
  const poolKeys = new Set(pool.map((p) => mergeKey(p.title)))
  const nodeByUid = new Map(targets.map((t) => [t.uid, t.node]))
  const byTarget = new Map<string, string[]>()
  for (const [uid, d] of decisions) {
    if (d.relation !== 'same') continue
    const node = nodeByUid.get(uid)
    if (node && poolKeys.has(mergeKey(node.title))) continue
    const t = d.target_ids[0]!
    const list = byTarget.get(t)
    if (list) list.push(uid)
    else byTarget.set(t, [uid])
  }

  /** uid → 祖先 uid 集合。用来区分「一行拆成几项」和「整棵子树多层都指向同一个点」。 */
  const ancestors = new Map<string, Set<string>>()
  const markAncestors = (list: MergeInputNode[], chain: string[]): void => {
    for (const n of list) {
      if (!n.uid) continue
      ancestors.set(n.uid, new Set(chain))
      markAncestors(n.children ?? [], [...chain, n.uid])
    }
  }
  markAncestors(nodes, [])

  for (const [target, uids] of byTarget) {
    if (uids.length < 2) continue
    /**
     * 只有**彼此平级**的几个新节点才算「库里一个合集被拆成几项」。
     *
     * 如果同组里 A 是 B 的祖先，那不是一个合集被拆开，而是整棵子树的**好几层**都被
     * 判到了同一个库节点上（实测：「局域网」/「局域网的基本概念和体系结构」/
     * 「局域网技术要素与介质访问控制」三层全判到「局域网技术」）。全转 `part_of`
     * 会把三层压成一层，长出 `局域网技术 / 局域网 / 局域网的基本概念…` 这种重复路径。
     * 只让最顶层那个去认领（`same` 原样保留，走改挂/改名），子层照常新建。
     */
    const roots = uids.filter((u) => !uids.some((o) => o !== u && ancestors.get(u)?.has(o)))
    if (roots.length < 2) continue
    for (const uid of roots) {
      decisions.set(uid, {
        relation: 'part_of',
        target_ids: [target],
        reason: `库里该节点被 ${roots.length} 个新节点同时判为同一知识，按粒度拆分处理：挂进库里节点，不另建同层副本`,
      })
    }
  }

  return { decisions, rejected, warnings, stats }
}

/** 展开整棵树，给每个节点保证一个 uid（buildKnowledgeTree 已生成；外部构造的节点在这里补） */
export function flattenWithUid(nodes: MergeInputNode[]): Array<{ node: MergeInputNode; uid: string }> {
  const out: Array<{ node: MergeInputNode; uid: string }> = []
  let seq = 0
  const walk = (list: MergeInputNode[]): void => {
    for (const n of list) {
      seq++
      const uid = n.uid ?? `n${seq}`
      if (!n.uid) n.uid = uid
      out.push({ node: n, uid })
      if (n.children?.length) walk(n.children)
    }
  }
  walk(nodes)
  return out
}
