// 离线状态条：告诉用户「现在读的是本地缓存」以及「什么时候同步的」。
//
// 为什么需要有这个东西
// ──────────────────
// 缓存一旦生效，界面看起来和在线时一模一样 —— 这正是危险之处：
// 用户会以为看到的是最新内容，其实是几小时前同步的。
// 所以必须显式标注数据的时间点，把「旧」这件事摆到明面上。
//
// 只在离线时出现，在线时完全不占位置。

import { useEffect, useState } from 'react'
import { getOfflineMeta, isOnline, subscribeOnline, type OfflineMeta } from '../lib/offline.js'

/** 把时间差写成「刚刚 / 3 分钟前 / 2 小时前 / 3 天前」。 */
function ago(ts: number): string {
  if (!ts) return '从未同步'
  const d = Date.now() - ts
  if (d < 60_000) return '刚刚'
  const min = Math.floor(d / 60_000)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  return `${Math.floor(hr / 24)} 天前`
}

export function OfflineBanner({ onSync }: { onSync?: () => void }) {
  const [online, setOnlineTrue] = useState(isOnline())
  const [meta, setMeta] = useState<OfflineMeta | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    const unsub = subscribeOnline(setOnlineTrue)
    void getOfflineMeta().then(setMeta)
    return unsub
  }, [online])

  if (online) return null

  const handleSync = (): void => {
    if (!onSync) return
    setChecking(true)
    onSync()
    // 同步是异步的，这里只给个短暂的「已尝试」反馈，真实结果由 onSync 自己展示
    window.setTimeout(() => setChecking(false), 1200)
  }

  return (
    <div className="akg-offline-banner" role="status">
      <span className="akg-offline-dot" aria-hidden="true" />
      <span>
        离线模式 —— 显示 {meta?.fetchedAt ? ago(meta.fetchedAt) : '本地'}的数据
        {meta?.entries ? `（${meta.entries} 项已缓存）` : ''}
      </span>
      {onSync && (
        <button type="button" className="akg-offline-retry" onClick={handleSync} disabled={checking}>
          {checking ? '尝试连接…' : '重试连接'}
        </button>
      )}
    </div>
  )
}
