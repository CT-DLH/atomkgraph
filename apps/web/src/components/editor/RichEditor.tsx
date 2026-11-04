// 富文本编辑器（R15）：TipTap + 自定义公式/挖空节点，Markdown 双向持久化。
//
// 核心设计：
// - **Markdown 是唯一真相源**。组件收 `markdown` prop、吐 `onChange(markdown)`。
//   编辑态只在内存里有 ProseMirror 文档树，一旦失焦/ESC 就序列化回 Markdown——
//   这样 MarkdownView（阅读/挖空/翻卡）、MCP 工具、AI 拆解全部无感。
// - **受控但不频繁回灌**：外部 `markdown` 变化时才 `setContent`，内部每次输入只
//   触发 `onChange`。否则每敲一个字都会重设文档、光标跳到开头。
// - **失焦 / ESC 自动保存**（用户选定的策略），无显式保存按钮。
// - 工具栏 + 气泡菜单：块级操作在顶部固定栏，行内操作在选中文本后浮现。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EditorContent, useEditor, type Editor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { Table } from '@tiptap/extension-table'
import { TableRow } from '@tiptap/extension-table-row'
import { TableCell } from '@tiptap/extension-table-cell'
import { TableHeader } from '@tiptap/extension-table-header'
import { Placeholder } from '@tiptap/extension-placeholder'
import { TaskList } from '@tiptap/extension-task-list'
import { TaskItem } from '@tiptap/extension-task-item'
import {
  Bold,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  List,
  ListOrdered,
  ListTodo,
  Quote,
  Sigma,
  SquareSigma,
  Strikethrough,
  Table2,
  Eye,
} from 'lucide-react'
import { cn } from '../../lib/utils.js'
import { markdownToDoc, docToMarkdown } from './markdown.js'
import { BlockMath, Cloze, InlineMath, WIDGET_COMMIT_EVENT } from './extensions.js'

/** 工具栏按钮。 */
function ToolButton({
  onClick,
  active,
  disabled,
  title,
  children,
}: {
  onClick: () => void
  active?: boolean
  disabled?: boolean
  title: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      // 用 mousedown + preventDefault：避免点击工具栏时编辑器失焦
      // （失焦会触发自动保存并让选区消失，后续命令就没作用对象了）
      onMouseDown={(e) => {
        e.preventDefault()
        onClick()
      }}
      disabled={disabled}
      className={cn(
        'inline-flex h-7 w-7 items-center justify-center rounded text-[var(--fg-muted)] transition-colors',
        'hover:bg-[var(--hover)] hover:text-[var(--fg)]',
        'disabled:pointer-events-none disabled:opacity-40',
        active && 'bg-[var(--selected)] text-[var(--link)]',
      )}
    >
      {children}
    </button>
  )
}

