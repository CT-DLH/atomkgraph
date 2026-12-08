// 知识点配图补回的纯函数测试
//
// 测「原文里的图没被模型带出来时，能不能补回正确节点」——这是整条链路里会
// 静默丢图的地方：模型重述时把 ![]() 当 OCR 噪音删掉，统计行完全正常。
//
// 运行：npx tsx scripts/test-knowledge-figures.ts

import {
  collectSectionFigures,
  repairKnowledgeFigures,
  normalizeImageLinks,
  KNOWLEDGE_FIGURE_VERSION,
  type SectionFigure,
} from '../../packages/core/src/ingest/knowledge-figures.js'
import type { SplitNode } from '../../packages/core/src/services/import-service.js'

let passed = 0
function assert(cond: unknown, msg: string): void {
  if (cond) {
    passed++
    return
  }
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  assert(a === e, `${msg}（期望 ${e}，实际 ${a}）`)
}

function node(title: string, content: string, children?: SplitNode[]): SplitNode {
  return {
    title,
    content,
    parent_hint: null,
    knowledge_type: 'fact',
    ...(children ? { children } : {}),
  }
}

const URL1 = '/api/assets/fig-77ae38b71993.png'
const URL2 = '/api/assets/fig-ae1b02a3cfa6.png'
const URL3 = '/api/assets/fig-8c0acda4d7ff.png'

// ── 1. 提取 ────────────────────────────────────────────────────────────────
{
  const body = [
    '以两台主机通信为例（见图 3.1）：H1 经 R1 到 H2。',
    `⟦图3.1：主机H1—局域网—路由器R1—主机H2 的连接示意图⟧`,
    `![图3.1 主机H1到H2连接示意图](${URL1})`,
    '',
    '五层协议栈如图所示。',
    `⟦图3.2：H1、R1、R2、H2 各节点的五层协议栈⟧`,
    `![图3.2 五层协议栈](${URL2})`,
  ].join('\n')
  const figs = collectSectionFigures(body)
  eq('提取出两张图', figs.length, 2)
  eq('图1 URL', figs[0]?.url, URL1)
  eq('图1 图号', figs[0]?.no, '3.1')
  assert((figs[0]?.caption ?? '').includes('主机H1'), '图1 图注来自 ⟦图⟧ 行')
  eq('图2 图号', figs[1]?.no, '3.2')
}

{
  // 无号图 + 非图床 URL 不收
  const body = ['⟦图：主机甲与乙的通信时序图⟧', `![无号图](${URL3})`, `![](https://example.com/x.png)`].join('\n')
  const figs = collectSectionFigures(body)
  eq('只收图床图', figs.length, 1)
  eq('无号图 no 为空', figs[0]?.no, '')
  assert((figs[0]?.caption ?? '').includes('通信时序图'), '无号图图注正确')
}

{
  // 非 fig- 格式的 /api/assets/ 引用不算真图（模型可能编造 other.png / xxx.png）
  const body = ['![假的](/api/assets/other.png)', '![示例](/api/assets/xxx.png)', `![真的](${URL1})`].join('\n')
  const figs = collectSectionFigures(body)
  eq('只认 fig-<hex> 格式', figs.length, 1)
  eq('收的是真图', figs[0]?.url, URL1)
}

{
  // 图注隔了正文 → 不并进下一张图
  const body = [`⟦图3.1：连接示意图⟧`, '这是正文不是图片', `![另一张](${URL2})`].join('\n')
  const figs = collectSectionFigures(body)
  eq('图注不跨行粘连', figs[0]?.no, '')
}

