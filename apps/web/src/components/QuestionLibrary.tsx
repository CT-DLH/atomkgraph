// 题库视图（R61）：完整题目的独立视图。
//
// 知识点详情页只显示前 3 条配套题（见 QuestionPanel 的 KNOWLEDGE_PREVIEW_LIMIT），
// 完整题目在这里看。视图分两层维度，刻意解耦：
//
//   范围（怎么区分数学和计算机的题）      切法（两个 Tab）
//   ├ 全部 291                            ├ 按卷   —— 来源分组（2025 期末 / 考研真题 / 散题池）
//   ├ 数学 68                             └ 按知识点 —— 微积分 → 极限 18 / 微分学 22 …
//   ├ 计算机 205
//   └ 未关联 18
//
// 三条设计决定（都来自实测，见 memory.md 的 R61 段）：
//
// ① **范围 = 知识点子树，不是学科字段**。库里没有学科字段，只有 parent_id 树。
//    `题 ∈ 范围 ⟺ 它的任一活关联知识点落在 subtree(范围)`。所以左侧是一棵可下钻的树，
//    不是一个学科下拉框。
//
// ② **排序与筛选全在后端**。前端不自己算层级、不自己排序——两处各算一份必然漂移
//    （详情页前 3 条与这里前 3 条不一致，用户不知道信哪个）。这里的 `items` 是
//    后端按 `compareQuestions` 排好的原序。
//
// ③ **「未关联」永远显示**，哪怕 0 题。实测 18 道题没有任何活关联（12 道零关联 +
//    6 道只有失效关联），它们是这个入口的唯一用户；藏起来等于丢 6% 的题。

import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ChevronRight, FileText, Layers, Loader2, RefreshCw, Search } from 'lucide-react'
import { api, type QuestionRow, type QuestionFacets, type QuestionViewParams } from '../api.js'
import { QuestionCard } from './QuestionPanel.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'
import { cn } from '../lib/utils.js'
import { MASTERY_FLAG_LABELS } from '@atomkgraph/shared'
import type { MasteryFlag } from '@atomkgraph/shared'

/** 层级标签（与后端 `TIER_LABEL` 同口径，前端只在徽标上用）。 */
const TIER_LABEL: Record<string, string> = {
  basic: '基础',
  comprehensive: '综合',
  unlinked: '未关联',
}

/**
 * 排序名（折叠摘要条用）。
 * 与 `<select>` 里的选项一一对应 —— 两处分开写会漂：
 * 摘要显示「先易后难」而下拉实际是「基础题优先」时，用户会以为排序没生效。
 * 默认项 priority 不显示在摘要里（它是基线，不用强调）。
 */
const SORT_LABEL: Record<string, string> = {
  priority: '基础题优先',
  coverage_desc: '综合题优先',
  difficulty_desc: '先易后难',
  difficulty_asc: '先难后易',
  paper_order: '卷面顺序',
  recent: '最近录入',
}

const TIER_STYLE: Record<string, string> = {
  basic: 'bg-secondary text-secondary-foreground',
  comprehensive: 'border-primary/40 text-primary',
  unlinked: 'border-destructive/40 text-destructive',
}

type Tab = 'paper' | 'knowledge'

/** 页大小。与后端 MAX_LIMIT(200) 对齐，别写更大——后端会钳到 200。 */
const PAGE_SIZE = 50

