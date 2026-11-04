// TipTap 自定义扩展：行内公式 / 块级公式 / 挖空。
//
// 三者都是本项目的**非标准 Markdown 语法**，必须自定义 Node 才能：
//   1) 在编辑器里以「所见即所得」形态呈现（公式渲染成 katex、挖空渲染成可点揭示的胶囊）；
//   2) 保住 `parseHTML`/`renderHTML`，避免 ProseMirror 把 `$..$` 当普通字符吃掉。
//
// 渲染统一复用 katex，保证「编辑器里的公式」与「阅读态 MarkdownView 的公式」
// 长得一模一样——否则用户会觉得「编辑时正常、保存后变样」。
//
// R22 补的最后一块：这三个节点是 atom（不可编辑内部文本），插入之后**只能选中删除、
// 无法改**。工具栏只能「插新的」，改一个已经写进正文的公式只能删了重插。
// 现在统一支持**双击就地编辑**：原位把渲染结果换成输入框，Enter / 失焦提交，Esc 取消。

import { Node as TiptapNode, mergeAttributes, type Editor, type NodeViewRenderer } from '@tiptap/core'
import katex from 'katex'

/** 节点视图返回值的结构（从 NodeViewRenderer 反推，免得依赖未导出的 prosemirror 类型）。 */
type NodeViewResult = Exclude<ReturnType<NodeViewRenderer>, null>

/**
 * 就地编辑提交后广播的 DOM 事件名。
 *
 * 为什么需要它：本项目的保存策略是「编辑器失焦即存」（RichEditor.onBlur）。
 * 但双击编辑时拿到焦点的是**节点内部的输入框**，不是编辑器本体——
 * 提交后输入框被移除，编辑器压根没经历 blur，于是改动只留在内存里，
 * 刷新就没了（实测：接口内容纹丝不动）。
 * 这里显式补一条「控件已提交，请落库」的通道，由 RichEditor 监听。
 */
export const WIDGET_COMMIT_EVENT = 'akg-widget-commit'

/** 就地编辑表单里的一个字段。 */
interface FieldSpec {
  key: string
  placeholder: string
  /** 多行（块级公式的 LaTeX 常常很长，单行输入框看不全）。 */
  multiline?: boolean
}

/**
 * 构建「就地属性编辑表单」。
 *
 * 为什么不用 `window.prompt`：prompt 是模态的，会遮住正文——改公式时恰恰最需要
 * 看着上下文（「这个 `x` 到底指哪个变量」）；而且块级公式的 LaTeX 往往是多行的，
 * 单行 prompt 里没法看全。这里直接在原位放输入框，与「阅读界面即编辑器」的
 * 整体交互（无保存按钮、失焦即提交）保持一致。
 *
 * 键盘约定：Enter 提交（多行字段用 Ctrl/Cmd+Enter），Esc 取消，焦点移出表单即提交。
 */
function buildAttrForm(
  fields: FieldSpec[],
  initial: Record<string, string>,
  onSubmit: (next: Record<string, string>) => void,
  onCancel: () => void,
): { root: HTMLElement; focus: () => void } {
  const root = document.createElement('span')
  root.className = 'akg-attr-edit'
  const inputs: Array<HTMLInputElement | HTMLTextAreaElement> = []
  let done = false

  const gather = (): Record<string, string> => {
    const out: Record<string, string> = {}
    fields.forEach((f, i) => {
      out[f.key] = inputs[i]!.value
    })
    return out
  }

  /** 提交前比对：没改就当作取消，避免凭空产生一次「编辑 + 历史版本」。 */
  const submit = (): void => {
    if (done) return
    done = true
    const next = gather()
    if (fields.every((f) => (initial[f.key] ?? '') === next[f.key])) onCancel()
    else onSubmit(next)
  }

  const cancel = (): void => {
    if (done) return
    done = true
    onCancel()
  }

  fields.forEach((f, i) => {
    const el: HTMLInputElement | HTMLTextAreaElement = f.multiline
      ? document.createElement('textarea')
      : document.createElement('input')
    el.className = 'akg-attr-input'
    el.placeholder = f.placeholder
    el.value = initial[f.key] ?? ''
    if (f.multiline) (el as HTMLTextAreaElement).rows = 2
    else (el as HTMLInputElement).type = 'text'
    // 阻止 ProseMirror 把按键当文档操作（Enter 会切段、Esc 会失焦保存）。
    const onKeyDown = (e: KeyboardEvent): void => {
      e.stopPropagation()
      if (e.key === 'Escape') {
        e.preventDefault()
        cancel()
      } else if (e.key === 'Enter' && (!f.multiline || e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        submit()
      }
    }
    el.addEventListener('keydown', onKeyDown as EventListener)
    el.addEventListener('keyup', (e) => e.stopPropagation())
    el.addEventListener('mousedown', (e) => e.stopPropagation())
    inputs.push(el)
    root.appendChild(el)
  })

  // 焦点移到表单之外 → 提交（延迟一拍，避免「点第二个输入框」被误判为失焦）
  root.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!root.contains(document.activeElement)) submit()
    }, 0)
  })

  return {
    root,
    focus: () => {
      const first = inputs[0]
      if (!first) return
      first.focus()
      first.select()
    },
  }
}

