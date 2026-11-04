// Markdown ⇄ TipTap 文档树 双向转换（自研，不引 tiptap-markdown）。
//
// 为什么要自己写：本项目的 Markdown 有两个**非标准**语法必须精确保真——
//   - 行内公式 `$..$` / 块级公式 `$$..$$`（库里大量使用 \dfrac、\begin{vmatrix} 等复杂 LaTeX）
//   - 挖空 `==内容|提示==`
// 通用转换器（如 tiptap-markdown）不认识这两个，往返一次就会把它们当普通文本吃掉。
// 自己写可以精确控制 token 优先级与转义，代价是要自己覆盖常见块级语法。
//
// 设计原则：**Markdown 是唯一真相源**。编辑态只在内存里有文档树，
// 一旦保存就序列化回 Markdown 存进 `content` 字段——
// 这样 MarkdownView（阅读/挖空/翻卡三模式）、MCP 工具、AI 拆解全部无感。

import type { JSONContent } from '@tiptap/core'

/** 行内 Markdown 解析：把一段文本切成 TipTap 的 inline 节点数组。 */
export function parseInline(text: string): JSONContent[] {
  const out: JSONContent[] = []
  let buf = ''
  let i = 0

  const flush = () => {
    if (buf) {
      out.push({ type: 'text', text: buf })
      buf = ''
    }
  }

  while (i < text.length) {
    const rest = text.slice(i)

    // 1) 行内公式 $...$（先于其它规则，避免 $ 被当普通字符）
    //    要求：$ 后不是空格、内部不含换行、闭合 $ 后不是数字（规避 $5 这类金额）
    const mathM = /^\$([^$\n]+?)\$(?!\d)/.exec(rest)
    if (mathM) {
      flush()
      out.push({ type: 'inlineMath', attrs: { latex: mathM[1] ?? '' } })
      i += mathM[0].length
      continue
    }

    // 2) 挖空 ==内容== 或 ==内容|提示==
    const clozeM = /^==([^=]+?)==/.exec(rest)
    if (clozeM) {
      flush()
      const raw = clozeM[1] ?? ''
      const bar = raw.indexOf('|')
      out.push({
        type: 'cloze',
        attrs: {
          answer: bar >= 0 ? raw.slice(0, bar) : raw,
          hint: bar >= 0 ? raw.slice(bar + 1) : '',
        },
      })
      i += clozeM[0].length
      continue
    }

    // 3) 图片 ![alt](url)
    const imgM = /^!\[([^\]]*)\]\(([^)\s]+)\)/.exec(rest)
    if (imgM) {
      flush()
      out.push({ type: 'image', attrs: { src: imgM[2] ?? '', alt: imgM[1] ?? '', title: null } })
      i += imgM[0].length
      continue
    }

    // 4) 链接 [text](url)
    const linkM = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(rest)
    if (linkM) {
      flush()
      out.push({
        type: 'text',
        text: linkM[1] ?? '',
        marks: [{ type: 'link', attrs: { href: linkM[2] ?? '', target: '_blank' } }],
      })
      i += linkM[0].length
      continue
    }

    // 5) 行内代码 `code`
    const codeM = /^`([^`]+)`/.exec(rest)
    if (codeM) {
      flush()
      out.push({ type: 'text', text: codeM[1] ?? '', marks: [{ type: 'code' }] })
      i += codeM[0].length
      continue
    }

    // 6) 加粗 **x** / __x__
    const boldM = /^(\*\*|__)(.+?)\1/.exec(rest)
    if (boldM) {
      flush()
      for (const child of parseInline(boldM[2] ?? '')) {
        out.push({
          ...child,
          marks: [...(child.marks ?? []), { type: 'bold' }],
        })
      }
      i += boldM[0].length
      continue
    }

    // 7) 斜体 *x*（**只用 `*`，不支持 `_`**）
    //
    // 为什么禁用 `_` 作为斜体标记：真实知识点里 `sig_atomic_t`、`sem_wait`、
    // `SIG_BLOCK / SIG_UNBLOCK` 这类标识符满地都是，而 `_` 强调在 Markdown 里
    // 需要「词边界」才生效。通用解析器常把它们误判成强调，把
    // `SIG_BLOCK...SIG_UNBLOCK` 中间整段吃成斜体 —— 这是最典型的翻车点。
    // 只用 `*` 且要求前后不是字母数字 / 下划线，即可彻底规避。
    const emM = /^\*(?!\*)([^*\n]+?)\*(?!\*)/.exec(rest)
    const emTail = (emM?.[1] ?? '').slice(-1)
    if (emM && !/\w/.test(text[i - 1] ?? '') && !/[\w_]/.test(emTail)) {
      flush()
      for (const child of parseInline(emM[1] ?? '')) {
        out.push({
          ...child,
          marks: [...(child.marks ?? []), { type: 'italic' }],
        })
      }
      i += emM[0].length
      continue
    }

    // 8) 删除线 ~~x~~
    const delM = /^~~(.+?)~~/.exec(rest)
    if (delM) {
      flush()
      for (const child of parseInline(delM[1] ?? '')) {
        out.push({
          ...child,
          marks: [...(child.marks ?? []), { type: 'strike' }],
        })
      }
      i += delM[0].length
      continue
    }

    // 9) 转义字符 \$ \* 等
    const escM = /^\\([\\`*_{}[\]()#+\-.!>$|~])/.exec(rest)
    if (escM) {
      buf += escM[1] ?? ''
      i += escM[0].length
      continue
    }

    buf += text[i] ?? ''
    i += 1
  }
  flush()
  return out
}

