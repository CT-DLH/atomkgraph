// 行内可编辑标题（R15）。
//
// 默认渲染成 h2；点击进入 input，回车 / 失焦提交，ESC 回滚。
// 不搞「编辑按钮 + 弹窗」那套——标题就是页面上的那个标题，点它就能改。
//
// R55：状态机抽到 `lib/inline.ts` 的 `useInlineDraft`——知识点标题、可视化标题、
// 元信息字段现在共用同一条「草稿 → 失焦提交 → 没变就不发请求」的规矩，
// 不再各写一份（那种写法漏一处就会多出一条修订记录）。

import { useRef } from 'react'
import { useInlineDraft } from '../../lib/inline.js'

export function InlineTitle({
  value,
  onCommit,
  className,
}: {
  value: string
  /** 提交新标题（值未变化时不调用）。 */
  onCommit: (next: string) => void
  className?: string
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const { editing, draft, setDraft, start, commit, cancel } = useInlineDraft({ value, onCommit })

  // 进入编辑后聚焦并全选：等 input 挂载后再做
  const begin = () => {
    start()
    requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
  }

  if (!editing) {
    return (
      <h2
        className={className}
        title="点击修改标题"
        onClick={begin}
        style={{ cursor: 'text' }}
      >
        {value || <span className="text-muted-foreground">（未命名）</span>}
      </h2>
    )
  }

  return (
    <input
      ref={inputRef}
      className="w-full rounded-md border border-[var(--primary)] bg-transparent px-1.5 py-0.5 text-2xl font-semibold text-[var(--fg)] outline-none"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          ;(e.target as HTMLInputElement).blur()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          cancel()
        }
      }}
    />
  )
}
