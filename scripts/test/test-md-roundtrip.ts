// Markdown ⇄ TipTap 文档树 往返无损性测试。
//
// 这是富文本编辑器的**生死线**：Markdown 是唯一真相源，编辑一次必须能无损存回去。
// 所以用**真实库数据**跑（不是构造的理想样例）——真实的 \dfrac / \begin{vmatrix} /
// 列表缩进 / 表格对齐，才是最容易翻车的地方。
//
// 运行：npx tsx scripts/test-md-roundtrip.ts   （需 server:3939 在跑）
import { markdownToDoc, docToMarkdown } from '../../apps/web/src/components/editor/markdown.js'

const API = process.env.AKG_API ?? 'http://127.0.0.1:3939'

let pass = 0
let fail = 0
const failures: string[] = []

function norm(s: string): string {
  return (
    s
      .replace(/\r\n/g, '\n')
      // 表格行归一化。表格单元格两侧的空格、分隔行用多少个 `-`，都是**书写风格**差异，
      // 渲染结果完全一致（`| a | b |` 与 `|a|b|` 等价）。库中两种风格都有，
      // 若按字面比较会把「格式规范化」误报成「内容损耗」。
      .replace(/^\|.*\|$/gm, (m) => {
        const cells = m.split('|').slice(1, -1)
        if (cells.length === 0) return m
        // 分隔行（全是 - 和 :）统一成 |---|---|---|
        if (cells.every((c) => /^[\s:-]*$/.test(c) && c.includes('-'))) {
          return '|' + Array(cells.length).fill('---').join('|') + '|'
        }
        // 数据行：去单元格两侧空格，列数保留
        return '|' + cells.map((c) => c.trim()).join('|') + '|'
      })
      // ⚠️ 只去**行尾空格/Tab**，绝不能写成 `\s+$`——`\s` 含换行，
      // 多行模式下会把空行一起吞掉，于是「被空行拆散的表格」被归一化成
      // 「合法表格」，掩盖了序列化把表格拆散的缺陷（历史上真的漏过一次）。
      .replace(/[ \t]+$/gm, '')
      // 空行差异视为**排版噪音**：块与块之间隔 0 个还是 1 个空行，
      // 在 CommonMark 里都渲染成「两个块」，一致。
      // 注意：这么放宽之后，字符串比较**不再**能发现「表格被空行拆散」这类
      // 结构损伤（那正是被归一化抹平的）——所以必须靠下面的 blockTypes()
      // 结构断言兜底。两者缺一不可：norm 容忍排版噪音，结构断言抓真实缺陷。
      .replace(/\n{2,}/g, '\n')
      .trim()
  )
}

/**
 * 结构断言：往返之后，块级结构的**类型序列**必须与输入一致。
 *
 * 只看字符串不够——空行/空格差异会被归一抹平，而「表格退化成 4 个段落」
 * 恰恰就是被抹平的那类损伤。所以额外比较一遍块类型。
 */
function blockTypes(md: string): string {
  return (markdownToDoc(md).content ?? [])
    .map((n) => {
      if (n.type === 'table') return `table:${(n.content ?? []).length}x${(n.content?.[0]?.content ?? []).length}`
      if (n.type === 'bulletList' || n.type === 'orderedList' || n.type === 'taskList')
        return `${n.type}:${(n.content ?? []).length}`
      return n.type
    })
    .join(',')
}

/** 往返一次：md → doc → md2，比较归一化后是否一致。 */
function roundtrip(md: string): { ok: boolean; md2: string; structOk: boolean } {
  const doc = markdownToDoc(md)
  const md2 = docToMarkdown(doc)
  return {
    ok: norm(md) === norm(md2),
    md2,
    structOk: blockTypes(md) === blockTypes(md2),
  }
}

