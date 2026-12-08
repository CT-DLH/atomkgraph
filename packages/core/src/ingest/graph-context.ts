// L2 图谱上下文包（P0：一次构建，全程复用）。
//
// 以前同一棵子树在一次录入里被读三遍、拼三遍 prompt：
//   · unified.ts::collectExistingNodes  → 标题对齐的对照表
//   · semantic-match.ts::collectSubtree → 语义召回的候选池
//   · KnowledgeMerger.plan             → 结构匹配（同父同名 / 容器签名）
// 而且**抽取阶段什么都看不到**：sectionSystemPrompt 只拿到本节正文与规范，
// 模型不知道库里已经有「3.1.1 帧结构」，于是照常新建，再靠事后对回补救。
//
// 这里把「挂载点子树」一次读进内存，编成稳定编号，做成三层视图：
//   ① 骨架：编号 + 缩进 + 容器标记，不含正文 → 注入抽取 prompt（省得模型凭空猜）
//   ② 详情：按编号展开标题 / 路径 / 正文摘要 → 对齐与语义判决按需取
//   ③ 变更：planned 节点即时进影子树，落库后回填真实 id → 下一节 / 下一轮看得见
//
// P0 只共享上下文，**不改任何判决**：结构匹配优先于语义、四道校验、跨分支 same
// 不改挂等护栏全在原来的地方。上下文给的是候选与编号，不是结论。

import { createHash } from 'node:crypto'
import type { DB } from '../db/connection.js'
import { mergeKey } from './knowledge-merge.js'
import type { ExistingNode } from './align-titles.js'
import type { SubTreeNode } from './semantic-match.js'

export interface GraphContextNode {
  /** 真实 id（kn_xxx）；planned 节点是 `planned_N1` 这类占位，绝不冒充 kn_ */
  id: string
  /** 稳定短编号：库里已有节点 K1…，本次新建的 N1…。模型只认这个，不认路径 */
  alias: string
  parent: string | null
  title: string
  content: string
  children: string[]
  isContainer: boolean
  state: 'real' | 'planned'
}

export interface SerializedGraphContext {
  rootId: string
  rootTitle: string
  seq: number
  plannedSeq: number
  nodes: GraphContextNode[]
  changes: string[]
}

export class GraphContextError extends Error {}

