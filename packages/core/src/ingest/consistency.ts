// 建完新节点之后，回头修旧节点里的指代（R51）。
//
// 这一步来自人工录入的真实动作：新建「非连续分配管理方式」之后，把
// 「连续分配管理方式」正文里的「与后面的非连续分配（分页/分段）相对」
// 改成指向**具体哪个节点**。不补这一步，图谱里会出现「提到但没指向」的悬空指代。
//
// 分工沿袭 R49：
//   LLM  → 哪句话该改、改成什么（语义判断）
//   代码 → old 必须逐字命中且只命中一次、只能改给它的那一句、不能改短（不变量）
//
// 之所以要代码再挡一道：LLM 会「顺手重写整句」。一旦 old 不是逐字照抄，
// 替换会静默失败或改到别处 —— 而这类改动没有语义后果，看报告也发现不了。

/** 参与「找指代」的行。刻意不引 DB：纯函数才能在夹具上断言。 */
export interface MentionCandidate {
  knowledge_id: string
  title: string
  content: string
  parent_id: string | null
}

/** 一处「旧节点正文里提到了新节点」的命中。 */
export interface MentionHit {
  knowledge_id: string
  title: string
  /** 实际命中的那个说法（可能是带空格的变体）。 */
  matched: string
  /** 命中所在的完整句子，交给模型当改动范围的边界。 */
  sentence: string
}

/** 一条待确认的改法。 */
export interface ConsistencyPatch {
  /** 要被改的旧节点。 */
  knowledge_id: string
  title: string
  /** 触发这次建议的新节点。 */
  new_node_id: string
  new_title: string
  /** 原文中要被替换掉的片段（必须逐字命中一次）。 */
  old: string
  /** 改后的文字。 */
  next: string
  reason: string
}

/** 新节点标题的几种写法：全名、剥掉括注后的核心名。 */
export function titleVariants(title: string): string[] {
  const t = (title ?? '').trim()
  const out = new Set<string>()
  if (t.length >= 3) out.add(t)
  const core = t.replace(/[（(][^（()）]*[）)]\s*$/, '').trim()
  if (core.length >= 3) out.add(core)
  return [...out]
}

/**
 * 压掉空白后的字符串 + 每个字符在原串里的下标。
 *
 * 库里有 PDF 抽出来的「物 理 层」，逐个空格写正则去匹配既慢又容易漏，
 * 先拉平成无空白串再做 indexOf，靠这张映射表还原原始位置。
 */
function flatten(text: string): { flat: string; map: number[] } {
  let flat = ''
  const map: number[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (/\s/.test(ch)) continue
    flat += ch
    map.push(i)
  }
  return { flat, map }
}

/** 把命中位置扩成完整句子（模型只能在这一句里改）。 */
function sentenceAt(content: string, start: number, end: number): string {
  const before = content.slice(0, start)
  const b = Math.max(
    before.lastIndexOf('。'),
    before.lastIndexOf('！'),
    before.lastIndexOf('？'),
    before.lastIndexOf('\n'),
    before.lastIndexOf('；'),
  )
  const from = b >= 0 ? b + 1 : 0
  let to = content.length
  const after = content.slice(end)
  for (const m of ['。', '！', '？', '\n']) {
    const i = after.indexOf(m)
    if (i >= 0) to = Math.min(to, end + i + m.length)
  }
  return content.slice(from, to).trim()
}

/**
 * 找出所有提到 target 的旧节点。
 *
 * `exclude` 用来排除新节点自己（它自己的正文当然提到自己的名字），
 * 以及同一批新建的其他节点。
 */
