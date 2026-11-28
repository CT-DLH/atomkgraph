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
    from: '        if (hit && claimed.has(hit.knowledge_id)) hit = undefined',
    to: '        if (hit) hit = undefined // MUTANT',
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
    from: '            const resolved = draftIds.get(parentKey)\n            if (!resolved) {',
    to: '          const resolved = draftIds.get(parentKey) ?? null\n          if (false) {',
    expect: '8-1',
  },
  {
    // 挂载点本身就是这一章时不认亲 → 库里多出一层 `数据链路层 / 数据链路层`
    name: 'M15 不认「挂载点即本章」（章节点另建一层）',
    file: MERGE,
    from: '        if (!hit && topLevel && curParentId === parentId && mergeKey(node.title) === mergeKey(parent.title)) {',
    to: '        if (false) { // MUTANT',
    expect: '12-1',
  },
  {
    // 导读生成失败会退化成十几个字的兜底，没有下限就用它覆盖长导读
    name: 'M16 容器导读刷新不设比例下限（兜底冲掉正文）',
    file: MERGE,
    from: '            newLen >= oldLen * NEW_GUIDE_MIN_RATIO &&',
    to: '            true && // MUTANT',
    expect: '13-4',
  },
  {
    // 小容器的旧导读本来就短，只卡比例挡不住 21 字的「本节包含：…」
    name: 'M17 容器导读刷新不设绝对字数下限',
    file: MERGE,
    from: '            newLen >= NEW_GUIDE_MIN_CHARS',
    to: '            true // MUTANT',
    expect: '14-6',
  },
  {
    // 「库里那份不全就覆盖」的倍数判据失效 → 明显更全的新正文仍被当冲突保留旧版
    name: 'M18 新正文更全也不覆盖（倍数判据失效）',
    file: MERGE,
    from: '            newLen >= oldLen * ADOPT_WIDER_RATIO &&',
    to: '            false && // MUTANT',
    expect: '14-1',
  },
  {
    // 只比倍数不卡绝对增量 → 「比你长 50%」哪怕只多 5 个字也算更全
    name: 'M19 只要比例够就算更全（不卡绝对增量）',
    file: MERGE,
    from: '            newLen - oldLen >= ADOPT_WIDER_DELTA &&',
    to: '            true && // MUTANT',
    expect: '14-4',
  },
  {
    // 正文换了标题不换 → 库里留下「旧标题 + 新正文」的错位节点
    name: 'M20 覆盖正文时不同步换标题（计划里不生成 rename_to）',
    file: MERGE,
    from: '          if (mergeKey(node.title) !== mergeKey(hit.title)) {',
    to: '          if (false) { // MUTANT',
    expect: '15-2',
  },
  {
    name: 'M21 计划说了改名但落库不写 title',
    file: MERGE,
    from: '            if (op.item.rename_to && !op.item.keep_title) patch.title = op.item.rename_to',
    to: '            if (false) patch.title = op.item.rename_to // MUTANT',
    expect: '15-5',
  },
  {
    // 只差英文括注就写一次库 → LLM 每轮换措辞，标题反复横跳、edit_count 白涨
    name: 'M22 标题判重不剥括注',
    file: MERGE,
    from: '          if (mergeKey(node.title) !== mergeKey(hit.title)) {',
    to: '          if (node.title !== hit.title) { // MUTANT',
    expect: '15-10',
  },
  {
    // 并集什么都不追加 → 「把内容合并进现有节点」退化成「保留旧版、新材料白抽」
    name: 'M23 段落并集不追加任何内容',
    file: MERGE,
    from: "  const added = kept.join('\\n\\n')",
    to: "  const added = '' // MUTANT",
    expect: '16-1',
  },
  {
    // 不卡重合度 → 错配节点（讲的是另一件事）的整段正文被灌进库里
    name: 'M24 段落并集不卡重合度门槛',
    file: MERGE,
    from: '  if (overlap < minOverlap) {',
    to: '  if (false) { // MUTANT',
    expect: '16-6',
  },
  {
    // 计划里有合并正文、落库却写新材料 → dry-run 看到的字数与库里不一致
    name: 'M25 落库忽略 merged_content（写未合并的新正文）',
    file: MERGE,
    from: '            if (!op.item.keep_content) patch.content = op.item.merged_content ?? op.node.content',
    to: '            if (!op.item.keep_content) patch.content = op.node.content // MUTANT',
    expect: '17-6',
  },
  {
    // 合并进现有节点却把标题也换掉 → 「库里原文 + 新材料」装着新标题
    name: 'M26 合并时也改标题（keep_title 失效）',
    file: MERGE,
    from: '        if (item.action === \'update\' && !item.keep_content && !item.keep_title && !hitSelf && hit) {',
    to: '        if (item.action === \'update\' && !item.keep_content && !hitSelf && hit) { // MUTANT',
    expect: '17-9',
  },
  {
    // small 选到 b 时还查 b → 恒等 1.0，任何两个容器都「100% 重合」
    name: 'M27 子节点重合度算错（恒等 1.0）',
    file: MERGE,
    from: "  const [small, other] = a.size <= b.size ? [a, b] : [b, a]\n  if (small.size === 0) return 0\n  let inter = 0\n  for (const k of small) if (other.has(k)) inter++",
    to: "  const small = a.size <= b.size ? a : b\n  if (small.size === 0) return 0\n  let inter = 0\n  for (const k of small) if (b.has(k)) inter++ // MUTANT",
    expect: '18-1',
  },
  {
    // 容器抢走本该属于子节点的叶子 → 叶子只能重复新建
    name: 'M28 容器认领自己子节点的叶子（粒度护栏失效）',
    file: MERGE,
    from: '          if (descendantKeys(node).has(hitKey)) {',
    to: '          if (false && descendantKeys(node).has(hitKey)) { // MUTANT',
    expect: '18-4',
  },
  {
    // 「措辞不同但内容已覆盖」被当成冲突 → 整章一片假红，真问题被淹
    name: 'M29 已覆盖也报冲突（覆盖判定失效）',
    file: MERGE,
    from: '          } else if (union.overlap >= COVERED_OVERLAP && Math.min(oldLen, newLen) >= COVERED_MIN_CHARS) {',
    to: '          } else if (false) { // MUTANT',
    expect: '18-9',
  },
  {
    // 短正文的二元组重合度天然虚高 → 必须卡最小字数，否则两份不同的稿子被当成已覆盖
    name: 'M30 短正文也按重合度判覆盖',
    file: MERGE,
    from: 'union.overlap >= COVERED_OVERLAP && Math.min(oldLen, newLen) >= COVERED_MIN_CHARS',
    to: 'union.overlap >= COVERED_OVERLAP && true /* MUTANT */',
    expect: '9-4',
  },
  {
    // 只在「本节子树」里找同名 → 新材料换了组织结构，同名节点在全章别处也找不到，
    // 「时隙 ALOHA / CSMA/CD / 以太网MAC退避」三个知识点各存两份
    name: 'M31 不回退到整章找同名（跨节重复新建）',
    file: MERGE,
    from: '            if (r.count === 0 && scopeId !== parentId) {',
    to: '            if (false) { // MUTANT',
    expect: '18-12',
  },
  {
    // 全章有两处同名时也挑第一个 → 把不相干的节点搬到新父下（实测「点对点信道」搬走 3.4 的节点）
    name: 'M32 同名不唯一时也瞎认领',
    file: MERGE,
    from: '              return { count: cands.length, ...(cands.length === 1 ? { hit: cands[0] } : {}) }',
    to: '              return { count: cands.length, ...(cands.length >= 1 ? { hit: cands[0] } : {}) } // MUTANT',
    expect: '18-16',
  },
  {
    // 语义抢走「同名正主」的库节点 → 同名节点只能重复新建
    name: 'M34 语义抢占同名正主的节点',
    file: MERGE,
    from: '          if (sem.relation === \'same\' && tk && reserved.length > 0) {',
    to: '          if (false) { // MUTANT',
    expect: '18-23',
  },
  {
    // 容器认领不同名的叶子 → 整棵子树被塞进那个叶子里（第 3 章 v4 落库现场）
    name: 'M35 容器可以认领不同名的叶子',
    file: MERGE,
    from: '          if (newIsContainer !== oldIsContainer && mergeKey(hit.title) !== mergeKey(node.title)) {',
    to: '          if (false) { // MUTANT',
    expect: '18-26',
  },
  {
    // 自带子节点的新节也 part_of 进库里的容器 → 整棵子树挂错地方（第 3 章 v4 现场）
    name: 'M36 新节可以塞进库里容器（part_of 粒度失效）',
    file: MERGE,
    from: '            (node.children?.length ?? 0) > 0 &&',
    to: '            false && // MUTANT',
    expect: '18-29',
  },
  {
    // 默认也改挂 → 库里的节点被搬走（`典型差错编码方法/奇偶校验码` → `纠错编码/奇偶校验码`）
    name: 'M37 默认就改挂库节点',
    file: MERGE,
    from: '          if (opts.reparent && !hitSelf && !semCrossParent && crossNote && hit.parent_id !== curParentId) {',
    to: '          if (!hitSelf && !semCrossParent && crossNote && hit.parent_id !== curParentId) { // MUTANT',
    expect: '18-32',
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

// 全部跑一遍要十几分钟，超过单条命令 10 分钟的上限。传参只跑匹配的那几条：
//   node scripts/mutate-knowledge-merge.mjs M37
const only = process.argv[2]
const picked = only ? CASES.filter((c) => c.name.includes(only)) : CASES
if (only) console.log(`只跑匹配「${only}」的 ${picked.length} 个变异点\n`)

/**
 * 正在被变异的文件。被 Ctrl-C / 超时 SIGTERM 打断时必须还原——
 * 否则源码里留着某条 MUTANT，下一轮「测试莫名其妙红一条」根本查不到这里
 * （实测：`skipKinds` 的默认值被留成 `[]`，习题节不再跳过，7-3 连红三次）。
 */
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
  inFlight = { file: c.file, orig }
  writeFileSync(c.file, orig.replace(c.from, c.to))
  let res
  try {
    res = runTest()
  } finally {
    writeFileSync(c.file, orig) // 无论如何先还原
    inFlight = null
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
