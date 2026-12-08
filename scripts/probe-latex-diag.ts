// 精确诊断：从真实正文里抓出所有 $...$ 片段，逐个经解析 → HTML → 属性，看哪一步丢内容。
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'

const require_ = createRequire(import.meta.url)
const MD = require_('../apps/miniprogram/utils/markdown.js') as {
  markdownToNodes: (md: string) => Array<Record<string, any>>
  nodesToHtml: (nodes: Array<Record<string, any>>) => string
}

const BASE = 'http://127.0.0.1:3939'

async function main() {
  // 取那个含 42 个公式的节点
  const outline = await (await fetch(BASE + '/api/knowledge/outline?depth=0&children=0')).json()
  let target: any = null
  const stack = [...outline.roots]
  while (stack.length && !target) {
    const cur = stack.shift()
    const d = await (await fetch(BASE + '/api/knowledge/' + encodeURIComponent(cur.id))).json()
    const c = d?.knowledge?.content || ''
    if ((c.match(/\$/g) || []).length > 20) target = { title: d.knowledge.title, content: c }
    ;(cur.children || []).forEach((x: any) => stack.push(x))
  }
  if (!target) {
    console.log('未找到合适节点')
    return
  }

  const lines: string[] = []
  lines.push('=== 节点：' + target.title + ' ===')
  lines.push('')

  // 1) 统计原文里的公式形态
  const inline = target.content.match(/\$[^$\n]+\$/g) || []
  const blockSameLine = target.content.match(/^\s*\$\$[\s\S]+?\$\$\s*$/gm) || []
  const blockMultiLine = (target.content.match(/\$\$/g) || []).length
  lines.push(`原文 $ 数量: ${(target.content.match(/\$/g) || []).length}`)
  lines.push(`单行行内公式匹配数: ${inline.length}`)
  lines.push(`单行块级公式匹配数: ${blockSameLine.length}`)
  lines.push(`$$ 出现次数: ${blockMultiLine}`)
  lines.push('')

  // 2) 打印前 12 个行内公式的原文
  lines.push('--- 前 12 个行内公式原文 ---')
  inline.slice(0, 12).forEach((m, i) => lines.push(`  [${i}] ${JSON.stringify(m)}`))
  lines.push('')

  // 3) 走完整链路，看 data-tex 属性里的值
  const html = MD.nodesToHtml(MD.markdownToNodes(target.content))
  const attrs = [...html.matchAll(/data-tex="([^"]*)"/g)].map((m) => m[1])
  lines.push(`HTML 里 data-tex 数量: ${attrs.length}`)
  lines.push('--- 前 12 个 data-tex 值 ---')
  attrs.slice(0, 12).forEach((a, i) => lines.push(`  [${i}] ${JSON.stringify(a)}`))
  lines.push('')

  // 4) 找残留的字面 $（说明有公式没被识别）
  const leftover = html.match(/\$[^$]{1,80}\$/g) || []
  lines.push(`HTML 里残留的字面 $...$ 数量: ${leftover.length}`)
  leftover.slice(0, 10).forEach((l, i) => lines.push(`  残留[${i}] ${JSON.stringify(l.slice(0, 100))}`))
  lines.push('')

  // 5) 原文里含 $$ 的行，看解析后变成了什么
  lines.push('--- 原文中含 $$ 的行（前 8 行）---')
  target.content
    .split('\n')
    .filter((l: string) => l.includes('$$'))
    .slice(0, 8)
    .forEach((l: string, i: number) => lines.push(`  [${i}] ${JSON.stringify(l.slice(0, 120))}`))

  writeFileSync('.cache/latex-diag.txt', lines.join('\n'), 'utf8')
  console.log('诊断结果已写入 .cache/latex-diag.txt')
}

main().catch((e) => console.error(e))