// 离线缓存：让手机在「电脑后端关掉」之后仍能读知识点和题目。
//
// 为什么是 IndexedDB 而不是 Service Worker
// ────────────────────────────────────────
// SW 要求**安全上下文**，规范只信任 https 与 localhost。手机访问的是
// `http://10.250.200.166:3939`（局域网 IP），因此**没有 SW、没有 Cache API**
// （实测见 scripts/android/probe-offline-policy.ts）。
// IndexedDB 不受此限制，在两种源下都可用 —— 所以数据缓存只能建在它上面。
//
// 缓存了什么、为什么这么存
// ────────────────────────
// 缓存的是 **GET 响应的原始 JSON 文本**，键是「路径 + 查询串」。
// 不解析、不拆表：这样一份缓存对任何调用方都等价于一次真实响应，
// 前端各处 `api.xxx()` 无需改动就能命中（见 api.ts 的 req）。
//
// 写放大：只缓存「可缓存」的 GET。判据是 `cacheableGet()`，
// 默认放行、显式排除 —— 因为「离线要能读的东西」比「不能缓存的东西」多得多。
//
// 一致性：每次成功联网写库都会更新 meta.fetchedAt；
// 页面据此显示「离线数据截至什么时候」，避免用户把旧数据当新数据。

const DB_NAME = 'akg-offline'
const DB_VERSION = 1
const STORE = 'http'
const META = 'meta'

/** 全量同步要拉的东西 —— 决定「离线时能看到什么」的唯一清单。 */
export const OFFLINE_BUNDLE: ReadonlyArray<{ path: string; label: string }> = [
  { path: '/api/knowledge/tree?slim=1', label: '知识树' },
  { path: '/api/tags', label: '标签' },
  { path: '/api/review/due', label: '复习队列' },
  { path: '/api/questions?limit=100000', label: '全部题目' },
  { path: '/api/quiz/attempted-questions', label: '已作答记录' },
  { path: '/api/knowledge', label: '全部知识点' },
]

export interface OfflineMeta {
  /** 最近一次成功写入缓存的时间（ms）。0 = 从未同步。 */
  fetchedAt: number
  /** 缓存了多少个请求。 */
  entries: number
  /** 缓存总字节数。 */
  bytes: number
}

let dbPromise: Promise<IDBDatabase | null> | null = null

/** IndexedDB 是否可用（隐私模式 / 老内核可能没有）。 */
export function isOfflineSupported(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null
  } catch {
    return false
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (!isOfflineSupported()) return Promise.resolve(null)
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let req: IDBOpenDBRequest
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION)
    } catch {
      resolve(null)
      return
    }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META)
    }
    req.onsuccess = () => resolve(req.result)
    // 打不开就当没有缓存：所有读写静默降级，绝不让缓存故障影响主流程。
    req.onerror = () => resolve(null)
    req.onblocked = () => resolve(null)
  })
  return dbPromise
}

/**
 * 这个 GET 要不要缓存？
 *
 * 排除两类：
 *   1. 非 GET（写操作，缓存没意义还会掩盖失败）
 *   2. 明显「不可缓存」的：SSE 流、上传、检索/搜索（结果随输入变化，缓存只会给错答案）
 *
 * 其余一律缓存 —— 离线时「多一个能看的接口」远好过「少一个」。
 */
export function cacheableGet(path: string, method: string | undefined): boolean {
  if (method && method !== 'GET') return false
  if (!path.startsWith('/api/')) return false
  const p = path.split('?')[0] ?? path
  // 语义检索 / 词法检索：结果依赖当时索引与查询，离线读旧结果会误导
  if (p.startsWith('/api/search')) return false
  if (p === '/api/recall' || p === '/api/propose') return false
  // 流式与上传
  if (p.includes('/stream')) return false
  if (p === '/api/upload-image') return false
  // 健康检查 / 版本探测：必须实时，缓存会让「在线」判断失真
  if (p === '/health' || p === '/api/version') return false
  return true
}

