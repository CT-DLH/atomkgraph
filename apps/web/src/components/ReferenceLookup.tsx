// 参考文献查重（R27）：输入一段文献信息，查「它有没有被别的知识点引用过」。
//
// 用法场景：手上一本书 / 一篇论文，正准备录进某个知识点之前，先在这里搜一下——
//   · 搜到 → 说明已经引过，直接看录在哪儿，不必重复；
//   · 没搜到 → 放心录。
//
// **这里刻意不做语义搜索**：本功能回答的是「同一篇文献在不在」，是是非题；
// 语义搜索回答的是「内容相不相关」，会把一堆主题相近但并未引用它的节点也捞出来，
// 于是「已录入」这个结论是**假的**。假阳性的代价（跳过录入、留下缺口）远大于
// 漏检（多搜一次），所以后端走字面匹配，这里照实呈现命中证据。
//
// 交互：默认折叠（遵循详情页「不点开就不发请求」的规矩），展开后可反复查询；
// 查询中禁用按钮、错误就地显示（后端会指明具体原因，原样呈现不吞掉）。

import { useState } from 'react'
import { ChevronDown, ChevronRight, Loader2, Quote, Search } from 'lucide-react'
import { api } from '../api.js'
import type { ReferenceSearchResult } from '@atomkgraph/shared'
import { Button } from './ui/button.js'

export function ReferenceLookup({ onJump }: { onJump: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [result, setResult] = useState<ReferenceSearchResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const search = async () => {
    const term = q.trim()
    if (!term) {
      setError('请输入书名 / 作者 / 标题的任一片段')
      return
    }
    setLoading(true)
    setError('')
    try {
      setResult(await api.searchReferences({ q: term, limit: 20 }))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setResult(null)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="reference-lookup" data-reference-lookup>
      <button
        type="button"
        className="relations-toggle"
        onClick={() => setOpen((v) => !v)}
        data-reference-lookup-toggle
        aria-expanded={open}
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <Quote size={14} />
        <span>文献查重</span>
      </button>

      {open && (
        <div className="relations-body">
          <div className="lookup-form">
            <input
              className="lookup-input"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void search()
              }}
              placeholder="例：高等数学 同济 / Nielsen Quantum / 部分 URL"
              data-reference-lookup-input
            />
            <Button size="sm" onClick={() => void search()} disabled={loading} data-reference-lookup-go>
              {loading ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
              查询
            </Button>
          </div>

          {error && <div className="relations-error">{error}</div>}

          {result && (
            <div className="lookup-result">
              <div className="lookup-summary" data-reference-lookup-total={result.total_knowledge}>
                {result.total_knowledge === 0
                  ? '未找到引用该文献的知识点 —— 可以录。'
                  : `${result.total_knowledge} 个知识点引用了它（共 ${result.total_matches} 条文献）`}
              </div>
              <ul className="relations-list">
                {result.results.map((hit) => (
                  <li key={hit.knowledge_id} className="lookup-hit" data-reference-hit={hit.knowledge_id}>
                    <button
                      type="button"
                      className="relation-link"
                      onClick={() => onJump(hit.knowledge_id)}
                      title="跳转到该知识点"
                    >
                      {hit.title}
                    </button>
                    {hit.breadcrumb.length > 0 && (
                      <span className="lookup-crumb">
                        {hit.breadcrumb.map((b) => b.title).join(' / ')}
                      </span>
                    )}
                    <ul className="lookup-matches">
                      {hit.matches.map((m) => (
                        <li key={m.index} data-reference-match>
                          <code>{m.snippet}</code>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
