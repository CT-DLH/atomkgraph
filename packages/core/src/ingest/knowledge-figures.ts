// 知识点配图补回：把清洗稿里被模型重述时删掉的 `![图注](/api/assets/xxx.png)` 补回正文。
//
// 为什么需要：图是随原文一起送进模型的（就在它原本的段落位置），但知识点抽取要求
// 「用自己的话重述、不要照抄」，模型常把那一行 `![](...)` 当成 OCR 噪音顺手删掉，
// 而统计行完全正常——跟题目链路丢图是同一个坑（见 figures.ts 的 repairExtractedFigures）。
// 题目链路按题号补图，知识点没有题号，只能按「图号 / 图注关键词」找归属节点。
//
// 判据优先级（与题目链路一致：宁可标待复核，也不要把图塞进无关节点）：
//   ① 图号命中（节点正文写了「见图 3.1」）→ 权重最高；
//   ② 图注关键词命中（标题 3 分 / 正文 1 分）；
//   ③ 都没命中 → 挂到正文最长的**叶子**节点，并记 warning 让人复核。
// 图片文件本身由 vision-clean --assets 裁好并放进图床，这里只补 Markdown 引用。

import type { SplitNode } from '../services/import-service.js'

/** 改了匹配判据就 +1（测试与日志会带上它）。 */
export const KNOWLEDGE_FIGURE_VERSION = 2

/**
 * 图床 URL。视觉清洗裁出的图一律是 `fig-<十六进制>.png`（见 vision-clean → crop_figures.py）。
 * 必须认死这个格式：模型有时会把 system prompt 里的示例 `![图注](/api/assets/xxx.png)`
 * 当成字面量抄进正文——若 URL 正则宽松到 `[A-Za-z0-9._-]+`，`xxx.png` 也算「已有图」，
 * 补图逻辑就会跳过，真图反而丢了（实测 12 个节点中招）。
 */
const IMAGE_URL = /\/api\/assets\/fig-[0-9a-f]{6,}\.(?:png|jpe?g|webp|svg)/i
/** 模型照抄 prompt 示例产生的假引用，补图时要从正文里清掉。 */
const PLACEHOLDER_MD = /!\[[^\]]*\]\(\/api\/assets\/xxx\.(?:png|jpe?g|webp|svg)\)/gi
const IMAGE_MD = /!\[([^\]]*)\]\(([^)]+)\)/g

/**
 * 模型还会把示例**写反**：`![/api/assets/](placeholder_image)` —— 把路径放进 alt、
 * 把说明文字放进 URL。这种畸形链接在页面上就是一张裂图（浏览器去请求相对路径
 * `placeholder_image` → 404），而且它逃过了只认正常顺序的 `PLACEHOLDER_MD`。
 *
 * 实测 13 个节点中招，占位文字包括 `placeholder_image` / `无指定图片` /
 * `图片引用，如原文所示` / `http://example.com/image1` / ` /api/assets/`（带前导空格）。
 *
 * 处理分两种：
 *   - 括号里若碰巧是合法的 `fig-<hex>` 文件名 → **交换回正确顺序**，把真图救回来；
 *   - 否则是纯幻觉 → 整段删掉（留着只会显示裂图，没有任何信息量）。
 */
export function normalizeImageLinks(content: string): string {
  const fixed = content.replace(IMAGE_MD, (full: string, alt: string, url: string) => {
    const a = (alt ?? '').trim()
    const u = (url ?? '').trim()
    if (!a.startsWith('/api/assets/')) return full
    // alt 里就带着真文件名（整段被写反了）→ 直接取它
    if (IMAGE_URL.test(a)) return `![](${a})`
    // 或者说明文字被写进 URL 位、但本身是个 fig 文件名
    const candidate = u.startsWith('/api/assets/') ? u : `/api/assets/${u}`
    if (IMAGE_URL.test(candidate)) return `![](${candidate})`
    return ''
  })
  // 还有一类是**没写圆括号**的残缺图床引用：`![/api/assets/fig-xxx.png]`
  // （模型只吐了方括号）。真文件名补成合法语法，空的 `![/api/assets/]` 删掉。
  return fixed.replace(/!\[(\/api\/assets\/[^\]]*)\]/g, (full: string, inner: string) =>
    IMAGE_URL.test(inner.trim()) ? `![](${inner.trim()})` : '',
  )
}
/** 视觉清洗的图注行：`⟦图3.1：xxx⟧` / `⟦图：xxx⟧`。 */
const CAPTION_LINE = /^⟦\s*图\s*([0-9]+(?:\.[0-9]+)*)?\s*[：:]?\s*([^⟧]*)⟧\s*$/
/** alt / 图注里的图号：`图3.1`、`图 3.10`。 */
const NO_IN_TEXT = /图\s*([0-9]+(?:\.[0-9]+)*)/

