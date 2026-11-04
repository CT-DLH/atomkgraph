// R50 侧边对话 Agent：右侧可折叠对话栏。
//
// 定位：与知识图谱同屏的「助手栏」——用户在这里提问、让模型解析并录入图谱。
// 与 CommentPanel 的区别：那个是「AI 模拟学生给单个节点挑刺」；
// 这里是「用户与 Agent 的自由多轮对话」，模型可调工具读写整张图。
//
// 上下文策略（与 core/services/chat-service 对齐）：
//   · 会话内历史全量落库、也全量进 prompt（不做窗口截断）；换话题新开对话；
//   · 工具调用/结果在消息流里折叠展示（默认收起，点开看全文）；
//   · 写操作由模型经工具触发，走与手工录入同一条路径（存版本、md_check）。

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  MessageSquare,
  Send,
  Plus,
  Trash2,
  ChevronDown,
  ChevronRight,
  Loader2,
  PanelRightClose,
  AlertCircle,
  Wrench,
  ImagePlus,
  X,
} from 'lucide-react'
import { api, uploadImage, type ChatSession, type ChatMessageRecord } from '../api.js'
import { MarkdownView } from './MarkdownView.js'
import { Button } from './ui/button.js'
import { Tooltip } from './ui/tooltip.js'
import { cn } from '../lib/utils.js'

/** 会话锚定信息（用于面板顶部显示「当前话题挂在哪个节点」）。 */
export interface ChatAnchorInfo {
  title: string
}

interface ChatPanelProps {
  /** 折叠开关由 App 控制（与左侧栏一致）。 */
  collapsed: boolean
  onToggle: () => void
  /** 点击工具卡里的知识点 id 时跳转（与图内跳转同一条路径）。 */
  onJump?: (id: string) => void
  /** 当前选中的知识点（可作为新会话的锚点）。 */
  selectedId?: string | null
}

/** 右侧助手栏宽度：可拖动调整并持久化（与左侧栏同一套做法）。 */
const WIDTH_KEY = 'akg-chat-width'
const MIN_WIDTH = 320
const MAX_WIDTH = 720
const DEFAULT_WIDTH = 380

function getInitialChatWidth(): number {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY))
    if (v >= MIN_WIDTH && v <= MAX_WIDTH) return v
  } catch {
    /* ignore */
  }
  return DEFAULT_WIDTH
}

function fmtTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 从工具结果的 JSON 里尽量挖出一个可跳转的知识点 id。 */
function extractJumpId(msg: ChatMessageRecord): string | null {
  const full = msg.meta?.full
  if (full && typeof full === 'object' && 'id' in full) {
    const id = (full as { id?: unknown }).id
    if (typeof id === 'string' && id.trim()) return id
  }
  return null
}

/** 单个工具调用结果卡（默认折叠，点开看完整 JSON）。 */
function ToolCard({
  msg,
  onJump,
  write,
}: {
  msg: ChatMessageRecord
  onJump?: (id: string) => void
  /** 该工具会不会写库（来自 /api/chat/tools 的 write 标记）——写操作给个明确标记。 */
  write?: boolean
}) {
  const [open, setOpen] = useState(false)
  const isError = msg.content.startsWith('错误：')
  const jumpId = extractJumpId(msg)
  let pretty = msg.content
  try {
    if (msg.meta?.full !== undefined) pretty = JSON.stringify(msg.meta.full, null, 2)
  } catch {
    /* 保持摘要文本 */
  }
  return (
    <div
      className={cn(
        'rounded border text-xs',
        isError ? 'border-destructive/50 bg-destructive/5' : 'border-border bg-muted/40',
      )}
    >
      <button
        className="flex w-full items-center gap-1 px-2 py-1 text-left hover:bg-accent/40"
        onClick={() => setOpen((v) => !v)}
      >
        {open ? (
          <ChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0" />
        )}
        <Wrench className="h-3 w-3 shrink-0 text-muted-foreground" />
        <span className="font-medium">{msg.tool_name ?? 'tool'}</span>
        {write && (
          <span
            className="shrink-0 rounded bg-amber-500/15 px-1 text-[10px] text-amber-700 dark:text-amber-400"
            title="该工具会写库（写入会留下历史版本）"
          >
            写操作
          </span>
        )}
        {jumpId && onJump && (
          <span
            role="link"
            tabIndex={0}
            className="ml-auto text-primary hover:underline"
            onClick={(e) => {
              e.stopPropagation()
              onJump(jumpId)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onJump(jumpId)
            }}
          >
            跳转
          </span>
        )}
      </button>
      {open && (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-border px-2 py-1 text-[11px] text-muted-foreground">
          {pretty}
        </pre>
      )}
    </div>
  )
}

