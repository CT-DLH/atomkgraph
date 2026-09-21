// 学习路径查找（参考 Understand-Anything PathFinderModal）：
// 输入起点/终点 → BFS 最短依赖路径 → 带序号的路径列表，点击跳转。
import { useMemo, useState } from 'react'
import { api, type TreeNode } from '../api.js'

interface FlatNode {
  id: string
  title: string
}

function flatten(tree: TreeNode[]): FlatNode[] {
  const out: FlatNode[] = []
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      out.push({ id: n.knowledge.knowledge_id, title: n.knowledge.title })
      if (n.children.length) walk(n.children)
    }
  }
  walk(tree)
  return out
}

export function PathFinder({
  tree,
  onJump,
}: {
  tree: TreeNode[]
  onJump: (id: string) => void
}) {
  const flat = useMemo(() => flatten(tree), [tree])
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [result, setResult] = useState<{ path: string[]; titles: string[] } | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const find = async () => {
    if (!from || !to || from === to) return
    setBusy(true)
    setErr(null)
    setNotFound(false)
    setResult(null)
    try {
      const r = await api.path(from, to)
      if (r.reachable && r.path.length > 0) setResult({ path: r.path, titles: r.titles })
      else setNotFound(true)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="path-finder">
      <h3>学习路径查找</h3>
      <p className="editor-hint">查找两个知识点之间的最短依赖路径</p>
      <label className="editor-label">起点</label>
      <select value={from} onChange={(e) => { setFrom(e.target.value); setResult(null) }}>
        <option value="">选择知识点…</option>
        {flat.map((n) => (
          <option key={n.id} value={n.id}>{n.title}</option>
        ))}
      </select>
      <label className="editor-label">终点</label>
      <select value={to} onChange={(e) => { setTo(e.target.value); setResult(null) }}>
        <option value="">选择知识点…</option>
        {flat.map((n) => (
          <option key={n.id} value={n.id}>{n.title}</option>
        ))}
      </select>
      <div className="editor-actions">
        <button onClick={() => void find()} disabled={!from || !to || from === to || busy}>
          {busy ? '查找中…' : '查找路径'}
        </button>
      </div>
      {err && <div className="error">{err}</div>}
      {notFound && <div className="empty">两点间不存在可达路径</div>}
      {result && (
        <div className="path-result">
          <div className="path-result-head">路径（{result.path.length} 步）</div>
          <div className="path-steps">
            {result.path.map((id, i) => (
              <div key={id} className="path-step-wrap">
                <button className="path-step" onClick={() => onJump(id)}>
                  <span className="path-step-no">{i + 1}</span>
                  <span className="path-step-title">{result.titles[i] ?? id}</span>
                </button>
                {i < result.path.length - 1 && <div className="path-arrow">↓</div>}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