/** 是否是一个「分隔行」（|---|:--:|） */
function isTableDelim(line: string): boolean {
  return /^\s*\|?[\s:-]*-[\s|:-]*\|?\s*$/.test(line) && line.includes('-')
}

/** 拆分表格行成单元格（去掉首尾竖线）。 */
function splitRow(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  return s.split('|').map((c) => c.trim())
}

/** 把一段 Markdown 文本解析为 TipTap 的 doc 节点。 */
export function markdownToDoc(markdown: string): JSONContent {
  const lines = (markdown ?? '').replace(/\r\n/g, '\n').split('\n')
  const content: JSONContent[] = []
  let i = 0

  /** 收集到下一个块级起点为止的连续行（用于段落、列表项内的多行文本）。 */
  const takeParagraph = (): string[] => {
    const buf: string[] = []
    while (i < lines.length) {
      const l = lines[i] ?? ''
      // 遇到块级起点就停
      if (/^\s*```/.test(l)) break
      if (/^\s*(#{1,6})\s/.test(l)) break
      if (/^\s*([-*+]|\d+\.)\s/.test(l)) break
      if (/^\s*>/.test(l)) break
      if (/^\s*\|.*\|/.test(l)) break
      if (/^\s*(\$\$|\\\[)/.test(l)) break
      if (/^\s*(---|___|\*\*\*)\s*$/.test(l)) break
      if (l.trim() === '') break
      buf.push(l)
      i++
    }
    return buf
  }

  while (i < lines.length) {
    const line = lines[i] ?? ''

    // 空行
    if (line.trim() === '') {
      i++
      continue
    }

    // 代码块 ```
    const fenceM = /^\s*```(\w*)\s*$/.exec(line)
    if (fenceM) {
      const lang = fenceM[1] || ''
      i++
      const code: string[] = []
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? '')) {
        code.push(lines[i] ?? '')
        i++
      }
      i++ // 跳过结束 ```
      content.push({
        type: 'codeBlock',
        attrs: { language: lang || null },
        content: code.length ? [{ type: 'text', text: code.join('\n') }] : [],
      })
      continue
    }

    // 块级公式 $$...$$（可能单行，也可能跨行）
    if (/^\s*\$\$/.test(line)) {
      const first = line.replace(/^\s*\$\$/, '')
      // 单行 $$...$$
      const single = /^(.*?)\$\$\s*$/.exec(first)
      if (single) {
        content.push({ type: 'blockMath', attrs: { latex: (single[1] ?? '').trim() } })
        i++
        continue
      }
      // 跨行
      const buf: string[] = []
      if (first.trim()) buf.push(first)
      i++
      while (i < lines.length && !/\$\$\s*$/.test(lines[i] ?? '')) {
        buf.push(lines[i] ?? '')
        i++
      }
      if (i < lines.length) {
        buf.push((lines[i] ?? '').replace(/\$\$\s*$/, ''))
        i++
      }
      content.push({ type: 'blockMath', attrs: { latex: buf.join('\n').trim() } })
      continue
    }

    // 标题
    const headM = /^(#{1,6})\s+(.*)$/.exec(line)
    if (headM) {
      content.push({
        type: 'heading',
        attrs: { level: (headM[1] ?? '').length },
        content: parseInline((headM[2] ?? '').trim()),
      })
      i++
      continue
    }

    // 分隔线
    if (/^\s*(---|___|\*\*\*)\s*$/.test(line)) {
      content.push({ type: 'horizontalRule' })
      i++
      continue
    }

    // 表格
    if (/^\s*\|.*\|/.test(line) && i + 1 < lines.length && isTableDelim(lines[i + 1] ?? '')) {
      const header = splitRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && /^\s*\|.*\|/.test(lines[i] ?? '')) {
        rows.push(splitRow(lines[i] ?? ''))
        i++
      }
      const cell = (t: string): JSONContent => ({
        type: 'tableCell',
        content: [{ type: 'paragraph', content: parseInline(t) }],
      })
      content.push({
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: header.map((t) => ({ ...cell(t), type: 'tableHeader' })),
          },
          ...rows.map((r) => ({ type: 'tableRow', content: r.map(cell) })),
        ],
      })
      continue
    }

    // 引用
    if (/^\s*>/.test(line)) {
      const buf: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i] ?? '')) {
        buf.push((lines[i] ?? '').replace(/^\s*>\s?/, ''))
        i++
      }
      const inner = markdownToDoc(buf.join('\n'))
      content.push({
        type: 'blockquote',
        content: inner.content?.length ? inner.content : [{ type: 'paragraph' }],
      })
      continue
    }

    // 任务列表
    if (/^\s*[-*+]\s+\[[ xX]\]\s/.test(line)) {
      const items: JSONContent[] = []
      while (i < lines.length && /^\s*[-*+]\s+\[[ xX]\]\s/.test(lines[i] ?? '')) {
        const m = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(lines[i] ?? '')
        items.push({
          type: 'taskItem',
          attrs: { checked: (m?.[1] ?? '').toLowerCase() === 'x' },
          content: [{ type: 'paragraph', content: parseInline(m?.[2] ?? '') }],
        })
        i++
      }
      content.push({ type: 'taskList', content: items })
      continue
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: JSONContent[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? '') && !/\[[ xX]\]/.test(lines[i] ?? '')) {
        const text = (lines[i] ?? '').replace(/^\s*[-*+]\s+/, '')
        i++
        const sub = takeParagraph()
        const paraText = [text, ...sub].join('\n')
        items.push({
          type: 'listItem',
          content: [{ type: 'paragraph', content: parseInline(paraText) }],
        })
      }
      content.push({ type: 'bulletList', content: items })
      continue
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: JSONContent[] = []
      let start = Number(/^\s*(\d+)\./.exec(line)?.[1] ?? 1)
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        const text = (lines[i] ?? '').replace(/^\s*\d+\.\s+/, '')
        i++
        const sub = takeParagraph()
        const paraText = [text, ...sub].join('\n')
        items.push({
          type: 'listItem',
          content: [{ type: 'paragraph', content: parseInline(paraText) }],
        })
      }
      content.push({ type: 'orderedList', attrs: { start }, content: items })
      continue
    }

    // 普通段落
    const para = takeParagraph()
    if (para.length > 0) {
      content.push({ type: 'paragraph', content: parseInline(para.join('\n')) })
    } else {
      // 兜底：至少前进一行，避免死循环
      content.push({ type: 'paragraph', content: parseInline(line) })
      i++
    }
  }

  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] }
}

