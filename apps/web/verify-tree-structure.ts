// 验证 DOM 结构恢复：子节点必须纵向堆叠，不能横向排列。
//
// 判据（对应截图里坏掉的现象）：
//   - 外层 div 不能带 flex（一旦带 flex，子节点会横向排）
//   - 每个节点的行容器（带 flex items-center）应该是内层，且子节点与它同级
import { createServer } from 'vite'
import { renderToString } from 'react-dom/server'
import React from 'react'

let PASS = 0, FAIL = 0
const ok = (c: boolean, label: string) => {
  if (c) { PASS++; console.log(`  ✓ ${label}`) } else { FAIL++; console.log(`  ✗ ${label}`) }
}

async function main() {
  // 必须在 apps/web 目录下运行（vite 是 pnpm 工作区里的局部依赖，
  // Node 从脚本所在目录解析模块，放到仓库根会 ERR_MODULE_NOT_FOUND）。
  const server = await createServer({
    server: { middlewareMode: true }, appType: 'custom', logLevel: 'error',
  })
  try {
    const { Sidebar } = await server.ssrLoadModule('/src/components/Sidebar.tsx') as any

    const mk = (id: string, title: string, parent: string | null, children: any[] = []) => ({
      knowledge: {
        knowledge_id: id, title, parent_id: parent, knowledge_type: 'fact',
        sort_order: 10, is_orphan: false, edit_count: 1,
      },
      children,
    })
    // 一个根 + 三个兄弟子节点（就是截图里排成一行的情形）
    const tree = [
      mk('root', '计算机', null, [
        mk('c1', '操作系统', 'root'),
        mk('c2', '内存管理', 'root'),
        mk('c3', '文件系统', 'root'),
      ]),
    ]

    const html = renderToString(
      React.createElement(Sidebar, {
        mode: 'tree', setMode: () => {}, tree,
        selected: null, expandPath: [], onSelect: () => {},
        orphanCount: 0, onReload: () => {}, onDeselect: () => {},
        showImport: false, setShowImport: () => {}, error: null,
        collapsed: false, setCollapsed: () => {}, width: 360, setWidth: () => {},
        t: (k: string) => k,
      }),
    )

    console.log('='.repeat(70))
    console.log('A. 逐个节点检查行容器是否仍是 flex（内层而非外层）')
    console.log('='.repeat(70))
    // 统计形如 <div><div class="flex items-center..."> 的嵌套（正确结构）
    const flexRows = (html.match(/class="flex items-center gap-1 rounded/g) ?? []).length
    console.log(`  flex 行出现 ${flexRows} 次（应有 4 个可见节点：根 + 3 子）`)
    ok(flexRows === 4, `每个可见节点各有 1 个 flex 行（${flexRows}）`)

    console.log()
    console.log('='.repeat(70))
    console.log('B. 子节点不能是 flex 的直接兄弟（横向排列的根因）')
    console.log('='.repeat(70))
    // 坏掉的版本是：<div class="flex ...">{行内容}{children}</div>
    // 正确版本是：<div><div class="flex ...">{行内容}</div>{children}</div>
    // 用「flex 行 div 是否自我闭合后紧跟另一个节点的 data-tree-node」判断
    const badPattern = /class="flex items-center gap-1 rounded[^"]*"[^>]*>[\s\S]*?data-tree-node[\s\S]*?<\/div>\s*(?=<div[^>]*data-tree-node)/
    console.log(`  外层带 flex 且含子节点的坏结构：${badPattern.test(html) ? '存在（坏）' : '不存在（好）'}`)
    ok(!badPattern.test(html), '没有「flex 容器直接包住子节点」的坏结构')

    console.log()
    console.log('='.repeat(70))
    console.log('C. 三个兄弟子是三个独立的行（不是一行里的三个 span）')
    console.log('='.repeat(70))
    const rowsForKids = ['操作系统', '内存管理', '文件系统'].map((t) => {
      // 每个标题应当出现在自己的 flex 行里
      const re = new RegExp(`class="flex items-center gap-1 rounded[^"]*"[\\s\\S]{0,400}?data-tree-node="[^"]+"[^>]*>${t}<`)
      return re.test(html)
    })
    ok(rowsForKids.every(Boolean), `三个子标题各自在自己的 flex 行内（${rowsForKids.join(',')}）`)

    console.log()
    console.log('='.repeat(70))
    console.log('D. 拖拽属性仍然在（这次只修结构，功能不能丢）')
    console.log('='.repeat(70))
    const draggable = (html.match(/draggable="true"/g) ?? []).length
    console.log(`  draggable="true" 出现 ${draggable} 次`)
    ok(draggable === 4, `4 个节点都可拖（${draggable}）`)

    console.log()
    console.log('='.repeat(70))
    console.log('E. 缩进层级还在（paddingLeft 按 depth 递增）')
    console.log('='.repeat(70))
    const pads = [...html.matchAll(/padding-left:(\d+)px/g)].map(m => Number(m[1]))
    console.log(`  padding-left 值：${pads.join(', ')}`)
    ok(pads.includes(4), '根节点 padding-left:4（depth 0）')
    ok(pads.includes(20), '子节点 padding-left:20（depth 1，4+16）')

    await server.close()
  } catch (e) {
    ok(false, `渲染失败：${(e as Error).message.slice(0, 400)}`)
    await server.close().catch(() => {})
  }
  console.log(`\n结果：${PASS} 通过 / ${FAIL} 失败`)
  process.exit(FAIL ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