const cases: Array<{ name: string; md: string }> = [
  {
    name: '行内公式',
    md: '二重积分换元法把 $(x,y)$ 变换到 $(u,v)$，用雅可比行列式 $J(u,v)$ 修正面积。',
  },
  {
    name: '块级公式（含 \\dfrac / vmatrix）',
    md: '核心公式：\n\n$$\\iint_D f(x,y)\\,\\mathrm{d}x\\,\\mathrm{d}y=\\iint_{D^{\\prime}}f\\left|\\dfrac{\\partial(x,y)}{\\partial(u,v)}\\right|\\,\\mathrm{d}u\\,\\mathrm{d}v$$\n\n绝对值保证伸缩因子为正。',
  },
  {
    name: '行内 vmatrix 公式',
    md: '雅可比行列式 $J(u,v)=\\begin{vmatrix}\\dfrac{\\partial x}{\\partial u}&\\dfrac{\\partial x}{\\partial v}\\\\\\dfrac{\\partial y}{\\partial u}&\\dfrac{\\partial y}{\\partial v}\\end{vmatrix}$，衡量面积伸缩比。',
  },
  { name: '标题 + 段落', md: '## 定义\n\n这是段落内容。' },
  { name: '无序列表', md: '- 第一项\n- 第二项\n- 第三项' },
  { name: '有序列表', md: '1. 第一\n2. 第二\n3. 第三' },
  { name: '加粗斜体行内码', md: '这是 **粗体**、*斜体*、`code` 和 ~~删除~~ 的混合。' },
  { name: '代码块', md: '```python\ndef f(x):\n    return x ** 2\n```' },
  { name: '代码块（无语言）', md: '```\nplain code\n```' },
  { name: '引用', md: '> 这是一段引用\n> 第二行' },
  { name: '表格', md: '|名称|含义|\n|---|---|\n|J|雅可比|\n|D|积分区域|' },
  // 表格回归专项（历史上序列化曾在行间插空行，导致刷新后表格消失）
  {
    name: '表格（单元格含公式，往返后仍须是 table）',
    md: '| 函数 | 导数 |\n|---|---|\n| $e^x$ | $e^x$ |\n| $a^x$ | $a^x(\\ln a)^n$ |',
  },
  { name: '表格（含转义竖线）', md: '|a|b|\n|---|---|\n|x\\|y|z|' },
  { name: '表格（单列）', md: '|项|\n|---|\n|甲|\n|乙|' },
  // 列表回归专项（同一个「逐项 push」缺陷也会把列表拆成 loose list）
  { name: '无序列表（紧邻，不产生空行）', md: '- A\n- B\n- C' },
  { name: '有序列表（起于 3）', md: '3. 丙\n4. 丁' },
  {
    name: '表格紧邻上下段落',
    md: '上文\n\n|a|b|\n|---|---|\n|1|2|\n\n下文',
  },
  { name: '分隔线', md: '上段\n\n---\n\n下段' },
  // 标记跨「原子节点」回归专项：加粗里包公式时，公式是独立的 inlineMath 节点。
  // 逐节点包裹标记会把加粗截断成 `**半径 **$R$`，语义直接变掉。
  { name: '加粗包公式（尾部）', md: '**第一步：求收敛半径 $R$**' },
  { name: '加粗包公式（头部）', md: '是 **$n$ 阶泰勒多项式**，$R_n(x)$ 是余项。' },
  { name: '加粗只包公式', md: '泰勒展开在 **$a=0$** 处的特例' },
  { name: '加粗包公式（中部）', md: '它**是否收敛到 $f(x)$** 还需验证' },
  { name: '删除线/斜体包公式', md: '~~旧值 $x$~~ 与 *变量 $y$*' },
  { name: '链接包公式', md: '见 [公式 $E=mc^2$](http://x.com/a) 的说明' },
  { name: '挖空（无提示）', md: '牛顿第二定律是 ==F=ma==。' },
  { name: '挖空（带提示）', md: '答案是 ==F=ma|力等于质量乘加速度==。' },
  { name: '图片', md: '![示意图](http://x.com/a.png)' },
  { name: '链接', md: '见 [文档](https://example.com/doc)。' },
  { name: '任务列表', md: '- [x] 已完成\n- [ ] 未完成' },
  { name: '多段混合', md: '## 标题\n\n第一段有 $x^2$。\n\n- 列表项 A\n- 列表项 B\n\n> 引用\n\n```js\nconst a = 1\n```' },
]

console.log('=== 构造用例 ===')
for (const c of cases) {
  const { ok, md2, structOk } = roundtrip(c.md)
  if (ok && structOk) {
    pass++
  } else {
    fail++
    failures.push(`[构造] ${c.name}`)
    console.log(`❌ ${c.name}`)
    if (!ok) {
      console.log(`   原: ${JSON.stringify(norm(c.md))}`)
      console.log(`   新: ${JSON.stringify(norm(md2))}`)
    }
    if (!structOk) {
      console.log(`   ⚠️ 块结构被破坏：${blockTypes(c.md)} → ${blockTypes(md2)}`)
    }
  }
}
console.log(`构造用例：${pass}/${cases.length} 无损\n`)

// === 真实库数据 ===
let real = 0
let realOk = 0
const realFail: Array<{ title: string; md: string; md2: string; why: string }> = []
try {
  const all = await (await fetch(`${API}/api/knowledge`)).json()
  const withContent = (all as Array<{ title: string; content?: string }>).filter(
    (k) => (k.content ?? '').trim().length > 20,
  )
  for (const k of withContent) {
    const md = k.content ?? ''
    real++
    const { ok, md2, structOk } = roundtrip(md)
    if (ok && structOk) realOk++
    else realFail.push({ title: k.title, md, md2, why: !ok ? '文本差异' : '块结构被破坏' })
  }
  console.log(`=== 真实库数据（${real} 条有正文）===`)
  console.log(`${realOk}/${real} 无损\n`)

  if (realFail.length > 0) {
    console.log(`⚠️ ${realFail.length} 条有损耗，前 5 条：\n`)
    for (const f of realFail.slice(0, 5)) {
      console.log(`--- 「${f.title}」（${f.why}）---`)
      if (f.why === '块结构被破坏') {
        console.log(`  结构 原: ${blockTypes(f.md)}`)
        console.log(`  结构 新: ${blockTypes(f.md2)}`)
        console.log()
        continue
      }
      const a = norm(f.md).split('\n')
      const b = norm(f.md2).split('\n')
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (a[i] !== b[i]) {
          console.log(`  行${i + 1} 原: ${JSON.stringify(a[i])}`)
          console.log(`  行${i + 1} 新: ${JSON.stringify(b[i])}`)
          break
        }
      }
      console.log()
    }
  }
} catch (e) {
  console.log(`⚠️ 无法读取库数据（server 未启动？）：${(e as Error).message}`)
}

const total = real + cases.length
const totalOk = realOk + pass
console.log(`\n总计 ${totalOk}/${total} 无损`)
process.exit(fail > 0 || realFail.length > 0 ? 1 : 0)
