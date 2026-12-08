// 章节切分（L1 的 material 分支，docs/15 §5）
//
// 为什么不能靠 Markdown 标题：OCR 出来的教材里一个 `#` 都没有，正文标题长这样——
//   ` 1.1计算机网络概述`（行首空格）、`1.1.1计算机网络的概品`（OCR 错字）；
// 而每页页眉都是 `第 1章 讠计算机网络体系结构`（带噪声、整本书重复十几次）。
// 所以本模块做三件事：**剔目录 → 投票定章名 → 按编号建树**。
//
// 判据都来自真实数据（`2027年计算机网络考研复习指导.pdf` 全本 OCR）：
//   1. 目录块整段跳过：TOC 里 `1.1.7本节习题精选·12` 与正文标题同形，不跳过会按目录再切一遍。
//   2. 章标题正文里出现 15 次且每次噪声不同（`讠`/`#`/`计` + 行尾页码）→ 用**出现最多的那个变体**
//      当章名，其余一律按页眉丢弃。只按「同一字符串出现≥3次」过滤是错的：噪声让每个变体都只出现一次。
//   3. 小节标题必须带点号组且标题含 ≥2 个汉字：`1.5 GHz` 这种小数不是标题；
//      `01.计算机网络…` 这种题号也不带点号组，天然排除。

import type { ParsedDocument } from './parse.js'

export type SectionKind = 'content' | 'exercise' | 'answer' | 'summary'

export interface OutlineSection {
  /** 0=章、1=节、2=小节 */
  level: number
  /** 原文编号，如 `第1章` / `1.1` / `1.1.1` */
  label: string
  /** 去掉编号后的标题 */
  title: string
  /** 段落类型：正文 / 习题 / 答案 / 小结（默认只有 content 进知识点抽取） */
  kind: SectionKind
  page_from: number
  page_to: number
  /** 本节直属正文（不含子节内容） */
  body: string
  children: OutlineSection[]
}

export interface OutlineOptions {
  /** 最深切到第几层（0 起）：2 = 切到 `1.1.1`。默认 2 */
  maxLevel?: number
}

const PAGE_MARK_RE = /^<!--\s*page\s+(\d+)\s*-->\s*$/
const CHAPTER_RE = /^\s*第\s*([0-9]{1,3}|[一二三四五六七八九十]+)\s*章\s*(.*)$/
/** `1.1标题` / `1.1.1标题`；至少一个点号组 */
const SECTION_RE = /^\s*(\d{1,2}(?:\.\d{1,2}){1,2})\s*([^\d\s.·].*)$/
const EXERCISE_RE = /习题|练习|考题|真题/
/**
 * 答案节标题。
 *
 * 以前是裸 `/答案|解析/`，于是「4.2.5 地址**解析**协议（ARP）」这种正文章节被当成答案节：
 * 4.2 的 87 道题全部去配 ARP 那 2 段正文，真正的「4.2.9 答案与解析」反成孤儿，
 * 85 道题静默标 answer_missing（实测第4章）。判据必须收窄到「整节是答案」的形态：
 * 要么紧跟习题出现（同父节下有 exercise 兄弟），要么标题就是「答案」/「答案与解析」这种词。
 */
const ANSWER_RE = /^\s*(?:参考)?答案(?:\s*(?:与|和|及)\s*解析)?\s*$|答案与解析|参考答案|答案解析/
const SUMMARY_RE = /小结|疑难点|本章回顾/

function kindOf(title: string): SectionKind {
  if (ANSWER_RE.test(title)) return 'answer'
  if (EXERCISE_RE.test(title)) return 'exercise'
  if (SUMMARY_RE.test(title)) return 'summary'
  return 'content'
}

/**
 * 剥掉 OCR 粘在标题尾巴上的页码（`物理层33`、`数据链路层·.. 50`、`本章小结及疑难点.28`）。
 *
 * 只剥「汉字/全角括号 + 可选点导引 + 1~3 位数字」这种形态：
 * `2.4 IPv6` 的 `6` 前面是 ASCII 字母，不会被误剥。
 */
function stripPageNo(s: string): string {
  return s.replace(/([\u4e00-\u9fff）】」》])\s*(?:[.·…]{1,}\s*)?\d{1,3}\s*$/, '$1')
}