/**
 * 把三个节点视图里「双击 → 就地编辑」的公共部分收拢到一处。
 *
 * 各节点的差异只有三件：字段列表、当前值、以及提交后怎么写回属性。
 * 剩余逻辑（编辑态标记、渲染抑制、DOM 换装、dispatch）完全一样，
 * 抄三份必然会在某一份上漏掉 `editing` 抑制——那就会在编辑过程中被
 * 一次无关事务重渲染，输入框凭空消失。
 *
 * 返回的 `owns` 要接到节点视图的 `stopEvent` 上：编辑表单是「控件」而不是文档内容，
 * 事件不能冒泡给 ProseMirror 处理。
 */
function inlineEditable(opts: {
  dom: HTMLElement
  editor: Editor
  getPos: () => number | undefined
  fields: FieldSpec[]
  /** 当前属性值 → 表单初值。 */
  read: () => Record<string, string>
  /** 表单提交 → 完整新 attrs（必须含全部属性，setNodeMarkup 是整体替换）。 */
  write: (values: Record<string, string>) => Record<string, unknown>
  /** 用最新 attrs 重绘 DOM。 */
  paint: () => void
  /** 提交后同步给 update 生命周期用的本地 attrs（可选）。 */
  onCommit?: (attrs: Record<string, unknown>) => void
}): {
  /** 双击进入编辑。 */
  start: () => void
  /** 是否处于编辑中（update 生命周期据此抑制重绘）。 */
  isEditing: () => boolean
  /** 事件目标是否落在我们插入的编辑表单里。 */
  owns: (event: Event) => boolean
} {
  const { dom, editor, getPos, fields, read, write, paint, onCommit } = opts
  let editing = false
  let formEl: HTMLElement | null = null

  const start = (): void => {
    if (editing || !editor.isEditable) return
    editing = true
    const form = buildAttrForm(fields, read(), (values) => {
      editing = false
      formEl = null
      const attrs = write(values)
      onCommit?.(attrs)
      paint()
      const pos = getPos()
      if (typeof pos === 'number') {
        // setNodeMarkup 的 attrs 是**整体替换**，所以 write() 必须回全量属性
        editor.view.dispatch(editor.view.state.tr.setNodeMarkup(pos, undefined, attrs))
      }
      // 焦点始终没落进编辑器本体，不会触发 RichEditor 的失焦保存——显式通知一次
      dom.dispatchEvent(new CustomEvent(WIDGET_COMMIT_EVENT, { bubbles: true }))
    }, () => {
      editing = false
      formEl = null
      paint()
    })
    dom.textContent = ''
    dom.appendChild(form.root)
    formEl = form.root
    form.focus()
  }

  return {
    start,
    isEditing: () => editing,
    owns: (e) => !!formEl && !!e.target && formEl.contains(e.target as Node),
  }
}

/**
 * 节点视图返回值的公共部分：除了 `dom` / `update`，还必须声明
 * `ignoreMutation` 与 `stopEvent`。
 *
 * 这两个声明不是可选项——少了任何一个，「双击进输入框、再敲字」就会触发
 * ProseMirror 的 DOMObserver 把输入框当成文档变更读回去，后果是**整个公式节点
 * 从文档里消失**（实测：正文里 6 个公式，敲一个字后只剩 5 个）。
 * 节点内部的所有内容都由本扩展自己维护（状态全在 attrs 里），
 * 所以把 mutation 一律忽略、把来自编辑表单的事件一律拦下，都是安全的。
 */
function nodeViewResult(opts: {
  dom: HTMLElement
  nodeName: string
  edit: { isEditing: () => boolean; owns: (event: Event) => boolean }
  /** 用最新 attrs 重绘。其中 attrs 由节点视图自己的闭包维护。 */
  paint: () => void
  syncAttrs: (attrs: Record<string, unknown>) => void
}): NodeViewResult {
  const { dom, nodeName, edit, paint, syncAttrs } = opts
  return {
    dom,
    // 属性变化（就地编辑提交 / 外部更新）时重渲染；编辑中不要抢 DOM
    update: (updated: { type: { name: string }; attrs: Record<string, unknown> }) => {
      if (updated.type.name !== nodeName) return false
      syncAttrs({ ...updated.attrs })
      if (!edit.isEditing()) paint()
      return true
    },
    ignoreMutation: () => true,
    stopEvent: (event: Event) => edit.owns(event),
  }
}

