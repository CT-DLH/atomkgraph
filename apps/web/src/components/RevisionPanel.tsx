// 历史版本面板（knowledge_revision）：列出编辑快照，支持回滚。
// 薄客户端：经 api.ts 调后端。

import { useCallback, useEffect, useState } from 'react'
import { api } from '../api.js'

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
    <div className="revision-panel">
      <h4>历史版本</h4>
      {err && <div className="error">{err}</div>}
      {revs.length === 0 && !err ? (
        <div className="empty">暂无历史版本（编辑一次后即产生）</div>
      ) : (
        <div className="revision-list">
          {revs.map((r) => (
            <div key={r.revision_id} className="revision-item">
              <div className="revision-meta">
                <span className="revision-title">{snapTitle(r.snapshot)}</span>
                <span className="revision-note">{r.change_note || '编辑'}</span>
                <span className="revision-time">{new Date(r.create_time).toLocaleString()}</span>
              </div>
              <button disabled={busy} onClick={() => void onRollback(r.revision_id)}>
                回滚
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
