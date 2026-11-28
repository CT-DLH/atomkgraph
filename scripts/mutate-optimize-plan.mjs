// 变异测试：验证 test-optimize-plan.ts 的断言真的会红。
//
// 存量优化的判据几乎全是「少做」而不是「多做」——写错了不会报错，
// 只会静默地把不该合并的合了、把范围外的节点改了。所以每条护栏都要钉一次。
//
// 用法：node scripts/mutate-optimize-plan.mjs [编号，如 M3]

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const OPT = 'packages/core/src/ingest/kg-optimizer.ts'
const REPAIR = 'packages/core/src/services/repair-service.ts'
const REPO = 'packages/core/src/repositories/apply-batch-repo.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    name: 'M1 同父 / 跨父不分（一律当成同父）',
    file: OPT,
    from: '  const sameParentGroups = [...byParent.values()].filter((g) => g.length >= 2)',
    to: '  const sameParentGroups = [...byParent.values()].filter((g) => g.length >= 2 || true) // MUTANT',
    expect: '2-',
  },
  {
    name: 'M2 跨父同名不看正文是否一致（全判双挂载）',
    file: OPT,
    from: '  const identical = hashes.size === 1 && similarity >= DUAL_MOUNT_SIMILARITY',
    to: '  const identical = true // MUTANT',
    expect: '6-',
  },
  {
    name: 'M3 范围外的节点也允许被改动（双挂载不看越界）',
    file: OPT,
    from: '  if (identical && outside.length === 0) {',
    to: '  if (identical) { // MUTANT',
    expect: '8-',
  },
  {
    name: 'M4 扁平化不看父子名字冗余（所有单子容器都提）',
    file: OPT,
    from: '  if (!opts.trustTitle && !namingVariant(f.container.title, f.child.title)) return null',
    to: '  if (false) return null // MUTANT',
    expect: '标题无关的单子容器不动',
  },
  {
    name: 'M5 --depth 不生效（子树无限收）',
    file: OPT,
    from: '      if (depth !== undefined && cur.level >= depth) continue',
    to: '      if (false) continue // MUTANT',
    expect: '1-',
  },
  {
    name: 'M6 指纹不含正文 hash（正文改了还以为没变）',
    file: OPT,
    from: "    h.update(`${r.knowledge_id}|${r.parent_id ?? ''}|${r.title}|${r.content_hash}\\n`)",
    to: "    h.update(`${r.knowledge_id}|${r.parent_id ?? ''}|${r.title}\\n`) // MUTANT",
    expect: '9-',
  },
  {
    name: 'M7 同父同名内容无关也合并（会丢内容）',
    file: OPT,
    from: '    if (sim < MERGE_SIMILARITY) {',
    to: '    if (false) { // MUTANT',
    expect: '4-',
  },
  {
    name: 'M8 标题歧义时随便挑一个（改错树）',
    file: OPT,
    from: '      else if (candidates.length > 1) {',
    to: '      else if (false) { // MUTANT',
    expect: '1-',
  },
  {
    name: 'M9 前缀相同就当命名冗余（上位主题被拆掉）',
    file: OPT,
    from: '  return rest.length <= 6 && GENERIC_SUFFIX.test(rest)',
    to: '  return true // MUTANT',
    expect: '7c',
  },
  {
    name: 'M10 容器有正文也按 keep 丢（静默丢内容）',
    file: REPAIR,
    from: '    if (policy === \'keep\' && containerText.length > 0) {',
    to: '    if (false) { // MUTANT',
    expect: '7b',
  },
  {
    name: 'M11 多子容器也允许塌（兄弟变孤儿）',
    file: REPAIR,
    from: '    if (kids.length !== 1) {',
    to: '    if (false) { // MUTANT',
    expect: '7b',
  },
  {
    name: 'M12 塌缩时不搬挂载题（题目指向已删节点）',
    file: REPAIR,
    from: '      for (const q of movedQ) {',
    to: '      for (const q of [] as string[]) { // MUTANT',
    expect: '7b',
  },
  {
    name: 'M13 回滚不还原子节点正文（塌掉的正文找不回来）',
    file: REPAIR,
    from: "                content: typeof childSnap.content === 'string' ? childSnap.content : undefined,",
    to: '                content: undefined, // MUTANT',
    expect: '7b',
  },
  {
    name: 'M14 rewrite 没登记进 asAction（回滚把改写当成新建节点）',
    file: REPO,
    from: "  if (v === 'merge' || v === 'rename' || v === 'reparent' || v === 'collapse' || v === 'rewrite') return v",
    to: "  if (v === 'merge' || v === 'rename' || v === 'reparent' || v === 'collapse') return v // MUTANT",
    expect: '记账动作',
  },
  {
    name: 'M15 改写稿再短也放行（截断的正文直接覆盖原节点）',
    file: REPAIR,
    from: '    if (next.length < REWRITE_MIN_CHARS) {',
    to: '    if (false) { // MUTANT',
    expect: '过短被拒',
  },
  {
    name: 'M16 回滚不还原 rewrite 的正文（改写的节点回不去了）',
    file: REPAIR,
    from: "              content: typeof before.content === 'string' ? before.content : undefined,",
    to: '              content: undefined, // MUTANT',
    expect: '正文还原',
  },
  {
    name: 'M17 回滚不还原 rewrite 的标题（正文改了标题却没回）',
    file: REPAIR,
    from: "              title: typeof before.title === 'string' ? before.title : undefined,",
    to: '              title: undefined, // MUTANT',
    expect: '标题还原',
  },
  {
    name: 'M18 merge 的 rewrite 策略不用改写稿（退回机械拼接）',
    file: REPAIR,
    from: "        keeperText = policy === 'rewrite' ? replacement : combineContent(keeperText, src.content, policy)",
    to: '        keeperText = combineContent(keeperText, src.content, policy) // MUTANT',
    expect: '合并执行成功',
  },
  {
    name: 'M19 改写稿与原文相同也放行（被并入方内容静默丢失）',
    file: REPAIR,
    from: '      if (replacement === keeper.content.trim()) {',
    to: '      if (false) { // MUTANT',
    expect: '改写稿等于原文被拒',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-optimize-plan.ts'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    })
    return { ok: true, out }
  } catch (e) {
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

const only = process.argv[2]
const picked = only ? CASES.filter((c) => c.name.includes(only)) : CASES
if (only) console.log(`只跑匹配「${only}」的 ${picked.length} 个变异点\n`)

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
for (const raw of picked) {
  const orig = readFileSync(raw.file, 'utf8')
  // 仓库文件是 CRLF（git autocrlf），js 里写的片段是 LF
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
    console.log(
      `✓ ${c.name} → 变红（${hitExpected ? '' : `注意：先红的是 ${c.expect} 之外的一条：`}${failedLine.trim().slice(0, 80)}`,
    )
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${res.ok ? '（测试全过）' : ''}`)
    bad++
  }
}

console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
