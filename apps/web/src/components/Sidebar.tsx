// 左侧导航栏（R2）：可折叠 + shadcn/ui 组件。
// 折叠状态持久化到 localStorage。折叠时只显示图标（带 tooltip）。
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  Network,
  Share2,
  LayoutDashboard,
  RotateCcw,
  Tags,
  Route,
  StickyNote,
  PanelLeftClose,
  PanelLeftOpen,
  Sun,
  Moon,
  Languages,
  Inbox,
  Settings,
} from 'lucide-react'
import { Button } from './ui/button.js'
import { Tooltip } from './ui/tooltip.js'
import { cn } from '../lib/utils.js'
import type { TreeNode } from '../api.js'
import type { Knowledge } from '@atomkgraph/shared'
import type { Theme } from '../theme.js'
import type { Lang } from '../i18n.js'
import { ImportPanel } from './ImportPanel.js'

/** 未归档的孤立知识点（R10「未归档岛」），附标签名。 */
export interface OrphanItem {
  knowledge: Knowledge
  tags: Array<{ tag_id: string; name: string }>
}

export type ViewMode =
  | 'tree'
  | 'graph'
  | 'dashboard'
  | 'review'
  | 'tags'
  | 'path'
  | 'drafts'
  | 'settings'

const COLLAPSE_KEY = 'akg-sidebar-collapsed'

/** 读取折叠状态。 */
export function getInitialCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === '1'
  } catch {
    return false
  }
}

const VIEWS: { mode: ViewMode; icon: typeof Network; key: string }[] = [
  { mode: 'tree', icon: Network, key: 'view.tree' },
  { mode: 'graph', icon: Share2, key: 'view.graph' },
  { mode: 'dashboard', icon: LayoutDashboard, key: 'view.dashboard' },
  { mode: 'review', icon: RotateCcw, key: 'view.review' },
  { mode: 'tags', icon: Tags, key: 'view.tags' },
  { mode: 'path', icon: Route, key: 'view.path' },
  { mode: 'drafts', icon: StickyNote, key: 'view.drafts' },
  { mode: 'settings', icon: Settings, key: 'view.settings' },
]

/** 递归渲染树节点，可展开/收起。 */
function TreeNodeView({
  node,
  selectedId,
  expandPath,
  onSelect,
  depth,
}: {
  node: TreeNode
  selectedId: string | null
  expandPath: string[]
  onSelect: (k: Knowledge) => void
  depth: number
}) {
  const [open, setOpen] = useState(depth < 2)
  const hasChildren = node.children.length > 0
  const isSelected = selectedId === node.knowledge.knowledge_id
  const mustExpand = expandPath.includes(node.knowledge.knowledge_id)

  useEffect(() => {
    if (!selectedId || !hasChildren) return
    const contains = (n: TreeNode): boolean =>
      n.knowledge.knowledge_id === selectedId || n.children.some(contains)
    if (node.children.some(contains)) setOpen(true)
  }, [selectedId, node, hasChildren])

  // 会话恢复：强制展开「命中节点到根」的路径（用户手动收起后不再干预，故只在路径变化时执行）
  useEffect(() => {
    if (mustExpand) setOpen(true)
  }, [mustExpand])

  return (
    <div>
      <div
        className={cn(
          'flex items-center gap-1 rounded px-1 py-0.5 text-sm hover:bg-accent',
          isSelected && 'bg-accent text-accent-foreground',
        )}
        style={{ paddingLeft: depth * 16 + 4 }}
      >
        <button
          className="w-4 shrink-0 text-xs text-muted-foreground disabled:opacity-30"
          onClick={(e) => {
            e.stopPropagation()
            setOpen((v) => !v)
          }}
          disabled={!hasChildren}
          aria-label={open ? '收起' : '展开'}
        >
          {hasChildren ? (open ? '▾' : '▸') : '·'}
        </button>
        <span
          ref={isSelected ? scrollIntoViewOnMount : undefined}
          className="flex-1 cursor-pointer truncate"
          onClick={() => onSelect(node.knowledge)}
        >
          {node.knowledge.title}
        </span>
        {node.knowledge.edit_count === 0 && (
          <span className="shrink-0 rounded bg-secondary px-1 text-[10px] text-muted-foreground">未审</span>
        )}
      </div>
      {open &&
        node.children.map((c) => (
          <TreeNodeView
            key={c.knowledge.knowledge_id}
            node={c}
            selectedId={selectedId}
            expandPath={expandPath}
            onSelect={onSelect}
            depth={depth + 1}
          />
        ))}
    </div>
  )
}

/** 恢复会话时把选中项滚进可视区（只在挂载后跑一次，避免打断用户滚动）。 */
function scrollIntoViewOnMount(el: HTMLElement | null): void {
  if (!el) return
  requestAnimationFrame(() => {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  })
}

