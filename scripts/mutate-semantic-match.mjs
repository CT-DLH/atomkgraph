// 变异测试：验证 test-semantic-match.ts 的断言真的会红。
//
// 每个变异都是「故意写错一处实现」，跑测试，期望失败；然后**立即还原**。
// 覆盖四处最容易悄悄写坏的地方：
//   ① 向量只召回不判决（阈值被绕过）；② 拆分场景没转 part_of；
//   ③ 合并器根本没读语义结论 / part_of 没改父 / contains 没生成改挂项；
//   ④ 跨分支的 same 又把库里节点搬走了。

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const SEM = 'packages/core/src/ingest/semantic-match.ts'
const MERGE = 'packages/core/src/ingest/knowledge-merge.ts'
const EMB = 'packages/core/src/llm/embedding.ts'
const UNI = 'packages/core/src/ingest/unified.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    name: 'M301 召回不看阈值（低分候选全进来）',
    file: SEM,
    from: '  return scored.filter((s) => s.score >= minScore).slice(0, k)',
    to: '  return scored.filter(() => true).slice(0, k) // MUTANT',
    expect: '1-5',
  },
  {
    name: 'M302 拆分修正整体失效（多个 same 各自处理）',
    file: SEM,
    from: '    if (uids.length < 2) continue',
    to: '    if (true) continue // MUTANT',
    expect: '5-2',
  },
  {
    name: 'M303 不校验模型给的 target（伪造 id 也照收）',
    file: SEM,
    from: '    if (relation !== \'none\' && !hit) {',
    to: '    if (false) { // MUTANT',
    expect: '2-3',
  },
  {
    name: 'M304 embedding 失败不降级（直接抛穿）',
    file: SEM,
    from: '    warnings.push(`语义查重已跳过：embedding 调用失败（${(err as Error).message.slice(0, 120)}）`)\n    return { decisions, rejected: 0, warnings, stats }',
    to: '    throw err // MUTANT',
    expect: '7-',
  },
  {
    name: 'M305 合并器不读语义结论（退回纯结构匹配）',
    file: MERGE,
    from: '        const sem = node.uid ? opts.semantic?.get(node.uid) : undefined',
    to: '        const sem = undefined // MUTANT',
    expect: '9-1',
  },
  {
    name: 'M306 part_of 不改父（新节点还是建在挂载点下）',
    file: MERGE,
    from: '            forceParent = tk.knowledge_id',
    to: '            forceParent = null // MUTANT',
    expect: '10-2',
  },
  {
    name: 'M307 contains 不生成改挂项（旧节点留在原地）',
    file: MERGE,
    from: "        if (item.action === 'create' && sem?.relation === 'contains') {",
    to: "        if (false && sem?.relation === 'contains') { // MUTANT",
    expect: '11-2',
  },
  {
    name: 'M308 跨分支的 same 又改挂（把别的章节节点搬走）',
    file: MERGE,
    from: '          if (!hitSelf && !semCrossParent && crossNote && hit.parent_id !== curParentId) {',
    to: '          if (!hitSelf && crossNote && hit.parent_id !== curParentId) { // MUTANT',
    expect: '13-',
  },
  {
    name: 'M309 拆分计数不排除「库里同名的节点」（合集被多包一层）',
    file: SEM,
    from: '    if (node && poolKeys.has(mergeKey(node.title))) continue',
    to: '    if (false && node) continue // MUTANT',
    expect: '5b-1',
  },
  {
    // 模型吐残句（{"relations":[99]}）当判决用 → 整批结论静默丢失
    name: 'M310 残句不追问（当成合法判决）',
    file: SEM,
    from: '      if (!raw.trim() || indexedItems(parsed).length === 0) {',
    to: '      if (false) { // MUTANT',
    expect: '8b-1',
  },
  {
    // 整批超时不拆批，只按原尺寸空等一轮 → 语义层照样静默降级
    name: 'M311 整批超时不拆批（同尺寸再等一轮）',
    file: EMB,
    from: "    if (kind === 'timeout' && texts.length > MIN_SPLIT_INPUTS) {",
    to: '    if (false) { // MUTANT',
    expect: '15b-1',
  },
  {
    // 拆批不取中位 → 一条一条拆，请求数按条数涨
    name: 'M312 拆批不按二分',
    file: EMB,
    from: '      const half = Math.ceil(texts.length / 2)',
    to: '      const half = 1 // MUTANT',
    expect: '15b-2',
  },
  {
    // 拆到 1 条还继续拆（下界失效）
    name: 'M313 拆批没有下限（一直拆到 1 条）',
    file: EMB,
    from: 'const MIN_SPLIT_INPUTS = 4',
    to: 'const MIN_SPLIT_INPUTS = 1 // MUTANT',
    expect: '15c-2',
  },
  {
    // 断网/5xx 也不重试：抖一下就整批降级
    name: 'M314 瞬时故障不重试',
    file: EMB,
    from: '    if (attempt >= 2) throw e',
    to: '    if (true) throw e // MUTANT',
    expect: '15d-1',
  },
  {
    // 挂载点就是本章时不收它自己的子树 → 对齐静默空跑（连模型都不调）
    name: 'M315 挂载点即本章时对齐对照组为空',
    file: UNI,
    from: '  if (wanted.has(mergeKey(parent.title))) walk(parentId, parent.title)',
    to: '  if (false) walk(parentId, parent.title) // MUTANT',
    expect: '2e-1',
  },
  {
    // 父子两代指向同一个库节点时也整组转 part_of → 层级被压平、同名套两层
    name: 'M36 父子两代也转 part_of',
    file: SEM,
    from: '    if (roots.length < 2) continue',
    to: '    if (false) continue // MUTANT',
    expect: '5d-1',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-semantic-match.ts'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out }
  } catch (e) {
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

// 被 Ctrl-C / 超时 SIGTERM 打断时必须还原，否则源码里留着 MUTANT，下一轮测试无故变红
let inFlight = null
const restoreAndExit = () => {
  if (inFlight) {
    try {
      writeFileSync(inFlight.file, inFlight.orig)
      console.log(`\n⚠ 被中断：已还原 ${inFlight.file}`)
    } catch (e) {
      console.log(`\n✗ 还原失败，请手动检查 ${inFlight.file}：${e.message}`)
    }
    inFlight = null
  }
  process.exit(130)
}
process.on('SIGINT', restoreAndExit)
process.on('SIGTERM', restoreAndExit)

let good = 0
let bad = 0
for (const raw of CASES) {
  const orig = readFileSync(raw.file, 'utf8')
  // 仓库文件是 CRLF（git autocrlf），脚本里写的多行片段是 LF —— 不归一就永远匹配不上
  const crlf = orig.includes('\r\n')
  const c = {
    ...raw,
    from: crlf ? raw.from.replace(/\n/g, '\r\n') : raw.from,
    to: crlf ? raw.to.replace(/\n/g, '\r\n') : raw.to,
  }
  if (!orig.includes(c.from)) {
    console.log(`✗ ${c.name}：变异点没匹配上（实现改了？）`)
    bad++
    continue
  }
  inFlight = { file: c.file, orig }
  writeFileSync(c.file, orig.replace(c.from, c.to))
  let res
  try {
    res = runTest()
  } finally {
    writeFileSync(c.file, orig)
    inFlight = null
  }
  const failedLine = res.out.split('\n').find((l) => l.includes('✗'))
  if (!res.ok && failedLine) {
    const hitExpected = failedLine.includes(c.expect)
    console.log(`✓ ${c.name} → 变红（${hitExpected ? '' : `注意：先红的是 ${c.expect} 之外的一条 `}${failedLine.trim().slice(0, 70)}）`)
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${res.ok ? '（测试全过）' : ''}`)
    bad++
  }
}

console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
