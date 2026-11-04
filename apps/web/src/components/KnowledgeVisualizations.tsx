// 交互可视化（R53）：知识点详情页正文**下方**的「可执行 HTML」承载区。
//
// 为什么用 `<iframe sandbox srcdoc>` 而不是 `dangerouslySetInnerHTML`：
//   1. 可视化里带 `<script>`。直接注入主文档 = 让一段演示拿到整站的 DOM、
//      localStorage、cookie。沙箱 iframe 把它关进一个**不透明源**：脚本照常跑，
//      但拿不到父页面任何东西。刻意**不加 `allow-same-origin`**——它和 `allow-scripts`
//      同时给等于没沙箱（脚本能自己把 sandbox 拆掉）。
//   2. 参考件是自包含的（CSS 全内联、零外链），正好适配 `srcdoc`：不需要任何网络资源。
//
// 外链一律拦掉：往 `srcdoc` 的 head 里注入一条严格 CSP（`default-src 'none'`）。
// 不这么做的话，一份「引了 CDN 字体/图片」的演示会在沙箱里**静默白屏**——请求被挡，
// 只有浏览器控制台看得见。与其让用户对着白屏猜，不如在写入侧就用工具描述把
// 「必须自包含」讲死（见 MCP 的 `visualizationsField`）。
//
// 尺寸：容器默认 16:9；某条显式给了 `height` 就用它。**不按内容撑高**——
// 参考件 body 自带 `min-height:100vh`，让它内部自滚，页面高度才不会随演示跳动。

import { useMemo, useRef, useState } from 'react'
import {
  ChevronRight,
  Code2,
  ExternalLink,
  Maximize2,
  Plus,
  RotateCw,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  MAX_VISUAL_HTML_BYTES,
  MAX_VISUALIZATIONS,
  normalizeVisualizations,
  type KnowledgeVisual,
} from '@atomkgraph/shared'
import { cn } from '../lib/utils.js'
import { useCommitOnBlur } from '../lib/inline.js'

/**
 * 沙箱 CSP：放行内联样式与脚本（自包含演示全靠它们），其余一律关。
 * 图片/字体/媒体只收 `data:`（外加 `blob:` 给 canvas 之类），`connect-src 'none'`
 * 断掉 fetch / XHR / WebSocket——演示不该在阅读页里往外发请求。
 */
const VIZ_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'"

/** 主题：跟随 App 的浅色 / 暗黑。沙箱 iframe 拿不到父页面的 data-theme，需注入。 */
export type VizTheme = 'light' | 'dark'

/**
 * 注入沙箱的「主题桥」。
 *
 * iframe 是 `sandbox="allow-scripts"`（无 same-origin），读不到父页面的 `data-theme`，
 * 所以主题必须在 srcdoc 构建期就写进去。这里做两件事：
 *   1. 把 App 的调色板映射成一组 `--viz-*` 变量，作者 HTML 用它们即可自动跟随主题；
 *   2. 给 `html/body` 一版兜底底色与 `color-scheme`，让没自带背景的页面也有正确画布。
 * 注入点在 head 最前面：作者自己的样式仍在后面、**优先级更高**，不会被盖掉。
 */
const VIZ_THEME_CSS = `
:root {
  --viz-bg: #ffffff; --viz-fg: #1f2328; --viz-fg-muted: #6b7280; --viz-fg-dim: #9ca3af;
  --viz-border: #e5e7eb; --viz-border-strong: #d0d7de; --viz-panel: #f6f8fa;
  --viz-panel-hover: #eef1f4; --viz-accent: #4f6ef7; --viz-accent-soft: #eef2ff;
  color-scheme: light;
}
:root[data-theme="dark"] {
  --viz-bg: #0d1117; --viz-fg: #e6edf3; --viz-fg-muted: #8b949e; --viz-fg-dim: #6e7681;
  --viz-border: #21262d; --viz-border-strong: #30363d; --viz-panel: #161b22;
  --viz-panel-hover: #1f2630; --viz-accent: #6d8bff; --viz-accent-soft: #1b2233;
  color-scheme: dark;
}
html, body { background-color: var(--viz-bg); }
body { color: var(--viz-fg); }
`

/** 把 `data-theme` 写到 `<html>` 上；已存在则替换。 */
function withRootTheme(html: string, theme: VizTheme): string {
  const root = /<html\b[^>]*>/i.exec(html)
  if (!root) return html
  const tag = root[0]
  const themed = /\sdata-theme\s*=\s*"[^"]*"/i.test(tag)
    ? tag.replace(/\sdata-theme\s*=\s*"[^"]*"/i, ` data-theme="${theme}"`)
    : tag.replace(/>$/, ` data-theme="${theme}">`)
  return html.slice(0, root.index) + themed + html.slice(root.index + tag.length)
}