export interface SidebarProps {
  mode: ViewMode
  setMode: (m: ViewMode) => void
  tree: TreeNode[]
  selected: Knowledge | null
  /** 会话恢复时要自动展开的祖先 id 链（空数组 = 无）。 */
  expandPath: string[]
  onSelect: (k: Knowledge) => void
  newTitle: string
  setNewTitle: (v: string) => void
  onCreate: () => void
  /**
   * R10 渐进式建树：新建意图。
   * - `orphan`（默认）：存为未归档孤立点 —— 录入零结构负担，归属稍后再定；
   * - `child`：挂在当前选中节点下（未选中时退化为顶级根）。
   *
   * 默认给 `orphan` 是刻意的：先记下来比先想清楚挂哪儿更符合真实学习节奏。
   */
  createAs: 'orphan' | 'child'
  setCreateAs: (v: 'orphan' | 'child') => void
  /** 未归档列表（由父组件拉取）。 */
  orphans: OrphanItem[]
  onAdoptOrphan: (id: string) => void
  onReload: () => void
  onDeselect: () => void
  showImport: boolean
  setShowImport: (v: boolean) => void
  error: string | null
  theme: Theme
  toggleTheme: () => void
  lang: Lang
  toggleLang: () => void
  collapsed: boolean
  setCollapsed: (v: boolean) => void
  width: number
  setWidth: (v: number) => void
  t: (key: string, params?: Record<string, string>) => string
}

const WIDTH_KEY = 'akg-sidebar-width'
const MIN_WIDTH = 240
const MAX_WIDTH = 640

/** 读取侧栏宽度（含范围约束）。 */
export function getInitialWidth(): number {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY))
    if (v >= MIN_WIDTH && v <= MAX_WIDTH) return v
  } catch {
    /* ignore */
  }
  return 360
}

