// 标签管理面板（模块：分层标签树）。
// 展示标签树、新建标签（可指定父标签）；点击标签回调 onSelect 供父级筛选。
// 薄客户端：全部经 api.ts 调后端。UI 使用 shadcn/ui + Tailwind（R2 迁移）。

import { useCallback, useEffect, useState } from 'react'
import { api, type TagTreeNode } from '../api.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'
import { cn } from '../lib/utils.js'

function TagNodeView({
  node,
  depth,
  selectedId,
  onSelect,
}: {
  node: TagTreeNode
  depth: number
  selectedId: string | null
  onSelect: (t: TagTreeNode) => void
}) {
  const [open, setOpen] = useState(true)
  const hasChildren = node.children.length > 0
  const isSelected = selectedId === node.tag_id

  return (
    <div>
      <div
        className={cn(
          'flex items-center gap-1 rounded px-1 py-0.5 text-sm hover:bg-accent',
          isSelected && 'bg-accent text-accent-foreground',
        )}
        style={{ paddingLeft: depth * 16 + 4 }}
      >
        <button
          className="w-4 shrink-0 text-xs text-muted-foreground disabled:opacity-30"
          onClick={(e) => {
            e.stopPropagation()
            setOpen((v) => !v)
          }}
          disabled={!hasChildren}
          aria-label={open ? '收起' : '展开'}
        >
          {hasChildren ? (open ? '▾' : '▸') : '·'}
        </button>
        <span className="flex-1 cursor-pointer truncate" onClick={() => onSelect(node)}>
          #{node.name}
        </span>
      </div>
      {open &&
        node.children.map((c) => (
          <TagNodeView
            key={c.tag_id}
            node={c}
            depth={depth + 1}
            selectedId={selectedId}
            onSelect={onSelect}
          />
        ))}
    </div>
  )
}

export function TagPanel({
  onSelect,
}: {
  onSelect?: (tag: TagTreeNode | null) => void
}) {
  const [tree, setTree] = useState<TagTreeNode[]>([])
  const [selected, setSelected] = useState<TagTreeNode | null>(null)
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const reload = useCallback(async () => {
    try {
      setTree(await api.tagTree())
      setErr(null)
    } catch (e) {
      setErr((e as Error).message)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const onCreate = async () => {
    const name = newName.trim()
    if (!name) return
    setBusy(true)
    setErr(null)
    try {
      await api.createTag({ name, parent_tag_id: selected?.tag_id ?? null })
      setNewName('')
      await reload()
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const pick = (t: TagTreeNode | null) => {
    setSelected(t)
    onSelect?.(t)
  }

  return (
    <div className="p-4">
      <div className="mb-3 flex items-center gap-3">
        <h3 className="text-base font-semibold">标签</h3>
        {selected && (
          <button
            className="text-xs text-primary hover:underline"
            onClick={() => pick(null)}
          >
            取消选中（新建顶级标签）
          </button>
        )}
      </div>

      <div className="mb-3 flex gap-2">
        <Input
          className="h-8 flex-1"
          value={newName}
          placeholder={selected ? `在 #${selected.name} 下新建标签` : '新建顶级标签'}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void onCreate()}
          disabled={busy}
        />
        <Button size="sm" className="h-8" onClick={() => void onCreate()} disabled={busy}>
          新建
        </Button>
      </div>

      {err && (
        <div className="mb-2 rounded border border-destructive/50 bg-destructive/10 px-2 py-1 text-xs text-destructive">
          {err}
        </div>
      )}

      <div>
        {tree.length === 0 && !err && (
          <div className="text-sm text-muted-foreground">暂无标签，先在上方新建一个</div>
        )}
        {tree.map((n) => (
          <TagNodeView
            key={n.tag_id}
            node={n}
            depth={0}
            selectedId={selected?.tag_id ?? null}
            onSelect={pick}
          />
        ))}
      </div>
    </div>
  )
}
