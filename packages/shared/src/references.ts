// 参考文献（R25）：知识点的「引用来源」清单。
//
// 一条知识点讲完，读者最常追问的是「这是哪本书/哪篇文章说的」。这个模块负责
// 两件事，分别服务于写入与阅读两条路径：
//   · `normalizeReferences` —— 写入路径（core）用：把 AI 传进来的脏清单理顺；
//   · `composeReferencesMarkdown` —— 阅读路径（web / 导出）用：把清单合成
//     「正文最后那一节」。
//
// **为什么放在 shared 而不是 core**：core 是 Node 侧实现（拖 better-sqlite3），
// web 不依赖它；而合成规则两侧都必须用同一套（否则网页上的编号与导出件对不上）。
// shared 是唯一两边都够得着的包，所以纯逻辑放这里。
//
// ⚠️ 参考文献**不并入 `content`**，而是独立字段。理由：
//   · `content_hash` 只代表正文——改文献不该让它变（否则「写后自检」与
//     「这条知识点改没改过正文」都失真）；
//   · 正文里混入文献块后，下一次改正文极容易把它删掉或复制一份（R23 的教训：
//     凡是被改写的正文都不可逆，能不写就不写）。
// 展示时由 `composeReferencesMarkdown` **追加**在正文之后，所以视觉上就是
// 「附在内容最后」，但数据上始终分得清「哪些是讲解、哪些是出处」。
// （版本历史不受影响：快照存整个实体，回滚会把文献一起还原。）

/** 参考文献小节的标题（Markdown 三级标题）。 */
export const REFERENCES_HEADING = '参考文献'

/**
 * 「整块清单」自带的标题行：AI 常把 `## 参考文献` 连同条目一起传进来，
 * 这行不是一条文献，必须剔掉，否则渲染出来会出现两个「参考文献」。
 */
const HEADING_LINE_RE =
  /^#{0,6}\s*(参考文献|参考资料|引用文献|引用来源|延伸阅读|references?|bibliography|works\s+cited)\s*[:：]?\s*$/i

/**
 * 行首的列表标记：`1.` `1、` `1)` `(1)` `[1]` `-` `*` `•` `①` `－`。
 *
 * 剥掉它是因为**渲染时会重新编号**：留着就会出现「1. 1. 张三…」。
 * 与 R23 剥选项前缀（`A.`）是同一条思路——脏在入口收拾，不要在出口兜底。
 *
 * 无序符号刻意带上**全角减号 `－`**：中文输入法下打出来的「-」多半是全角，
 * 而它和半角 `-` 是两个码位，只收半角就会漏掉一整类写法（实测踩到）。
 *
 * `序号.` 这一种刻意加了**前瞻**（后接空白、汉字或行尾才认）：
 * 不加前瞻时 `3.14 是圆周率` 会被当成「第 3 条」剥成 `14 是圆周率`——
 * 小数点在参考文献里出现得太频繁（`第 3.2 节`、`V1.5`），宁可少剥也不能剥错。
 * 行尾也要认（`|$`）：`"1."` 这种「只剩一个标号」的脏行，剥掉后是空串、
 * 会被丢弃，否则渲染出来就是「1. 1.」。
 * 其余标记（`、` `)` `[n]` `①`）本身不会与小数歧义，照常 `\s*` 宽松处理。
 */
const LIST_MARK_RE =
  /^\s*(?:[-*•·－]\s+|\[\d+\]\s*|[（(]\d+[)）]\s*|[①-⑳]\s*|\d+\s*[、,，:：)）]\s*|\d+\.(?=\s|[\u4e00-\u9fff]|$))/

/**
 * 把任意形状的「参考文献」入参归一为**去重的字符串数组**。
 *
 * 接受的形状（刻意宽容——调用方是 LLM，格式几乎不可能守规矩）：
 *   · `string[]`；
 *   · 一段多行文本（`"1. 张三. 高等数学\n2. 李四. 线性代数"`）；
 *   · `string[]` 里混着多行字符串（AI 把整块塞进一个数组元素）。
 *
 * 每条的可选 Markdown（`[书名](https://…)`）原样保留，渲染时照常变成链接。
 * 无法识别的类型（数字、对象…）静默忽略，不抛错——这是**脏数据就地纠正**，
 * 与 `knowledge_type` 的 400 不同（那一个决定树结构）。
 */