export function QuestionLibrary({
  scope: nodeScope,
  onScopeClear,
  onJump,
}: {
  /**
   * 当前范围 = **侧栏选中的那个知识点** id，`'all'` = 没选中任何节点。
   *
   * 由 App 的 `selected` 直接派生（R61-P3）。刻意不再有自己的 scope 状态、
   * 也不再往 URL 写第二个参数：「在读哪个知识点」和「题库看哪个范围」本来就是
   * 同一件事，两套状态早晚会漂成「详情页在读微积分、题库却停在数学」这种对不上。
   */
  scope: string
  /** 回到「全部」= 取消节点选中（同一个概念的另一种说法，不是第二个状态）。 */
  onScopeClear: () => void
  onJump?: (knowledgeId: string) => void
}) {
  /**
   * 「未关联」是虚拟范围，不是知识点节点 → 不占 node、不进 URL，
   * 只是本视图里的一个临时开关；点侧栏节点或「× 全部」都会退出它。
   */
  const [unlinkedOnly, setUnlinkedOnly] = useState(false)
  const scope = unlinkedOnly ? 'unassigned' : nodeScope
  const [tab, setTab] = useState<Tab>('paper')
  const [includeSubtree, setIncludeSubtree] = useState(true)
  const [singleDomain, setSingleDomain] = useState(false)
  const [tiers, setTiers] = useState<string[]>([])
  const [types, setTypes] = useState<string[]>([])
  const [bands, setBands] = useState<string[]>([])
  const [masteryFilter, setMasteryFilter] = useState<MasteryFlag | undefined>(undefined)
  const [paperId, setPaperId] = useState<string | undefined>(undefined)
  const [onlyStale, setOnlyStale] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [sort, setSort] = useState<QuestionViewParams['sort']>('priority')

  /**
   * 顶部面板（Tab + 范围 + 排序 + 筛选条）是否收起。
   *
   * 手机上这块占近半屏（实测约 380px / 915px），题目几乎看不到 ——
   * 而它的使用频率是「进来调一次，然后一直往下刷」，所以默认在窄屏收起。
   *
   * 判据用 `matchMedia` 而不是 CSS `display:none`：折叠是**行为**，
   * 需要在 JS 里知道当前是展开还是收起，才能决定「摘要条上显示什么」。
   * 桌面端保持展开（那里有足够空间，且用户常边调边看）。
   */
  const [panelOpen, setPanelOpen] = useState(() => {
    try {
      return !window.matchMedia('(max-width: 767px)').matches
    } catch {
      return true
    }
  })

  /**
   * 已生效的筛选条件摘要（折叠时显示在一条窄条上）。
   *
   * 为什么必须有：折叠后如果只剩「筛选」两个字，用户看到的是
   * 「范围内 1326 题 → 只剩 120 道」，却不知道是被什么筛掉的，
   * 会怀疑数据丢了一部分。把条件摆出来才不会误判。
   *
   * 注意「含子孙」只在**关掉**时才进摘要：它的默认值是 true，
   * 属于基线行为而不是用户设的条件。无条件把它写进摘要，会让
   * 「清空筛选」后摘要依然非空，看起来像没清干净。
   */
  const activeFilters = useMemo(() => {
    const out: string[] = []
    if (!includeSubtree) out.push('不含子孙')
    if (singleDomain) out.push('单一领域')
    if (tiers.length) out.push(`层级 ${tiers.length}`)
    if (types.length) out.push(`题型 ${types.length}`)
    if (bands.length) out.push(`难度 ${bands.length}`)
    if (masteryFilter) out.push(`手动标记：${MASTERY_FLAG_LABELS[masteryFilter]}`)
    if (onlyStale) out.push('关联失效')
    if (keyword.trim()) out.push(`关键词「${keyword.trim()}」`)
    // noUncheckedIndexedAccess：索引结果可能是 undefined，显式判空
    const so = sort ? SORT_LABEL[sort] : undefined
    if (so && sort !== 'priority') out.push(so)
    return out
  }, [includeSubtree, singleDomain, tiers, types, bands, masteryFilter, onlyStale, keyword, sort])

  const [items, setItems] = useState<QuestionRow[]>([])
  const [total, setTotal] = useState(0)
  const [scopeTotal, setScopeTotal] = useState(0)
  const [cursor, setCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [facets, setFacets] = useState<QuestionFacets | null>(null)
  /** 当前范围的标题与路径（后端随列表返回，面包屑用，不用前端再拼一次树）。 */
  const [scopeInfo, setScopeInfo] = useState<{ title: string; path: string }>({
    title: '全部',
    path: '',
  })
  /** 分组数据（后端算，归属口径与答题记掌握度同源）。 */
  const [paperGroups, setPaperGroups] = useState<
    Array<{
      paper_id: string
      title: string
      kind: string
      year: number | null
      question_count: number
      tiers: Record<string, number>
      parts: Array<{ part_id: string; title: string; order: number; count: number }>
    }>
  >([])
  const [knGroups, setKnGroups] = useState<
    Array<{ knowledge_id: string; title: string; path: string; direct: number; subtree: number }>
  >([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  /**
   * 已作答题目 id 集合（一次拉全库，标在卡片上区分「做过 / 没做过」）。
   *
   * 刻意做成**一次批量请求**而不是每张卡片自己查历史：题库一页 50 题，
   * 逐题查就是 50 个请求（详情页预览还想复用，会变成 N+1）。后端走一条
   * `SELECT DISTINCT question_id` 覆盖索引，前端 `new Set` 命中是 O(1)。
   * 离线时由 `reqWithOffline` 从缓存回退，断网也能看到之前的作答标记。
   */
  const [attemptedIds, setAttemptedIds] = useState<Set<string>>(() => new Set())
  const loadAttempted = useCallback(async () => {
    try {
      const ids = await api.attemptedQuestionIds()
      setAttemptedIds(new Set(ids))
    } catch {
      /* 标记是增强信息，拉不到就全部显示未作答 */
    }
  }, [])
  useEffect(() => {
    void loadAttempted()
  }, [loadAttempted])

  /**
   * R61-P5：多选归卷（散题 → 某卷）。
   *
   * 这是「卷只在录入时设置」方案的**配套件**：不补这个入口，
   * 存量 291 道散题永远进不了卷（只能靠 API 手工调用）。
   */
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [foldBusy, setFoldBusy] = useState(false)
  const [foldMsg, setFoldMsg] = useState<string | null>(null)
  const [foldTarget, setFoldTarget] = useState<string>('') // 目标卷 id；'' = 新建
  /**
   * 归卷后的刷新触发器。
   *
   * ⚠️ 必须**同时**刷新「卷分组」和「题列表」：只刷题列表的话，
   * 下拉框里的卷列表还是旧的——刚建的卷选不到，用户会以为归卷失败
   * （实测症状：「归卷成功」提示出现了，但下一次想归入同一张卷时
   * 下拉里没有它，于是又新建了一张，卷越建越多）。
   */
  const [foldRefreshKey, setFoldRefreshKey] = useState(0)

  // 范围由侧栏驱动，所以换节点/清范围时面包屑要跟着换；
  // 先置成占位（'全部'），列表回来后由 load() 覆盖成真标题。
  useEffect(() => {
    if (scope === 'all') setScopeInfo({ title: '全部', path: '' })
    else if (scope === 'unassigned') setScopeInfo({ title: '未关联', path: '' })
  }, [scope])

  // 侧栏换了节点 → 退出「未关联」开关：那是上一次在本视图里点出来的临时状态，
  // 用户已经明确指向另一个节点了，不该继续把题限定在未关联上。
  useEffect(() => {
    setUnlinkedOnly(false)
  }, [nodeScope])

  /**
   * 组装查询参数。
   *
   * `paperId` 的坑：空串 = **只看散题池**，`undefined` = 不限。
   * 所以不能写 `paperId: paperId || undefined`（那会把「散题池」变成「不限」）。
   */
  const params = useMemo(
    (): QuestionViewParams => ({
      scope,
      includeSubtree,
      singleDomain,
      ...(tiers.length ? { tiers } : {}),
      ...(types.length ? { types } : {}),
      ...(bands.length ? { bands } : {}),
      ...(paperId !== undefined ? { paperId } : {}),
      ...(masteryFilter !== undefined ? { masteryFlag: masteryFilter } : {}),
      ...(onlyStale ? { staleOnly: true } : {}),
      ...(keyword.trim() ? { q: keyword.trim() } : {}),
      sort,
      limit: PAGE_SIZE,
      withFacets: true,
    }),
    [scope, includeSubtree, singleDomain, tiers, types, bands, paperId, masteryFilter, onlyStale, keyword, sort],
  )

  const load = useCallback(
    async (opts: { append?: boolean; cursor?: string | null } = {}) => {
      setBusy(true)
      setErr(null)
      try {
        const r = await api.questionView({
          ...params,
          ...(opts.append && opts.cursor ? { cursor: opts.cursor } : {}),
        })
        setItems((prev) => (opts.append ? [...prev, ...r.items] : r.items))
        setTotal(r.total)
        setScopeTotal(r.scope.total)
        setScopeInfo({ title: r.scope.title, path: r.scope.path })
        setCursor(r.next_cursor)
        setHasMore(r.has_more)
        if (r.facets) setFacets(r.facets)
      } catch (e) {
        setErr((e as Error).message)
      } finally {
        setBusy(false)
      }
    },
    [params],
  )

  /**
   * 手动标记题目的掌握度（不熟练 / 不会 / 取消）。
   *
   * ⚠️ 必须声明在 `load` **之后**：依赖数组在渲染时立即求值，
   * 写在 `load` 之前会触发 TDZ（`Cannot access 'load' before initialization`），
   * 整个题库视图白屏。
   */
  const markMastery = useCallback(
    async (questionId: string, flag: MasteryFlag | '') => {
      try {
        await api.updateQuestion(questionId, { mastery_flag: flag as MasteryFlag | '' })
        void load()
        void loadAttempted()
      } catch (e) {
        setErr((e as Error).message)
      }
    },
    [load, loadAttempted],
  )

  // 任一筛选变化 → 重新从第一页拉
  useEffect(() => {
    void load()
  }, [load])

  // 卷列表（Tab 切到按卷时才拉）
  useEffect(() => {
    if (tab !== 'paper') return
    void api
      .questionGroupsByPaper({ scope, includeSubtree })
      .then((r) =>
        setPaperGroups(
          r.groups.map((g) => ({
            paper_id: g.paper_id,
            title: g.title,
            kind: g.kind,
            year: g.year,
            question_count: g.question_count,
            tiers: g.tiers,
            parts: g.parts.map((p) => ({
              part_id: p.part_id,
              title: p.title,
              order: p.sort_order,
              count: p.count,
            })),
          })),
        ),
      )
      .catch(() => setPaperGroups([]))
  }, [tab, scope, includeSubtree, foldRefreshKey])

  // 知识点分组（Tab 切到按知识点时才拉）
  useEffect(() => {
    if (tab !== 'knowledge') return
    void api
      .questionKnowledgeGroups({ scope, includeSubtree })
      .then((r) => setKnGroups(r.groups))
      .catch(() => setKnGroups([]))
  }, [tab, scope, includeSubtree])

  const toggleIn = (arr: string[], set: (v: string[]) => void, key: string): void => {
    set(arr.includes(key) ? arr.filter((x) => x !== key) : [...arr, key])
  }

  /** 重置全部筛选（范围保留——用户切范围是有意的）。 */
  const resetFilters = (): void => {
    setTiers([])
    setTypes([])
    setBands([])
    setMasteryFilter(undefined)
    setPaperId(undefined)
    setOnlyStale(false)
    setKeyword('')
    setSingleDomain(false)
  }

  /** 勾选/取消一道题（多选归卷用）。 */
  const toggleSelect = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /**
   * 把选中题归入卷（或新建卷后归入）。
   *
   * 目标卷为空 + 填了标题 → 新建卷；否则归入已有卷。
   * 归卷后 `paper_order` 由**后端**顺序生成（前端不传顺序——传了就会与已有题撞号）。
   */
  const doFold = async (): Promise<void> => {
    if (selected.size === 0) return
    setFoldBusy(true)
    setFoldMsg(null)
    try {
      let paperId = foldTarget
      if (!paperId) {
        const title = window.prompt('新建卷的标题（如「2025 春季 微积分期末」）')?.trim()
        if (!title) {
          setFoldBusy(false)
          return
        }
        const created = await api.createPaper({ title, kind: 'manual', confirmed: true })
        paperId = created.paper_id
      }
      const r = await api.attachQuestionsToPaper(paperId, {
        question_ids: [...selected],
      })
      setFoldMsg(
        `已归卷 ${r.attached} 题` +
          (r.missing.length ? `，${r.missing.length} 题不存在` : '') +
          (r.ok ? '' : '（部分失败）'),
      )
      setSelected(new Set())
      // 归卷后刷新：题列表 + 卷分组都要刷（理由见 foldRefreshKey 的声明处）。
      // 新建了卷时把它设成下一次的默认目标，避免用户重复新建同一张卷。
      setFoldRefreshKey((k) => k + 1)
      if (!foldTarget) setFoldTarget(paperId)
      void load()
    } catch (e) {
      setFoldMsg('归卷失败：' + (e as Error).message)
    } finally {
      setFoldBusy(false)
    }
  }

  // 按卷分组（前端只做「按 paper 分桶」的展示分组，顺序仍按后端给的优先级序）
  const byPaper = useMemo(() => {
    const groups = new Map<string, { title: string; paperId: string; rows: QuestionRow[] }>()
    for (const r of items) {
      const key = r.paper?.paper_id ?? ''
      const g = groups.get(key) ?? {
        title: r.paper?.title ?? '散题池（未归卷）',
        paperId: key,
        rows: [],
      }
      g.rows.push(r)
      groups.set(key, g)
    }
    return [...groups.values()]
  }, [items])

  /** 未关联题数（facets 的 scopes 里那条虚拟范围）。facets 未到先按 0，不阻塞列表。 */
  const unlinkedCount = facets?.scopes.find((s) => s.key === 'unassigned')?.count ?? 0

  return (
    <div className="flex h-full min-h-0 gap-3 p-3">
      {/* ---------- 题列表（范围来自侧栏，这里不再有第二套导航） ---------- */}
      <main className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {/* 面包屑：我在哪个范围 + 一键回到全部。范围是侧栏改的，
              这里必须能看见、也能退出，否则用户会以为列表「凭空少了大半」。 */}
          <h2 className="text-sm font-semibold">
            题库
            {scope !== 'all' && (
              <>
                <span className="text-muted-foreground"> · </span>
                <span title={scopeInfo.path || undefined}>{scopeInfo.title}</span>
              </>
            )}
          </h2>
          {scope !== 'all' && (
            <button
              type="button"
              className="text-xs text-muted-foreground hover:text-foreground hover:underline"
              onClick={() => {
                setUnlinkedOnly(false)
                onScopeClear()
              }}
              title="清除范围，看整个题库"
            >
              × 全部
            </button>
          )}
          {/* Tab 切换：两种切法。折叠时也保留 —— 它是「切法」不是「筛选」，
              且空间只占一行，收起来会让用户以为只有按卷一种看法。 */}
          <div className="flex rounded-md border border-input p-0.5">
            {(
              [
                ['paper', '按卷', FileText],
                ['knowledge', '按知识点', Layers],
              ] as const
            ).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={cn(
                  'flex items-center gap-1 rounded px-2 py-0.5 text-xs',
                  tab === key ? 'bg-primary text-primary-foreground' : 'hover:bg-accent',
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </div>
          <span className="text-xs text-muted-foreground">
            范围内 {scopeTotal} 题
            {total !== scopeTotal ? ` · 筛出 ${total}` : ''}
          </span>

          {/* 折叠开关：手机上是「省半屏」，桌面上是「专心刷题」。
              放在标题行（永远可见），不放进被折叠的区域里 ——
              否则收起后用户找不到展开入口，等于把自己锁死。 */}
          <button
            type="button"
            className="akg-panel-toggle ml-auto flex items-center gap-1 rounded-md border border-input px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setPanelOpen((v) => !v)}
            aria-expanded={panelOpen}
            title={panelOpen ? '收起筛选面板，给题目让出空间' : '展开筛选面板'}
          >
            <span>{panelOpen ? '收起筛选' : '筛选'}</span>
            <span className="text-[10px]">{panelOpen ? '▲' : '▼'}</span>
          </button>
        </div>

        {/* 折叠时显示已生效的条件：不摆出来，用户看到题变少却不知为何 */}
        {!panelOpen && activeFilters.length > 0 && (
          <div className="akg-filter-summary flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
            <span>筛选：</span>
            {activeFilters.map((f) => (
              <span key={f} className="rounded border border-input px-1.5 py-0.5">
                {f}
              </span>
            ))}
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={resetFilters}
              title="清空全部筛选条件"
            >
              清空
            </button>
          </div>
        )}

        {/* ---- 可折叠区：范围开关 / 排序 / 详细筛选条 ---- */}
        <div className={cn('akg-filter-panel flex flex-col gap-2', !panelOpen && 'hidden')}>
          <div className="flex flex-wrap items-center gap-2">
            {/* 两个视图开关（原先在左栏里；左栏没了，它们跟「范围」无关，是切法） */}
            <label
              className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground"
              title="实测题都挂在叶子节点上，父节点直接挂 0 题"
            >
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-primary"
                checked={includeSubtree}
                onChange={(e) => setIncludeSubtree(e.target.checked)}
              />
              含子孙
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-primary"
                checked={singleDomain}
                onChange={(e) => setSingleDomain(e.target.checked)}
              />
              只看单一领域
            </label>
            <div className="ml-auto flex items-center gap-2">
              <select
                className="h-7 rounded-md border border-input bg-transparent px-2 text-xs"
                value={sort}
                onChange={(e) => setSort(e.target.value as QuestionViewParams['sort'])}
                title="默认「基础题优先 → 综合题按关联知识点数升序 → 未关联」"
              >
                <option value="priority">基础题优先</option>
                <option value="coverage_desc">综合题优先</option>
                <option value="difficulty_desc">先易后难</option>
                <option value="difficulty_asc">先难后易</option>
                <option value="paper_order">卷面顺序</option>
                <option value="recent">最近录入</option>
              </select>
              <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => void load()} disabled={busy}>
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              </Button>
            </div>
          </div>
        </div>

        {/* 两个「常驻但不能省」的入口并排放一行：
              ① 未关联提示条 —— 那 18 道题必须有入口（12 道零关联 + 6 道只有失效关联），
                 且这是个异常提示，收起来等于把 6% 的题藏了；
              ② 多选归卷 —— 存量散题归进卷的唯一入口，收起来等于功能消失。
            窄屏上它们各占一行太浪费（合计 50px），并排后省一半。 */}
        <div className="akg-questions-actions">
          {scope !== 'unassigned' && (
            <button
              type="button"
              onClick={() => setUnlinkedOnly(true)}
              className="flex items-center gap-1.5 rounded-md border border-destructive/40 px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
              title="没有任何活关联的题：无法按知识点训练，也无法记掌握度"
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              未关联
              <span className="font-medium">{unlinkedCount}</span>
              题
            </button>
          )}
          <Button
            variant={selectMode ? 'default' : 'outline'}
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => {
              setSelectMode((v) => !v)
              setSelected(new Set())
              setFoldMsg(null)
            }}
          >
            {selectMode ? `取消多选（${selected.size}）` : '多选归卷'}
          </Button>
        </div>

        {/* 筛选条：facet 计数在「除自己之外」的条件下算，所以勾了基础题、
            综合题的计数仍在（否则用户以为综合题一道都没有） */}
        <div className={cn('akg-filter-panel flex-col gap-2', !panelOpen ? 'hidden' : 'flex')}>
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-input p-2">
            <FacetGroup
              label="层级"
              items={facets?.tiers ?? []}
              selected={tiers}
              onToggle={(k) => toggleIn(tiers, setTiers, k)}
            />
            <FacetGroup
              label="题型"
              items={facets?.types ?? []}
              selected={types}
              onToggle={(k) => toggleIn(types, setTypes, k)}
            />
            <FacetGroup
              label="难度"
              items={facets?.bands ?? []}
              selected={bands}
              onToggle={(k) => toggleIn(bands, setBands, k)}
            />
            {/* 手动掌握度标记筛选（单选）：不熟练 / 不会 */}
            <div className="flex items-center gap-1">
              <span className="text-[11px] text-muted-foreground">手动标记</span>
              {[
                { value: 'unfamiliar', label: '不熟练' },
                { value: 'weak', label: '不会' },
              ].map((m) => (
                <button
                  key={m.value}
                  type="button"
                  onClick={() => setMasteryFilter(masteryFilter === m.value ? undefined : m.value)}
                  className={cn(
                    'rounded-full border px-2 py-0.5 text-[10px]',
                    masteryFilter === m.value
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-input text-muted-foreground hover:bg-accent',
                  )}
                >
                  {m.label}
                </button>
              ))}
              {masteryFilter && (
                <button
                  type="button"
                  onClick={() => setMasteryFilter(undefined)}
                  className="text-[10px] text-primary hover:underline"
                >
                  × 清除
                </button>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <Search className="h-3.5 w-3.5 text-muted-foreground" />
              <Input
                className="h-7 w-40 text-xs"
                placeholder="题干/概述关键词"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
            </div>
            <label className="flex cursor-pointer items-center gap-1 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-primary"
                checked={onlyStale}
                onChange={(e) => setOnlyStale(e.target.checked)}
              />
              关联已失效
            </label>
            <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={resetFilters}>
              清空筛选
            </Button>
          </div>
        </div>

        {/* 多选模式的操作条 */}
        {selectMode && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-primary/40 bg-primary/5 p-2">
            <span className="text-xs">已选 {selected.size} 题</span>
            <select
              className="h-7 rounded-md border border-input bg-transparent px-2 text-xs"
              value={foldTarget}
              onChange={(e) => setFoldTarget(e.target.value)}
            >
              <option value="">＋ 新建卷…</option>
              {paperGroups
                .filter((p) => p.paper_id !== '')
                .map((p) => (
                  <option key={p.paper_id} value={p.paper_id}>
                    归入「{p.title}」（{p.question_count} 题）
                  </option>
                ))}
            </select>
            <Button
              size="sm"
              className="h-7 text-xs"
              disabled={selected.size === 0 || foldBusy}
              onClick={() => void doFold()}
            >
              {foldBusy ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : null}
              归卷
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs"
              // 刻意**不**跟着 selected.size 禁用：这个按钮的用途就是「一题没选时
              // 一键选中本页全部」。原先写成 `disabled={selected.size === 0}`，
              // 于是刚进多选模式时它点不动，必须先手工勾一格才能全选（真机验证抓到的）。
              disabled={items.length === 0}
              onClick={() => setSelected(new Set(items.map((i) => i.question_id)))}
            >
              全选本页
            </Button>
            {foldMsg && <span className="text-xs text-muted-foreground">{foldMsg}</span>}
          </div>
        )}

        {err && (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive">
            {err}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto">
          {items.length === 0 && !busy ? (
            <div className="p-6 text-center text-sm text-muted-foreground">
              {scope === 'unassigned' ? '没有未关联的题 🎉' : '该范围内没有符合条件的题目'}
            </div>
          ) : tab === 'paper' ? (
            // ---- 按卷：按 paper 分桶。散题池也作为一个桶出现（**永远显示**） ----
            <div className="flex flex-col gap-3">
              {byPaper.map((g) => {
                // 卷头信息取自后端分组（含大题分解与层级分布）；后端没有的（本页新出现的桶）
                // 就退回前端从 rows 现算——但那只影响标题，不影响任何统计。
                const meta = paperGroups.find((p) => p.paper_id === g.paperId)
                return (
                  <section key={g.paperId || '__loose__'}>
                    <div className="sticky top-0 z-10 mb-1 flex flex-wrap items-center gap-2 bg-background/95 py-1 backdrop-blur">
                      <button
                        type="button"
                        className="flex items-center gap-1 text-xs font-medium hover:underline"
                        onClick={() => setPaperId(g.paperId)}
                        title="只看这一卷"
                      >
                        {g.paperId === '' && <AlertTriangle className="h-3.5 w-3.5 text-muted-foreground" />}
                        {meta?.title ?? g.title}
                      </button>
                      {meta?.year ? <span className="text-[11px] text-muted-foreground">{meta.year}</span> : null}
                      <span className="text-[11px] text-muted-foreground">
                        {meta?.question_count ?? g.rows.length} 题
                        {meta?.tiers
                          ? ` · 基础 ${meta.tiers.basic ?? 0} / 综合 ${meta.tiers.comprehensive ?? 0}`
                          : ''}
                      </span>
                      {/* 卷内大题分解（「一、单项选择题 5 题」）——整卷视角的价值之一 */}
                      {meta?.parts.length ? (
                        <span className="text-[11px] text-muted-foreground">
                          {meta.parts.map((p) => `${p.title} ${p.count}`).join(' / ')}
                        </span>
                      ) : null}
                    </div>
                    {g.rows.map((r) => (
                      <Row
                        key={r.question_id}
                        row={r}
                        onJump={onJump}
                        selectMode={selectMode}
                        selected={selected.has(r.question_id)}
                        onToggle={toggleSelect}
                        attempted={attemptedIds.has(r.question_id)}
                        onAnswered={() => void loadAttempted()}
                      />
                    ))}
                  </section>
                )
              })}
            </div>
          ) : (
            // ---- 按知识点：标题与子树计数来自后端分组（归属口径同源） ----
            <div className="flex flex-col gap-3">
              {byKnowledge(items).map((g) => {
                const meta = knGroups.find((k) => k.knowledge_id === g.knowledgeId)
                return (
                  <section key={g.knowledgeId || '__none__'}>
                    <div className="sticky top-0 z-10 mb-1 flex flex-wrap items-center gap-2 bg-background/95 py-1 backdrop-blur">
                      <span className="text-xs font-medium">{meta?.title ?? g.title}</span>
                      <span className="text-[11px] text-muted-foreground">
                        {g.rows.length} 题{meta && meta.subtree > g.rows.length ? ` · 子树共 ${meta.subtree}` : ''}
                      </span>
                      {g.knowledgeId && onJump && (
                        <button
                          type="button"
                          className="flex items-center gap-0.5 text-[11px] text-muted-foreground hover:underline"
                          onClick={() => onJump(g.knowledgeId)}
                        >
                          去知识点 <ChevronRight className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                    {g.rows.map((r) => (
                      <Row
                        key={r.question_id}
                        row={r}
                        onJump={onJump}
                        selectMode={selectMode}
                        selected={selected.has(r.question_id)}
                        onToggle={toggleSelect}
                        attempted={attemptedIds.has(r.question_id)}
                        onAnswered={() => void loadAttempted()}
                      />
                    ))}
                  </section>
                )
              })}
            </div>
          )}

          {hasMore && (
            <div className="py-3 text-center">
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void load({ append: true, cursor })}
              >
                {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
                加载更多（已显示 {items.length} / {total}）
              </Button>
            </div>
          )}
        </div>
      </main>
    </div>
  )
}

/** 一组 facet 勾选（可多选）。 */
function FacetGroup({
  label,
  items,
  selected,
  onToggle,
}: {
  label: string
  items: Array<{ key: string; label: string; count: number }>
  selected: string[]
  onToggle: (key: string) => void
}) {
  if (items.length === 0) return null
  return (
    <div className="flex items-center gap-1">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      {items.map((it) => (
        <button
          key={it.key}
          type="button"
          onClick={() => onToggle(it.key)}
          className={cn(
            'rounded-full border px-2 py-0.5 text-[11px]',
            selected.includes(it.key)
              ? 'border-primary bg-primary/10 text-primary'
              : 'border-input text-muted-foreground hover:bg-accent',
          )}
          title={`${it.label}：${it.count} 题（勾选后按此筛选）`}
        >
          {it.label} {it.count}
        </button>
      ))}
    </div>
  )
}

/**
 * 一行题。
 *
 * 复用 `QuestionCard`（**不新写一套题目渲染**）——那会立刻和已有的
 * 公式/挖空/小问判分逻辑漂移。这里只补两个徽标：
 * 综合度（关联几个知识点）与失效关联提示。
 *
 * `selectMode` 时左侧出现勾选框（多选归卷用）。
 */
function Row({
  row,
  onJump,
  selectMode,
  selected,
  onToggle,
  attempted,
  onAnswered,
}: {
  row: QuestionRow
  onJump?: (id: string) => void
  selectMode?: boolean
  selected?: boolean
  onToggle?: (id: string) => void
  /** 该题库里是否已有作答记录。 */
  attempted?: boolean
  /** 用户答完题后回调，让题库刷新已作答集合（卡片会立刻变色）。 */
  onAnswered?: () => void
}) {
  return (
    <div
      className="relative"
      data-question-row={row.question_id}
      data-answered={attempted ? '1' : undefined}
    >
      {selectMode && (
        <label
          className="absolute left-1 top-2 z-10 flex cursor-pointer items-center gap-1 rounded bg-background/90 px-1 py-0.5 text-[10px]"
          onClick={(e) => e.stopPropagation()}
        >
          <input
            type="checkbox"
            className="h-3.5 w-3.5 accent-primary"
            checked={selected === true}
            onChange={() => onToggle?.(row.question_id)}
            data-select-question={row.question_id}
          />
        </label>
      )}
      <div className="pointer-events-none absolute right-1 top-1 z-10 flex gap-1">
        {attempted && (
          <span
            className="rounded border border-emerald-500/50 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
            title="这道题已作答过（题库中已标色）"
          >
            已作答
          </span>
        )}
        {row.mastery_flag && (
          <span
            className={cn(
              'rounded border px-1.5 py-0.5 text-[10px] font-medium',
              row.mastery_flag === 'weak'
                ? 'border-rose-500/50 bg-rose-50/60 text-rose-700 dark:text-rose-300'
                : 'border-amber-500/50 bg-amber-50/60 text-amber-700 dark:text-amber-300',
            )}
            title={`手动标记：${MASTERY_FLAG_LABELS[row.mastery_flag as MasteryFlag]}`}
          >
            {MASTERY_FLAG_LABELS[row.mastery_flag as MasteryFlag]}
          </span>
        )}
        <span className={cn('rounded border px-1.5 py-0.5 text-[10px]', TIER_STYLE[row.tier])}>
          {TIER_LABEL[row.tier]}
          {row.tier === 'comprehensive' ? `(${row.live_links}点)` : ''}
        </span>
        {row.domains.length > 1 && (
          <span className="rounded border border-input px-1.5 py-0.5 text-[10px] text-muted-foreground">
            跨学科
          </span>
        )}
        {row.stale_links > 0 && (
          <span
            className="rounded border border-destructive/40 px-1.5 py-0.5 text-[10px] text-destructive"
            title={`有 ${row.stale_links} 条关联指向已删除的知识点——可在题库里用「重挂」修复`}
          >
            ⚠ 关联失效
          </span>
        )}
      </div>
      <div
        className={cn(
          'rounded-lg',
          attempted && 'akg-answered',
          selectMode && 'pl-6',
          selected && 'ring-1 ring-primary/40',
        )}
        data-answered={attempted ? '1' : undefined}
      >
        <QuestionCard
          q={row}
          onChanged={() => undefined}
          onJump={onJump}
          onAnswered={onAnswered}
          onMarkMastery={(flag) => void markMastery(row.question_id, flag)}
        />
      </div>
    </div>
  )
}

/**
 * 按**归属知识点**分桶（仅用于把本页的题分行显示）。
 *
 * 用 `owner_knowledge_id`（后端算的「最深的活关联」），**不是**
 * `relate_knowledge_ids[0]`——后者是插入顺序，与后端分组口径不一致，
 * 症状是分组标题显示 `(加载中…)`（前端分到的 id 在后端分组里不存在）。
 *
 * 标题与子树计数仍走后端的 `questionKnowledgeGroups`（它算全量，这里只算本页）。
 * 本函数结果**不参与任何统计**。
 */
function byKnowledge(rows: QuestionRow[]): Array<{
  knowledgeId: string
  title: string
  rows: QuestionRow[]
}> {
  const groups = new Map<string, { knowledgeId: string; title: string; rows: QuestionRow[] }>()
  for (const r of rows) {
    const kid = r.owner_knowledge_id ?? ''
    const g = groups.get(kid) ?? {
      knowledgeId: kid,
      title: kid ? '(加载标题…)' : '未关联知识点',
      rows: [],
    }
    g.rows.push(r)
    groups.set(kid, g)
  }
  return [...groups.values()]
}
