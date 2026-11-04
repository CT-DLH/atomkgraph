// 参考文献（R24）：附在知识点正文最后的「引用来源」清单。
//
// 为什么单独一个组件、而不是把文献拼进正文一起渲染：
// 参考文献在**数据上是独立字段**（`knowledge.references`），正文始终纯净——
// `content_hash` 只代表正文（改文献不该让它变），改正文也不会误删文献。
// 这里只负责「展示时附在正文最后」这一步。
//
// 渲染复用 `MarkdownView`：于是 `[书名](https://…)` 直接变成链接、
// 文献里的公式也照常走 KaTeX，与正文排版完全一致。
//
// 归一与合成规则来自 `@atomkgraph/shared`——**与写入路径、Markdown 导出用的是同一套**，
// 所以页面上看到的编号与导出件里的编号必然一致（网页不依赖 core，只能共用 shared）。

import { normalizeReferences, composeReferencesMarkdown } from '@atomkgraph/shared'
import { MarkdownView } from './MarkdownView.js'

export function KnowledgeReferences({ references }: { references?: string[] }) {
  // 先用归一的长度判断有没有东西可渲染：
  // 传进来 `[]`、`['  ']`、`['1.']` 这类「看着有、实际是空的」都不该留一个空标题。
  const refs = normalizeReferences(references ?? [])
  if (refs.length === 0) return null

  // 条数暴露成 `data-reference-count`：浏览器断言可以先用它确认「这块真的有 N 条」，
  // 避免 `every()` 之类在空集合上平凡为真（R23 踩过的空转断言）。
  return (
    <div
      className="detail-references"
      data-knowledge-references
      data-reference-count={refs.length}
    >
      <MarkdownView content={composeReferencesMarkdown(refs)} />
    </div>
  )
}
