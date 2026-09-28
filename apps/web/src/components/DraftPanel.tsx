// 缓存区草稿面板（R1）：暂存未处理材料 → 固定 AI 统一拆解入库。
// 交互：左侧草稿列表（活动/归档切换）+ 右侧详情（可编辑 → 处理入库/归档/删除）。
import { useCallback, useEffect, useState } from 'react'
import { Archive, ArchiveRestore, Sparkles, Trash2, Plus, Loader2 } from 'lucide-react'
import { api } from '../api.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'
import { Textarea } from './ui/textarea.js'
import { Badge } from './ui/badge.js'
import { cn } from '../lib/utils.js'
import type { Draft } from '@atomkgraph/shared'

type Tab = 'active' | 'archived'

interface DraftRow extends Draft {
  label: string
}

const fmtTime = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }).slice(5, 16) : '—'

export function DraftPanel({ onImported }: { onImported: () => void }) {
  const [tab, setTab] = useState<Tab>('active')
  const [list, setList] = useState<DraftRow[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<DraftRow | null>(null)
  const [content, setContent] = useState('')
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [isError, setIsError] = useState(false)
  const [dirty, setDirty] = useState(false)

  const reload = useCallback(
    async (keepId?: string | null) => {
      try {
        const rows = (await api.drafts(tab)) as DraftRow[]
        setList(rows)
        const nextId = keepId && rows.some((r) => r.draft_id === keepId) ? keepId : rows[0]?.draft_id ?? null
        setSelectedId(nextId)
        setMsg(null)
        setIsError(false)
      } catch (e) {
        setIsError(true)
        setMsg((e as Error).message)
      }
    },
    [tab],
  )

  useEffect(() => {
    void reload()
  }, [reload])

  // 选中项变化 → 载入编辑区
  useEffect(() => {
    const row = list.find((r) => r.draft_id === selectedId) ?? null
    setDraft(row)
    setContent(row?.content ?? '')
    setTitle(row?.title ?? '')
    setDirty(false)
    setMsg(null)
  }, [selectedId, list])

  const flash = (text: string, error = false) => {
    setIsError(error)
    setMsg(text)
  }

  const onNew = async () => {
    setBusy(true)
    try {
      const d = (await api.createDraft({ content: '在此粘贴未处理的材料…' })) as DraftRow
      if (tab !== 'active') setTab('active')
      await reload(d.draft_id)
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const onSave = async () => {
    if (!draft) return
    setBusy(true)
    try {
      await api.updateDraft(draft.draft_id, { content, title })
      await reload(draft.draft_id)
      flash('已保存')
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const onProcess = async () => {
    if (!draft) return
    if (dirty) await onSave()
    setBusy(true)
    flash('AI 拆解中…（推理模型可能需 30-90 秒）')
    try {
      const r = await api.processDraft(draft.draft_id)
      await reload(draft.draft_id)
      flash(`处理完成：新建 ${r.result.created} 个知识点（拆解 ${r.result.totalNodes} 个节点）`)
      onImported()
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const onArchive = async () => {
    if (!draft) return
    setBusy(true)
    try {
      await api.archiveDraft(draft.draft_id)
      await reload(null)
      flash('已归档')
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const onUnarchive = async () => {
    if (!draft) return
    setBusy(true)
    try {
      await api.unarchiveDraft(draft.draft_id)
      await reload(null)
      flash('已转回活动区')
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const onDelete = async () => {
    if (!draft) return
    if (!window.confirm(`删除草稿「${draft.label}」？此操作不可撤销（已入库的知识点不受影响）。`)) return
    setBusy(true)
    try {
      await api.deleteDraft(draft.draft_id)
      await reload(null)
      flash('已删除')
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full min-h-0">
      {/* 左：列表 */}
      <div className="flex w-72 shrink-0 flex-col border-r border-input">
        <div className="flex items-center gap-1 border-b border-input p-2">
          <Button
            variant={tab === 'active' ? 'default' : 'ghost'}
            size="sm"
            className="h-7"
            onClick={() => setTab('active')}
          >
            活动区
          </Button>
          <Button
            variant={tab === 'archived' ? 'default' : 'ghost'}
            size="sm"
            className="h-7"
            onClick={() => setTab('archived')}
          >
            归档区
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto h-7 w-7"
            onClick={() => void onNew()}
            disabled={busy}
            title="新建草稿"
          >
            <Plus className="h-4 w-4" />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-1">
          {list.length === 0 && (
            <div className="p-3 text-sm text-muted-foreground">
              {tab === 'active' ? '暂无草稿，点右上角 + 新建' : '归档区为空'}
            </div>
          )}
          {list.map((d) => (
            <button
              key={d.draft_id}
              className={cn(
                'mb-1 w-full rounded px-2 py-1.5 text-left hover:bg-accent',
                d.draft_id === selectedId && 'bg-accent',
              )}
              onClick={() => {
                if (dirty && !window.confirm('当前草稿有未保存修改，放弃并切换？')) return
                setSelectedId(d.draft_id)
              }}
            >
              <div className="flex items-center gap-1">
                <span className="flex-1 truncate text-sm">{d.label}</span>
                {d.processed_at && (
                  <Badge variant="secondary" className="shrink-0 px-1 text-[10px]">
                    已处理
                  </Badge>
                )}
              </div>
              <div className="text-[11px] text-muted-foreground">
                {fmtTime(d.update_time)}
                {d.result ? ` · ${d.result.created} 点` : ''}
              </div>
            </button>
          ))}
        </div>
      </div>

      {/* 右：详情 */}
      <div className="flex min-h-0 flex-1 flex-col p-3">
        {!draft ? (
          <div className="placeholder">从左侧选择或新建一条草稿</div>
        ) : (
          <>
            <div className="flex items-center gap-2 pb-2">
              <Input
                className="h-8 flex-1"
                value={title}
                placeholder="草稿标题（可选）"
                onChange={(e) => {
                  setTitle(e.target.value)
                  setDirty(true)
                }}
                disabled={busy || tab === 'archived'}
              />
              {draft.processed_at && (
                <span className="shrink-0 text-xs text-muted-foreground">
                  上次处理：{fmtTime(draft.processed_at)}
                </span>
              )}
            </div>
            <Textarea
              className="min-h-0 flex-1 resize-none font-mono text-sm"
              value={content}
              onChange={(e) => {
                setContent(e.target.value)
                setDirty(true)
              }}
              placeholder="粘贴未处理的材料（可跨学科、格式混乱），保存后由固定 AI 统一拆解入库…"
              disabled={busy || tab === 'archived'}
            />
            <div className="flex flex-wrap items-center gap-2 pt-2">
              {tab === 'active' ? (
                <>
                  <Button size="sm" onClick={() => void onSave()} disabled={busy || !dirty}>
                    保存
                  </Button>
                  <Button size="sm" variant="default" onClick={() => void onProcess()} disabled={busy}>
                    {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Sparkles className="mr-1 h-4 w-4" />}
                    处理并入库
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void onArchive()} disabled={busy}>
                    <Archive className="mr-1 h-4 w-4" />
                    归档
                  </Button>
                </>
              ) : (
                <Button size="sm" variant="outline" onClick={() => void onUnarchive()} disabled={busy}>
                  <ArchiveRestore className="mr-1 h-4 w-4" />
                  转回活动区
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-destructive"
                onClick={() => void onDelete()}
                disabled={busy}
              >
                <Trash2 className="mr-1 h-4 w-4" />
                删除
              </Button>
            </div>
            <div className="pt-1 text-[11px] text-muted-foreground">
              处理使用固定模型 + 项目拆解规范，无需重述；多学科自动分科，挂载点由 AI 判断。
            </div>
            {draft.result && draft.result.roots.length > 0 && (
              <div className="pt-1 text-[11px] text-muted-foreground">
                上次生成根节点：
                {draft.result.roots.map((r) => r.title).join(' / ')}
              </div>
            )}
            {msg && (
              <div className={cn('pt-2 text-sm', isError ? 'text-destructive' : 'text-muted-foreground')}>{msg}</div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