export interface SectionFigure {
  /** 图床 URL（/api/assets/fig-xxx.png） */
  url: string
  /** 图片 alt 文本 */
  alt: string
  /** 图号，如 "3.1"；无号图为空串 */
  no: string
  /** 用于匹配节点的图注文字（优先 ⟦图⟧ 行，其次 alt） */
  caption: string
}

export interface FigureRepairResult {
  /** 成功补回的图片数 */
  repaired: number
  /** 原文里有图但没找到任何节点（节被抽空）的图片数 */
  unmapped: number
  /** 清掉的假引用数（模型照抄 prompt 示例的 /api/assets/xxx.png） */
  placeholdersRemoved: number
  /** 需要人工复核的说明（兜底挂载、无节点可挂等） */
  problems: string[]
  /** 原文图片总数 */
  total: number
}

/** 图注里的通用词——它们出现在任何图上，对匹配节点毫无区分度。 */
const STOP_WORDS = /示意图|结构图|流程图|时序图|框图|原理图|对比图|工作过程|如图|见图|图中|图片|插图|下图|上图/g

function figureNo(text: string): string {
  const m = NO_IN_TEXT.exec(text)
  return m?.[1] ?? ''
}

/** 从图注抽中文关键词：连续汉字串，去掉通用词与纯数字/字母。 */
function keywords(caption: string): string[] {
  const cleaned = caption.replace(STOP_WORDS, ' ')
  const out = new Set<string>()
  for (const m of cleaned.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const kw = m[0]
    // 「的连接」「与」这类过短的功能词切掉，留 2~8 字的实词片段
    if (kw.length >= 2 && kw.length <= 8 && !/^(的连接|以及与|其中的|所示的|各个的)$/.test(kw)) {
      out.add(kw)
    }
  }
  return [...out]
}

/**
 * 从一节原文里提取所有图片引用，并把紧邻上一行的 `⟦图N：…⟧` 图注并进来。
 * 纯函数——同一段正文永远得到同一组图。
 */
export function collectSectionFigures(body: string): SectionFigure[] {
  const lines = body.split(/\r?\n/)
  const out: SectionFigure[] = []
  let pendingCaption: { no: string; caption: string } | null = null

  for (const line of lines) {
    const cm = CAPTION_LINE.exec(line.trim())
    if (cm) {
      pendingCaption = { no: cm[1] ?? '', caption: (cm[2] ?? '').trim() }
      continue
    }
    IMAGE_MD.lastIndex = 0
    let found: RegExpExecArray | null
    while ((found = IMAGE_MD.exec(line)) !== null) {
      const alt = found[1] ?? ''
      const url = (found[2] ?? '').trim()
      if (!IMAGE_URL.test(url)) continue
      const cap = pendingCaption?.caption || alt
      out.push({
        url,
        alt,
        no: pendingCaption?.no || figureNo(alt) || figureNo(cap),
        caption: cap,
      })
    }
    // 图注只对紧邻的下一行图片生效；隔了正文就算没有图注
    if (!line.trim().startsWith('![')) pendingCaption = null
  }
  return out
}

/** 展平整棵节点树（含 children），区分叶子与容器。 */
function flatten(nodes: SplitNode[]): { all: SplitNode[]; leaves: SplitNode[] } {
  const all: SplitNode[] = []
  const leaves: SplitNode[] = []
  const walk = (list: SplitNode[]): void => {
    for (const n of list) {
      all.push(n)
      if (n.children?.length) walk(n.children)
      else leaves.push(n)
    }
  }
  walk(nodes)
  return { all, leaves }
}

