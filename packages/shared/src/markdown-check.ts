// Markdown / LaTeX 渲染体检（R28）。
//
// 目标：AI 通过 MCP 写入正文后，**立刻**知道这段 Markdown 会不会渲染坏——
// 公式有没有语法错、定界符有没有漏配对、代码围栏有没有忘记闭合。
// 此前这类问题只能靠人打开详情页肉眼发现（公式显示成红色报错、或原样吐出 `$$`）。
//
// 为什么放在 shared：core（写路径）产生结果、web（读/编辑）将来也要用同一套规则，
// 而 web 不依赖 core。纯函数 + katex（与前端渲染同一个引擎，保证「体检结论 = 用户看到的」）。
//
// ## 判定口径（与 `apps/web/src/components/MarkdownView.tsx` 的 marked 配置对齐）
//
// 前端用的是 `markedKatex({ throwOnError: false, output: 'html', nonStandard: true })`
// + `breaks: true`。它的分隔符规则（见 marked-katex-extension 源码）是：
// - 行内：`$...$` / `$$...$$`，**不跨行**，`\$` 是转义，开符后不能紧跟 `$`；
// - 块级：开符行**只有** `$` 或 `$$`（行首行尾都不能有空白），闭符行同理，
//   中间内容可含空行；空块（没有任何内容）**不会**被识别；块级标记在段落中间
//   也不会被识别（会被并进段落原样显示）。
// 于是下面这些「看起来没问题、实际原样显示」的写法都会被报出来：
// `$$ ` 行尾带空格 / 段落中间直接跟 `$$` / 闭合行带尾随空格 / 空块。
//
// 分类原则：**errors 只放「一定渲染坏」的**（katex 解析失败、公式块没闭合、围栏没闭合），
// warnings 放「大概率是笔误、但也可能是本意」的（孤立的 `$`、`$5 和 $6` 这种被误当成公式的）。

import katex from 'katex'

export interface MarkdownIssue {
  kind:
    /** katex 解析失败（公式语法错）。 */
    | 'math-parse'
    /** 公式块开了没闭合（含「闭合行带尾随空白」这种隐性未闭合）。 */
    | 'math-unclosed'
    /**
     * 表格单元格里的公式含未转义的 `|`（如 `$|x|$`）。
     *
     * 这是真库实测挖出来的：markdown 表格**先按 `|` 切单元格**，再对单元格内容跑行内解析，
     * 于是 `$|x|$` 被切成 `$`、`x`、`$` 三段——公式不渲染，整行单元格还会错位。
     * 表格之外 `$|x|$` 是正常的，所以只在表格行里报。
     */
    | 'math-table-pipe'
    /** 定界符可疑：孤立 `$`、公式块前缺空行、katex 风格警告等。 */
    | 'math-suspicious'
    /** 空公式块 / 空公式。 */
    | 'math-empty'
    /** 代码围栏没闭合。 */
    | 'fence-unclosed'
  /** 1-based 行号（块级公式报开符所在行）。 */
  line: number
  /** 给人/AI 看的说明（中文 + katex 原始英文报错）。 */
  message: string
  /** 出问题的原文片段（已 trim、截断到 ~120 字符），便于直接搜索定位。 */
  source?: string
  /** 复合检查（题目多字段）时：问题出在哪个字段，如 `content` / `options[2]`。 */
  field?: string
}

export interface MarkdownCheckStats {
  lines: number
  /** 识别到的公式总数（不含代码块/行内代码里的）。 */
  formulas: number
  inline_formulas: number
  block_formulas: number
  code_fences: number
}

export interface MarkdownCheckResult {
  /** 没有 error 级问题。warnings 不影响它。 */
  ok: boolean
  errors: MarkdownIssue[]
  warnings: MarkdownIssue[]
  stats: MarkdownCheckStats
  /** 复合检查时：本次实际检查过的非空字段名。 */
  fields?: string[]
}

