// 交互可视化（R53）：挂在知识点详情页正文**下方**的一块「可执行 HTML」区域。
//
// 为什么是独立字段而不是塞进 content：
//   1. 与 `references` 同一个理由——`content_hash` 只代表正文。可视化往往是一次性
//      生成的交互件（算法演示 / 几何动画），它的增删改不该让「正文是否改动过」失真；
//   2. 正文里混入一整段 `<style>/<script>` 之后，Markdown 编辑器会把它当普通文本，
//      下一次改正文极易误删或复制（R23 的教训：凡是被改写过的正文都不可逆）。
//
// 承载方式由前端负责（`<iframe sandbox srcdoc>`），本模块只做**数据归一**：
// 把调用方（AI / HTTP / MCP 文件导入）传进来的脏形状收拾成一个规整数组。
// 归一规则刻意宽松（脏数据就地修补，不抛错），因为调用方是 LLM，格式几乎不可能守规。

/**
 * 一条交互可视化。
 *
 * `html` 是**自包含**的完整 HTML 片段（推荐就是一份 `<!DOCTYPE html>…`）：样式与脚本
 * 必须内联，前端会把它塞进 `srcdoc` 并且**禁止一切外部请求**（CSP: default-src 'none'）。
 * 需要图片时用 `data:` / `blob:`；需要字体时也用 `data:`。
 */
export interface KnowledgeVisual {
  /** 稳定标识：用来给 React 做 key，切节点时强制重挂载 iframe。缺失由归一补 `viz-N`。 */
  id: string
  /** 标题，展示在可视化块上方（折叠标题 + 卡片头）。可为空串。 */
  title: string
  /** 自包含 HTML 源码。 */
  html: string
  /**
   * 期望高度（像素）。省略则前端按容器比例（默认 16:9）撑开。
   * 参考件 body 自带 `min-height:100vh`，多数情况下让它内部自滚即可，不必按内容撑高。
   */
  height?: number
  /** 一句话说明（这条可视化演示什么），展示在标题旁。可为空串。 */
  description?: string
}

/**
 * 单条 HTML 的体积上限（字节）。256 KB ≈ 一份中等复杂的自包含交互件。
 *
 * 设上限而不是不限，是因为超限几乎总是「误把整个 build 产物 / base64 大图贴进来了」——
 * 那种东西既拖慢详情页，也不是一个知识点该承载的。超限的条目**整条丢弃**（见下），
 * 而不是截断：截断 HTML 会得到一个语法破碎、控制台报错的半成品，比没有更糟。
 */
export const MAX_VISUAL_HTML_BYTES = 256 * 1024

/** 单个知识点承载的可视化条数上限。超过的部分丢弃。 */
export const MAX_VISUALIZATIONS = 5

/** 用 TextEncoder 数字节（Node 与浏览器都有），而不是 `str.length`——后者数的是 UTF-16 码元。 */
function byteLength(s: string): number {
  try {
    return new TextEncoder().encode(s).length
  } catch {
    // 理论上不会发生；退回到码元数，至少是个上界估计。
    return s.length
  }
}

/**
 * 把任意形状的「可视化」入参归一成规整数组。
 *
 * 接受的形状：
 *   · `KnowledgeVisual[]`（正常路径）；
 *   · 单个对象（调用方只给一条、忘了包数组）；
 *   · JSON 字符串（列里读出来的原文，或 MCP 桥接层把数组序列化成了字符串）。
 *
 * 每条必须能取出非空的 `html`（对象取 `.html`，裸字符串则整串当 html）。
 * 其余字段缺失一律补默认值：`id` 补 `viz-N`（按最终顺序），`title` / `description` 补空串。
 * 体积 / 条数超限的条目**静默丢弃**——这是「脏数据就地归一」的一贯做法，
 * 归一失败不该让整次写入失败（否则一个节点的可视化坏了会连正文一起写不进去）。
 */
export function normalizeVisualizations(raw: unknown): KnowledgeVisual[] {
  let items: unknown[] = []
  if (Array.isArray(raw)) {
    items = raw
  } else if (typeof raw === 'string') {
    const s = raw.trim()
    if (!s) return []
    try {
      const parsed = JSON.parse(s)
      items = Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      // 不是 JSON：当成「一段裸 HTML」，包装成单条。
      items = [{ html: s }]
    }
  } else if (raw && typeof raw === 'object') {
    items = [raw]
  }

  const out: KnowledgeVisual[] = []
  for (const item of items) {
    if (out.length >= MAX_VISUALIZATIONS) break

    let html = ''
    let title = ''
    let description = ''
    let id = ''
    let height: number | undefined

    if (typeof item === 'string') {
      html = item
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>
      html = typeof o.html === 'string' ? o.html : ''
      title = typeof o.title === 'string' ? o.title.trim() : ''
      description = typeof o.description === 'string' ? o.description.trim() : ''
      id = typeof o.id === 'string' ? o.id.trim() : ''
      if (typeof o.height === 'number' && Number.isFinite(o.height) && o.height > 0) {
        height = Math.round(o.height)
      }
    }

    html = html.trim()
    if (!html) continue
    if (byteLength(html) > MAX_VISUAL_HTML_BYTES) continue

    out.push({
      id: id || `viz-${out.length + 1}`,
      title,
      html,
      ...(height !== undefined ? { height } : {}),
      description,
    })
  }
  return out
}
