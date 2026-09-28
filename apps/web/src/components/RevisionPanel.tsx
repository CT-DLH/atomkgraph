// 历史版本面板（knowledge_revision）：列出编辑快照，支持回滚。
// 薄客户端：经 api.ts 调后端。UI 使用 shadcn/ui + Tailwind（R2 迁移）。

import { useCallback, useEffect, useState } from 'react'
import { api } from '../api.js'
import { Button } from './ui/button.js'
import { Badge } from './ui/badge.js'

interface Revision {
  revision_id: string
  snapshot: string
  change_note: string
  create_time: string
}

function snapTitle(snapshot: string): string {
  try {
    return (JSON.parse(snapshot) as { title?: string }).title ?? '(无标题)'
  } catch {
    return '(快照解析失败)'
  }
}

export function RevisionPanel({
  knowledgeId,
  onRestored,
}: {
  knowledgeId: string
  onRestored: () => void
}) {
  const [revs, setRevs] = useState<Revision[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const reload = useCallback(async () => {
    try {
      setRevs(await api.revisions(knowledgeId))
      setErr(null)
    } catch (e) {
      setErr((e as Error).message)
    }
  }, [knowledgeId])

  useEffect(() => {
    void reload()
  }, [reload])

  const onRollback = async (rid: string) => {
    setBusy(true)
    setErr(null)
    try {
      await api.rollback(knowledgeId, rid)
      await reload()
      onRestored()
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-4 border-t border-input pt-3">
      <h4 className="mb-2 text-sm font-semibold">历史版本</h4>
      {err && <div className="mb-2 text-sm text-destructive">{err}</div>}
      {revs.length === 0 && !err ? (
        <div className="text-sm text-muted-foreground">暂无历史版本（编辑一次后即产生）</div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {revs.map((r) => (
            <div key={r.revision_id} className="flex items-center gap-2 rounded-md border border-input px-2.5 py-1.5">
              <span className="min-w-0 flex-1 truncate text-sm">{snapTitle(r.snapshot)}</span>
              <Badge variant="secondary" className="shrink-0 text-[11px]">
                {r.change_note || '编辑'}
              </Badge>
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {new Date(r.create_time).toLocaleString()}
              </span>
              <Button
                size="sm"
                variant="outline"
                className="h-7 shrink-0"
                disabled={busy}
                onClick={() => void onRollback(r.revision_id)}
              >
                回滚
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
