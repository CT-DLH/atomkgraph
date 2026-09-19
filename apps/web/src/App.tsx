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
import { applyTheme, getInitialTheme, type Theme } from './theme.js'
import { getLang, setLang, translate, type Lang } from './i18n.js'
import type { Knowledge } from '@atomkgraph/shared'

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
  const [showImport, setShowImport] = useState(false)
  const [mode, setMode] = useState<'tree' | 'graph' | 'dashboard' | 'review'>('tree')
  const [graph, setGraph] = useState<Awaited<ReturnType<typeof api.graph>> | null>(null)
  const [theme, setTheme] = useState<Theme>(() => getInitialTheme())
  const [lang, setLangState] = useState<Lang>(() => getLang())
  const [editing, setEditing] = useState(false)
  const t = (key: string, params?: Record<string, string>) => translate(lang, key, params)

  const toggleLang = () => {
    const next: Lang = lang === 'zh' ? 'en' : 'zh'
    setLang(next)
    setLangState(next)
  }

  const reload = useCallback(async () => {
    try {
      const [t, p] = await Promise.all([api.tree(), api.progress()])
      setTree(t)
      setProgress(p)
      setError(null)
    } catch (e) {
      setError((e as Error).message + '（后端是否已启动？pnpm --filter @atomkgraph/server dev）')
    }
  }, [])

  useEffect(() => {
    applyTheme(theme)
  }, [theme])

  useEffect(() => {
    void reload()
  }, [reload])

  // 进入图谱视图时加载图谱数据
  useEffect(() => {
    if (mode !== 'graph') return
    void api.graph().then(setGraph).catch((e) => setError((e as Error).message))
  }, [mode])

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
              }}
              depth={0}
            />
          ))}
        </div>
      </aside>

      {mode === 'review' ? (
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
          {graph ? (
            <GraphView
              data={graph}
              onSelect={(id) => {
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
            </div>
            <div className="meta">
              <span>类型：{selected.knowledge_type}</span>
              <span>难度：{selected.difficulty}</span>
              <span>编辑次数：{selected.edit_count}</span>
              <span>聚合掌握度：{progress[selected.knowledge_id] ?? 0}</span>
            </div>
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
              <MarkdownView content={selected.content} />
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
          </>
        )}
      </main>
      )}
    </div>
  )
}