export function findMentions(
  rows: MentionCandidate[],
  target: { knowledge_id: string; title: string },
  opts: { exclude?: Set<string>; maxPerRow?: number } = {},
): MentionHit[] {
  const variants = titleVariants(target.title)
  if (variants.length === 0) return []
  const exclude = opts.exclude ?? new Set<string>()
  const maxPerRow = opts.maxPerRow ?? 3
  const hits: MentionHit[] = []
  // 长片段优先：「以太网最小帧长」命中了，就不要再用它内部的「最小帧长」重复报一条
  const needles = mentionNeedles(target.title).filter((s) => s.length >= 3)

  for (const r of rows) {
    if (r.knowledge_id === target.knowledge_id || exclude.has(r.knowledge_id)) continue
    const content = r.content ?? ''
    if (!content) continue
    const { flat, map } = flatten(content)
    let n = 0
    /** 本行已记下的区间（原文坐标），重叠即跳过。 */
    const taken: Array<[number, number]> = []
    for (const needle of needles) {
      let from = 0
      for (;;) {
        const idx = flat.indexOf(needle, from)
        if (idx < 0) break
        from = idx + needle.length
        const oStart = map[idx]!
        const oEnd = (map[idx + needle.length - 1] ?? content.length - 1) + 1
        if (taken.some(([s, e]) => oStart < e && s < oEnd)) continue
        taken.push([oStart, oEnd])
        hits.push({
          knowledge_id: r.knowledge_id,
          title: r.title,
          matched: content.slice(oStart, oEnd),
          sentence: sentenceAt(content, oStart, oEnd),
        })
        if (++n >= maxPerRow) break
      }
      if (n >= maxPerRow) break
    }
  }
  return hits
}

/**
 * 召回用的「说法片段」。标题本身 + 剥括注的核心名是不够的——
 *
 * 实测两次都是这么漏的：人工例子里旧正文写「非连续分配」而新节点叫
 * 「非连续分配管理方式」；端到端里旧正文写「最小帧长」而模型抽的标题是
 * 「以太网最小帧长的确定」。只比整标题，这两类一句都召不回来。
 *
 * 所以把标题切成所有 ≥3 字的前缀和 ≥4 字的连续窗口，长的优先。
 * 代价是会有噪声（3 字窗口容易偶然命中），但噪声由后面的模型和校验过滤，
 * 召回不到才是不可逆的——根本不会有机会被提出来。
 */
export function mentionNeedles(title: string): string[] {
  const out = new Set<string>()
  for (const v of titleVariants(title)) {
    const s = v.replace(/\s+/g, '')
    if (s.length < 3) continue
    out.add(s)
    for (let len = 3; len <= s.length; len++) out.add(s.slice(0, len))
    for (let len = 4; len <= s.length; len++) {
      for (let i = 0; i + len <= s.length; i++) out.add(s.slice(i, i + len))
    }
  }
  return [...out].sort((a, b) => b.length - a.length)
}
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let n = 0
  let from = 0
  for (;;) {
    const i = haystack.indexOf(needle, from)
    if (i < 0) break
    n++
    from = i + needle.length
  }
  return n
}

export interface RejectReason {
  knowledge_id: string
  title: string
  reason: string
}

/**
 * 校验模型提议的改动。
 *
 * 四条：old 必须是给过它的那一句的子串；在全文中只出现一次；next 不能比 old 短太多
 * （模型经常「顺手优化」把句子删掉一半）；next 里得真的指到新节点。
 */
export function validatePatch(
  p: Pick<ConsistencyPatch, 'old' | 'next' | 'new_title'>,
  row: { title: string; knowledge_id: string },
  ctx: { sentence: string; content: string },
): string | null {
  if (!p.old || !p.next) return '缺少 old / next'
  if (!ctx.sentence.includes(p.old)) return 'old 不在本次给出的句子里（模型改写到范围外了）'
  const n = countOccurrences(ctx.content, p.old)
  if (n === 0) return '全文中未逐字命中'
  if (n > 1) return `全文中命中 ${n} 次，不敢批量替换`
  if (p.next === p.old) return '改后与原文相同'
  if (p.next.length < p.old.length * 0.6) return '改后比原文短太多（模型把句子删了）'
  if (!p.next.includes(p.new_title)) return '改后没有指到新节点标题'
  void row
  return null
}
