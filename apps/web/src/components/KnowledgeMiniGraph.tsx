// 知识点邻域小图谱（详情页内嵌）：以当前节点为中心，向上画祖先链、向下画一层子节点。
//
// 设计取舍：
// - **自研 SVG 分层布局，不引图库**：本场景 5~15 个节点，力导向反而会抖动（同一节点
//   每次打开位置都不同），且 d3-force / react-flow 都远超所需。自研布局是确定性的，
//   同一份数据永远画成同一张图。
// - **竖直分层**：父在上、子在下，契合「向上是上位概念、向下是下位概念」的直觉，
//   且宽度可控（详情页只有 ~700px，横向铺开的分叉树很快就爆版）。
// - **颜色不写死**：全部走 styles.css 的 CSS 变量，深浅主题自动适配。
// - **默认折叠**：不点开就不发请求，避免每次打开详情页都打一次后端。

import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Network, Plus } from 'lucide-react'
import { api, type NeighborhoodItem, type NeighborhoodResult } from '../api.js'
import { Button } from './ui/button.js'

/** 单行高度（节点框高 + 上下留白）。 */
const ROW_H = 62
/** 折行后的紧凑行高下限（子节点多行时压缩，避免整图过高）。 */
const ROW_H_COMPACT = 42
/** 节点框高度。 */
const BOX_H = 28
/** 画布上下留白。 */
const PAD_Y = 14
/** 画布左右留白。 */
const PAD_X = 12
/** 节点框最小/最大宽度。 */
const MIN_W = 56
const MAX_W = 168
/** 估算字宽（13px 中文字体的经验值），用于按标题算框宽。 */
const CHAR_W = 13
/** 同一行相邻节点框之间的最小间隙。 */
const GAP_X = 10
/** 详情页可视宽度基准（不足则横向滚动）。 */
const BASE_W = 660
/** 标题最多显示几个字。 */
const MAX_CHARS = 10
/** 「+ 新建子节点」占位块的宽度。 */
const ADD_W = 100

/** 按标题估宽，并在超长时截断加省略号。 */
function fitTitle(title: string, maxChars = MAX_CHARS): { label: string; width: number } {
  const chars = [...title]
  const short = chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : title
  const width = Math.min(Math.max(short.length * CHAR_W + 20, MIN_W), MAX_W)
  return { label: short, width }
}

type RenderNode = NeighborhoodItem & {
  /** 行号（0 = 最上面一行）。渲染 y 直接由它决定，不依赖 level 绝对值。 */
  row: number
  x: number
  width: number
  label: string
  /** 「+ 新建子节点」的占位块：不渲染成普通节点，而是渲染成虚线按钮。 */
  isAdd?: true
}

/**
 * 把一行节点按**实际宽度**从左到右排布，返回每个节点的中心 x。
 *
 * 为什么不能用「等距均分」：均分只按节点数量算间距（`usable / count`），
 * 完全不管节点自身多宽。9 个节点在 660px 里均分只有 ~70px 间距，
 * 而框宽可达 168px —— 必然互相压盖。这里改成累积排布：
 * `x = 上一个节点右边缘 + GAP_X + 自己半宽`，宽度是硬约束，绝不重叠。
 *
 * 调用方保证传进来的行总宽不超过可用宽度（由 `wrapIntoRows` 折行保证）。
 */
function placeRow(row: Array<{ width: number }>, startX: number): { centers: number[]; endX: number } {
  const centers: number[] = []
  let cursor = startX
  for (const item of row) {
    const half = item.width / 2
    // 第一个节点从 startX 起，其中心 = startX + 半宽；后续接着上一个的右边缘加间隙。
    const center = centers.length === 0 ? cursor + half : cursor + GAP_X + half
    centers.push(center)
    cursor = center + half
  }
  return { centers, endX: cursor }
}

/**
 * 把一列节点折成多行，并返回每行在「本行可用宽度」内的居中标尺。
 *
 * 折行策略：贪心地按实际宽度往一行里塞，塞不下就换行——保证**永不重叠**。
 * 折出来的行数越多，行高越小（见 `ROW_H_COMPACT`），避免整图过高。
 */
