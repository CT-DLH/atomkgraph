// 字段级编辑的公共原语（R55）。
//
// 「失焦保存」管的是**界面**；这里管的是**服务端写入**：不管改的是知识点正文、
// 题目题干，还是可视化 HTML、一题多解 / 小问，改一处都不该把整组重发一遍。
//
// 这套操作在 knowledge 侧已经攒出三类（文本替换、集合增删、数组条目增删改）。
// 与其在 question 侧再抄一份，不如抽成与实体无关的纯函数——加一个新实体时，
// 只需写一张「适配器」描述怎么取键、怎么读改文本，其余规则（找不到就报错、
// 上限、互斥）都在这里实现一次：
//   · applyTextAppend / applyTextSearchReplace                   —— 字符串级
//   · applyItemSearchReplace / applyItemUpsert / applyItemRemove —— 以「键」定位的数组条目级
//
// 语义统一为「找不到就报错，绝不静默不动」——静默不动等于骗调用方。

/**
 * 字段级操作的错误。
 *
 * 带 `code` 是为了让上层（HTTP 400 / MCP）把「到底哪里错了」原样透出去，
 * 而不是笼统一句 400。core 的 `KnowledgeValidationError` 继承它，于是
 * 边界层用同一个 `instanceof FieldOpError` 就能同时接住两类错误。
 */
export class FieldOpError extends Error {
  constructor(
    message: string,
    public code: string = 'INVALID_OP',
  ) {
    super(message)
    this.name = 'FieldOpError'
  }
}

/** 文本局部替换的规格。 */
export interface TextSearchReplace {
  /** 要被替换的**原文片段**（非空，必须精确匹配，含空白与标点）。 */
  old: string
  /** 替换成的文本。 */
  new: string
  /** 是否替换全部出现处，默认 true；`false` 只换第一处。 */
  all?: boolean
}

/** 追加一节内容：抹平尾部换行后，用恰好一个空行分隔。 */
export function applyTextAppend(existing: string, addition: string): string {
  if (!addition) return existing
  if (!existing) return addition
  return `${existing.replace(/\n+$/, '')}\n\n${addition}`
}

/**
 * 外科手术式替换：找不到 `old` 时**报错**而不是静默不动。
 *
 * `field` / `subject` 只影响错误文案——让调用方看到的提示能对上它改的那个字段
 * （「与正文完全一致」/「与可视化 HTML 完全一致」），而不是露出内部的泛化措辞。
 */
export function applyTextSearchReplace(
  text: string,
  spec: TextSearchReplace,
  opts: { field?: string; subject?: string } = {},
): string {
  const field = opts.field ?? 'search_replace'
  const subject = opts.subject ?? '原文'
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new FieldOpError(`${field} 需形如 { old, new }`, 'INVALID_SEARCH_REPLACE')
  }
  const { old: find, new: repl } = spec
  if (typeof find !== 'string' || find.length === 0) {
    throw new FieldOpError(`${field}.old 必须是非空字符串`, 'EMPTY_SEARCH_OLD')
  }
  if (typeof repl !== 'string') {
    throw new FieldOpError(`${field}.new 必须是字符串（清空请传 ""）`, 'INVALID_SEARCH_REPLACE')
  }
  const occurrences = text.split(find).length - 1
  if (occurrences === 0) {
    throw new FieldOpError(
      `未找到要替换的片段：old 必须与${subject}完全一致（含空白/标点）。可先读回原文核对。`,
      'SEARCH_NOT_FOUND',
    )
  }
  return spec.all === false ? text.replace(find, repl) : text.split(find).join(repl)
}

/** `search_replace` 的规格：定位一条（按键），只改它某个文本字段里的一处。 */
export interface ItemSearchReplace {
  /** 目标条目的键（可视化用 id，题目数组用下标 / 标号）。 */
  id: string
  old: string
  new: string
  all?: boolean
}

/** `remove` 的规格：按键删掉一条。 */
export interface ItemRemove {
  id: string
}

/**
 * 「按键定位的数组条目」这类字段的操作适配器。
 *
 * 一个实体只要描述清楚这几件事，就能白拿 search_replace / upsert / remove 三件套，
 * 不必各自重写「找不到怎么办 / 到上限怎么办 / 键怎么补」。
 *
 * 键不一定非得是天然 id：无 id 的数组（题目的选项 / 多解）用**位置下标**转字符串，
 * 有业务标号的数组（小问）用显示标号——`keyOf` 把这个选择权交给调用方。
 */
