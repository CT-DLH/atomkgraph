// 「带编号的条目列表」解析：模型返回 JSON 时，编号字段的写法极不稳定。
//
// 踩过的坑（2026-11-13 第3章实测）：语义对回 76 个候选、16 批判决，**17 条**警告
// `语义判决里的编号 #undefined 不在本批`；标题对齐 4 条全部 `#NaN 不存在`。
// 两处都是同一个原因：模型把条目写成
//     {"relations":{"1":{"relation":"same","target":"kn_x"}}}
// 或 `{"#1":{…}}` / `{"id":1,…}`，而调用方只认 `item.index`。
// 于是 `Number(undefined)` → NaN，**整批判决被当成非法丢弃**——上层看到的
// 「语义只命中 1 个」根本不是模型判错，而是解析把结论全扔了。
//
// 这里不做语义判断，只把形状归一：数组 / 以编号为键的对象 / 编号混在字符串里，
// 统一成 `{ index, ... }`。归一后仍缺编号的条目，由调用方决定丢弃还是按位置兜底。

/** `1` / `"1"` / `"#1"` / `"编号 1"` / `"第1条"` → 1；认不出返回 undefined */
export function coerceIndex(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const m = v.match(/\d+/)
    if (!m) return undefined
    const n = Number(m[0])
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

/** 模型可能用的编号字段名。顺序即优先级：`index` 是 prompt 里要求的那个 */
const INDEX_KEYS = [
  'index',
  'idx',
  'id',
  'no',
  'n',
  'num',
  'seq',
  'node',
  'node_index',
  'new_index',
  '编号',
  '序号',
] as const

/** 从条目里取编号（遍历别名，认出第一个有效的） */
export function pickIndex(it: Record<string, unknown>): number | undefined {
  for (const k of INDEX_KEYS) {
    if (!(k in it)) continue
    const n = coerceIndex(it[k])
    if (n !== undefined) return n
  }
  return undefined
}

/**
 * 从条目里取字符串字段（按候选键顺序，返回第一个非空值）。
 * 用于 `target` / `title` 这类「同义字段名」的兼容。
 */
export function pickString(it: Record<string, unknown>, keys: readonly string[]): string {
  for (const k of keys) {
    const v = it[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  }
  return ''
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 把一个「只有单个编号键」的包装对象拆开：
 * `{"#1":{"relation":"same"}}` → `{index:"#1", relation:"same"}`
 * `{"1":"same"}`            → `{index:"1", relation:"same"}`
 * 不是这个形状就返回 null（表示「这已经是普通条目」）。
 *
 * `valueKey` 决定裸字符串落到哪个字段：语义判决是 `relation`，标题对齐是 `title`
 * （实测模型确实会把 renames 写成 `{"4":"库里的原标题"}`）。
 */
function unwrapIndexedWrapper(
  it: Record<string, unknown>,
  valueKey: string,
): Record<string, unknown> | null {
  const keys = Object.keys(it)
  if (keys.length !== 1) return null
  const k = keys[0]!
  if (coerceIndex(k) === undefined) return null
  const inner = it[k]
  if (isPlainObject(inner)) return { index: k, ...inner }
  if (typeof inner === 'string') return { index: k, [valueKey]: inner }
  return null
}

/** `[{"…"}]` 这种「全是对象的数组」才可能是条目列表 */
function looksLikeItemArray(v: unknown): v is unknown[] {
  return Array.isArray(v) && v.length > 0 && v.every(isPlainObject)
}

/** `{"1":{…},"2":{…}}`：键全部是编号 */
function looksLikeIndexedMap(v: unknown): boolean {
  if (!isPlainObject(v)) return false
  const ks = Object.keys(v)
  return ks.length > 0 && ks.every((k) => coerceIndex(k) !== undefined)
}

/**
 * 归一化「带编号的条目列表」。
 *
 * 支持：
 *   `{relations:[{index:1,…}]}`       ← prompt 要求的形状
 *   `{relations:{"1":{…}}}`           ← 以编号为键的对象
 *   `{"1":{…}}` / `[{…}]`             ← 省略外层键
 *   `[{ "#1": {…} }]`                 ← 数组里再包一层编号
 *   `{result:{relations:[…]}}`        ← 外面又包了一层（递归一层）
 *   `{relations:"[{…}]"}`             ← 列表被序列化成字符串
 *
 * @param keys     外层列表可能的字段名（如 `relations` / `renames` / `items`）
 * @param valueKey 裸字符串值落到哪个字段（语义 `relation` / 对齐 `title`）
 */
export function indexedItems(
  raw: unknown,
  keys: readonly string[] = ['relations', 'renames', 'items', 'results', 'data'],
  valueKey = 'relation',
  depth = 0,
): Array<Record<string, unknown>> {
  const norm = (list: unknown, d: number): Array<Record<string, unknown>> => {
    if (typeof list === 'string') {
      // 有些模型把整个列表序列化成字符串返回
      try {
        return norm(JSON.parse(list), d)
      } catch {
        return []
      }
    }
    if (Array.isArray(list)) {
      const objs = list.filter(isPlainObject)
      if (objs.length > 0) return objs.map((it) => unwrapIndexedWrapper(it, valueKey) ?? it)
      // 扁平「键值交替」数组：`["renames", 9, "P2P 结构（Peer-to-Peer）"]` 或
      // `[9, "P2P 结构", 15, "另一标题"]`。这是模型常见的退化形态（实测 bolt-e4b 在
      // 标题对齐上就这么答），按对象数组解析会得到空清单，整批 renames 被静默丢弃。
      // 只在没有任何对象元素时启用，不影响正常形态。
      const flat: Array<Record<string, unknown>> = []
      for (let i = 0; i < list.length - 1; i++) {
        const k = list[i]
        const v = list[i + 1]
        const isIndex = typeof k === 'number' || (typeof k === 'string' && /^\d+$/.test(k))
        if (isIndex && typeof v === 'string') {
          flat.push({ index: String(k), [valueKey]: v })
          i++
        }
      }
      return flat
    }
    if (isPlainObject(list)) {
      if (looksLikeIndexedMap(list)) {
        return Object.entries(list).map(([k, v]) => {
          if (isPlainObject(v)) return { index: k, ...v }
          if (typeof v === 'string') return { index: k, [valueKey]: v } as Record<string, unknown>
          return { index: k }
        })
      }
      // 单键包装：{"result":{…}} / {"data":[…]}
      const vals = Object.values(list)
      if (d < 2 && vals.length === 1) return norm(vals[0], d + 1)
    }
    return []
  }

  if (isPlainObject(raw)) {
    for (const k of keys) {
      if (!(k in raw)) continue
      const got = norm(raw[k], depth)
      // 已知键存在就认它（空数组也是合法答案：模型判定「没有需要合并的」）
      if (got.length > 0 || Array.isArray(raw[k]) || isPlainObject(raw[k])) return got
    }
    if (looksLikeIndexedMap(raw)) return norm(raw, depth)
    // 单键包装但键名不认识：{"result":{…}} / {"判断":[…]}
    if (depth < 2) {
      const vals = Object.values(raw)
      if (vals.length === 1 && (isPlainObject(vals[0]) || Array.isArray(vals[0]))) {
        return norm(vals[0], depth + 1)
      }
    }
    // 顶层没有已知键：唯一一个「像列表」的值就是它
    if (depth < 2) {
      const cands = Object.values(raw).filter(
        (v) => looksLikeItemArray(v) || looksLikeIndexedMap(v),
      )
      if (cands.length === 1) return norm(cands[0], depth + 1)
    }
    return []
  }
  return norm(raw, depth)
}
