// 学习仪表盘（计划书模块5）：总览 + 掌握度分布 + 各顶层节点进度。

import { useEffect, useState } from 'react'
import { api } from '../api.js'

type Stats = Awaited<ReturnType<typeof api.dashboard>>

function fmtDuration(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分`
}

export function Dashboard() {
  const [s, setS] = useState<Stats | null>(null)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    void api.dashboard().then(setS).catch((e) => setErr((e as Error).message))
  }, [])

  if (err) return <div className="error">{err}</div>
  if (!s) return <div className="placeholder">加载仪表盘…</div>

  const maxCount = Math.max(1, ...s.distribution.map((d) => d.count))

  return (
    <div className="dashboard">
      <div className="stat-cards">
        <div className="stat-card"><div className="stat-num">{s.totalKnowledge}</div><div className="stat-lbl">知识点总数</div></div>
        <div className="stat-card"><div className="stat-num ok">{s.mastered}</div><div className="stat-lbl">已掌握</div></div>
        <div className="stat-card"><div className="stat-num warn">{s.weak}</div><div className="stat-lbl">薄弱</div></div>
        <div className="stat-card"><div className="stat-num">{s.learning}</div><div className="stat-lbl">学习中</div></div>
        <div className="stat-card"><div className="stat-num dim">{s.untouched}</div><div className="stat-lbl">未学习</div></div>
        <div className="stat-card"><div className="stat-num">{fmtDuration(s.totalDurationSec)}</div><div className="stat-lbl">总学习时长</div></div>
      </div>

      <h3 className="dash-title">掌握度分布</h3>
      <div className="histogram">
        {s.distribution.map((d) => (
          <div key={d.label} className="hist-col">
            <div className="hist-bar" style={{ height: `${(d.count / maxCount) * 100}%` }} title={`${d.count} 个`} />
            <div className="hist-count">{d.count}</div>
            <div className="hist-label">{d.label}</div>
          </div>
        ))}
      </div>

      <h3 className="dash-title">各顶层节点进度</h3>
      {s.chapters.length === 0 ? (
        <div className="placeholder">暂无知识点</div>
      ) : (
        <div className="chapter-list">
          {s.chapters.map((c) => (
            <div key={c.knowledge_id} className="chapter-row">
              <span className="chapter-name">{c.title}</span>
              <span className="chapter-meta">{c.childCount} 子节点</span>
              <div className="progress-track"><div className="progress-fill" style={{ width: `${c.score}%` }} /></div>
              <span className="chapter-score">{c.score}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