export function normalizeReferences(raw: unknown): string[] {
  const lines: string[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') lines.push(...item.split(/\r?\n/))
    }
  } else if (typeof raw === 'string') {
    lines.push(...raw.split(/\r?\n/))
  }

  const out: string[] = []
  const seen = new Set<string>()
  for (const line of lines) {
    let s = line.trim()
    if (!s) continue
    // 整块清单自带的标题行不算一条文献
    if (HEADING_LINE_RE.test(s)) continue
    // 行首列表标记剥掉（渲染时会重新编号）
    s = s.replace(LIST_MARK_RE, '').trim()
    if (!s) continue
    if (seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

/**
 * 合成「附在内容最后」的那一节：`### 参考文献` + 编号清单。
 *
 * 没有文献时返回**空串**（而不是一个空的标题）——调用方据此决定是否渲染，
 * 避免页面上出现孤零零一个「参考文献」标题下面什么都没有。
 *
 * 显式写出 `1. 2. 3.` 而不是交给 Markdown 自动编号：MCP 文本输出、Markdown
 * 导出件、纯文本阅读器都不会做自动编号，源码里带上编号才对三者都友好。
 * 每条已被 `normalizeReferences` 压成单行，所以不会破坏列表结构。
 */
export function composeReferencesMarkdown(
  raw: readonly string[] | undefined | null,
  heading: string = REFERENCES_HEADING,
): string {
  const refs = normalizeReferences(raw ?? [])
  if (refs.length === 0) return ''
  const lines = [`### ${heading}`, '']
  refs.forEach((r, i) => lines.push(`${i + 1}. ${r}`))
  return lines.join('\n')
}

/**
 * 合成「正文 + 参考文献」的完整 Markdown。
 *
 * 只在**面向读者的出口**（Markdown 导出、需要整篇文本的场景）用；
 * 实体上的 `content` 始终保持纯净，绝不回写这个合成结果。
 */
export function withReferences(
  content: string | null | undefined,
  raw: readonly string[] | undefined | null,
  heading?: string,
): string {
  const base = (content ?? '').replace(/\n+$/, '')
  const section = composeReferencesMarkdown(raw, heading)
  if (!section) return base
  return base ? `${base}\n\n${section}` : section
}

// ---------------------------------------------------------------------------
// 参考文献检索（R27）
// ---------------------------------------------------------------------------
//
// 用途：手头有一篇文献（书名 / 论文标题 / 作者 / URL）时，判断
// 「它有没有被录进知识库？录在哪些知识点下？」。
//
// **为什么刻意不用向量语义搜索**：这里要的是**确定性判断**（同这一篇在不在），
// 语义搜索回答的却是「内容相不相关」。拿「Goodfellow 深度学习」去语义搜，
// 会返回一堆讲深度学习的知识点——但它们未必引用过这本书，于是「已录入」这个
// 结论是**假的**。查不到只是多花一次功夫，假阳性会让人跳过录入、留下缺口，
// 后者代价大得多。所以文献比对必须回到字面匹配。
//
// 字面匹配怎么扛住格式噪声：AI 录入的文献串千奇百怪——多余空格、全角标点、
// 中英文标点混用、大小写不一致。所以比较前两边都压成「搜索键」
// （小写 + 剔除所有空白与标点），再判断包含关系。

/** 组成搜索键时要剔除的字符：空白 + 中英文标点（含全角）。 */
const STRIP_CHAR_RE =
  /[\s…—–\-_/\\|、，,。.;；:：'"“”‘’()（）[[\]【】<>《》?!？！~*#]/

/**
 * 原文 → 搜索键，同时记下每个键字符在原文中的下标。
 *
 * 带 `map` 是因为命中后要**回原文取片段**给人看：归一化只是「删除若干字符 +
 * 转小写」，不会改变字符的相对顺序，所以下标能一一对应回去。
 */
function buildSearchKey(ref: string): { key: string; map: number[] } {
  let key = ''
  const map: number[] = []
  for (let i = 0; i < ref.length; i++) {
    const ch = ref[i] as string
    if (STRIP_CHAR_RE.test(ch)) continue
    key += ch.toLowerCase()
    map.push(i)
  }
  return { key, map }
}

/** 单个知识点的文献命中结果。 */
export interface ReferenceSearchHit {
  knowledge_id: string
  title: string
  /** 该知识点下命中的文献条数。 */
  match_count: number
  /** 祖先链（不含自身），与 `akg_search` 的 `breadcrumb` 同形。 */
  breadcrumb: Array<{ knowledge_id: string; title: string }>
  /** 命中证据：第几条 + 原文 + 命中片段。 */
  matches: ReferenceMatch[]
}

/** 文献检索的整体结果。 */
export interface ReferenceSearchResult {
  query: string
  mode: 'all' | 'any'
  results: ReferenceSearchHit[]
  /** 命中的知识点数。 */
  total_knowledge: number
  /** 命中的文献总条数。 */
  total_matches: number
}

/** 一条文献的命中证据。 */
export interface ReferenceMatch {
  /** 命中的是第几条（0-based，与归一化后的数组同序）。 */
  index: number
  /** 该条文献原文。 */
  ref: string
  /** 命中处附近的一小段原文，首尾按需补 `…` 表示被截断。 */
  snippet: string
}

export interface MatchReferencesOptions {
  /**
   * `all`（默认）= 每个词都要命中；`any` = 命中任一即可。
   *
   * 默认取 `all` 是因为本功能的目的是**确认同一篇文献**：多词 AND 能把
   * 「张三. 线性代数」从「张三. 概率论」「李四. 线性代数」里区分出来。
   * `any` 是给「只记得作者、想看看他所有被引条目」这种探查场景留的口子。
   */
  mode?: 'all' | 'any'
  /** 最多返回几条命中。 */
  limit?: number
}

const SNIPPET_PAD = 12

/** 从原文里截一段命中处附近的文本（保留原文标点，方便肉眼核对）。 */
function snippetAround(ref: string, map: number[], key: string, tokens: string[]): string {
  let start = -1
  let end = -1
  for (const t of tokens) {
    const i = key.indexOf(t)
    if (i >= 0) {
      start = i
      end = i + t.length
      break
    }
  }
  // 定位不到（理论上不会发生）时退回「开头一段」，至少给出可辨认的片段
  if (start < 0) return ref.length > 60 ? `${ref.slice(0, 60)}…` : ref

  const from = map[Math.max(0, start - SNIPPET_PAD)] ?? 0
  const to = (map[Math.min(map.length - 1, end + SNIPPET_PAD)] ?? ref.length - 1) + 1
  let s = ref.slice(from, to)
  if (from > 0) s = `…${s}`
  if (to < ref.length) s = `${s}…`
  return s
}

/**
 * 在一份文献清单里检索，返回**命中证据**。
 *
 * 查询串按空白切成若干词；`mode:'all'` 时要求每个词都出现在同一条文献里。
 * 只匹配 `references` 字段本身，**不回落正文**——否则「是否录入」这个判断
 * 会被正文里恰好提到书名的情况污染。
 */
export function matchReferences(
  raw: readonly string[] | undefined | null,
  query: string,
  opts: MatchReferencesOptions = {},
): ReferenceMatch[] {
  const refs = normalizeReferences(raw ?? [])
  const tokens = String(query ?? '')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => buildSearchKey(t).key)
    .filter(Boolean)
  if (refs.length === 0 || tokens.length === 0) return []

  const mode = opts.mode ?? 'all'
  const out: ReferenceMatch[] = []
  for (let index = 0; index < refs.length; index++) {
    const ref = refs[index] as string
    const { key, map } = buildSearchKey(ref)
    const hit =
      mode === 'any' ? tokens.some((t) => key.includes(t)) : tokens.every((t) => key.includes(t))
    if (!hit) continue
    out.push({ index, ref, snippet: snippetAround(ref, map, key, tokens) })
  }
  return opts.limit != null ? out.slice(0, opts.limit) : out
}
