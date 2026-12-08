// 验证小程序前端逻辑（不依赖微信开发者工具）：
//   ① utils/markdown.js 的转换在真实正文上不崩、输出结构合法
//   ② utils/api.js 的路径/参数拼装正确
//   ③ 打真实后端：树 → 详情 → 抽题 → 判分 全链路能跑通
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/verify-miniprogram.ts
// 前置：后端已在 127.0.0.1:3939 运行（脚本会先探活，没起就提示并退出）
import { createRequire } from 'node:module'

// 小程序的 utils 是 CommonJS（微信运行时的模块格式），这里用 createRequire 加载
const require_ = createRequire(import.meta.url)
const { markdownToNodes, toPlainText } = require_('../apps/miniprogram/utils/markdown.js') as {
  markdownToNodes: (md: string) => Array<Record<string, unknown>>
  toPlainText: (md: string, max?: number) => string
}

const BASE = 'http://127.0.0.1:3939'

let pass = 0
let fail = 0
function assert(cond, label, extra) {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${extra ? ' —— ' + extra : ''}`)
  }
}

/** rich-text 节点树合法性：每个节点必须有 type 或 name。 */
function validateNodes(nodes, path) {
  if (!Array.isArray(nodes)) return `节点数组不合法: ${path}`
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (!n || typeof n !== 'object') return `${path}[${i}] 不是对象`
    if (!n.type && !n.name) return `${path}[${i}] 缺少 type/name`
    // text 类型必须有 string 的 text
    if (n.type === 'text' && typeof n.text !== 'string') return `${path}[${i}] text 不是字符串`
    if (n.children) {
      const inner = validateNodes(n.children, `${path}[${i}].children`)
      if (inner) return inner
    }
  }
  return null
}

async function get(path) {
  const res = await fetch(BASE + path)
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`)
  return res.json()
}

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const msg = (data && data.error) || `HTTP ${res.status}`
    const err = new Error(msg)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

