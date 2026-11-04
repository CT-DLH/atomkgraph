// 题目 ↔ 关联知识点小图（R23）：以「本题」为中心的星形图。
//
// 需求（`优化待做.md` 1012-2）：题目里要能看到它关联了哪些知识点 ——
// **概念题一般 1 个**（图上就是一条连线），**综合题多个**（多叉放射），一眼看出考点的广度。
//
// 设计取舍（与 `KnowledgeMiniGraph` 同思路，不引图库）：
// - **自研 SVG 环形布局**：节点数很少（1~8），力导向会抖动（同一份数据每次位置都不同），
//   确定性布局才能「同一道题永远画成同一张图」。少量节点用环形比树形更好看也更省空间。
// - **半径按几何约束算，不是拍脑袋**：相邻节点的圆心距 `2R·sin(π/n)` 必须容得下最宽的框，
//   否则 n 大一点就会互相压盖（KnowledgeMiniGraph 踩过这个坑）。
// - **颜色全部走 CSS 变量**，深浅主题自动适配。
// - **默认折叠**：不展开就不发请求，避免打开每张题目卡片都打后端。
// - **标题按需拉取**：题目接口只回 `relate_knowledge_ids`（ID），标题要逐个查；
//   拉不到就退化成 ID 短码 + 虚线框，不影响图能画出来。

import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Network } from 'lucide-react'
import { api } from '../api.js'

/** 节点框高度。 */
const BOX_H = 26
/** 画布留白。 */
const PAD = 16
/** 估算字宽（13px 中文经验值）。 */
const CHAR_W = 13
/** 节点框最小/最大宽度。 */
const MIN_W = 64
const MAX_W = 150
/** 标题最多显示几个字（超出加省略号）。 */
const MAX_CHARS = 10
/** 相邻节点框之间的最小间隙。 */
const GAP = 14
/** 中心「本题」框的宽度。 */
const CENTER_W = 84
/** 半径上限，避免关联特别多时整图撑爆详情页。 */
const R_MAX = 260
/** 最多画几个关联知识点（再多会挤成一团）。 */
const MAX_SHOWN = 8

/** 按标题估宽并截断。 */
function fitLabel(title: string): { label: string; width: number } {
  const chars = [...(title || '')]
  const label = chars.length > MAX_CHARS ? `${chars.slice(0, MAX_CHARS).join('')}…` : title
  const width = Math.min(Math.max(label.length * CHAR_W + 20, MIN_W), MAX_W)
  return { label, width }
}

interface Placed {
  id: string
  /** 完整标题（`<title>` 悬浮提示用）。 */
  title: string
  label: string
  width: number
  x: number
  y: number
  /** 标题没取到（知识点被删 / 请求失败）——画成虚线框提示「关联已悬空」。 */
  missing?: boolean
}

/** 环形布局：中心是「本题」，关联知识点绕一圈均匀分布。 */
function layout(items: Array<{ id: string; title: string; missing?: boolean }>): {
  nodes: Placed[]
  width: number
  height: number
  cx: number
  cy: number
} {
  const n = items.length
  const prepared = items.map((it) => ({ ...it, ...fitLabel(it.title) }))
  const maxW = prepared.length > 0 ? Math.max(...prepared.map((p) => p.width), MIN_W) : MAX_W
  // 半径取三者之大：① 中心框与节点框不重叠；② 相邻节点框不重叠（n≥2 才有意义）。
  let radius = CENTER_W / 2 + maxW / 2 + 20
  if (n >= 2) {
    radius = Math.max(radius, (maxW + GAP) / (2 * Math.sin(Math.PI / n)))
  }
  radius = Math.min(radius, R_MAX)

  const width = Math.ceil(2 * (radius + maxW / 2 + PAD))
  const height = Math.ceil(2 * (radius + BOX_H / 2 + PAD))
  const cx = width / 2
  const cy = height / 2
  const nodes: Placed[] = prepared.map((p, i) => {
    // 从正上方（-90°）开始顺时针铺开；只有 1 个时就落在正上方。
    const theta = n === 1 ? -Math.PI / 2 : -Math.PI / 2 + (i * 2 * Math.PI) / n
    return { ...p, x: cx + radius * Math.cos(theta), y: cy + radius * Math.sin(theta) }
  })
  return { nodes, width, height, cx, cy }
}

