// 导入/对话构建面板（计划书模块1：对话式知识构建引擎）
// 贴入 Markdown/主题文本 → 调 /api/import → 后端 AI 拆解为原子知识点树并入库。

import { useState } from 'react'
import { api } from '../api.js'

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
    <div className="import-panel">
      <div className="import-hint">
        {parentId ? `导入到「${parentTitle ?? parentId}」下` : '导入为顶级知识点'}
      </div>
      <textarea
        className="import-textarea"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="粘贴 Markdown / 教材文本，AI 将自动拆解为原子知识点树…"
        rows={6}
        disabled={busy}
      />
      <div className="import-actions">
        <button onClick={() => void onImport()} disabled={busy || !text.trim()}>
          {busy ? '拆解导入中…' : '导入拆解'}
        </button>
        <span className="import-note">单次上限 200 个原子点；需后端已配置 LLM API key</span>
      </div>
      {msg && <div className={isError ? 'error' : 'feedback'}>{msg}</div>}
    </div>
  )
}