/**
 * 最小转义：普通文本序列化回 Markdown 时，只转义**真的会破坏解析**的字符。
 *
 * 踩过的两个坑：
 * 1. **无脑转义 `[ ] _ \` 是错的**：真实知识点正文里到处是 `[a,b]`（区间）、
 *    `_exit()`（函数名）、`\cos`（LaTeX 残留），转义后 `\[a,b\]` / `\_exit` / `\\cos`
 *    ——**显示上就已经错了**，比格式差异更严重。
 * 2. **「成对则转义」的启发式同样是错的**：`SIG_BLOCK / SIG_UNBLOCK` 里的下划线
 *    会被误判成强调标记，变成 `SIG*BLOCK`，把标识符改烂了。
 *
 * 最终规则（极简）：**只转义反引号和可能构成链接的 `[`**。
 * - 反引号：单个就能开启行内代码，必须转义。
 * - `[`：仅当后面紧跟 `(`（链接）或 `^`（脚注）时才转义。
 *   注意**不包括 `]`**——`flag[]`、`arr[]` 这类空下标写法在正文里很常见，
 *   转义成 `flag\[]` 是可见的损坏。
 * - `_` `*` `~` `\` `]`：**一律不转义**。真要构成强调，解析器会自行识别；
 *   而这些字符在正文里更常见的身份是标识符与数学符号，转义只会造成可见的损坏。
 */
