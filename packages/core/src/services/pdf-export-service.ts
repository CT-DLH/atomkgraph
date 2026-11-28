// PDF 导出（Phase 4 补口）：把一棵知识点子树排成可打印的讲义。
//
// 为什么单独一层、而不是「Markdown 再转 PDF」
// ────────────────────────────────────────────
// Markdown 是给人和 git 看的，它没有分页、没有目录、没有「题干不要被拦腰截断」。
// 直接从实体渲染 HTML 才能控制这些。但**正文的 Markdown 语义必须与网页一致**，
// 所以正文仍旧交给 web 端同一个渲染器（marked + KaTeX + `==挖空==`），
// 差异只落在版式层：标题层级、题目卡片、页眉页脚、目录。
//
// 两个刻意的取舍
// ──────────────
// 1. **模板字符串拼 HTML，不引入模板引擎**：输出结构固定，多一层依赖只是多一种
//    出错方式。所有来自数据库的文本都过 `esc()`；正文与题目走 `md()`（与网页同源）。
// 2. **KaTeX 字体以 data URI 内联**：`page.setContent()` 得到的文档没有基地址，
//    `url(fonts/…)` 会静默 404 —— 公式看起来「渲染失败」但控制台不报错，最难查。
//    实测 60 个 woff2 共 296 KB，base64 后约 400 KB，一次内联可接受（模块级缓存）。

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Marked } from 'marked'
import markedKatex from 'marked-katex-extension'
import {
  composeReferencesMarkdown,
  normalizeReferences,
  diagramBlockExtension,
  type DiagramLang,
} from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import type { Question } from '@atomkgraph/shared'
import { ExportService, type ExportOptions, type TreeNodeBundle } from './export-service.js'
import { findBrowser } from './browser.js'
import { DiagramService } from './diagram-service.js'

/** PDF 版式选项。`questions` / `answers` / `maxDepth` / `refs` 与 Markdown 导出同义。 */
export interface PdfExportOptions extends ExportOptions {
  /** 封面与页脚上的文档标题。默认取根节点标题。 */
  title?: string
  /** 副标题（封面第二行）。 */
  subtitle?: string
  /**
   * 在第几层另起一页（0 = 根，1 = 一级节…）。`null` = 不强制分页，纯自然流。
   * 默认 1：每「节」从新页开始，符合讲义习惯。
   */
  pageBreakDepth?: number | null
  /** 目录收录到第几层（默认 2）。`0` = 只收根，`null` = 收录全部。 */
  tocDepth?: number | null
  /**
   * 同一道题挂在多个知识点下时，只在**首次出现**的节点后输出一次。默认 true。
   *
   * Markdown 导出保留重复（那是给机器回灌的，宁可全）；PDF 是给人读的，
   * 同一道题在三十页里出现三遍纯属噪声。
   */
  dedupeQuestions?: boolean
  /** 横向纸张。默认 false（A4 纵向）。 */
  landscape?: boolean
  /** 显式指定浏览器可执行文件（默认自动探测 Chrome / Edge）。 */
  chromePath?: string
  /** 打印背景色（题目卡片、表头底色要靠它）。默认 true。 */
  printBackground?: boolean
}

/** 渲染结果：HTML 供排查（`--html` 落盘），pdf 供下载。 */
export interface PdfRenderResult {
  pdf: Buffer
  html: string
  /** 文档标题（`options.title` 优先，否则取根节点标题）——下载文件名用它。 */
  title: string
  /** 实际用于渲染的浏览器路径（便于报错时说明用了谁）。 */
  chrome: string
  stats: {
    nodes: number
    questions: number
    /** 渲染进正文的题目数（去重后）。 */
    questionsRendered: number
    /** 因为一题多挂而被略过的重复项数。 */
    questionsSkipped: number
    /** 页面标题数（= 进了 HTML 的节点数，受 maxDepth 影响）。 */
    headings: number
    /**
     * KaTeX 报「不符合 LaTeX 规范」的次数（典型：公式里直接写中文而没包 `\text{}`）。
     * 只是提示：内容照常渲染，但排版可能不够漂亮，值得回头改正文。
     */
    mathWarnings: number
  }
}

