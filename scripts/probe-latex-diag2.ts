// 诊断：看 3 个块级公式行在真实正文中的上下文，判断为什么没被识别。
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)
const MD = require_('../apps/miniprogram/utils/markdown.js') as {
  markdownToNodes: (md: string) => Array<Record<string, any>>
}

const BASE = 'http://127.0.0.1:3939'

async function main() {
  const outline = await (await fetch(BASE + '/api/knowledge/outline?depth=0&children=0')).json()
  let target: string | null = null
  const stack = [...outline.roots]
  while (stack.length && !target) {
    const cur = stack.shift()
    const d = await (await fetch(BASE + '/api/knowledge/' + encodeURIComponent(cur.id))).json()
    const c = d?.knowledge?.content || ''
    if ((c.match(/\$/g) || []).length > 20) target = c
    ;(cur.children || []).forEach((x) => stack.push(x))
  }
  if (!target) {
    console.log('未找到目标节点')
    return
  }

  const lines = target.split('\n')
  const linesOut: string[] = []

  lines.forEach((l, i) => {
    if (l.includes('$$')) {
      const ctx = lines.slice(Math.max(0, i - 2), i + 1).map(
        (x, j) => `    ${Math.max(0, i - 2) + j + 1}: ${JSON.stringify(x.slice(0, 100))}`,
      )
      linesOut.push(`行 ${i + 1}: ${JSON.stringify(l.slice(0, 100))}`)
      linesOut.push(ctx.join('\n'))
      linesOut.push('---')
    }
  })

  // 单独把这一行喂给解析器，确认它本身能不能被识别
  linesOut.push('\n=== 单独测试每个块级公式行 ===')
  lines
    .filter((l) => l.includes('$$'))
    .forEach((l) => {
      const nodes = MD.markdownToNodes(l)
      const got =
        nodes.length === 1 &&
        String(nodes[0].text || '').startsWith('$') &&
        String(nodes[0].style || '').includes('display:block')
      linesOut.push(
        `${got ? '✓ 能识别' : '✗ 不能识别'}  ${JSON.stringify(l.slice(0, 80))}  → nodes=${nodes.length}`,
      )
    })

  // 看解析整篇时，那个块级公式的内容最终落在哪里
  linesOut.push('\n=== 整篇解析后，块级公式内容去向 ===')
  const full = MD.markdownToNodes(target)
  let hit = 0
  full.forEach((n, idx) => {
    const text = JSON.stringify(n.text || '')
    if (text.includes('prod_{i=1}^{k}(a_i+1)') || text.includes('lfloor')) {
      hit++
      linesOut.push(
        `  节点[${idx}] name=${n.name} style=${String(n.style || '').slice(0, 60)} text=${text.slice(0, 90)}`,
      )
    }
  })
  linesOut.push(`共命中 ${hit} 个包含块级公式内容的节点`)

  const { writeFileSync } = await import('node:fs')
  writeFileSync('.cache/latex-diag2.txt', linesOut.join('\n'), 'utf8')
  console.log('已写入 .cache/latex-diag2.txt')
}

main().catch((e) => console.error(e))