export function QuestionKnowledgeGraph({
  knowledgeIds,
  onJump,
}: {
  /** 该题关联的知识点 ID（来自题目接口的 relate_knowledge_ids）。 */
  knowledgeIds: string[]
  /** 点击知识点节点 → 跳转到那个知识点详情页。 */
  onJump?: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [titles, setTitles] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const shown = useMemo(() => knowledgeIds.slice(0, MAX_SHOWN), [knowledgeIds])
  const idsKey = shown.join(',')
  const hidden = knowledgeIds.length - shown.length

  // 折叠时不发请求；展开后逐个取标题（数量很小，且只取一次）。
  useEffect(() => {
    if (!open || shown.length === 0) return
    let cancelled = false
    setLoading(true)
    setErr(null)
    void Promise.all(
      shown.map(async (id) => {
        try {
          const d = await api.detail(id)
          return [id, d.knowledge.title] as const
        } catch {
          return [id, ''] as const
        }
      }),
    )
      .then((pairs) => {
        if (cancelled) return
        setTitles(Object.fromEntries(pairs))
        setLoading(false)
      })
      .catch((e) => {
        if (!cancelled) {
          setErr((e as Error).message)
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
    // shown 由 idsKey 决定；不用 shown 本身做依赖，避免每次渲染都重拉
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, idsKey])

  // 没有关联知识点的题（多为历史脏数据）不显示这块，避免制造噪音。
  if (knowledgeIds.length === 0) return null

  const { nodes, width, height, cx, cy } = layout(
    shown.map((id) => ({
      id,
      title: titles[id] ?? id.slice(0, 10),
      missing: titles[id] === '',
    })),
  )

  return (
    <section className="rounded border border-input" data-question-linkgraph>
      <button
        type="button"
        aria-expanded={open}
        data-linkgraph-toggle
        className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-accent"
        onClick={() => setOpen((v) => !v)}
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        <Network className="h-3.5 w-3.5 shrink-0" />
        <span className="font-medium">关联知识点（{knowledgeIds.length}）</span>
        <span className="text-muted-foreground">
          {knowledgeIds.length > 1 ? '综合题：跨多个知识点' : '概念题：单个知识点'}
        </span>
      </button>

      {open && (
        <div className="border-t border-input px-2 py-2">
          {loading && <div className="py-3 text-center text-xs text-muted-foreground">加载中…</div>}
          {err && <div className="py-3 text-center text-xs text-destructive">{err}</div>}
          {!loading && !err && (
            <>
              <svg
                width="100%"
                height={height}
                viewBox={`0 0 ${width} ${height}`}
                style={{ display: 'block' }}
                data-linkgraph-nodes={nodes.length}
              >
                {nodes.map((n) => (
                  <line
                    key={`l-${n.id}`}
                    x1={cx}
                    y1={cy}
                    x2={n.x}
                    y2={n.y}
                    style={{ stroke: 'var(--border-strong)', strokeWidth: 1.2 }}
                  />
                ))}
                {/* 中心：题目本身 */}
                <g transform={`translate(${cx}, ${cy})`}>
                  <rect
                    x={-CENTER_W / 2}
                    y={-BOX_H / 2}
                    width={CENTER_W}
                    height={BOX_H}
                    rx={6}
                    style={{ fill: 'var(--primary)', stroke: 'var(--primary)', strokeWidth: 1.5 }}
                  />
                  <text
                    x={0}
                    y={4.5}
                    textAnchor="middle"
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      fill: 'var(--primary-foreground)',
                      pointerEvents: 'none',
                    }}
                  >
                    本题
                  </text>
                </g>
                {/* 关联知识点 */}
                {nodes.map((n) => (
                  <g
                    key={n.id}
                    transform={`translate(${n.x}, ${n.y})`}
                    className={onJump && !n.missing ? 'cursor-pointer' : undefined}
                    onClick={onJump && !n.missing ? () => onJump(n.id) : undefined}
                    data-linkgraph-node={n.id}
                  >
                    <title>{n.missing ? '关联的知识点已不存在' : n.title}</title>
                    <rect
                      x={-n.width / 2}
                      y={-BOX_H / 2}
                      width={n.width}
                      height={BOX_H}
                      rx={6}
                      style={{
                        fill: 'var(--card)',
                        stroke: n.missing ? 'var(--border-strong)' : 'var(--input)',
                        strokeWidth: 1,
                        strokeDasharray: n.missing ? '4 3' : undefined,
                      }}
                    />
                    <text
                      x={0}
                      y={4.5}
                      textAnchor="middle"
                      style={{ fontSize: 12, fill: 'var(--foreground)', pointerEvents: 'none' }}
                    >
                      {n.label}
                    </text>
                  </g>
                ))}
              </svg>
              {hidden > 0 && (
                <div className="mt-1 text-center text-[11px] text-muted-foreground">
                  还有 {hidden} 个关联知识点未显示
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  )
}
