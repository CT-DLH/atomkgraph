// 行内编辑的公共机制（R55）。
//
// 知识点标题、可视化标题 / 源码、元信息字段、题目卡片——它们表面长得不一样，
// 底下其实是同一套规矩：
//   1. 草稿跟着「当前值」走，但别在用户打字时把人打断；
//   2. 提交时机是失焦（或回车 / 点编辑区外）；
//   3. 值没变就不发请求——每次写都会留一条修订记录，别为「点进去又点出来」留痕；
//   4. ESC 放弃本次改动，回到当前值。
//
// 以前这四条在每个组件里各写一遍，于是「没变不发请求」这类规则要逐处重新对齐，
// 一处漏了就会多出一条修订。这里收成三个 hook，调用方只描述「这是什么值、怎么解析」。

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react'

/** 输入框里的原始字符串 → 业务值；相等判断默认 `Object.is`。 */
export interface CommitOnBlurOptions<T, El extends HTMLInputElement | HTMLTextAreaElement> {
  /** 当前值（提交基准）。 */
  value: T
  /** 从输入框原始字符串解析出业务值。 */
  parse: (raw: string) => T
  /** 解析后与 `value` 不等才调用。 */
  onCommit: (next: T) => void
  /** 相等判断；数组 / 对象传结构比较。默认 `Object.is`。 */
  equals?: (a: T, b: T) => boolean
  /** 回车是否提交（仅单行输入；多行文本里回车永远是换行）。默认 true。 */
  enterCommits?: boolean
  /** ESC 回滚到的 DOM 字符串；不传则 ESC 不特殊处理。 */
  revertTo?: string
}

/**
 * 「输入框一直在那儿、失焦才提交」：元信息字段、可视化标题 / 源码都用它。
 *
 * 保持非受控（`defaultValue`）——外部值刷新时不该把正在输入的光标打断。
 * 返回的两个 handler 直接铺到 `<input>` / `<textarea>` 上即可。
 */
export function useCommitOnBlur<
  T,
  El extends HTMLInputElement | HTMLTextAreaElement = HTMLInputElement,
>({
  value,
  parse,
  onCommit,
  equals = Object.is,
  enterCommits = true,
  revertTo,
}: CommitOnBlurOptions<T, El>): {
  onBlur: (e: FocusEvent<El>) => void
  onKeyDown: (e: KeyboardEvent<El>) => void
} {
  const onBlur = useCallback(
    (e: FocusEvent<El>) => {
      const next = parse(e.currentTarget.value)
      if (!equals(next, value)) onCommit(next)
    },
    [parse, onCommit, equals, value],
  )

  const onKeyDown = useCallback(
    (e: KeyboardEvent<El>) => {
      if (revertTo !== undefined && e.key === 'Escape') {
        e.preventDefault()
        // 非受控输入：把 DOM 值拨回当前值再 blur，提交检查自然落空
        e.currentTarget.value = revertTo
        e.currentTarget.blur()
        return
      }
      const multiline = e.currentTarget instanceof HTMLTextAreaElement
      if (enterCommits && !multiline && e.key === 'Enter') {
        e.preventDefault()
        e.currentTarget.blur()
      }
    },
    [enterCommits, revertTo],
  )

  return { onBlur, onKeyDown }
}

/**
 * 「平时是文本、点一下才变输入框」的状态机（知识点标题用）。
 *
 * 与 `useCommitOnBlur` 的差别只在呈现：那个输入框一直在，这个要点开。
 * 草稿与提交值分开——远端刷新只在非编辑态回灌，避免打字打到一半被打断。
 */
export function useInlineDraft({
  value,
  onCommit,
  /** 提交前是否 trim。默认 true。 */
  trim = true,
  /** 空值是否拒绝提交（标题有非空约束）。默认 true。 */
  rejectEmpty = true,
}: {
  value: string
  onCommit: (next: string) => void
  trim?: boolean
  rejectEmpty?: boolean
}): {
  editing: boolean
  draft: string
  setDraft: (v: string) => void
  start: () => void
  commit: () => void
  cancel: () => void
} {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)

  // 外部值变化时同步草稿（仅在非编辑态，避免打断输入）
  useEffect(() => {
    if (!editing) setDraft(value)
  }, [value, editing])

  const start = useCallback(() => {
    setDraft(value)
    setEditing(true)
  }, [value])

  const commit = useCallback(() => {
    setEditing(false)
    const next = trim ? draft.trim() : draft
    if ((!rejectEmpty || next) && next !== value) onCommit(next)
    else setDraft(value)
  }, [draft, value, onCommit, trim, rejectEmpty])

  const cancel = useCallback(() => {
    setEditing(false)
    setDraft(value)
  }, [value])

  return { editing, draft, setDraft, start, commit, cancel }
}

/**
 * 点「编辑区」以外任意处触发一次提交（题目卡片「点卡片外保存」）。
 *
 * 用 mousedown 而非 blur：点到不可聚焦的空白处时 blur 的 relatedTarget 为 null，
 * 根本分不清在框内还是框外。`onCommit` 存进 ref，监听只挂一次。
 */
export function useOutsideCommit<T extends HTMLElement>({
  active,
  boxRef,
  onCommit,
}: {
  active: boolean
  boxRef: RefObject<T | null>
  onCommit: () => void
}): void {
  const cb = useRef(onCommit)
  useEffect(() => {
    cb.current = onCommit
  })

  useEffect(() => {
    if (!active) return
    const onDown = (e: MouseEvent) => {
      const el = boxRef.current
      if (el && !el.contains(e.target as Node)) cb.current()
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [active, boxRef])
}