/** 要检查的一个字段（题目有题干/选项/解析等多个 Markdown 字段）。 */
export interface MarkdownField {
  field: string
  text?: string | null
}

/** 结果里最多列这么多条，避免一个烂文档刷爆上下文。 */
const MAX_ISSUES = 20
/** `source` 片段的最大长度。 */
const MAX_SOURCE = 120

/** 代码围栏开符：最多 3 个缩进 + 3 个以上 ` 或 ~。 */
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
/** 代码围栏闭符：同字符、长度不短于开符、行内无其它内容。 */
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/
/** 独占一行的公式分隔符（行首行尾都不许有空白，与 blockRule 一致）。 */
const BLOCK_DELIM_RE = /^(\${1,2})$/
/** 同样的分隔符但**行尾有空白**——marked 认不出来，是本文件要抓的典型隐性错误。 */
const BLOCK_DELIM_DIRTY_RE = /^(\${1,2})[ \t]+$/
/** 引用前缀（`> ` / `> > `），剥掉后再判断块级/行内。 */
const QUOTE_PREFIX_RE = /^\s*(?:>\s?)+/
/** 行内公式：与 marked-katex-extension 的 inlineRuleNonStandard **逐字一致**。 */
const INLINE_MATH_RE = /^(\${1,2})(?!\$)((?:\\.|[^\\\n])*?(?:\\.|[^\\\n$]))\1/
/** 行内代码 span（其中的 `$` 不参与公式识别）。 */
const INLINE_CODE_RE = /(`+)[^`]*?\1/g
/**
 * 这些开头说明上一行是**块级结构**（标题/列表/引用/表格/HTML/围栏），
 * 后面紧跟 `$$` 仍能起一个块——不会并进段落。
 */
const BLOCK_MARKER_RE = /^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||<|`{3,}|~{3,})/
/** 纯分隔符行（上一块公式的闭符）：后面接新公式块是合法的。 */
const PURE_DELIM_LINE_RE = /^\s*\${1,2}\s*$/
/** GFM 表格的对齐行（`| --- | :--: |`）。 */
const TABLE_DELIM_ROW_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/

const truncate = (s: string): string => (s.length > MAX_SOURCE ? s.slice(0, MAX_SOURCE) + '…' : s)

/**
 * 用 katex 校验一条公式。
 *
 * `throwOnError: true` 才能拿到确定性的「渲染失败」结论——前端虽然用的是
 * `throwOnError: false`，但那只是把错误**画成红色**（块级公式甚至没有 katex-error 类名，
 * 只是 `color:#cc0000`），解析器判定是同一个。
 * `strict` 回调收集「风格警告」（如数学模式里写中文），不让它们变成错误，也不往 stderr 刷日志。
 */
function checkFormula(tex: string, displayMode: boolean): { error?: string; warnings: string[] } {
  const warnings: string[] = []
  try {
    katex.renderToString(tex, {
      throwOnError: true,
      displayMode,
      output: 'html',
      strict: (code: string, msg: string) => {
        warnings.push(`${code}: ${msg}`)
        return 'ignore'
      },
    })
    return { warnings }
  } catch (e) {
    // katex 用 U+0332（组合下划线）标出出错位置，直接塞给模型会变成乱码般的「\̲f̲r̲a̲q̲」，去掉它。
    const raw = e instanceof Error ? e.message : String(e)
    const msg = raw.replace(/\u0332/g, '')
    return { error: msg, warnings }
  }
}

/** 行内代码替换成等长空白：既保留列位置，又不会被当成公式分隔符。 */
function blankInlineCode(line: string): string {
  return line.replace(INLINE_CODE_RE, (m) => ' '.repeat(m.length))
}

/** 该位置上的 `$` 是否被奇数个反斜杠转义。 */
function isEscaped(s: string, idx: number): boolean {
  let n = 0
  for (let i = idx - 1; i >= 0 && s[i] === '\\'; i--) n++
  return n % 2 === 1
}