const Q_TYPE_LABEL: Record<string, string> = {
  single: '单选题',
  multiple: '多选题',
  judge: '判断题',
  short: '简答题',
  blank: '填空题',
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 把 `diagramPlaceholder` 转义的源码还原（只转义过 & < > 三种）。 */
function unescapeHtml(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/**
 * 把正文 HTML 里的图表占位符整批替换成内联 SVG。
 *
 * 一次性扫全篇（而非按节点），这样节点正文、参考文献、题目题干/解析里出现的图都能覆盖。
 * 每张图各自 `await`，失败只换一张错误块，绝不连累整份导出。
 */
async function inlineDiagrams(html: string, dsvc: DiagramService): Promise<string> {
  const re =
    /<figure class="akg-diagram" data-lang="([^"]+)">\s*<pre class="diagram-src">([\s\S]*?)<\/pre>\s*<div class="diagram-pending">[\s\S]*?<\/div>\s*<\/figure>/g
  const matches: Array<{ start: number; end: number; lang: string; code: string }> = []
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    matches.push({ start: m.index, end: re.lastIndex, lang: m[1] ?? '', code: unescapeHtml(m[2] ?? '') })
  }
  if (!matches.length) return html
  const replaced = await Promise.all(
    matches.map(async (mm) => {
      try {
        const r = await dsvc.render(mm.lang as DiagramLang, mm.code)
        return `<figure class="akg-diagram" data-lang="${mm.lang}"><div class="diagram-svg">${r.svg}</div></figure>`
      } catch (e) {
        return (
          `<figure class="akg-diagram diagram--error" data-lang="${mm.lang}">` +
          `<div class="diagram-error">图表渲染失败（${mm.lang}）：${esc(String((e as Error).message).slice(0, 300))}</div></figure>`
        )
      }
    }),
  )
  let out = ''
  let cursor = 0
  for (let i = 0; i < matches.length; i++) {
    const mm = matches[i]!
    const rep = replaced[i]!
    out += html.slice(cursor, mm.start) + rep
    cursor = mm.end
  }
  out += html.slice(cursor)
  return out
}

/**
 * KaTeX 的 CSS + 字体（base64 内联）。
 *
 * 只内联 woff2、抹掉 woff/ttf 备份：Chrome 支持 woff2，备份用不上，
 * 三条都内联会让 HTML 膨胀到 1.5 MB。读不到 katex 时**降级为不内联**并留警告，
 * 不能让「公式字体缺失」把整份导出搞挂。
 */
