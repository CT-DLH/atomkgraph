// 教材插图的「场景图」表示（R59 续）：**模型只出结构，代码负责画线**。
//
// 为什么不直接让模型吐 SVG（实测结论）
// ─────────────────────────────────────
// 同一张图（王道 p60 图 2.7 三个子图）让 `z-ai/glm-5.3-flash` 直接写 SVG：
// 两次请求都在 **290s** 的硬上限内没返回（单卡请求的 undici `headersTimeout` 是 300s，
// 见 `llm/client.ts`）。同一个模型、同一张图只问「有几个子图」20s 就答完——不是上游慢，
// 而是「自己算 20 个图元的坐标 + 保证不越界 + 逐字写标注」这件事，推理链长到跑不完。
//
// 换成这里这套「场景图 JSON」后，模型要写的字节数掉到三分之一，且不再需要自己拼
// `<rect>/<text>/<marker>` 的属性；坐标仍由模型给（它看图最准），但**画**和**排版**
// 交给代码。代价是只能表达图元集合（框/线/箭头/圆/花括号/文字），
// 画不了任意曲线 —— 教材插图里这类「分层框图 / 流程图 / 状态迁移」占绝大多数，
// 真正的曲线图（坐标轴曲线）应当继续用截图。
//
// 归一化约定与 B 方案的 bbox 一致：**0–1000 的整数**。不给像素值，是因为模型不知道
// 渲染 dpi（B 方案踩过：给像素必错）。宽度固定 1000，高度按原图比例（`h` 由调用方算）。
//
// 与 `diagram-service` 的分工：那边渲染 mermaid/d2/tikz 的**源码**；这里渲染的是
// 「模型对一张已有图片的结构化转述」，输入是图片而不是代码。两者都遵循同一条原则：
// **不把排版交给模型**。

import { repairJsonText } from '../llm/json-repair.js'

/** 场景图版本：改字段语义 / 渲染写法就 +1，避免旧缓存与新渲染器混用。 */
export const FIGURE_SCENE_VERSION = 1

export type SceneItem =
  /** 方框；`label` 居中写在框里 */
  | { t: 'rect'; x: number; y: number; w: number; h: number; label?: string; dashed?: boolean }
  /** 独立文字；`anchor` 默认 start */
  | { t: 'text'; x: number; y: number; s: string; anchor?: 'start' | 'middle' | 'end'; fs?: number }
  /** 直线；`arrow` 为 true 时线尾带箭头 */
  | { t: 'line'; x1: number; y1: number; x2: number; y2: number; arrow?: boolean; dashed?: boolean }
  /** 竖向花括号（教材里「用户空间 / 内核空间」那种分组），label 写在括号右侧 */
  | { t: 'bracket'; x: number; y: number; h: number; label?: string }
  /** 空心圆 */
  | { t: 'circle'; cx: number; cy: number; r: number; label?: string }

export interface FigureScene {
  w: number
  h: number
  items: SceneItem[]
}

export interface SceneProblem {
  index: number
  message: string
}

/**
 * 场景图提示词。
 *
 * 三处刻意的写法：
 * 1. **明确「不要画、只要结构」**：否则模型会开始在 JSON 里塞 SVG 片段。
 * 2. **给坐标系的具体数字**（宽固定 1000、高由调用方给），它才有地方落坐标；
 *    只说「归一化」它会按 0–1 浮点来写，全挤在左上角。
 * 3. **要求先数图元再写**：实测这一步能显著减少「漏掉一个子图」——它与
 *    「图注比像素可靠」是同一条经验：先确定有几张/几个，再去定位。
 */
export function scenePrompt(canvas: { w: number; h: number }, caption?: string, labels?: string[]): string {
  const labelLine = (labels ?? []).filter(Boolean).join('、')
  return `你是教材插图的结构提取器。看**参考图**，把这一幅图描述成一份**绘图脚本 JSON**。

只输出 JSON 本身（不要代码围栏、不要解释）。格式：
{"w":${canvas.w},"h":${canvas.h},"items":[…]}

坐标系：左上角 (0,0)，右下角 (${canvas.w},${canvas.h})，单位就是这两个数字所在的尺度。
画布宽固定 ${canvas.w}，高 ${canvas.h}（已按原图宽高比算好）。坐标写整数，不要超出画布。

可用图元（items 里每一项带 t 字段）：
- {"t":"rect","x","y","w","h","label"?}  方框；label 会居中写在框里
- {"t":"text","x","y","s","anchor"?}      独立文字；anchor 取 start|middle|end，默认 start
- {"t":"line","x1","y1","x2","y2","arrow"?}  直线；arrow=true 表示线尾带箭头
- {"t":"bracket","x","y","h","label"?}    竖向花括号（用于「用户空间 / 内核空间」这类分组），label 写在右侧
- {"t":"circle","cx","cy","r","label"?}   空心圆

规则：
1. **先数清楚**：一共几个子图、每个子图里几个框、几根箭头、几处文字标注，然后逐个落坐标。
2. 文字**逐字照抄**图里的标注，不翻译、不改写、不补图里没有的字。
   ${labelLine ? `必须出现的文字：${labelLine}。` : ''}
3. 保持结构与相对位置：子图从左到右排列、箭头方向、哪个框在「用户空间」带里、哪个在「内核空间」带里。
4. 只用上面五种图元；不要写 SVG 标签、不要背景矩形、不要颜色字段（配色由代码决定）。
5. 框内文字已经用 rect.label 表达，**不要再单独写一条 text** 重复它。
6. items 数量控制在 80 条以内；没有把握的细节宁可不画，也不要编。
${caption ? `\n【这幅图画的是什么】${caption}` : ''}`
}