export function Sidebar(props: SidebarProps) {
  const {
    mode, setMode, tree, selected, expandPath, onSelect,
    newTitle, setNewTitle, onCreate, onReload, onDeselect,
    createAs, setCreateAs, orphans, onAdoptOrphan,
    showImport, setShowImport, error,
    theme, toggleTheme, lang, toggleLang,
    collapsed, setCollapsed, t,
    width, setWidth,
  } = props

  // 拖拽调宽
  const onResizeStart = (e: ReactMouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = width
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startW + ev.clientX - startX))
      setWidth(next)
    }
    const onUp = () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }

  return (
    <aside
      className={cn(
        'relative flex h-screen shrink-0 flex-col border-r border-input bg-background',
        !collapsed && 'transition-[width] duration-200',
      )}
      style={{ width: collapsed ? 56 : width }}
    >
      {/* 右侧拖拽手柄（仅展开态显示） */}
      {!collapsed && (
        <div
          className="absolute right-0 top-0 z-10 h-full w-1 cursor-col-resize hover:bg-primary/40"
          onMouseDown={onResizeStart}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整侧栏宽度"
        />
      )}
      {/* 头部：标题 + 主题/语言 + 折叠 */}
      <div className={cn('flex items-center gap-1 border-b border-input p-2', collapsed && 'flex-col')}>
        {!collapsed && <h1 className="flex-1 truncate text-sm font-semibold">{t('app.title')}</h1>}
        <Tooltip content={t('theme.toggle')} side={collapsed ? 'right' : 'top'}>
          <Button variant="ghost" size="icon" onClick={toggleTheme} className="h-7 w-7">
            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </Button>
        </Tooltip>
        <Tooltip content="Language" side={collapsed ? 'right' : 'top'}>
          <Button variant="ghost" size="icon" onClick={toggleLang} className="h-7 w-7">
            <Languages className="h-4 w-4" />
          </Button>
        </Tooltip>
        <Tooltip content={collapsed ? t('sidebar.expand') : t('sidebar.collapse')} side={collapsed ? 'right' : 'top'}>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setCollapsed(!collapsed)}
            className="h-7 w-7"
          >
            {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          </Button>
        </Tooltip>
      </div>

      {/* 视图导航 */}
      <div className={cn('flex gap-1 p-2', collapsed ? 'flex-col' : 'flex-wrap')}>
        {VIEWS.map((v) => {
          const Icon = v.icon
          return (
            <Tooltip key={v.mode} content={t(v.key)} side={collapsed ? 'right' : 'top'}>
              <Button
                variant={mode === v.mode ? 'default' : 'ghost'}
                size={collapsed ? 'icon' : 'sm'}
                onClick={() => setMode(v.mode)}
                className={cn('h-8', collapsed ? 'w-8' : 'gap-1.5')}
              >
                <Icon className="h-4 w-4" />
                {!collapsed && t(v.key)}
              </Button>
            </Tooltip>
          )
        })}
      </div>

      {/* 折叠时隐藏下方内容 */}
      {!collapsed && (
        <div className="flex min-h-0 flex-1 flex-col px-2 pb-2">
          {/* 新建（R10：默认「存为未归档」——先记下，归属稍后再定） */}
          <div className="flex gap-1 pb-1">
            <input
              className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-sm"
              value={newTitle}
              placeholder={
                createAs === 'orphan'
                  ? t('new.placeholderOrphan')
                  : selected
                    ? t('new.placeholderChild', { title: selected.title })
                    : t('new.placeholderTop')
              }
              onChange={(e) => setNewTitle(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && onCreate()}
            />
            <Button size="sm" className="h-8" onClick={onCreate}>
              {t('new.button')}
            </Button>
          </div>
          {/* 录入意图二选一：未归档 / 挂在选中节点下 */}
          <div className="mb-1 flex gap-1">
            <button
              className={cn(
                'flex-1 rounded-md border px-2 py-1 text-[11px] transition-colors',
                createAs === 'orphan'
                  ? 'border-primary/50 bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:bg-accent',
              )}
              title={t('orphan.hint')}
              onClick={() => setCreateAs('orphan')}
            >
              {t('new.asOrphan')}
            </button>
            <button
              className={cn(
                'flex-1 rounded-md border px-2 py-1 text-[11px] transition-colors',
                createAs === 'child'
                  ? 'border-primary/50 bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:bg-accent',
              )}
              onClick={() => setCreateAs('child')}
            >
              {t('new.asChild')}
            </button>
          </div>
          {/* 未归档岛（R10）：孤立知识点列表 + 一键归位入口 */}
          {orphans.length > 0 && (
            <div className="mb-1 rounded-md border border-dashed border-border">
              <div className="flex items-center gap-1 px-2 pt-1.5 pb-0.5 text-[11px] text-muted-foreground">
                <Inbox className="h-3 w-3" />
                <span className="font-medium">{t('orphan.title')}</span>
                <span className="ml-auto">{t('orphan.count', { n: String(orphans.length) })}</span>
              </div>
              <div className="max-h-32 overflow-auto px-1 pb-1">
                {orphans.map((o) => (
                  <div
                    key={o.knowledge.knowledge_id}
                    className={cn(
                      'group flex cursor-pointer items-center gap-1 rounded px-1.5 py-1 text-xs hover:bg-accent',
                      selected?.knowledge_id === o.knowledge.knowledge_id && 'bg-accent',
                    )}
                    onClick={() => onSelect(o.knowledge)}
                  >
                    <span className="min-w-0 flex-1 truncate" title={o.knowledge.title}>
                      {o.knowledge.title}
                    </span>
                    {o.tags.length > 0 && (
                      <span className="hidden shrink-0 gap-0.5 group-hover:flex">
                        {o.tags.map((tg) => (
                          <span
                            key={tg.tag_id}
                            className="rounded bg-secondary px-1 text-[10px] text-muted-foreground"
                          >
                            #{tg.name}
                          </span>
                        ))}
                      </span>
                    )}
                    {/* 归位：挂到当前选中节点下（后端自动清除 is_orphan，位置不变） */}
                    {selected && selected.knowledge_id !== o.knowledge.knowledge_id && (
                      <button
                        className="hidden shrink-0 rounded border border-border px-1 text-[10px] text-primary hover:bg-primary/10 group-hover:block"
                        title={`${t('new.asChild')}：${selected.title}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          onAdoptOrphan(o.knowledge.knowledge_id)
                        }}
                      >
                        {t('new.asChild')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          {selected && (
            <button
              className="self-start pb-1 text-xs text-primary hover:underline"
              onClick={onDeselect}
            >
              {t('deselect')}
            </button>
          )}
          <div className="pb-1">
            <Button
              variant="outline"
              size="sm"
              className="h-8 w-full"
              onClick={() => setShowImport(!showImport)}
            >
              {showImport ? t('import.collapse') : t('import.toggle')}
            </Button>
          </div>
          {showImport && (
            <ImportPanel
              parentId={selected?.knowledge_id ?? null}
              parentTitle={selected?.title}
              onDone={onReload}
            />
          )}
          {error && (
            <div className="mb-1 rounded border border-destructive/50 bg-destructive/10 px-2 py-1 text-xs text-destructive">
              {error}
            </div>
          )}
          {/* 树 */}
          <div className="min-h-0 flex-1 overflow-auto">
            {tree.length === 0 && !error && (
              <div className="p-2 text-sm text-muted-foreground">暂无知识点，先在上方新建一个</div>
            )}
            {tree.map((n) => (
              <TreeNodeView
                key={n.knowledge.knowledge_id}
                node={n}
                selectedId={selected?.knowledge_id ?? null}
                expandPath={expandPath}
                onSelect={onSelect}
                depth={0}
              />
            ))}
          </div>
        </div>
      )}
    </aside>
  )
}