/** 一条助手消息：可能的正文 + 工具调用链（工具结果紧随其后）。 */
function AssistantMessage({
  msg,
  toolResults,
  onJump,
  writeTools,
}: {
  msg: ChatMessageRecord
  toolResults: ChatMessageRecord[]
  onJump?: (id: string) => void
  /** 会写库的工具名集合（来自 /api/chat/tools），用于在卡片上标「写操作」。 */
  writeTools?: Set<string>
}) {
  return (
    <div className="flex flex-col gap-1">
      {msg.content.trim() && (
        <div className="rounded-lg rounded-tl-sm bg-muted px-3 py-2">
          <MarkdownView content={msg.content} />
        </div>
      )}
      {msg.tool_calls.length > 0 && (
        <div className="flex flex-col gap-1 pl-1">
          {msg.tool_calls.map((tc) => {
            const result = toolResults.find((r) => r.tool_call_id === tc.id)
            return result ? (
              <ToolCard
                key={tc.id}
                msg={result}
                onJump={onJump}
                write={writeTools?.has(tc.name)}
              />
            ) : (
              <div key={tc.id} className="flex items-center gap-1 text-[11px] text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" />
                调用 {tc.name}…
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function ChatPanel({ collapsed, onToggle, onJump, selectedId }: ChatPanelProps) {
  const [sessions, setSessions] = useState<ChatSession[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessageRecord[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showSessions, setShowSessions] = useState(false)
  const [pendingImages, setPendingImages] = useState<{ url: string; name: string }[]>([])
  const [uploading, setUploading] = useState(false)
  const [width, setWidth] = useState<number>(() => getInitialChatWidth())
  /** 会写库的工具名（来自 /api/chat/tools）——工具卡据此标「写操作」。 */
  const [writeTools, setWriteTools] = useState<Set<string>>(() => new Set())
  const listRef = useRef<HTMLDivElement | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  // 工具清单只拉一次：写标记是工具目录的属性，不会随会话变。
  useEffect(() => {
    void api
      .chatTools()
      .then((list) => setWriteTools(new Set(list.filter((t) => t.write).map((t) => t.name))))
      .catch(() => {
        /* 拉不到就不标；不影响对话本身 */
      })
  }, [])

  const active = sessions.find((s) => s.session_id === activeId) ?? null

  // 宽度持久化：面板靠右，拖动左边缘改变宽度（向左拖 = 变宽）。
  useEffect(() => {
    try {
      localStorage.setItem(WIDTH_KEY, String(width))
    } catch {
      /* ignore */
    }
  }, [width])

  const onResizeStart = (e: ReactMouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = width
    const onMove = (ev: MouseEvent) => {
      setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startW - (ev.clientX - startX))))
    }
    const onUp = () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }

  const loadSessions = useCallback(async () => {
    try {
      const list = await api.chatSessions()
      setSessions(list)
      setActiveId((cur) => cur ?? list[0]?.session_id ?? null)
    } catch (e) {
      setError((e as Error).message)
    }
  }, [])

  useEffect(() => {
    if (!collapsed) void loadSessions()
  }, [collapsed, loadSessions])

  // 切换会话时拉取历史消息。
  useEffect(() => {
    if (!activeId) {
      setMessages([])
      return
    }
    void api
      .chatSession(activeId)
      .then((d) => setMessages(d.messages))
      .catch((e) => setError((e as Error).message))
  }, [activeId])

  // 新消息到来时滚到底部。
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, busy])

  const newSession = async () => {
    setError(null)
    try {
      const s = await api.createChatSession({ anchor_id: selectedId ?? null })
      setSessions((prev) => [s, ...prev])
      setActiveId(s.session_id)
      setMessages([])
      setShowSessions(false)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const removeSession = async (id: string) => {
    try {
      await api.deleteChatSession(id)
      setSessions((prev) => prev.filter((s) => s.session_id !== id))
      if (activeId === id) setActiveId(null)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  // 把（粘贴或选择的）图片上传到后端，拿到可回填的 url 暂存。
  const addFiles = useCallback(async (files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith('image/'))
    if (imgs.length === 0) return
    setError(null)
    setUploading(true)
    try {
      for (const f of imgs) {
        const { url } = await uploadImage(f)
        setPendingImages((prev) => [...prev, { url, name: f.name || '图片' }])
      }
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setUploading(false)
    }
  }, [])

  // 粘贴时截获剪贴板里的图片文件。
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items
    if (!items) return
    const files: File[] = []
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (it && it.kind === 'file' && it.type.startsWith('image/')) {
        const f = it.getAsFile()
        if (f) files.push(f)
      }
    }
    if (files.length > 0) {
      e.preventDefault()
      void addFiles(files)
    }
  }

  const send = async () => {
    const text = input.trim()
    const images = pendingImages.map((p) => p.url)
    if ((!text && images.length === 0) || busy || uploading) return
    setError(null)
    setBusy(true)
    setInput('')
    setPendingImages([])
    // 乐观插入用户气泡；助手 / 工具消息由流式接口增量追加。
    const optimistic: ChatMessageRecord = {
      message_id: `local-${Date.now()}`,
      session_id: activeId ?? '',
      role: 'user',
      content: text || '(图片)',
      tool_calls: [],
      tool_call_id: null,
      tool_name: null,
      meta: images.length > 0 ? { attachments: images } : {},
      create_time: new Date().toISOString(),
    }
    setMessages((prev) => [...prev, optimistic])
    let sid = activeId
    try {
      if (!sid) {
        const s = await api.createChatSession({ anchor_id: selectedId ?? null })
        setSessions((prev) => [s, ...prev])
        sid = s.session_id
        setActiveId(sid)
      }
      // 流式：每落库一条助手 / 工具消息就追加一条，做到「完成一个工具显示一个」。
      await api.chatSendStream(sid, text, images, {
        onMessage: (m) => setMessages((prev) => [...prev, m]),
      })
      // 标题可能被首轮消息更新，刷新会话列表。
      void loadSessions()
    } catch (e) {
      setError((e as Error).message)
      // 失败时把待发图片退回输入区，避免用户重传。
      if (images.length > 0) {
        setPendingImages((prev) => [...images.map((u) => ({ url: u, name: '图片' })), ...prev])
      }
      if (sid) {
        // 用户消息（以及可能已经跑完的部分工具轨迹）其实已经落库了，
        // 这里拉回真实状态，免得留下半截气泡、或与下次打开会话时看到的内容对不上。
        void api
          .chatSession(sid)
          .then((d) => setMessages(d.messages))
          .catch(() => {
            /* 拉取失败就保持现状 */
          })
      } else {
        // 会话都没建起来：乐观气泡没落地，撤掉。
        setMessages((prev) => prev.filter((m) => m.message_id !== optimistic.message_id))
      }
    } finally {
      setBusy(false)
    }
  }

  if (collapsed) {
    return (
      <aside className="flex w-10 shrink-0 flex-col items-center border-l border-border bg-panel py-2">
        <Tooltip content="展开助手" side="right">
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={onToggle}>
            <MessageSquare className="h-4 w-4" />
          </Button>
        </Tooltip>
      </aside>
    )
  }

  return (
    <aside
      className="relative flex shrink-0 flex-col border-l border-border bg-panel"
      style={{ width }}
    >
      {/* 左侧拖拽手柄：面板靠右，向左拖 = 变宽。 */}
      <div
        className="absolute left-0 top-0 z-10 h-full w-1 cursor-col-resize hover:bg-primary/40"
        onMouseDown={onResizeStart}
        role="separator"
        aria-orientation="vertical"
        aria-label="调整助手宽度"
      />
      {/* 顶部：标题 + 会话切换 + 新建 + 折叠 */}
      <div className="flex items-center gap-1 border-b border-border px-2 py-2">
        <MessageSquare className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-medium">知识助手</span>
        <div className="ml-auto flex items-center gap-0.5">
          <Tooltip content="新对话" side="top">
            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => void newSession()}>
              <Plus className="h-4 w-4" />
            </Button>
          </Tooltip>
          <Tooltip content="会话列表" side="top">
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => setShowSessions((v) => !v)}
            >
              <ChevronDown className={cn('h-4 w-4 transition-transform', showSessions && 'rotate-180')} />
            </Button>
          </Tooltip>
          <Tooltip content="收起助手" side="top">
            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={onToggle}>
              <PanelRightClose className="h-4 w-4" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* 会话列表（下拉） */}
      {showSessions && (
        <div className="max-h-56 overflow-auto border-b border-border bg-background">
          {sessions.length === 0 && (
            <div className="px-3 py-2 text-xs text-muted-foreground">还没有对话</div>
          )}
          {sessions.map((s) => (
            <div
              key={s.session_id}
              className={cn(
                'group flex items-center gap-1 px-2 py-1.5 text-sm hover:bg-accent',
                s.session_id === activeId && 'bg-accent/60',
              )}
            >
              <button
                className="flex-1 truncate text-left"
                onClick={() => {
                  setActiveId(s.session_id)
                  setShowSessions(false)
                }}
              >
                {s.title || '新对话'}
              </button>
              <span className="shrink-0 text-[10px] text-muted-foreground">{fmtTime(s.update_time)}</span>
              <button
                className="hidden shrink-0 text-destructive group-hover:block"
                onClick={() => void removeSession(s.session_id)}
                aria-label="删除会话"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 消息流 */}
      <div ref={listRef} className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-3 py-3">
        {!active && messages.length === 0 && (
          <div className="mt-6 text-center text-xs text-muted-foreground">
            问点什么，或让助手把一个知识点解析并录入图谱。
          </div>
        )}
        {messages.map((m, i) => {
          if (m.role === 'user') {
            return (
              <div key={m.message_id} className="flex justify-end">
                <div className="max-w-[85%] whitespace-pre-wrap rounded-lg rounded-tr-sm bg-primary px-3 py-2 text-sm text-primary-foreground">
                  {m.content}
                </div>
              </div>
            )
          }
          if (m.role === 'tool') return null // 工具结果由其配对的助手消息渲染
          // assistant：收集紧随其后的工具结果
          const toolResults = messages
            .slice(i + 1)
            .filter((x) => x.role === 'tool')
            .filter((x) => m.tool_calls.some((tc) => tc.id === x.tool_call_id))
          return (
            <AssistantMessage
              key={m.message_id}
              msg={m}
              toolResults={toolResults}
              onJump={onJump}
              writeTools={writeTools}
            />
          )
        })}
        {busy && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            助手思考中…
          </div>
        )}
        {error && (
          <div className="flex items-start gap-1 rounded border border-destructive/50 bg-destructive/10 px-2 py-1 text-xs text-destructive">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
        )}
      </div>

      {/* 输入区 */}
      <div className="border-t border-border p-2">
        {active?.anchor_id && (
          <div className="mb-1 truncate text-[11px] text-muted-foreground">
            当前话题锚定：{sessions.find((s) => s.session_id === activeId)?.title || '—'}
          </div>
        )}
        {pendingImages.length > 0 && (
          <div className="mb-1 flex flex-wrap gap-1">
            {pendingImages.map((p) => (
              <div key={p.url} className="group relative h-12 w-12 overflow-hidden rounded border border-border">
                <img src={p.url} alt={p.name} className="h-full w-full object-cover" />
                <button
                  className="absolute right-0 top-0 hidden bg-background/80 p-0.5 text-destructive group-hover:block"
                  onClick={() => setPendingImages((prev) => prev.filter((x) => x.url !== p.url))}
                  aria-label="移除图片"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            if (files.length > 0) void addFiles(files)
            e.target.value = ''
          }}
        />
        <div className="flex items-end gap-1">
          <Tooltip content="粘贴或上传图片" side="top">
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 shrink-0"
              onClick={() => fileRef.current?.click()}
              disabled={busy || uploading}
            >
              {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImagePlus className="h-4 w-4" />}
            </Button>
          </Tooltip>
          <textarea
            className="min-h-[38px] max-h-40 flex-1 resize-none rounded-md border border-input bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
            placeholder="输入消息或直接粘贴图片，Enter 发送 / Shift+Enter 换行"
            value={input}
            rows={1}
            onChange={(e) => setInput(e.target.value)}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              }
            }}
            disabled={busy}
          />
          <Button
            size="icon"
            className="h-9 w-9 shrink-0"
            onClick={() => void send()}
            disabled={busy || uploading || (!input.trim() && pendingImages.length === 0)}
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </Button>
        </div>
      </div>
    </aside>
  )
}
