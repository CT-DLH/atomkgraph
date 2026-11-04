// 发现页（R13 后续阶段）：知乎式推荐流 + 即时搜索。
//
// 设计要点（依据 docs/13-功能需求.md R13「后续阶段」）：
// - 双 Tab：【推荐】= GET /api/knowledge/feed 的时间倒序卡片流（含面包屑 + 摘要 + 标签）；
//           【搜索】= GET /api/recall 五路 RRF 融合，结果卡额外显示命中通道徽章。
// - 卡片点击 → 复用 App 的 onJump 模式（api.detail → 选中 → 树视图详情），不重复发明本地详情态。
// - 搜索输入 debounce 300ms：recall 会打向量/词法多路，不能逐字符打。
// - feed 与 recall 都可能失败（向量索引未配 key 等），失败必须**显示原因**而不是静默空流。
import { useCallback, useEffect, useRef, useState } from 'react'
import { Search, Sparkles, Loader2, Inbox, Hash, X, ChevronDown, AlertCircle } from 'lucide-react'
import { api, type FeedItem, type RecallHit } from '../api.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'
import { Badge } from './ui/badge.js'

type Tab = 'recommend' | 'search'

const PAGE_SIZE = 20

/** 命中通道 → 中文短标签（recall 的 diagnostics/来源展示用）。 */
const CHANNEL_LABEL: Record<string, string> = {
  hash: '同义hash',
  title: '标题',
  lexical: '词法',
  vector: '语义',
  tag: '标签',
}

