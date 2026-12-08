// Phase 1 Web 视图：知识树 + 详情/答题侧栏（列表/树视图是 Phase 1 要求，图谱留 Phase 2）

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type RemoveKnowledgeResult } from './api.js'
import type { KnowledgeNav, KnowledgeNavNode } from '@atomkgraph/shared'
import { MarkdownView } from './components/MarkdownView.js'
import { KnowledgeReferences } from './components/KnowledgeReferences.js'
import { KnowledgeVisualizations } from './components/KnowledgeVisualizations.js'
import { KnowledgeRelations } from './components/KnowledgeRelations.js'
import { ReferenceLookup } from './components/ReferenceLookup.js'
import {
  Sidebar,
  getInitialCollapsed,
  getInitialWidth,
  type ViewMode,
  type OrphanItem,
} from './components/Sidebar.js'
import { GraphView } from './components/GraphView.js'
import { QuestionPanel } from './components/QuestionPanel.js'
import { QuestionLibrary } from './components/QuestionLibrary.js'
import { KnowledgeMiniGraph } from './components/KnowledgeMiniGraph.js'
import { RichEditor } from './components/editor/RichEditor.js'
import { MetaPanel, type MetaPatch } from './components/editor/MetaPanel.js'
import { InlineTitle } from './components/editor/InlineTitle.js'
import { Dashboard } from './components/Dashboard.js'
import { ReviewPanel } from './components/ReviewPanel.js'
import { TagPanel } from './components/TagPanel.js'
import { RevisionPanel } from './components/RevisionPanel.js'
import { PathFinder } from './components/PathFinder.js'
import { WritePanel } from './components/WritePanel.js'
import { DiscoverPanel } from './components/DiscoverPanel.js'
import { CommentPanel } from './components/CommentPanel.js'
import { ChatPanel } from './components/ChatPanel.js'
import { SettingsPanel } from './components/SettingsPanel.js'
import { OfflineBanner } from './components/OfflineBanner.js'
import { applyTheme, getInitialTheme, type Theme } from './theme.js'
import { getLang, setLang, translate, type Lang } from './i18n.js'
import type { Knowledge, KnowledgeVisual, Tag } from '@atomkgraph/shared'
import { cn } from './lib/utils.js'
import { DIFFICULTY_HINT, difficultyLabel } from './lib/difficulty.js'
import { NARROW_QUERY, useMediaQuery } from './lib/use-media-query.js'

/**
 * 滚动并聚焦正文编辑器。
 * R15 之后详情页正文本身就是编辑器，不存在「进入编辑态」这一步；
 * 需要「开始编辑」语义的地方（采纳评论建议、编辑孤立点）统一走这里。
 */
function focusEditor(): void {
  // 等一帧：调用方通常刚 setSelected，编辑器还没挂载完成。
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>('.detail-editor .akg-prose')
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    el.focus()
  })
}

/** UI 状态持久化：刷新后保留视图/选中/模式。 */
const UI_KEY = 'akg-ui-state'
interface UiState {
  mode?:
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
  selectedId?: string | null
  readMode?: 'read' | 'cloze' | 'flip'
  showTagLayer?: boolean
  showHistory?: boolean
  showImport?: boolean
  /** R50 右侧对话栏是否展开（默认收起，避免首屏挤压阅读区）。 */
  chatCollapsed?: boolean
}
function loadUi(): UiState {
  try {
    return JSON.parse(localStorage.getItem(UI_KEY) || '{}') as UiState
  } catch {
    return {}
  }
}
function saveUi(s: UiState): void {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(s))
  } catch {
    /* ignore */
  }
}

/**
 * 恢复上次会话：优先 URL 查询参数（可分享、刷新最可靠），否则回退到 localStorage。
 * 读取后立即把 query 清掉（replaceState），避免 URL 一直挂着陈旧 id。
 *
 * R61：只有 **一个** `node` 参数——它既是「在读哪个知识点」，也是「题库看哪个范围」。
 * 早期版本另有 `scope`，从详情页「查看全部」进来时链接会长成
 * `?view=questions&node=kn_x&scope=kn_x`（两个值本来就同源），已合并；
 * 这里仍认旧 `scope`，把它当 node 读，避免用户之前收藏/分享过的链接失效。
 */
function readSession(): { mode?: ViewMode; selectedId?: string | null } {
  const out: { mode?: ViewMode; selectedId?: string | null } = {}
  try {
    const q = new URLSearchParams(window.location.search)
    const m = q.get('view')
    // 旧题库链接的范围用的是**伪范围**（`all` / `unassigned`，不是节点 id）——
    // 它们表示「不选中任何节点」，直接当 id 去请求 detail 只会白挂一个 404。
    const rawNid = q.get('node') ?? q.get('scope')
    const nid = rawNid === 'all' || rawNid === 'unassigned' ? null : rawNid
    const MODES = [
      'tree',
      'graph',
      'dashboard',
      'review',
      'tags',
      'path',
      'drafts',
      'discover',
      'questions',
      'settings',
    ]
    if (m && MODES.includes(m)) out.mode = m as ViewMode
    if (rawNid !== null) out.selectedId = nid
    if (m || rawNid !== null) {
      q.delete('view')
      q.delete('node')
      q.delete('scope')
      const rest = q.toString()
      window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : ''))
    }
  } catch {
    /* 忽略：URL 不可用时走 localStorage */
  }
  return out
}

