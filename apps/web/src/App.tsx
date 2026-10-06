// Phase 1 Web 视图：知识树 + 详情/答题侧栏（列表/树视图是 Phase 1 要求，图谱留 Phase 2）

import { useCallback, useEffect, useState } from 'react'
import { api, type TreeNode } from './api.js'
import { MarkdownView } from './components/MarkdownView.js'
import {
  Sidebar,
  getInitialCollapsed,
  getInitialWidth,
  type ViewMode,
  type OrphanItem,
} from './components/Sidebar.js'
import { GraphView } from './components/GraphView.js'
import { QuestionPanel } from './components/QuestionPanel.js'
import { KnowledgeEditor } from './components/KnowledgeEditor.js'
import { Dashboard } from './components/Dashboard.js'
import { ReviewPanel } from './components/ReviewPanel.js'
import { TagPanel } from './components/TagPanel.js'
import { RevisionPanel } from './components/RevisionPanel.js'
import { PathFinder } from './components/PathFinder.js'
import { DraftPanel } from './components/DraftPanel.js'
import { CommentPanel } from './components/CommentPanel.js'
import { SettingsPanel } from './components/SettingsPanel.js'
import { applyTheme, getInitialTheme, type Theme } from './theme.js'
import { getLang, setLang, translate, type Lang } from './i18n.js'
import type { Knowledge, Tag } from '@atomkgraph/shared'

/** UI 状态持久化：刷新后保留视图/选中/模式。 */
const UI_KEY = 'akg-ui-state'
interface UiState {
  mode?: 'tree' | 'graph' | 'dashboard' | 'review' | 'tags' | 'path' | 'drafts' | 'settings'
  selectedId?: string | null
  readMode?: 'read' | 'cloze' | 'flip'
  showTagLayer?: boolean
  showHistory?: boolean
  showImport?: boolean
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
function readSession(): { mode?: ViewMode; selectedId?: string | null } {
  const out: { mode?: ViewMode; selectedId?: string | null } = {}
  try {
    const q = new URLSearchParams(window.location.search)
    const m = q.get('view')
    const nid = q.get('node')
    const MODES = ['tree', 'graph', 'dashboard', 'review', 'tags', 'path', 'drafts', 'settings']
    if (m && MODES.includes(m)) out.mode = m as ViewMode
    if (nid) out.selectedId = nid
    if (m || nid) {
      q.delete('view')
      q.delete('node')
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

/** 递归在树里按 id 找知识点（返回「命中节点到根」的祖先链，用于自动展开侧栏）。 */
function findInTree(
  nodes: TreeNode[],
  id: string,
  path: TreeNode[] = [],
): { knowledge: Knowledge; path: string[] } | null {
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
    }
  })
  const [tree, setTree] = useState<TreeNode[]>([])
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Knowledge | null>(null)
  const [progress, setProgress] = useState<Record<string, number>>({})
  const [newTitle, setNewTitle] = useState('')
  /**
   * R10 渐进式建树：新建意图。默认 `orphan` —— 录入零结构负担，
   * 「先记下，归属稍后再定」比「先想清楚挂哪儿」更贴近真实学习节奏。
   */
  const [createAs, setCreateAs] = useState<'orphan' | 'child'>('orphan')
  /** 未归档的孤立知识点（R10「未归档岛」）。 */
  const [orphans, setOrphans] = useState<OrphanItem[]>([])
  const [feedback, setFeedback] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(() => loadUi().showImport ?? false)
  const [mode, setMode] = useState<ViewMode>(() => session.mode ?? 'tree')
  const [collapsed, setCollapsed] = useState<boolean>(() => getInitialCollapsed())
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => getInitialWidth())
  const [allTags, setAllTags] = useState<Tag[]>([])
  const [graph, setGraph] = useState<Awaited<ReturnType<typeof api.graph>> | null>(null)
  const [theme, setTheme] = useState<Theme>(() => getInitialTheme())
  const [lang, setLangState] = useState<Lang>(() => getLang())
  const [editing, setEditing] = useState(false)
  const [showHistory, setShowHistory] = useState(() => loadUi().showHistory ?? false)
  const [showTagLayer, setShowTagLayer] = useState(() => loadUi().showTagLayer ?? false)
  const [readMode, setReadMode] = useState<'read' | 'cloze' | 'flip'>(() => loadUi().readMode ?? 'read')
  // 会话恢复时需要自动展开的祖先路径（否则节点在折叠的分支里，用户看不到选中态）
  const [expandPath, setExpandPath] = useState<string[]>([])
  // 待恢复的节点 id 与「恢复流程是否已结束」——等树加载完再真正选中（见下方 effect）
  const [pendingRestore, setPendingRestore] = useState<string | null>(null)
  const [restoreDone, setRestoreDone] = useState(false)
  const t = (key: string, params?: Record<string, string>) => translate(lang, key, params)