function wrapIntoRows<T extends { width: number }>(items: T[], maxWidth: number): number[][] {
  const rows: number[][] = []
  let cur: number[] = []
  let curW = 0
  for (let i = 0; i < items.length; i++) {
    const w = items[i]!.width
    const next = cur.length === 0 ? w : curW + GAP_X + w
    if (cur.length > 0 && next > maxWidth) {
      rows.push(cur)
      cur = [i]
      curW = w
    } else {
      cur.push(i)
      curW = next
    }
  }
  if (cur.length > 0) rows.push(cur)
  return rows
}

/**
 * 计算所有节点的坐标。
 *
 * 布局规则（**错落式**，不横向滚动）：
 * 1. 祖先链与中心节点各占一行，垂直对齐在正中；
 * 2. 子节点按实际宽度**贪心折成多行**，每行都在可用宽度内水平居中；
 * 3. 奇数行额外偏移半个「节点+间隙」的宽度，形成错落（蜂窝状）观感——
 *    既避免上下行节点边界对齐造成的视觉挡格，也让连线更容易分辨。
 *
 * 高度不再固定为 `行数 × ROW_H`：子节点行多时压缩行高，保证整图不会太高。
 *
 * 两个踩过的坑：
 * - `row` 是**行号**而非 level 差值：早先版本用 `i - ancestorCount` 当层级，
 *   depth 大于实际祖先数时会出现负值，y 算成负数被裁出画布 —— 这正是
 *   「父节点没显示出来」的原因。行号从 0 起算，永远落在画布内。
 * - 子节点行**不能等距均分**：均分只按数量算间距（`usable / count`），
 *   完全不管节点自身多宽。9 个节点在 660px 里均分只有 ~70px 间距，
 *   而框宽可达 168px，必然互相压盖。必须按实际宽度排布。
 */
function layout(
  n: NeighborhoodResult,
  width: number,
): { nodes: RenderNode[]; width: number; height: number; rowH: number } {
  const usable = Math.max(width - PAD_X * 2, MIN_W)
  const toPrep = (item: NeighborhoodItem) => {
    const { label, width: w } = fitTitle(item.title)
    return { item, label, width: w }
  }

  const rows: Array<Array<{ item: NeighborhoodItem; label: string; width: number }>> = [
    ...n.ancestors.map((a) => [toPrep(a)]),
    [toPrep(n.node)],
  ]

  // 子节点：折成多行，奇数行加缩进做错落。
  // 「+ 新建子节点」占位块作为**最后一个虚拟节点**并入同一批折行——
  // 这样它跟真实子节点一起参与宽度计算，永远不会压到别人身上。
  const kids = n.children.map(toPrep)
  const addW = ADD_W
  const kidRows = wrapIntoRows([...kids, { width: addW }], usable)

  const nodes: RenderNode[] = []
  const centerX = width / 2

  // 先放祖先链与中心节点（各自单独一行，居中）。
  rows.forEach((row, r) => {
    const p = row[0]!
    nodes.push({ ...p.item, row: r, x: centerX, width: p.width, label: p.label })
  })

  // 再放子节点行（含末尾的「+ 新建」块）。
  const firstKidRow = rows.length
  let maxRowBottom = 0
  kidRows.forEach((idxRow, k) => {
    type Prep = { width: number }
    const rowNodes: Prep[] = idxRow.map((i) =>
      i < kids.length ? kids[i]! : { width: addW },
    )
    const { centers } = placeRow(rowNodes, 0)
    const last = centers[centers.length - 1] ?? 0
    const lastHalf = (rowNodes[rowNodes.length - 1]?.width ?? 0) / 2
    const actualW = last + lastHalf
    // 行内居中 + 奇数行错落偏移（钳制在可用宽度内，不越界）
    const offsetUnit = (Math.min(...kids.map((c) => c.width), MAX_W) + GAP_X) / 2
    let shift = PAD_X + (usable - actualW) / 2
    if (k % 2 === 1) shift += offsetUnit
    shift = Math.max(PAD_X, Math.min(shift, PAD_X + usable - actualW))

    idxRow.forEach((srcIdx, i) => {
      const isAdd = srcIdx >= kids.length
      const x = centers[i]! + shift
      if (isAdd) {
        nodes.push({
          id: '__add__',
          title: '新建子节点',
          knowledge_type: '',
          is_orphan: false,
          child_count: 0,
          row: firstKidRow + k,
          x,
          width: addW,
          label: '+ 新建子节点',
          isAdd: true,
        })
      } else {
        const p = kids[srcIdx]!
        nodes.push({
          ...p.item,
          row: firstKidRow + k,
          x,
          width: p.width,
          label: p.label,
        })
      }
    })
    maxRowBottom = Math.max(maxRowBottom, firstKidRow + k)
  })

  // 行高：子节点行数多时压缩，保证整图不会太高。
  const kidRowCount = kidRows.length
  const rowH =
    kidRowCount <= 1 ? ROW_H : Math.max(ROW_H_COMPACT, ROW_H - (kidRowCount - 1) * 6)
  const totalRows = maxRowBottom + 1
  const height = PAD_Y * 2 + totalRows * rowH

  return { nodes, width, height, rowH }
}

