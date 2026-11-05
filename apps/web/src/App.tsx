// Phase 1 Web 视图：知识树 + 详情/答题侧栏（列表/树视图是 Phase 1 要求，图谱留 Phase 2）

import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api.js'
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
import { applyTheme, getInitialTheme, type Theme } from './theme.js'
import { getLang, setLang, translate, type Lang } from './i18n.js'
import type { Knowledge, KnowledgeVisual, Tag } from '@atomkgraph/shared'
import { cn } from './lib/utils.js'
import { DIFFICULTY_HINT, difficultyLabel } from './lib/difficulty.js'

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
  /** R61 题库视图的预设范围（从知识点详情「查看全部」跳进来时带上）。 */
  questionScope?: string | null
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
 */
function readSession(): { mode?: ViewMode; selectedId?: string | null; questionScope?: string | null } {
  const out: { mode?: ViewMode; selectedId?: string | null; questionScope?: string | null } = {}
  try {
    const q = new URLSearchParams(window.location.search)
    const m = q.get('view')
    const nid = q.get('node')
    // R61：题库视图的范围也走 URL（可分享「数学下的题库」这种链接）
    const qscope = q.get('scope')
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
    if (nid) out.selectedId = nid
    if (qscope) out.questionScope = qscope
    if (m || nid || qscope) {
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

export function App() {
  // 会话恢复快照：URL query 优先，其次 localStorage（组件挂载时只算一次）
  const [session] = useState(() => {
    const url = readSession()
    const ui = loadUi()
    return {
      mode: url.mode ?? ui.mode,
      selectedId: url.selectedId !== undefined ? url.selectedId : (ui.selectedId ?? null),
      questionScope: url.questionScope ?? ui.questionScope ?? null,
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
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => getInitialWidth())
  const [allTags, setAllTags] = useState<Tag[]>([])
  const [graph, setGraph] = useState<Awaited<ReturnType<typeof api.graph>> | null>(null)
  const [theme, setTheme] = useState<Theme>(() => getInitialTheme())
  const [lang, setLangState] = useState<Lang>(() => getLang())
  const [showHistory, setShowHistory] = useState(() => loadUi().showHistory ?? false)
  const [showTagLayer, setShowTagLayer] = useState(() => loadUi().showTagLayer ?? false)
  const [readMode, setReadMode] = useState<'read' | 'cloze' | 'flip'>(() => loadUi().readMode ?? 'read')
  /**
   * R61：题库视图的预设范围。从知识点详情「查看全部」跳进来时带上，
   * 让用户过去就能看到该知识点的题（而不是再手选一次范围）。
   *
   * ⚠️ **刻意不持久化到 localStorage**（只进 URL）：它是「这次要去看哪个范围」
   * 的导航意图，不是长期偏好。持久化的后果是——用户上次从「泰勒展开」跳过去，
   * 之后每次点侧栏「题库」都落在「泰勒展开」的范围里，看起来像筛选坏了。
   * 只走 URL 则「刷新/分享保持范围」和「重新进入回到全部」两者兼得。
   */
  const [questionScope, setQuestionScope] = useState<string | null>(() => session.questionScope ?? null)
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
      // 刻意**不**存 questionScope（见它的声明处：那是导航意图，不是偏好）
    })
  }, [mode, selected, readMode, showTagLayer, showHistory, showImport, chatCollapsed])

  // 把当前视图与节点同步到 URL（replace，不污染历史）：
  // 刷新 / 收藏 / 分享链接都能直接回到同一节点与视图。
  useEffect(() => {
    try {
      const q = new URLSearchParams()
      if (mode !== 'tree') q.set('view', mode)
      if (selected) q.set('node', selected.knowledge_id)
      // R61：题库视图的范围也进 URL（「数学下的题库」这种链接可直接分享/收藏）
      if (mode === 'questions' && questionScope) q.set('scope', questionScope)
      const s = q.toString()
      window.history.replaceState(null, '', window.location.pathname + (s ? `?${s}` : ''))
    } catch {
      /* ignore */
    }
  }, [mode, selected?.knowledge_id, questionScope])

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

  const persist = useCallback(
    async (patch: Parameters<typeof api.updateKnowledge>[1]) => {
      if (!selected) return
      const id = selected.knowledge_id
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

  return (
    <div className="app">
      <Sidebar
        mode={mode}
        setMode={(m) => {
          // R61：从**侧栏**点「题库」= 我想看整个题库，所以清掉上次从详情页带过来的范围。
          // 不清的话，用户上次从「泰勒展开」跳过去，之后每次点侧栏都落在那个节点的范围里，
          // 看起来像筛选坏了。带范围的跳转走「查看全部」按钮（它显式 setQuestionScope）。
          if (m === 'questions') setQuestionScope(null)
          setMode(m)
        }}
        tree={tree}
        selected={selected}
        expandPath={expandPath}
        onSelect={(k) => {
          // R61-P3 三态：题库视图里点树 = **改范围**（留在题库）；
          // 其它视图点树 = 打开这个节点读讲解。判据只能是当前视图——
          // 侧栏是全局导航，两种意图都得支持，一律切走或一律留下都错。
          setExpandPath([])
          if (mode === 'questions') {
            setQuestionScope(k.knowledge_id)
            return
          }
          setShowHistory(false)
          setReadMode('read')
          // 侧栏树是导航瘦身版，节点里没有 content。直接 setSelected(树对象)
          // 会让正文编辑器的失焦判据（`md === selected.content`）落空，
          // 一次失焦就把 '' 存进库覆盖真实正文——所以这里必须走 detail。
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
          />
        </main>
      ) : mode === 'dashboard' ? (
        <main className="detail">
          <Dashboard />
        </main>
      ) : mode === 'questions' ? (
        /* R61 题库：完整题目的独立视图（知识点详情页只显示前 3 条）。
           R61-P3：范围改由侧栏持有，所以这里**不再**用 `key` 强制重挂载——
           原先 key 绑 questionScope 是为了绕开「组件内部 useState(initialScope)
           不随 prop 更新」；范围变成受控 prop 后那个问题不存在了，而重挂载
           反而会把筛选条件、翻页位置、滚动一起丢掉。 */
        <main className="detail questions-main">
          <QuestionLibrary
            scope={questionScope ?? 'all'}
            onScopeChange={setQuestionScope}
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
          <div className="placeholder">从左侧选择一个知识点查看详情</div>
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
              /* R61：超过预览上限（3 条）时点「查看全部」→ 跳题库并**预设范围为本节点**，
                 不让用户过去再手选一次。 */
              onOpenLibrary={(id) => {
                setQuestionScope(id)
                setMode('questions')
              }}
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
