/**
 * Markdown → 小程序 rich-text 节点树。
 *
 * 为什么不用现成库：小程序没有 DOM，`marked` 输出的 HTML 虽然能塞进 `<rich-text>`，
 * 但 `class` 在 rich-text 里不生效（只有内联 `style` 可用），而 marked 的输出依赖
 * class 做排版——直接塞进去会得到一堆没有任何样式的裸文字。
 * 所以这里直接产出**带内联 style 的节点树**，一次到位。
 *
 * 支持：标题 h1-h3、段落、加粗、斜体、行内代码、代码块、无序/有序列表、
 *       引用块、分割线、链接（显示为「文字(链接)」）、表格（降级为文本行）。
 *
 * 公式：小程序无法渲染 LaTeX，这里把 $...$ / $$...$$ 原样保留并加等宽高亮样式，
 * 至少保证「矩阵/积分符号」这些字符本身可读，不会被当成普通文字混排里吞掉。
 * 需要真正排版公式时属于后续增强项（接服务端图片渲染），不在精简版范围内。
 */

/** 行内样式常量（rich-text 只认内联 style）。 */
const S = {
  p: 'font-size:30rpx;line-height:1.7;color:#1f2328;margin:0 0 20rpx 0;',
  h1: 'font-size:42rpx;font-weight:600;line-height:1.4;color:#111;margin:28rpx 0 18rpx;',
  h2: 'font-size:36rpx;font-weight:600;line-height:1.45;color:#111;margin:26rpx 0 16rpx;',
  h3: 'font-size:32rpx;font-weight:600;line-height:1.5;color:#222;margin:22rpx 0 14rpx;',
  bold: 'font-weight:600;',
  italic: 'font-style:italic;',
  code:
    'font-family:Consolas,Menlo,monospace;font-size:26rpx;background:#f2f3f5;color:#c7254e;padding:2rpx 8rpx;border-radius:6rpx;',
  pre:
    'display:block;font-family:Consolas,Menlo,monospace;font-size:25rpx;line-height:1.6;background:#f6f8fa;color:#24292f;padding:20rpx;border-radius:10rpx;margin:0 0 20rpx 0;white-space:pre-wrap;word-break:break-all;',
  li: 'font-size:30rpx;line-height:1.7;color:#1f2328;margin:0 0 10rpx 0;',
  quote:
    'border-left:6rpx solid #d0d7de;padding:6rpx 0 6rpx 20rpx;color:#57606a;font-size:29rpx;line-height:1.7;margin:0 0 20rpx 0;',
  hr: 'border:0;border-top:2rpx solid #e5e7eb;margin:28rpx 0;',
  link: 'color:#3b82f6;',
  math:
    'font-family:Consolas,Menlo,monospace;font-size:27rpx;background:#eef4ff;color:#1d4ed8;padding:2rpx 8rpx;border-radius:6rpx;',
  // 块级公式：整行 $$...$$，居中单独一行（小程序端按原样显示，demo 端交给 KaTeX）
  mathBlock:
    'font-family:Consolas,Menlo,monospace;font-size:30rpx;display:block;text-align:center;color:#1d4ed8;margin:16rpx 0;',
  table: 'font-size:26rpx;line-height:1.6;color:#374151;',
}

/** 造一个文本节点。 */
function t(text, style) {
  return style ? { type: 'text', text, style } : { type: 'text', text }
}

/** 造一个块级节点。 */
function block(text, style, extra) {
  return Object.assign({ type: 'text', text, style }, extra || {})
}

/**
 * 行内解析：把一段文字拆成带样式的节点数组。
 *
 * 顺序很重要：先切公式（`$...$` 里的 `*` 不该被当成斜体），
 * 再处理代码，最后才是粗斜体。
 */
