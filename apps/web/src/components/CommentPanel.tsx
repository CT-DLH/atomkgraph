// 评论区面板（R4）：模拟学生提问挑刺 → AI 给建议 → 审核后由老师采纳。
// 薄客户端：全部经 api.ts 调后端。
// 设计：评论只在「采纳」时标记状态，不会自动改写讲解——改动仍走编辑流程（存历史版本）。
import { useCallback, useEffect, useState } from 'react'
import { MessageSquareWarning, Sparkles, Check, X, Trash2, Loader2, RefreshCw } from 'lucide-react'
import { api } from '../api.js'
import { Button } from './ui/button.js'
import { Badge } from './ui/badge.js'
import { cn } from '../lib/utils.js'
import type { Comment, CommentTargetType } from '@atomkgraph/shared'

type Filter = 'open' | 'all'

const fmtTime = (iso: string): string => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function CommentPanel({
  targetType,
  targetId,
  /** 采纳建议后回调（父级可据此提示用户去编辑 content） */
  onAdopt,
}: {
  targetType: CommentTargetType
  targetId: string
  onAdopt?: (c: Comment) => void
}) {
  const [items, setItems] = useState<Comment[]>([])
  const [filter, setFilter] = useState<Filter>('open')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [isError, setIsError] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)

  const flash = (text: string, error = false) => {
    setIsError(error)
    setMsg(text)
  }

  const reload = useCallback(async () => {
    try {
      const rows = await api.comments(targetType, targetId)
      setItems(rows)
    } catch (e) {
      flash((e as Error).message, true)
    }
  }, [targetType, targetId])

  useEffect(() => {
    void reload()
  }, [reload])

  const onGenerate = async () => {
    setBusy(true)
    flash('AI 模拟学生挑刺中…（每位学生一次独立提问）')
    try {
      const r = await api.generateComments({ target_type: targetType, target_id: targetId, count: 3 })
      await reload()
      flash(`本轮生成 ${r.comments.length} 条学生提问（${r.model}）`)
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const setStatus = async (c: Comment, status: Comment['status']) => {
    setBusy(true)
    try {
      const updated = await api.updateComment(c.comment_id, { status })
      await reload()
      if (status === 'adopted') {
        onAdopt?.(updated)
        flash('已标记为采纳——请据此编辑讲解内容（会存历史版本）')
      }
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const onDelete = async (c: Comment) => {
    setBusy(true)
    try {
      await api.deleteComment(c.comment_id)
      await reload()
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const copySuggestion = async (c: Comment) => {
    try {
      await navigator.clipboard.writeText(c.suggestion)
      setCopied(c.comment_id)
      window.setTimeout(() => setCopied((cur) => (cur === c.comment_id ? null : cur)), 2000)
    } catch {
      flash('复制失败（浏览器未授权剪贴板）', true)
    }
  }

  const openCount = items.filter((c) => c.status === 'open').length
  const shown = filter === 'open' ? items.filter((c) => c.status === 'open') : items

  return (
    <div className="mt-4 border-t border-input pt-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <MessageSquareWarning className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-semibold">学生提问（{openCount} 待处理 / {items.length} 条）</span>
        <Button
          variant={filter === 'open' ? 'default' : 'ghost'}
          size="sm"
          className="h-7"
          onClick={() => setFilter('open')}
        >
          待处理
        </Button>
        <Button
          variant={filter === 'all' ? 'default' : 'ghost'}
          size="sm"
          className="h-7"
          onClick={() => setFilter('all')}
        >
          全部
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="ml-auto h-7"
          onClick={() => void onGenerate()}
          disabled={busy}
          title="让 AI 扮演学生角色提问挑刺"
        >
          {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Sparkles className="mr-1 h-3.5 w-3.5" />}
          让 AI 挑刺
        </Button>
        <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => void reload()} disabled={busy} title="刷新">
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </div>

      {shown.length === 0 ? (
        <div className="py-2 text-sm text-muted-foreground">
          {items.length === 0 ? '暂无学生提问，点「让 AI 挑刺」生成' : '没有待处理的提问 🎉'}
        </div>
      ) : (
        <div className="space-y-2">
          {shown.map((c) => (
            <div key={c.comment_id} className="rounded-md border border-input p-2.5">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{c.role}</span>
                {c.source === 'ai' && (
                  <Badge variant="secondary" className="px-1 text-[10px]">
                    AI 模拟
                  </Badge>
                )}
                {c.status === 'adopted' && <Badge className="px-1 text-[10px]">已采纳</Badge>}
                {c.status === 'dismissed' && (
                  <Badge variant="outline" className="px-1 text-[10px]">
                    已忽略
                  </Badge>
                )}
                <span className="ml-auto text-[11px] text-muted-foreground">{fmtTime(c.create_time)}</span>
              </div>
              {c.persona && <div className="mb-1 text-[11px] text-muted-foreground">角色特征：{c.persona}</div>}
              <div className="text-sm whitespace-pre-wrap">{c.content}</div>
              {c.suggestion && (
                <div className={cn('mt-2 rounded border-l-2 border-primary/50 bg-accent/40 px-2 py-1.5 text-sm')}>
                  <div className="mb-0.5 text-[11px] font-medium text-muted-foreground">讲解优化建议</div>
                  <div className="whitespace-pre-wrap">{c.suggestion}</div>
                </div>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-1">
                {c.status === 'open' ? (
                  <>
                    <Button size="sm" className="h-7" onClick={() => void setStatus(c, 'adopted')} disabled={busy}>
                      <Check className="mr-1 h-3.5 w-3.5" />
                      采纳建议
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7"
                      onClick={() => void setStatus(c, 'dismissed')}
                      disabled={busy}
                    >
                      <X className="mr-1 h-3.5 w-3.5" />
                      忽略
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7"
                    onClick={() => void setStatus(c, 'open')}
                    disabled={busy}
                  >
                    重新打开
                  </Button>
                )}
                {c.suggestion && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7"
                    onClick={() => void copySuggestion(c)}
                    disabled={busy}
                  >
                    {copied === c.comment_id ? '已复制 ✓' : '复制建议'}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto h-7 text-destructive"
                  onClick={() => void onDelete(c)}
                  disabled={busy}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {msg && <div className={cn('pt-2 text-sm', isError ? 'text-destructive' : 'text-muted-foreground')}>{msg}</div>}
      <div className="pt-1 text-[11px] text-muted-foreground">
        学生由 AI 模拟（不同角色独立提问，避免上下文污染）；建议需人工审核后采纳，不会自动改写讲解。
      </div>
    </div>
  )
}