function stripQuote(line: string): string {
  const m = QUOTE_PREFIX_RE.exec(line)
  return m ? line.slice(m[0].length) : line
}

interface ClosingInfo {
  /** 闭符所在行（0-based）。 */
  foundAt: number | null
  /** 「看起来是闭符但行尾有空白」所在行（1-based）。 */
  dirtyAt: number | null
  content: string
}

/**
 * 从 `from` 行起找块级公式的闭符行（必须**独占一行**且与开符完全相同）。
 */
function findClosing(lines: string[], from: number, delim: string): ClosingInfo {
  for (let j = from; j < lines.length; j++) {
    const body = stripQuote(lines[j] ?? '')
    if (body === delim) {
      return { foundAt: j, dirtyAt: null, content: lines.slice(from, j).join('\n') }
    }
    const dirty = BLOCK_DELIM_DIRTY_RE.exec(body)
    if (dirty?.[1] === delim) {
      // 行尾空白的闭符认不出来 → 视作未闭合（内容仍带回去便于报错定位）
      return { foundAt: null, dirtyAt: j + 1, content: lines.slice(from, j).join('\n') }
    }
  }
  return { foundAt: null, dirtyAt: null, content: '' }
}

/**
 * 这一行是否真的处在 GFM 表格里（表头 + 对齐行之后的任意行）。
 *
 * 为什么要判断「真的在表格里」：`$|x|$` 只有出现在表格行才会被 `|` 切断；
 * 在普通段落里它是正常公式，报错就是误报。
 */
function inTableBody(lines: string[], i: number): boolean {
  if (!/^\s*\|/.test(lines[i] ?? '')) return false
  if (TABLE_DELIM_ROW_RE.test(lines[i + 1] ?? '')) return true // 表头行
  // 表格的最后一行后面是空行/文件尾，所以不能靠「下一行」判断结束——
  // 只要向上能摸到对齐行、且中间都是表格行，就是表格体。
  for (let k = i - 1; k >= 0 && (lines[k] ?? '').trim() !== ''; k--) {
    if (TABLE_DELIM_ROW_RE.test(lines[k] ?? '')) return true
    if (!/^\s*\|/.test(lines[k] ?? '')) return false
  }
  return false
}

function emptyStats(): MarkdownCheckStats {
  return { lines: 0, formulas: 0, inline_formulas: 0, block_formulas: 0, code_fences: 0 }
}

/**
 * 扫描一段 Markdown，返回问题清单与统计（不含 `field` 归属）。
 *
 * 流程：按行扫，维护「是否在围栏内」→ 先试块级公式（独占行）→ 再扫行内公式。
 * 围栏内的一切都跳过（marked 不会在代码块里解析公式）。
 */
