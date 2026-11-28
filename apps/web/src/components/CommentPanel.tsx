// 评论区面板（R4 / W3）：用户在评论区提问 → AI 以老师身份作答；同时保留原有的
// 「AI 模拟学生挑刺 → 老师采纳建议」审核流程。
// 薄客户端：全部经 api.ts 调后端。
// 设计：评论只在「采纳」时标记状态，不会自动改写讲解——改动仍走编辑流程（存历史版本）。
//
// 两层列表：后端 `GET /api/comments` 只返回顶层帖（parent_id IS NULL），回复由
// `GET /api/comments/:id/replies` 按父帖单独取。所以 `items` 是顶层帖，`replies`
// 是 {父帖 id → 回复数组}，渲染时合并成缩进的两层。
import { useCallback, useEffect, useState } from 'react'
import {
  MessageSquareWarning,
  Sparkles,
  Check,
  X,
  Trash2,
  Loader2,
  RefreshCw,
  Send,
  Reply,
} from 'lucide-react'
import { api } from '../api.js'
import { Button } from './ui/button.js'
import { Badge } from './ui/badge.js'
import { Textarea } from './ui/textarea.js'
import { cn } from '../lib/utils.js'
import type { Comment, CommentTargetType } from '@atomkgraph/shared'

type Filter = 'open' | 'all'

const fmtTime = (iso: string): string => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * 「学生挑刺」评论：只有这一类才带「讲解优化建议」。用户自己的提问与 AI 回复都不显示
 * suggestion 区块——那个字段是「给作者的改进建议」，受众不同。
 */