function escapeText(t: string): string {
  let out = ''
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    const next = t[i + 1]
    if (c === '`') {
      out += '\\`'
    } else if (c === '[' && (next === '(' || next === '^')) {
      out += '\\['
    } else {
      out += c
    }
  }
  return out
}

/** 序列化 inline 节点为 Markdown 文本。 */
/** 一段连续内联节点共用的标记（决定外层包裹符号）。 */
interface InlineMarks {
  bold: boolean
  italic: boolean
  strike: boolean
  code: boolean
  /** 链接地址；null = 不在链接里 */
  link: string | null
}

function marksOf(n: JSONContent): InlineMarks {
  const list = n.marks ?? []
  const types = new Set(list.map((m) => m.type))
  const link = list.find((m) => m.type === 'link')
  return {
    bold: types.has('bold'),
    italic: types.has('italic'),
    strike: types.has('strike'),
    code: types.has('code'),
    link: link ? String(link.attrs?.href ?? '') : null,
  }
}

/** 两段标记是否相同（决定能否合并成一个包裹）。 */
function marksKey(m: InlineMarks): string {
  return `${m.bold ? 1 : 0}${m.italic ? 1 : 0}${m.strike ? 1 : 0}${m.code ? 1 : 0}|${m.link ?? ''}`
}

function wrapOpen(m: InlineMarks): string {
  // 行内码的包裹在内容里做（`code`），外面不能再套强调
  if (m.code) return ''
  return (
    (m.bold ? '**' : '') +
    (m.italic ? '*' : '') +
    (m.strike ? '~~' : '') +
    (m.link !== null ? '[' : '')
  )
}

function wrapClose(m: InlineMarks): string {
  if (m.code) return ''
  return (
    (m.link !== null ? `](${m.link})` : '') +
    (m.strike ? '~~' : '') +
    (m.italic ? '*' : '') +
    (m.bold ? '**' : '')
  )
}

/** 单个内联节点的正文（不含外层标记包裹）。 */
function inlineBody(n: JSONContent, m: InlineMarks): string {
  if (n.type === 'text') {
    const t = n.text ?? ''
    if (m.code) {
      // 行内代码：内容原样，用反引号包裹（内容含反引号时退化为双反引号）
      const fence = t.includes('`') ? '``' : '`'
      return fence + t + fence
    }
    return escapeText(t)
  }
  if (n.type === 'inlineMath') return '$' + String(n.attrs?.latex ?? '') + '$'
  if (n.type === 'cloze') {
    const answer = String(n.attrs?.answer ?? '')
    const hint = String(n.attrs?.hint ?? '')
    return '==' + answer + (hint ? '|' + hint : '') + '=='
  }
  if (n.type === 'image') return `![${n.attrs?.alt ?? ''}](${n.attrs?.src ?? ''})`
  if (n.content) return serializeInline(n.content)
  return ''
}

/**
 * 序列化一段内联内容。
 *
 * 关键点：**标记按「连续同标记段」包裹，而不是逐节点包裹**。
 * 如果逐节点套，`**半径 $R$**` 会被拆成 text + inlineMath 两个节点，
 * 公式节点是「原子节点」不带文本，逐节点写法就变成
 * `**半径 **$R$` —— 加粗范围被公式截断，语义都变了。
 * 真实库里 `**是否收敛到 $f(x)$**` 这种写法很常见，必须按段合并。
 */
function serializeInline(nodes: JSONContent[] | undefined): string {
  if (!nodes) return ''
  let out = ''
  let cur: InlineMarks | null = null
  let curKey = ''
  const close = (): void => {
    if (cur) {
      out += wrapClose(cur)
      cur = null
      curKey = ''
    }
  }
  for (const n of nodes) {
    // 硬换行会切断标记段（`<br>` 不可能在加粗里跨行还保持原样）
    if (n.type === 'hardBreak') {
      close()
      out += '\n'
      continue
    }
    const m = marksOf(n)
    const k = marksKey(m)
    if (k !== curKey) {
      close()
      cur = m
      curKey = k
      out += wrapOpen(m)
    }
    out += inlineBody(n, m)
  }
  close()
  return out
}