function scan(text: string): { issues: MarkdownIssue[]; stats: MarkdownCheckStats } {
  const lines = text.split(/\r?\n/)
  const issues: MarkdownIssue[] = []
  const stats: MarkdownCheckStats = emptyStats()
  stats.lines = lines.length

  /** katex 的 strict 风格警告按 code 去重，只留第一条（否则中文数学会刷屏）。 */
  const strictSeen = new Set<string>()

  const pushStrictWarnings = (warns: string[], line: number, src: string): void => {
    for (const w of warns) {
      const code = w.split(':')[0] ?? w
      if (strictSeen.has(code)) continue
      strictSeen.add(code)
      issues.push({
        kind: 'math-suspicious',
        line,
        message: `第 ${line} 行的公式有可疑写法（katex 风格警告，不阻断渲染）：${w}`,
        source: truncate(src),
      })
    }
  }

  let fence: { char: string; len: number; startLine: number } | null = null
  /** 上一行非空原文——判断「`$$` 前面有没有空行」用。 */
  let lastNonEmpty = ''

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? ''
    const lineNo = i + 1

    // ---- 代码围栏内：只找闭符 ----
    if (fence) {
      const close = FENCE_CLOSE_RE.exec(rawLine)
      if (close?.[1] && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null
      }
      lastNonEmpty = rawLine.trim() === '' ? '' : rawLine
      continue
    }

    // ---- 围栏开符 ----
    const fenceOpen = FENCE_OPEN_RE.exec(rawLine)
    if (fenceOpen?.[1]) {
      // 反引号围栏的 info string 里不允许再出现反引号（CommonMark 规则，避免误判行内代码）
      if (!(fenceOpen[1][0] === '`' && fenceOpen[2]?.includes('`'))) {
        fence = { char: fenceOpen[1][0] ?? '`', len: fenceOpen[1].length, startLine: lineNo }
        stats.code_fences++
        lastNonEmpty = rawLine
        continue
      }
    }

    // ---- 剥引用前缀后再判断（`> $$` 里的块公式是合法的）----
    const body = stripQuote(rawLine)

    // ---- 块级公式：开符行只有 `$` 或 `$$` ----
    const delim = BLOCK_DELIM_RE.exec(body)
    const dirtyDelim = delim ? null : BLOCK_DELIM_DIRTY_RE.exec(body)
    const openToken = delim?.[1] ?? dirtyDelim?.[1]
    if (openToken) {
      // 段落中间直接跟 `$$`：会被并进段落原样显示（块级标记只在块开头生效）。
      // 上一行是标题/列表/引用/表格/围栏/上一块的闭符时不算——那些都是合法的。
      const prevIsPlainText =
        lastNonEmpty !== '' &&
        !BLOCK_MARKER_RE.test(lastNonEmpty) &&
        !PURE_DELIM_LINE_RE.test(lastNonEmpty)
      let consumed = false

      if (dirtyDelim) {
        // 开符行尾随空白 = marked 不认，会原样显示
        const closing = findClosing(lines, i + 1, openToken)
        issues.push({
          kind: 'math-unclosed',
          line: lineNo,
          message:
            `公式开符「${openToken}」所在行**行尾有空白**，marked 不会把它识别为公式块，` +
            `会原样显示成 ${openToken} 文字。请让 ${openToken} 独占一行且行尾不留空白。`,
          source: truncate(rawLine),
        })
        if (closing.foundAt !== null) i = closing.foundAt
        else i = closing.dirtyAt !== null ? closing.dirtyAt - 1 : lines.length
        consumed = true
      } else if (delim && (openToken === '$$' || delimsBothSides(lines, i, openToken))) {
        const closing = findClosing(lines, i + 1, openToken)
        if (closing.foundAt === null) {
          if (closing.dirtyAt === null && openToken === '$') {
            // 单独一个 `$` 且没有闭合行：更可能是评论/占位符里的孤零零美元符，
            // 交给下面的行内扫描报 warning，不要误报成「公式块未闭合」。
          } else {
            issues.push({
              kind: 'math-unclosed',
              line: lineNo,
              message:
                `第 ${lineNo} 行的公式块开符「${openToken}」没有找到闭合行。` +
                `未闭合的公式块会把后面的内容都当成正文原样显示。` +
                (closing.dirtyAt !== null
                  ? `第 ${closing.dirtyAt} 行看起来想闭合，但行尾有空白——闭符必须独占一行且行尾无空白。`
                  : ''),
              source: truncate(rawLine),
            })
            i = closing.dirtyAt !== null ? closing.dirtyAt - 1 : lines.length
            consumed = true
          }
        } else {
          if (prevIsPlainText) {
            issues.push({
              kind: 'math-suspicious',
              line: lineNo,
              message:
                `第 ${lineNo} 行的公式块前没有空行（上一行是正文），marked 会把它并进段落、` +
                `原样显示成 ${openToken} 文字。请在公式块前后各留一个空行。`,
              source: truncate(rawLine),
            })
          }
          const content = closing.content.trim()
          if (content === '') {
            issues.push({
              kind: 'math-empty',
              line: lineNo,
              message: `第 ${lineNo} 行的公式块是空的（开符与闭符之间没有内容），marked 不会渲染它。`,
              source: truncate(rawLine),
            })
          } else {
            stats.formulas++
            stats.block_formulas++
            const r = checkFormula(content, true)
            if (r.error) {
              issues.push({
                kind: 'math-parse',
                line: lineNo,
                message: `第 ${lineNo} 行起的公式块解析失败：${r.error}`,
                source: truncate(content),
              })
            } else {
              pushStrictWarnings(r.warnings, lineNo, content)
            }
          }
          i = closing.foundAt
          consumed = true
        }
      }
      if (consumed) {
        lastNonEmpty = lines[i] ?? rawLine
        continue
      }
    }

    // ---- 行内公式 ----
    const scanLine = blankInlineCode(body)
    /** 表格行：单元格里的 `|` 会先被当作单元格分隔符（见 math-table-pipe 注释）。 */
    const tableRow = inTableBody(lines, i)
    let pos = 0
    let strays = 0
    let firstStrayCol = -1
    while (pos < scanLine.length) {
      const idx = scanLine.indexOf('$', pos)
      if (idx < 0) break
      if (isEscaped(scanLine, idx)) {
        pos = idx + 1
        continue
      }
      const m = INLINE_MATH_RE.exec(scanLine.slice(idx))
      if (!m) {
        if (strays === 0) firstStrayCol = idx
        strays++
        pos = idx + 1
        continue
      }
      const tex = (m[2] ?? '').trim()
      const display = (m[1] ?? '').length === 2
      if (tex === '') {
        issues.push({
          kind: 'math-empty',
          line: lineNo,
          message: `第 ${lineNo} 行有空公式「${m[0]}」（两个分隔符紧挨着），请检查是否漏了内容。`,
          source: truncate(rawLine),
        })
      } else if (tableRow && tex.replace(/\\\|/g, '').includes('|')) {
        // 表格里公式含裸 `|`：markdown 先按 `|` 切单元格，公式会被切成碎片（真库实测过）。
        // 不计入公式数——它确实不会渲染出来。
        issues.push({
          kind: 'math-table-pipe',
          line: lineNo,
          message:
            `第 ${lineNo} 行的表格单元格里，公式「${truncate(tex)}」含**未转义的 |**：` +
            `markdown 表格会先按 | 切单元格，这个公式会被切断、根本不渲染，整行还会错位。` +
            `请把 | 写成 \\vert（如 $\\lvert x\\rvert$）或 \\mid。`,
          source: truncate(tex),
        })
      } else {
        stats.formulas++
        stats.inline_formulas++
        const r = checkFormula(tex, display)
        if (r.error) {
          issues.push({
            kind: 'math-parse',
            line: lineNo,
            message: `第 ${lineNo} 行的行内公式「${truncate(tex)}」解析失败：${r.error}`,
            source: truncate(tex),
          })
        } else {
          pushStrictWarnings(r.warnings, lineNo, tex)
        }
      }
      pos = idx + m[0].length
    }
    if (strays > 0) {
      const col = firstStrayCol < 0 ? 0 : firstStrayCol
      issues.push({
        kind: 'math-suspicious',
        line: lineNo,
        message:
          `第 ${lineNo} 行有 ${strays} 个没有配对的「$」（首个在第 ${col + 1} 列）。` +
          `它们会原样显示成 $ 字符——可能是公式漏了闭合符，也可能只是金额（如 $5）。` +
          `按需修正，或改用 \\$ 转义。`,
        source: truncate(rawLine),
      })
    }

    lastNonEmpty = rawLine.trim() === '' ? '' : rawLine
  }

  if (fence) {
    issues.push({
      kind: 'fence-unclosed',
      line: fence.startLine,
      message:
        `第 ${fence.startLine} 行的代码围栏「${fence.char.repeat(fence.len)}」没有闭合，` +
        `后面全部内容都会被当成代码块（其中的公式不会渲染）。`,
      source: truncate(lines[fence.startLine - 1] ?? ''),
    })
  }

  return { issues, stats }
}

