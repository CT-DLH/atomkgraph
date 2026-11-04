// 草稿节点定位 + 落库 + 回滚（R49）。
//
// 分工（这是这套流程的核心约定）：
//   LLM  → 「选哪个 id、做什么动作」——语义问题，规则判不准
//   代码 → 「id 存在吗、会不会挂到自己后代、同一旧节点被两条草稿抢了吗、
//           正文会不会缩水」——这些是**不变量**，LLM 不保证，坏了就是丢数据
//
// 定位刻意走「先检索、再看邻居」两步（照人手写笔记的做法）：
// 一次性把整棵树喂进去，节点一多就既喂不下也判不准；先搜出 5 个候选、
// 再看候选的孩子，比看全树便宜而且更准。

import type {
  ApplyBatch,
  DraftContentPolicy,
  DraftNode,
  DraftNodeAction,
  DraftNodeEvidence,
  Knowledge,
  KnowledgeType,
} from '@atomkgraph/shared'
import type { LLMConfig } from '../llm/client.js'
import { chatDetailed, loadConfig } from '../llm/client.js'
import { repairJsonText } from '../llm/json-repair.js'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { RelationRepository } from '../repositories/relation-repo.js'
import { DraftRepository } from '../repositories/draft-repo.js'
import { DraftNodeRepository } from '../repositories/draft-node-repo.js'
import { ApplyBatchRepository } from '../repositories/apply-batch-repo.js'
import { KnowledgeService } from './knowledge-service.js'
import { mergeKey } from '../ingest/knowledge-merge.js'
import {
  countOccurrences,
  findMentions,
  validatePatch,
  type ConsistencyPatch,
  type MentionCandidate,
  type MentionHit,
  type RejectReason,
} from '../ingest/consistency.js'
import type { ChatFn } from '../ingest/extract.js'

/** 检索命中的一条（和 SearchHit 同形，只留定位要用的字段）。 */
export interface LocateHit {
  knowledge_id: string
  title: string
  score?: number
  breadcrumb?: string[]
}

/** 定位依赖（都可注入，便于单测和降级）。 */
export interface LocateDeps {
  /** 语义检索。省略 = 只按标题字面找（没配 embedding 时的降级路径）。 */
  search?: (query: string, limit: number) => Promise<LocateHit[]>
  /** 看某节点下的直接子节点。省略 = 直接从库里取。 */
  neighborhood?: (id: string) => Array<{ knowledge_id: string; title: string }>
  chat?: ChatFn
  cfg?: LLMConfig
  /** 每条候选最多带几个检索命中给模型看 */
  topK?: number
  /** 命中后要探查几个候选的邻居 */
  probe?: number
  concurrency?: number
  onProgress?: (msg: string) => void
}

export interface LocateResult {
  total: number
  located: number
  /** 只统计定位会产出的四种动作；merge/rename/reparent 是体检修复的动作，不在这儿出现 */
  counts: Record<Extract<DraftNodeAction, 'create' | 'update' | 'link' | 'skip'>, number>
  warnings: string[]
}

/** 落库统计。 */
export interface DraftApplyResult {
  batch: ApplyBatch
  created: string[]
  updated: string[]
  /** link 动作里真正连上的边数（之前是「想做没做」，现在 relation 已接入） */
  linked: number
  skipped: number
}

/** 一致性检查（R51）的结果：默认只报告，`apply` 才动库。 */
export interface ConsistencyResult {
  /** 只在 apply 时非空；回滚用这个 batch_id */
  batch: ApplyBatch | null
  /** 本批新建里还在的节点数 */
  scanned: number
  /** 找到多少处「提到但没指向」 */
  mentions: number
  proposals: ConsistencyPatch[]
  rejected: RejectReason[]
  /** 实际写入的改动数 */
  applied: number
  /**
   * 过了校验、但写库那一刻 old 已不再只命中一次的那些提议。
   *
   * 不记下来就是一条静默路径：报告写着「建议改 2 处」，实际一处没写，
   * 人也看不出到底写没写。
   */
  writeSkipped: RejectReason[]
}

const MAX_CONTENT_FOR_PROMPT = 400