/** 顶部工具栏：块级操作为主。 */
function Toolbar({ editor }: { editor: Editor | null }) {
  if (!editor) return null
  const I = 'h-3.5 w-3.5'
  return (
    <div className="flex flex-wrap items-center gap-0.5 border-b border-[var(--border)] px-1 py-1">
      <ToolButton
        title="标题 1"
        active={editor.isActive('heading', { level: 1 })}
        onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
      >
        <Heading1 className={I} />
      </ToolButton>
      <ToolButton
        title="标题 2"
        active={editor.isActive('heading', { level: 2 })}
        onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
      >
        <Heading2 className={I} />
      </ToolButton>
      <ToolButton
        title="标题 3"
        active={editor.isActive('heading', { level: 3 })}
        onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
      >
        <Heading3 className={I} />
      </ToolButton>
      <span className="mx-0.5 h-4 w-px bg-[var(--border)]" />
      <ToolButton
        title="加粗 (Ctrl+B)"
        active={editor.isActive('bold')}
        onClick={() => editor.chain().focus().toggleBold().run()}
      >
        <Bold className={I} />
      </ToolButton>
      <ToolButton
        title="斜体 (Ctrl+I)"
        active={editor.isActive('italic')}
        onClick={() => editor.chain().focus().toggleItalic().run()}
      >
        <Italic className={I} />
      </ToolButton>
      <ToolButton
        title="删除线"
        active={editor.isActive('strike')}
        onClick={() => editor.chain().focus().toggleStrike().run()}
      >
        <Strikethrough className={I} />
      </ToolButton>
      <ToolButton
        title="行内代码"
        active={editor.isActive('code')}
        onClick={() => editor.chain().focus().toggleCode().run()}
      >
        <Code className={I} />
      </ToolButton>
      <span className="mx-0.5 h-4 w-px bg-[var(--border)]" />
      <ToolButton
        title="无序列表"
        active={editor.isActive('bulletList')}
        onClick={() => editor.chain().focus().toggleBulletList().run()}
      >
        <List className={I} />
      </ToolButton>
      <ToolButton
        title="有序列表"
        active={editor.isActive('orderedList')}
        onClick={() => editor.chain().focus().toggleOrderedList().run()}
      >
        <ListOrdered className={I} />
      </ToolButton>
      <ToolButton
        title="任务列表"
        active={editor.isActive('taskList')}
        onClick={() => editor.chain().focus().toggleTaskList().run()}
      >
        <ListTodo className={I} />
      </ToolButton>
      <ToolButton
        title="引用"
        active={editor.isActive('blockquote')}
        onClick={() => editor.chain().focus().toggleBlockquote().run()}
      >
        <Quote className={I} />
      </ToolButton>
      <span className="mx-0.5 h-4 w-px bg-[var(--border)]" />
      <ToolButton
        title="插入表格"
        onClick={() =>
          editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
        }
      >
        <Table2 className={I} />
      </ToolButton>
      <ToolButton
        title="插入行内公式 $..$"
        onClick={() => {
          const latex = window.prompt('行内公式（LaTeX）', 'x^2')
          if (latex) editor.chain().focus().insertContent({ type: 'inlineMath', attrs: { latex } }).run()
        }}
      >
        <Sigma className={I} />
      </ToolButton>
      <ToolButton
        title="插入块级公式 $$..$$"
        onClick={() => {
          const latex = window.prompt('块级公式（LaTeX）', '\\int_0^1 f(x)\\,dx')
          if (latex) editor.chain().focus().insertContent({ type: 'blockMath', attrs: { latex } }).run()
        }}
      >
        <SquareSigma className={I} />
      </ToolButton>
      <ToolButton
        title="插入挖空 ==答案|提示=="
        onClick={() => {
          const answer = window.prompt('挖空答案', '')
          if (!answer) return
          const hint = window.prompt('提示（可留空）', '') ?? ''
          editor.chain().focus().insertContent({ type: 'cloze', attrs: { answer, hint } }).run()
        }}
      >
        <Eye className={I} />
      </ToolButton>
    </div>
  )
}

