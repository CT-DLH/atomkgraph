// 复习提醒面板（计划书模块5）：展示到期复习队列，可标记完成。
// 进入时拉取到期项；顶部数量即「待复习」提醒。

import { useEffect, useState } from 'react'
import { api } from '../api.js'

interface DueItem {
  queue_id: string
  knowledge_id: string
  due_at: string
  priority: number
}

export function ReviewPanel({ onJump }: { onJump?: (knowledgeId: string) => void }) {
  const [items, setItems] = useState<DueItem[]>([])
  const [titles, setTitles] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)

  const load = async () => {
    setLoading(true)
    try {
      const due = await api.dueReviews()
      setItems(due)
      // 补充标题
      const map: Record<string, string> = {}
      for (const d of due) {
        try {
          const detail = await api.detail(d.knowledge_id)
          map[d.knowledge_id] = detail.knowledge.title
        } catch {
          map[d.knowledge_id] = d.knowledge_id
        }
      }
      setTitles(map)
    } catch {
      /* 后端未启动 */
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const done = async (queueId: string) => {
    await api.completeReview(queueId)
    await load()
  }

  return (
    <div className="review-panel">
      <h3 className="q-panel-title">
        待复习（{items.length}）
        {items.length > 0 && <span className="review-badge">🔔</span>}
      </h3>
      {loading ? (
        <div className="placeholder">加载中…</div>
      ) : items.length === 0 ? (
        <div className="placeholder">暂无到期复习内容 🎉</div>
      ) : (
        <div className="review-list">
          {items.map((it) => (
            <div key={it.queue_id} className="review-item">
              <span className="review-title" onClick={() => onJump?.(it.knowledge_id)}>
                {titles[it.knowledge_id] ?? it.knowledge_id}
              </span>
              <span className="review-due">到期 {it.due_at.slice(0, 10)}</span>
              <button className="q-mini-btn" onClick={() => void done(it.queue_id)}>
                完成
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