/** 标题清洗：去掉 OCR 残留的尾导引点、页码、行尾标点。 */
function cleanTitle(raw: string): string {
  return stripPageNo(raw)
    .replace(/[\s.·…、,，;；:：\-—–_]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function cjkCount(s: string): number {
  return (s.match(/[\u4e00-\u9fff]/g) ?? []).length
}

function baseOf(label: string): string {
  return label.split('.')[0] ?? ''
}

/**
 * 找正文起点（= 目录/扉页/前言结束的那一行）。
 *
 * 为什么要找它：目录条目和正文标题**同形**（`1.1计算机网络概述`），目录里还有
 * `3.2... 54` 这种丢了标题的残条；不切掉就会按目录再建一遍树——
 * 而且残条会把 `3.2` 这类 label 提前占掉，正文里的同名标题反而被当重复丢掉。
 *
 * 判据：**标题行的下一行就是长句子**。目录条目后面紧跟的仍是短条目（或页码行），
 * 正文标题后面是 ≥25 字的正文。比「后面 N 行里有几条长文本」更准：
 * 那个口径在目录尾部也会满足，于是整段目录被当正文留下（实测：1.1.1 正文被吃掉）。
 */
function labelOfHeading(s: string): string | null {
  const cm = s.match(CHAPTER_RE)
  if (cm) return `第${String(cm[1])}章`
  const sm = s.match(SECTION_RE)
  return sm ? (sm[1] ?? null) : null
}

/** `anc` 是 `desc` 的严格上层标题吗（`1.1` 之于 `1.1.1`、`第1章` 之于 `1.2`） */
function isAncestorLabel(anc: string, desc: string): boolean {
  if (anc.startsWith('第')) {
    const no = anc.replace(/^第/, '').replace(/章$/, '')
    if (desc.startsWith('第')) return false
    return baseOf(desc) === no
  }
  if (desc.startsWith('第')) return false
  return desc.startsWith(`${anc}.`)
}

function findBodyStart(lines: string[]): number {
  const arr = lines
  const isHeadingish = (s: string): boolean => SECTION_RE.test(s) || CHAPTER_RE.test(s)
  let found = 0
  for (let i = 0; i < arr.length; i++) {
    if (!isHeadingish(arr[i] ?? '')) continue
    let k = i + 1
    while (k < arr.length && !(arr[k] ?? '').trim()) k++
    const next = (arr[k] ?? '').trim()
    if (next.length >= 25 && !isHeadingish(next)) {
      // 正文第一行常常是**小节标题**（`1.1计算机网络概述` 的下一行就是 `1.1.1…`），
      // 而真正挨着正文的是 `1.1.1`。只回看一行会把 1.1 整层切掉，
      // 结果是 1.1.1~1.1.8 全挂到章下面（实测：第1章 的 10 个孩子直接变成小节）。
      //
      // 但「回看 N 行」是错的：页码标记不断行，会一路走回**目录尾部**
      // （`1.1.1…·3` / `1.1.2…·5` / `1.2…·8` 也是标题形），这些 label 被预览占用后
      // 正文里的真标题反被当成重复塞进上一节 body（实测：1.1.1 的正文里出现 `1.1.2`）。
      // 所以按**编号祖孙关系**回看：只有上一层标题才带进来，见 `1.1.2` 就停。
      let start = i
      let top = labelOfHeading(lines[i] ?? '')
      for (let back = i - 1; back >= 0 && i - back <= 5; back--) {
        const prev = lines[back] ?? ''
        if (PAGE_MARK_RE.test(prev) || !prev.trim()) continue
        const lab = isHeadingish(prev) ? labelOfHeading(prev) : null
        if (!lab || top === null || !isAncestorLabel(lab, top)) break
        start = back
        top = lab
      }
      found = start
      break
    }
  }
  return extendToOpeningChapter(lines, found, isHeadingish)
}

/**
 * 把起点往前补到「文档开头的那个章标题」。
 *
 * 场景：按章切出来的清洗产物（`vision-clean --pages 63-139`）第一页只有 `# 第3章 数据链路层`，
 * 紧跟其后是「考纲内容」这类**短条目**，不是 ≥25 字的正文。上面那条判据会一路滑到第一个
 * 正文小节（`3.1`），把章标题一起切掉 —— `--chapter 第3章` 便报「没匹配到任何章」，
 * 而列出的「可选」全是被当成章的 3.1 / 3.2…（实测）。
 *
 * 两条限制，缺一条就会把目录当正文：
 *   1. 章标题必须在**开头 3 个非空行**内（整本书的封面/前言不会以章标题打头）；
 *   2. 章标题与起点之间**不能夹目录条目**（`1.1.1计算机网络的概念..3` 这种带页号的标题形行）。
 *      只看条件 1 会栽在「章标题 + 目录块」的开头（测试 1-7 就是这么红的）。
 */
function extendToOpeningChapter(lines: string[], start: number, isHeadingish: (s: string) => boolean): number {
  if (start <= 0) return start
  let head = -1
  let seen = 0
  for (let i = 0; i < start && seen < 3; i++) {
    const s = (lines[i] ?? '').trim()
    if (!s || PAGE_MARK_RE.test(s) || s.startsWith('<!--')) continue
    seen++
    if (CHAPTER_RE.test(s)) {
      head = i
      break
    }
  }
  if (head < 0) return start
  for (let i = head + 1; i < start; i++) {
    const s = (lines[i] ?? '').trim()
    if (s && isHeadingish(s) && TOC_TAIL_RE.test(s)) return start
  }
  return head
}

/** 目录条目尾巴：`..3` / `·5` / `……28`（点导引 + 页码）。 */
const TOC_TAIL_RE = /(?:[.·…]\s*){1,}\d{1,3}\s*$/

/** 章节行 → { level, label, title }；不像标题返回 null。 */
function asSection(
  line: string,
  knownParents?: Set<string>,
): { level: number; label: string; title: string } | null {
  const sm = line.match(SECTION_RE)
  if (!sm) return null
  const label = sm[1] ?? ''
  const title = cleanTitle(sm[2] ?? '')
  // `1.5 GHz` 不是标题（小数），但 `5.2UDP` / `3.2组-` 是——OCR 会把标题压成一个词、
  // 甚至压成一个汉字。所以不能只看标题长相：**这个编号有子节（`5.2.1`）就一定是节标题**，
  // 否则 `5.2 UDP`、`5.3 TCP` 整节内容会静默消失（实测：第5章 只剩 5.1/5.4）。
  //
  // 第三条依据：标题是**纯大写**缩写（协议/术语名）。判据只为放过
  // `6.4.3SMTP 和 POP3` 这类「汉字只有 1 个、又没有子节」的标题——原名靠 cjkCount≥2，
  // 它恰好只剩一个「和」，于是整节正文并进上一节 6.4.2（实测：第6章）。
  // 为什么不用「编号连续」放宽：`1.5 GHz` 落在 1.5 节正文里，父级 1 下 1.1~1.4 全都在，
  // 连续性照样成立。
  // 为什么要求「整串不含小写」：`GHz` 里 `GH` 也是连续大写，只看 `[A-Z]{2,}` 会把
  // `5.5 GHz` 误判成标题（测试 1-16 立刻红）。缩写是全大写（`SMTP`/`POP3`/`UDP`），
  // 单位词必带小写（`GHz`/`MHz`），这一条能干净分开。
  const looksAcronym = /[A-Z]{2,}/.test(title) && !/[a-z]/.test(title)
  const looksTitled = cjkCount(title) >= 2 || looksAcronym
  if (!looksTitled && !(knownParents?.has(label) ?? false)) return null
  if (title.length > 30) return null
  if (/[。；，]$/.test(title)) return null
  return { level: label.split('.').length - 1, label, title: title || label }
}

/** 一组的众数；并列时取更短的（噪声常表现为多出字符）。 */
function modeTitle(cands: string[]): string {
  const freq = new Map<string, number>()
  for (const c of cands) {
    if (!c) continue
    freq.set(c, (freq.get(c) ?? 0) + 1)
  }
  const best = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
  return best[0]?.[0] ?? ''
}

function buildTree(sections: Array<Omit<OutlineSection, 'children'>>): OutlineSection[] {
  const roots: OutlineSection[] = []
  const stack: OutlineSection[] = []
  for (const s of sections) {
    const node: OutlineSection = { ...s, children: [] }
    while (stack.length && (stack[stack.length - 1]?.level ?? -1) >= node.level) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent) parent.children.push(node)
    else roots.push(node)
    stack.push(node)
  }
  return roots
}

/**
 * 从 ParsedDocument 建章节树。
 *
 * 只保留「有正文或有子节」的段落——页眉、页码行、目录都被剔掉，不会变成空节点。
 */
export function buildOutline(doc: ParsedDocument, opts: OutlineOptions = {}): OutlineSection[] {
  const maxLevel = opts.maxLevel ?? 2
  const all = doc.markdown.split('\n')
  // 目录/扉页/前言在正文起点之前，整段丢掉（目录条目与正文标题同形，留着会重复建树）
  const lines = all.slice(findBodyStart(all))

  // 第一遍：按章号收集标题变体，众数当章名（页眉每次 OCR 噪声不同，不能按字符串计数）
  const chapterTitles = new Map<string, string[]>()
  for (const line of lines) {
    const cm = line.match(CHAPTER_RE)
    if (!cm) continue
    const no = String(cm[1])
    const t = cleanTitle(cm[2] ?? '').replace(/^\s*[^\u4e00-\u9fff]+/, '')
    if (cjkCount(t) < 2) continue
    const arr = chapterTitles.get(no) ?? []
    arr.push(t)
    chapterTitles.set(no, arr)
  }
  const chapterName = new Map<string, string>()
  for (const [no, cands] of chapterTitles) chapterName.set(no, modeTitle(cands))

  // 预扫一遍「哪些编号有子节」：`5.2.1` 出现即证明 `5.2` 是节标题，哪怕它的标题被 OCR
  // 压成 `UDP` 或 `组-`。这是 `asSection` 认标题的第二条依据（见其注释）。
  const knownParents = new Set<string>()
  for (const line of lines) {
    const sm = line.match(SECTION_RE)
    const lab = sm?.[1]
    if (!lab) continue
    const dot = lab.lastIndexOf('.')
    if (dot > 0) knownParents.add(lab.slice(0, dot))
  }

  const draft: Array<Omit<OutlineSection, 'children'>> = []
  const seenLabel = new Set<string>()
  const emittedChapter = new Set<string>()
  let page = 1
  let cur: Omit<OutlineSection, 'children'> | null = null
  let chapterBase: string | null = null
  const buf: string[] = []
  /** 每行正文对应的页码，与 `buf` 一一对应（`page_to` 要按最后一行算，不是按 flush 时的页码） */
  const bufPages: number[] = []

  const flush = (): void => {
    if (cur) {
      cur.body = buf.join('\n').trim()
      // **不能**用 flush 时的 `page`：那是「下一个标题所在页」。
      // 实测 1.1.7 因此把 page_to 算成 35，而它的正文只到 28——多出来的 6 页是
      // 1.2 的正文，按章批量视觉转录时白烧 6 次调用（每次 40s）。
      cur.page_to = bufPages.length ? Math.max(cur.page_from, bufPages[bufPages.length - 1]!) : cur.page_from
      draft.push(cur)
    }
    cur = null
    buf.length = 0
    bufPages.length = 0
  }

  for (const line of lines) {
    const pm = line.match(PAGE_MARK_RE)
    if (pm) {
      page = Number(pm[1])
      continue
    }

    const cm = line.match(CHAPTER_RE)
    if (cm) {
      chapterBase = String(cm[1])
      if (emittedChapter.has(chapterBase)) continue // 页眉，整行丢弃
      const name = chapterName.get(chapterBase)
      if (name) {
        flush()
        emittedChapter.add(chapterBase)
        cur = {
          level: 0,
          label: `第${chapterBase}章`,
          title: name,
          kind: kindOf(name),
          page_from: page,
          page_to: page,
          body: '',
        }
        continue
      }
      // 众数为空（章名全是噪声）：当页眉丢弃
      continue
    }

    const h = asSection(line, knownParents)
    // 章切换有两条路（都来自实测）：
    //   ① 见到 `第N章` 行——但它常被 OCR 打散、甚至被目录块吞掉；
    //   ② **用节编号反推**：`2.1 通信基础` 出现时章号还是 1，说明卡在「章首那页没有可识别页眉」。
    //      编号比当前章大就切过去；比当前章小的是串页/回顾页，按正文丢掉。
    if (h && chapterName.size > 0) {
      const base = baseOf(h.label)
      if (base !== chapterBase) {
        const n = Number(base)
        const curN = chapterBase === null ? -1 : Number(chapterBase)
        if (Number.isFinite(n) && n > curN && !emittedChapter.has(base)) {
          flush()
          chapterBase = base
          emittedChapter.add(base)
          cur = {
            level: 0,
            label: `第${base}章`,
            title: chapterName.get(base) ?? `第${base}章`,
            kind: kindOf(chapterName.get(base) ?? ''),
            page_from: page,
            page_to: page,
            body: '',
          }
        } else if (chapterBase !== null) {
          // 已发过的章/更小的章号 → 串页、页眉、回顾，按正文处理
          if (cur) { buf.push(line); bufPages.push(page) }
          continue
        }
      }
    }
    if (!h || h.level > maxLevel || seenLabel.has(h.label)) {
      if (cur) { buf.push(line); bufPages.push(page) }
      continue
    }
    seenLabel.add(h.label)
    flush()
    cur = {
      level: h.level,
      label: h.label,
      title: h.title,
      kind: kindOf(h.title),
      page_from: page,
      page_to: page,
      body: '',
    }
  }
  flush()

  return buildTree(draft)
}

export interface FlatSection extends OutlineSection {
  /** 从根到本节标题的路径，用于比对与展示 */
  path: string
  /** 归一化路径键（建节点去重用） */
  path_key: string
  depth: number
}

/**
 * `--chapter` 选择器：`第3章` / `第3章 数据链路层` / `数据链路层` 都认。
 *
 * 曾经写成「先 replace 掉 `第N章` 前缀，再 title.startsWith(剩下的)」——`第3章` 被替换成
 * 空串，而 `startsWith('')` **恒为真**，于是 `--chapter` 等于没写：要第3章、实际抽了 1.1.1，
 * 一路 create 到底白跑 88 秒，还看不出哪里错（日志里每行看着都「合理」）。
 */
export function chapterMatches(ch: OutlineSection, sel: string): boolean {
  const m = sel.trim().match(/^第\s*([0-9]{1,3})\s*章\s*(.*)$/)
  if (m) {
    if (ch.label !== `第${m[1]}章`) return false
    const rest = (m[2] ?? '').trim()
    return rest.length === 0 || titleKey(ch.title).includes(titleKey(rest))
  }
  const key = titleKey(sel)
  return key.length > 0 && titleKey(ch.title).includes(key)
}

/** 按选择器过滤（空结果由调用方报错，别静默当成「全书」）。 */
export function selectChapters(tree: OutlineSection[], sel: string): OutlineSection[] {
  return tree.filter((ch) => chapterMatches(ch, sel))
}

/** 把树摊平，补上 path / path_key。 */export function flattenOutline(tree: OutlineSection[], prefix: string[] = []): FlatSection[] {
  const out: FlatSection[] = []
  for (const node of tree) {
    const pathArr = [...prefix, node.title]
    out.push({
      ...node,
      path: pathArr.join(' / '),
      path_key: pathArr.map(titleKey).join('/'),
      depth: pathArr.length,
    })
    out.push(...flattenOutline(node.children, pathArr))
  }
  return out
}

/**
 * 标题归一化（比对用的身份键）。
 *
 * 去空白、去标点（含全角）、折叠大小写，并剥掉「第X章」「1.1.1」这类编号前缀——
 * 同一节点在书里叫 `1.1.1计算机网络的概念`、在库里可能就叫 `计算机网络的概念`。
 */
export function titleKey(title: string): string {
  return title
    .replace(/^第\s*[0-9一二三四五六七八九十]+\s*章\s*/, '')
    .replace(/^\d{1,2}(?:\.\d{1,2}){0,3}\s*/, '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[.,;:!?'"`~()\[\]{}<>《》「」『』（）【】、，。：；！？·…—\-_/\\|+*=@#$%^&]/g, '')
    .trim()
}
