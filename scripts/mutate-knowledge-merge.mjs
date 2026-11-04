// 变异测试：验证 test-knowledge-merge.ts 的断言真的会红。
//
// 每个变异都是「故意写错一处实现」，跑测试，期望失败；然后**立即还原**。
// 覆盖四处最容易悄悄写坏的地方：剔目录、剔页码、只在新内容更全时覆盖、dry-run 真不写。

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const OUTLINE = 'packages/core/src/ingest/outline.ts'
const MERGE = 'packages/core/src/ingest/knowledge-merge.ts'
const EXTRACT = 'packages/core/src/ingest/extract-knowledge.ts'

/** @type {Array<{name:string,file:string,from:RegExp|string,to:string,expect:string}>} */
const CASES = [
  {
    name: 'M1 不剥页码（stripPageNo 变恒等）',
    file: OUTLINE,
    from: 'function stripPageNo(s: string): string {\n  return s.replace(',
    to: 'function stripPageNo(s: string): string {\n  return s // MUTANT\n  // eslint-disable-next-line no-unreachable\n  return s.replace(',
    expect: '1-2',
  },
  {
    name: 'M2 不切目录（findBodyStart 恒返回 0）',
    file: OUTLINE,
    from: 'function findBodyStart(lines: string[]): number {\n',
    to: 'function findBodyStart(lines: string[]): number {\n  if (lines.length > 0) return 0 // MUTANT\n',
    expect: '1-1',
  },
  {
    name: 'M3 内容比对全判「一样」（relateContent 直接 same）',
    file: MERGE,
    from: 'export function relateContent(oldC: string, newC: string): ContentRelation {\n',
    to: 'export function relateContent(oldC: string, newC: string): ContentRelation {\n  if (oldC !== undefined) return \'same\' // MUTANT\n',
    expect: '2-3',
  },
  {
    name: 'M4 比对时不认同名兄弟（永远 create）',
    file: MERGE,
    from: '        if (hit && !matched.has(hit.knowledge_id)) {',
    to: '        if (false && hit) {',
    expect: '4-1',
  },
  {
    name: 'M5 dry-run 也真写库',
    file: MERGE,
    from: '    const dryRun = opts.dryRun !== false',
    to: '    const dryRun = false // MUTANT',
    expect: '5-1',
  },
  {
    name: 'M6 习题/答案节不跳过',
    file: MERGE,
    from: "  const skip = new Set<SectionKind>(opts.skipKinds ?? ['exercise', 'answer'])",
    to: '  const skip = new Set<SectionKind>(opts.skipKinds ?? [])',
    expect: '7-3',
  },
  {
    // 回到「标题里中文少于 2 个就丢」→ 5.2UDP / 5.3 TCP / 3.2组- 整节消失
    name: 'M7 只看标题长相，不看有没有子节',
    file: OUTLINE,
    from: '  if (cjkCount(title) < 2 && !(knownParents?.has(label) ?? false)) return null',
    to: '  if (cjkCount(title) < 2) return null',
    expect: '1-13',
  },
  {
    // 「有子节就无脑收」→ `5.5 GHz` 变成节点
    name: 'M8 有子节就无脑收（小数也当标题）',
    file: OUTLINE,
    from: '  if (cjkCount(title) < 2 && !(knownParents?.has(label) ?? false)) return null',
    to: '  if (knownParents === undefined) return null',
    expect: '1-16',
  },
  {
    // 回看时不看祖孙关系，连续标题一律带进来 → 越过页码标记吃回目录尾部
    name: 'M9 回看正文起点时不管祖孙关系',
    file: OUTLINE,
    from: '        if (!lab || top === null || !isAncestorLabel(lab, top)) break',
    to: '        if (lab === null) break',
    expect: '1-7',
  },
  {
    // `--chapter 第3章` 又变成「全书都算」：要第3章、实际抽了第1章
    name: 'M10 章节选择器忽略章号',
    file: OUTLINE,
    from: '    if (ch.label !== `第${m[1]}章`) return false',
    to: '    if (ch.label.length < 0) return false',
    expect: '1-17',
  },
  {
    // 容器正文回退到 `sec.body`：OCR 原文（错字/页眉/图片残骸）直接进图谱。
    // 字数比导读多得多，落库后比对恒判 old_wider，再也覆盖不掉——所以必须钉死。
    name: 'M11 容器正文回退到 OCR 原文',
    file: MERGE,
    from: '      content: guide || outlineContent(kids),',
    to: '      content: (sec.body ?? "").trim() || guide || outlineContent(kids),',
    expect: '7-5',
  },
  {
    // 原子点 prompt 改回「以原文为主」（R35 第一次落库的实际写法）：
    // 模型只会整理不会重述，产出与 OCR 原文几乎一样
    name: 'M12 原子点 prompt 改回「以原文为主」',
    file: EXTRACT,
    from: '但**不要照抄原文句子**',
    to: '但**以原文为主**',
    expect: '7-8',
  },
  {
    // 导读在空正文时静默返回空串：容器正文变空壳，肉眼看不出来
    name: 'M13 空正文导读静默返回空串',
    file: EXTRACT,
    from: `  if (!body && !childBrief) {
    throw new LLMError('GUIDE_NO_INPUT'`,
    to: `  if (false) {
    throw new LLMError('GUIDE_NO_INPUT'`,
    expect: '7-9',
  },
  {
    // 父键解析不到就回落 null（R39 真实事故：7 个 OSI 层节点静默飞到根级）
    name: 'M14 占位父键解析不到时回落成根节点',
    file: MERGE,
    from: '          const resolved = draftIds.get(parentKey)\n          if (!resolved) {',
    to: '          const resolved = draftIds.get(parentKey) ?? null\n          if (false) {',
    expect: '8-1',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-knowledge-merge.ts'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out }
  } catch (e) {
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

let good = 0
let bad = 0
for (const raw of CASES) {
  const orig = readFileSync(raw.file, 'utf8')
  // 仓库文件是 CRLF（git autocrlf），js 里写的多行片段是 LF —— 必须按实际换行符改写，否则永远匹配不上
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
  writeFileSync(c.file, orig.replace(c.from, c.to))
  let res
  try {
    res = runTest()
  } finally {
    writeFileSync(c.file, orig) // 无论如何先还原
  }
  // 一个变异常常连带打红多条断言，所以只要求「测试红了」，并把第一条红的打印出来供核对
  const failedLine = res.out.split('\n').find((l) => l.includes('✗'))
  if (!res.ok && failedLine) {
    const hitExpected = failedLine.includes(c.expect)
    console.log(`✓ ${c.name} → 变红（${hitExpected ? '' : `注意：先红的是 ${c.expect} 之外的一条）`}${failedLine.trim().slice(0, 70)}`)
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${res.ok ? '（测试全过）' : ''}`)
    bad++
  }
}

console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