/** 往某个 store 写一条。失败返回 false，不抛。 */
function idbPut(db: IDBDatabase, store: string, key: string, value: unknown): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, 'readwrite')
      tx.objectStore(store).put(value, key)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
      tx.onabort = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

function idbGet<T>(db: IDBDatabase, store: string, key: string): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, 'readonly')
      const rq = tx.objectStore(store).get(key)
      rq.onsuccess = () => resolve((rq.result as T) ?? null)
      rq.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

function idbDelete(db: IDBDatabase, store: string, key: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, 'readwrite')
      tx.objectStore(store).delete(key)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

function idbClear(db: IDBDatabase, store: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, 'readwrite')
      tx.objectStore(store).clear()
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

function idbAllKeys(db: IDBDatabase, store: string): Promise<string[]> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, 'readonly')
      const rq = tx.objectStore(store).getAllKeys()
      rq.onsuccess = () => resolve((rq.result as string[]) ?? [])
      rq.onerror = () => resolve([])
    } catch {
      resolve([])
    }
  })
}

/** 一条缓存的形状。存 text 而不是对象：读取时按调用方需要再 parse，省掉一次深拷贝。 */
interface CacheEntry {
  text: string
  at: number
}

/** 写入一条响应文本（联网成功时调用）。 */
export async function putCached(path: string, text: string): Promise<void> {
  const db = await openDb()
  if (!db) return
  const ok = await idbPut(db, STORE, path, { text, at: Date.now() } satisfies CacheEntry)
  if (ok) void bumpMeta(db, text.length)
}

/** 读一条缓存文本；没有则 null。 */
export async function getCached(path: string): Promise<string | null> {
  const db = await openDb()
  if (!db) return null
  const hit = await idbGet<CacheEntry>(db, STORE, path)
  return hit && typeof hit.text === 'string' ? hit.text : null
}

/**
 * 从「集合缓存」里按 id 合成单条响应。
 *
 * 为什么需要这个
 * ────────────
 * 全量同步存的是 `/api/knowledge`（1973 条的大数组），
 * 但 UI 点开一条知识点走的是 `api.detail(id)` → `/api/knowledge/<id>`，
 * **URL 不同、缓存键不同**。只按精确键查，离线时每个知识点都打不开 ——
 * 而这恰恰是「离线阅读」的核心功能。
 *
 * 同理 `/api/knowledge/<id>/questions` 与 `/api/questions?limit=100000`
 * 也是不同 URL，离线时题目面板会空着。
 *
 * 设计取向：不做「同步时把 1973 条详情逐个写进缓存」（那会让缓存膨胀到
 * 十几 MB 且同步要跑几分钟），而是**用已缓存的全量集合现场合成**。
 * 合成结果不写回缓存：它随时可由集合重建，写回只会让 meta 计数失真。
 *
 * 覆盖的 URL 模式（都只在精确键未命中时才走）：
 *   /api/knowledge/<id>              → 从 /api/knowledge 里取该条
 *   /api/knowledge/<id>/questions    → 从 /api/questions 里按关联知识点筛
 *   /api/questions/<id>              → 从 /api/questions 里取该条
 */
