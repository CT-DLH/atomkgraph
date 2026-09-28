// 导入/对话构建面板（计划书模块1：对话式知识构建引擎）
// 贴入 Markdown/主题文本 → 调 /api/import → 后端 AI 拆解为原子知识点树并入库。
// UI 使用 shadcn/ui + Tailwind（R2 迁移）。

import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { api } from '../api.js'
import { Button } from './ui/button.js'
import { Textarea } from './ui/textarea.js'
import { cn } from '../lib/utils.js'

/** 导入面板：文本域 + 导入按钮 + 结果反馈。parentId 为空则建为顶级。 */
export function ImportPanel({
  parentId,
  parentTitle,
  onDone,
}: {
  parentId: string | null
  parentTitle?: string
  onDone: () => void
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [isError, setIsError] = useState(false)

  const onImport = async () => {
    const body = text.trim()
    if (!body) return
    setBusy(true)
    setMsg(null)
    setIsError(false)
    try {
      const r = await api.importKnowledge({ text: body, parent_id: parentId })
      setMsg(`导入成功：新建 ${r.created} 个知识点（拆解 ${r.totalNodes} 个节点）`)
      setText('')
      onDone()
    } catch (e) {
      setIsError(true)
      setMsg((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mb-2 flex flex-col gap-1.5 rounded-md border border-input p-2">
      <div className="text-xs text-muted-foreground">
        {parentId ? `导入到「${parentTitle ?? parentId}」下` : '导入为顶级知识点'}
      </div>
      <Textarea
        className="min-h-[120px] resize-y font-mono text-xs"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="粘贴 Markdown / 教材文本，AI 将自动拆解为原子知识点树…"
        rows={6}
        disabled={busy}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" className="h-7" onClick={() => void onImport()} disabled={busy || !text.trim()}>
          {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
          {busy ? '拆解导入中…' : '导入拆解'}
        </Button>
        <span className="text-[11px] text-muted-foreground">单次上限 200 个原子点；需后端已配置 LLM API key</span>
      </div>
      {msg && (
        <div className={cn('text-xs', isError ? 'text-destructive' : 'text-muted-foreground')}>{msg}</div>
      )}
    </div>
  )
}