export function RichEditor({
  markdown,
  onChange,
  onBlur,
  placeholder,
  className,
  autoFocus,
}: {
  /** Markdown 源文（唯一真相源）。外部变化时会重新载入。 */
  markdown: string
  /** 每次编辑后回调，参数是**序列化后的 Markdown**。 */
  onChange?: (md: string) => void
  /** 失焦 / ESC 时触发（用于自动保存）。 */
  onBlur?: (md: string) => void
  placeholder?: string
  className?: string
  autoFocus?: boolean
}) {
  /** 最近一次内部产出的 Markdown，用于判断外部 prop 变化是否值得重置。 */
  const lastEmitted = useRef<string>(markdown)
  /** 供事件回调读取最新值（避免闭包捕获旧 state）。 */
  const latest = useRef<string>(markdown)
  /**
   * 用户是否真的动过内容。
   *
   * 必须有这个标记：序列化会把 Markdown **规范化**（表格转紧凑、块间补空行等），
   * 所以「点一下正文再点别处」也会让 `docToMarkdown(...)` 与原始 `content` 不同。
   * 若不判断就提交，用户什么都没改也会凭空产生一版 revision，diff 还很大。
   */
  const dirty = useRef(false)
  /** onBlur 的最新引用：控件提交事件里要调它，但事件监听只挂一次（避免反复解绑）。 */
  const onBlurRef = useRef(onBlur)
  onBlurRef.current = onBlur

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        // 代码块、引用、列表等由 StarterKit 提供；关闭内置的 codeBlock 键盘陷阱以外的默认
        heading: { levels: [1, 2, 3] },
      }),
      Table.configure({ resizable: true }),
      TableRow,
      TableHeader,
      TableCell,
      TaskList,
      TaskItem.configure({ nested: true }),
      Placeholder.configure({ placeholder: placeholder ?? '开始写…支持 Markdown / 公式 / 挖空' }),
      InlineMath,
      BlockMath,
      Cloze,
    ],
    [placeholder],
  )

  const editor = useEditor({
    extensions,
    content: markdownToDoc(markdown),
    autofocus: autoFocus ?? false,
    editorProps: {
      attributes: {
        class: 'akg-prose outline-none',
      },
    },
    onUpdate: ({ editor: ed }) => {
      const md = docToMarkdown(ed.getJSON())
      latest.current = md
      lastEmitted.current = md
      dirty.current = true
      onChange?.(md)
    },
    onBlur: ({ editor: ed }) => {
      // 没改过就不提交：避免把「序列化规范化」误当成一次编辑
      if (!dirty.current) return
      dirty.current = false
      onBlur?.(docToMarkdown(ed.getJSON()))
    },
  })

  // 外部 markdown 变化（切换知识点、远端刷新）→ 重载文档。
  // 必须比对 lastEmitted，否则自己 emit 出去的值绕一圈回来会重设文档、光标跳首。
  useEffect(() => {
    if (!editor) return
    if (markdown === lastEmitted.current) return
    lastEmitted.current = markdown
    latest.current = markdown
    dirty.current = false
    editor.commands.setContent(markdownToDoc(markdown), { emitUpdate: false })
  }, [editor, markdown])

  // 元信息面板里上传完图片后，通过自定义事件把 Markdown 插到当前光标处。
  // 用事件而不是 prop 回调：面板与编辑器是兄弟节点，事件能避免把光标状态提到父层。
  useEffect(() => {
    if (!editor) return
    const onInsert = (e: Event) => {
      const { url, alt } = (e as CustomEvent<{ url: string; alt: string }>).detail
      if (!url) return
      editor.chain().focus().insertContent({ type: 'image', attrs: { src: url, alt, title: null } }).run()
      // 插入后主动同步一次 markdown（insertContent 会触发 onUpdate，这里只是保险）
      latest.current = docToMarkdown(editor.getJSON())
    }
    window.addEventListener('akg-insert-image', onInsert)
    return () => window.removeEventListener('akg-insert-image', onInsert)
  }, [editor])

  // 节点内部控件的「提交即保存」通道（公式/挖空的就地编辑，见 extensions.ts）。
  // 这些控件拿走了焦点，编辑器本体不会失焦——只有 onBlur 一条保存路径时，
  // 改完公式的改动会留在内存里不落库。
  useEffect(() => {
    if (!editor) return
    const el = editor.view.dom
    const flush = () => {
      if (!dirty.current) return
      dirty.current = false
      onBlurRef.current?.(docToMarkdown(editor.getJSON()))
    }
    el.addEventListener(WIDGET_COMMIT_EVENT, flush)
    return () => el.removeEventListener(WIDGET_COMMIT_EVENT, flush)
  }, [editor])

  // ESC = 收起焦点（触发 onBlur 自动保存）
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        ;(e.target as HTMLElement).blur()
      }
    },
    [],
  )

  return (
    <div
      className={cn(
        'overflow-hidden rounded-md border border-[var(--input)] bg-[var(--background)]',
        'focus-within:border-[var(--primary)] transition-colors',
        className,
      )}
      onKeyDown={onKeyDown}
    >
      <Toolbar editor={editor} />
      <EditorContent
        editor={editor}
        className="akg-editor-content max-h-[70vh] overflow-y-auto px-3 py-2"
      />
    </div>
  )
}
