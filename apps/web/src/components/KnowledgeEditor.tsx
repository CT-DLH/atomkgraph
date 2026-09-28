// 知识点编辑器（模块1/3）：标题 + 内容（Markdown）内联编辑。
// 保存走 PATCH /api/knowledge/:id，后端自动累加 edit_count（隐式审核标记）。
// UI 使用 shadcn/ui + Tailwind（R2 迁移）。

import { useEffect, useRef, useState } from 'react'
import { ImagePlus } from 'lucide-react'
import type { Knowledge, Tag } from '@atomkgraph/shared'
import { api, uploadImage } from '../api.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'
import { Textarea } from './ui/textarea.js'
import { cn } from '../lib/utils.js'

const TYPES = ['mechanism', 'derivation', 'fact', 'argument', 'skill']
const LABEL = 'text-xs text-muted-foreground'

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
    <div className="flex flex-col gap-2">
      <label className={LABEL}>标题</label>
      <Input className="h-8" value={title} onChange={(e) => setTitle(e.target.value)} disabled={busy} />

      <div className="flex flex-wrap gap-3">
        <div>
          <label className={LABEL}>类型</label>
          <select
            className="h-8 rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
            value={type}
            onChange={(e) => setType(e.target.value as never)}
            disabled
          >
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={LABEL}>难度</label>
          <Input
            type="number"
            min={1}
            max={5}
            className="h-8 w-20"
            value={difficulty}
            onChange={(e) => setDifficulty(Number(e.target.value))}
            disabled={busy}
          />
        </div>
        <div>
          <label className={LABEL}>权重</label>
          <Input
            type="number"
            step={0.1}
            min={0}
            className="h-8 w-20"
            value={weight}
            onChange={(e) => setWeight(Number(e.target.value))}
            disabled={busy}
          />
        </div>
      </div>

      <label className={LABEL}>标签</label>
      {allTags.length === 0 ? (
        <div className="text-xs text-muted-foreground">暂无标签，可先在「标签」视图中创建</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {allTags.map((tg) => {
            const on = tagIds.includes(tg.tag_id)
            return (
              <label
                key={tg.tag_id}
                className={cn(
                  'flex cursor-pointer items-center gap-1 rounded-full border border-input px-2 py-0.5 text-xs',
                  on && 'border-primary bg-primary/10',
                )}
              >
                <input
                  type="checkbox"
                  checked={on}
                  onChange={() => toggleTag(tg.tag_id)}
                  disabled={busy}
                />
                #{tg.name}
              </label>
            )
          })}
        </div>
      )}

      <div className="flex items-center gap-2">
        <label className={cn(LABEL, 'flex-1')}>内容（Markdown，支持公式/图片）</label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7"
          onClick={() => fileRef.current?.click()}
          disabled={busy || uploading}
        >
          <ImagePlus className="mr-1 h-3.5 w-3.5" />
          {uploading ? '上传中…' : '插入图片'}
        </Button>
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
      <Textarea
        ref={textareaRef}
        className="min-h-[240px] resize-y font-mono text-sm"
        value={content}
        onChange={(e) => setContent(e.target.value)}
        rows={12}
        disabled={busy}
      />

      {err && <div className="text-sm text-destructive">{err}</div>}
      <div className="flex justify-end gap-2">
        <Button size="sm" onClick={() => void save()} disabled={busy}>
          {busy ? '保存中…' : '保存'}
        </Button>
        <Button size="sm" variant="outline" onClick={onCancel} disabled={busy}>
          取消
        </Button>
      </div>
    </div>
  )
}
