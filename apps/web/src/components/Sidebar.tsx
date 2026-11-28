// 左侧导航栏（R2）：可折叠 + shadcn/ui 组件。
// 折叠状态持久化到 localStorage。折叠时只显示图标（带 tooltip）。
import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent, type DragEvent } from 'react'
import {
  Network,
  Share2,
  LayoutDashboard,
  RotateCcw,
  Tags,
  Route,
  PenLine,
  Compass,
  PanelLeftClose,
  PanelLeftOpen,
  Inbox,
  Settings,
  Library,
} from 'lucide-react'
import { Button } from './ui/button.js'
import { Tooltip } from './ui/tooltip.js'
import { cn } from '../lib/utils.js'
import { api } from '../api.js'
import type { Knowledge, KnowledgeNav, KnowledgeNavNode } from '@atomkgraph/shared'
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
  | 'discover'
  | 'questions'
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

const EXPAND_KEY = 'akg-tree-expanded'

/** 读取树展开集合（持久化）。返回 null = 无记录，用默认（前两层展开）。 */
function getInitialExpanded(): Set<string> | null {
  try {
    const raw = localStorage.getItem(EXPAND_KEY)
    if (raw === null) return null
    const arr = JSON.parse(raw)
    if (Array.isArray(arr)) return new Set(arr.filter((x): x is string => typeof x === 'string'))
  } catch {
    /* ignore */
  }
  return null
}

/** 默认展开集合：根节点与前两层。 */
function defaultExpandedIds(tree: KnowledgeNavNode[]): Set<string> {
  const out = new Set<string>()
  const walk = (nodes: KnowledgeNavNode[], depth: number): void => {
    for (const n of nodes) {
      if (n.children.length === 0) continue
      if (depth < 2) out.add(n.knowledge.knowledge_id)
      walk(n.children, depth + 1)
    }
  }
  walk(tree, 0)
  return out
}

const VIEWS: { mode: ViewMode; icon: typeof Network; key: string }[] = [
  { mode: 'tree', icon: Network, key: 'view.tree' },
  { mode: 'graph', icon: Share2, key: 'view.graph' },
  // R61：题库（完整题目的独立视图）。放在图谱之后——它是「读题」的主入口，
  // 与图谱（看结构）并列，而不是塞在设置附近。
  { mode: 'questions', icon: Library, key: 'view.questions' },
  { mode: 'dashboard', icon: LayoutDashboard, key: 'view.dashboard' },
  { mode: 'review', icon: RotateCcw, key: 'view.review' },
  { mode: 'tags', icon: Tags, key: 'view.tags' },
  { mode: 'path', icon: Route, key: 'view.path' },
  { mode: 'discover', icon: Compass, key: 'view.discover' },
  { mode: 'drafts', icon: PenLine, key: 'view.write' },
  { mode: 'settings', icon: Settings, key: 'view.settings' },
]

/**
 * 当前拖拽源（id + parent_id）。
 *
 * **为什么需要这个模块级变量**：HTML5 DnD 的 `dataTransfer.getData()` 在
 * `dragover` 阶段返回空字符串（浏览器安全限制，只有 `types` 可读），
 * 只有在 `drop` 里才拿得到真实数据。所以「dragover 时判断是否同级、
 * 要不要画插入位置线」不能依赖 getData，必须自己记一份。
 */
let dragSource: { id: string; parentId: string | null } | null = null