export async function getCachedByDerivation(path: string): Promise<string | null> {
  const db = await openDb()
  if (!db) return null

  const clean = path.split('?')[0] ?? path
  const query = path.includes('?') ? path.slice(path.indexOf('?')) : ''

  // ── /api/knowledge/<id> ──
  const kDetail = /^\/api\/knowledge\/([^/]+)$/.exec(clean)
  if (kDetail && kDetail[1]) {
    const id = decodeURIComponent(kDetail[1])
    const all = await readCollection<Record<string, unknown>>(db, '/api/knowledge')
    if (!all) return null
    const found = all.find((k) => k['knowledge_id'] === id || k['id'] === id)
    if (!found) return null
    // 与后端 detail 端点同形：{ knowledge, relations, tags, children, md_check }
    // 离线时拿不到 relations / tags 详情，给空数组 —— 前端各处都按「可能为空」处理。
    return JSON.stringify({
      knowledge: found,
      relations: [],
      tags: [],
      children: [],
      md_check: null,
    })
  }

  // ── /api/knowledge/<id>/questions ──
  const kQuestions = /^\/api\/knowledge\/([^/]+)\/questions$/.exec(clean)
  if (kQuestions && kQuestions[1]) {
    const kid = decodeURIComponent(kQuestions[1])
    const all = await readCollection<Record<string, unknown>>(db, '/api/questions?limit=100000')
    if (!all) return null
    const linked = all.filter((q) => matchesKnowledge(q, kid))
    const limitMatch = /[?&]limit=(\d+)/.exec(query)
    const limit = limitMatch?.[1] ? Number(limitMatch[1]) : linked.length
    const slice = linked.slice(0, limit)
    // 后端只有 with_total=1 时才回对象，否则回裸数组。必须照着来，
    // 否则调用方拿到的形状不对（QuestionPanel 两种都处理，但不能赌）。
    if (/[?&]with_total=1/.test(query)) {
      return JSON.stringify({ items: slice, total: linked.length, has_more: slice.length < linked.length })
    }
    return JSON.stringify(slice)
  }

  // ── /api/questions/<id> ──
  const qDetail = /^\/api\/questions\/([^/]+)$/.exec(clean)
  if (qDetail && qDetail[1]) {
    const qid = decodeURIComponent(qDetail[1])
    const all = await readCollection<Record<string, unknown>>(db, '/api/questions?limit=100000')
    if (!all) return null
    const found = all.find((q) => q['question_id'] === qid || q['id'] === qid)
    return found ? JSON.stringify(found) : null
  }

  return null
}

/** 读一个「数组型」集合缓存并解析。 */
async function readCollection<T>(db: IDBDatabase, key: string): Promise<T[] | null> {
  const hit = await idbGet<CacheEntry>(db, STORE, key)
  if (!hit || typeof hit.text !== 'string') return null
  try {
    const parsed = JSON.parse(hit.text) as unknown
    if (Array.isArray(parsed)) return parsed as T[]
    // /api/questions 可能回 { items: [...] }（取决于参数），两种都吃
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)) {
      return (parsed as { items: T[] }).items
    }
    return null
  } catch {
    return null
  }
}

/**
 * 这道题是否关联到该知识点。
 *
 * 后端的关联字段有几个变体（单值 / 数组 / 以及历史遗留的子问归属），
 * 这里全部检查 —— 宁可多匹配一条，也不要离线时漏掉题目。
 */
function matchesKnowledge(q: Record<string, unknown>, kid: string): boolean {
  const single = q['knowledge_id']
  if (typeof single === 'string' && single === kid) return true
  const many = q['knowledge_ids']
  if (Array.isArray(many) && many.includes(kid)) return true
  const rel = q['relate_knowledge_ids']
  if (Array.isArray(rel) && rel.includes(kid)) return true
  const owner = q['owner_knowledge_id']
  if (typeof owner === 'string' && owner === kid) return true
  return false
}

/** 累加 meta 里的计数（不重算全表，避免每次写入都扫库）。 */
async function bumpMeta(db: IDBDatabase, bytes: number): Promise<void> {
  const m = (await idbGet<OfflineMeta>(db, META, 'meta')) ?? {
    fetchedAt: 0,
    entries: 0,
    bytes: 0,
  }
  await idbPut(db, META, 'meta', {
    fetchedAt: Date.now(),
    entries: m.entries + 1,
    bytes: m.bytes + bytes,
  } satisfies OfflineMeta)
}

/** 读离线元信息（UI 用来显示「数据截至 …」）。 */
export async function getOfflineMeta(): Promise<OfflineMeta | null> {
  const db = await openDb()
  if (!db) return null
  return idbGet<OfflineMeta>(db, META, 'meta')
}

/**
 * 重算 meta（全量同步后调用）。
 * 逐条累计而不是读 bumpMeta 的脏值：全量同步会覆盖同一批键，
 * 用增量计数会把「覆盖」当成「新增」，entries 越算越大。
 */