/** 时间展示（YYYY-MM-DD HH:mm）。 */
function fmtTime(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 递归在导航树里按 id 找节点（返回「命中节点到根」的祖先链，用于自动展开侧栏）。 */
function findInTree(
  nodes: KnowledgeNavNode[],
  id: string,
  path: KnowledgeNavNode[] = [],
): { knowledge: KnowledgeNav; path: string[] } | null {
  for (const n of nodes) {
    const next = [...path, n]
    if (n.knowledge.knowledge_id === id) {
      // path 里是祖先（不含自身）；自身由其展开显示，故取 path 的 id 即可
      return { knowledge: n.knowledge, path: path.map((p) => p.knowledge.knowledge_id) }
    }
    const c = findInTree(n.children, id, next)
    if (c) return c
  }
  return null
}

/**
 * 拍平导航树的 id → 标题映射。
 *
 * R62 删除弹窗要用：后端预检只回**子节点 id 列表**（它不该替前端决定展示什么），
 * 而「你的孩子会去哪」必须显示成人能读的标题。标题只存在于树里，所以在这里一次拍平。
 */
function collectTitles(
  nodes: KnowledgeNavNode[],
  out: Map<string, string> = new Map(),
): Map<string, string> {
  for (const n of nodes) {
    out.set(n.knowledge.knowledge_id, n.knowledge.title)
    collectTitles(n.children, out)
  }
  return out
}

export function App() {
  // 会话恢复快照：URL query 优先，其次 localStorage（组件挂载时只算一次）
  const [session] = useState(() => {
    const url = readSession()
    const ui = loadUi()
    return {
      mode: url.mode ?? ui.mode,
      selectedId: url.selectedId !== undefined ? url.selectedId : (ui.selectedId ?? null),
    }
  })
  const [tree, setTree] = useState<KnowledgeNavNode[]>([])
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Knowledge | null>(null)
  const [progress, setProgress] = useState<Record<string, number>>({})
  /** 未归档的孤立知识点（R10「未归档岛」= R13 创作页的暂存区）。 */
  const [orphans, setOrphans] = useState<OrphanItem[]>([])
  const [feedback, setFeedback] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(() => loadUi().showImport ?? false)
  const [mode, setMode] = useState<ViewMode>(() => session.mode ?? 'tree')
  const [collapsed, setCollapsed] = useState<boolean>(() => getInitialCollapsed())
  // R50 右侧对话栏：默认展开（用户可在栏内折叠）。
  const [chatCollapsed, setChatCollapsed] = useState<boolean>(() => loadUi().chatCollapsed ?? false)
  /**
   * 窄屏（手机）下左侧导航是浮层：默认收起，点「☰」拉出。
   *
   * 为什么不放进 UiState 持久化：浮层是**当下这一刻**的临时状态，
   * 记住「上次是开着」会让下次进页面直接盖住正文。桌面端永远用不到它。
   */
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const isNarrow = useMediaQuery(NARROW_QUERY)
  // 从窄屏切回宽屏时清掉浮层状态，否则侧栏回到常驻布局后仍带着「打开中」的类
  useEffect(() => {
    if (!isNarrow) setMobileNavOpen(false)
  }, [isNarrow])
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => getInitialWidth())
  const [allTags, setAllTags] = useState<Tag[]>([])
  const [graph, setGraph] = useState<Awaited<ReturnType<typeof api.graph>> | null>(null)
  const [theme, setTheme] = useState<Theme>(() => getInitialTheme())
  const [lang, setLangState] = useState<Lang>(() => getLang())
  const [showHistory, setShowHistory] = useState(() => loadUi().showHistory ?? false)
  const [showTagLayer, setShowTagLayer] = useState(() => loadUi().showTagLayer ?? false)
  const [readMode, setReadMode] = useState<'read' | 'cloze' | 'flip'>(() => loadUi().readMode ?? 'read')
  // 会话恢复时需要自动展开的祖先路径（否则节点在折叠的分支里，用户看不到选中态）
  const [expandPath, setExpandPath] = useState<string[]>([])
  // 待恢复的节点 id 与「恢复流程是否已结束」——等树加载完再真正选中（见下方 effect）
  const [pendingRestore, setPendingRestore] = useState<string | null>(null)
  const [restoreDone, setRestoreDone] = useState(false)
  const t = (key: string, params?: Record<string, string>) => translate(lang, key, params)

  /** 切换界面语言（R19：入口从侧栏头部移到设置页「外观」）。 */
  const changeLang = (next: Lang) => {
    setLang(next)
    setLangState(next)
  }

  // 侧栏折叠状态持久化
  useEffect(() => {
    try {
      localStorage.setItem('akg-sidebar-collapsed', collapsed ? '1' : '0')
    } catch {
      /* ignore */
    }
  }, [collapsed])

  // 侧栏宽度持久化
  useEffect(() => {
    try {
      localStorage.setItem('akg-sidebar-width', String(sidebarWidth))
    } catch {
      /* ignore */
    }
  }, [sidebarWidth])

  const reload = useCallback(async () => {
    try {
      // orphans 单独容错：它是 R10 的增强功能，接口不可用时不应拖垮整个侧栏
      const [t, p, tg, orph] = await Promise.all([
        api.treeNav(),
        api.progress(),
        api.tagList(),
        api.orphans().catch(() => [] as OrphanItem[]),
      ])
      setTree(t)
      setProgress(p)
      setAllTags(tg)
      setOrphans(orph)
      setError(null)
    } catch (e) {
      setError((e as Error).message + '（后端是否已启动？pnpm --filter @atomkgraph/server dev）')
    }
  }, [])

  useEffect(() => {
    applyTheme(theme)
  }, [theme])

  // UI 状态持久化：上述状态变化时写入 localStorage。
  // 注意 selected 为 null 时**不覆盖**已有 selectedId —— 否则刷新瞬间（selected 尚未恢复）
  // 或在图谱/仪表盘等视图下会把上次打开的节点抹掉。
  useEffect(() => {
    const prev = loadUi()
    saveUi({
      mode,
      selectedId: selected ? selected.knowledge_id : (prev.selectedId ?? null),
      readMode,
      showTagLayer,
      showHistory,
      showImport,
      chatCollapsed,
    })
  }, [mode, selected, readMode, showTagLayer, showHistory, showImport, chatCollapsed])

  // 把当前视图与节点同步到 URL（replace，不污染历史）：
  // 刷新 / 收藏 / 分享链接都能直接回到同一节点与视图。
  //
  // 只有一个 `node`：它同时回答「在读哪个知识点」和「题库看哪个范围」。
  // 以前题库视图还会另写一个 `scope`，两个值同源时链接就变成
  // `?view=questions&node=kn_x&scope=kn_x` 这种重复；合并后由 node 一处表达。
  useEffect(() => {
    try {
      const q = new URLSearchParams()
      if (mode !== 'tree') q.set('view', mode)
      if (selected) q.set('node', selected.knowledge_id)
      const s = q.toString()
      window.history.replaceState(null, '', window.location.pathname + (s ? `?${s}` : ''))
    } catch {
      /* ignore */
    }
  }, [mode, selected?.knowledge_id])

  useEffect(() => {
    void reload()
  }, [reload])

  /**
   * 恢复上次打开的节点（启动 / 刷新后）。
   *
   * **不在挂载时就 setSelected**：先只记下待恢复的 id 与祖先展开路径，真正选中交给
   * 下面的「树加载后」effect。原因是挂载瞬间 `tree` 还是空数组，一旦先 setSelected，
   * 树加载完后就无法再用 `selected` 是否为空来判断「该不该走 detail 拿最新 content」，
   * 只能跳过 detail、用树里的精简对象，导致内容显示不全。
   *
   * 拿不到候选 id 时直接标记完成，避免白等。
   */
  useEffect(() => {
    if (session.selectedId) setPendingRestore(session.selectedId)
    else setRestoreDone(true)
  }, [session])

  /**
   * 树就绪后执行恢复：
   * - 命中 → 展开祖先路径，正文交给 detail（**不能**用树里的对象当 selected）
   * - 未命中（已被软删）→ 用 detail 兜底试一次；仍失败则清空记录，避免每次启动白跑请求
   * - 恢复前用户已手动选过节点 → 直接放弃恢复，不抢用户操作
   *
   * 为什么这里不「先用树里的节点顶上、detail 回来再换」：侧栏树是导航瘦身版，
   * 结构里没有 `content`。而正文编辑器失焦时按 `md === selected.content` 判要不要保存，
   * `undefined` 对不上空串 → 一次失焦就会把 `''` 写进库覆盖真实正文。
   */
  useEffect(() => {
    if (restoreDone || !pendingRestore || tree.length === 0) return
    setRestoreDone(true)
    if (selected) return // 用户抢先操作了，尊重用户
    const sid = pendingRestore
    const hit = findInTree(tree, sid)
    if (hit) setExpandPath(hit.path)
    void api
      .detail(sid)
      .then((d) => setSelected(d.knowledge))
      .catch(() => {
        if (!hit) {
          const prev = loadUi()
          saveUi({ ...prev, selectedId: null })
        }
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree, restoreDone, pendingRestore])

  // 进入图谱视图时加载图谱数据（showTagLayer 控制是否叠加标签虚拟节点）
  useEffect(() => {
    if (mode !== 'graph') return
    void api.graph(showTagLayer).then(setGraph).catch((e) => setError((e as Error).message))
  }, [mode, showTagLayer])

  // R5 阅读计数：打开知识点详情即计时并在进入时报数；离开/切换时回传停留秒数。
  // 每秒累加本地计时，卸载或切换知识点时上报（后端有每小时冷却防刷）。
  useEffect(() => {
    const id = selected?.knowledge_id
    if (!id) return
    let seconds = 0
    void api.recordRead(id).then((r) => {
      // 回填后端最新计数（本地乐观更新）
      setSelected((cur) =>
        cur && cur.knowledge_id === id
          ? { ...cur, read_count: r.read_count, last_read_at: r.last_read_at, read_duration_sec: r.read_duration_sec }
          : cur,
      )
    }).catch(() => undefined)
    const timer = window.setInterval(() => {
      seconds += 1
    }, 1000)
    return () => {
      window.clearInterval(timer)
      if (seconds > 0) void api.recordRead(id, seconds).catch(() => undefined)
    }
  }, [selected?.knowledge_id])

  // ── R15 原地编辑 ─────────────────────────────────────────────
  // 阅读界面直接编辑：正文用 RichEditor（Markdown 作为唯一真相源），
  // 标题行内改，元信息收进折叠面板。所有编辑**失焦/ESC 即时保存**，无保存按钮。
  //
  // 保存策略：patch 合并进一个 PATCH 请求；成功后就地更新 selected，
  // 让 MarkdownView（自测/翻卡模式）与元信息面板拿到最新值。
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const savedTimer = useRef<number | null>(null)

  /**
   * 「正在删除的节点 id」。
   *
   * 用途是掐掉一个假失败：正文编辑器是失焦即保存（`<RichEditor onBlur={saveContent}>`），
   * 用户改了两笔正文直接点删除 → 失焦触发一次 PATCH。若这次 PATCH 与软删撞在一起，
   * 后端对已删节点返回 404（数据是安全的），但 `persist` 的 catch 会弹出红色
   * 「保存失败」——用户明明删成功了却看到报错。
   *
   * 用**显式 id** 而不是 boolean：删完把 selected 清空后，这个 ref 仍留着旧 id，
   * 但 `selected?.knowledge_id` 已是别的值（或 undefined），所以不会误伤后续节点的保存。
   * 这比按错误码猜「这个 404 是不是删除造成的」可靠——真删之外的 404 照旧要报。
   */
  const deletingIdRef = useRef<string | null>(null)

  /** 预检请求的序号令牌，用来作废「用户已取消之后才回来的」过期响应。 */
  const deleteSeqRef = useRef(0)

  const persist = useCallback(
    async (patch: Parameters<typeof api.updateKnowledge>[1]) => {
      if (!selected) return
      const id = selected.knowledge_id
      // 这个节点正在被删除：立刻放弃保存。
      // 场景：用户改了两笔正文直接点删除 → 编辑器失焦触发 saveContent →
      // 对即将/已被软删的节点 PATCH → 404 → 弹「保存失败」。删除是用户的本意，
      // 报错纯属噪音。用显式标志判断（见 deletingIdRef），不靠错误码猜。
      if (deletingIdRef.current === id) return
      setSaveState('saving')
      try {
        const updated = await api.updateKnowledge(id, patch)
        // 只在该节点仍是当前选中项时回填，避免切走后旧请求覆盖新节点
        setSelected((cur) => (cur && cur.knowledge_id === id ? updated : cur))
        setSaveState('saved')
        if (savedTimer.current) window.clearTimeout(savedTimer.current)
        savedTimer.current = window.setTimeout(() => setSaveState('idle'), 1600)
        void reload()
      } catch (e) {
        // 请求在飞的过程中节点被删了（删除流程已启动）：同样是噪音，静默丢弃。
        if (deletingIdRef.current === id) return
        setSaveState('error')
        setError((e as Error).message)
      }
    },
    [selected, reload],
  )

  /** 正文变更（失焦时触发）。内容没变就不发请求，省一次写与一次版本快照。 */
  const saveContent = useCallback(
    (md: string) => {
      if (!selected || md === selected.content) return
      void persist({ content: md })
    },
    [selected, persist],
  )

  /** 元信息变更 → 合并成一次 PATCH。 */
  const saveMeta = useCallback(
    (patch: MetaPatch) => {
      void persist(patch)
    },
    [persist],
  )

  /**
   * 交互可视化整体替换（R53）。
   *
   * 单独一个回调而不是并进 `saveMeta`：`MetaPanel` 的 patch 是「字段级」的，
   * 这里写入的是整个数组（改标题、改源码、删一条都是整体替换），语义不同，
   * 混在一起以后很难看出谁在动 `visualizations`。
   */
  const saveVisualizations = useCallback(
    (next: KnowledgeVisual[]) => {
      void persist({ visualizations: next })
    },
    [persist],
  )

  /** 折叠面板里上传完图片 → 插到编辑器光标处（用自定义事件递给 RichEditor）。 */
  const insertImage = useCallback((url: string, alt: string) => {
    window.dispatchEvent(new CustomEvent('akg-insert-image', { detail: { url, alt } }))
  }, [])

  const onAnswer = async (grade: number) => {
    if (!selected) return
    try {
      const fb = await api.answer(selected.knowledge_id, grade)
      setFeedback(`掌握度 ${fb.mastery.score}（${fb.mastery.status}），下次复习 ${fb.sm2.interval_days} 天后`)
      await reload()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  // ── R62 删除知识点 ──────────────────────────────────────────
  /**
   * 删除的**唯一入口状态**。用一个判别联合而不是几个并列 boolean：
   * 「正在预检 / 已拿到影响面 / 正在真删 / 预检失败」是互斥的四态，
   * 分开存会出现「弹窗开着但影响面为 null」这类不可能状态。
   */
  const [del, setDel] = useState<
    | { phase: 'precheck'; id: string; title: string }
    | {
        phase: 'ready' | 'deleting'
        id: string
        title: string
        /** 预检拿到的影响面（子节点 id 列表 + 失效关系条数）。 */
        impact: RemoveKnowledgeResult
        /** 被删节点的父节点 id：null = 删除后子节点变顶层。 */
        parentId: string | null
        /** 侧栏应展开的祖先链，让上提后的子节点仍然看得见。 */
        parentPath: string[]
        error?: string
      }
    | null
  >(null)

  /** 树里 id → 标题。预检只回子节点 id，弹窗要给人看的是标题。 */
  const titleById = useMemo(() => collectTitles(tree), [tree])

  /**
   * 第一步：dry_run 预检，**不落刀**。
   *
   * 为什么不直接弹「确定删除吗」：删中间层会把子节点上提到祖父，这个副作用
   * 用户看不见就无法决策。先把真实影响面取回来渲染成弹窗，再让用户决定。
   */
  const startDelete = async () => {
    if (!selected) return
    const { knowledge_id: id, title, parent_id: parentId } = selected
    // 序号令牌：预检请求飞在半路时用户按了 Esc / 点了取消，结果回来必须作废——
    // 否则弹窗会在用户已经取消之后自己重新弹出来。
    const seq = ++deleteSeqRef.current
    deletingIdRef.current = id
    setDel({ phase: 'precheck', id, title })
    try {
      const impact = await api.remove(id, { dryRun: true })
      if (seq !== deleteSeqRef.current) return
      setDel({
        phase: 'ready',
        id,
        title,
        impact,
        parentId,
        parentPath: findInTree(tree, id)?.path ?? [],
      })
    } catch (e) {
      if (seq !== deleteSeqRef.current) return
      deletingIdRef.current = null
      // 预检失败不该静默：多数是节点已经不存在（别人/别的标签页删掉了）
      setDel(null)
      setError((e as Error).message)
    }
  }

  /** 关闭弹窗 = 取消：什么都不改（预检本来就没写库）。 */
  const cancelDelete = useCallback(() => {
    deleteSeqRef.current++
    deletingIdRef.current = null
    setDel(null)
  }, [])

  /**
   * 第二步：用户确认后真删。
   *
   * 成功后必须做三件事：
   * 1. `setSelected(null)` —— 删的正是当前选中节点，不清掉详情页会挂在幽灵数据上；
   * 2. 显式清 localStorage 的 `selectedId` —— 上面保存 UI 状态的 effect 在
   *    `selected === null` 时**刻意保留**旧 id（防刷新瞬间误清），所以这里不主动清，
   *    下次刷新就会白跑一次 `api.detail(已删id)`；
   * 3. `reload()` 刷新树 —— 子节点已经上提到祖父，侧栏必须显示新的层级。
   */
  const confirmDelete = async () => {
    if (!del || del.phase !== 'ready') return
    const { id, title, impact, parentPath } = del
    setDel({ ...del, phase: 'deleting' })
    try {
      const r = await api.remove(id)
      const n = r.reparented_children.length
      setDel(null)
      // 清掉可能残留的保存态/错误：删除成功之后，任何「保存失败」都是噪音
      setSaveState('idle')
      setError(null)
      setSelected(null)
      saveUi({ ...loadUi(), selectedId: null })
      setExpandPath(parentPath)
      setFeedback(
        n === 0
          ? t('delete.done', { title })
          : del.parentId === null
            ? t('delete.doneWithChildrenRoot', { title, n: String(n) })
            : t('delete.doneWithChildren', { title, n: String(n) }),
      )
      await reload()
    } catch (e) {
      setDel({
        phase: 'ready',
        id,
        title,
        impact,
        parentId: del.parentId,
        parentPath,
        error: (e as Error).message,
      })
    }
  }

  // 弹窗开着时 Esc = 取消。挂在 window 上而不是弹窗上：焦点可能还在正文编辑器里。
  useEffect(() => {
    if (!del) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelDelete()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [del, cancelDelete])

  // ── 弹窗的派生展示数据 ──────────────────────────────────────
  /** 预检回来后才有影响面可展示（`precheck` 阶段只有转圈）。 */
  const delImpact = del && del.phase !== 'precheck' ? del.impact : null
  const delChildren = delImpact
    ? delImpact.reparented_children.map((id) => ({ id, title: titleById.get(id) ?? id }))
    : []
  const delChildCount = delChildren.length
  const delRelationCount = delImpact ? delImpact.affected_relations.length : 0
  const delBusy = del?.phase === 'deleting'
  // 挂题不再是删除阻碍：删除时自动处置。预检回填方案供弹窗展示影响面。
  const delQuestionReassign = delImpact?.question_reassign
  const delQuestionTotal = delQuestionReassign?.total ?? 0

  return (
    <div className={cn('app', mobileNavOpen && 'app-sidebar-open')}>
      {/* 窄屏专属：拉出侧栏的浮起按钮 + 点击关闭的遮罩。
          桌面端（isNarrow=false）不渲染，不留任何痕迹。 */}
      {isNarrow && (
        <>
          <div
            className="app-sidebar-backdrop"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
          <button
            type="button"
            className="akg-mobile-nav-btn"
            aria-label="打开知识树"
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen((v) => !v)}
          >
            ☰
          </button>
        </>
      )}

      {/* 离线提示：只在连不上后端时出现。
          缓存一旦生效，界面看起来和在线时一模一样 —— 必须显式标注
          「这是几小时前的数据」，否则用户会把旧内容当新内容。
          onSync 走 reload：重连成功后把树/进度/标签整批刷一遍。 */}
      <OfflineBanner onSync={() => void reload()} />

      <Sidebar
        mode={mode}
        setMode={(m) => {
          setMode(m)
          // 窄屏：选了视图就把浮层收起来，让用户直接看到内容
          setMobileNavOpen(false)
        }}
        tree={tree}
        selected={selected}
        expandPath={expandPath}
        onSelect={(k) => {
          setExpandPath([])
          setShowHistory(false)
          setReadMode('read')
          // 窄屏：点完条目就收起浮层，否则正文被盖着，用户还得再点一次 ☰
          setMobileNavOpen(false)
          // 侧栏树是导航瘦身版，节点里没有 content。直接 setSelected(树对象)
          // 会让正文编辑器的失焦判据（`md === selected.content`）落空，
          // 一次失焦就把 '' 存进库覆盖真实正文——所以这里必须走 detail。
          // 题库视图里也一样：切回知识点视图时 selected 必须是完整实体。
          void api
            .detail(k.knowledge_id)
            .then((d) => setSelected(d.knowledge))
            .catch(() => undefined)
        }}
        orphanCount={orphans.length}
        onReload={() => void reload()}
        onDeselect={() => setSelected(null)}
        showImport={showImport}
        setShowImport={setShowImport}
        error={error}
        collapsed={collapsed}
        setCollapsed={setCollapsed}
        width={sidebarWidth}
        setWidth={setSidebarWidth}
        t={t}
      />

      {mode === 'tags' ? (
        <main className="detail">
          <TagPanel />
        </main>
      ) : mode === 'discover' ? (
        <main className="detail">
          <DiscoverPanel
            onJump={(id) => {
              void api.detail(id).then((d) => {
                setSelected(d.knowledge)
                setMode('tree')
              })
            }}
          />
        </main>
      ) : mode === 'drafts' ? (
        <main className="detail">
          <WritePanel
            orphans={orphans}
            onChanged={() => void reload()}
            onJump={(id) => {
              void api.detail(id).then((d) => {
                setSelected(d.knowledge)
                setMode('tree')
              })
            }}
            onEditOrphan={(id) => {
              void api.detail(id).then((d) => {
                setSelected(d.knowledge)
                setMode('tree')
                // 每个节点都是「打开即可编辑」，所以「编辑孤立点」= 跳过去并聚焦正文。
                focusEditor()
              })
            }}
          />
        </main>
      ) : mode === 'path' ? (
        <main className="detail">
          <PathFinder
            tree={tree}
            onJump={(id) => {
              void api.detail(id).then((d) => {
                setSelected(d.knowledge)
                setMode('tree')
              })
            }}
          />
        </main>
      ) : mode === 'review' ? (
        <main className="detail">
          <ReviewPanel
            onJump={(id) => {
              void api.detail(id).then((d) => {
                setSelected(d.knowledge)
                setMode('tree')
              })
            }}
            onJumpQuestion={() => setMode('questions')}
          />
        </main>
      ) : mode === 'dashboard' ? (
        <main className="detail">
          <Dashboard />
        </main>
      ) : mode === 'questions' ? (
        /* R61 题库：完整题目的独立视图（知识点详情页只显示前 3 条）。
           R61-P3：范围就是「侧栏当前选中的节点」（同一个 node，不再另有一套 scope），
           所以在知识点页读到哪，切到题库就看到哪一片的题；点「× 全部」等于取消选择。
           组件因此是受控的，不再需要 `key` 强制重挂载——重挂载会把筛选条件、
           翻页位置、滚动一起丢掉。 */
        <main className="detail questions-main">
          <QuestionLibrary
            scope={selected?.knowledge_id ?? 'all'}
            onScopeClear={() => setSelected(null)}
            onJump={(id) => {
              void api.detail(id).then((d) => {
                setSelected(d.knowledge)
                setMode('tree')
              })
            }}
          />
        </main>
      ) : mode === 'settings' ? (
        <main className="detail">
          <SettingsPanel theme={theme} setTheme={setTheme} lang={lang} setLang={changeLang} />
        </main>
      ) : mode === 'graph' ? (
        <main className="detail graph-main">
          <div className="graph-extra-bar">
            <label className="tag-layer-toggle">
              <input type="checkbox" checked={showTagLayer} onChange={(e) => setShowTagLayer(e.target.checked)} />
              显示标签层（跨分支概念）
            </label>
          </div>
          {graph ? (
            <GraphView
              data={graph}
              onSelect={(id) => {
                // 标签虚拟节点（tag: 前缀）：切到标签视图，不查知识点详情
                if (id.startsWith('tag:')) {
                  setMode('tags')
                  return
                }
                void api.detail(id).then((d) => {
                  setSelected(d.knowledge)
                  setMode('tree')
                })
              }}
            />
          ) : (
            <div className="placeholder">加载图谱中…（后端是否已启动？）</div>
          )}
        </main>
      ) : (
      <main className="detail">
        {!selected ? (
          <>
            <div className="placeholder">从左侧选择一个知识点查看详情</div>
            {/* R62：删除成功后 selected 被清空，反馈必须在这一支也能渲染——
                否则「已删除…子节点已上提」这句唯一的结果说明永远看不到。
                （`feedback` 原只存在于 selected 分支内。） */}
            {feedback && <div className="feedback">{feedback}</div>}
          </>
        ) : (
          <>
            <div className="detail-header">
              <InlineTitle
                value={selected.title}
                onCommit={(next) => void persist({ title: next })}
              />
              <span
                className={cn(
                  'edit-btn pointer-events-none border-none opacity-70',
                  saveState === 'idle' && 'invisible',
                )}
              >
                {saveState === 'saving'
                  ? '保存中…'
                  : saveState === 'saved'
                    ? '已保存'
                    : saveState === 'error'
                      ? '保存失败'
                      : '已保存'}
              </span>
              <button className="edit-btn" onClick={() => setShowHistory((v) => !v)}>
                {showHistory ? '隐藏历史' : '历史版本'}
              </button>
              {selected.content && (
                <button
                  className="edit-btn"
                  onClick={() =>
                    setReadMode((m) => (m === 'read' ? 'cloze' : m === 'cloze' ? 'flip' : 'read'))
                  }
                >
                  {readMode === 'read' ? '自测模式' : readMode === 'cloze' ? '翻卡模式' : '阅读模式'}
                </button>
              )}
              {/* R62：「删除」与上面几个按钮同排。
                  不是裸按钮——点击只做 dry_run 预检，真正落刀在弹窗里确认。
                  删除的副作用（子节点上提到祖父）必须先在弹窗里让用户看见。
                  预检期间按钮变「正在预检影响面…」并禁用：网络往返虽短，
                  但没有任何反馈会让用户以为点了没反应而重复点击。
                  `text-destructive` 用 Tailwind token（@theme 已映射），
                  只改颜色不动布局——styles.css 不在本任务的写入范围内。 */}
              <button
                className="edit-btn text-destructive"
                data-testid="knowledge-delete"
                onClick={() => void startDelete()}
                disabled={del?.phase === 'precheck'}
                title={t('delete.title')}
              >
                {del?.phase === 'precheck' ? t('delete.prechecking') : t('common.delete')}
              </button>
            </div>
            <div className="meta">
              <span>类型：{selected.knowledge_type}</span>
              <span title={DIFFICULTY_HINT}>
                难度：{selected.difficulty}（{difficultyLabel(selected.difficulty)}）
              </span>
              <span>编辑次数：{selected.edit_count}</span>
              <span>聚合掌握度：{progress[selected.knowledge_id] ?? 0}</span>
              <span title={selected.last_read_at ? `最近阅读：${new Date(selected.last_read_at).toLocaleString()}` : '尚未阅读'}>
                阅读：{selected.read_count} 次
              </span>
              <span>编辑时间：{fmtTime(selected.update_time)}</span>
            </div>
            {selected.tag_ids.length > 0 && (
              <div className="detail-tags">
                {selected.tag_ids.map((id) => {
                  const tg = allTags.find((x) => x.tag_id === id)
                  return tg ? (
                    <span key={id} className="tag-chip on">
                      #{tg.name}
                    </span>
                  ) : null
                })}
              </div>
            )}
            {/* 小图谱：以当前节点为中心，向上画父链、向下画一层子节点。
                始终可见——它现在承担「在图上直接建子节点」的入口职责，
                不再需要跟编辑态互斥。 */}
            <KnowledgeMiniGraph
              knowledgeId={selected.knowledge_id}
              // 返回 Promise：小图谱里「新建子节点」需要**等跳转真正完成**再进编辑态，
              // 否则编辑器会先以旧节点挂载（异步请求还没回来），出现内容串台。
              onJump={(id) =>
                api.detail(id).then((d) => {
                  setSelected(d.knowledge)
                  setExpandPath([])
                })
              }
            />

            {/* 元信息收进折叠面板：默认只占一行，不打断阅读。 */}
            <MetaPanel
              key={`meta-${selected.knowledge_id}`}
              knowledge={selected}
              allTags={allTags}
              onPatch={saveMeta}
              onInsertImage={insertImage}
              saving={saveState === 'saving'}
            />

            {/* 正文即编辑器：R15「直接在阅读界面编辑」。
                自测/翻卡模式仍走只读渲染（那两种模式本来就不该可编辑）。 */}
            {readMode === 'read' ? (
              <RichEditor
                // key = 节点 id：切节点时强制重建，避免上一个节点的文档残留在编辑器里。
                key={selected.knowledge_id}
                markdown={selected.content ?? ''}
                onBlur={saveContent}
                placeholder="开始写…支持 Markdown / $公式$ / ==挖空==，失焦自动保存"
                className="detail-editor"
              />
            ) : selected.content ? (
              <MarkdownView content={selected.content} mode={readMode} />
            ) : (
              <div className="content">（暂无讲解内容）</div>
            )}
            {/* R53 交互可视化：正文正下方的「可执行 HTML」承载区（沙箱 iframe）。
                放在参考文献**之前**——它是正文本体的延伸（演示这个概念），
                参考文献只是出处清单，理应排在最末。
                自测/翻卡模式不渲染：探照灯式的复习界面里塞一块可交互演示会分散注意力。 */}
            {readMode === 'read' && (
              <KnowledgeVisualizations
                // key = 节点 id：切节点时整块重建（每条可视化内部的 iframe 也随 id 重挂载）。
                key={`viz-${selected.knowledge_id}`}
                visualizations={selected.visualizations}
                theme={theme}
                onPatch={saveVisualizations}
              />
            )}
            {/* R24 参考文献：附在正文最后。独立字段，只有非空时才渲染
                （否则正文一空就只剩一个孤零零的「参考文献」标题）。 */}
            <KnowledgeReferences references={selected.references} />
            {/* R27 文献查重：录入前先搜一下「这篇是不是已经引过」。默认折叠。 */}
            <ReferenceLookup
              onJump={(id) =>
                api.detail(id).then((d) => {
                  setSelected(d.knowledge)
                  setExpandPath([])
                })
              }
            />
            {/* R27 关联关系：默认折叠，展开后可改类型 / 翻转方向 / 删除。
                放在题目面板之前——它是「结构」层面的信息，比配套题更贴近节点本身。 */}
            <KnowledgeRelations
              knowledgeId={selected.knowledge_id}
              onJump={(id) =>
                api.detail(id).then((d) => {
                  setSelected(d.knowledge)
                  setExpandPath([])
                })
              }
            />
            <div className="answer-row">
              <span>记录一次答题：</span>
              {[0, 3, 4, 5].map((g) => (
                <button key={g} onClick={() => void onAnswer(g)}>
                  {g < 3 ? '答错' : `答对(${g})`}
                </button>
              ))}
            </div>
            {feedback && <div className="feedback">{feedback}</div>}
            {/* R23：题目卡片里「关联知识点」图的节点点击 → 走与小图谱同一条跳转路径
                （概念题只连 1 个知识点、综合题连多个，点谁去谁）。 */}
            <QuestionPanel
              knowledgeId={selected.knowledge_id}
              onJump={(id) =>
                api.detail(id).then((d) => {
                  setSelected(d.knowledge)
                  setExpandPath([])
                })
              }
              /* R61：超过预览上限（3 条）时点「查看全部」→ 跳题库。
                 范围不需要单独传：题库的范围就是「当前选中的节点」，而这里
                 `selected` 已经是本节点了（详情页正在读它），所以只切视图。 */
              onOpenLibrary={() => setMode('questions')}
            />
            <CommentPanel
              targetType="knowledge"
              targetId={selected.knowledge_id}
              // 采纳评论建议后滚动到正文编辑器——现在正文本身就是编辑器，
              // 不需要（也没有）「进入编辑态」这一步。
              onAdopt={() => focusEditor()}
            />
            {showHistory && (
              <RevisionPanel
                knowledgeId={selected.knowledge_id}
                onRestored={() => void reload()}
              />
            )}
          </>
        )}
      </main>
      )}
      {/* R62 删除确认弹窗。
          预检结果先渲染成「将发生什么」，用户点确认才真删——删除不可逆，
          而它的核心副作用（子节点上提到祖父）不看名单根本无法预判。
          不用 window.confirm：承载不了这份信息量，也没法被自动化断言。

          ⚠️ 只有 dry_run **返回之后**才挂出 `delete-dialog`：契约约定
          「弹窗出现即代表预检已返回」，所以预检期间不能先渲染一个空壳弹窗，
          否则选择器拿到根节点时 `delete-impact` 还没渲染出来。

          点遮罩 = 点取消：预检没写库，关掉就是什么都没发生。 */}
      {del && del.phase !== 'precheck' && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/55 p-4"
          data-testid="delete-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={t('delete.title')}
          onClick={(e) => {
            // 只在点遮罩本体时关闭；点弹窗内部冒泡上来的不算
            if (e.target === e.currentTarget && !delBusy) cancelDelete()
          }}
        >
          <div className="flex w-full max-w-lg flex-col gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--background)] p-4 shadow-xl">
            <div className="text-sm font-semibold">
              {t('delete.title')}：{del.title}
            </div>
            <div className="flex flex-col gap-2 text-sm">
              {/* 影响面：N = 子节点数，M = 关系数。两个阿拉伯数字都必须出现在
                  同一个元素的 textContent 里（验证契约要求），所以即使为 0
                  也走带数字的模板，另用一行补充说明「无影响」。 */}
              <div data-testid="delete-impact">
                {t('delete.impact', {
                  n: String(delChildCount),
                  m: String(delRelationCount),
                })}
              </div>
              {delChildCount === 0 && delRelationCount === 0 && (
                <div className="text-[var(--fg-muted)]">{t('delete.impactNone')}</div>
              )}
              {delChildCount > 0 && (
                <>
                  <div className="text-[var(--fg-muted)]">
                    {t(del.parentId === null ? 'delete.childrenRoot' : 'delete.childrenTitle', {
                      n: String(delChildCount),
                    })}
                  </div>
                  <ul
                    className="max-h-48 list-disc overflow-auto pl-5 text-xs text-[var(--fg-muted)]"
                    data-testid="delete-children"
                  >
                    {delChildren.map((c) => (
                      <li key={c.id}>{c.title}</li>
                    ))}
                  </ul>
                </>
              )}
              {delRelationCount > 0 && (
                <div className="text-[var(--fg-muted)]">{t('delete.relationsHint')}</div>
              )}
              {delQuestionTotal > 0 && delQuestionReassign && (
                <div
                  className="mt-2 rounded border border-[var(--border)] bg-[var(--muted-soft, rgba(0,0,0,0.04))] p-2 text-xs"
                  data-testid="delete-question-reassign"
                >
                  {t('delete.questionReassign', {
                    n: String(delQuestionTotal),
                    relinked: String(delQuestionReassign.relinked.length),
                    unlinked: String(delQuestionReassign.unlinked.length),
                    edgeRemoved: String(delQuestionReassign.edge_removed.length),
                  })}
                </div>
              )}
              <div className="text-xs text-[var(--fg-dim)]">{t('delete.confirmHint')}</div>
              {del.error && <div className="error">{del.error}</div>}
            </div>
            <div className="mt-2 flex justify-end gap-2">
              <button data-testid="delete-cancel" onClick={cancelDelete} disabled={delBusy}>
                {t('delete.cancel')}
              </button>
              <button
                className="border-[var(--destructive)] bg-[var(--destructive)] text-white hover:brightness-110"
                data-testid="delete-confirm"
                onClick={() => void confirmDelete()}
                disabled={delBusy}
              >
                {delBusy ? t('delete.deleting') : t('delete.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* R50 右侧对话助手：可与任意视图同屏，模型经工具读写图谱。 */}
      <ChatPanel
        collapsed={chatCollapsed}
        onToggle={() => setChatCollapsed((v) => !v)}
        selectedId={selected?.knowledge_id ?? null}
        onJump={(id) => {
          void api.detail(id).then((d) => {
            setSelected(d.knowledge)
            setExpandPath([])
          })
        }}
      />
    </div>
  )
}