function parseInline(text) {
  if (!text) return []
  const out = []
  let rest = text

  while (rest.length > 0) {
    // 1) 行内公式 $...$（不跨行，避免吃掉整段）
    let m = /^\$([^$\n]+)\$/.exec(rest)
    if (m) {
      out.push(Object.assign(t('$' + m[1] + '$', S.math), { math: 'inline' }))
      rest = rest.slice(m[0].length)
      continue
    }
    // 2) 行内代码 `...`
    m = /^`([^`\n]+)`/.exec(rest)
    if (m) {
      out.push(t(m[1], S.code))
      rest = rest.slice(m[0].length)
      continue
    }
    // 3) 加粗 **...** 或 __...__
    m = /^(\*\*|__)([\s\S]+?)\1/.exec(rest)
    if (m) {
      out.push(t(m[2], S.bold))
      rest = rest.slice(m[0].length)
      continue
    }
    // 4) 斜体 *...* 或 _..._（要求内侧不是空格，避免误伤 2*3*4 这类）
    m = /^(\*|_)(?=\S)([\s\S]+?)(?<=\S)\1/.exec(rest)
    if (m) {
      out.push(t(m[2], S.italic))
      rest = rest.slice(m[0].length)
      continue
    }
    // 5) 链接 [文字](url)：小程序内不能直接跳外链，显示成「文字(域名)」
    m = /^\[([^\]]*)\]\(([^)\s]+)\)/.exec(rest)
    if (m) {
      out.push(t(m[1], S.link))
      out.push(t('(' + shortUrl(m[2]) + ')', S.link))
      rest = rest.slice(m[0].length)
      continue
    }
    // 6) 普通文字：吃到下一个可能触发上述规则的位置
    const next = rest.slice(1).search(/[$`*_[\\]/)
    if (next < 0) {
      out.push(t(rest))
      rest = ''
    } else {
      out.push(t(rest.slice(0, next + 1)))
      rest = rest.slice(next + 1)
    }
  }
  return out
}

/** 链接地址太长会把正文挤爆，只显示主机名。 */
function shortUrl(url) {
  const m = /^https?:\/\/([^/]+)/.exec(url)
  return m ? m[1] : url
}

/**
 * 把 Markdown 转成 rich-text 的 nodes 数组。
 * @param {string} md
 * @returns {Array<object>}
 */
function markdownToNodes(md) {
  const src = String(md || '').replace(/\r\n/g, '\n')
  if (!src.trim()) return []

  const lines = src.split('\n')
  const nodes = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // 空行
    if (!line.trim()) {
      i++
      continue
    }

    // 块级公式 $$...$$（同一行）。跨行的 $$...$$ 暂不拆分，会作为普通段落
    // 保留原文——行内公式已覆盖绝大多数场景，跨行块级留作后续增强。
    const blockMath = /^\s*\$\$\s*([\s\S]+?)\s*\$\$\s*$/.exec(line)
    if (blockMath) {
      nodes.push(Object.assign(block('$' + blockMath[1] + '$', S.mathBlock), { math: 'block' }))
      i++
      continue
    }

    // 代码块 ```lang ... ```
    if (/^\s*```/.test(line)) {
      i++
      const buf = []
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        buf.push(lines[i])
        i++
      }
      i++ // 跳过结束的 ```
      nodes.push(block(buf.join('\n'), S.pre))
      continue
    }

    // 分割线
    if (/^\s*([-*_])\s*\1\s*\1[\s\S]*$/.test(line) && line.trim().length >= 3) {
      nodes.push({ name: 'div', attrs: { style: S.hr } })
      i++
      continue
    }

    // 标题 # ## ###
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      const level = Math.min(h[1].length, 3)
      const style = level === 1 ? S.h1 : level === 2 ? S.h2 : S.h3
      // h 标记标题级别：详情页据此判断「正文第一个 h1 是不是和页面标题重复」，
      // 否则卡片标题 + 正文 h1 会把同一个标题连着印两遍（大屏上很扎眼）。
      // 用显式标记而不是比对 style 字符串，理由同公式节点。
      nodes.push(Object.assign(block(h[2].trim(), style), { h: level }))
      i++
      continue
    }

    // 引用块 >（连续多行合并）
    if (/^\s*>\s?/.test(line)) {
      const buf = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      const inner = parseInline(buf.join(' '))
      inner.forEach((n) => {
        n.style = (n.style || '') + S.quote
      })
      nodes.push({ name: 'div', children: inner, attrs: { style: 'margin:0 0 20rpx 0;' } })
      continue
    }

    // 表格：降级成逐行文本（小程序里表格可读性差，且 rich-text 不支持 table 布局）
    if (/^\s*\|/.test(line)) {
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        const raw = lines[i].trim()
        // 跳过 |---|---| 分隔行
        if (!/^\|[\s:|-]+\|?$/.test(raw)) {
          const cells = raw
            .replace(/^\||\|$/g, '')
            .split('|')
            .map((c) => c.trim())
            .filter((c) => c !== '')
          if (cells.length) nodes.push(block(cells.join('  ·  '), S.table))
        }
        i++
      }
      continue
    }

    // 无序列表 - / * / +
    if (/^\s*[-*+]\s+/.test(line)) {
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const body = lines[i].replace(/^\s*[-*+]\s+/, '')
        const kids = parseInline(body)
        kids.unshift(t('· ', S.li))
        nodes.push({ name: 'div', children: kids, attrs: { style: S.li } })
        i++
      }
      continue
    }

    // 有序列表 1. 2.
    const ol = /^\s*(\d+)[.)]\s+/
    if (ol.test(line)) {
      while (i < lines.length && ol.test(lines[i])) {
        const m = ol.exec(lines[i])
        const body = lines[i].replace(ol, '')
        const kids = parseInline(body)
        kids.unshift(t(m[1] + '. ', S.li))
        nodes.push({ name: 'div', children: kids, attrs: { style: S.li } })
        i++
      }
      continue
    }

    // 普通段落：连续非空行合并（段落内的单换行保留为换行符）
    const buf = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(#{1,6}\s|>|\||[-*+]\s|\d+[.)]\s|```|\$\$)/.test(lines[i])
    ) {
      buf.push(lines[i])
      i++
    }
    if (buf.length) {
      nodes.push({ name: 'div', children: parseInline(buf.join('\n')), attrs: { style: S.p } })
    } else {
      // 兜底：避免某些怪异行让 i 不前进导致死循环
      i++
    }
  }

  return nodes
}