/** 图对某个节点的归属打分：图号 10 分/次，标题关键词 3 分，正文 1 分。 */
function score(fig: SectionFigure, node: SplitNode): number {
  const text = `${node.title}\n${node.content}`
  let s = 0
  if (fig.no) {
    const re = new RegExp(`图\\s*${fig.no.replace(/\./g, '\\.')}`, 'g')
    s += (text.match(re) ?? []).length * 10
  }
  const kws = keywords(fig.caption || fig.alt)
  for (const kw of kws) {
    if (node.title.includes(kw)) s += 3
    else if (node.content.includes(kw)) s += 1
  }
  return s
}

/** 已补进任意节点正文的 URL（整节去重，避免同一张图挂到多个节点）。 */
function urlsInNodes(nodes: SplitNode[]): Set<string> {
  const set = new Set<string>()
  const walk = (list: SplitNode[]): void => {
    for (const n of list) {
      for (const m of n.content.matchAll(IMAGE_MD)) {
        const url = (m[2] ?? '').trim()
        if (IMAGE_URL.test(url)) set.add(url)
      }
      if (n.children?.length) walk(n.children)
    }
  }
  walk(nodes)
  return set
}

/**
 * 抽取完成后，把原文里有、模型输出里没有的图补回节点正文。
 *
 * @param nodes 结构整形之后的节点树（会原地修改 content）
 * @param body  本节原文（清洗稿的一段）
 */
export function repairKnowledgeFigures(nodes: SplitNode[], body: string): FigureRepairResult {
  const figures = collectSectionFigures(body)
  const result: FigureRepairResult = { repaired: 0, unmapped: 0, placeholdersRemoved: 0, problems: [], total: figures.length }
  if (figures.length === 0) return result

  // 先清掉模型照抄 prompt 示例写出的假引用（xxx.png），否则它会被当成「已有图」挡住真图补回。
  const cleanPlaceholders = (list: SplitNode[]): void => {
    for (const n of list) {
      const cleaned = n.content.replace(PLACEHOLDER_MD, '')
      const normalized = normalizeImageLinks(cleaned)
      if (normalized !== n.content) {
        // 从**清理前**的原文计数：cleaned 里占位符已经没了，从它数永远得 0
        const normal = (n.content.match(PLACEHOLDER_MD) ?? []).length
        // 只统计「被删掉的」假引用：括号里带真 fig 文件名的会被交换回正确顺序，不算删除
        const bogus = (cleaned.match(/!\[\/api\/assets\/[^\]]*\]\([^)]*\)/g) ?? []).filter(
          (x) => !IMAGE_URL.test(x),
        ).length
        result.placeholdersRemoved += normal + bogus
        n.content = normalized.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
      }
      if (n.children?.length) cleanPlaceholders(n.children)
    }
  }
  cleanPlaceholders(nodes)

  const { all, leaves } = flatten(nodes)
  const have = urlsInNodes(nodes)
  const missing = figures.filter((f) => !have.has(f.url))
  if (missing.length === 0) return result

  const candidates = leaves.length ? leaves : all
  if (candidates.length === 0) {
    result.unmapped = missing.length
    result.problems.push(`本节原文有 ${missing.length} 张配图，但没有抽出任何知识点节点，图片未补入`)
    return result
  }

  const longest = candidates.reduce((a, b) => (b.content.length > a.content.length ? b : a))
  for (const fig of missing) {
    let best: SplitNode | null = null
    let bestScore = 0
    for (const node of candidates) {
      const s = score(fig, node)
      if (s > bestScore) {
        best = node
        bestScore = s
      }
    }
    const target = best ?? longest
    const label = fig.no ? `图${fig.no}` : (fig.alt || '无号图').slice(0, 20)
    target.content = `${target.content.trimEnd()}\n\n![](${fig.url})\n\n`.trim()
    result.repaired++
    if (!best) {
      result.problems.push(`${label} 找不到明确归属（正文未见图号、图注无关键词），已补到「${target.title}」（正文最长节点），请人工复核位置`)
    }
  }
  return result
}