export interface ItemAdapter<T> {
  /** 主体名（用于错误文案），如「可视化」「小问」。 */
  label: string
  /** 条目的稳定键；`index` 供无天然 id 的数组退回位置下标。 */
  keyOf: (item: T, index: number) => string
  /** 生成一个不冲突的新键（省略键的追加时用）。 */
  genKey: (list: T[]) => string
  /** 条数上限。 */
  maxItems: number
  /** 取条目内被 search_replace 命中的那个文本字段（如可视化的 html）。 */
  textOf: (item: T) => string
  /** 返回「把文本字段换成 text」的新条目。 */
  withText: (item: T, text: string) => T
  /** 错误码覆盖：默认 ITEM_NOT_FOUND / EMPTY_ITEM_ID / LIMIT_EXCEEDED。 */
  codes?: { notFound?: string; emptyKey?: string; limit?: string }
}

function keyOrThrow<T>(list: T[], id: string | undefined, adapter: ItemAdapter<T>): string {
  const key = typeof id === 'string' ? id.trim() : ''
  if (!key) {
    throw new FieldOpError(
      `${adapter.label} 操作缺少键：要指定哪一条（无天然 id 的数组用下标，从 0 起）`,
      adapter.codes?.emptyKey ?? 'EMPTY_ITEM_ID',
    )
  }
  if (!list.some((it, i) => adapter.keyOf(it, i) === key)) {
    const known = list.map((it, i) => adapter.keyOf(it, i)).join(', ')
    throw new FieldOpError(
      `未找到键=${key} 的${adapter.label}（现有：${known || '无'}）`,
      adapter.codes?.notFound ?? 'ITEM_NOT_FOUND',
    )
  }
  return key
}

/** 对某一条的文本字段做 search/replace；找不到键或 old 都报错（不静默）。 */
export function applyItemSearchReplace<T>(
  list: T[],
  spec: ItemSearchReplace,
  adapter: ItemAdapter<T>,
): T[] {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new FieldOpError(
      `${adapter.label}_search_replace 需形如 { id, old, new }`,
      'INVALID_SEARCH_REPLACE',
    )
  }
  const key = keyOrThrow(list, spec.id, adapter)
  const index = list.findIndex((it, i) => adapter.keyOf(it, i) === key)
  const next = list.slice()
  const target = next[index] as T
  next[index] = adapter.withText(
    target,
    applyTextSearchReplace(
      adapter.textOf(target),
      { old: spec.old, new: spec.new, all: spec.all },
      { field: `${adapter.label}_search_replace`, subject: `${adapter.label}内容` },
    ),
  )
  return next
}

/** 按键删掉一条；找不到键报错（不静默）。 */
export function applyItemRemove<T>(list: T[], spec: ItemRemove, adapter: ItemAdapter<T>): T[] {
  const key = keyOrThrow(list, spec?.id, adapter)
  return list.filter((it, i) => adapter.keyOf(it, i) !== key)
}

/** upsert 用到的额外回调：怎么从入参取键、怎么并入已有条目 / 造一条新的。 */
export interface ItemUpsertAdapter<T, U> {
  /** 从入参里取目标键；没有则视为「追加一条」。 */
  keyOfSpec: (spec: U) => string | undefined
  /** 追加 / 命中前的额外校验（如「html 必填」）；不通过就抛。 */
  validate?: (spec: U) => void
  /** 命中：只覆盖传入字段。 */
  merge: (current: T, spec: U) => T
  /** 追加：用分配好的键与入参造一条新条目。 */
  build: (key: string, spec: U) => T
}

/** 按键新增或替换一条，其余不动；到上限再追加会报错（而不是被静默丢弃）。 */
export function applyItemUpsert<T, U>(
  list: T[],
  spec: U,
  adapter: ItemAdapter<T> & ItemUpsertAdapter<T, U>,
): T[] {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new FieldOpError(
      `${adapter.label}_upsert 参数非法，需形如 { id?, ...字段 }`,
      'INVALID_ITEM_UPSERT',
    )
  }
  adapter.validate?.(spec)
  const key = adapter.keyOfSpec(spec)?.trim() || ''
  const index = key ? list.findIndex((it, i) => adapter.keyOf(it, i) === key) : -1
  if (index >= 0) {
    const next = list.slice()
    next[index] = adapter.merge(next[index] as T, spec)
    return next
  }
  if (list.length >= adapter.maxItems) {
    throw new FieldOpError(
      `最多 ${adapter.maxItems} 条${adapter.label}，已达上限；请先删掉一条再新增`,
      adapter.codes?.limit ?? 'LIMIT_EXCEEDED',
    )
  }
  const finalKey = key || adapter.genKey(list)
  return [...list, adapter.build(finalKey, spec)]
}