let katexCssCache: string | null = null
function katexCss(): string {
  if (katexCssCache !== null) return katexCssCache
  try {
    const require = createRequire(import.meta.url)
    const dist = dirname(require.resolve('katex'))
    const css = readFileSync(join(dist, 'katex.min.css'), 'utf8')
    const withFonts = css.replace(
      /url\(\s*(?:\.\/)?fonts\/([^)'"]+?\.woff2)\s*\)/g,
      (_m, file: string) => {
        const buf = readFileSync(join(dist, 'fonts', file))
        return `url(data:font/woff2;base64,${buf.toString('base64')})`
      },
    )
    // 剩下的 woff/ttf 备份指向不存在的相对路径，删掉以免控制台一堆 404
    katexCssCache = withFonts.replace(
      /,\s*url\(\s*(?:\.\/)?fonts\/[^)'"]+?\.(?:woff|ttf)\s*\)\s*format\("[^"]+"\)/g,
      '',
    )
    return katexCssCache
  } catch (e) {
    katexCssCache = `/* katex css 不可用：${esc(String((e as Error).message))} */`
    return katexCssCache
  }
}

/** 与 web 端 `MarkdownView` 完全一致的渲染器（含 `==挖空==` 与 `$公式$`）。 */
function buildRenderer(onMathWarning: () => void): Marked {
  // 公式里混中文（`$$总时延 = ...$$` 而不是 `\text{总时延}`）在存量数据里很常见。
  // 这类只该「记一笔」不该「刷屏」：KaTeX 默认每条都往 stderr 打一行，
  // 一份 60 页的讲义能刷掉几十行，把真正的错误（比如找不到 Chrome）埋掉。
  // 所以这里改成计数 + 忽略，最后在 stats.mathWarnings 里一次性报出来。
  const m = new Marked(
    markedKatex({
      throwOnError: false,
      output: 'html',
      nonStandard: true,
      strict: () => {
        onMathWarning()
        return 'ignore'
      },
    }),
  )
  // GFM breaks：正文/题干里「一行一个选项」的写法必须真的断行，否则全挤成一段。
  m.use({ breaks: true })
  m.use({
    extensions: [
      // 图表代码块（```mermaid / ```d2 / ```tikz）→ 占位符，buildHtml 阶段再内联 SVG。
      // 与网页用同一份 `diagramBlockExtension`，保证两端认出的图一致。
      diagramBlockExtension(),
      {
        name: 'cloze',
        level: 'inline',
        start(src: string) {
          return src.indexOf('==')
        },
        tokenizer(src: string) {
          const mm = /^==([^=]+?)==/.exec(src)
          if (!mm) return undefined
          const raw = mm[1] ?? ''
          const bar = raw.indexOf('|')
          const body = bar >= 0 ? raw.slice(0, bar) : raw
          const hint = bar >= 0 ? raw.slice(bar + 1) : ''
          // 关键：高亮里的内容**还要再过一遍行内解析**。
          // 直接输出原文会把 `==$n$-PDU==` 渲染成字面「$n$-PDU」——
          // 高亮是「包一层样式」，不是「放弃内部语法」。
          const lexer = (this as unknown as { lexer: { inlineTokens(s: string): any[] } }).lexer
          return { type: 'cloze', raw: mm[0] ?? raw, text: raw, body, hint, tokens: lexer.inlineTokens(body) }
        },
        renderer(this: unknown, token: unknown) {
          const t = token as { body?: string; hint?: string; tokens?: any[] }
          const parser = (this as { parser?: { parseInline(tokens: any[]): string } }).parser
          const inner = parser && t.tokens ? parser.parseInline(t.tokens) : (t.body ?? '')
          const hintHtml = t.hint ? `<span class="cloze-hint">${t.hint}</span>` : ''
          return `<span class="cloze"><span class="cloze-text">${inner}</span>${hintHtml}</span>`
        },
      },
    ],
  })
  return m
}

/** 选项里若自带 `A.` / `A、` 前缀就去掉——外面会重新编字母，留着就是「A. A. …」。 */
function stripOptionLabel(s: string): string {
  return s.replace(/^\s*[A-Ha-h]\s*[.、)．:：]\s*/, '').trim()
}

const STYLE_BASE = `
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body {
  margin: 0;
  font-family: "Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Source Han Sans SC",
    "Noto Sans CJK SC", "Segoe UI", sans-serif;
  font-size: 10.5pt;
  line-height: 1.72;
  color: #1f2328;
  word-wrap: break-word;
}
h1, h2, h3, h4, h5, h6 { font-weight: 600; line-height: 1.35; margin: 0; }
p { margin: 0 0 .55em; orphans: 2; widows: 2; }
strong { color: #0b3d91; font-weight: 600; }
a { color: #0b63c5; text-decoration: none; }
code { font-family: "Cascadia Mono", Consolas, monospace; font-size: .92em;
  background: #f2f4f7; padding: .08em .3em; border-radius: 3px; }
pre { background: #f6f8fa; border: 1px solid #e3e6ea; border-radius: 5px;
  padding: 8px 10px; overflow: auto; font-size: 9.2pt; line-height: 1.55; }
pre code { background: none; padding: 0; }
blockquote {
  margin: .6em 0; padding: 6px 10px; border-left: 3px solid #9ec1e8;
  background: #f5f9ff; color: #2c3e50;
}
blockquote p:last-child { margin-bottom: 0; }
ul, ol { margin: .35em 0 .6em; padding-left: 1.6em; }
li { margin: .15em 0; }
hr { border: none; border-top: 1px solid #e3e6ea; margin: 1em 0; }
table { border-collapse: collapse; width: 100%; margin: .6em 0; font-size: 9.6pt; }
th, td { border: 1px solid #d7dbe0; padding: 5px 8px; text-align: left; vertical-align: top; }
th { background: #eef2f7; font-weight: 600; }
tr { break-inside: avoid; }
img { max-width: 100%; }

/* 挖空：打印件上必须能读，所以只做浅底，不做遮挡 */
.cloze-text { background: #fff2b8; border-radius: 2px; padding: 0 .12em; }
.cloze-hint { color: #8a6d3b; font-size: .88em; margin-left: .3em; }

/* ── 图表（mermaid / d2 / tikz）── 服务端渲染的 SVG 内联进正文 */
.akg-diagram { margin: 1em 0; text-align: center; break-inside: avoid; }
.akg-diagram .diagram-src { display: none; }
.akg-diagram .diagram-svg { display: inline-block; max-width: 100%; }
.akg-diagram .diagram-svg svg { max-width: 100%; height: auto; }
.akg-diagram .diagram-pending { color: #8b95a1; font-size: 9pt; padding: 8px 10px;
  border: 1px dashed #d7dbe0; border-radius: 4px; }
.akg-diagram.diagram--error .diagram-error { color: #b42318; font-size: 9pt; padding: 8px 10px;
  border: 1px solid #f1c0b8; background: #fdf3f1; border-radius: 4px; text-align: left; white-space: pre-wrap; }

/* ── 封面 ── */
/* 封面独立成页：内容一多目录必然翻页，若和封面挤在一起，页数一变版式就变。
   上留 58mm 是为了让标题落在版心上方三分之一处 —— 贴着页顶会像「忘了排版」。 */
.cover { padding: 58mm 0 0; break-after: page; }
.cover .kicker { font-size: 9pt; letter-spacing: .18em; color: #6b7785; text-transform: uppercase; }
.cover h1 { font-size: 30pt; margin: 7mm 0 4mm; color: #10243f; letter-spacing: .01em; }
.cover .subtitle { font-size: 11.5pt; color: #4a5560; margin-bottom: 3mm; }
.cover .rule { width: 46mm; height: 3px; background: #0b3d91; margin: 7mm 0 6mm; }
.cover .stat { font-size: 9.5pt; color: #6b7785; }
.cover .stat b { color: #10243f; font-weight: 600; }

/* ── 目录 ── */
.toc { break-after: page; }
.toc h2 { font-size: 15pt; color: #10243f; margin-bottom: 4mm;
  padding-bottom: 2mm; border-bottom: 1px solid #d7dbe0; }
.toc ol { list-style: none; padding: 0; margin: 0; }
.toc li { margin: 0; }
.toc a { display: block; color: #1f2328; padding: 2.2px 0; }
.toc a .tnum { display: inline-block; min-width: 3.2em; color: #6b7785; font-variant-numeric: tabular-nums; }
.toc .lv-1 { font-weight: 600; font-size: 11pt; margin-top: 2.2mm; }
.toc .lv-2 { padding-left: 1.6em; font-size: 10pt; color: #3d4852; }

/* ── 正文节点 ── */
.kn { margin: 0 0 7mm; }
.kn .h { display: flex; align-items: baseline; gap: .5em; margin: 0 0 2.5mm; }
.kn .h .num { color: #0b63c5; font-weight: 700; font-variant-numeric: tabular-nums; }
.kn h2 { font-size: 15.5pt; color: #10243f; padding-bottom: 1.6mm;
  border-bottom: 1px solid #dfe4ea; flex: 1; }
.kn h3 { font-size: 13pt; color: #17324f; }
.kn h4 { font-size: 11.4pt; color: #24405e; }
.kn h5 { font-size: 10.6pt; color: #33506e; }
.kn h6 { font-size: 10.2pt; color: #3d5a78; }
.kn[data-depth="0"] { margin-bottom: 9mm; }
.kn-meta { font-size: 8.6pt; color: #8b95a1; margin: 0 0 2.4mm;
  letter-spacing: .02em; }
.kn-meta .dot { margin: 0 .5em; }

/* 正文块：与标题保持在同一页（标题不做孤行） */
.kn .h { break-after: avoid; }
.kn-meta { break-after: avoid; }

/* ── 参考文献 ── */
.refs { margin-top: 3mm; padding-top: 2mm; border-top: 1px dashed #dfe4ea; font-size: 9.2pt; color: #4a5560; }
.refs .refs-title { font-weight: 600; color: #3d4852; margin-bottom: 1mm; }
.refs ol { margin: 0; padding-left: 1.5em; }
.refs li { margin: .1em 0; }

/* ── 题目卡片 ── */
.qsec { margin-top: 4mm; break-inside: auto; }
/* 这条很关键：卡片自身 break-inside:avoid，若小标题不跟着走，
   就会出现「配套题目 N 道」孤零零留在页尾、题目全在下一页 */
.qsec-head { font-size: 9.2pt; font-weight: 600; color: #6b7785; letter-spacing: .04em;
  margin-bottom: 2mm; padding-left: 6px; border-left: 3px solid #c8d3e0; break-after: avoid; }
.q { border: 1px solid #e1e6ec; border-radius: 5px; padding: 3.2mm 3.6mm;
  margin: 0 0 3mm; background: #fcfdfe; break-inside: avoid; }
.q-head { display: flex; align-items: center; gap: .5em; margin-bottom: 1.6mm; }
.q-no { display: inline-block; min-width: 1.6em; height: 1.6em; line-height: 1.6em;
  text-align: center; border-radius: 50%; background: #0b63c5; color: #fff;
  font-size: 8.6pt; font-weight: 700; }
.q-type { font-size: 8.4pt; color: #0b63c5; background: #e8f1fd; border-radius: 3px;
  padding: .1em .5em; }
.q-diff { font-size: 8.4pt; color: #8b95a1; margin-left: auto; }
.q-stem { font-size: 10.2pt; }
.q-stem p { margin: 0 0 .3em; }
.q-opts { margin: 1.2mm 0 .8mm; }
.q-opt { display: flex; gap: .5em; margin: .25em 0; break-inside: avoid; }
.q-opt .key { flex: 0 0 1.5em; font-weight: 600; color: #0b63c5; }
.q-opt .val { flex: 1; }
.q-opt .val p { margin: 0; }
.q-ans { margin-top: 1.8mm; padding: 1.6mm 2.4mm; background: #eefaf1;
  border-left: 3px solid #34a853; border-radius: 3px; break-inside: avoid; }
.q-ans .lbl { font-weight: 700; color: #1e7e34; margin-right: .4em; }
.q-ans p { display: inline; margin: 0; }
.q-ana { margin-top: 1.4mm; padding: 1.6mm 2.4mm; background: #f7f8fa;
  border-left: 3px solid #b9c3ce; border-radius: 3px; color: #3d4852; font-size: 9.6pt;
  break-inside: avoid; }
.q-ana .lbl { font-weight: 700; color: #4a5560; margin-right: .4em; }
.q-ana p { margin: 0 0 .3em; }
.q-ana p:last-child { margin-bottom: 0; }
.q-sub { margin: 1.2mm 0 0 1.2mm; padding-left: 2.4mm; border-left: 2px solid #e3e6ea; }
.q-sub .sub-no { font-weight: 600; color: #55606b; margin-right: .3em; }
.q-ex { margin-top: 1.2mm; font-size: 9pt; color: #8a6d3b; }
.q-ex .lbl { font-weight: 700; }

/* 分页控制 */
.page-break { break-before: page; }
h1, h2, h3, h4 { break-after: avoid; }
`

export class PdfExportService {
  private exporter: ExportService
  private md: Marked
  /** 本次渲染中 KaTeX 报了几条「不符合 LaTeX 规范」（多为公式里直接写中文）。 */
  private mathWarnings = 0

  constructor(private db: DB) {
    this.exporter = new ExportService(db)
    this.md = buildRenderer(() => {
      this.mathWarnings += 1
    })
  }

  /** Markdown → HTML（与网页同源）。 */
  private render(text: string | null | undefined): string {
    if (!text || !text.trim()) return ''
    try {
      return this.md.parse(text) as string
    } catch (e) {
      return `<p class="md-error">渲染失败：${esc(String((e as Error).message))}</p>`
    }
  }

  /**
   * 只生成 HTML（不启动浏览器）。
   *
   * 单独暴露是为了：① 没有 Chrome 的环境仍可排查版式；② 测试可以断言结构，
   * 不必为了「标题层级对不对」去跑一次浏览器。
   */
  async buildHtml(rootId?: string, options: PdfExportOptions = {}): Promise<{
    html: string
    title: string
    tree: NonNullable<ReturnType<ExportService['collectTree']>>
    stats: PdfRenderResult['stats']
  } | null> {
    const o = { ...options }
    const tree = this.exporter.collectTree(rootId)
    if (!tree) return null
    this.mathWarnings = 0
    const pageBreakDepth = o.pageBreakDepth === undefined ? 1 : o.pageBreakDepth
    const tocDepth = o.tocDepth === undefined ? 2 : o.tocDepth
    const maxDepth = o.maxDepth ?? null
    const dedupe = o.dedupeQuestions !== false
    const title = o.title?.trim() || tree.title

    // 一题多挂：按前序顺序认领，先到先得
    const claimed = new Set<string>()
    const emitted: Question[] = []
    let skipped = 0

    const counters: number[] = []
    const numbered: Array<{ item: TreeNodeBundle; num: string; html: string }> = []

    for (const item of tree.nodes) {
      const { node, depth } = item
      if (maxDepth != null && depth > maxDepth) continue

      // 编号：根节点不编号（它是文档标题），其子为 1、1.1、1.1.1…
      counters[depth] = (counters[depth] ?? 0) + 1
      counters.length = depth + 1
      const num = depth === 0 ? '' : counters.slice(1, depth + 1).join('.')

      let html = `<section class="kn" data-depth="${depth}" id="${esc(node.knowledge_id)}">`
      if (depth > 0 && pageBreakDepth != null && depth === pageBreakDepth) {
        html = html.replace('class="kn"', 'class="kn page-break"')
      }
      const tag = `h${Math.min(6, depth + 2)}`
      html += '<div class="h">'
      if (num) html += `<span class="num">${num}</span>`
      html += `<${tag}>${esc(node.title)}</${tag}></div>`

      const metas = [
        node.knowledge_type,
        `难度 ${node.difficulty}`,
        item.node.content.length > 0 ? `${node.content.length} 字` : '无正文',
      ]
      html += `<div class="kn-meta">${metas.map(esc).join('<span class="dot">·</span>')}</div>`
      html += `<div class="kn-body">${this.render(node.content)}</div>`

      if (o.refs !== false) {
        const refs = normalizeReferences(node.references ?? [])
        if (refs.length) {
          html += '<div class="refs"><div class="refs-title">参考文献</div><ol>'
          for (const r of refs) html += `<li>${this.render(r)}</li>`
          html += '</ol></div>'
        }
      }

      // 题目（含答案/解析）紧跟本节点 —— 用户要的「题目和答案跟在对应知识点后面」
      const qs = tree.byNode.get(node.knowledge_id) ?? []
      const inline = o.questions !== 'appendix'
      if (qs.length && inline) {
        const list: Question[] = []
        for (const q of qs) {
          if (dedupe && claimed.has(q.question_id)) {
            skipped += 1
            continue
          }
          claimed.add(q.question_id)
          list.push(q)
          emitted.push(q)
        }
        if (list.length) {
          html += `<div class="qsec"><div class="qsec-head">配套题目 ${list.length} 道</div>`
          list.forEach((q, i) => {
            html += this.renderQuestion(q, i + 1, o.answers !== 'exclude')
          })
          html += '</div>'
        }
      }

      html += '</section>'
      numbered.push({ item, num, html })
    }

    // 文末版式（questions=appendix）：题目汇总到最后一章
    let appendix = ''
    if (o.questions === 'appendix') {
      const groups: Array<{ title: string; num: string; qs: Question[] }> = []
      const appClaimed = new Set<string>()
      let appCount = 0
      for (const { item, num } of numbered) {
        const qs = tree.byNode.get(item.node.knowledge_id) ?? []
        if (!qs.length) continue
        const keep: Question[] = []
        for (const q of qs) {
          if (appClaimed.has(q.question_id)) continue
          appClaimed.add(q.question_id)
          keep.push(q)
          appCount += 1
        }
        if (keep.length) groups.push({ title: item.node.title, num, qs: keep })
      }
      if (groups.length) {
        appendix += '<section class="kn page-break" data-depth="1"><div class="h"><h2>习题</h2></div>'
        for (const g of groups) {
          appendix += `<div class="qsec"><div class="qsec-head">${g.num ? `${g.num} ` : ''}${esc(g.title)} · ${g.qs.length} 道</div>`
          g.qs.forEach((q, i) => {
            appendix += this.renderQuestion(q, i + 1, o.answers === 'inline')
          })
          appendix += '</div>'
        }
        appendix += '</section>'
      }
      skipped += 0
      void appCount
    }

    // 目录
    let toc = ''
    if (o.tocDepth !== 0) {
      const rows: string[] = []
      for (const { item, num } of numbered) {
        if (tocDepth != null && item.depth > tocDepth) continue
        if (item.depth === 0) continue // 根就是封面标题，不再重复一行
        rows.push(
          `<li class="lv-${Math.min(item.depth, 2)}"><a href="#${esc(item.node.knowledge_id)}">` +
            `<span class="tnum">${num}</span>${esc(item.node.title)}</a></li>`,
        )
      }
      if (rows.length) toc = `<nav class="toc"><h2>目录</h2><ol>${rows.join('')}</ol></nav>`
    }

    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<style>${katexCss()}${STYLE_BASE}</style>
</head><body>
<header class="cover">
  <div class="kicker">AtomKGraph · 知识点讲义</div>
  <h1>${esc(title)}</h1>
  ${o.subtitle ? `<div class="subtitle">${esc(o.subtitle)}</div>` : ''}
  <div class="rule"></div>
  <div class="stat"><b>${tree.nodeCount}</b> 个知识点 · <b>${emitted.length || tree.questionCount}</b> 道题 · 导出于 ${today}</div>
</header>
${toc}
<main>${numbered.map((n) => n.html).join('\n')}${appendix}</main>
</body></html>`

    // 图表占位符内联成 SVG（失败单图降级，不连累整份导出）。
    const diagramSvc = new DiagramService({ chromePath: options.chromePath })
    let finalHtml = html
    try {
      finalHtml = await inlineDiagrams(html, diagramSvc)
    } catch (e) {
      finalHtml = `${html}<div class="md-error">图表内联异常：${esc(String((e as Error).message))}</div>`
    } finally {
      await diagramSvc.dispose().catch(() => {})
    }
    return {
      html: finalHtml,
      title,
      tree,
      stats: {
        nodes: tree.nodeCount,
        questions: tree.questionCount,
        questionsRendered: o.questions === 'appendix' ? tree.questionCount : emitted.length,
        questionsSkipped: skipped,
        headings: numbered.length,
        mathWarnings: this.mathWarnings,
      },
    }
  }

  /** 单题卡片（题干 → 选项 → 答案 → 解析；一题多解/多问各自成块）。 */
  private renderQuestion(q: Question, index: number, includeAnswer: boolean): string {
    const label = Q_TYPE_LABEL[q.type] ?? q.type
    let h = `<article class="q"><div class="q-head"><span class="q-no">${index}</span>`
    h += `<span class="q-type">${esc(label)}</span>`
    if (typeof q.difficulty === 'number') {
      h += `<span class="q-diff">难度 ${esc(String(q.difficulty))}</span>`
    }
    h += '</div>'
    h += `<div class="q-stem">${this.render(q.content)}</div>`

    if (q.options?.length) {
      h += '<div class="q-opts">'
      q.options.forEach((op, i) => {
        h += `<div class="q-opt"><span class="key">${String.fromCharCode(65 + i)}.</span>`
        h += `<span class="val">${this.render(stripOptionLabel(op))}</span></div>`
      })
      h += '</div>'
    }

    if (includeAnswer) {
      if (q.answer?.trim()) {
        h += `<div class="q-ans"><span class="lbl">答案</span>${this.render(q.answer)}</div>`
      }
      const blocks: Array<{ title: string; content: string }> = []
      for (const a of q.analyses ?? []) {
        if (a.content?.trim()) blocks.push({ title: a.title ?? '', content: a.content })
      }
      if (!blocks.length && q.analysis?.trim()) blocks.push({ title: '', content: q.analysis })
      for (const b of blocks) {
        const lbl = b.title ? `解析（${b.title}）` : '解析'
        h += `<div class="q-ana"><span class="lbl">${esc(lbl)}</span>${this.render(b.content)}</div>`
      }
      for (const [si, sq] of (q.sub_questions ?? []).entries()) {
        h += `<div class="q-sub"><span class="sub-no">（${si + 1}）</span>${this.render(sq.content)}`
        if (sq.options?.length) {
          h += '<div class="q-opts">'
          sq.options.forEach((op, j) => {
            h += `<div class="q-opt"><span class="key">${String.fromCharCode(65 + j)}.</span>`
            h += `<span class="val">${this.render(stripOptionLabel(op))}</span></div>`
          })
          h += '</div>'
        }
        if (sq.answer?.trim()) {
          h += `<div class="q-ans"><span class="lbl">答案</span>${this.render(sq.answer)}</div>`
        }
        if (sq.analysis?.trim()) {
          h += `<div class="q-ana"><span class="lbl">解析</span>${this.render(sq.analysis)}</div>`
        }
        h += '</div>'
      }
      const extra: string[] = []
      if (q.pitfall?.trim()) extra.push(`易错点：${q.pitfall.trim()}`)
      if (q.diagnosis_hint?.trim()) extra.push(`错因预判：${q.diagnosis_hint.trim()}`)
      if (extra.length) h += `<div class="q-ex">${extra.map((x) => `<div>${esc(x)}</div>`).join('')}</div>`
    }

    h += '</article>'
    return h
  }

  /**
   * 渲染成 PDF。
   *
   * `buildHtml` 与浏览器两段分开：HTML 阶段的错误（取数、渲染）能给出准确信息，
   * 浏览器阶段的错误多半是「没装 Chrome」「被沙箱拦住」，两者混在一起很难查。
   */
  async exportPdf(rootId?: string, options: PdfExportOptions = {}): Promise<PdfRenderResult | null> {
    const built = await this.buildHtml(rootId, options)
    if (!built) return null
    const chromePath = findBrowser(options.chromePath)
    const puppeteer = await import('puppeteer-core')
    const browser = await puppeteer.default.launch({
      executablePath: chromePath,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--font-render-hinting=none'],
    })
    try {
      const page = await browser.newPage()
      await page.setContent(built.html, { waitUntil: 'load', timeout: 60000 })
      // 字体没就绪就打印会把中英文行高算错（尤其公式周围的行距）
      await page.evaluateHandle('document.fonts.ready')
      const pdf = await page.pdf({
        format: 'A4',
        landscape: options.landscape === true,
        printBackground: options.printBackground !== false,
        displayHeaderFooter: true,
        margin: { top: '16mm', right: '14mm', bottom: '16mm', left: '14mm' },
        headerTemplate: '<div></div>',
        footerTemplate:
          '<div style="width:100%;padding:0 14mm;font-size:7.5pt;color:#9aa4af;' +
          'font-family:Microsoft YaHei,sans-serif;display:flex;justify-content:space-between;">' +
          `<span>${esc(built.tree.title)}</span>` +
          '<span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>',
      })
      return {
        pdf: Buffer.from(pdf),
        html: built.html,
        title: built.title,
        chrome: chromePath,
        stats: built.stats,
      }
    } finally {
      await browser.close()
    }
  }
}
