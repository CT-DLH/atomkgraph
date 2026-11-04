// 题干「兜底概述」：在**没有 AI 概述**时，把题干压成一句可读的单行文本。
//
// 抽成独立模块（无 React / 无 DOM 依赖）是为了能被 node 侧的测试直接 import ——
// 这个函数里有真实逻辑（Markdown 装饰清理、码点截断、公式保护），
// 留在组件文件里就只能靠浏览器验证，成本高且覆盖不到边界。

/**
 * 把 Markdown 题干压成一行概述。
 *
 * 与旧实现（`stem.replace(/[$\\]/g, '').slice(0, 40)`）的三点区别：
 * 1. 不再无脑剥离 `$` / `\` —— 那会把 `$z=5-y$` 变成 `z=5-y`，却仍留下 `**`、`^`、`_` 等噪声；
 *    这里先清掉常见 Markdown 装饰（标题井号、加粗、行内代码、列表符号、引用号、表格竖线），
 *    公式内容整体保留（`$` 本身是渲染标记，纯文本里留着反而更易读）；
 * 2. 按**码点**截断（`[...s]`），不会把 emoji / 代理对劈成半个字符；
 * 3. 截断点若落在 `$…$` 内部，回退到该 `$` 之前 —— 不产出「半个公式」这种读不通的残片。
 */
export function summarizeStem(raw: string, limit = 40): string {
  let s = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  s = s
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\|/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
  const chars = [...s]
  if (chars.length <= limit) return s
  let cut = limit
  const head = chars.slice(0, cut).join('')
  // `$` 个数为奇数 → 截断点落在公式内部，回退到最后一个 `$` 之前
  if ((head.match(/\$/g) ?? []).length % 2 === 1) {
    const lastDollar = head.lastIndexOf('$')
    if (lastDollar > 0) cut = lastDollar
  }
  return chars.slice(0, cut).join('').trimEnd() + '…'
}