const EXTRACT_SYSTEM = `把这份材料整理成若干条**独立可复习的知识点**。

每条给两个字段：

- "title"：具体名词短语，20 字以内。要能让人只看标题就知道这条讲什么。
  **不要**用「概述」「简介」「小结」「特点」这种空壳词，也不要把节号写进标题。
- "content"：Markdown 正文，200-600 字。保留公式、编号、表格。
  原文里用 ==…== 标出的挖空保持原样，不要补全。

粒度要求：
- 一条只讲**一件事**。把「分页式」和「分段式」拆成两条，不要合成「几种存储管理方式」。
- 但也不要碎：「分页式的定义」「分页式的优点」「分页式的缺点」应该是一条。
- 材料里的例题、习题不要拆成知识点，跳过。

只输出 JSON：{"items":[{"title":"…","content":"…"}]}`

/** 按段落边界把长材料切块（不切断代码块/表格行）。 */
export function splitByLength(text: string, size: number): string[] {
  const src = (text ?? '').trim()
  if (!src) return []
  if (src.length <= size) return [src]
  const paras = src.split(/\n{2,}/)
  const out: string[] = []
  let buf = ''
  for (const p of paras) {
    if (buf && buf.length + p.length + 2 > size) {
      out.push(buf)
      buf = ''
    }
    // 单段本身就超长：硬切，但尽量在句号处断
    if (p.length > size) {
      let rest = p
      while (rest.length > size) {
        // 从 size-1 往前找句号：`lastIndexOf('。', size)` 会返回 size 本身，
        // 再 +1 就切出 size+1 个字符（实测 801）
        const cut = rest.lastIndexOf('。', size - 1)
        const at = cut > size * 0.5 ? cut + 1 : size
        out.push(rest.slice(0, at))
        rest = rest.slice(at)
      }
      if (rest) buf = buf ? `${buf}\n\n${rest}` : rest
      continue
    }
    buf = buf ? `${buf}\n\n${p}` : p
  }
  if (buf) out.push(buf)
  return out
}

const LOCATE_SYSTEM = `你要把一批**新整理出来的知识点**放进一个已有的知识图谱里。

对每一条候选，判断它属于哪种情况：

- "create"：库里没有能覆盖这个考点的节点 → 新建。**必须给 parent_id**，从候选清单里挑最合适的一个当父节点。
- "link"：这条候选讲的是**另一个独立概念**（内容没有被 target 覆盖），但它在层级上不该挂在现有节点下，
   而应该和某个已存在的节点建立横向关联 → 同样会新建节点，并额外和 target_id 连一条 related 边。
- "update"：库里有对应节点且就是同一个概念，但内容需要补充或修正 → 给 target_id，并说明正文怎么处理：
    "replace" 整段替换（新内容更准更全）
    "append"  在原文末尾追加（原文不能删，只是缺了这部分）
    "merge"   两边各有独家内容，需要合并（把你的合并结果写进 merged_content）
- "skip"：库里已有节点**完整覆盖**了这个考点，不需要任何动作

判断顺序：先看有没有内容高度重合的节点，再看它的子节点是否已经涵盖这个考点。

铁律：
1. 只能从给你的清单里选 knowledge_id，不要编造。清单里没有合适的父节点就选清单里最接近的那一层。
2. **宁可 create，也不要错配**。挂错父节点会让这个知识点出现在错误的复习路径上，比多建一个节点难修得多。
3. 只有当你确认「库里这段内容和候选讲的是同一件事」时才用 update/link/skip；只是话题相近不算。

只输出 JSON，形如：
{"items":[{"index":1,"action":"create","parent_id":"kn_xxx","content_policy":"skip","reason":"一句话"}]}`

const CONSISTENCY_SYSTEM = `知识图谱里**刚加了一个新节点**。现在要回头检查：旧节点的正文里有没有
提到它、但没说清是**哪一个**的地方。

对每一处，判断要不要改：

- 需要改：旧正文只是笼统提了一句（如「与后面的非连续分配相对」「详见后文」），
  现在这个节点已经存在了，应该改成指名到它（把节点标题写进去）。
- 不需要改：旧正文本来就讲清楚了 / 那句提法和这个新节点不是一回事 / 改了反而破坏句子。

铁律：

1. "old" 必须**逐字照抄**给你的「所在句子」里的一段原文，一个字都不能改（包括标点和空格）。
   不要总结、不要润色、不要顺手重排这句话——抄错一个字就替换不上，会被丢弃。
2. "next" 是替换后的整段文字。保留 old 原有的信息，只把指代补清楚。
   不要把话说得更短，也不要顺手修正里面的其他内容。
3. "index" 对应我给你的句子编号。

只输出 JSON：{"items":[{"index":1,"old":"…","next":"…","reason":"一句话"}]}
一个都不用改就输出 {"items":[]}`

