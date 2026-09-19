// 知识点编辑器（模块1/3）：标题 + 内容（Markdown）内联编辑。
// 保存走 PATCH /api/knowledge/:id，后端自动累加 edit_count（隐式审核标记）。

import { useState } from 'react'
import type { Knowledge } from '@atomkgraph/shared'
import { api } from '../api.js'

const TYPES = ['mechanism', 'derivation', 'fact', 'argument', 'skill']

export function KnowledgeEditor({
  knowledge,
  onSaved,
  onCancel,
}: {
  knowledge: Knowledge
  onSaved: (k: Knowledge) => void
  onCancel: () => void
}) {
  const [title, setTitle] = useState(knowledge.title)
  const [content, setContent] = useState(knowledge.content)
  const [type, setType] = useState(knowledge.knowledge_type)
  const [difficulty, setDifficulty] = useState(knowledge.difficulty)
  const [weight, setWeight] = useState(knowledge.weight)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const save = async () => {
    if (!title.trim()) {
      setErr('标题不能为空')
      return
    }
    setBusy(true)
    setErr(null)
    try {
      const updated = await api.updateKnowledge(knowledge.knowledge_id, {
        title: title.trim(),
        content,
        difficulty,
        weight,
      })
      onSaved(updated)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="editor">
      <label className="editor-label">标题</label>
      <input className="editor-input" value={title} onChange={(e) => setTitle(e.target.value)} disabled={busy} />

      <div className="editor-row">
        <div>
          <label className="editor-label">类型</label>
          <select value={type} onChange={(e) => setType(e.target.value as never)} disabled>
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="editor-label">难度</label>
          <input
            type="number"
            min={1}
            max={5}
            value={difficulty}
            onChange={(e) => setDifficulty(Number(e.target.value))}
            disabled={busy}
          />
        </div>
        <div>
          <label className="editor-label">权重</label>
          <input
            type="number"
            step={0.1}
            min={0}
            value={weight}
            onChange={(e) => setWeight(Number(e.target.value))}
            disabled={busy}
          />
        </div>
      </div>

      <label className="editor-label">内容（Markdown，支持公式）</label>
      <textarea
        className="editor-textarea"
        value={content}
        onChange={(e) => setContent(e.target.value)}
        rows={12}
        disabled={busy}
      />

      {err && <div className="error">{err}</div>}
      <div className="editor-actions">
        <button onClick={() => void save()} disabled={busy}>
          {busy ? '保存中…' : '保存'}
        </button>
        <button onClick={onCancel} disabled={busy}>
          取消
        </button>
      </div>
    </div>
  )
}