async function main() {
  console.log('\n[1] markdown.js：纯函数转换（离线可测）')
  {
    const md = [
      '# 一、标题',
      '',
      '这是**加粗**和*斜体*，还有 `行内代码`。',
      '',
      '- 列表项 A',
      '- 列表项 B',
      '',
      '> 引用一段话',
      '',
      '```js',
      'const x = 1',
      '```',
      '',
      '公式 $E=mc^2$ 在行内，块级公式：',
      '',
      '$$\\int_0^1 x dx$$',
      '',
      '| 量 | 值 |',
      '| --- | --- |',
      '| 速度 | 3 |',
    ].join('\n')

    const nodes = markdownToNodes(md)
    assert(nodes.length > 0, `[1] 输出非空（${nodes.length} 个节点）`)
    const err = validateNodes(nodes, 'root')
    assert(err === null, '[1] 节点树结构合法', err || '')

    const flat = JSON.stringify(nodes)
    assert(flat.includes('一、标题'), '[1] 标题内容被保留')
    assert(flat.includes('加粗'), '[1] 加粗文本被保留')
    assert(flat.includes('行内代码'), '[1] 行内代码被保留')
    assert(flat.includes('列表项 A'), '[1] 无序列表被保留')
    assert(flat.includes('引用一段话'), '[1] 引用块被保留')
    assert(flat.includes('const x = 1'), '[1] 代码块内容被保留')
    // 公式原样保留（小程序不排版，但不能丢字符）
    assert(flat.includes('E=mc^2'), '[1] 行内公式字符被保留')
    assert(flat.includes('int_0^1'), '[1] 块级公式字符被保留')
    assert(flat.includes('速度'), '[1] 表格内容降级为文本且不丢')

    // 空输入
    assert(markdownToNodes('').length === 0, '[1] 空串 → 空数组')
    assert(markdownToNodes(null).length === 0, '[1] null → 空数组')

    // 边界：不成对的标记不应死循环或崩
    const weird = markdownToNodes('未闭合的 **加粗 和 `代码 以及 $公式')
    assert(validateNodes(weird, 'weird') === null, '[1] 未闭合标记不产生非法结构')

    // 摘要
    const plain = toPlainText('## 标题\n\n**正文**内容', 5)
    assert(typeof plain === 'string' && plain.length <= 6, `[1] toPlainText 截断正确（${plain}）`)
  }

  console.log('\n[2] 后端探测')
  let health
  try {
    health = await get('/health')
  } catch (e) {
    console.error(`  ✗ 后端不可达（${BASE}）：${e.message}`)
    console.error('    请先启动：node node_modules/tsx/dist/cli.mjs apps/server/src/index.ts')
    process.exitCode = 1
    return
  }
  assert(health && health.ok === true, '[2] /health 返回 ok')

  console.log('\n[3] 知识点树（小程序首页数据源）')
  const outline = await get('/api/knowledge/outline?depth=0&children=0')
  assert(Array.isArray(outline.roots), '[3] roots 是数组')
  assert(typeof outline.total_nodes === 'number', `[3] 有 total_nodes（${outline.total_nodes}）`)
  // 首页 flatten 依赖这两个字段
  const firstRoot = outline.roots[0]
  if (firstRoot) {
    assert(typeof firstRoot.id === 'string', '[3] 节点有 id')
    assert(typeof firstRoot.title === 'string', '[3] 节点有 title')
    assert(typeof firstRoot.child_count === 'number', '[3] 节点有 child_count')
  }
  console.log(`  · 根节点 ${outline.roots.length} 个，总节点 ${outline.total_nodes} 个`)

  console.log('\n[4] 知识点详情 + 正文渲染（详情页核心路径）')
  // 找第一个有正文的节点（沿着树往下探）
  async function findNodeWithContent(nodes, depth) {
    for (const n of nodes) {
      if (depth < 3 && n.children && n.children.length) {
        const hit = await findNodeWithContent(n.children, depth + 1)
        if (hit) return hit
      }
    }
    return nodes[0] || null
  }
  const treeDeep = await get('/api/knowledge/outline?depth=0&children=0')
  const candidate = await findNodeWithContent(treeDeep.roots || [], 0)
  assert(!!candidate, '[4] 找到一个可测节点')

  if (candidate) {
    const detail = await get('/api/knowledge/' + encodeURIComponent(candidate.id))
    assert(!!detail.knowledge, '[4] detail.knowledge 存在')
    const k = detail.knowledge
    assert(typeof k.title === 'string', '[4] 有 title')
    assert(typeof k.content === 'string', '[4] 有 content')

    // 真实正文喂给渲染器——这是最有价值的一步：真实 Markdown 才可能踩到边界
    const nodes = markdownToNodes(k.content)
    const err = validateNodes(nodes, 'real')
    assert(err === null, `[4] 真实正文渲染结构合法（「${k.title}」，${k.content.length} 字符 → ${nodes.length} 节点）`, err || '')

    // 面包屑
    const path = await get('/api/knowledge/' + encodeURIComponent(candidate.id) + '/path')
    assert(Array.isArray(path), '[4] path 是数组')
    if (path.length) assert(typeof path[0].title === 'string', '[4] 面包屑有 title')

    // 配套题目计数（详情页做题入口用）
    const qs = await get(
      '/api/knowledge/' + encodeURIComponent(candidate.id) + '/questions?mode=summary&limit=1&with_total=1',
    )
    assert(typeof qs.total === 'number', `[4] 配套题目接口返回 total（${qs.total}）`)
    assert(Array.isArray(qs.items), '[4] 配套题目返回 items 数组')
  }

  console.log('\n[5] 抽题 + 判分（做题页核心路径）')
  // 找一个真的挂了题目的知识点
  let quizKid = null
  let drawn = []
  for (const root of treeDeep.roots || []) {
    const seen = []
    const stack = [root]
    while (stack.length) {
      const cur = stack.pop()
      const tries = await get(
        '/api/knowledge/' + encodeURIComponent(cur.id) + '/questions?mode=summary&limit=1&with_total=1',
      ).catch(() => null)
      if (tries && tries.total > 0) {
        const got = await get('/api/quiz/draw?knowledgeIds=' + encodeURIComponent(cur.id) + '&count=5')
        if (Array.isArray(got) && got.length > 0) {
          quizKid = cur.id
          drawn = got
          break
        }
      }
      ;(cur.children || []).forEach((c) => stack.push(c))
    }
    if (quizKid) break
  }

  assert(!!quizKid, '[5] 找到有题目的知识点')
  if (quizKid) {
    assert(drawn.length > 0, `[5] 抽到 ${drawn.length} 道题`)
    const q = drawn[0]
    // 做题页依赖的字段
    assert(typeof q.question_id === 'string', '[5] 题目有 question_id')
    assert(typeof q.type === 'string', '[5] 题目有 type')
    assert(typeof q.content === 'string', '[5] 题目有 content')
    assert(Array.isArray(q.options), '[5] 题目有 options 数组')
    assert(typeof q.answer === 'string', '[5] 题目有 answer')

    // 题干渲染
    const stemErr = validateNodes(markdownToNodes(q.content), 'stem')
    assert(stemErr === null, `[5] 题干渲染合法（类型 ${q.type}）`, stemErr || '')

    // 选项渲染（选择题）
    if (q.options.length) {
      const optErr = validateNodes(markdownToNodes(q.options[0]), 'opt')
      assert(optErr === null, '[5] 选项渲染合法', optErr || '')
    }

    // ---- 5a. 简答题（short）：后端**不自动判分**，correct 必须为 null ----
    // 这是有意的设计（简答/计算题同义答案太多，字符串比对必然误判）。
    // 小程序必须据此显示「已提交，需人工判分」，而不是谎报对错。
    if (q.type === 'short') {
      const rs = await post('/api/quiz/answer', {
        question_id: q.question_id,
        answer: q.answer,
        duration: 5,
      })
      assert(rs.autoGradable === false, '[5a] 简答题 autoGradable=false')
      assert(rs.correct === null, '[5a] 简答题 correct=null（不谎报对错）')
      assert(rs.addedToWrongSet === false, '[5a] 简答题不进错题集')
    }

    // ---- 5b. 可自动判分的题型（single/multiple/judge）：用真实题目走对/错两条路径 ----
    // 不能拿 short 测判分——那题本来就不判。这里另找一道可判分的题。
    let autoQ = null
    for (const cand of drawn) {
      if (cand.type !== 'short') {
        autoQ = cand
        break
      }
    }
    if (!autoQ) {
      // 本轮抽到的都是简答题：从该知识点补抽一批找可判分题
      const more = await get('/api/quiz/draw?knowledgeIds=' + encodeURIComponent(quizKid) + '&count=50')
      if (Array.isArray(more)) autoQ = more.find((x) => x.type !== 'short') || null
    }
    // 该知识点只有简答题时，跨知识点找一道可判分的题——
    // 「判分链路」是小程序做题页的核心，不能因为抽样运气而漏测。
    if (!autoQ) {
      const allBrief = await get('/api/questions?mode=summary&limit=400')
      const pick = (Array.isArray(allBrief) ? allBrief : []).find((x) => x.type !== 'short')
      if (pick) autoQ = await get('/api/questions/' + encodeURIComponent(pick.question_id))
    }

    if (autoQ) {
      const r1 = await post('/api/quiz/answer', {
        question_id: autoQ.question_id,
        answer: autoQ.answer,
        duration: 5,
      })
      assert(r1.autoGradable === true, '[5b] 可判分题型 autoGradable=true')
      assert(r1.correct === true, `[5b] 用正确答案判为「对」（类型 ${autoQ.type}）`)

      const wrongAns = autoQ.type === 'judge' ? (autoQ.answer === '对' ? '错' : '对') : 'ZZZ'
      const r2 = await post('/api/quiz/answer', {
        question_id: autoQ.question_id,
        answer: wrongAns,
        duration: 3,
      })
      assert(r2.correct === false, `[5b] 用错误答案判为「错」（answer=${wrongAns}）`)
      assert(r2.addedToWrongSet === true, '[5b] 答错自动进错题集')
    } else {
      console.log('  · 该知识点没有可自动判分的题型，跳过 [5b]（不算失败）')
    }

    // 解析/易错点渲染（可能为空，有就必须能渲染）
    const anaErr = validateNodes(markdownToNodes(q.analysis || ''), 'analysis')
    assert(anaErr === null, '[5] 解析渲染合法', anaErr || '')
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  if (fail > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('\n脚本异常：', e && e.message ? e.message : e)
  process.exitCode = 1
})
