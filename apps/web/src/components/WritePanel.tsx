// 创作页（R13）：草稿写作 → 发布 → 知识点；下半区为暂存区（未归档岛）。
//
// 信息架构（依据 docs/13-功能需求.md R13）：
//   ┌ 上半区 · 草稿区 ───────────────────────────────┐
//   │  左：草稿列表（活动/归档）  右：标题目录 + 正文编辑  │
//   │  底部：保存 / 发布 / AI 拆解入库                  │
//   └──────────────────────────────────────────────┘
//   ┌ 下半区 · 暂存区（未归档岛）───────────────────────┐
//   │  已发布但未挂载的知识点：归位 / 挂载建议 / 删除      │
//   └──────────────────────────────────────────────┘
//
// 发布流程（关键）：
//   点「发布」→ 先「保存」→ 调 propose 拿召回候选 + AI 判定 →
//   弹出发布确认面板，三选一：
//     a) 点击某个候选 → 挂到该候选节点下
//     b) 采纳 AI 建议（挂 judge.decision.parent_id / 或作为新节点）→ 挂载
//     c) 先不挂载 → parent_id=null（is_orphan=true）落暂存区
import { useCallback, useEffect, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  Sparkles,
  Trash2,
  Plus,
  Loader2,
  Send,
  Inbox,
  Check,
  Lightbulb,
  X,
} from 'lucide-react'
import { api, type RecallHit, type ProposeResult } from '../api.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'
import { Textarea } from './ui/textarea.js'
import { Badge } from './ui/badge.js'
import { cn } from '../lib/utils.js'
import type { Draft, Knowledge } from '@atomkgraph/shared'
import type { OrphanItem } from './Sidebar.js'

type Tab = 'active' | 'archived'

interface DraftRow extends Draft {
  label: string
}

const fmtTime = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }).slice(5, 16) : '—'