  const toggleLang = () => {
    const next: Lang = lang === 'zh' ? 'en' : 'zh'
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
        api.tree(),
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
    })
  }, [mode, selected, readMode, showTagLayer, showHistory, showImport])

  // 把当前视图与节点同步到 URL（replace，不污染历史）：
  // 刷新 / 收藏 / 分享链接都能直接回到同一节点与视图。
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
   * - 命中 → 选中 + 记下祖先展开路径 + 用 detail 换最新 content（失败则用树里的兜底）
   * - 未命中（已被软删）→ 用 detail 兜底试一次；仍失败则清空记录，避免每次启动白跑请求
   * - 恢复前用户已手动选过节点 → 直接放弃恢复，不抢用户操作
   */
  useEffect(() => {
    if (restoreDone || !pendingRestore || tree.length === 0) return
    setRestoreDone(true)
    if (selected) return // 用户抢先操作了，尊重用户
    const sid = pendingRestore
    const hit = findInTree(tree, sid)
    if (hit) {
      setSelected(hit.knowledge)
      setExpandPath(hit.path)
      void api.detail(sid).then((d) => setSelected(d.knowledge)).catch(() => undefined)
      return
    }
    void api
      .detail(sid)
      .then((d) => setSelected(d.knowledge))
      .catch(() => {
        const prev = loadUi()
        saveUi({ ...prev, selectedId: null })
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

  const onCreate = async () => {
    const title = newTitle.trim()
    if (!title) return
    try {
      // R10 两种录入意图：
      // - orphan：不传 parent_id 且标记 is_orphan → 落在「未归档岛」
      // - child ：挂在当前选中节点下（未选中则作为顶级根）
      const asOrphan = createAs === 'orphan'
      await api.create({
        title,
        parent_id: asOrphan ? null : (selected?.knowledge_id ?? null),
        is_orphan: asOrphan,
      })
      setNewTitle('')
      await reload()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  /**
   * R10「挂接即升级」：把未归档知识点挂到当前选中节点下。
   * 后端 update 在收到 parent_id 时自动清除 is_orphan，位置保持不变。
   */
  const onAdoptOrphan = async (id: string) => {
    if (!selected) return
    try {
      await api.updateKnowledge(id, { parent_id: selected.knowledge_id })
      await reload()
    } catch (e) {
      setError((e as Error).message)
    }
  }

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
        setMode={setMode}
        tree={tree}
        selected={selected}
        expandPath={expandPath}
        onSelect={(k) => {
          setSelected(k)
          setExpandPath([])
          setEditing(false)
          setShowHistory(false)
          setReadMode('read')
        }}
        newTitle={newTitle}
        setNewTitle={setNewTitle}
        onCreate={() => void onCreate()}
        createAs={createAs}
        setCreateAs={setCreateAs}
        orphans={orphans}
        onAdoptOrphan={(id) => void onAdoptOrphan(id)}
        onReload={() => void reload()}
        onDeselect={() => setSelected(null)}
        showImport={showImport}
        setShowImport={setShowImport}
        error={error}
        theme={theme}
        toggleTheme={() => setTheme((tt) => (tt === 'dark' ? 'light' : 'dark'))}
        lang={lang}
        toggleLang={toggleLang}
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
      ) : mode === 'drafts' ? (
        <main className="detail">
          <DraftPanel onImported={() => void reload()} />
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
      ) : mode === 'settings' ? (
        <main className="detail">
          <SettingsPanel />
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
              <h2>{selected.title}</h2>
              {!editing && (
                <button className="edit-btn" onClick={() => setEditing(true)}>
                  编辑
                </button>
              )}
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
              <span>难度：{selected.difficulty}</span>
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
            {editing ? (
              <KnowledgeEditor
                knowledge={selected}
                onSaved={(k) => {
                  setSelected(k)
                  setEditing(false)
                  void reload()
                }}
                onCancel={() => setEditing(false)}
              />
            ) : selected.content ? (
              <MarkdownView content={selected.content} mode={readMode} />
            ) : (
              <div className="content">（暂无讲解内容）</div>
            )}
            <div className="answer-row">
              <span>记录一次答题：</span>
              {[0, 3, 4, 5].map((g) => (
                <button key={g} onClick={() => void onAnswer(g)}>
                  {g < 3 ? '答错' : `答对(${g})`}
                </button>
              ))}
            </div>
            {feedback && <div className="feedback">{feedback}</div>}
            <QuestionPanel knowledgeId={selected.knowledge_id} />
            <CommentPanel
              targetType="knowledge"
              targetId={selected.knowledge_id}
              onAdopt={() => setEditing(true)}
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
    </div>
  )
}