export async function recomputeMeta(): Promise<OfflineMeta | null> {
  const db = await openDb()
  if (!db) return null
  const keys = await idbAllKeys(db, STORE)
  let bytes = 0
  for (const k of keys) {
    const hit = await idbGet<CacheEntry>(db, STORE, k)
    if (hit && typeof hit.text === 'string') bytes += hit.text.length
  }
  const meta: OfflineMeta = { fetchedAt: Date.now(), entries: keys.length, bytes }
  await idbPut(db, META, 'meta', meta)
  return meta
}

export interface SyncProgress {
  path: string
  label: string
  done: number
  total: number
  bytes: number
}

export interface SyncResult {
  ok: boolean
  /** 成功写入的条数 */
  entries: number
  /** 总字节 */
  bytes: number
  /** 失败清单（联网问题时会有内容，但已成功的部分保留） */
  failed: string[]
  meta: OfflineMeta | null
}

/**
 * 全量同步：把「离线要能看的东西」一次性拉下来写进 IndexedDB。
 *
 * 设计取向：
 *   · 逐个串行拉，每拉完一个就写库 —— 中途失败已拉到的部分不浪费
 *   · 单条失败不中断整体（一个接口挂了不该让整次同步归零）
 *   · 拉的是 `OFFLINE_BUNDLE` 里的固定清单，不做花哨的增量：
 *     4.5MB / 0.8 秒（实测），增量复杂度换不来实际收益
 */
export async function syncAll(onProgress?: (p: SyncProgress) => void): Promise<SyncResult> {
  const total = OFFLINE_BUNDLE.length
  let entries = 0
  let bytes = 0
  const failed: string[] = []

  for (let i = 0; i < total; i++) {
    const item = OFFLINE_BUNDLE[i]
    if (!item) continue
    onProgress?.({ path: item.path, label: item.label, done: i, total, bytes })
    try {
      // 显式带 cache: 'no-store'：同步要的是「服务端现在的内容」，
      // 不能拿 HTTP 缓存里的旧响应再存一遍。
      const res = await fetch(item.path, { cache: 'no-store' })
      if (!res.ok) {
        failed.push(`${item.label}（HTTP ${res.status}）`)
        continue
      }
      const text = await res.text()
      await putCached(item.path, text)
      entries += 1
      bytes += text.length
    } catch (e) {
      failed.push(`${item.label}（${(e as Error).message}）`)
    }
  }

  onProgress?.({ path: '', label: '完成', done: total, total, bytes })
  const meta = entries > 0 ? await recomputeMeta() : await getOfflineMeta()
  return { ok: entries > 0, entries, bytes, failed, meta }
}

/** 清空全部离线数据（用户主动清理 / 排查用）。 */
export async function clearOffline(): Promise<boolean> {
  const db = await openDb()
  if (!db) return false
  await idbClear(db, STORE)
  await idbClear(db, META)
  return true
}

// ───────────────────────── 联网状态 ─────────────────────────

type OnlineListener = (online: boolean) => void
const onlineListeners = new Set<OnlineListener>()
let lastOnline = typeof navigator !== 'undefined' ? navigator.onLine !== false : true

/** 当前是否认为「后端可达」。以真实请求成败为准，不单看 navigator.onLine。 */
export function isOnline(): boolean {
  return lastOnline
}

function setOnline(next: boolean): void {
  if (next === lastOnline) return
  lastOnline = next
  for (const fn of onlineListeners) {
    try {
      fn(next)
    } catch {
      /* 单个监听器故障不影响其他 */
    }
  }
}

/** 订阅联网状态变化。返回取消订阅函数。 */
export function subscribeOnline(fn: OnlineListener): () => void {
  onlineListeners.add(fn)
  return () => {
    onlineListeners.delete(fn)
  }
}

/**
 * 请求成功后标记为在线；失败（网络层）标记为离线。
 *
 * 只由 req() 调用。故意不监听 window 的 online/offline 事件：
 * `navigator.onLine` 只反映「网卡有没有连上」，后端进程关掉了它照样说 true，
 * 而我们要的恰恰是「后端在不在」。
 */
export function noteRequestResult(ok: boolean): void {
  setOnline(ok)
}