// ── 2. 图号命中 ────────────────────────────────────────────────────────────
{
  const body = [`⟦图3.1：H1到H2连接示意图⟧`, `![图3.1](${URL1})`].join('\n')
  const nodes = [
    node('五层协议栈', 'H1、H2 都有完整的五层协议栈。'),
    node('数据链路层的地位', '以两台主机通信为例（见图 3.1），经路由器转发。'),
  ]
  const r = repairKnowledgeFigures(nodes, body)
  eq('补回 1 张', r.repaired, 1)
  eq('图号命中挂到第 2 个节点', nodes[1]!.content.includes(URL1), true)
  eq('没挂到第 1 个节点', nodes[0]!.content.includes(URL1), false)
  eq('无待复核', r.problems.length, 0)
}

// ── 3. 图注关键词命中 ──────────────────────────────────────────────────────
{
  const body = [`⟦图3.9：发送窗口的工作原理⟧`, `![图3.9](${URL1})`].join('\n')
  const nodes = [
    node('停止等待协议', '发送一帧后等待确认。'),
    node('发送窗口', '发送窗口限制了可以连续发送的帧数，其工作原理是滑动的。'),
  ]
  const r = repairKnowledgeFigures(nodes, body)
  eq('关键词命中补回', r.repaired, 1)
  eq('挂到发送窗口节点', nodes[1]!.content.includes(URL1), true)
}

// ── 4. 兜底：正文最长的叶子节点 + warning ───────────────────────────────────
{
  const body = [`![无号图](${URL3})`].join('\n')
  const nodes = [
    node('短节点', '一句话。'),
    node('长节点', '很长很长的正文'.repeat(30)),
  ]
  const r = repairKnowledgeFigures(nodes, body)
  eq('兜底补回', r.repaired, 1)
  eq('挂到最长正文节点', nodes[1]!.content.includes(URL3), true)
  eq('记了待复核', r.problems.length, 1)
  assert(r.problems[0]!.includes('人工复核'), 'warning 明确要求人工复核')
}

// ── 5. 已有图不重复补 ──────────────────────────────────────────────────────
{
  const body = [`![图3.1](${URL1})`, `![图3.2](${URL2})`].join('\n')
  const nodes = [node('节点A', `正文已带图：\n\n![](${URL1})\n\n`)]
  const r = repairKnowledgeFigures(nodes, body)
  eq('只补缺的那张', r.repaired, 1)
  eq('原文已有图不重复', (nodes[0]!.content.match(/!\[\]/g) ?? []).length, 2)
}

// ── 6. 多图分别挂到不同节点 ────────────────────────────────────────────────
{
  const body = [
    `⟦图3.1：连接示意图⟧`, `![图3.1](${URL1})`,
    `⟦图3.2：五层协议栈⟧`, `![图3.2](${URL2})`,
  ].join('\n')
  const nodes = [
    node('通信示例', '见图3.1，两台主机连接。'),
    node('协议栈', '见图3.2，五层协议栈。'),
  ]
  const r = repairKnowledgeFigures(nodes, body)
  eq('补回两张', r.repaired, 2)
  eq('图1在节点1', nodes[0]!.content.includes(URL1), true)
  eq('图2在节点2', nodes[1]!.content.includes(URL2), true)
}

// ── 7. 子节点树：图挂到叶子，不挂容器 ──────────────────────────────────────
{
  const body = [`⟦图3.1：连接示意图⟧`, `![图3.1](${URL1})`].join('\n')
  const container = node('容器', '导读正文', [
    node('叶子A', '短'),
    node('叶子B', '见图3.1，通信过程。'),
  ])
  const r = repairKnowledgeFigures([container], body)
  eq('挂到叶子', r.repaired, 1)
  eq('叶子B 得到图', container.children![1]!.content.includes(URL1), true)
  eq('容器正文未挂图', container.content.includes(URL1), false)
}

// ── 8. 边界 ────────────────────────────────────────────────────────────────
{
  eq('无图原文 total=0', collectSectionFigures('纯文字正文').length, 0)
  const nodes = [node('A', '正文')]
  const r = repairKnowledgeFigures(nodes, '纯文字正文')
  eq('无图不补', r.repaired, 0)
  eq('无图无 warning', r.problems.length, 0)

  const r2 = repairKnowledgeFigures([], `![图3.1](${URL1})`)
  eq('无节点 unmapped', r2.unmapped, 1)
  eq('无节点记 warning', r2.problems.length, 1)
}

