// 可视化的「主题桥」与沙箱 CSP（从 `apps/web` 上移到 shared）。
//
// 为什么必须只有一份：
//   除了网页的 iframe，现在还有第二个消费者——`scripts/figure-redraw.ts` 要把模型重绘的
//   SVG 渲染成 PNG 做比对。如果它自己复制一份 `--viz-*` 变量，就会出现「脚本里看着对、
//   页面里发灰」这种最难查的偏差（同一张图两套配色），与 Markdown 规则、PDF 渲染器
//   「同一份实现」的原则相冲突。所以搬到这里，网页与脚本都 import 它。

/** 主题：跟随 App 的浅色 / 暗黑。沙箱 iframe 拿不到父页面的 data-theme，需注入。 */
export type VizTheme = 'light' | 'dark'

/**
 * 沙箱 CSP：放行内联样式与脚本（自包含演示全靠它们），其余一律关。
 * 图片/字体/媒体只收 `data:`（外加 `blob:` 给 canvas 之类），`connect-src 'none'`
 * 断掉 fetch / XHR / WebSocket——演示不该在阅读页里往外发请求。
 */
export const VIZ_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'"

/**
 * 注入沙箱的「主题桥」。
 *
 * 这里做两件事：
 *   1. 把 App 的调色板映射成一组 `--viz-*` 变量，作者 HTML 用它们即可自动跟随主题；
 *   2. 给 `html/body` 一版兜底底色与 `color-scheme`，让没自带背景的页面也有正确画布。
 * 注入点在 head 最前面：作者自己的样式仍在后面、**优先级更高**，不会被盖掉。
 */
export const VIZ_THEME_CSS = `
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
export function buildVizSrcdoc(html: string, theme: VizTheme): string {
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