function clip(s: string, n: number): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

function asAction(v: unknown): DraftNodeAction | null {
  const s = String(v ?? '')
  return s === 'create' || s === 'update' || s === 'link' || s === 'skip' ? s : null
}

function asPolicy(v: unknown): DraftContentPolicy {
  const s = String(v ?? '')
  return s === 'replace' || s === 'append' || s === 'merge' ? s : 'skip'
}

export class DraftLocateService {
  private nodes: DraftNodeRepository
  private batches: ApplyBatchRepository
  private knowledge: KnowledgeRepository
  private relations: RelationRepository
  private svc: KnowledgeService
  private drafts: DraftRepository

  constructor(private db: DB) {
    this.nodes = new DraftNodeRepository(db)
    this.batches = new ApplyBatchRepository(db)
    this.knowledge = new KnowledgeRepository(db)
    this.relations = new RelationRepository(db)
    this.svc = new KnowledgeService(db)
    this.drafts = new DraftRepository(db)
  }

  // ---- 拆候选 ----

  /**
   * 把草稿材料整理成候选节点，写进 draft_node（status=pending）。
   *
   * 只做拆分，不做定位：拆分看的是**材料本身**（怎么切才是一条可复习的知识点），
   * 定位看的是**库里已有什么**。混在一次调用里，模型会一边切一边猜库里有没有，
   * 切出来的粒度就跟着库里现状漂移了。
   */
  async extract(
    draftId: string,
    opts: { chat?: ChatFn; cfg?: LLMConfig; chunkSize?: number; onProgress?: (m: string) => void } = {},
  ): Promise<DraftNode[]> {
    const draft = this.drafts.findById(draftId)
    if (!draft) throw new Error('草稿不存在')
    const chat = opts.chat ?? chatDetailed
    const cfg = opts.cfg ?? loadConfig('CHAT')
    const size = Math.max(800, opts.chunkSize ?? 3500)
    const chunks = splitByLength(draft.content, size)
    const chatFn = chat
    const seen = new Map<string, { title: string; content: string }>()

    for (const [i, chunk] of chunks.entries()) {
      opts.onProgress?.(`拆分 ${i + 1}/${chunks.length}`)
      const r = await chatFn(
        cfg,
        [
          { role: 'system', content: EXTRACT_SYSTEM },
          { role: 'user', content: chunk },
        ],
        { json: true, maxTokens: 3000 },
      )
      let parsed: unknown
      try {
        parsed = JSON.parse(repairJsonText(r.content ?? ''))
      } catch {
        throw new Error(`拆分返回的不是合法 JSON：${clip(r.content ?? '', 100)}`)
      }
      for (const it of ((parsed as { items?: unknown[] })?.items ?? []) as Array<Record<string, unknown>>) {
        const title = String(it.title ?? '').trim()
        const content = String(it.content ?? '').trim()
        if (!title) continue
        const key = mergeKey(title)
        const prev = seen.get(key)
        // 分块边界会把一条知识点切两半：同标题合并，留更长的那份
        if (!prev || content.length > prev.content.length) seen.set(key, { title, content })
      }
    }

    const items = [...seen.values()]
    if (items.length === 0) return []
    // 重跑拆分：只清还没定位的，已定位/已落库的不动
    this.nodes.deletePending(draftId)
    return this.nodes.createMany(draftId, items)
  }

  // ---- 定位 ----

