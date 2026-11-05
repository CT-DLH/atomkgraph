// 学习路径查找（参考 Understand-Anything PathFinderModal）：
// 输入起点/终点 → BFS 最短依赖路径 → 带序号的路径列表，点击跳转。
// UI 使用 shadcn/ui + Tailwind（R2 迁移）。
import { useMemo, useState } from 'react'
import { ArrowDown } from 'lucide-react'
import { api } from '../api.js'
import type { KnowledgeNavNode } from '@atomkgraph/shared'
import { Button } from './ui/button.js'

interface FlatNode {
  id: string
  title: string
}

function flatten(tree: KnowledgeNavNode[]): FlatNode[] {
  const out: FlatNode[] = []
  const walk = (nodes: KnowledgeNavNode[]) => {
    for (const n of nodes) {
      out.push({ id: n.knowledge.knowledge_id, title: n.knowledge.title })
      if (n.children.length) walk(n.children)
    }
  }
  walk(tree)
  return out
}

const SELECT_CLASS =
  'h-8 w-full rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50'

export function PathFinder({
  tree,
  onJump,
}: {
  tree: KnowledgeNavNode[]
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
    <div className="flex max-w-xl flex-col gap-3 p-4">
      <h3 className="text-base font-semibold">学习路径查找</h3>
      <p className="text-xs text-muted-foreground">查找两个知识点之间的最短依赖路径</p>

      <label className="text-xs text-muted-foreground">起点</label>
      <select className={SELECT_CLASS} value={from} onChange={(e) => { setFrom(e.target.value); setResult(null) }}>
        <option value="">选择知识点…</option>
        {flat.map((n) => (
          <option key={n.id} value={n.id}>{n.title}</option>
        ))}
      </select>

      <label className="text-xs text-muted-foreground">终点</label>
      <select className={SELECT_CLASS} value={to} onChange={(e) => { setTo(e.target.value); setResult(null) }}>
        <option value="">选择知识点…</option>
        {flat.map((n) => (
          <option key={n.id} value={n.id}>{n.title}</option>
        ))}
      </select>

      <div className="flex justify-end">
        <Button size="sm" onClick={() => void find()} disabled={!from || !to || from === to || busy}>
          {busy ? '查找中…' : '查找路径'}
        </Button>
      </div>

      {err && <div className="text-sm text-destructive">{err}</div>}
      {notFound && <div className="text-sm text-muted-foreground">两点间不存在可达路径</div>}
      {result && (
        <div className="rounded-md border border-input p-3">
          <div className="mb-2 text-xs text-muted-foreground">路径（{result.path.length} 步）</div>
          <div className="flex flex-col">
            {result.path.map((id, i) => (
              <div key={id} className="flex flex-col">
                <button
                  type="button"
                  className="flex items-center gap-2 rounded-md border border-input px-2 py-1.5 text-left text-sm hover:bg-accent"
                  onClick={() => onJump(id)}
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary text-[11px] font-medium text-primary-foreground">
                    {i + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{result.titles[i] ?? id}</span>
                </button>
                {i < result.path.length - 1 && (
                  <ArrowDown className="my-0.5 self-center h-3.5 w-3.5 text-muted-foreground" />
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