/**
 * `$` 或 `$$` 独占一行时，是否「上下都有边界」——即它真的能起一个块。
 * 用于区分「孤零零一个 `$`」和「真正的单 $ 公式块」：只有能闭合的才算块。
 */
function delimsBothSides(lines: string[], i: number, delim: string): boolean {
  for (let j = i + 1; j < lines.length; j++) {
    if (stripQuote(lines[j] ?? '') === delim) return true
  }
  return false
}

/** 去重 + 排序 + 分类 + 截断。 */
function finalize(
  issues: MarkdownIssue[],
  stats: MarkdownCheckStats,
  fields?: string[],
): MarkdownCheckResult {
  const seen = new Set<string>()
  const deduped: MarkdownIssue[] = []
  for (const iss of issues) {
    const key = `${iss.field ?? ''}|${iss.kind}|${iss.line}|${iss.message}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(iss)
  }
  deduped.sort((a, b) => a.line - b.line)
  const isError = (k: MarkdownIssue['kind']): boolean =>
    k === 'math-parse' ||
    k === 'math-unclosed' ||
    k === 'fence-unclosed' ||
    k === 'math-table-pipe'
  const errors = deduped.filter((i) => isError(i.kind))
  const warnings = deduped.filter((i) => !isError(i.kind))
  const cap = (arr: MarkdownIssue[]): MarkdownIssue[] => {
    if (arr.length <= MAX_ISSUES) return arr
    const head = arr.slice(0, MAX_ISSUES)
    const tail = arr[arr.length - 1]
    head.push({
      kind: tail?.kind ?? 'math-parse',
      line: tail?.line ?? 0,
      message: `另有 ${arr.length - MAX_ISSUES} 条同类问题未列出（共 ${arr.length} 条），修完以上再查。`,
    })
    return head
  }
  return {
    ok: errors.length === 0,
    errors: cap(errors),
    warnings: cap(warnings),
    stats: { ...stats },
    ...(fields ? { fields } : {}),
  }
}

/** 单字段检查（返回值里的 issue 不带 `field` 归属）。 */
export function lintMarkdown(text: string | null | undefined): MarkdownCheckResult {
  if (!text) return { ok: true, errors: [], warnings: [], stats: emptyStats() }
  const { issues, stats } = scan(text)
  return finalize(issues, stats)
}

/**
 * 复合检查：一次检查多个 Markdown 字段（题目有题干/选项/解析等）。
 *
 * `ok` 的含义是**所有字段都正常**；每条问题带上 `field`，AI 才知道该改哪个字段。
 */
export function checkMarkdownFields(fields: MarkdownField[]): MarkdownCheckResult {
  const checked: string[] = []
  const all: MarkdownIssue[] = []
  const stats = emptyStats()
  for (const f of fields) {
    const text = f.text
    if (typeof text !== 'string' || text === '') continue
    checked.push(f.field)
    const r = scan(text)
    for (const iss of r.issues) all.push({ ...iss, field: f.field })
    stats.lines += r.stats.lines
    stats.formulas += r.stats.formulas
    stats.inline_formulas += r.stats.inline_formulas
    stats.block_formulas += r.stats.block_formulas
    stats.code_fences += r.stats.code_fences
  }
  return finalize(all, stats, checked)
}

/** 写路径用的便捷入口：检查单个正文字段（知识点正文）。 */
export function checkContentMarkdown(content: string | null | undefined): MarkdownCheckResult {
  return checkMarkdownFields([{ field: 'content', text: content }])
}