  /** 对草稿里还没定位的候选逐条定位（写入 draft_node，不碰 knowledge 表）。 */
  async locate(draftId: string, opts: LocateDeps = {}): Promise<LocateResult> {
    const pending = this.nodes.findByDraft(draftId, 'pending')
    const counts: LocateResult['counts'] = { create: 0, update: 0, link: 0, skip: 0 }
    const warnings: string[] = []
    if (pending.length === 0) return { total: 0, located: 0, counts, warnings }

    const topK = opts.topK ?? 6
    const probe = opts.probe ?? 2
    const limit = Math.max(1, opts.concurrency ?? 3)
    const chat = opts.chat ?? chatDetailed
    const cfg = opts.cfg ?? loadConfig('CHAT')
    let cursor = 0
    let located = 0

    const worker = async (): Promise<void> => {
      for (;;) {
        const i = cursor++
        const node = pending[i]
        if (!node) return
        try {
          const evidence: DraftNodeEvidence = { model: cfg.model }
          // 1) 先搜：标题 + 正文前 120 字（只给标题会漏掉「换了个说法」的节点）
          const query = `${node.title} ${clip(node.content, 120)}`
          const hits = opts.search
            ? await opts.search(query, topK)
            : this.fallbackSearch(query, topK)
          evidence.hits = hits.map((h) => ({
            knowledge_id: h.knowledge_id,
            title: h.title,
            ...(h.score !== undefined ? { score: h.score } : {}),
            ...(h.breadcrumb ? { breadcrumb: h.breadcrumb } : {}),
          }))
          // 2) 再看邻居：候选自己的孩子是谁，能看出「这个考点是不是已经在里面了」
          const neighborhoods: Record<string, string[]> = {}
          for (const h of hits.slice(0, probe)) {
            const kids = (opts.neighborhood ?? ((id: string) => this.childTitles(id)))(h.knowledge_id)
            neighborhoods[h.knowledge_id] = kids.map((k) => k.title)
          }
          evidence.neighborhoods = neighborhoods

          // 3) 交给模型判定
          const verdict = await this.judge(node, hits, neighborhoods, chat, cfg)
          this.nodes.update(node.node_id, {
            action: verdict.action,
            target_id: verdict.target_id,
            parent_id: verdict.parent_id,
            content_policy: verdict.content_policy,
            reason: verdict.reason,
            status: 'located',
            evidence,
          })
          // 定位只会产出 create/update/link/skip；撞上体检修复的三个动作说明判定串了，
          // 不能静默丢进未命中的键里，留条 warning 才好查。
          if (
            verdict.action === 'create' ||
            verdict.action === 'update' ||
            verdict.action === 'link' ||
            verdict.action === 'skip'
          ) {
            counts[verdict.action]++
          } else {
            warnings.push(`${node.title}：定位给出了非定位动作 ${verdict.action}，按 create 计`)
            counts.create++
          }
          located++
        } catch (e) {
          warnings.push(`${node.title}：${(e as Error).message}`)
        }
        opts.onProgress?.(`定位 ${Math.min(located + warnings.length, pending.length)}/${pending.length}`)
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, pending.length) }, worker))
    return { total: pending.length, located, counts, warnings }
  }

  /** 没配 embedding 时的降级：按标题做字面包含（不求准，只求别把候选清单空着）。 */
  private fallbackSearch(query: string, limit: number): LocateHit[] {
    const words = query
      .split(/[\s，。、；：（）()]+/)
      .map((w) => w.trim())
      .filter((w) => w.length >= 2)
      .slice(0, 6)
    if (words.length === 0) return []
    const clauses = words.map(() => 'title LIKE ?').join(' OR ')
    const rows = this.db
      .prepare(`SELECT knowledge_id, title FROM knowledge WHERE deleted_at IS NULL AND (${clauses}) LIMIT ?`)
      .all(...words.map((w) => `%${w}%`), limit) as Array<{ knowledge_id: string; title: string }>
    return rows.map((r) => ({ knowledge_id: r.knowledge_id, title: r.title }))
  }

  private childTitles(id: string): Array<{ knowledge_id: string; title: string }> {
    return this.knowledge.findChildren(id).map((k) => ({ knowledge_id: k.knowledge_id, title: k.title }))
  }

  private async judge(
    node: DraftNode,
    hits: LocateHit[],
    neighborhoods: Record<string, string[]>,
    chat: ChatFn,
    cfg: LLMConfig,
  ): Promise<{
    action: DraftNodeAction
    target_id: string | null
    parent_id: string | null
    content_policy: DraftContentPolicy
    reason: string
  }> {
    const ids = new Set(hits.map((h) => h.knowledge_id))
    const cand = hits
      .map((h, i) => {
        const path = h.breadcrumb?.length ? `　路径：${h.breadcrumb.join(' › ')}` : ''
        const kids = neighborhoods[h.knowledge_id]
        const kidLine = kids?.length ? `　子节点：${kids.slice(0, 8).join('、')}` : ''
        return `${i + 1}. ${h.knowledge_id}｜${h.title}${path}${kidLine}`
      })
      .join('\n')
    const user = [
      `候选知识点：\n标题：${node.title}\n正文：${clip(node.content, MAX_CONTENT_FOR_PROMPT)}`,
      cand ? `库里的候选（只能从这里选 id）：\n${cand}` : '库里没有检索到候选。',
      '请判断这条候选该 create / update / link / skip，只输出 JSON。',
    ].join('\n\n')

    const r = await chat(cfg, [
      { role: 'system', content: LOCATE_SYSTEM },
      { role: 'user', content: user },
    ], { json: true, maxTokens: 800 })

    let parsed: unknown
    try {
      parsed = JSON.parse(repairJsonText(r.content ?? ''))
    } catch {
      throw new Error(`定位返回的不是合法 JSON：${clip(r.content ?? '', 80)}`)
    }
    const one = (parsed as { items?: unknown[] })?.items?.[0] ?? parsed
    const o = (one ?? {}) as Record<string, unknown>
    let action = asAction(o.action) ?? 'create'
    let target = typeof o.target_id === 'string' ? o.target_id : null
    let parent = typeof o.parent_id === 'string' ? o.parent_id : null

    // 校验 1：id 必须来自候选清单（模型编 id 是最常见的失败模式）
    //
    // 降级必须**留痕**：不然会出现「理由写着『已有节点完整覆盖』、动作却是 create」
    // 这种自相矛盾的记录，事后分不清是模型判错还是代码把它的选择拦掉了。
    let downgraded = ''
    if (action === 'update' || action === 'link' || action === 'skip') {
      if (!target || !ids.has(target)) {
        downgraded = target
          ? `（模型给的 ${target} 不在候选清单，已改为新建）`
          : '（模型没给目标 id，已改为新建）'
        action = 'create'
        target = null
      }
    }
    if (action === 'create') target = null
    // create / link 都会建节点，父节点的两条校验对两者都成立
    if (action === 'create' || action === 'link') {
      // 校验 2：父节点必须存在且未删
      if (parent && !this.knowledge.findById(parent)) parent = null
      // 校验 3：父节点不能和目标相同（新建节点尚无 id，这里防模型把 target 误填进来）
      if (parent && parent === target) parent = null
    }

    return {
      action,
      target_id: target,
      parent_id: action === 'create' || action === 'link' ? parent : null,
      content_policy: action === 'update' ? asPolicy(o.content_policy) : 'skip',
      reason: clip(`${String(o.reason ?? '')}${downgraded}`, 200),
    }
  }

  // ---- 落库 ----

  /**
   * 把已定位的候选写进知识库，一个批次一个 batch_id。
   *
   * `dryRun` 只算不写：返回和真实执行完全一致的动作清单，但一个字节不改。
   */
  apply(
    draftId: string,
    opts: { dryRun?: boolean; source?: string; note?: string } = {},
  ): DraftApplyResult {
    const nodes = this.nodes.findByDraft(draftId, 'located')
    const dryRun = opts.dryRun === true
    const batch = dryRun
      ? {
          batch_id: '(dry-run)',
          draft_id: draftId,
          source: opts.source ?? 'draft',
          note: opts.note ?? '',
          stats: {},
          rolled_back_at: null,
          create_time: '',
        }
      : this.batches.create({
          draft_id: draftId,
          source: opts.source ?? 'draft',
          note: opts.note ?? '',
        })

    const created: string[] = []
    const updated: string[] = []
    let linked = 0
    let skipped = 0
    /** 同一批里一个旧节点只许被认领一次（两条候选都指向它是模型判重出了偏差）。 */
    const claimed = new Set<string>()

    const run = this.db.transaction(() => {
      for (const n of nodes) {
        if (n.action === 'skip') {
          skipped++
          if (!dryRun) this.nodes.update(n.node_id, { status: 'applied' })
          continue
        }
        // create / link 都会新建节点（link 只是额外再连一条边）。
        // link 曾经「只记账不记账执行」，那种半成品状态比不做更糟：
        // 报告里看着像处理过了，实际库里什么都没有。
        if (n.action === 'create' || n.action === 'link') {
          const parentId = n.parent_id && this.knowledge.findById(n.parent_id) ? n.parent_id : null
          // dry-run **绝不能真建**：建了又不记账，回滚时找不到它，数据就永久残留了
          if (dryRun) {
            created.push('(dry-run)')
            if (n.action === 'link') linked++
            continue
          }
          const k = this.svc.create({
            title: n.title,
            content: n.content,
            ...(parentId ? { parent_id: parentId } : {}),
            knowledge_type: 'fact' as KnowledgeType,
            source: 'import',
          })
          created.push(k.knowledge_id)
          const after: Record<string, unknown> = { title: k.title, parent_id: k.parent_id }
          if (n.action === 'link' && n.target_id && n.target_id !== k.knowledge_id) {
            const target = this.knowledge.findById(n.target_id)
            if (target) {
              // 幂等（同向同类型已存在就返回既有边）：重跑不会攒出一堆重复边
              const rel = this.relations.createWithStatus({
                source_id: k.knowledge_id,
                target_id: n.target_id,
                relation_type: 'related',
                source: 'ai',
              })
              after.relation_id = rel.relation.relation_id
              linked++
            }
          }
          this.batches.addItem(batch.batch_id, {
            action: n.action,
            knowledge_id: k.knowledge_id,
            before: {},
            after,
          })
          this.nodes.update(n.node_id, { status: 'applied' })
          continue
        }
        // update
        const targetId = n.target_id
        const cur: Knowledge | null = targetId ? this.knowledge.findById(targetId) : null
        if (!cur || claimed.has(cur.knowledge_id)) {
          skipped++
          if (!dryRun) this.nodes.update(n.node_id, { status: 'rejected', reason: `${n.reason}（目标不存在或已被本批占用）` })
          continue
        }
        claimed.add(cur.knowledge_id)
        const nextContent = mergeContent(cur.content, n.content, n.content_policy)
        if (nextContent === cur.content) {
          skipped++
          if (!dryRun) this.nodes.update(n.node_id, { status: 'applied' })
          continue
        }
        if (!dryRun) {
          const before = this.snapshot(cur)
          this.svc.update(cur.knowledge_id, { content: nextContent })
          updated.push(cur.knowledge_id)
          this.batches.addItem(batch.batch_id, {
            action: 'update',
            knowledge_id: cur.knowledge_id,
            before,
            after: { content: nextContent },
          })
          this.nodes.update(n.node_id, { status: 'applied' })
        } else {
          updated.push(cur.knowledge_id)
        }
      }
      if (!dryRun) {
        this.batches.setStats(batch.batch_id, {
          created: created.length,
          updated: updated.length,
          linked,
          skipped,
        })
      }
    })
    run()
    return { batch: this.batches.findById(batch.batch_id) ?? batch, created, updated, linked, skipped }
  }

  /**
   * 建完新节点之后回头修旧节点里的指代（R51，对应人工流程的最后一步）。
   *
   * 人工的做法是：新建「非连续分配管理方式」之后，把「连续分配管理方式」正文里的
   * 「与后面的非连续分配（分页/分段）相对」改成指向**具体哪个节点**
   * ——不补这一步，图谱里全是「提到了但没指向」的悬空指代。
   *
   * 默认**只报告**：LLM 提议、代码校验，一条都不写。确认后加 `apply: true`。
   */
  async consistency(
    batchId: string,
    opts: {
      chat?: ChatFn
      cfg?: LLMConfig
      apply?: boolean
      limit?: number
      onProgress?: (m: string) => void
    } = {},
  ): Promise<ConsistencyResult> {
    const batch = this.batches.findById(batchId)
    if (!batch) throw new Error(`批次不存在：${batchId}`)
    const items = this.batches.findItems(batchId)
    const newIds = items
      .filter((i) => i.action === 'create' || i.action === 'link')
      .map((i) => i.knowledge_id)
    const empty: ConsistencyResult = {
      batch: null,
      scanned: 0,
      mentions: 0,
      proposals: [],
      rejected: [],
      writeSkipped: [],
      applied: 0,
    }
    if (newIds.length === 0) return empty

    const exclude = new Set(newIds)
    const rows: MentionCandidate[] = this.knowledge
      .findAll()
      .map((k) => ({
        knowledge_id: k.knowledge_id,
        title: k.title,
        content: k.content ?? '',
        parent_id: k.parent_id,
      }))
    const byId = new Map(rows.map((r) => [r.knowledge_id, r]))

    const chat = opts.chat ?? chatDetailed
    const cfg = opts.cfg ?? loadConfig('CHAT')
    const proposals: ConsistencyPatch[] = []
    const rejected: RejectReason[] = []
    let scanned = 0
    let mentions = 0

    const work: Array<{ id: string; title: string; hits: MentionHit[] }> = []
    for (const id of newIds) {
      const node = this.knowledge.findById(id)
      if (!node) continue
      scanned++
      const hits = findMentions(rows, { knowledge_id: id, title: node.title }, { exclude })
      if (hits.length === 0) continue
      mentions += hits.length
      work.push({ id, title: node.title, hits })
    }

    for (const [wi, w] of work.entries()) {
      opts.onProgress?.(`核对指代 ${wi + 1}/${work.length}`)
      const user = [
        `刚建好的新节点：「${w.title}」（id ${w.id}）`,
        '下面列出库里**提到了它的说法**的旧节点及所在句子：',
        w.hits
          .map(
            (h, i) =>
              `${i + 1}. [${h.knowledge_id}] 《${h.title}》\n   提到时的写法：${h.matched}\n   所在句子：${h.sentence}`,
          )
          .join('\n'),
        '请判断哪些句话需要改成指到这个新节点，只输出 JSON。',
      ].join('\n\n')
      let parsed: unknown
      try {
        const r = await chat(
          cfg,
          [
            { role: 'system', content: CONSISTENCY_SYSTEM },
            { role: 'user', content: user },
          ],
          { json: true, maxTokens: 1500 },
        )
        parsed = JSON.parse(repairJsonText(r.content ?? ''))
      } catch (e) {
        rejected.push({
          knowledge_id: w.hits[0]?.knowledge_id ?? '',
          title: w.title,
          reason: `模型返回不可用：${clip((e as Error).message, 80)}`,
        })
        continue
      }
      const list = (((parsed as { items?: unknown[] })?.items ?? []) as Array<Record<string, unknown>>)
      if (list.length === 0) {
        // 什么都没给，必须说一声。否则「建议 0 条」和「模型压根没按格式回」看起来一模一样
        const rawText = JSON.stringify(parsed)
        if (!rawText.includes('items')) {
          rejected.push({ knowledge_id: '', title: w.title, reason: `模型没按格式回（${clip(rawText, 80)}）` })
        }
      }
      for (const raw of list) {
        const idx = Number(raw.index) - 1
        const hit = w.hits[idx]
        if (!hit) {
          rejected.push({ knowledge_id: '', title: w.title, reason: `序号 ${raw.index} 不在给出的句子清单里` })
          continue
        }
        const p: ConsistencyPatch = {
          knowledge_id: hit.knowledge_id,
          title: hit.title,
          new_node_id: w.id,
          new_title: w.title,
          old: String(raw.old ?? ''),
          next: String(raw.next ?? ''),
          reason: clip(String(raw.reason ?? ''), 120),
        }
        const row = byId.get(hit.knowledge_id)
        const bad = row
          ? validatePatch(p, row, { sentence: hit.sentence, content: row.content })
          : '节点已不存在'
        if (bad) rejected.push({ knowledge_id: hit.knowledge_id, title: hit.title, reason: bad })
        else proposals.push(p)
      }
    }

    if (!opts.apply) {
      return { batch: null, scanned, mentions, proposals, rejected, writeSkipped: [], applied: 0 }
    }

    const out = this.batches.create({
      draft_id: batch.draft_id,
      source: 'consistency',
      note: `由批次 ${batchId} 的一致性检查生成`,
    })
    let applied = 0
    const writeSkipped: RejectReason[] = []
    const run = this.db.transaction(() => {
      for (const p of proposals) {
        const cur = this.knowledge.findById(p.knowledge_id)
        if (!cur) {
          writeSkipped.push({ knowledge_id: p.knowledge_id, title: p.title, reason: '写库时节点已不存在' })
          continue
        }
        const n = countOccurrences(cur.content ?? '', p.old)
        if (n !== 1) {
          writeSkipped.push({
            knowledge_id: p.knowledge_id,
            title: p.title,
            reason: `写库时 old 命中 ${n} 次（校验之后正文又变了？）`,
          })
          continue
        }
        const before = this.snapshot(cur)
        const nextContent = (cur.content ?? '').replace(p.old, p.next)
        this.svc.update(cur.knowledge_id, { content: nextContent })
        this.batches.addItem(out.batch_id, {
          action: 'update',
          knowledge_id: cur.knowledge_id,
          before,
          after: { content: nextContent },
        })
        applied++
      }
      this.batches.setStats(out.batch_id, { applied, rejected: rejected.length, mentions })
    })
    run()
    return {
      batch: this.batches.findById(out.batch_id),
      scanned,
      mentions,
      proposals,
      rejected,
      writeSkipped,
      applied,
    }
  }

  private snapshot(k: Knowledge): Record<string, unknown> {
    return {
      title: k.title,
      content: k.content,
      parent_id: k.parent_id,
      knowledge_type: k.knowledge_type,
      difficulty: k.difficulty,
      weight: k.weight,
      tag_ids: k.tag_ids,
    }
  }

  // ---- 回滚 ----

  /**
   * 整批撤销：按明细**逆序**执行。
   *
   * - create → 软删（子节点上提，复用 remove 的既有语义）
   * - update → 用 before 快照原样还原
   *
   * 不依赖 `edit_count` 和 revision 链：批次表记的是「这次操作动了什么」，
   * 就算中间有人手改过，回滚也只还原本批动过的字段（宁可少还原，不可多还原）。
   */
  rollback(batchId: string, opts: { dryRun?: boolean } = {}): {
    batch: ApplyBatch | null
    deleted: string[]
    restored: string[]
    missing: string[]
  } {
    const batch = this.batches.findById(batchId)
    if (!batch) return { batch: null, deleted: [], restored: [], missing: [] }
    // 回滚是「按做的时候的逆序精确还原」，不同来源的批次语义不同，交叉回滚就是乱改数据
    if (batch.source === 'repair') {
      throw new Error(`批次 ${batchId} 来自体检修复（repair），请用 kg-repair rollback`)
    }
    if (batch.rolled_back_at) {
      throw new Error(`批次 ${batchId} 已于 ${batch.rolled_back_at} 回滚过，不重复执行`)
    }
    const items = this.batches.findItems(batchId)
    const deleted: string[] = []
    const restored: string[] = []
    const missing: string[] = []
    const dryRun = opts.dryRun === true

    const run = this.db.transaction(() => {
      for (const it of items) {
        const cur = this.knowledge.findById(it.knowledge_id)
        if (!cur) {
          missing.push(it.knowledge_id)
          continue
        }
        if (it.action === 'create' || it.action === 'link') {
          // link 先拆边再删节点：留着指向已删节点的边，面板 JOIN 过滤后就变成查不到的悬空边
          const relId = (it.after as Record<string, unknown>)?.relation_id
          if (typeof relId === 'string' && !dryRun) this.relations.delete(relId)
          if (!dryRun) this.svc.remove(it.knowledge_id, {})
          deleted.push(it.knowledge_id)
        } else if (it.action === 'update') {
          const b = it.before as Record<string, unknown>
          const patch: Record<string, unknown> = {}
          if (typeof b.content === 'string') patch.content = b.content
          if (typeof b.title === 'string') patch.title = b.title
          if (typeof b.parent_id === 'string' || b.parent_id === null) patch.parent_id = b.parent_id
          if (Object.keys(patch).length > 0 && !dryRun) {
            this.svc.update(it.knowledge_id, patch)
          }
          restored.push(it.knowledge_id)
        } else {
          // skip 是空操作；除此之外的动作（含 repair 的三种）这里不认，
          // 静默跳过等于「报告说回滚了、其实什么都没做」。
          if (it.action !== 'skip') {
            throw new Error(`回滚中止：批次 ${batchId} 含本服务不认识的动作 ${it.action}`)
          }
        }
      }
      if (!dryRun) this.batches.markRolledBack(batchId)
    })
    run()
    return { batch: this.batches.findById(batchId), deleted, restored, missing }
  }
}

/**
 * 按策略合成新正文。
 *
 * `replace` 也挡一道「不缩水」：库里正文 800 字、模型给 200 字，
 * 那是模型漏抄了，不是「更精炼」——覆盖下去就再也找不回来（只剩版本历史）。
 */
export function mergeContent(oldC: string, newC: string, policy: DraftContentPolicy): string {
  const a = (oldC ?? '').trim()
  const b = (newC ?? '').trim()
  if (!b) return a
  if (policy === 'skip') return a
  if (policy === 'append') {
    if (!a) return b
    if (a.includes(b)) return a
    return `${a}\n\n${b}`
  }
  // replace / merge 共用：新内容明显更短就保留旧的
  if (a && b.length < a.length * 0.5) return a
  return b
}