/** 递归渲染树节点，可展开/收起。展开状态由父级统一持有并持久化。 */
function TreeNodeView({
  node,
  selectedId,
  expandPath,
  expanded,
  persisted,
  onToggle,
  onExpand,
  onSelect,
  onReload,
  depth,
}: {
  node: KnowledgeNavNode
  selectedId: string | null
  expandPath: string[]
  expanded: Set<string>
  /** 是否已有持久化记录：没有则用「前两层展开」的默认。 */
  persisted: boolean
  onToggle: (id: string, open: boolean) => void
  onExpand: (id: string) => void
  onSelect: (k: KnowledgeNav) => void
  /** 拖拽排序成功后重新拉取树（整棵侧栏树共用一个，递归传递）。 */
  onReload: () => void
  depth: number
}) {
  const id = node.knowledge.knowledge_id
  const hasChildren = node.children.length > 0
  const isSelected = selectedId === id
  const open = persisted ? expanded.has(id) : depth < 2
  const mustExpand = expandPath.includes(id)
  // 拖拽视觉反馈：被拖起的节点半透明；拖动中目标节点显示插入位置线（上/下边）。
  const [dragging, setDragging] = useState(false)
  const [dropSide, setDropSide] = useState<'before' | 'after' | null>(null)

  // 卸载时清掉模块级的拖拽源，避免「拖到一半组件被重渲染掉」留下脏状态。
  useEffect(() => () => { dragSource = null }, [])

  useEffect(() => {
    if (!selectedId || !hasChildren) return
    const contains = (n: KnowledgeNavNode): boolean =>
      n.knowledge.knowledge_id === selectedId || n.children.some(contains)
    if (node.children.some(contains)) onExpand(id)
  }, [selectedId, node, hasChildren, id, onExpand])

  // 会话恢复：强制展开「命中节点到根」的路径（用户手动收起后不再干预，故只在路径变化时执行）
  useEffect(() => {
    if (mustExpand) onExpand(id)
  }, [mustExpand, id, onExpand])

  // 拖拽排序：**只允许同级兄弟节点之间拖动**。
  // 拖拽源同时把「自己的 parent_id」写进 dataTransfer，落下时与目标的 parent_id 比对；
  // 不同父节点直接忽略——否则拖到别的分类下会变成「移动父节点」，
  // 那是 reparent 的语义，不属于手动排序。
  // 鼠标落在目标上半区 → 插到它之前（before_id），下半区 → 之后（after_id）。
  const handleDragStart = (e: DragEvent) => {
    e.stopPropagation()
    setDragging(true)
    const parentId = node.knowledge.parent_id ?? null
    dragSource = { id, parentId }
    e.dataTransfer!.setData('text/plain', id)
    e.dataTransfer!.setData('application/x-parent-id', parentId ?? '')
    e.dataTransfer!.effectAllowed = 'move'
  }

  const handleDragEnd = () => {
    setDragging(false)
    setDropSide(null)
    dragSource = null
  }

  const handleDragOver = (e: DragEvent) => {
    e.preventDefault()
    e.dataTransfer!.dropEffect = 'move'
    // dragover 拿不到 getData（见 dragSource 注释），用模块级变量判断是否同级。
    // 不在同级时清掉提示——否则用户会以为能放到别的分类下。
    const dstParent = node.knowledge.parent_id ?? null
    if (!dragSource || dragSource.parentId !== dstParent || dragSource.id === id) {
      setDropSide(null)
      return
    }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setDropSide(e.clientY - rect.top < rect.height / 2 ? 'before' : 'after')
  }

  const handleDragLeave = () => setDropSide(null)

  const handleDrop = (e: DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setDropSide(null)
    const draggedId = dragSource?.id ?? e.dataTransfer!.getData('text/plain')
    const srcParent = dragSource?.parentId ?? null
    dragSource = null
    if (!draggedId || draggedId === id) return
    // 同级校验：源与目标的 parent_id 必须相同
    const dstParent = node.knowledge.parent_id ?? null
    if (srcParent !== dstParent) return
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const before = e.clientY - rect.top < rect.height / 2
    const body = before ? { before_id: id } : { after_id: id }
    api.moveKnowledge(draggedId, body).then(onReload).catch((err) => {
      console.error('moveKnowledge failed', err)
    })
  }

  return (
    <div>
      <div
        className={cn(
          'flex items-center gap-1 rounded px-1 py-0.5 text-sm hover:bg-accent',
          isSelected && 'bg-accent text-accent-foreground',
          dragging && 'opacity-40',
          // 插入位置提示线：拖到上半区在上边画线，下半区在下边画线
          dropSide === 'before' && 'shadow-[inset_0_2px_0_0_hsl(var(--primary))]',
          dropSide === 'after' && 'shadow-[inset_0_-2px_0_0_hsl(var(--primary))]',
        )}
        style={{ paddingLeft: depth * 16 + 4 }}
        draggable
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <button
          className="w-4 shrink-0 text-xs text-muted-foreground disabled:opacity-30"
          onClick={(e) => {
            e.stopPropagation()
            onToggle(id, open)
          }}
          disabled={!hasChildren}
          aria-label={open ? '收起' : '展开'}
        >
          {hasChildren ? (open ? '▾' : '▸') : '·'}
        </button>
        <span
          ref={isSelected ? scrollIntoViewOnMount : undefined}
          className="flex-1 cursor-pointer truncate"
          // 真机验证的定位锚（同 `data-question-card` 的用法）：按标题文本找元素
          // 会被「未审」徽标和重名节点干扰，按 id 找才是确定的。
          data-tree-node={id}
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
            expanded={expanded}
            persisted={persisted}
            onToggle={onToggle}
            onExpand={onExpand}
            onSelect={onSelect}
            onReload={onReload}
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
  tree: KnowledgeNavNode[]
  selected: Knowledge | null
  /** 会话恢复时要自动展开的祖先 id 链（空数组 = 无）。 */
  expandPath: string[]
  onSelect: (k: KnowledgeNav) => void
  /**
   * 暂存区（未归档岛）条目数 —— R13 起侧栏只做「只读计数入口」，
   * 新建与归位统一收敛到创作页（drafts 视图），此处不再提供快捷新建。
   */
  orphanCount: number
  onReload: () => void
  onDeselect: () => void
  showImport: boolean
  setShowImport: (v: boolean) => void
  error: string | null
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
    orphanCount, onReload, onDeselect,
    showImport, setShowImport, error,
    collapsed, setCollapsed, t,
    width, setWidth,
  } = props

  // 树的展开/折叠状态：整棵树共用一个集合并持久化到 localStorage，
  // 刷新或重新进入后恢复上次的展开状态，而不是每次默认展开两层。
  const [expanded, setExpanded] = useState<Set<string>>(() => getInitialExpanded() ?? new Set())
  const [persisted, setPersisted] = useState<boolean>(() => getInitialExpanded() !== null)

  useEffect(() => {
    if (!persisted) return
    try {
      localStorage.setItem(EXPAND_KEY, JSON.stringify([...expanded]))
    } catch {
      /* ignore */
    }
  }, [expanded, persisted])

  // 首次变更时先把「默认展开」固化进集合，避免只留下被点的那一个节点。
  //
  // 必须**总是返回新 Set**：调用方在 seed 的结果上原地 add/delete 再返回，
  // 若这里回传同一个 prev 引用，React 会按引用相等跳过重渲染 —— 表现就是
  // 「点了一次后树再也点不动」（persisted 一旦为 true，后续点击都命中这条）。
  const seed = useCallback(
    (prev: Set<string>): Set<string> =>
      persisted ? new Set(prev) : new Set([...defaultExpandedIds(tree), ...prev]),
    [persisted, tree],
  )

  const onToggleNode = useCallback(
    (id: string, open: boolean) => {
      setExpanded((prev) => {
        const next = seed(prev)
        if (open) next.delete(id)
        else next.add(id)
        return next
      })
      setPersisted(true)
    },
    [seed],
  )

  const onExpandNode = useCallback(
    (id: string) => {
      setExpanded((prev) => (prev.has(id) ? prev : new Set([...seed(prev), id])))
      setPersisted(true)
    },
    [seed],
  )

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
      {/* 头部：标题 + 折叠（R19：主题/语言切换已收进设置页） */}
      <div className={cn('flex items-center gap-1 border-b border-input p-2', collapsed && 'flex-col')}>
        {!collapsed && <h1 className="flex-1 truncate text-sm font-semibold">{t('app.title')}</h1>}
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
          {/*
            R13：新建与归位统一收敛到创作页。侧栏只保留「暂存区只读计数入口」——
            点击直接进入创作页（下半区即暂存区），不再提供快捷新建输入框。
          */}
          {orphanCount > 0 && (
            <button
              className="mb-1 flex w-full items-center gap-1 rounded-md border border-dashed border-border px-2 py-1.5 text-left text-[11px] text-muted-foreground hover:bg-accent"
              title={t('orphan.hint')}
              onClick={() => setMode('drafts')}
            >
              <Inbox className="h-3 w-3" />
              <span className="font-medium">{t('orphan.title')}</span>
              <span className="ml-auto">{t('orphan.count', { n: String(orphanCount) })}</span>
            </button>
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
              <div className="p-2 text-sm text-muted-foreground">
                {t('tree.empty')}
              </div>
            )}
            {tree.map((n) => (
              <TreeNodeView
                key={n.knowledge.knowledge_id}
                node={n}
                selectedId={selected?.knowledge_id ?? null}
                expandPath={expandPath}
                expanded={expanded}
                persisted={persisted}
                onToggle={onToggleNode}
                onExpand={onExpandNode}
                onSelect={onSelect}
                onReload={onReload}
                depth={0}
              />
            ))}
          </div>
        </div>
      )}
    </aside>
  )
}