const fmtTime = (iso: string): string => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 相对时间：「3 分钟前」比时间戳更像推荐流卡片。 */
const fmtAgo = (iso: string): string => {
  const ms = Date.now() - new Date(iso).getTime()
  if (Number.isNaN(ms)) return '—'
  const min = Math.floor(ms / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.floor(hour / 24)
  if (day < 30) return `${day} 天前`
  return fmtTime(iso).slice(0, 10)
}

export function DiscoverPanel({ onJump }: { /** 点击卡片 → 跳到该知识点详情（树干详情视图）。 */ onJump: (id: string) => void }) {
  const [tab, setTab] = useState<Tab>('recommend')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<'recent' | 'updated'>('recent')
  const [excludeOrphans, setExcludeOrphans] = useState(false)

  const [items, setItems] = useState<FeedItem[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [hits, setHits] = useState<RecallHit[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searched, setSearched] = useState(false)

  const loadFeed = useCallback(
    async (offset = 0, append = false) => {
      if (append) setLoadingMore(true)
      else setLoading(true)
      setError(null)
      try {
        const r = await api.feed({ limit: PAGE_SIZE, offset, sort, excludeOrphans })
        setItems((prev) => (append ? [...prev, ...r.items] : r.items))
        setTotal(r.total)
      } catch (e) {
        setError((e as Error).message)
      } finally {
        setLoading(false)
        setLoadingMore(false)
      }
    },
    [sort, excludeOrphans],
  )

  useEffect(() => {
    if (tab === 'recommend') void loadFeed(0, false)
  }, [tab, loadFeed])

  // 搜索 debounce：recall 走多路向量/词法，不能逐字符请求
  const timerRef = useRef<number | null>(null)
  useEffect(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current)
    const q = query.trim()
    if (q.length === 0) {
      setHits([])
      setSearched(false)
      setSearchError(null)
      return
    }
    timerRef.current = window.setTimeout(() => {
      setSearching(true)
      setSearchError(null)
      setSearched(true)
      api
        .recall(q, 20)
        .then((r) => setHits(r.candidates))
        .catch((e) => setSearchError((e as Error).message))
        .finally(() => setSearching(false))
    }, 300)
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current)
    }
  }, [query])

  const hasMore = items.length < total
  const activeQuery = query.trim()

  // 自动切到搜索 tab：用户**开始打字**时（空 → 非空）切一次。
  // 只认这一跳而不是「有 query 就锁死在搜索」，否则用户切回推荐 tab 会被反复抢回去。
  const wasEmpty = useRef(true)
  useEffect(() => {
    const empty = activeQuery.length === 0
    if (!empty && wasEmpty.current && tab === 'recommend') setTab('search')
    wasEmpty.current = empty
  }, [activeQuery, tab])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* ---- 顶部：搜索框 + Tab ---- */}
      <div className="shrink-0 border-b border-input px-4 pb-3 pt-3">
        <div className="relative mx-auto max-w-3xl">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-10 pl-9 pr-9"
            placeholder="搜索知识点（语义 + 词法 + 标签多路召回）"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-accent"
              onClick={() => setQuery('')}
              aria-label="清空搜索"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <div className="mx-auto mt-2 flex max-w-3xl items-center gap-2">
          <Button
            variant={tab === 'recommend' ? 'default' : 'ghost'}
            size="sm"
            className="h-7"
            onClick={() => setTab('recommend')}
          >
            <Sparkles className="mr-1 h-3.5 w-3.5" />
            推荐
          </Button>
          <Button variant={tab === 'search' ? 'default' : 'ghost'} size="sm" className="h-7" onClick={() => setTab('search')}>
            <Search className="mr-1 h-3.5 w-3.5" />
            搜索
          </Button>

          {tab === 'recommend' && (
            <div className="ml-auto flex items-center gap-2">
              <select
                className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                value={sort}
                onChange={(e) => setSort(e.target.value as 'recent' | 'updated')}
                aria-label="排序方式"
              >
                <option value="recent">最近入库</option>
                <option value="updated">最近更新</option>
              </select>
              <label className="flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground">
                <input
                  type="checkbox"
                  checked={excludeOrphans}
                  onChange={(e) => setExcludeOrphans(e.target.checked)}
                />
                隐藏暂存区
              </label>
            </div>
          )}
          {tab === 'search' && searched && (
            <span className="ml-auto text-[11px] text-muted-foreground">
              {searching ? '检索中…' : `${hits.length} 条结果`}
            </span>
          )}
        </div>
      </div>

      {/* ---- 内容区 ---- */}
      <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
        <div className="mx-auto max-w-3xl">
          {tab === 'recommend' ? (
            <>
              {loading && <Centered>加载推荐流…</Centered>}
              {!loading && error && <ErrorBox msg={error} retry={() => void loadFeed(0, false)} />}
              {!loading && !error && items.length === 0 && (
                <Empty icon={<Sparkles className="h-5 w-5" />}>
                  还没有知识点。到「创作」页写下第一篇，发布后会出现在这里。
                </Empty>
              )}
              {items.map((it) => (
                <FeedCard key={it.knowledge_id} item={it} onClick={() => onJump(it.knowledge_id)} />
              ))}
              {hasMore && (
                <div className="flex justify-center py-3">
                  <Button variant="outline" size="sm" onClick={() => void loadFeed(items.length, true)} disabled={loadingMore}>
                    {loadingMore ? (
                      <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                    ) : (
                      <ChevronDown className="mr-1 h-4 w-4" />
                    )}
                    加载更多（还有 {total - items.length} 条）
                  </Button>
                </div>
              )}
            </>
          ) : (
            <>
              {activeQuery.length === 0 && !searched && (
                <Empty icon={<Search className="h-5 w-5" />}>输入关键词开始搜索</Empty>
              )}
              {searching && <Centered>检索中…</Centered>}
              {!searching && searchError && <ErrorBox msg={searchError} />}
              {!searching && !searchError && searched && hits.length === 0 && (
                <Empty icon={<Inbox className="h-5 w-5" />}>没有找到相关知识点</Empty>
              )}
              {hits.map((h) => (
                <RecallCard key={h.knowledge_id} hit={h} onClick={() => onJump(h.knowledge_id)} />
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- 卡片组件

function FeedCard({ item, onClick }: { item: FeedItem; onClick: () => void }) {
  return (
    <button
      className="mb-2 block w-full rounded-lg border border-input bg-background px-3 py-2.5 text-left transition-colors hover:bg-accent"
      onClick={onClick}
    >
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.title}</span>
        {item.is_orphan && (
          <Badge variant="secondary" className="shrink-0 px-1 text-[10px]">
            <Inbox className="mr-0.5 h-2.5 w-2.5" />
            暂存区
          </Badge>
        )}
        {item.edit_count === 0 && (
          <Badge variant="secondary" className="shrink-0 px-1 text-[10px]">
            未审
          </Badge>
        )}
      </div>
      {item.path && (
        <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{item.path}</div>
      )}
      {item.excerpt && (
        <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">{item.excerpt}</div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <Badge variant="outline" className="px-1 text-[10px]">
          {item.knowledge_type}
        </Badge>
        {item.tags.map((t) => (
          <span key={t} className="rounded bg-secondary px-1 text-[10px] text-muted-foreground">
            #{t}
          </span>
        ))}
        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">{fmtAgo(item.create_time)}</span>
      </div>
    </button>
  )
}

function RecallCard({ hit, onClick }: { hit: RecallHit; onClick: () => void }) {
  return (
    <button
      className="mb-2 block w-full rounded-lg border border-input bg-background px-3 py-2.5 text-left transition-colors hover:bg-accent"
      onClick={onClick}
    >
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{hit.title}</span>
        <span className="shrink-0 text-[10px] text-muted-foreground">{Math.round(hit.score * 100)}</span>
      </div>
      {hit.path && <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{hit.path}</div>}
      {hit.excerpt && (
        <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">{hit.excerpt}</div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        {hit.sources.map((s) => (
          <Badge key={s} variant="secondary" className="px-1 text-[10px]">
            <Hash className="mr-0.5 h-2.5 w-2.5" />
            {CHANNEL_LABEL[s] ?? s}
          </Badge>
        ))}
        {hit.tags.map((t) => (
          <span key={t} className="rounded bg-secondary px-1 text-[10px] text-muted-foreground">
            #{t}
          </span>
        ))}
      </div>
    </button>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      {children}
    </div>
  )
}

function Empty({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
      {icon}
      {children}
    </div>
  )
}

function ErrorBox({ msg, retry }: { msg: string; retry?: () => void }) {
  return (
    <div className="flex items-center gap-2 rounded border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
      <AlertCircle className="h-4 w-4 shrink-0" />
      <span className="flex-1">{msg}</span>
      {retry && (
        <Button variant="outline" size="sm" className="h-6" onClick={retry}>
          重试
        </Button>
      )}
    </div>
  )
}
