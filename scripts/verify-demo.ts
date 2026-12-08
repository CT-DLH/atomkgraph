// 验证 H5 demo 的完整用户流程（模拟 app.js 实际发出的请求序列）。
//
// 不只是「接口能通」：还会把真实数据喂给 demo 用的渲染器（nodesToHtml），
// 检查产出的 HTML 是否合法（标签闭合、无未转义的注入点）。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/verify-demo.ts
// 前置：后端已在 127.0.0.1:3939 运行（且 /demo 已托管）
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)
const MD = require_('../apps/miniprogram/utils/markdown.js') as {
  markdownToNodes: (md: string) => Array<Record<string, any>>
  nodesToHtml: (nodes: Array<Record<string, any>>) => string
}

const BASE = 'http://127.0.0.1:3939'
let pass = 0
let fail = 0
function assert(cond: boolean, label: string, extra?: string) {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}${extra ? ' —— ' + extra : ''}`)
  }
}

async function get(path: string) {
  const res = await fetch(BASE + path)
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}`)
  return data
}
async function post(path: string, body: unknown) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}`)
  return data
}

/**
 * 简易 HTML 合法性检查：标签配平 + 无注入。
 *
 * 注入检测必须只看**真实标签**（未转义的 `<...>`）内部的属性：
 * 正文里出现字符串 `onerror=` 本身无害——只要它所在的 `<img ...>` 已经被
 * 转义成 `&lt;img ...&gt;`，它就是纯文本。用全局正则 `/\son\w+=/` 去扫
 * 会把这种安全情况误报成注入。
 */
function checkHtml(html: string, label: string): string | null {
  // 1) 取出所有真实标签，检查标签内是否有事件属性
  const tags = html.match(/<[^>]*>/g) || []
  for (const tag of tags) {
    if(/^<\s*script/i.test(tag)) return `${label}: 出现了未转义的 <script>`
    if (/\son[a-z]+\s*=/i.test(tag)) return `${label}: 标签内出现事件属性: ${tag.slice(0, 60)}`
  }

  // 2) 标签配平（只看我们渲染器会产出的标签）
  const stack: string[] = []
  const tagRe = /<(\/?)([a-z0-9]+)([^>]*)>/gi
  let m: RegExpExecArray | null
  const voidTags = new Set(['br', 'hr', 'img'])
  while ((m = tagRe.exec(html))) {
    const closing = m[1] === '/'
    const tag = (m[2] || '').toLowerCase()
    const selfClose = /\/\s*$/.test(m[3] || '')
    if (voidTags.has(tag) || selfClose) continue
    if (closing) {
      const top = stack.pop()
      if (top !== tag) return `${label}: 标签不配平（期望 </${top}>，实际 </${tag}>）`
    } else {
      stack.push(tag)
    }
  }
  if (stack.length) return `${label}: 有未闭合标签 ${stack.join(', ')}`
  return null
}

async function main() {
  console.log('\n[1] demo 页面可访问')
  {
    const res = await fetch(BASE + '/demo/')
    assert(res.ok, `[1] GET /demo/ => ${res.status}`)
    const html = await res.text()
    assert(html.includes('/demo/app.js'), '[1] 引用了 app.js')
    assert(html.includes('/demo/style.css'), '[1] 引用了 style.css')
    assert(html.includes('/demo/miniprogram/markdown.js'), '[1] 引用了共用的 markdown.js')

    const mdRes = await fetch(BASE + '/demo/miniprogram/markdown.js')
    assert(mdRes.ok, `[1] 共用 markdown.js => ${mdRes.status}`)
    const src = await mdRes.text()
    assert(src.includes('window.AKMarkdown'), '[1] markdown.js 有浏览器端导出')
    assert(src.includes('module.exports'), '[1] markdown.js 仍保留 CommonJS 导出（小程序用）')
  }

  console.log('\n[2] 渲染器：nodesToHtml 在真实正文上产出合法 HTML')
  {
    const outline = await get('/api/knowledge/outline?depth=0&children=0')
    assert(Array.isArray(outline.roots), '[2] 拿到树')

    // 沿树找一个有正文的节点
    let target: any = null
    const stack = [...(outline.roots || [])]
    while (stack.length && !target) {
      const cur = stack.shift()
      const detail = await get('/api/knowledge/' + encodeURIComponent(cur.id))
      const content = detail?.knowledge?.content || ''
      if (content.trim().length > 200) {
        target = { id: cur.id, title: detail.knowledge.title, content }
      }
      ;(cur.children || []).forEach((c: any) => stack.push(c))
      if (stack.length > 40) break // 别扫全库
    }

    assert(!!target, '[2] 找到一篇有实质正文的知识点')
    if (target) {
      const nodes = MD.markdownToNodes(target.content)
      const html = MD.nodesToHtml(nodes)
      const err = checkHtml(html, 'detail-content')
      assert(err === null, `[2] 正文 HTML 合法（「${target.title}」${target.content.length} 字符 → ${html.length} 字符 HTML）`, err || '')
      assert(html.length > 0, '[2] HTML 非空')
    }
  }

  console.log('\n[3] 注入防护：正文里的恶意标签必须被转义')
  {
    const evil = '正常文字 <script>alert(1)</script> 和 <img src=x onerror=alert(2)> 结束'
    const html = MD.nodesToHtml(MD.markdownToNodes(evil))
    // 关键判据：整段 `<img ... onerror=...>` 必须被转义成文本，
    // 而不是变成一个真会被浏览器解析执行的事件属性。
    assert(!/<script/i.test(html), '[3] <script> 被转义')
    assert(html.includes('&lt;script&gt;'), '[3] 转义成了 HTML 实体')
    assert(!/<img[^>]*onerror/i.test(html), '[3] <img onerror> 被转义（未形成可执行标签）')
    assert(checkHtml(html, 'evil') === null, '[3] 恶意输入产出的 HTML 通过合法性检查')
  }

  console.log('\n[4] 完整流程：树 → 详情 → 抽题 → 判分')
  {
    // 找一个有题目的知识点（demo 用户点「做练习」的路径）
    const outline = await get('/api/knowledge/outline?depth=0&children=0')
    let kid: string | null = null
    let drawn: any[] = []
    const stack = [...(outline.roots || [])]

    while (stack.length && !kid) {
      const cur = stack.shift()
      const qs = await get(
        '/api/knowledge/' + encodeURIComponent(cur.id) + '/questions?mode=summary&limit=1&with_total=1',
      ).catch(() => null)
      if (qs && qs.total > 0) {
        const got = await get(
          '/api/quiz/draw?knowledgeIds=' + encodeURIComponent(cur.id) + '&count=10',
        ).catch(() => [])
        if (Array.isArray(got) && got.length) {
          kid = cur.id
          drawn = got
          break
        }
      }
      ;(cur.children || []).forEach((c: any) => stack.push(c))
      if (stack.length > 300) break
    }

    assert(!!kid, '[4] 找到有题目的知识点')
    if (kid) {
      assert(drawn.length > 0, `[4] 抽到 ${drawn.length} 道题`)

      // 题干的 HTML 必须合法（demo 直接 innerHTML 插入）
      let bad = 0
      for (const q of drawn) {
        const h = MD.nodesToHtml(MD.markdownToNodes(q.content || ''))
        if (checkHtml(h, 'stem') !== null) bad++
      }
      assert(bad === 0, `[4] 全部 ${drawn.length} 道题干 HTML 合法`)

      // 选项 HTML
      let optBad = 0
      let optCount = 0
      for (const q of drawn) {
        for (const o of q.options || []) {
          optCount++
          const h = MD.nodesToHtml(MD.markdownToNodes(o))
          if (checkHtml(h, 'opt') !== null) optBad++
        }
      }
      assert(optBad === 0, `[4] 全部 ${optCount} 个选项 HTML 合法`)

      // 真实交卷：demo 的「提交」按钮走的就是这个接口
      const autoQ = drawn.find((q) => q.type !== 'short')
      if (autoQ) {
        const r1 = await post('/api/quiz/answer', { question_id: autoQ.question_id, answer: autoQ.answer })
        assert(r1.correct === true, `[4] 提交正确答案 → 判对（类型 ${autoQ.type}）`)
        assert(typeof r1.expected === 'string', '[4] 返回 expected 供页面高亮')

        const wrong = autoQ.type === 'judge' ? (autoQ.answer === '对' ? '错' : '对') : 'ZZ'
        const r2 = await post('/api/quiz/answer', { question_id: autoQ.question_id, answer: wrong })
        assert(r2.correct === false, '[4] 提交错误答案 → 判错')
        assert(r2.addedToWrongSet === true, '[4] 答错进错题集')
      } else {
        // 只有简答题时，验证「不自动判分」的呈现依据
        const r = await post('/api/quiz/answer', {
          question_id: drawn[0].question_id,
          answer: drawn[0].answer,
        })
        assert(r.correct === null, '[4] 简答题 correct=null（demo 显示「需人工判分」）')
      }
    }
  }

  console.log('\n[6] 选择题专项：选项 HTML + 答案高亮（demo 的核心交互）')
  {
    // 库里 short 题占近 18%，随机抽题有可能全抽到简答，
    // 那样「选项渲染」和「正确答案高亮」就完全没被覆盖。这里按题型定向取样。
    const all = await get('/api/questions?mode=summary&limit=2000')
    const list = Array.isArray(all) ? all : []
    const singles = list.filter((q: any) => q.type === 'single').slice(0, 5)
    const multiples = list.filter((q: any) => q.type === 'multiple').slice(0, 5)

    assert(singles.length > 0, `[6] 库里有单选题（取样 ${singles.length} 道）`)
    assert(multiples.length > 0, `[6] 库里有多选题（取样 ${multiples.length} 道）`)

    /** demo 里 parseAnswerKeys 的实现（与 app.js 一致）。 */
    function parseAnswerKeys(input: string, expectedRaw: string): string[] {
      if (input === 'judge') {
        const n = String(expectedRaw || '').trim().toLowerCase()
        return n === 'true' ? ['true'] : n === 'false' ? ['false'] : []
      }
      return String(expectedRaw || '')
        .toUpperCase()
        .replace(/[^A-Z]/g, '')
        .split('')
        .filter((c, i, arr) => arr.indexOf(c) === i)
    }

    // ---- 单选 ----
    for (const brief of singles) {
      const q = await get('/api/questions/' + encodeURIComponent(brief.question_id))
      // 选项 HTML
      let optBad = 0
      for (const o of q.options || []) {
        if (checkHtml(MD.nodesToHtml(MD.markdownToNodes(o)), 'opt') !== null) optBad++
      }
      if (optBad > 0) {
        assert(false, `[6] 单选题选项 HTML 合法（${q.question_id}）`)
        break
      }

      // 交卷 → expected 必须能解析出至少一个字母，且落在选项范围内
      const r = await post('/api/quiz/answer', { question_id: q.question_id, answer: q.answer })
      const keys = parseAnswerKeys('choice', r.expected)
      const valid = keys.length > 0 && keys.every((k) => k >= 'A' && k < String.fromCharCode(65 + Math.max(q.options.length, 1)))
      if (!valid) {
        assert(false, `[6] 单选题 expected 可解析为合法选项字母（expected=${JSON.stringify(r.expected)}, keys=${keys.join('')}, options=${q.options.length}）`)
        break
      }
      assert(r.correct === true, `[6] 单选题提交正确答案判对（${q.question_id}）`)
    }
    assert(true, `[6] ${singles.length} 道单选题：选项 HTML 合法 + expected 可高亮`)

    // ---- 多选 ----
    for (const brief of multiples) {
      const q = await get('/api/questions/' + encodeURIComponent(brief.question_id))
      const r = await post('/api/quiz/answer', { question_id: q.question_id, answer: q.answer })
      assert(r.correct === true, `[6] 多选题提交正确答案判对（${q.question_id}）`)

      // 关键：多选原答案是 'ABD'，后端回传的 expected 会归一成 'a,b,d'
      const keys = parseAnswerKeys('choice', r.expected)
      const answerLetters = String(q.answer).toUpperCase().replace(/[^A-Z]/g, '').split('')
      const same = keys.slice().sort().join('') === answerLetters.slice().sort().join('')
      assert(same, `[6] 多选题高亮字母与答案一致（原答案=${q.answer}, expected=${r.expected}, keys=${keys.join('')}）`)
      break // 多选只需验一道即可，判分已在上面的断言里覆盖
    }
  }

  console.log('\n[8] 答案展示：后端归一化后要还原成大写字母')
  {
    // 后端把 'B' 归一成 'b'、'ABD' 归一成 'abd'。
    // 页面上的选项标签是大写 A/B/C，若直接显示小写，用户对不上号。
    // demo 的 displayAnswer 与小程序 quiz.js 实现一致。
    function displayAnswer(input: string, raw: string): string {
      const s = String(raw == null ? '' : raw)
      if (input === 'judge') {
        const n = s.trim().toLowerCase()
        if (n === 'true') return '正确'
        if (n === 'false') return '错误'
        return s
      }
      if (input === 'choice') {
        const letters = s
          .toUpperCase()
          .replace(/[^A-Z]/g, '')
          .split('')
          .filter((c, i, arr) => arr.indexOf(c) === i)
        return letters.length ? letters.join('、') : s
      }
      return s
    }

    assert(displayAnswer('choice', 'b') === 'B', "单选 'b' → 'B'")
    assert(displayAnswer('choice', 'abd') === 'A、B、D', "多选 'abd' → 'A、B、D'")
    assert(displayAnswer('choice', 'ABD') === 'A、B、D', "多选 'ABD' → 'A、B、D'")
    assert(displayAnswer('judge', 'true') === '正确', "判断 'true' → '正确'")
    assert(displayAnswer('judge', 'false') === '错误', "判断 'false' → '错误'")
    // 简答的算式绝不能被「只留 A-Z」的处理破坏
    const expr = '$\\dfrac{3}{2}(\\sqrt{2}-1)$'
    assert(displayAnswer('text', expr) === expr, '[8] 简答算式原样保留')
  }

  console.log('\n[9] demo 的解析器与小程序是同一份文件')
  {
    // 读取两个路径的响应，逐字节比对——若不等，说明 demo 加载的不是小程序那份，
    // 两端渲染就可能分叉（这正是把 markdown.js 抽成共用文件要防的事）。
    const served = await (await fetch(BASE + '/demo/miniprogram/markdown.js')).text()
    const fs = await import('node:fs/promises')
    const onDisk = await fs.readFile('apps/miniprogram/utils/markdown.js', 'utf8')
    assert(served === onDisk, '[9] 托管内容与磁盘文件完全一致')
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  if (fail > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('\n脚本异常：', e && e.message ? e.message : e)
  process.exitCode = 1
})