/** 数字归一：接受字符串数字、保留一位小数、拒绝 NaN/Infinity。 */
function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

/**
 * 解析模型给的场景图。
 *
 * 宽松但**不猜**：字段类型不对的图元整条丢弃并记一条 problem，而不是补默认值——
 * 一个坐标是 NaN 的方框画出来是一条横穿全图的线，比缺一个框难查得多。
 */
export function parseFigureScene(raw: string, canvas: { w: number; h: number }): { scene: FigureScene; problems: SceneProblem[] } {
  const text = (raw ?? '').trim().replace(/^```(?:json|JSON)?\s*/, '').replace(/```\s*$/, '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error(`输出里没有 JSON 对象（开头是「${text.slice(0, 60) || '(空)'}」）`)
  const obj = JSON.parse(repairJsonText(text.slice(start, end + 1))) as { items?: unknown; w?: unknown; h?: unknown }

  const w = num(obj.w) ?? canvas.w
  const h = num(obj.h) ?? canvas.h
  const list = Array.isArray(obj.items) ? obj.items : []
  const items: SceneItem[] = []
  const problems: SceneProblem[] = []

  list.forEach((it, i) => {
    if (!it || typeof it !== 'object') {
      problems.push({ index: i, message: '不是一个对象' })
      return
    }
    const o = it as Record<string, unknown>
    const t = str(o.t)
    if (t === 'rect') {
      const x = num(o.x)
      const y = num(o.y)
      const rw = num(o.w)
      const rh = num(o.h)
      if (x === null || y === null || rw === null || rh === null || rw <= 0 || rh <= 0) {
        problems.push({ index: i, message: 'rect 的 x/y/w/h 不合法' })
        return
      }
      const label = str(o.label)
      items.push({ t: 'rect', x, y, w: rw, h: rh, ...(label ? { label } : {}), ...(o.dashed === true ? { dashed: true } : {}) })
      return
    }
    if (t === 'text') {
      const x = num(o.x)
      const y = num(o.y)
      const s = str(o.s)
      if (x === null || y === null || !s) {
        problems.push({ index: i, message: 'text 的 x/y/s 不合法' })
        return
      }
      const anchor = o.anchor === 'middle' || o.anchor === 'end' ? o.anchor : 'start'
      const fs = num(o.fs)
      items.push({ t: 'text', x, y, s, anchor, ...(fs && fs >= 8 && fs <= 40 ? { fs } : {}) })
      return
    }
    if (t === 'line') {
      const x1 = num(o.x1)
      const y1 = num(o.y1)
      const x2 = num(o.x2)
      const y2 = num(o.y2)
      if (x1 === null || y1 === null || x2 === null || y2 === null) {
        problems.push({ index: i, message: 'line 的 x1/y1/x2/y2 不合法' })
        return
      }
      items.push({ t: 'line', x1, y1, x2, y2, ...(o.arrow === true ? { arrow: true } : {}), ...(o.dashed === true ? { dashed: true } : {}) })
      return
    }
    if (t === 'bracket') {
      const x = num(o.x)
      const y = num(o.y)
      const bh = num(o.h)
      if (x === null || y === null || bh === null || bh <= 0) {
        problems.push({ index: i, message: 'bracket 的 x/y/h 不合法' })
        return
      }
      const label = str(o.label)
      items.push({ t: 'bracket', x, y, h: bh, ...(label ? { label } : {}) })
      return
    }
    if (t === 'circle') {
      const cx = num(o.cx)
      const cy = num(o.cy)
      const r = num(o.r)
      if (cx === null || cy === null || r === null || r <= 0) {
        problems.push({ index: i, message: 'circle 的 cx/cy/r 不合法' })
        return
      }
      const label = str(o.label)
      items.push({ t: 'circle', cx, cy, r, ...(label ? { label } : {}) })
      return
    }
    problems.push({ index: i, message: `未知图元 ${t ?? '(无 t)'}` })
  })

  return { scene: { w, h, items }, problems }
}

const FONT = `'Microsoft YaHei','PingFang SC','Hiragino Sans GB',sans-serif`
const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * 场景图 → 自包含 SVG。
 *
 * 配色**不写死**，全部走 `--viz-*`（与网页 iframe、暗色主题同一套变量）。
 * 不含 `<image>`/`<script>`/外链，所以天然满足详情页的 CSP。
 * `width="100%"` 且不写 height：比例由 viewBox 决定，塞进正文宽度自适应。
 */
export function renderSceneSvg(scene: FigureScene): string {
  const { w, h } = scene
  const pad = 8
  const body: string[] = []

  for (const it of scene.items) {
    if (it.t === 'rect') {
      const dash = it.dashed ? ' stroke-dasharray="5 4"' : ''
      body.push(
        `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" rx="3" ` +
          `fill="var(--viz-panel)" stroke="var(--viz-border-strong)" stroke-width="1.4"${dash}/>` +
          (it.label
            ? `<text x="${round(it.x + it.w / 2)}" y="${round(it.y + it.h / 2)}" text-anchor="middle" ` +
              `dominant-baseline="central" font-size="14" fill="var(--viz-fg)">${esc(it.label)}</text>`
            : ''),
      )
      continue
    }
    if (it.t === 'text') {
      const fs = it.fs ?? 15
      body.push(
        `<text x="${it.x}" y="${it.y}" text-anchor="${it.anchor ?? 'start'}" ` +
          `dominant-baseline="central" font-size="${fs}" fill="var(--viz-fg)">${esc(it.s)}</text>`,
      )
      continue
    }
    if (it.t === 'line') {
      const dash = it.dashed ? ' stroke-dasharray="5 4"' : ''
      const arrow = it.arrow ? ' marker-end="url(#akg-fig-arrow)"' : ''
      body.push(
        `<line x1="${it.x1}" y1="${it.y1}" x2="${it.x2}" y2="${it.y2}" ` +
          `stroke="var(--viz-fg-muted)" stroke-width="1.4"${dash}${arrow}/>`,
      )
      continue
    }
    if (it.t === 'bracket') {
      // 圆角方括号：上钩 + 竖干 + 下钩；再向右伸一个小横，指向被分组的区域。
      const x = it.x
      const y = it.y
      const y2 = it.y + it.h
      const k = Math.min(8, it.h / 4)
      body.push(
        `<path d="M ${round(x + 10)} ${round(y)} H ${round(x + 4)} Q ${round(x)} ${round(y)} ${round(x)} ${round(y + k)} ` +
          `V ${round(y2 - k)} Q ${round(x)} ${round(y2)} ${round(x + 4)} ${round(y2)} H ${round(x + 10)}" ` +
          `fill="none" stroke="var(--viz-border-strong)" stroke-width="1.4"/>`,
      )
      if (it.label) {
        body.push(
          `<text x="${round(x + 14)}" y="${round(y + it.h / 2)}" text-anchor="start" ` +
            `dominant-baseline="central" font-size="14" fill="var(--viz-fg)">${esc(it.label)}</text>`,
        )
      }
      continue
    }
    // circle
    body.push(
      `<circle cx="${it.cx}" cy="${it.cy}" r="${it.r}" fill="none" stroke="var(--viz-border-strong)" stroke-width="1.4"/>`,
    )
    if (it.label) {
      body.push(
        `<text x="${it.cx}" y="${it.cy}" text-anchor="middle" dominant-baseline="central" ` +
          `font-size="13" fill="var(--viz-fg)">${esc(it.label)}</text>`,
      )
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" ` +
    `font-family="${FONT}">` +
    `<defs><marker id="akg-fig-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" ` +
    `orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="var(--viz-fg-muted)"/></marker></defs>` +
    `<g>${body.join('')}</g>` +
    `</svg>`
  )
}

function round(n: number): number {
  return Math.round(n * 10) / 10
}

/** 场景图里所有要显示的文字（框内 label、独立 text、括号/圆 label），用于逐字召回校验。 */
export function sceneTexts(scene: FigureScene): string[] {
  const out: string[] = []
  for (const it of scene.items) {
    if (it.t === 'text') out.push(it.s.replace(/\s+/g, ''))
    else if ('label' in it && it.label) out.push(it.label.replace(/\s+/g, ''))
  }
  return out
}

/** 坐标越界 / 图元过少的体检。越界不致命（`overflow` 只是被裁掉），但必须报出来。 */
export function sceneAudit(scene: FigureScene): string[] {
  const problems: string[] = []
  if (scene.items.length === 0) problems.push('一个图元都没有')
  if (scene.items.length > 120) problems.push(`图元 ${scene.items.length} 个，明显超出「教材插图」的复杂度，可能把正文当图了`)
  const outside = scene.items.filter((it) => {
    if (it.t === 'rect') return it.x < -20 || it.y < -20 || it.x + it.w > scene.w + 20 || it.y + it.h > scene.h + 20
    if (it.t === 'text') return it.x < -20 || it.x > scene.w + 20 || it.y < -20 || it.y > scene.h + 20
    if (it.t === 'line')
      return [it.x1, it.x2].some((v) => v < -20 || v > scene.w + 20) || [it.y1, it.y2].some((v) => v < -20 || v > scene.h + 20)
    if (it.t === 'bracket') return it.x < -20 || it.x > scene.w + 20 || it.y + it.h > scene.h + 20
    return it.cx - it.r < -20 || it.cy - it.r < -20 || it.cx + it.r > scene.w + 20 || it.cy + it.r > scene.h + 20
  })
  if (outside.length) {
    problems.push(`${outside.length} 个图元超出画布（${scene.w}×${scene.h}），裁图时会被切掉`)
  }
  const noText = sceneTexts(scene).length === 0
  if (noText) problems.push('一条文字都没有：图里的标注全丢了')
  const overlaps = textOverlaps(scene)
  if (overlaps.length) {
    problems.push(`文字重叠 ${overlaps.length} 处（需人工挪位置）：${overlaps.slice(0, 4).map((p) => p.join(' / ')).join('；')}`)
  }
  return problems
}

/** 文字方框的粗估：CJK 按 1em、ASCII 按 0.55em（不引字体度量库，够用来查重叠）。 */
export function textBox(t: { s: string; x: number; y: number; anchor: 'start' | 'middle' | 'end'; fs: number }): {
  x1: number
  x2: number
  y1: number
  y2: number
} {
  const w = [...t.s].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? t.fs : t.fs * 0.55), 0)
  const x1 = t.anchor === 'middle' ? t.x - w / 2 : t.anchor === 'end' ? t.x - w : t.x
  return { x1, x2: x1 + w, y1: t.y - t.fs * 0.62, y2: t.y + t.fs * 0.62 }
}