const isCritique = (c: Comment): boolean => c.author === 'ai' && c.parent_id === null && !!c.suggestion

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
  // {父帖 comment_id → 该帖的回复（时间正序）}。顶层列表里不含回复，需单独取。
  const [replies, setReplies] = useState<Record<string, Comment[]>>({})
  const [draft, setDraft] = useState('')
  const [filter, setFilter] = useState<Filter>('open')
  const [busy, setBusy] = useState(false)
  // 正在等 AI 回复的那条帖 id（只用来给对应按钮转圈，不阻塞其他行）
  const [replyingId, setReplyingId] = useState<string | null>(null)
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
      // 回复不在顶层列表里。按父帖并发取一次，失败的单条降级为空数组——
      // 取回复失败不该让整个面板报错，顶层帖本身仍可正常展示与操作。
      const pairs = await Promise.all(
        rows.map(async (c) => {
          try {
            return [c.comment_id, await api.commentReplies(c.comment_id)] as const
          } catch {
            return [c.comment_id, [] as Comment[]] as const
          }
        }),
      )
      setReplies(Object.fromEntries(pairs))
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

  /** 用户发帖：走已有的 POST /api/comments（author 由后端固定为 'user'）。 */
  const onSend = async () => {
    const content = draft.trim()
    if (!content || busy) return
    setBusy(true)
    try {
      await api.addComment({ target_type: targetType, target_id: targetId, content, role: '我' })
      setDraft('')
      await reload()
      flash('已发布提问，点「让 AI 回答」请老师解答')
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  /** 让 AI 老师回复某条顶层帖；返回的回复立刻并入本地，省一次往返。 */
  const onReply = async (id: string) => {
    setReplyingId(id)
    flash('AI 老师正在作答…')
    try {
      const reply = await api.replyComment(id)
      // 后端对同一父帖会复用已有回复（不重复烧 token），这里按 id 去重再并入。
      setReplies((cur) => {
        const list = cur[id] ?? []
        if (list.some((r) => r.comment_id === reply.comment_id)) return cur
        return { ...cur, [id]: [...list, reply] }
      })
      flash(reply.author === 'ai' ? 'AI 老师已作答' : '已收到回复')
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setReplyingId(null)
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

  // 标题分别统计：待处理的「用户提问」数 + 顶层帖总数（不把回复算进来，避免数字虚高）。
  const openUserCount = items.filter((c) => c.author === 'user' && c.status === 'open').length
  const shown = filter === 'open' ? items.filter((c) => c.status === 'open') : items
  // 回复对题目和知识点都开放：后端 `generateReply` 按 `target_type` 组装不同材料块
  // （题目附题干/选项/解析，知识点附标题+正文），两类目标都能得到贴合上下文的讲解。
  const canReply = targetType === 'question' || targetType === 'knowledge'

  return (
    <div className="mt-4 border-t border-input pt-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <MessageSquareWarning className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-semibold">
          提问与回复（{openUserCount} 待处理 / {items.length} 条）
        </span>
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

      {/* 发帖区：标题行下方、列表上方 */}
      <div className="mb-3">
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={3}
          placeholder={
              targetType === 'question'
                ? '针对这道题提问，AI 会以老师身份解答'
                : '针对这个知识点提问，AI 会以老师身份解答'
          }
          className="text-sm"
          disabled={busy}
          // Ctrl/⌘+Enter 发送：中文输入法里 Enter 常被用来选词，用组合键不会误发。
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              void onSend()
            }
          }}
        />
        <div className="mt-1.5 flex items-center gap-2">
          <Button
            size="sm"
            className="h-7"
            onClick={() => void onSend()}
            disabled={busy || draft.trim().length === 0}
            title="发送（Ctrl/⌘+Enter）"
          >
            {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Send className="mr-1 h-3.5 w-3.5" />}
            发送
          </Button>
          <span className="text-[11px] text-muted-foreground">Ctrl/⌘ + Enter 快捷发送</span>
        </div>
      </div>

      {shown.length === 0 ? (
        <div className="py-2 text-sm text-muted-foreground">
          {items.length === 0 ? '还没有提问——在上面输入，或点「让 AI 挑刺」生成' : '没有待处理的提问 🎉'}
        </div>
      ) : (
        <div className="space-y-2">
          {shown.map((c) => {
            // 该顶层帖下的回复（时间正序，后端已排好）
            const children = replies[c.comment_id] ?? []
            return (
              <div key={c.comment_id} className="rounded-md border border-input p-2.5">
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{c.role}</span>
                  {c.author === 'ai' && c.source === 'ai' && (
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
                {isCritique(c) && (
                  <div className={cn('mt-2 rounded border-l-2 border-primary/50 bg-accent/40 px-2 py-1.5 text-sm')}>
                    <div className="mb-0.5 text-[11px] font-medium text-muted-foreground">讲解优化建议</div>
                    <div className="whitespace-pre-wrap">{c.suggestion}</div>
                  </div>
                )}

                {/* 回复：左侧竖线缩进，不显示 suggestion 区块（回复不是建议） */}
                {children.length > 0 && (
                  <div className="mt-2 space-y-1.5 border-l-2 border-primary/30 pl-3">
                    {children.map((r) => (
                      <div key={r.comment_id} className="rounded bg-accent/30 px-2 py-1.5">
                        <div className="mb-0.5 flex flex-wrap items-center gap-2">
                          <span className="text-[12px] font-medium">{r.author === 'ai' ? 'AI 老师' : r.role}</span>
                          <span className="ml-auto text-[11px] text-muted-foreground">{fmtTime(r.create_time)}</span>
                        </div>
                        <div className="text-sm whitespace-pre-wrap">{r.content}</div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-2 flex flex-wrap items-center gap-1">
                  {c.status === 'open' ? (
                    <>
                      <Button size="sm" className="h-7" onClick={() => void setStatus(c, 'adopted')} disabled={busy}>
                        <Check className="mr-1 h-3.5 w-3.5" />
                        {isCritique(c) ? '采纳建议' : '标记已处理'}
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
                  {canReply && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7"
                      onClick={() => void onReply(c.comment_id)}
                      disabled={busy || replyingId === c.comment_id}
                      title="让 AI 以老师身份解答这条提问"
                    >
                      {replyingId === c.comment_id ? (
                        <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Reply className="mr-1 h-3.5 w-3.5" />
                      )}
                      让 AI 回答
                    </Button>
                  )}
                  {isCritique(c) && (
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
            )
          })}
        </div>
      )}

      {msg && <div className={cn('pt-2 text-sm', isError ? 'text-destructive' : 'text-muted-foreground')}>{msg}</div>}
      <div className="pt-1 text-[11px] text-muted-foreground">
        提问由你自己发起，AI 以老师身份作答；「让 AI 挑刺」仍会模拟不同学生角色独立提问。
        采纳建议需人工审核，不会自动改写讲解。
      </div>
    </div>
  )
}
