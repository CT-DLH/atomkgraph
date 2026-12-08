// 设置页的「离线数据」区块：下载全部到本地、查看占用、清空。
//
// 设计取向
// ────────
// · 「一键下载全部」是主操作 —— 用户不需要理解缓存策略，点一下就完事
// · 下载过程逐条显示进度（知识树 → 题目 → 知识点…），5 个请求串行约 1 秒，
//   不给反馈会让人怀疑是不是卡住了
// · 明确写出「断网后能看什么、不能做什么」，避免产生错误预期
//   （关键限制：**重新打开网址**这一步，浏览器仍需要后端在线过至少一次）
// · 失败不整体失败：某个接口挂了，已下到的部分仍然可用，逐条报出来

import { useCallback, useEffect, useState } from 'react'
import {
  OFFLINE_BUNDLE,
  clearOffline,
  getOfflineMeta,
  isOfflineSupported,
  syncAll,
  type OfflineMeta,
  type SyncProgress,
} from '../lib/offline.js'
import { Button } from './ui/button.js'

function fmtBytes(n: number): string {
  if (n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / 1048576).toFixed(1)} MB`
}

function fmtTime(ts: number): string {
  if (!ts) return '从未同步'
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function OfflineSettings() {
  const [meta, setMeta] = useState<OfflineMeta | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<SyncProgress | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [failed, setFailed] = useState<string[]>([])
  const supported = isOfflineSupported()

  const refresh = useCallback(async () => {
    setMeta(await getOfflineMeta())
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleSync = async (): Promise<void> => {
    setBusy(true)
    setMsg(null)
    setFailed([])
    setProgress(null)
    try {
      const r = await syncAll(setProgress)
      setMeta(r.meta)
      setFailed(r.failed)
      if (r.ok) {
        setMsg(`已下载 ${r.entries}/${OFFLINE_BUNDLE.length} 项，共 ${fmtBytes(r.bytes)}`)
      } else {
        setMsg('下载失败：后端可能没有启动')
      }
    } catch (e) {
      setMsg(`下载出错：${(e as Error).message}`)
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }

  const handleClear = async (): Promise<void> => {
    if (!window.confirm('清空后离线将无法读取任何内容，确定吗？')) return
    setBusy(true)
    setMsg(null)
    try {
      await clearOffline()
      await refresh()
      setMsg('已清空本地缓存')
    } finally {
      setBusy(false)
    }
  }

  if (!supported) {
    return (
      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-medium">离线数据</h3>
          <p className="text-xs text-muted-foreground">
            当前浏览器不支持 IndexedDB（可能处于无痕/隐私模式），无法缓存离线数据。
          </p>
        </div>
      </section>
    )
  }

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">离线数据</h3>
        <p className="text-xs text-muted-foreground">
          把全部知识点和题目下载到本机。之后即使关掉电脑上的后端，手机也能继续阅读和做题。
        </p>
      </div>

      <div className="rounded-lg border border-border p-3 text-xs">
        <div className="flex flex-wrap gap-x-6 gap-y-1">
          <span>
            本地已缓存：<b>{meta?.entries ?? 0}</b> 项
          </span>
          <span>
            占用：<b>{fmtBytes(meta?.bytes ?? 0)}</b>
          </span>
          <span>
            上次同步：<b>{fmtTime(meta?.fetchedAt ?? 0)}</b>
          </span>
        </div>
        {busy && progress && (
          <div className="mt-2 text-muted-foreground">
            正在下载 {progress.label}（{progress.done}/{progress.total}）… 已收{' '}
            {fmtBytes(progress.bytes)}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void handleSync()} disabled={busy}>
          {busy ? '下载中…' : '下载全部到本地'}
        </Button>
        <Button size="sm" variant="outline" onClick={() => void handleClear()} disabled={busy}>
          清空缓存
        </Button>
      </div>

      {msg && <div className="rounded-md bg-secondary px-3 py-2 text-xs">{msg}</div>}
      {failed.length > 0 && (
        <div className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <div className="mb-1">以下项目未能下载（其余已保存）：</div>
          <ul className="list-disc pl-4">
            {failed.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        </div>
      )}

      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none">离线能做什么、不能做什么</summary>
        <div className="mt-2 space-y-1 pl-4">
          <p>
            <b>可以</b>：浏览知识树与正文、查看公式、做题目、看复习队列。
          </p>
          <p>
            <b>不可以</b>：新建/编辑/删除（会提示连接失败）、AI 对话与语义检索、
            上传图片。这些都需要后端。
          </p>
          <p>
            <b>注意</b>：如果彻底关掉页面再重新打开网址，浏览器仍需要后端在线过一次
            —— 网页外壳本身要靠缓存取出，长时间不用可能被系统清理。
            想彻底摆脱这个限制，请用 APK 版本。
          </p>
        </div>
      </details>
    </section>
  )
}