/**
 * 把 CSP、主题桥与 `data-theme` 注入 srcdoc。
 * 越早生效越稳：都插在 head 最前面；没有 head / html 就补齐结构。
 */
function buildSrcdoc(html: string, theme: VizTheme): string {
  const inject =
    `<meta http-equiv="Content-Security-Policy" content="${VIZ_CSP}">` +
    `<style id="akg-viz-theme">${VIZ_THEME_CSS}</style>`

  const head = /<head[^>]*>/i.exec(html)
  if (head) {
    const at = head.index + head[0].length
    return withRootTheme(html.slice(0, at) + inject + html.slice(at), theme)
  }
  const root = /<html[^>]*>/i.exec(html)
  if (root) {
    const at = root.index + root[0].length
    return withRootTheme(html.slice(0, at) + `<head>${inject}</head>` + html.slice(at), theme)
  }
  return `<!DOCTYPE html><html data-theme="${theme}"><head>${inject}</head><body>${html}</body></html>`
}

/** 新窗口打开：走 blob URL。用户主动点击，等同打开一个本地 HTML 文件。 */
function openInNewWindow(html: string): void {
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  window.open(url, '_blank', 'noopener,noreferrer')
  // 给新窗口留出加载时间再释放，避免刚打开就被 revoke
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/**
 * 承载区。
 *
 * R53 只在「已经有内容」时渲染，于是**手动加一条无处可点**——面板是唯一的编辑入口，
 * 而面板又要求先有可视化（只能绕到 MCP / HTTP 把 `visualizations` 写进去才看得见）。
 * R58 起：可编辑（`onPatch` 给了）时**空态也渲染**，面板本身就是入口
 * （「+ 添加」→ 直接粘贴 HTML）。只读（自测 / 翻卡）且为空时仍整块消失，不留空壳。
 *
 * `onPatch` 省略 = 只读：连标题都不给改，只剩交互本身。
 * 提供了则开启「就地编辑 + 手动添加」——标题点改、失焦保存，与正文/标题同一套手感。
 */
export function KnowledgeVisualizations({
  visualizations,
  onPatch,
  theme = 'light',
}: {
  visualizations?: KnowledgeVisual[]
  /** 整体替换（传新数组）。省略即只读。 */
  onPatch?: (next: KnowledgeVisual[]) => void
  /** App 当前主题；用于把主题桥注入沙箱，默认浅色。 */
  theme?: VizTheme
}) {
  // 归一后才知道「真的有东西」。传进来 `[]` / 全是空 html 的条目都不该撑起一块空面板。
  const items = useMemo(() => normalizeVisualizations(visualizations ?? []), [visualizations])
  const [open, setOpen] = useState(true)
  const [zoomed, setZoomed] = useState<string | null>(null)
  // 粘贴表单是否展开。刻意不自动展开：列表本身才是主体，加一条是偶发动作。
  const [adding, setAdding] = useState(false)
  const editable = typeof onPatch === 'function'

  // 只读（自测 / 翻卡）且没有内容 → 整块不渲染，不留一个孤零零的标题。
  // 反过来，**可编辑时即使 0 条也要渲染**：否则「手动粘贴 HTML」这个入口永远够不着。
  if (!editable && items.length === 0) return null

  const update = (index: number, next: KnowledgeVisual): void => {
    if (!onPatch) return
    const copy = items.slice()
    copy[index] = next
    onPatch(copy)
  }
  const remove = (index: number): void => {
    if (!onPatch) return
    onPatch(items.filter((_, i) => i !== index))
  }
  /** 新增一条：整体替换（与改标题、删一条走同一条写入路径）。 */
  const add = (viz: KnowledgeVisual): void => {
    if (!onPatch) return
    if (items.length >= MAX_VISUALIZATIONS) return
    onPatch([...items, viz])
    setAdding(false)
    setOpen(true)
  }

  const zoomTarget = items.find((v) => v.id === zoomed) ?? null
  const full = items.length >= MAX_VISUALIZATIONS

  return (
    <div
      className="detail-visualizations"
      data-knowledge-visualizations
      data-viz-count={items.length}
    >
      <div className="viz-bar">
        <button type="button" className="viz-toggle" onClick={() => setOpen((v) => !v)}>
          <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 transition-transform', open && 'rotate-90')} />
          <span>交互可视化（{items.length}）</span>
        </button>
        {editable && (
          <button
            type="button"
            className="viz-add-toggle"
            data-viz-add
            disabled={full}
            title={
              full
                ? `已达上限 ${MAX_VISUALIZATIONS} 条，先删一条再加`
                : '直接粘贴 HTML 添加一条可视化'
            }
            aria-label="添加可视化"
            onClick={() => {
              setOpen(true)
              setAdding(true)
            }}
          >
            <Plus />
            <span>添加</span>
          </button>
        )}
      </div>

      {open && items.length > 0 && (
        <div className="viz-list">
          {items.map((viz, i) => (
            <VizCard
              key={viz.id}
              viz={viz}
              index={i}
              editable={editable}
              theme={theme}
              onUpdate={(next) => update(i, next)}
              onRemove={() => remove(i)}
              onZoom={() => setZoomed(viz.id)}
            />
          ))}
        </div>
      )}

      {open && adding && <VisualAddForm onCancel={() => setAdding(false)} onAdd={add} />}

      {zoomTarget && (
        <div className="viz-zoom" onClick={() => setZoomed(null)}>
          <div className="viz-zoom-inner" onClick={(e) => e.stopPropagation()}>
            <div className="viz-zoom-bar">
              <span>{zoomTarget.title.trim() || '交互可视化'}</span>
              <button type="button" onClick={() => setZoomed(null)}>
                关闭
              </button>
            </div>
            <iframe
              className="viz-iframe"
              title={zoomTarget.title.trim() || '交互可视化（放大）'}
              sandbox="allow-scripts"
              srcDoc={buildSrcdoc(zoomTarget.html, theme)}
            />
          </div>
        </div>
      )}
    </div>
  )
}

/** 单条可视化卡片：标题（可改）+ 操作按钮 + 沙箱 iframe + 可选源码编辑。 */
function VizCard({
  viz,
  index,
  editable,
  theme,
  onUpdate,
  onRemove,
  onZoom,
}: {
  viz: KnowledgeVisual
  index: number
  editable: boolean
  theme: VizTheme
  onUpdate: (next: KnowledgeVisual) => void
  onRemove: () => void
  onZoom: () => void
}) {
  // 刷新计数：只变 iframe 的 key，强制重挂载 = 演示回到初始状态。
  const [tick, setTick] = useState(0)
  const [srcOpen, setSrcOpen] = useState(false)
  const label = viz.title.trim() || `交互可视化 ${index + 1}`

  // R55：标题与源码共用 `lib/inline` 的「失焦提交、没变不发请求」——与知识点标题、
  // 元信息字段是同一套规矩（草稿跟着当前值、ESC 回滚、回车提交），不再各写一份。
  const titleField = useCommitOnBlur({
    value: viz.title,
    parse: (raw) => raw.trim(),
    onCommit: (title) => onUpdate({ ...viz, title }),
    revertTo: viz.title,
  })
  // 显式给出元素类型：同一个 hook 既要服务 <input> 又要服务 <textarea>，
  // 泛型默认是 HTMLInputElement，不写就会把 textarea 的 handler 类型标错。
  const srcField = useCommitOnBlur<string, HTMLTextAreaElement>({
    value: viz.html,
    parse: (raw) => raw,
    onCommit: (html) => onUpdate({ ...viz, html }),
    // 源码是多行文本：回车永远是换行，不该当成保存
    enterCommits: false,
  })

  return (
    <div className="viz-card" data-viz-index={index} data-viz-id={viz.id}>
      <div className="viz-head">
        {editable ? (
          <input
            className="viz-title-input"
            defaultValue={viz.title}
            placeholder="（未命名）"
            title="点击修改标题"
            {...titleField}
          />
        ) : (
          <span className="viz-title">{label}</span>
        )}
        {viz.description ? <span className="viz-desc">{viz.description}</span> : null}
        <div className="viz-actions">
          <button type="button" title="刷新" aria-label="刷新" onClick={() => setTick((t) => t + 1)}>
            <RotateCw />
          </button>
          <button type="button" title="全屏" aria-label="全屏" onClick={onZoom}>
            <Maximize2 />
          </button>
          <button
            type="button"
            title="新窗口打开"
            aria-label="新窗口打开"
            onClick={() => openInNewWindow(viz.html)}
          >
            <ExternalLink />
          </button>
          {editable && (
            <button
              type="button"
              title={srcOpen ? '收起源码' : '编辑源码'}
              aria-label="编辑源码"
              onClick={() => setSrcOpen((v) => !v)}
            >
              <Code2 />
            </button>
          )}
          {editable && (
            <button type="button" title="删除" aria-label="删除" onClick={onRemove}>
              <Trash2 />
            </button>
          )}
        </div>
      </div>

      <div
        className="viz-frame"
        style={viz.height ? { height: viz.height, aspectRatio: 'auto' } : undefined}
      >
        <iframe
          key={`${viz.id}-${tick}-${theme}`}
          className="viz-iframe"
          title={label}
          sandbox="allow-scripts"
          loading="lazy"
          srcDoc={buildSrcdoc(viz.html, theme)}
        />
      </div>

      {editable && srcOpen && (
        <textarea
          className="viz-src"
          defaultValue={viz.html}
          spellCheck={false}
          aria-label="可视化 HTML 源码"
          {...srcField}
        />
      )}
    </div>
  )
}

/** UTF-8 字节数。与 `normalizeVisualizations` 同一口径，前端先拦一道给出人话提示。 */
function byteLength(s: string): number {
  try {
    return new TextEncoder().encode(s).length
  } catch {
    return s.length
  }
}

/**
 * 「+ 添加」展开的粘贴表单（R58）：标题 + 可选高度 + HTML 源码。
 *
 * 只在**提交那一刻**做校验（而不是边打字边红），因为粘贴 HTML 一定会先经过
 * 一堆超限的中间状态。三条硬规则与写入侧完全一致（超限就报错、不静默截断）：
 *   1. 源码非空；
 *   2. 单条 ≤ 256 KB（UTF-8 字节，与后端 `MAX_VISUAL_HTML_BYTES` 同源常量）；
 *   3. 可选「从本地 .html 文件读入」——只是把文件内容填进 textarea，
 *      用户仍能预览/改写后再提交（与 MCP 的 `visualization_file` 是两条路）。
 */
function VisualAddForm({
  onAdd,
  onCancel,
}: {
  onAdd: (viz: KnowledgeVisual) => void
  onCancel: () => void
}) {
  const [title, setTitle] = useState('')
  const [html, setHtml] = useState('')
  const [height, setHeight] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  const pickFile = (file: File | undefined): void => {
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      setHtml(typeof reader.result === 'string' ? reader.result : '')
      // 标题留空才用文件名兜底：用户已经取过名就别覆盖
      setTitle((t) => t || file.name.replace(/\.html?$/i, ''))
      setErr(null)
    }
    reader.onerror = () => setErr(`读取文件失败：${file.name}`)
    reader.readAsText(file)
  }

  const submit = (): void => {
    const src = html.trim()
    if (!src) {
      setErr('请先粘贴 HTML 源码，或从本地 .html 文件读入。')
      return
    }
    const bytes = byteLength(src)
    if (bytes > MAX_VISUAL_HTML_BYTES) {
      setErr(
        `HTML 体积 ${(bytes / 1024).toFixed(1)} KB 超过上限 ` +
          `${MAX_VISUAL_HTML_BYTES / 1024} KB（多半是把整包 base64 大图或 build 产物贴上来了）。`,
      )
      return
    }
    const h = Number.parseInt(height, 10)
    const viz: KnowledgeVisual = {
      // 前端生成的 id 只求「本次会话内稳定」：写入后后端会原样保留。
      id: `viz-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: title.trim(),
      html: src,
      ...(Number.isFinite(h) && h > 0 ? { height: Math.round(h) } : {}),
    }
    onAdd(viz)
  }

  return (
    <div className="viz-add" data-viz-add-form>
      <div className="viz-add-row">
        <input
          className="viz-add-title"
          placeholder="标题（可留空，留空显示「交互可视化 N」）"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <input
          className="viz-add-height"
          type="number"
          min={80}
          placeholder="高度 px（可选，默认 16:9）"
          value={height}
          onChange={(e) => setHeight(e.target.value)}
        />
      </div>
      <textarea
        className="viz-add-src"
        placeholder="在这里直接粘贴完整 HTML（含 <style> / <script>）。必须是自包含的：外链一律加载不到（沙箱 CSP 默认全禁）。"
        spellCheck={false}
        value={html}
        onChange={(e) => {
          setHtml(e.target.value)
          if (err) setErr(null)
        }}
        aria-label="可视化 HTML 源码（新增）"
      />
      {err ? <div className="viz-add-err">{err}</div> : null}
      <div className="viz-add-actions">
        <input
          ref={fileRef}
          type="file"
          accept=".html,.htm,text/html"
          hidden
          onChange={(e) => {
            pickFile(e.target.files?.[0])
            // 清空 value：同一个文件连选两次也要触发 onChange
            e.target.value = ''
          }}
        />
        <button type="button" className="viz-add-file" onClick={() => fileRef.current?.click()}>
          <Upload />
          从文件读入
        </button>
        <span className="viz-add-size">{html.trim() ? `${(byteLength(html.trim()) / 1024).toFixed(1)} KB` : ''}</span>
        <button type="button" className="viz-add-cancel" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="viz-add-ok" data-viz-add-submit onClick={submit}>
          添加
        </button>
      </div>
    </div>
  )
}
