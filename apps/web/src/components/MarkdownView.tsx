// Markdown 渲染组件（计划书模块3）：支持公式(LaTeX)、代码块、表格、图片。
// 用 marked + marked-katex-extension；渲染结果为 HTML，样式在 styles.css。

import { useMemo } from 'react'
import { Marked } from 'marked'
import markedKatex from 'marked-katex-extension'

const marked = new Marked(
  markedKatex({ throwOnError: false, output: 'html' }),
)

/** 把 Markdown 文本渲染为 HTML。 */
export function MarkdownView({ content }: { content: string }) {
  const html = useMemo(() => {
    try {
      return marked.parse(content ?? '') as string
    } catch (e) {
      return `<p class="md-error">Markdown 渲染失败：${(e as Error).message}</p>`
    }
  }, [content])

  // marked 输出为受控 Markdown（本地自用，无远端不可信输入），直接注入。
  return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />
}