/** 纯文本摘要：用于列表卡片（去掉 Markdown 标记）。 */
function toPlainText(md, maxChars) {
  const limit = maxChars || 120
  const s = String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~|-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > limit ? s.slice(0, limit) + '…' : s
}

/**
 * 节点树 → HTML 字符串（浏览器端 demo 用）。
 *
 * 与 `markdownToNodes` 是**同一份解析结果**的两种落法：小程序塞进 `<rich-text nodes>`，
 * 浏览器塞进 `innerHTML`。这样 H5 demo 和微信小程序不会因为各写一套渲染而分叉——
 * demo 里看到的效果就是小程序里会看到的效果。
 *
 * 公式处理：
 * - 解析阶段公式被保留成 `$...$` 文本 + `S.math` 样式（小程序端就显示这个）
 * - 这里额外给它加 `data-tex` 属性，让浏览器端的 KaTeX 能接手排版。
 *   只认 `style === S.math` 的节点，所以**代码块里的 `$` 不会被误当成公式**
 *   （代码块是 S.pre 样式，行内代码是 S.code 样式）。
 *
 * 安全：所有文本都经过 `esc()`，不会因为正文里有 `<script>` 而被执行。
 */
function nodesToHtml(nodes) {
  const esc = (s) =>
    String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')

  const render = (arr) => {
    if (!Array.isArray(arr)) return ''
    return arr
      .map((n) => {
        if (!n) return ''
        const style = n.style ? ` style="${esc(n.style)}"` : ''
        const kids = render(n.children)
        if (n.name === 'div') return `<div${style}>${kids}</div>`
        if (n.name) return `<${n.name}${style}>${kids}</${n.name}>`

        // 公式节点（由解析器打上 n.math = 'inline' | 'block' 标记）：
        // 保留 $...$ 文本，同时标记出 tex 源码供浏览器端 KaTeX 接手。
        // 用 n.math 判断而不是比对 style 字符串——样式里任何一次微调
        // 都会让 style 相等判断悄悄失效，而标记是解析器显式给的契约。
        if (n.math === 'inline' || n.math === 'block') {
          const raw = String(n.text || '')
          // 去掉首尾的 $（解析器保证成对）
          const tex = raw.replace(/^\$/, '').replace(/\$$/, '')
          const isBlock = n.math === 'block'
          return `<span class="akg-math${isBlock ? ' block' : ''}" data-tex="${esc(tex)}"${
            isBlock ? ' data-display="block"' : ''
          }${style}>${esc(raw)}</span>`
        }

        // type === 'text'：换行符转成 <br>，其余转义
        return `<span${style}>${esc(n.text || '').replace(/\n/g, '<br>')}</span>`
      })
      .join('')
  }

  return render(nodes)
}

