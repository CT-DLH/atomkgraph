// Markdown 渲染组件（计划书模块3）：支持公式(LaTeX)、代码块、表格、图片、挖空闪卡。
// ==内容== 或 ==内容|提示== 渲染为可点击揭示的挖空；阅读模式显示为高亮。

import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Marked } from 'marked'
import markedKatex from 'marked-katex-extension'
import { Button } from './ui/button.js'

const marked = new Marked(
  markedKatex({ throwOnError: false, output: 'html', nonStandard: true }),
)

// 挖空扩展：==内容== / ==内容|提示==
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
        return { type: 'cloze', raw: m[0], text: m[1] }
      },
      renderer(token: any): string {
        const idx = token.text.indexOf('|')
        const text = idx >= 0 ? token.text.slice(0, idx) : token.text
        const hint = idx >= 0 ? token.text.slice(idx + 1) : ''
        const hintHtml = hint ? '<span class="cloze-hint">' + hint + '</span>' : ''
        return '<span class="cloze"><span class="cloze-text">' + text + '</span>' + hintHtml + '</span>'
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