/**
 * 查文字重叠。
 *
 * 为什么要这一条：坐标是模型给的，它经常把「分组括号的标签」和「旁边的独立文字」
 * 放在同一个 y（p60 实测：(a) 里「内核空间」压在「核心线程」上，渲出来是一团墨）。
 * 这类错误**肉眼一看就废**，但像素级校验要跑渲染；先用字符宽度估个框就能抓住，
 * 而且能指名是哪两段字——比「看起来不对」有用得多。
 */
export function textOverlaps(scene: FigureScene): Array<[string, string]> {
  type T = { s: string; x: number; y: number; anchor: 'start' | 'middle' | 'end'; fs: number }
  const list: T[] = []
  for (const it of scene.items) {
    if (it.t === 'text') list.push({ s: it.s, x: it.x, y: it.y, anchor: it.anchor ?? 'start', fs: it.fs ?? 15 })
    // 框内文字由渲染器居中，这里按矩形中心反推
    else if (it.t === 'rect' && it.label)
      list.push({ s: it.label, x: it.x + it.w / 2, y: it.y + it.h / 2, anchor: 'middle', fs: 14 })
    else if (it.t === 'bracket' && it.label) list.push({ s: it.label, x: it.x + 14, y: it.y + it.h / 2, anchor: 'start', fs: 14 })
    else if (it.t === 'circle' && it.label) list.push({ s: it.label, x: it.cx, y: it.cy, anchor: 'middle', fs: 13 })
  }
  const out: Array<[string, string]> = []
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = textBox(list[i]!)
      const b = textBox(list[j]!)
      const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)
      const h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1)
      if (w <= 0 || h <= 0) continue
      const smaller = Math.min((a.x2 - a.x1) * (a.y2 - a.y1), (b.x2 - b.x1) * (b.y2 - b.y1))
      // 阈值 0.35：轻微贴边（少数字宽）在 1000 宽的画布上可接受，压住三分之一以上才算废
      if (smaller > 0 && (w * h) / smaller > 0.35) out.push([list[i]!.s, list[j]!.s])
    }
  }
  return out
}

/** 画布尺寸：宽固定 1000，高按原图比例。 */
export function sceneCanvas(imgW: number, imgH: number, width = 1000): { w: number; h: number } {
  if (!(imgW > 0) || !(imgH > 0)) return { w: width, h: 600 }
  return { w: width, h: Math.max(80, Math.round((width * imgH) / imgW)) }
}