/**
 * 把节点树里的公式节点**就地**替换成 KaTeX 排好的 rich-text 节点（**小程序专用**）。
 *
 * 这条链路的演变，改这里前务必读：
 *   - 最初打算用服务端把公式排成 PNG，再换成 `<img>` 节点。做下来发现这条路
 *     坑很多：rich-text 的图片标签是 `img`（不是 `image`，后者会被静默丢弃）、
 *     只认网络图片、PNG 按 deviceScaleFactor=2 渲染导致显示尺寸要额外换算
 *     （不给尺寸公式会比正文整整大一倍）。
 *   - 现在改用 `@rojer/katex-mini` 在小程序里本地把 TeX 排成虚拟 DOM，
 *     再翻译成 rich-text 的 nodes。公式是文本，可选中复制，任意 DPI 下都锐利，
 *     不需要 Chrome、不需要图片缓存、没有网络请求。
 *
 * 为什么这个方法是**同步**的：本地渲染不涉及网络，一次调用即可完成，
 * 页面无需等待、没有「公式一个个浮出来」的过程。
 *
 * 递归处理：公式可能出现在列表项、引用块、表格行等子节点里，不能只看顶层。
 *
 * 渲染失败时退回原文节点，至少能读到 TeX 源码，不会整篇崩掉。
 *
 * 浏览器端（demo）不用这个方法：那里的公式由 window.AKMath 在 DOM 里直接
 * 调 KaTeX，排版更精确。本方法在浏览器里检测到无本地渲染器时会原样跳过，
 * 保留 math 节点上的 data-tex 属性交给 AKMath。
 *
 * @param {Array} nodes markdownToNodes 的结果
 * @returns {Array} 替换后的节点树（同步）
 */
function injectLatex(nodes) {
  if (!Array.isArray(nodes)) return nodes

  // 懒加载本地渲染器：只在小程序运行时存在（浏览器端没有 require('@rojer/katex-mini')），
  // 且失败时静默降级——不该因为一个可选能力把解析本身弄坏。
  //
  // 在模块作用域 require（Node 的模块缓存会把开销降到仅返回对象引用），
  // 而不是在函数里 require：tsx 在把 .js 当 ESM 编译时，函数体内的 require()
  // 会和顶层的 module.exports 冲突，报 "Identifier 'module' has already been declared"。
  // 在小程序运行时（CJS）和 tsx 测试环境里都能稳定工作。
  const r = loadLatexRenderer()

  if (!r || typeof r.render !== 'function') {
    // 浏览器端或渲染器缺失：原样保留公式节点，交给浏览器端的 AKMath 接手。
    return nodes
  }

  const out = []
  for (const n of nodes) {
    if (!n) continue

    if (n.math === 'inline' || n.math === 'block') {
      const tex = String(n.text || '').replace(/^\$/, '').replace(/\$$/, '')
      const isBlock = n.math === 'block'

      let rendered
      try {
        rendered = r.render(tex, isBlock)
      } catch (e) {
        // 渲染器本身抛错（底层初始化失败、内存不足等）时**不能**把异常透出去：
        // 一个公式的问题会炸掉整篇正文渲染。退回原始公式节点，正文照样能看。
        rendered = null
      }
      // rendered 可能是 null（抛错）或 []（空结果），此时回退到原始公式节点 n；
      // 注意必须用 [n] 包裹，否则 ...n 会试图展开一个非数组对象而抛 TypeError。
      out.push(...(Array.isArray(rendered) && rendered.length ? rendered : [n]))
      continue
    }

    if (n.children && n.children.length) {
      n.children = injectLatex(n.children)
    }
    out.push(n)
  }
  return out
}

/** 在模块作用域加载本地 LaTeX 渲染器。浏览器端没有 require，返回 null。 */
function loadLatexRenderer() {
  if (typeof require !== 'function') return null
  try {
    return require('./latex') || null
  } catch (e) {
    return null
  }
}

// 双格式导出：微信小程序用 CommonJS（module.exports），
// 浏览器端 demo 直接把本文件当 <script> 加载（挂到 window.AKMarkdown）。
// 同一份源码两端共用，避免「demo 看到的渲染」和「小程序看到的渲染」各写一套而分叉。
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    markdownToNodes,
    parseInline,
    toPlainText,
    nodesToHtml,
    injectLatex,
  }
} else if (typeof window !== 'undefined') {
  window.AKMarkdown = {
    markdownToNodes,
    parseInline,
    toPlainText,
    nodesToHtml,
    injectLatex,
  }
}
