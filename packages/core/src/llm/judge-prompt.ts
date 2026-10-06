// 判定层 prompt（计划书 R7）：把召回候选交给 LLM 做「新增 vs 补充」决策。
//
// 为什么必须单独一层：实测证据 —— 向量把「进程的调度」拉向「进程管理」0.683，
// 却把「线程的调度」拉到 0.724（更高）；词法更糟，「线程管理」vs「进程管理」
// 字面相似度 0.75。**没有任何单一分数能表达「这是同一个知识还是相邻知识」**，
// 这是语义角色判断，只能由模型来做。
//
// 所以本层的输入刻意做窄：只给候选的结构化摘要（标题/路径/标签/命中来源），
// 不给全量正文 —— 决策需要的是「它在知识体系里的位置」，不是内容本身。

export type JudgeAction = 'new' | 'merge' | 'supplement' | 'relate'

export interface JudgeCandidate {
  index: number
  knowledge_id: string
  title: string
  path: string
  tags: string[]
  excerpt: string
  sources: string[]
}

export interface JudgeDecision {
  action: JudgeAction
  /** merge / supplement / relate 时的目标节点。 */
  target_id: string | null
  /** new / supplement 时建议的挂载父节点。 */
  parent_id: string | null
  rationale: string
  confidence: number
}

const SYSTEM = `你是知识图谱的归并助手。给定一条新学到的知识和若干已有候选节点，判断二者的关系。

四种动作：
- new：全新主题，与所有候选都不是同一个知识点 → 建为独立节点
- merge：与某个候选**就是同一个知识点**（重复表述）→ 不新建
- supplement：是某个候选的**细化、子主题或补充说明** → 并入或挂为其子节点
- relate：相关但独立成篇 → 新建为节点，并建立关联

判断要点：
1. 标题字面相近 **不等于** 同一个知识点。「进程管理」与「线程管理」是两个概念，不是 merge。
2. 只有语义上可以互相替代（说的是同一件事），才是 merge。
3. 一个概念的下位细节（如「页面置换算法」之于「内存管理」）属于 supplement。
4. 拿不准时选 new —— 错误合并会污染已有知识，代价高于多建一个节点。

只输出 JSON，不要解释、不要 markdown 代码块：
{"action":"new|merge|supplement|relate","target_id":"候选项的 knowledge_id，没有则 null","parent_id":"建议挂载的父节点 id，没有则 null","rationale":"一句话理由","confidence":0.0}`

/** 构造判定请求的消息列表。 */
export function buildJudgeMessages(input: {
  title: string
  content?: string
  tags?: string[]
  candidates: JudgeCandidate[]
}): Array<{ role: 'system' | 'user'; content: string }> {
  const lines: string[] = []
  if (input.candidates.length === 0) {
    lines.push('已有候选：（无 —— 图谱里没有任何相近节点）')
  } else {
    lines.push('已有候选：')
    for (const c of input.candidates) {
      lines.push(
        `[${c.index}] id=${c.knowledge_id}\n` +
          `    标题：${c.title}\n` +
          `    路径：${c.path}\n` +
          `    标签：${c.tags.length > 0 ? c.tags.join(' / ') : '（无）'}\n` +
          `    命中来源：${c.sources.join(' + ')}\n` +
          `    摘要：${c.excerpt || '（无正文）'}`,
      )
    }
  }
  const user = `${lines.join('\n')}

新学到的知识点：
标题：${input.title}
标签：${input.tags && input.tags.length > 0 ? input.tags.join(' / ') : '（无）'}
内容：${(input.content ?? '').slice(0, 1500) || '（无正文）'}

请判断它与候选的关系，输出 JSON。`
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: user },
  ]
}

const ACTIONS: JudgeAction[] = ['new', 'merge', 'supplement', 'relate']

/**
 * 解析 LLM 输出。容错处理：模型常把 JSON 包在 ```json 里或前后带解释。
 * 解析失败返回 null，由上层降级为「只给候选，人来定」。
 */
export function parseJudgeDecision(raw: string): JudgeDecision | null {
  if (!raw) return null
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  let obj: unknown
  try {
    obj = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null
  const o = obj as Record<string, unknown>
  const action = String(o.action ?? '')
  if (!ACTIONS.includes(action as JudgeAction)) return null
  const num = typeof o.confidence === 'number' ? o.confidence : Number(o.confidence)
  return {
    action: action as JudgeAction,
    target_id: typeof o.target_id === 'string' && o.target_id ? o.target_id : null,
    parent_id: typeof o.parent_id === 'string' && o.parent_id ? o.parent_id : null,
    rationale: typeof o.rationale === 'string' ? o.rationale : '',
    confidence: Number.isFinite(num) ? Math.min(1, Math.max(0, num)) : 0.5,
  }
}

/**
 * 校验决策的自洽性：除了 new，其余动作必须指向一个真实候选。
 * 模型有时会编造 id —— 这类输出直接判为不可用，而非悄悄采信。
 */
export function validateDecision(d: JudgeDecision, validIds: Set<string>): JudgeDecision | null {
  if (d.action === 'new') return d
  if (!d.target_id || !validIds.has(d.target_id)) return null
  if (d.parent_id && !validIds.has(d.parent_id)) return { ...d, parent_id: null }
  return d
}