/** 行内公式 `$..$` */
export const InlineMath = TiptapNode.create({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-latex') ?? el.textContent ?? '',
        renderHTML: (attrs) => ({ 'data-latex': attrs.latex }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'span[data-inline-math]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-inline-math': 'true' })]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('span')
      dom.className = 'akg-math-inline'
      dom.title = '双击编辑公式'
      let attrs: Record<string, unknown> = { ...node.attrs }

      const paint = (): void => {
        const latex = String(attrs.latex ?? '')
        dom.setAttribute('data-latex', latex)
        dom.textContent = ''
        try {
          katex.render(latex, dom, { throwOnError: false, output: 'html', displayMode: false })
        } catch {
          dom.textContent = `$${latex}$`
        }
      }

      const edit = inlineEditable({
        dom,
        editor,
        getPos,
        fields: [{ key: 'latex', placeholder: '行内公式（LaTeX），如 x^2' }],
        read: () => ({ latex: String(attrs.latex ?? '') }),
        write: (v) => ({ ...attrs, latex: v.latex ?? '' }),
        paint,
        onCommit: (next) => {
          attrs = next
        },
      })

      dom.addEventListener('dblclick', (e) => {
        e.preventDefault()
        e.stopPropagation()
        edit.start()
      })

      paint()
      return nodeViewResult({
        dom,
        nodeName: 'inlineMath',
        edit,
        paint,
        syncAttrs: (next) => {
          attrs = next
        },
      })
    }
  },
})

/** 块级公式 `$$..$$` */
export const BlockMath = TiptapNode.create({
  name: 'blockMath',
  group: 'block',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-latex') ?? el.textContent ?? '',
        renderHTML: (attrs) => ({ 'data-latex': attrs.latex }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-block-math]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-block-math': 'true' })]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('div')
      dom.className = 'akg-math-block'
      dom.title = '双击编辑块级公式'
      let attrs: Record<string, unknown> = { ...node.attrs }

      const paint = (): void => {
        const latex = String(attrs.latex ?? '')
        dom.setAttribute('data-latex', latex)
        dom.textContent = ''
        try {
          katex.render(latex, dom, { throwOnError: false, output: 'html', displayMode: true })
        } catch {
          dom.textContent = `$$${latex}$$`
        }
      }

      const edit = inlineEditable({
        dom,
        editor,
        getPos,
        // 块级公式允许 Ctrl/Cmd+Enter 提交，方便写多行 LaTeX
        fields: [{ key: 'latex', placeholder: '块级公式（LaTeX），Ctrl+Enter 提交', multiline: true }],
        read: () => ({ latex: String(attrs.latex ?? '') }),
        write: (v) => ({ ...attrs, latex: v.latex ?? '' }),
        paint,
        onCommit: (next) => {
          attrs = next
        },
      })

      dom.addEventListener('dblclick', (e) => {
        e.preventDefault()
        e.stopPropagation()
        edit.start()
      })

      paint()
      return nodeViewResult({
        dom,
        nodeName: 'blockMath',
        edit,
        paint,
        syncAttrs: (next) => {
          attrs = next
        },
      })
    }
  },
})

/** 挖空 `==答案==` / `==答案|提示==` */
export const Cloze = TiptapNode.create({
  name: 'cloze',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      answer: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-answer') ?? el.textContent ?? '',
        renderHTML: (attrs) => ({ 'data-answer': attrs.answer }),
      },
      hint: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-hint') ?? '',
        renderHTML: (attrs) => ({ 'data-hint': attrs.hint }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'span[data-cloze]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-cloze': 'true' })]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('span')
      dom.className = 'akg-cloze'
      dom.title = '挖空（阅读时点击揭示；双击编辑）'
      let attrs: Record<string, unknown> = { ...node.attrs }

      const paint = (): void => {
        const answer = String(attrs.answer ?? '')
        const hint = String(attrs.hint ?? '')
        dom.textContent = answer
        dom.setAttribute('data-answer', answer)
        dom.setAttribute('data-hint', hint)
        dom.classList.toggle('has-hint', hint.length > 0)
      }

      const edit = inlineEditable({
        dom,
        editor,
        getPos,
        fields: [
          { key: 'answer', placeholder: '挖空答案' },
          { key: 'hint', placeholder: '提示（可留空）' },
        ],
        read: () => ({ answer: String(attrs.answer ?? ''), hint: String(attrs.hint ?? '') }),
        write: (v) => ({ ...attrs, answer: v.answer ?? '', hint: v.hint ?? '' }),
        paint,
        onCommit: (next) => {
          attrs = next
        },
      })

      dom.addEventListener('dblclick', (e) => {
        e.preventDefault()
        e.stopPropagation()
        edit.start()
      })

      paint()
      return nodeViewResult({
        dom,
        nodeName: 'cloze',
        edit,
        paint,
        syncAttrs: (next) => {
          attrs = next
        },
      })
    }
  },
})