function brief(content: string, n: number): string {
  return String(content ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
}

/**
 * 一次读取挂载点子树，构建上下文包。
 *
 * 排序口径与 `KnowledgeRepository.findChildren` 完全一致（`sort_order, create_time`），
 * 否则同一棵树两次编号不同，缓存 key 与模型输出里的编号都会漂。
 */
export class GraphContext {
  rootId: string
  rootTitle: string
  private readonly nodes = new Map<string, GraphContextNode>()
  private readonly byAlias = new Map<string, GraphContextNode>()
  private readonly children = new Map<string | null, string[]>()
  private seq = 0
  private plannedSeq = 0
  private readonly changes: string[] = []

  constructor(db: DB, rootId: string) {
    const root = db
      .prepare('SELECT knowledge_id, title FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL')
      .get(rootId) as { knowledge_id: string; title: string } | undefined
    if (!root) throw new GraphContextError(`挂载点不存在或已软删除：${rootId}`)
    this.rootId = root.knowledge_id
    this.rootTitle = root.title

    const kids = db.prepare(
      `SELECT knowledge_id, title, content FROM knowledge
       WHERE parent_id = ? AND deleted_at IS NULL ORDER BY sort_order, create_time`,
    )
    const add = (id: string, title: string, content: string, parent: string | null): GraphContextNode => {
      const alias = `K${++this.seq}`
      const node: GraphContextNode = {
        id,
        alias,
        parent,
        title,
        content: content ?? '',
        children: [],
        isContainer: false,
        state: 'real',
      }
      this.nodes.set(id, node)
      this.byAlias.set(alias, node)
      const list = this.children.get(parent) ?? []
      list.push(id)
      this.children.set(parent, list)
      if (parent) {
        const p = this.nodes.get(parent)
        if (p) {
          p.isContainer = true
          p.children.push(id)
        }
      }
      return node
    }
    add(this.rootId, this.rootTitle, '', null)
    const walk = (id: string): void => {
      const rows = kids.all(id) as Array<{ knowledge_id: string; title: string; content: string }>
      for (const r of rows) {
        const n = add(r.knowledge_id, r.title, r.content, id)
        walk(n.id)
      }
    }
    walk(this.rootId)
  }

  private constructor_fromSnapshot(s: SerializedGraphContext): void {
    this.rootId = s.rootId
    this.rootTitle = s.rootTitle
    this.seq = s.seq
    this.plannedSeq = s.plannedSeq
    for (const raw of s.nodes) {
      const n: GraphContextNode = { ...raw, children: [...raw.children] }
      this.nodes.set(n.id, n)
      this.byAlias.set(n.alias, n)
      const list = this.children.get(n.parent) ?? []
      list.push(n.id)
      this.children.set(n.parent, list)
    }
    this.changes.push(...(s.changes ?? []))
  }

  static fromSnapshot(s: SerializedGraphContext): GraphContext {
    const ctx = Object.create(GraphContext.prototype) as GraphContext
    ;(ctx as unknown as { nodes: Map<string, GraphContextNode> }).nodes = new Map()
    ;(ctx as unknown as { byAlias: Map<string, GraphContextNode> }).byAlias = new Map()
    ;(ctx as unknown as { children: Map<string | null, string[]> }).children = new Map()
    ;(ctx as unknown as { changes: string[] }).changes = []
    ctx.constructor_fromSnapshot(s)
    return ctx
  }

  snapshot(): SerializedGraphContext {
    return {
      rootId: this.rootId,
      rootTitle: this.rootTitle,
      seq: this.seq,
      plannedSeq: this.plannedSeq,
      nodes: [...this.nodes.values()].map((n) => ({ ...n, children: [...n.children] })),
      changes: [...this.changes],
    }
  }

  /** 编号解析失败一律返回 undefined：模型编出来的 K999/N999 绝不许落到库里 */
  resolve(ref: string | null | undefined): GraphContextNode | undefined {
    if (!ref) return undefined
    const byAlias = this.byAlias.get(ref)
    if (byAlias) return byAlias
    return this.nodes.get(ref)
  }

  /** 按 mergeKey 找直接子节点，用于把材料里的章容器对到库里已有的同名节点 */
  findChildByTitle(parentRef: string, title: string): GraphContextNode | undefined {
    const parent = this.resolve(parentRef)
    if (!parent) return undefined
    const key = mergeKey(title)
    for (const childId of this.children.get(parent.id) ?? []) {
      const n = this.nodes.get(childId)
      if (n && mergeKey(n.title) === key) return n
    }
    return undefined
  }

  childrenOf(id: string): Array<{ knowledge_id: string; title: string; content: string }> {
    return (this.children.get(id) ?? [])
      .map((childId) => this.nodes.get(childId))
      .filter((n): n is GraphContextNode => !!n)
      .map((n) => ({ knowledge_id: n.id, title: n.title, content: n.content }))
  }

  /** 骨架层：编号 + 缩进 + 容器标记，不含正文。预算超了明确报错，不静默截断 */
  skeleton(maxChars = 60000): { text: string; ok: boolean; nodes: number; chars: number } {
    const lines: string[] = []
    const walk = (id: string, depth: number): void => {
      for (const childId of this.children.get(id) ?? []) {
        const n = this.nodes.get(childId)
        if (!n) continue
        const badge = n.isContainer ? ` [容器 ${n.children.length}]` : ''
        const state = n.state === 'planned' ? ' [本次新建]' : ''
        lines.push(`${'  '.repeat(depth)}${n.alias} ${n.title}${badge}${state}`)
        walk(n.id, depth + 1)
      }
    }
    lines.push(`K1 ${this.rootTitle} [挂载点]`)
    walk(this.rootId, 1)
    const text = lines.join('\n')
    return { text, ok: text.length <= maxChars, nodes: lines.length, chars: text.length }
  }

  /** 详情层：按编号取一个节点的路径与正文摘要 */
  detail(ref: string, briefChars = 120): { path: string; title: string; brief: string; id: string } | undefined {
    const n = this.resolve(ref)
    if (!n) return undefined
    const parts: string[] = [n.title]
    let cur = n.parent
    const seen = new Set<string>()
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const p = this.nodes.get(cur)
      if (!p || p.id === this.rootId) break
      parts.unshift(p.title)
      cur = p.parent
    }
    return { path: parts.join(' / '), title: n.title, brief: brief(n.content, briefChars), id: n.id }
  }

  /**
   * 标题对齐的对照表。与 `collectExistingNodes` 等价：
   * 挂载点自己就是本章时取它自己的子树；否则只取本次要处理的那几章。
   */
  existingNodes(topTitles: string[]): ExistingNode[] {
    const out: ExistingNode[] = []
    const wanted = new Set(topTitles.map(mergeKey))
    const walk = (id: string, prefix: string): void => {
      for (const childId of this.children.get(id) ?? []) {
        const n = this.nodes.get(childId)
        if (!n || n.state !== 'real') continue
        const path = prefix ? `${prefix} / ${n.title}` : n.title
        out.push({
          path,
          title: n.title,
          isContainer: n.isContainer,
          brief: brief(n.content, 60),
        })
        walk(n.id, path)
      }
    }
    if (wanted.has(mergeKey(this.rootTitle))) walk(this.rootId, this.rootTitle)
    for (const childId of this.children.get(this.rootId) ?? []) {
      const n = this.nodes.get(childId)
      if (!n || n.state !== 'real') continue
      if (!wanted.has(mergeKey(n.title))) continue
      if (mergeKey(n.title) === mergeKey(this.rootTitle)) continue
      walk(n.id, `${this.rootTitle} / ${n.title}`)
    }
    return out
  }

  /** 语义召回的候选池。与 `collectSubtree` 等价（从指定根往下，不含根自身） */
  subtreeUnder(rootId: string): SubTreeNode[] {
    const out: SubTreeNode[] = []
    const walk = (id: string, prefix: string): void => {
      for (const childId of this.children.get(id) ?? []) {
        const n = this.nodes.get(childId)
        if (!n || n.state !== 'real') continue
        const path = prefix ? `${prefix} / ${n.title}` : n.title
        out.push({
          knowledge_id: n.id,
          title: n.title,
          path,
          content: n.content,
          is_container: n.isContainer,
        })
        walk(n.id, path)
      }
    }
    walk(rootId, '')
    return out
  }

  /**
   * 把本次抽出的节点标成 planned 放进影子树。下一节抽取时就能在骨架里看到
   * 「前面已经抽出过这棵子树」，不必等落库。父节点给编号或 id 都行，
   * 找不到就返回 undefined——调用方据此记 warning，绝不静默挂到根。
   */
  addPlanned(parentRef: string, title: string, content = ''): GraphContextNode | undefined {
    const parent = this.resolve(parentRef)
    if (!parent) return undefined
    const alias = `N${++this.plannedSeq}`
    const id = `planned_${alias}`
    const node: GraphContextNode = {
      id,
      alias,
      parent: parent.id,
      title,
      content: content ?? '',
      children: [],
      isContainer: false,
      state: 'planned',
    }
    this.nodes.set(id, node)
    this.byAlias.set(alias, node)
    const list = this.children.get(parent.id) ?? []
    list.push(id)
    this.children.set(parent.id, list)
    parent.children.push(id)
    parent.isContainer = true
    this.changes.push(`新建 ${alias} ${title}（父 ${parent.alias} ${parent.title}，待落库）`)
    return node
  }

  /**
   * 落库后把 planned 占位换成真实 id。**编号不变**：之前发给模型的 K/N 引用仍然有效。
   * 只改 id 与父指针，别名索引不动——这是「编号稳定」这条约束的落点。
   */
  applyIdMap(map: Map<string, string>): number {
    let applied = 0
    // 先改 id，再改所有父指针与 children 列表，避免中途出现指向旧 id 的悬空边
    const renames = new Map<string, string>()
    for (const n of this.nodes.values()) {
      if (n.state !== 'planned') continue
      const real = map.get(n.alias) ?? map.get(n.id)
      if (!real || real === n.id) continue
      renames.set(n.id, real)
      n.id = real
      n.state = 'real'
      applied++
      this.changes.push(`落库 ${n.alias} → ${real}`)
    }
    if (renames.size === 0) return 0
    for (const n of this.nodes.values()) {
      if (n.parent && renames.has(n.parent)) n.parent = renames.get(n.parent)!
      n.children = n.children.map((c) => renames.get(c) ?? c)
    }
    const rebuiltChildren = new Map<string | null, string[]>()
    for (const n of this.nodes.values()) {
      const list = rebuiltChildren.get(n.parent) ?? []
      list.push(n.id)
      rebuiltChildren.set(n.parent, list)
    }
    for (const [k, v] of rebuiltChildren) (this.children as Map<string | null, string[]>).set(k, v)
    // nodes 的 key 也要跟着换，否则 resolve(真实 id) 找不到
    const rebuilt = new Map<string, GraphContextNode>()
    for (const n of this.nodes.values()) rebuilt.set(n.id, n)
    ;(this.nodes as Map<string, GraphContextNode>).clear()
    for (const [k, v] of rebuilt) (this.nodes as Map<string, GraphContextNode>).set(k, v)
    return applied
  }

  /**
   * 题目挂载用的编号树：与 link.ts::buildKnowledgeOutline 同一口径——
   * scope 节点自己算 K1，子节点从 K2 起，模型只回答编号。
   * 与全库版的区别：这里只用本次上下文包覆盖的子树，天然不会把题挂到别的章。
   */
  outlineTree(scopeId?: string, maxChars = 60000): {
    nodes: Array<{ id: string; title: string; parent: string | null; depth: number; alias: string }>
    byId: Map<string, { id: string; title: string; parent: string | null; depth: number; alias: string }>
    byAlias: Map<string, { id: string; title: string; parent: string | null; depth: number; alias: string }>
    text: string
  } {
    const rootNode = scopeId ? this.nodes.get(scopeId) : this.nodes.get(this.rootId)
    if (!rootNode) throw new GraphContextError(`上下文里找不到挂载范围：${scopeId ?? this.rootId}`)
    type Row = { id: string; title: string; parent: string | null; depth: number; alias: string }
    const nodes: Row[] = []
    const byId = new Map<string, Row>()
    const byAlias = new Map<string, Row>()
    const lines: string[] = []
    let n = 0
    const push = (node: GraphContextNode, parent: string | null, depth: number): void => {
      const row: Row = {
        id: node.id,
        title: node.title,
        parent,
        depth,
        alias: `K${++n}`,
      }
      nodes.push(row)
      byId.set(row.id, row)
      byAlias.set(row.alias, row)
      lines.push(`${'  '.repeat(depth)}${row.alias} ${node.title}`)
    }
    push(rootNode, null, 0)
    const walk = (id: string, depth: number): void => {
      for (const childId of this.children.get(id) ?? []) {
        const child = this.nodes.get(childId)
        // planned 节点没有真实 id，绝不能进挂载候选——挂上去会 FK 失败
        if (!child || child.state !== 'real') continue
        push(child, id, depth)
        walk(child.id, depth + 1)
      }
    }
    walk(rootNode.id, 1)
    const text = lines.join('\n')
    if (text.length > maxChars) {
      throw new GraphContextError(
        `上下文里的知识点树 ${nodes.length} 个节点 / ${text.length} 字，超过预算 ${maxChars}。` +
          '用 --link-scope 收敛到子树再跑。',
      )
    }
    return { nodes, byId, byAlias, text }
  }

  changeLog(): readonly string[] {
    return this.changes
  }
}

/** 骨架 hash：注入 prompt 的文本变了，缓存 key 必须跟着变 */
export function graphOutlineHash(text: string): string {
  return createHash('sha1').update(text).digest('hex')
}
