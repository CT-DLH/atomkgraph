// Phase 1 Web 视图：知识树 + 详情/答题侧栏（列表/树视图是 Phase 1 要求，图谱留 Phase 2）

import { useCallback, useEffect, useState } from 'react'
import { api, type TreeNode } from './api.js'
import { MarkdownView } from './components/MarkdownView.js'
import { ImportPanel } from './components/ImportPanel.js'
import { GraphView } from './components/GraphView.js'
import { QuestionPanel } from './components/QuestionPanel.js'
import { KnowledgeEditor } from './components/KnowledgeEditor.js'
import { Dashboard } from './components/Dashboard.js'
import { ReviewPanel } from './components/ReviewPanel.js'
import { TagPanel } from './components/TagPanel.js'
import { RevisionPanel } from './components/RevisionPanel.js'
import { PathFinder } from './components/PathFinder.js'
import { applyTheme, getInitialTheme, type Theme } from './theme.js'
import { getLang, setLang, translate, type Lang } from './i18n.js'
import type { Knowledge, Tag } from '@atomkgraph/shared'

/** UI 状态持久化：刷新后保留视图/选中/模式。 */
const UI_KEY = 'akg-ui-state'
interface UiState {
  mode?: 'tree' | 'graph' | 'dashboard' | 'review' | 'tags' | 'path'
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

/** 递归渲染树节点，可展开/收起。 */
function TreeNodeView({
  node,
  selectedId,
  onSelect,
  depth,
}: {
  node: TreeNode
  selectedId: string | null
  onSelect: (k: Knowledge) => void
  depth: number
}) {
  const [open, setOpen] = useState(depth < 2)
  const hasChildren = node.children.length > 0
  const isSelected = selectedId === node.knowledge.knowledge_id

  // 若选中节点在本子树内，自动展开路径（刷新后能看到高亮项）
  useEffect(() => {
    if (!selectedId || !hasChildren) return
    const contains = (n: TreeNode): boolean =>
      n.knowledge.knowledge_id === selectedId || n.children.some(contains)
    if (node.children.some(contains)) setOpen(true)
  }, [selectedId, node, hasChildren])

  return (
    <div className="node">
      <div
        className={`node-row${isSelected ? ' selected' : ''}`}
        style={{ paddingLeft: depth * 16 + 8 }}
      >
        <button
          className="caret"
          onClick={(e) => {
            e.stopPropagation()
            setOpen((v) => !v)
          }}
          disabled={!hasChildren}
          aria-label={open ? '收起' : '展开'}
        >
          {hasChildren ? (open ? '▾' : '▸') : '·'}
        </button>
        <span className="title" onClick={() => onSelect(node.knowledge)}>
          {node.knowledge.title}
        </span>
        {node.knowledge.edit_count === 0 && <span className="badge">未审</span>}
      </div>
      {open &&
        node.children.map((c) => (
          <TreeNodeView
            key={c.knowledge.knowledge_id}
            node={c}
            selectedId={selectedId}
            onSelect={onSelect}
            depth={depth + 1}
          />
        ))}
    </div>
  )
}

export function App() {
  const [tree, setTree] = useState<TreeNode[]>([])
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Knowledge | null>(null)
  const [progress, setProgress] = useState<Record<string, number>>({})
  const [newTitle, setNewTitle] = useState('')
  const [feedback, setFeedback] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(() => loadUi().showImport ?? false)
  const [mode, setMode] = useState<'tree' | 'graph' | 'dashboard' | 'review' | 'tags' | 'path'>(() => loadUi().mode ?? 'tree')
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
      <aside className="sidebar">
        <div className="sidebar-header">
          <h1>{t('app.title')}</h1>
          <div className="header-btns">
            <button className="theme-toggle" onClick={toggleLang} title="Language">
              {lang === 'zh' ? 'EN' : '中'}
            </button>
            <button
              className="theme-toggle"
              onClick={() => setTheme((tt) => (tt === 'dark' ? 'light' : 'dark'))}
              title={t('theme.toggle')}
            >
              {theme === 'dark' ? t('theme.toLight') : t('theme.toDark')}
            </button>
          </div>
        </div>
        <div className="create-row">
          <button onClick={() => setMode('tree')} disabled={mode === 'tree'}>
            {t('view.tree')}
          </button>
          <button onClick={() => setMode('graph')} disabled={mode === 'graph'}>
            {t('view.graph')}
          </button>
          <button onClick={() => setMode('dashboard')} disabled={mode === 'dashboard'}>
            {t('view.dashboard')}
          </button>
          <button onClick={() => setMode('review')} disabled={mode === 'review'}>
            {t('view.review')}
          </button>
          <button onClick={() => setMode('tags')} disabled={mode === 'tags'}>
            {t('view.tags')}
          </button>
          <button onClick={() => setMode('path')} disabled={mode === 'path'}>
            {t('view.path')}
          </button>
        </div>
        <div className="create-row">
          <input
            value={newTitle}
            placeholder={selected ? `在「${selected.title}」下新建` : '新建顶级知识点'}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void onCreate()}
          />
          <button onClick={() => void onCreate()}>新建</button>
        </div>
        {selected && (
          <button className="link" onClick={() => setSelected(null)}>
            取消选中（回到顶级）
          </button>
        )}
        <div className="create-row">
          <button onClick={() => setShowImport((v) => !v)}>
            {showImport ? '收起导入面板' : '导入 / 对话构建'}
          </button>
        </div>
        {showImport && (
          <ImportPanel
            parentId={selected?.knowledge_id ?? null}
            parentTitle={selected?.title}
            onDone={() => void reload()}
          />
        )}
        {error && <div className="error">{error}</div>}
        <div className="tree">
          {tree.length === 0 && !error && <div className="empty">暂无知识点，先在上方新建一个</div>}
          {tree.map((n) => (
            <TreeNodeView
              key={n.knowledge.knowledge_id}
              node={n}
              selectedId={selected?.knowledge_id ?? null}
              onSelect={(k) => {
                setSelected(k)
                setEditing(false)
                setShowHistory(false)
                setReadMode('read')
              }}
              depth={0}
            />
          ))}
        </div>
      </aside>

      {mode === 'tags' ? (
        <main className="detail">
          <TagPanel />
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