export function WritePanel({
  orphans,
  onChanged,
  onJump,
  onEditOrphan,
}: {
  /** 暂存区（未归档岛）数据，由父组件统一拉取。 */
  orphans: OrphanItem[]
  /** 草稿/暂存区任一变化后通知父组件刷新（树、孤儿列表等）。 */
  onChanged: () => void
  /** 点击暂存区条目 → 跳到该知识点详情。 */
  onJump: (id: string) => void
  /** 「继续编辑」暂存区知识点 → 跳到详情并进入编辑态。 */
  onEditOrphan: (id: string) => void
}) {
  // ---- 草稿区状态 ----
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

  // ---- 发布确认面板状态 ----
  const [publishOpen, setPublishOpen] = useState(false)
  const [proposal, setProposal] = useState<ProposeResult | null>(null)
  const [publishing, setPublishing] = useState(false)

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
    setPublishOpen(false)
    setProposal(null)
  }, [selectedId, list])

  const flash = (text: string, error = false) => {
    setIsError(error)
    setMsg(text)
  }

  const onNew = async () => {
    setBusy(true)
    try {
      const d = (await api.createDraft({ content: '在此写下你的知识点…' })) as DraftRow
      if (tab !== 'active') setTab('active')
      await reload(d.draft_id)
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  /** 保存草稿（返回是否成功，供发布前串行调用）。 */
  const save = async (silent = false): Promise<boolean> => {
    if (!draft) return false
    setBusy(true)
    try {
      await api.updateDraft(draft.draft_id, { content, title })
      await reload(draft.draft_id)
      if (!silent) flash('已保存')
      return true
    } catch (e) {
      flash((e as Error).message, true)
      return false
    } finally {
      setBusy(false)
    }
  }

  const onSave = () => void save(false)

  /** 打开发布确认面板：先保存 → 调 propose 拿候选与 AI 判定。 */
  const openPublish = async () => {
    if (!draft) return
    if (dirty && !(await save(true))) return
    setPublishOpen(true)
    setProposal(null)
    setBusy(true)
    flash('正在检索挂载位置…')
    try {
      const r = await api.propose({
        title: title.trim() || draft.label,
        content,
        exclude_id: undefined,
        limit: 8,
      })
      setProposal(r)
      flash('请选择挂载位置，或先不挂载')
    } catch (e) {
      // propose 失败不阻塞发布：仍可「先不挂载」或手填
      setIsError(true)
      setMsg(`检索挂载建议失败：${(e as Error).message}（仍可先不挂载）`)
    } finally {
      setBusy(false)
    }
  }

  /** 执行发布。parentId 为 null → 落暂存区。 */
  const doPublish = async (parentId: string | null, label: string) => {
    if (!draft) return
    setPublishing(true)
    try {
      await api.publishDraft(draft.draft_id, {
        parent_id: parentId,
        title: title.trim() || undefined,
      })
      setPublishOpen(false)
      setProposal(null)
      await reload(null)
      onChanged()
      flash(parentId ? `已发布并挂载到「${label}」` : '已发布，未挂载 → 已入暂存区')
    } catch (e) {
      flash((e as Error).message, true)
    } finally {
      setPublishing(false)
    }
  }

  /** AI 拆解入库（R13：成功后草稿自动归档）。 */
  const onProcess = async () => {
    if (!draft) return
    if (dirty && !(await save(true))) return
    setBusy(true)
    flash('AI 拆解中…（推理模型可能需 30-90 秒）')
    try {
      const r = await api.processDraft(draft.draft_id)
      await reload(null)
      await onChanged()
      flash(`处理完成：新建 ${r.result.created} 个知识点（拆解 ${r.result.totalNodes} 个节点），草稿已归档`)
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
    if (!window.confirm(`删除草稿「${draft.label}」？此操作不可撤销（已发布的知识点不受影响）。`)) return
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
    <div className="flex h-full min-h-0 flex-col">
      {/* ============ 上半区：草稿区 ============ */}
      <div className="flex min-h-0 flex-[3]">
        {/* 左：草稿列表 */}
        <div className="flex w-64 shrink-0 flex-col border-r border-input">
          <div className="flex items-center gap-1 border-b border-input p-2">
            <Button
              variant={tab === 'active' ? 'default' : 'ghost'}
              size="sm"
              className="h-7"
              onClick={() => setTab('active')}
            >
              活动草稿
            </Button>
            <Button
              variant={tab === 'archived' ? 'default' : 'ghost'}
              size="sm"
              className="h-7"
              onClick={() => setTab('archived')}
            >
              归档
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
                {tab === 'active' ? '还没有草稿，点右上角 + 开始创作' : '归档区为空'}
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
                      已拆解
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

        {/* 右：编辑区 */}
        <div className="flex min-h-0 flex-1 flex-col">
          {!draft ? (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              从左侧选择或新建一条草稿，开始写作
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 border-b border-input px-3 py-2">
                <Input
                  className="h-8 flex-1"
                  value={title}
                  placeholder="标题（发布后作为知识点标题）"
                  onChange={(e) => {
                    setTitle(e.target.value)
                    setDirty(true)
                  }}
                  disabled={busy || tab === 'archived'}
                />
                {draft.processed_at && (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    上次拆解:{fmtTime(draft.processed_at)}
                  </span>
                )}
              </div>

              {/* 发布确认面板（覆盖在编辑区上方） */}
              {publishOpen && (
                <PublishConfirm
                  proposal={proposal}
                  fallbackTitle={title.trim() || draft.label}
                  busy={publishing}
                  onCancel={() => {
                    setPublishOpen(false)
                    setProposal(null)
                  }}
                  onPick={(parentId, label) => void doPublish(parentId, label)}
                />
              )}

              <Textarea
                className="min-h-0 flex-1 resize-none border-0 font-mono text-sm focus-visible:ring-0"
                value={content}
                onChange={(e) => {
                  setContent(e.target.value)
                  setDirty(true)
                }}
                placeholder="像写一篇文章一样写下这个知识点：先写正文，发布时再决定它挂在哪。"
                disabled={busy || tab === 'archived'}
              />

              <div className="flex flex-wrap items-center gap-2 border-t border-input px-3 py-2">
                {tab === 'active' ? (
                  <>
                    <Button size="sm" variant="outline" onClick={onSave} disabled={busy || !dirty}>
                      保存
                    </Button>
                    <Button size="sm" onClick={() => void openPublish()} disabled={busy || content.trim().length === 0}>
                      <Send className="mr-1 h-4 w-4" />
                      发布为知识点
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void onProcess()} disabled={busy}>
                      {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Sparkles className="mr-1 h-4 w-4" />}
                      AI 拆解入库
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void onArchive()} disabled={busy}>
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
              <div className="px-3 pb-1 text-[11px] text-muted-foreground">
                「发布」= 整篇作为一个知识点，可选挂载位置；「AI 拆解」= 拆成多个原子知识点。两者成功后草稿都会归档。
              </div>
              {msg && (
                <div className={cn('px-3 pb-2 text-sm', isError ? 'text-destructive' : 'text-muted-foreground')}>
                  {msg}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* ============ 下半区：暂存区 ============ */}
      <StagingArea orphans={orphans} onChanged={onChanged} onJump={onJump} onEdit={onEditOrphan} />
    </div>
  )
}

// ---------------------------------------------------------------- 发布确认面板

function PublishConfirm({
  proposal,
  fallbackTitle,
  busy,
  onCancel,
  onPick,
}: {
  proposal: ProposeResult | null
  fallbackTitle: string
  busy: boolean
  onCancel: () => void
  onPick: (parentId: string | null, label: string) => void
}) {
  const decision = proposal?.decision ?? null
  const candidates: RecallHit[] = proposal?.candidates ?? []
  const [suggestedParentTitle, setSuggestedParentTitle] = useState<string | null>(null)

  // 解析 AI 建议的 parent_id 对应标题（从候选里找）
  useEffect(() => {
    const pid = decision?.parent_id ?? null
    if (!pid) {
      setSuggestedParentTitle(null)
      return
    }
    const hit = candidates.find((c) => c.knowledge_id === pid)
    setSuggestedParentTitle(hit?.title ?? null)
    // 候选里没有时后续用 detail 兜底
    if (!hit) {
      void api
        .detail(pid)
        .then((d) => setSuggestedParentTitle(d.knowledge.title))
        .catch(() => setSuggestedParentTitle(null))
    }
  }, [decision?.parent_id, candidates])

  return (
    <div className="border-b border-primary/30 bg-primary/5 px-3 py-3">
      <div className="mb-2 flex items-center gap-2">
        <Send className="h-4 w-4 text-primary" />
        <span className="text-sm font-medium">选择挂载位置（标题：{fallbackTitle}）</span>
        <Button variant="ghost" size="icon" className="ml-auto h-6 w-6" onClick={onCancel} disabled={busy}>
          <X className="h-4 w-4" />
        </Button>
      </div>

      {/* AI 建议 */}
      {decision && (
        <div className="mb-2 rounded border border-primary/40 bg-background px-2 py-1.5">
          <div className="flex items-center gap-1 text-xs">
            <Lightbulb className="h-3.5 w-3.5 text-primary" />
            <span className="font-medium">AI 建议：</span>
            <span className="text-muted-foreground">
              {decision.action === 'new'
                ? '作为新知识点（可挂到某父节点）'
                : decision.action === 'merge'
                  ? '并入已有知识点'
                  : decision.action === 'supplement'
                    ? '作为补充挂到已有节点'
                    : '作为相关节点关联'}
            </span>
            {decision.confidence > 0 && (
              <Badge variant="secondary" className="ml-auto px-1 text-[10px]">
                置信度 {Math.round(decision.confidence * 100)}%
              </Badge>
            )}
          </div>
          {decision.rationale && (
            <div className="mt-0.5 text-[11px] text-muted-foreground">{decision.rationale}</div>
          )}
          {decision.parent_id && (
            <Button
              size="sm"
              className="mt-1.5 h-7"
              disabled={busy}
              onClick={() => onPick(decision.parent_id, suggestedParentTitle ?? 'AI 建议节点')}
            >
              <Check className="mr-1 h-3.5 w-3.5" />
              采纳：挂到「{suggestedParentTitle ?? '…'}」下
            </Button>
          )}
        </div>
      )}

      {/* 候选列表 */}
      {proposal === null ? (
        <div className="py-1 text-xs text-muted-foreground">
          <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" />
          正在检索可能的挂载位置…
        </div>
      ) : candidates.length > 0 ? (
        <div className="max-h-40 overflow-auto rounded border border-input bg-background">
          {candidates.map((c) => (
            <button
              key={c.knowledge_id}
              className="block w-full border-b border-input/50 px-2 py-1.5 text-left last:border-0 hover:bg-accent disabled:opacity-50"
              disabled={busy}
              onClick={() => onPick(c.knowledge_id, c.title)}
            >
              <div className="flex items-center gap-1">
                <span className="flex-1 truncate text-sm">{c.title}</span>
                <span className="shrink-0 text-[10px] text-muted-foreground">
                  {c.sources.join('+')}
                </span>
              </div>
              {c.path && <div className="truncate text-[10px] text-muted-foreground">{c.path}</div>}
            </button>
          ))}
        </div>
      ) : (
        <div className="py-1 text-xs text-muted-foreground">未找到相近的现有知识点</div>
      )}

      {/* 先不挂载 */}
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => onPick(null, '')}>
          <Inbox className="mr-1 h-4 w-4" />
          先不挂载（存入暂存区）
        </Button>
        <span className="text-[11px] text-muted-foreground">稍后可在下方暂存区一键归位</span>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- 暂存区（未归档岛）

function StagingArea({
  orphans,
  onChanged,
  onJump,
  onEdit,
}: {
  orphans: OrphanItem[]
  onChanged: () => void
  onJump: (id: string) => void
  onEdit: (id: string) => void
}) {
  const [advice, setAdvice] = useState<Record<string, { busy: boolean; msg: string; target?: { id: string; label: string } }>>({})
  const [busyId, setBusyId] = useState<string | null>(null)

  const adopt = async (orphanId: string, parentId: string) => {
    setBusyId(orphanId)
    try {
      await api.updateKnowledge(orphanId, { parent_id: parentId })
      onChanged()
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (id: string) => {
    if (!window.confirm('删除该未归档知识点？此操作不可撤销。')) return
    setBusyId(id)
    try {
      await api.remove(id)
      onChanged()
    } finally {
      setBusyId(null)
    }
  }

  /** 挂载建议：对该孤立点跑一次 propose，取 AI 建议的 parent。 */
  const askAdvice = async (o: OrphanItem) => {
    const id = o.knowledge.knowledge_id
    setAdvice((a) => ({ ...a, [id]: { busy: true, msg: '检索中…' } }))
    try {
      const r = await api.propose({
        title: o.knowledge.title,
        content: o.knowledge.content,
        exclude_id: id,
        limit: 5,
      })
      const pid = r.decision?.parent_id ?? null
      if (!pid) {
        setAdvice((a) => ({ ...a, [id]: { busy: false, msg: 'AI 未给出明确挂载建议（可手动挂到选中节点下）' } }))
        return
      }
      const label = r.candidates.find((c) => c.knowledge_id === pid)?.title ?? '建议节点'
      setAdvice((a) => ({ ...a, [id]: { busy: false, msg: `建议挂到「${label}」下`, target: { id: pid, label } } }))
    } catch (e) {
      setAdvice((a) => ({ ...a, [id]: { busy: false, msg: `建议失败：${(e as Error).message}` } }))
    }
  }

  return (
    <div className="flex min-h-0 flex-[2] flex-col border-t-2 border-input">
      <div className="flex items-center gap-1 border-b border-input bg-muted/30 px-3 py-1.5">
        <Inbox className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="text-sm font-medium">暂存区</span>
        <span className="text-[11px] text-muted-foreground">（已发布但未挂载的知识点，稍后归位）</span>
        <Badge variant="secondary" className="ml-auto px-1.5 text-[10px]">
          {orphans.length}
        </Badge>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-2">
        {orphans.length === 0 ? (
          <div className="p-3 text-sm text-muted-foreground">
            暂无未挂载的知识点。发布时选择「先不挂载」，内容会先落在这里。
          </div>
        ) : (
          orphans.map((o) => {
            const id = o.knowledge.knowledge_id
            const a = advice[id]
            const isBusy = busyId === id
            return (
              <div key={id} className="mb-1.5 rounded border border-dashed border-border px-2 py-1.5">
                <div className="flex items-center gap-2">
                  <button
                    className="min-w-0 flex-1 truncate text-left text-sm hover:underline"
                    title={o.knowledge.title}
                    onClick={() => onJump(id)}
                  >
                    {o.knowledge.title}
                  </button>
                  {o.tags.map((tg) => (
                    <span key={tg.tag_id} className="shrink-0 rounded bg-secondary px-1 text-[10px] text-muted-foreground">
                      #{tg.name}
                    </span>
                  ))}
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {o.knowledge.content.length > 0 ? `${o.knowledge.content.length} 字` : '无正文'}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" disabled={isBusy} onClick={() => onEdit(id)}>
                    继续编辑
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[11px]"
                    disabled={isBusy || a?.busy}
                    onClick={() => void askAdvice(o)}
                  >
                    {a?.busy ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Lightbulb className="mr-1 h-3 w-3" />}
                    挂载建议
                  </Button>
                  {a?.target && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[11px]"
                      disabled={isBusy}
                      onClick={() => void adopt(id, a.target!.id)}
                    >
                      <Check className="mr-1 h-3 w-3" />
                      挂到「{a.target.label}」
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-auto h-6 px-2 text-[11px] text-destructive"
                    disabled={isBusy}
                    onClick={() => void remove(id)}
                  >
                    <Trash2 className="mr-1 h-3 w-3" />
                    删除
                  </Button>
                </div>
                {a?.msg && <div className="mt-1 text-[11px] text-muted-foreground">{a.msg}</div>}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