/** 节点外观：层级不同、样式不同。 */
function NodeBox({
  n,
  rowH,
  isCenter,
  onClick,
  pathTitle,
}: {
  n: RenderNode
  /** 动态行高：子节点折行时行高会被压缩，y 必须跟着变。 */
  rowH: number
  isCenter: boolean
  onClick: () => void
  pathTitle: string
}) {
  // 「+ 新建子节点」：虚线框 + 主色文字，视觉上明确区别于真实节点。
  if (n.isAdd) {
    return (
      <g
        transform={`translate(${n.x}, ${n.row * rowH + PAD_Y})`}
        className="cursor-pointer"
        onClick={onClick}
      >
        <title>在此节点下新建一个子节点</title>
        <rect
          x={-n.width / 2}
          y={0}
          width={n.width}
          height={BOX_H}
          rx={6}
          style={{
            fill: 'transparent',
            stroke: 'var(--primary)',
            strokeWidth: 1,
            strokeDasharray: '4 3',
          }}
        />
        <text
          x={0}
          y={BOX_H / 2 + 4.5}
          textAnchor="middle"
          style={{
            fontSize: 12,
            fontWeight: 500,
            fill: 'var(--primary)',
            pointerEvents: 'none',
          }}
        >
          {n.label}
        </text>
      </g>
    )
  }

  return (
    <g
      transform={`translate(${n.x}, ${n.row * rowH + PAD_Y})`}
      className="cursor-pointer"
      onClick={isCenter ? undefined : onClick}
    >
      <title>{pathTitle}</title>
      <rect
        x={-n.width / 2}
        y={0}
        width={n.width}
        height={BOX_H}
        rx={6}
        style={{
          fill: isCenter ? 'var(--primary)' : 'var(--card)',
          stroke: isCenter ? 'var(--primary)' : n.is_orphan ? 'var(--border-strong)' : 'var(--input)',
          strokeWidth: isCenter ? 1.5 : 1,
          strokeDasharray: !isCenter && n.is_orphan ? '4 3' : undefined,
        }}
      />
      <text
        x={0}
        y={BOX_H / 2 + 4.5}
        textAnchor="middle"
        style={{
          fontSize: 12,
          fontWeight: isCenter ? 600 : 400,
          fill: isCenter ? 'var(--primary-foreground)' : 'var(--foreground)',
          pointerEvents: 'none',
        }}
      >
        {n.label}
      </text>
    </g>
  )
}

