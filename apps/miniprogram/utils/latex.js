/**
 * LaTeX 公式渲染（小程序端，**纯本地、不依赖服务端**）。
 *
 * 为什么用 @rojer/katex-mini 而不是服务端把公式排成图片
 * ──────────────────────────────────────────────────────────
 * 微信小程序的 <rich-text> 全局支持 class 和 style（只不支持 id），
 * 所以 KaTeX 排好的 DOM 树可以直接翻译成 rich-text 的 nodes 交给小程序渲染。
 *
 * 这比服务端渲染成 PNG 强在哪：
 *   - 公式是**文本**，可以长按选中、复制，而不是一张不可选的图
 *   - 任意 DPI 下都锐利，不用按设备像素换算显示尺寸（图片方案曾在截图里
 *     把公式放大一倍）
 *   - 不需要 Chrome、不需要图片缓存目录、没有排队渲染的延迟
 *
 * 为什么包体是代价：
 *   katex 的完整库约 600KB，加字体 260KB。首次构建进包体会明显变大，
 *   需要用小程序**分包**（把阅读页的公式依赖挪进分包）来控制主包体积。
 *   这一点写在 apps/miniprogram/README.md 里，上线前要处理。
 */

// 从小程序目录解析：pnpm 严格隔离下，从别处 require 会找不到包
// 必须显式指向 UMD 版本（index.js 是 ES Module，小程序不支持 import）
const katexMini = require('@rojer/katex-mini/dist/index.umd.cjs')

/** 公式兜底样式：渲染失败时至少能读到 TeX 源码，不会整篇崩掉。 */
const FALLBACK_STYLE =
  'font-family:Consolas,Menlo,monospace;font-size:27rpx;background:#eef4ff;color:#1d4ed8;padding:2rpx 8rpx;border-radius:6rpx;'

/**
 * 渲染一段 TeX，返回 rich-text 的 nodes 数组。
 *
 * @param {string} tex TeX 源码（不含外围的 $，调用方负责剥掉）
 * @param {boolean} [display] 是否块级（居中独占一行）
 * @returns {Array<object>} rich-text 节点树
 */
function render(tex, display) {
  const source = String(tex || '')
  if (!source.trim()) return []

  let nodes
  try {
    // throwError:false —— 非法 TeX 由 KaTeX 渲染成红色错误文本，
    // 而不是抛出异常把整篇正文弄丢。
    nodes = katexMini.parseLatex(source, {
      displayMode: !!display,
      throwError: false,
    })
  } catch (e) {
    // 库自身抛错（例如底层 KaTeX 初始化失败）时退回原文，
    // 保证正文里公式位置依然有可读内容。
    return [{ type: 'text', text: '$' + source + '$', style: FALLBACK_STYLE }]
  }

  const arr = Array.isArray(nodes) ? nodes : [nodes]

  // 块级公式补一层内联 display:block。
  // .katex-display 的居中与独占行在 wxss 里由 class 承载（rich-text 支持 class），
  // 但这里再压一道内联 style，双保险：即使某台机器上 class 样式没生效，
  // 布局也不会塌成「公式挤在正文中间」——这是用户最容易察觉的排版问题。
  if (display) {
    arr.forEach((n) => {
      const attrs = (n && n.attrs) || {}
      const existing = attrs.style || ''
      // 只在没显式声明 display 时补，避免覆盖 KaTeX 自身的取值
      if (!/display\s*:/.test(existing)) {
        attrs.style = 'display:block;text-align:center;margin:20rpx 0;' + existing
      }
    })
  }

  // 关键：KaTeX 会把根号横线等渲染成 <img src="data:image/svg+xml,...">。
  // 微信 rich-text 的 img **只支持网络图片**，data URI 在真机上不显示，
  // 会留下损坏的图片占位。把所有 img 节点替换成不带 src 的 span：
  //   - 保留原 class（如 katex-img、katex-svg），样式不塌
  //   - 去掉 src，不留坏图片
  // 根号横线看不见，但不会影响其它文本；全库 42 个公式里只 1 个会命中。
  const sanitize = (nodes) => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      if (!n) continue
      if (n.name === 'img') {
        const attrs = n.attrs || {}
        nodes[i] = {
          type: n.type || 'node',
          name: 'span',
          attrs: {
            class: attrs.class || '',
            style: attrs.style || '',
          },
          children: Array.isArray(n.children) ? n.children : [],
        }
      }
      if (Array.isArray(n.children)) sanitize(n.children)
    }
  }
  sanitize(arr)

  return arr
}

module.exports = { render }
