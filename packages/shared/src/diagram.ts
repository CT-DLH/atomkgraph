// 图表代码块（```mermaid / ```d2 / ```tikz）的统一识别层。
//
// 为什么放在 shared 而不是 core
// ────────────────────────────
// **网页与 PDF 必须渲染同一份图表**（与「同一套 Markdown 规则」是同一条原则：
// 否则页面上是个图、导出件里是一段代码，用户会以为导出坏了）。
// 但 web 不依赖 core（core 拖着 better-sqlite3 / puppeteer），两边只能共用最薄的一层：
// 这里只做「认出这是图表块 → 产出占位符」，真正的绘制在各自的运行时里完成。
//
// 占位符里**保留原始代码**（`.diagram-src`，CSS 隐藏）：
// 网页端据此 POST 给服务端换取 SVG，PDF 端在异步阶段把它替换掉。
// 这样网页端不必自己算 hash，也不会因为 hash 算法两边不一致而互相取不到缓存。

/** 支持的图表语言（代码块 info string）。 */
export const DIAGRAM_LANGS = ['mermaid', 'd2', 'tikz'] as const
export type DiagramLang = (typeof DIAGRAM_LANGS)[number]

/** 判断某个 info string 是不是图表语言（`mermaid`、`d2`、`tikz`，忽略大小写）。 */
export function isDiagramLang(lang: string | undefined | null): lang is DiagramLang {
  if (!lang) return false
  return (DIAGRAM_LANGS as readonly string[]).includes(lang.trim().toLowerCase())
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * 生成图表占位符 HTML。
 *
 * 结构固定为：
 *   <figure class="akg-diagram" data-lang="mermaid">
 *     <pre class="diagram-src">…源码…</pre>
 *     <div class="diagram-pending">图表渲染中…</div>
 *   </figure>
 * 网页端把 `.diagram-pending` 换成内联 SVG；PDF 端整块替换。
 */
export function diagramPlaceholder(lang: DiagramLang, code: string): string {
  return (
    `<figure class="akg-diagram" data-lang="${lang}">` +
    `<pre class="diagram-src">${escapeHtml(code)}</pre>` +
    `<div class="diagram-pending">图表渲染中…</div>` +
    `</figure>`
  )
}

/**
 * marked 的**块级扩展**：把 ```mermaid / ```d2 / ```tikz 代码块换成图表占位符。
 *
 * 用扩展而不是覆盖 `renderer.code`：只接管这三种语言，其余代码块照旧走
 * 默认渲染（语法高亮、行号等将来加也不会互相打架）。
 */
export function diagramBlockExtension() {
  return {
    name: 'diagram',
    level: 'block' as const,
    start(src: string): number | undefined {
      const m = /^[ \t]*(?:`{3,}|~{3,})[ \t]*(?:mermaid|d2|tikz)\b/im.exec(src)
      return m ? m.index : undefined
    },
    tokenizer(src: string): { type: string; raw: string; lang: DiagramLang; code: string } | undefined {
      const m = /^[ \t]*(`{3,}|~{3,})[ \t]*(mermaid|d2|tikz)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*(?:\r?\n|$)/i.exec(
        src,
      )
      if (!m) return undefined
      const lang = (m[2] ?? '').toLowerCase() as DiagramLang
      const code = (m[3] ?? '').replace(/\s+$/, '')
      return { type: 'diagram', raw: m[0], lang, code }
    },
    renderer(token: unknown): string {
      const t = token as { lang?: DiagramLang; code?: string }
      const lang = (t.lang ?? 'mermaid') as DiagramLang
      return diagramPlaceholder(lang, t.code ?? '')
    },
  }
}