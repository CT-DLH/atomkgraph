// Markdown 渲染组件（计划书模块3）：支持公式(LaTeX)、代码块、表格、图片、挖空闪卡。
// ==内容== 或 ==内容|提示== 渲染为可点击揭示的挖空；阅读模式显示为高亮。

import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Marked } from 'marked'
import markedKatex from 'marked-katex-extension'
import { diagramBlockExtension } from '@atomkgraph/shared'
import { api } from '../api.js'
import { Button } from './ui/button.js'

const marked = new Marked(
  markedKatex({ throwOnError: false, output: 'html', nonStandard: true }),
)

// R23：开启 GFM 风格的 `breaks` —— **单个换行也折行**（`\n` → `<br>`）。
//
// 为什么必须开：标准 Markdown 里单换行只是「源码折行」，渲染成一个段落。
// 但 AI 写题目时最常见的排版就是**每行一个选项**（`A. xxx\nB. xxx\nC. xxx`），
// 于是标准规则下 A/B/C 全被合并成一行 —— 这正是用户反馈的「全部堆在一行」。
// 学习资料（题干、选项、解析、易错点）里手写换行几乎总是「我想要断行」，
// 所以这里选择 GFM 语义而不是原始 CommonMark。
marked.use({ breaks: true })
// 图表代码块（```mermaid / ```d2 / ```tikz）→ 占位符；渲染后的 SVG 由下方
// useEffect 经 /api/diagram 拉回并内联（与 PDF 共用同一份服务端渲染，见 diagram-service）。
marked.use({ extensions: [diagramBlockExtension()] })

// 挖空扩展：==内容== / ==内容|提示==
//
// 注意 renderer 里用的是 `token.tokens`（已经过行内解析的子 token），不是原文 `token.text`：
// 高亮只是**包一层样式**，不该顺带关掉内部语法。早先直接输出原文，于是
// `==$n$-PDU==` 在页面上显示成字面「$n$-PDU」——公式、加粗、行内代码全都失灵。
// （`apps/web` 与 `packages/core` 的 PDF 渲染器必须保持同一套规则，否则页面与导出件不一致。）
marked.use({
  extensions: [
    {
      name: 'cloze',
      level: 'inline',
      start(src: string) {
        return src.indexOf('==')
      },
      tokenizer(src: string): any {
        const m = /^==([^=]+?)==/.exec(src)
        if (!m) return undefined
        const raw = m[1] ?? ''
        const bar = raw.indexOf('|')
        const body = bar >= 0 ? raw.slice(0, bar) : raw
        const hint = bar >= 0 ? raw.slice(bar + 1) : ''
        return { type: 'cloze', raw: m[0], text: raw, body, hint, tokens: this.lexer.inlineTokens(body) }
      },
      renderer(this: any, token: any): string {
        const inner = this.parser.parseInline(token.tokens)
        const hintHtml = token.hint ? '<span class="cloze-hint">' + token.hint + '</span>' : ''
        return '<span class="cloze"><span class="cloze-text">' + inner + '</span>' + hintHtml + '</span>'
      },
    },
  ],
})

export function MarkdownView({ content, mode = 'read' }: { content: string; mode?: 'read' | 'cloze' | 'flip' }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [flipRevealed, setFlipRevealed] = useState(false)

  // 翻卡模式：切换内容/模式时收回
  useEffect(() => {
    setFlipRevealed(false)
  }, [mode, content])
  const html = useMemo(() => {
    try {
      return marked.parse(content ?? '') as string
    } catch (e) {
      return '<p class="md-error">Markdown 渲染失败：' + (e as Error).message + '</p>'
    }
  }, [content])

  // 切换模式/内容时，重置所有挖空为「隐藏」
  useEffect(() => {
    if (!ref.current) return
    ref.current.querySelectorAll('.cloze.revealed').forEach((n) => n.classList.remove('revealed'))
  }, [mode, content])

  // 图表：把占位符（```mermaid / ```d2 / ```tikz）经服务端渲染成 SVG 内联。
  // 走接口而不是前端自己画，是为了与 PDF 导出共用同一份渲染结果（同一张图）。
  useEffect(() => {
    const root = ref.current
    if (!root) return
    const figs = Array.from(root.querySelectorAll<HTMLElement>('figure.akg-diagram'))
    if (!figs.length) return
    let cancelled = false
    figs.forEach(async (fig) => {
      const lang = fig.getAttribute('data-lang') ?? ''
      const code = fig.querySelector('.diagram-src')?.textContent ?? ''
      if (!code.trim()) return
      try {
        const res = await api.diagram(lang, code)
        if (cancelled) return
        const wrap = document.createElement('div')
        wrap.className = 'diagram-svg'
        wrap.innerHTML = res.svg
        const pending = fig.querySelector('.diagram-pending')
        if (pending) pending.replaceWith(wrap)
        else fig.appendChild(wrap)
      } catch (e) {
        if (cancelled) return
        const err = document.createElement('div')
        err.className = 'diagram-error'
        err.textContent = '图表渲染失败：' + (e instanceof Error ? e.message : String(e))
        const pending = fig.querySelector('.diagram-pending')
        if (pending) pending.replaceWith(err)
        else fig.appendChild(err)
      }
    })
    return () => {
      cancelled = true
    }
  }, [content])

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    if (mode !== 'cloze') return
    const t = (e.target as HTMLElement).closest('.cloze')
    if (t) t.classList.toggle('revealed')
  }

  const setAll = (revealed: boolean) => {
    if (!ref.current) return
    ref.current.querySelectorAll('.cloze').forEach((n) => n.classList.toggle('revealed', revealed))
  }

  // 翻卡模式：整块遮罩，点击揭示
  if (mode === 'flip' && !flipRevealed) {
    return (
      <div className="flip-card" onClick={() => setFlipRevealed(true)} role="button" tabIndex={0}>
        <div className="flip-hint">🃏 翻卡模式</div>
        <div className="flip-prompt">点击查看讲解</div>
      </div>
    )
  }

  return (
    <div className="markdown-wrap">
      {(mode === 'cloze' || mode === 'flip') && (
        <div className="mb-2 flex gap-2">
          {mode === 'cloze' ? (
            <>
              <Button variant="outline" size="sm" className="h-7" type="button" onClick={() => setAll(true)}>
                全部显示
              </Button>
              <Button variant="outline" size="sm" className="h-7" type="button" onClick={() => setAll(false)}>
                全部隐藏
              </Button>
            </>
          ) : (
            <Button variant="outline" size="sm" className="h-7" type="button" onClick={() => setFlipRevealed(false)}>
              收回
            </Button>
          )}
        </div>
      )}
      <div
        ref={ref}
        className={'markdown mode-' + mode}
        onClick={onClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  )
}
