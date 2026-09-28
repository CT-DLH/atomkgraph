// 复习提醒面板（计划书模块5）：展示到期复习队列，可标记完成。
// 进入时拉取到期项；顶部数量即「待复习」提醒。UI 使用 shadcn/ui + Tailwind（R2 迁移）。

import { useEffect, useState } from 'react'
import { Bell } from 'lucide-react'
import { api } from '../api.js'
import { Button } from './ui/button.js'
import { Badge } from './ui/badge.js'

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
    <div className="flex flex-col gap-3 p-4">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold">待复习（{items.length}）</h3>
        {items.length > 0 && <Bell className="h-4 w-4 text-primary" />}
      </div>
      {loading ? (
        <div className="text-sm text-muted-foreground">加载中…</div>
      ) : items.length === 0 ? (
        <div className="text-sm text-muted-foreground">暂无到期复习内容 🎉</div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {items.map((it) => (
            <div key={it.queue_id} className="flex items-center gap-3 rounded-md border border-input px-3 py-2">
              <span
                className="min-w-0 flex-1 cursor-pointer truncate text-sm hover:text-primary hover:underline"
                onClick={() => onJump?.(it.knowledge_id)}
              >
                {titles[it.knowledge_id] ?? it.knowledge_id}
              </span>
              <Badge variant="secondary" className="shrink-0 text-[11px]">
                到期 {it.due_at.slice(0, 10)}
              </Badge>
              <Button size="sm" variant="outline" className="h-7 shrink-0" onClick={() => void done(it.queue_id)}>
                完成
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
