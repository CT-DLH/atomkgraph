// Phase 1 Web 视图：知识树 + 详情/答题侧栏（列表/树视图是 Phase 1 要求，图谱留 Phase 2）

import { useCallback, useEffect, useState } from 'react'
import { api, type TreeNode } from './api.js'
import { MarkdownView } from './components/MarkdownView.js'
import { Sidebar, getInitialCollapsed, getInitialWidth, type ViewMode } from './components/Sidebar.js'
import { GraphView } from './components/GraphView.js'
import { QuestionPanel } from './components/QuestionPanel.js'
import { KnowledgeEditor } from './components/KnowledgeEditor.js'
import { Dashboard } from './components/Dashboard.js'
import { ReviewPanel } from './components/ReviewPanel.js'
import { TagPanel } from './components/TagPanel.js'
import { RevisionPanel } from './components/RevisionPanel.js'
import { PathFinder } from './components/PathFinder.js'
import { DraftPanel } from './components/DraftPanel.js'
import { applyTheme, getInitialTheme, type Theme } from './theme.js'
import { getLang, setLang, translate, type Lang } from './i18n.js'
import type { Knowledge, Tag } from '@atomkgraph/shared'

/** UI 状态持久化：刷新后保留视图/选中/模式。 */
const UI_KEY = 'akg-ui-state'
interface UiState {
  mode?: 'tree' | 'graph' | 'dashboard' | 'review' | 'tags' | 'path' | 'drafts'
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

export function App() {
  const [tree, setTree] = useState<TreeNode[]>([])
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Knowledge | null>(null)
  const [progress, setProgress] = useState<Record<string, number>>({})
  const [newTitle, setNewTitle] = useState('')
  const [feedback, setFeedback] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(() => loadUi().showImport ?? false)
  const [mode, setMode] = useState<ViewMode>(() => loadUi().mode ?? 'tree')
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
      const [t, p, tg] = await Promise.all([api.tree(), api.progress(), api.tagList()])
      setTree(t)
      setProgress(p)
      setAllTags(tg)
      setError(null)
    } catch (e) {
      setError((e as Error).message + '（后端是否已启动？pnpm --filter @atomkgraph/server dev）')
    }
  }, [])

  useEffect(() => {
    applyTheme(theme)
  }, [theme])

  // UI 状态持久化：上述状态变化时写入 localStorage
  useEffect(() => {
    saveUi({
      mode,
      selectedId: selected?.knowledge_id ?? null,
      readMode,
      showTagLayer,
      showHistory,
      showImport,
    })
  }, [mode, selected, readMode, showTagLayer, showHistory, showImport])

  useEffect(() => {
    void reload()
  }, [reload])

  // 首次加载树后，恢复上次选中的知识点
  useEffect(() => {
    if (selected || tree.length === 0) return
    const sid = loadUi().selectedId
    if (!sid) return
    const find = (nodes: TreeNode[]): Knowledge | null => {
      for (const n of nodes) {
        if (n.knowledge.knowledge_id === sid) return n.knowledge
        const c = find(n.children)
        if (c) return c
      }
      return null
    }
    const k = find(tree)
    if (k) {
      // 用 detail 取最新数据（树里的可能不含最新 content）
      void api.detail(sid).then((d) => setSelected(d.knowledge)).catch(() => setSelected(k))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree])

  // 进入图谱视图时加载图谱数据（showTagLayer 控制是否叠加标签虚拟节点）
  useEffect(() => {
    if (mode !== 'graph') return
    void api.graph(showTagLayer).then(setGraph).catch((e) => setError((e as Error).message))
  }, [mode, showTagLayer])

  const onCreate = async () => {
    const title = newTitle.trim()
    if (!title) return
    try {
      await api.create({ title, parent_id: selected?.knowledge_id ?? null })
      setNewTitle('')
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
        onSelect={(k) => {
          setSelected(k)
          setEditing(false)
          setShowHistory(false)
          setReadMode('read')
        }}
        newTitle={newTitle}
        setNewTitle={setNewTitle}
        onCreate={() => void onCreate()}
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