export function KnowledgeMiniGraph({
  knowledgeId,
  onJump,
  onEdit,
}: {
  knowledgeId: string
  /**
   * 点击图上的其他节点 → 跳转到那个知识点的详情页。
   * 返回 Promise 以便调用方等待跳转真正生效（新建子节点后要接编辑态）。
   */
  onJump: (id: string) => void | Promise<void>
  /** 孤立点的「去挂载」引导 → 切到编辑态。 */
  onEdit?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<NeighborhoodResult | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  /** 「新建子节点」内联输入：非 null 时输入框展开。 */
  const [adding, setAdding] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** 每次新增后 +1，用于触发重新拉取（比手动改 data 更可靠）。 */
  const [reloadKey, setReloadKey] = useState(0)

  // 折叠时不发请求；展开后按 knowledgeId 拉数据。切节点 / 新增后自动重拉。
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setErr(null)
    void api
      .neighborhood(knowledgeId, { depth: 3, childLimit: 12 })
      .then((r) => {
        if (!cancelled) setData(r)
      })
      .catch((e) => {
        if (!cancelled) setErr((e as Error).message)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, knowledgeId, reloadKey])

  /**
   * 在图谱中直接新建一个子节点，挂到当前中心节点下。
   *
   * 闭环设计：建完立刻**跳转到新节点并进入编辑态**——因为新建时通常只有个标题，
   * 正文还没来得及写。跳过去直接编辑，省掉「建完再在树里找它」这一步。
   * 故需要 `onJump` 与 `onEdit` 都在场；缺任何一个就退化为只刷新图谱。
   */
  const createChild = async (title: string) => {
    const t = title.trim()
    if (!t) return
    setBusy(true)
    setErr(null)
    try {
      const created = await api.create({ title: t, parent_id: knowledgeId })
      setAdding(null)
      setReloadKey((k) => k + 1)
      // 关键顺序：先 await 跳转（selected 已切到新节点），**再**进编辑态。
      // 反过来的话编辑器会以旧节点挂载，标题/正文会串台。
      await onJump(created.knowledge_id)
      if (onEdit) onEdit()
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const {
    nodes,
    width: svgW,
    height,
    rowH,
  } = useMemo(
    () => (data ? layout(data, BASE_W) : { nodes: [], width: BASE_W, height: 0, rowH: ROW_H }),
    [data],
  )

  // 连线：祖先链逐段竖直相连 + 中心节点向每个子节点画正交折线。
  // 全部用动态 rowH 算 y，与布局函数保持同一套坐标。
  const links = useMemo(() => {
    if (!data) return [] as Array<{ x1: number; y1: number; x2: number; y2: number }>
    const sorted = [...nodes].sort((a, b) => a.row - b.row)
    const out: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
    const top = (n: RenderNode): number => n.row * rowH + PAD_Y
    const bottom = (n: RenderNode): number => n.row * rowH + PAD_Y + BOX_H

    // 祖先链 + 中心节点：按行号连续的部分逐段连起来。
    const center = sorted.find((s) => s.id === data.center)
    const centerRow = center?.row ?? -1
    const chain = sorted.filter((n) => n.row <= centerRow)
    for (let i = 0; i < chain.length - 1; i++) {
      const a = chain[i]!
      const b = chain[i + 1]!
      out.push({ x1: a.x, y1: bottom(a), x2: b.x, y2: top(b) })
    }

    // 中心节点 → 每个子节点：先下沉到「总线」（中心下方半行处），再横折、再下折。
    const kids = sorted.filter((n) => n.row > centerRow)
    if (center && kids.length > 0) {
      const busY = bottom(center) + (rowH - BOX_H) / 2
      // 主干竖线：从中心节点底部到总线，只画一次。
      out.push({ x1: center.x, y1: bottom(center), x2: center.x, y2: busY })
      for (const k of kids) {
        out.push({ x1: center.x, y1: busY, x2: k.x, y2: busY })
        out.push({ x1: k.x, y1: busY, x2: k.x, y2: top(k) })
      }
    }
    return out
  }, [nodes, data, rowH])

  const ancestorCount = data?.ancestors.length ?? 0
  const childTotal = data?.child_total ?? 0
  const isIsolated = !!data && ancestorCount === 0 && childTotal === 0
  const hiddenChildren = data ? Math.max(data.child_total - data.children.length, 0) : 0

  const summary = (() => {
    if (!data) return ''
    const up = data.ancestors.length
    const down = data.child_total
    if (up === 0 && down === 0) return '尚未归档到树中'
    const parts: string[] = []
    if (up > 0) parts.push(`${up} 级父节点`)
    if (down > 0) parts.push(`${down} 个子节点`)
    return parts.join(' · ')
  })()

  return (
    <section className="my-3 rounded-md border border-[var(--border)] bg-[var(--panel)]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[var(--fg-muted)] hover:text-[var(--fg)]"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <Network className="h-3.5 w-3.5" />
        <span className="font-medium">关系图谱</span>
        {summary && <span className="text-[var(--fg-dim)]">{summary}</span>}
      </button>

      {open && (
        <div className="px-3 pb-3">
          {loading && <div className="py-4 text-center text-xs text-[var(--fg-dim)]">加载中…</div>}
          {err && <div className="py-4 text-center text-xs text-[var(--destructive)]">{err}</div>}

          {!loading && !err && data && isIsolated && (
            <div className="flex flex-col items-center gap-2 py-4">
              <svg width={220} height={PAD_Y * 2 + ROW_H} viewBox={`0 0 220 ${PAD_Y * 2 + ROW_H}`}>
                <g transform={`translate(110, ${PAD_Y})`}>
                  <rect
                    x={-70}
                    y={0}
                    width={140}
                    height={BOX_H}
                    rx={6}
                    style={{
                      fill: 'var(--primary)',
                      stroke: 'var(--border-strong)',
                      strokeDasharray: '4 3',
                    }}
                  />
                  <text
                    x={0}
                    y={BOX_H / 2 + 4.5}
                    textAnchor="middle"
                    style={{ fontSize: 12, fontWeight: 600, fill: 'var(--primary-foreground)' }}
                  >
                    {[...data.node.title].slice(0, 10).join('')}
                    {[...data.node.title].length > 10 ? '…' : ''}
                  </text>
                </g>
              </svg>
              <p className="text-xs text-[var(--fg-dim)]">
                该知识点还没有挂到任何分支上（暂存区）
              </p>
              <div className="flex items-center gap-2">
                {onEdit && (
                  <Button size="sm" variant="outline" className="h-7" onClick={onEdit}>
                    <Plus className="mr-1 h-3.5 w-3.5" />
                    去挂载
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7"
                  onClick={() => setAdding('')}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  新建子节点
                </Button>
              </div>
            </div>
          )}

          {!loading && !err && data && !isIsolated && (
            <>
              <svg
                width="100%"
                height={height}
                viewBox={`0 0 ${svgW} ${height}`}
                style={{ display: 'block' }}
              >
                {links.map((l, i) => (
                  <line
                    key={i}
                    x1={l.x1}
                    y1={l.y1}
                    x2={l.x2}
                    y2={l.y2}
                    style={{ stroke: 'var(--border-strong)', strokeWidth: 1.2 }}
                  />
                ))}
                {nodes.map((n) => (
                  <NodeBox
                    key={n.isAdd ? '__add__' : `${n.row}-${n.id}`}
                    n={n}
                    rowH={rowH}
                    isCenter={!n.isAdd && n.id === data.center}
                    pathTitle={n.title}
                    onClick={() => (n.isAdd ? setAdding('') : onJump(n.id))}
                  />
                ))}
              </svg>
              {hiddenChildren > 0 && (
                <div className="mt-1 text-center text-[11px] text-[var(--fg-dim)]">
                  还有 {hiddenChildren} 个子节点未显示
                </div>
              )}
              <div className="mt-2 text-center text-[11px] text-[var(--fg-dim)]">
                {data.path}
              </div>
            </>
          )}

          {/* 新建子节点：内联输入（不用 window.prompt——太突兀且样式不可控）。
              确认后调 api.create 挂到当前节点下，随后跳转并进入编辑态。 */}
          {!loading && !err && data && adding !== null && (
            <form
              className="mt-2 flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                void createChild(adding)
              }}
            >
              <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--primary)]" />
              <input
                autoFocus
                value={adding}
                onChange={(e) => setAdding(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setAdding(null)
                }}
                placeholder="新子节点标题，回车创建"
                disabled={busy}
                className="h-7 flex-1 rounded-md border border-[var(--input)] bg-[var(--background)] px-2 text-xs text-[var(--fg)] outline-none focus:border-[var(--primary)]"
              />
              <Button type="submit" size="sm" className="h-7" disabled={busy || !adding.trim()}>
                {busy ? '创建中…' : '创建'}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7"
                onClick={() => setAdding(null)}
                disabled={busy}
              >
                取消
              </Button>
            </form>
          )}
        </div>
      )}
    </section>
  )
}
