// 知识点编辑器（模块1/3）：标题 + 内容（Markdown）内联编辑。
// 保存走 PATCH /api/knowledge/:id，后端自动累加 edit_count（隐式审核标记）。

import { useEffect, useRef, useState } from 'react'
import type { Knowledge, Tag } from '@atomkgraph/shared'
import { api, uploadImage } from '../api.js'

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
  const [tagIds, setTagIds] = useState<string[]>(knowledge.tag_ids)
  const [allTags, setAllTags] = useState<Tag[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    void api.tagList().then(setAllTags).catch(() => setAllTags([]))
  }, [])

  /** 上传图片并在光标处插入 Markdown 图片语法。 */
  const onPickImage = async (file: File) => {
    setUploading(true)
    setErr(null)
    try {
      const { url } = await uploadImage(file)
      const ta = textareaRef.current
      const alt = file.name.replace(/\.[^.]+$/, '')
      const md = `![${alt}](${url})`
      if (ta) {
        const start = ta.selectionStart ?? content.length
        const end = ta.selectionEnd ?? content.length
        const next = content.slice(0, start) + md + content.slice(end)
        setContent(next)
        // 光标移到插入内容之后
        requestAnimationFrame(() => {
          ta.focus()
          const pos = start + md.length
          ta.setSelectionRange(pos, pos)
        })
      } else {
        setContent((c) => c + '\n' + md)
      }
    } catch (e) {
      setErr('图片上传失败：' + (e as Error).message)
    } finally {
      setUploading(false)
    }
  }

  const toggleTag = (id: string) => {
    setTagIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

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
        tag_ids: tagIds,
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

      <label className="editor-label">标签</label>
      {allTags.length === 0 ? (
        <div className="editor-hint">暂无标签，可先在「标签」视图中创建</div>
      ) : (
        <div className="tag-picker">
          {allTags.map((tg) => (
            <label key={tg.tag_id} className={`tag-chip${tagIds.includes(tg.tag_id) ? ' on' : ''}`}>
              <input
                type="checkbox"
                checked={tagIds.includes(tg.tag_id)}
                onChange={() => toggleTag(tg.tag_id)}
                disabled={busy}
              />
              #{tg.name}
            </label>
          ))}
        </div>
      )}

      <div className="editor-label-row">
        <label className="editor-label">内容（Markdown，支持公式/图片）</label>
        <button
          type="button"
          className="img-insert-btn"
          onClick={() => fileRef.current?.click()}
          disabled={busy || uploading}
        >
          {uploading ? '上传中…' : '插入图片'}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void onPickImage(f)
            e.target.value = ''
          }}
        />
      </div>
      <textarea
        ref={textareaRef}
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
