// 学习仪表盘（计划书模块5）：总览 + 掌握度分布 + 各顶层节点进度。
// UI 使用 shadcn/ui + Tailwind（R2 迁移）。

import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { cn } from '../lib/utils.js'

type Stats = Awaited<ReturnType<typeof api.dashboard>>

function fmtDuration(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分`
}

/** 统计卡：大数字 + 说明。 */
function StatCard({ value, label, tone }: { value: string | number; label: string; tone?: 'ok' | 'warn' | 'dim' }) {
  return (
    <div className="flex min-w-[120px] flex-1 flex-col gap-1 rounded-lg border border-input bg-card px-4 py-3">
      <div
        className={cn(
          'text-2xl font-semibold tabular-nums',
          tone === 'ok' && 'text-emerald-500',
          tone === 'warn' && 'text-red-500',
          tone === 'dim' && 'text-muted-foreground',
        )}
      >
        {value}
      </div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </div>
  )
}

export function Dashboard() {
  const [s, setS] = useState<Stats | null>(null)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    void api.dashboard().then(setS).catch((e) => setErr((e as Error).message))
  }, [])

  if (err) return <div className="p-4 text-sm text-destructive">{err}</div>
  if (!s) return <div className="p-4 text-sm text-muted-foreground">加载仪表盘…</div>

  const maxCount = Math.max(1, ...s.distribution.map((d) => d.count))

  return (
    <div className="flex flex-col gap-6 p-4">
      <div className="flex flex-wrap gap-3">
        <StatCard value={s.totalKnowledge} label="知识点总数" />
        <StatCard value={s.mastered} label="已掌握" tone="ok" />
        <StatCard value={s.weak} label="薄弱" tone="warn" />
        <StatCard value={s.learning} label="学习中" />
        <StatCard value={s.untouched} label="未学习" tone="dim" />
        <StatCard value={fmtDuration(s.totalDurationSec)} label="总学习时长" />
      </div>

      <section>
        <h3 className="mb-3 text-sm font-semibold">掌握度分布</h3>
        <div className="flex h-40 items-end gap-2">
          {s.distribution.map((d) => (
            <div key={d.label} className="flex flex-1 flex-col items-center gap-1">
              <div
                className="w-full rounded-t bg-primary/70"
                style={{ height: `${(d.count / maxCount) * 100}%`, minHeight: d.count > 0 ? 4 : 0 }}
                title={`${d.count} 个`}
              />
              <div className="text-xs tabular-nums text-muted-foreground">{d.count}</div>
              <div className="text-[11px] text-muted-foreground">{d.label}</div>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-semibold">各顶层节点进度</h3>
        {s.chapters.length === 0 ? (
          <div className="text-sm text-muted-foreground">暂无知识点</div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {s.chapters.map((c) => (
              <div key={c.knowledge_id} className="flex items-center gap-3">
                <span className="w-48 shrink-0 truncate text-sm">{c.title}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{c.childCount} 子节点</span>
                <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-secondary">
                  <div className="h-full rounded-full bg-primary" style={{ width: `${c.score}%` }} />
                </div>
                <span className="w-8 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{c.score}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