// ── 9. 模型照抄 prompt 示例的 xxx.png 占位符：清掉并补真图 ──────────────────
{
  const body = [`⟦图3.1：H1到H2连接示意图⟧`, `![图3.1](${URL1})`].join('\n')
  // 模型把示例当字面量抄进正文：正文里只有 xxx.png 假引用，真图 URL 没带出来
  const nodes = [node('数据链路层的地位', '以两台主机通信为例（见图 3.1）。\n\n![图3.1](/api/assets/xxx.png)\n\n')]
  const r = repairKnowledgeFigures(nodes, body)
  eq('假引用被清掉', r.placeholdersRemoved, 1)
  eq('正文不再有 xxx.png', nodes[0]!.content.includes('xxx.png'), false)
  eq('真图补回', nodes[0]!.content.includes(URL1), true)
  eq('补回 1 张', r.repaired, 1)
}

{
  // 已有真图 + 占位符混杂：只清占位符，不重复补真图
  const body = `![图3.1](${URL1})`
  const nodes = [node('A', `正文\n\n![](${URL1})\n\n![图注](/api/assets/xxx.png)\n\n`) ]
  const r = repairKnowledgeFigures(nodes, body)
  eq('清掉 1 个占位符', r.placeholdersRemoved, 1)
  eq('真图已在不重复补', r.repaired, 0)
  eq('真图仍在', nodes[0]!.content.includes(URL1), true)
}

// ── 10. 写反的假引用：![/api/assets/](说明文字) ────────────────────────────
{
  // 实测 13 个节点中招；浏览器会把「说明文字」当相对路径去请求 → 裂图
  const bad = [
    '![/api/assets/](placeholder_image)',
    '![/api/assets/](无指定图片)',
    '![/api/assets/](图片引用，如原文所示)',
    '![/api/assets/](http://example.com/image1)',
    '![/api/assets/]( /api/assets/)',
  ]
  for (const s of bad) {
    assert(!normalizeImageLinks(`正文\n\n${s}\n\n尾`).includes('!['), `清掉写反的假引用 ${s}`)
  }
  eq('五种全部清干净', bad.every((s) => !normalizeImageLinks(s).includes('![')), true)

  // 真图写反了要**救回来**，不是删掉
  eq(
    '写反但带真文件名 → 交换回正确顺序',
    normalizeImageLinks(`![${URL1}](图3.1 连接示意图)`),
    `![](${URL1})`,
  )
  eq('缺圆括号的真图 → 补成合法语法', normalizeImageLinks(`正文\n![${URL1}]\n尾`), `正文\n![](${URL1})\n尾`)
  eq('空图床路径 → 删掉', normalizeImageLinks(`正文\n![/api/assets/]\n尾`), '正文\n\n尾')

  // 正常语法的真图必须原样保留
  const good = `![图3.1 示意图](${URL1})`
  eq('正常真图不动', normalizeImageLinks(good), good)

  // 走完整修复流程：假引用被清 + 真图补回
  const body = `⟦图3.1：H1到H2连接示意图⟧\n![图3.1](${URL1})`
  const nodes = [node('检错编码', `正文（见图3.1）。\n\n![/api/assets/](placeholder_image)\n\n`)]
  const r = repairKnowledgeFigures(nodes, body)
  eq('写反的假引用计入清理数', r.placeholdersRemoved, 1)
  eq('正文不再含假链接', nodes[0]!.content.includes('placeholder_image'), false)
  eq('真图补回', nodes[0]!.content.includes(URL1), true)
}

console.log(`✓ knowledge-figures ${passed} 项断言全过（版本 v${KNOWLEDGE_FIGURE_VERSION}）`)