/** 把 TipTap doc 节点序列化为 Markdown。 */
export function docToMarkdown(doc: JSONContent): string {
  const blocks: string[] = []

  const walkBlocks = (nodes: JSONContent[] | undefined, indent = ''): void => {
    for (const n of nodes ?? []) {
      switch (n.type) {
        case 'paragraph': {
          const t = serializeInline(n.content)
          blocks.push(indent + t)
          break
        }
        case 'heading': {
          const lvl = Number(n.attrs?.level ?? 1)
          blocks.push(indent + '#'.repeat(lvl) + ' ' + serializeInline(n.content))
          break
        }
        case 'codeBlock': {
          const lang = n.attrs?.language ? String(n.attrs.language) : ''
          const code = (n.content ?? []).map((c) => c.text ?? '').join('\n')
          blocks.push('```' + lang + '\n' + code + '\n```')
          break
        }
        case 'blockMath':
          blocks.push('$$' + String(n.attrs?.latex ?? '') + '$$')
          break
        case 'blockquote': {
          const inner = docToMarkdown({ type: 'doc', content: n.content ?? [] })
          blocks.push(
            inner
              .split('\n')
              .map((l) => '> ' + l)
              .join('\n'),
          )
          break
        }
        // ⚠️ 列表 / 任务列表 / 表格这三类**多行块**必须整体作为**一个** block 输出。
        //
        // 踩过大坑：曾经把每一行/每一项单独 `blocks.push(...)`，最后 `join('\n\n')`
        // 会在行与行之间插入空行 —— 于是
        //   `|a|b|\n|---|---|` 变成 `|a|b|\n\n|---|---|`
        // 而 GFM 表格要求分隔行**紧邻**表头，隔了空行就再也不是表格，
        // 重新解析时整张表退化成若干段落 —— 表现就是「编辑时好好的，一刷新表格没了」，
        // 而且数据已被写坏。列表同理（会被拆成 loose list，`<li>` 里多包一层 `<p>`）。
        // 记法：**块与块之间才用空行；一个块内部只准用单换行。**
        case 'bulletList': {
          const lines: string[] = []
          for (const item of n.content ?? []) {
            lines.push('- ' + serializeListItem(item).replace(/\n/g, '\n  '))
          }
          if (lines.length) blocks.push(lines.join('\n'))
          break
        }
        case 'orderedList': {
          const start = Number(n.attrs?.start ?? 1)
          const lines = (n.content ?? []).map(
            (item, idx) => `${start + idx}. ` + serializeListItem(item).replace(/\n/g, '\n   '),
          )
          if (lines.length) blocks.push(lines.join('\n'))
          break
        }
        case 'taskList': {
          const lines: string[] = []
          for (const item of n.content ?? []) {
            const checked = !!item.attrs?.checked
            lines.push(`- [${checked ? 'x' : ' '}] ` + serializeListItem(item).replace(/\n/g, '\n  '))
          }
          if (lines.length) blocks.push(lines.join('\n'))
          break
        }
        case 'table': {
          const rows = n.content ?? []
          if (rows.length === 0) break
          const renderRow = (r: JSONContent): string =>
            '|' +
            (r.content ?? [])
              .map((c) => serializeInline(c.content?.[0]?.content ?? []).replace(/\|/g, '\\|'))
              .join('|') +
            '|'
          const header = rows[0] ?? { type: 'tableRow' }
          const colCount = (header.content ?? []).length
          // 分隔行保持紧凑写法 `|---|---|`，与库中既有内容一致，减少无意义 diff。
          const lines = [renderRow(header), '|' + Array(colCount).fill('---').join('|') + '|']
          for (const r of rows.slice(1)) lines.push(renderRow(r))
          blocks.push(lines.join('\n'))
          break
        }
        case 'horizontalRule':
          blocks.push('---')
          break
        case 'image':
          blocks.push(`![${n.attrs?.alt ?? ''}](${n.attrs?.src ?? ''})`)
          break
        default: {
          // 未识别的块：有文本就落成段落，有子节点就递归
          const t = serializeInline(n.content)
          if (t) blocks.push(indent + t)
          else if (n.content) walkBlocks(n.content, indent)
        }
      }
    }
  }

  /** 列表项：取第一个段落作为主行，其余段落缩进追加。 */
  const serializeListItem = (item: JSONContent): string => {
    const paras = (item.content ?? []).filter((c) => c.type === 'paragraph')
    if (paras.length === 0) return ''
    return paras.map((p, idx) => (idx === 0 ? serializeInline(p.content) : '\n' + serializeInline(p.content))).join('')
  }

  walkBlocks(doc.content)
  // 块之间空一行；去掉尾部多余空行
  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trimEnd()
}
