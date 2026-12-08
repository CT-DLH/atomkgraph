// LaTeX 渲染（浏览器端）：用 KaTeX 在前端直接排版。
//
// 为什么 demo/网页走前端渲染、而小程序走服务端 PNG：
//   - 浏览器有 DOM、CSS、字体，KaTeX 能把公式排得最精确
//   - 小程序的 <rich-text> 只认内联 style，KaTeX 那套 class 完全不生效，只能取图片
// 两条路都保留，按运行环境选，不强行统一。
//
// 与 apps/miniprogram/utils/markdown.js 的分工：
//   解析器把公式保留成 `$...$` 文本并标上 class="akg-math" data-tex="源码"，
//   本文件负责把这些占位 span 换成 KaTeX 排版结果。
//   之所以不在解析器里直接渲：那个文件要同时给小程序用，小程序没有 KaTeX。
;(function () {
  'use strict'

  /** KaTeX 是否可用（离线或 CDN 挂了时为 false，此时降级成原文）。 */
  function hasKatex() {
    return typeof window.katex !== 'undefined' && typeof window.katex.renderToString === 'function'
  }

  /**
   * 把容器内所有 `.akg-math[data-tex]` 占位替换成排版好的公式。
   *
   * 用 DOM 树遍历而不是对 HTML 字符串做正则替换：
   * 正则会被代码块里的 `$`、属性里的引号、嵌套标记搞坏，
   * 而浏览器已经把结构解析好了，直接改 DOM 最稳。
   *
   * @param {HTMLElement} root 容器
   */
  function renderMathIn(root) {
    if (!root) return
    var nodes = root.querySelectorAll('.akg-math[data-tex]')
    if (!nodes.length) return

    if (!hasKatex()) {
      // 降级：去掉占位样式，保留 $...$ 原文（已经是可读的文本）
      for (var i = 0; i < nodes.length; i++) {
        nodes[i].removeAttribute('data-tex')
      }
      return
    }

    for (var j = 0; j < nodes.length; j++) {
      var el = nodes[j]
      var tex = el.getAttribute('data-tex') || ''
      var isBlock = el.getAttribute('data-display') === 'block'
      try {
        var html = window.katex.renderToString(tex, {
          displayMode: isBlock, // 块级公式居中、单独成行
          throwOnError: false,
          strict: 'ignore',
        })
        el.innerHTML = html
        el.removeAttribute('data-tex')
        el.removeAttribute('data-display')
        // 排版后不需要原来的等宽兜底样式，交给 KaTeX 自己的样式
        el.removeAttribute('style')
        el.className = 'akg-math rendered' + (isBlock ? ' block' : '')
      } catch (e) {
        el.removeAttribute('data-tex')
        el.removeAttribute('data-display')
      }
    }
  }

  window.AKMath = {
    hasKatex: hasKatex,
    renderMathIn: renderMathIn,
  }
})()
