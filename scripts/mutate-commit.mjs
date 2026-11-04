// 变异测试：验证 test-commit.ts 的断言真会红。
//
// 六处「装配起来才出错」的错：挂载下标映射 / dry-run 真写 / force 仍查重 /
// 挂载失败不留痕 / 批次号口径 / 判重题照样挂载。
//
// 运行：node scripts/mutate-commit.mjs

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const COMMIT = 'packages/core/src/ingest/commit.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    // 挂载下标不做映射：linkQuestions 的 index 是「参与挂载的数组下标」，
    // 直接当题目下标用，边就会落到被判重跳过的那道题上，而 stats 一切正常
    name: 'M1 挂载下标不做映射',
    file: COMMIT,
    from: '    linkWrite = applyLinks(db, linkRes.decisions, (i) => idByIndex.get(linkIdx[i] ?? -1), {',
    to: '    linkWrite = applyLinks(db, linkRes.decisions, (i) => idByIndex.get(i), {',
    expect: '3-2',
  },
  {
    // dry-run 把关掉的写动作又执行了：预览一次就在库里留下半批题
    name: 'M2 dry-run 也写库',
    file: COMMIT,
    from: '  if (!opts.apply) {',
    to: '  if (false) {',
    expect: '4-1',
  },
  {
    // force 时仍然查重：结论注定作废，白烧一遍模型调用，还会让用户以为「有重复」
    name: 'M3 force 仍跑查重',
    file: COMMIT,
    from: '  if (opts.dedup !== false && !opts.force) {',
    to: '  if (opts.dedup !== false) {',
    expect: '6-1',
  },
  {
    // 挂载整体失败只打一行日志：报告里没有失败项，调用方以为全挂上了
    name: 'M4 挂载失败不留痕',
    file: COMMIT,
    from: '      problems.push(`挂载整体失败：${(e as Error).message}`)',
    to: '      void e',
    expect: '5-1b',
  },
  {
    // 批次号前缀口径变了：库里明明导过，priorImports 却查不到，重复导入拦不住
    name: 'M5 批次号前缀口径不一致',
    file: COMMIT,
    from: '  return `imp_${sourceHash.slice(0, 16)}_`',
    to: '  return `imp_${sourceHash.slice(0, 8)}_`',
    expect: '7-2b',
  },
  {
    // 判重的题照样送挂载：白花模型调用，还可能给「不落库的题」挂上边。
    // 先红的是 4-1（dry-run 里挂载条数从 2 变成 3），不是 3-2——3-2 只看会落库的题。
    name: 'M6 判重题也参与挂载',
    file: COMMIT,
    from: "      if (v === 'duplicate' || v === 'sub_question') continue",
    to: "      if (v === 'sub_question') continue",
    expect: '4-1',
  },
  {
    // 补答案整段不跑：判重跳过就完事，库里那批「试题卷导入时没答案」的题永远补不上
    name: 'M7 不补存量答案',
    file: COMMIT,
    from: '  if (opts.backfillAnswers !== false) {',
    to: '  if (false) {',
    expect: '8-2',
  },
  {
    // 补答案不检查库里是否已有：人工确认过的答案会被机器覆盖
    name: 'M8 覆盖已有答案',
    file: COMMIT,
    from: '      if (!cur || cur.answer.trim()) continue',
    to: '      if (!cur) continue',
    expect: '8-3',
  },
  {
    // 判定失败只留计数、不点名：用户看到「3 条判定失败」却不知道是哪三道，
    // 而这三道已经当新题写进库了
    name: 'M9 判定失败不点名',
    file: COMMIT,
    from: '    if (unsure.length > 0) {',
    to: '    if (false) {',
    expect: '9-2',
  },
  {
    // 重试退化成一次：一次网络抖动就判「新题」，凭空造一道重复题（且它对不上原题）
    name: 'M10 判定不重试',
    file: 'packages/core/src/llm/retry.ts',
    from: 'export const RETRY_ATTEMPTS = { network: 5, server: 4, timeout: 2 } as const',
    to: 'export const RETRY_ATTEMPTS = { network: 1, server: 1, timeout: 1 } as const',
    expect: '10-1',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-commit.ts'], {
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
  // 仓库文件是 CRLF，js 里写的多行片段是 LF —— 不按实际换行符改写就永远匹配不上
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
  const failedLine = res.out.split('\n').find((l) => l.includes('✗'))
  if (!res.ok && failedLine) {
    const hitExpected = failedLine.includes(c.expect)
    console.log(
      `✓ ${c.name} → 变红（${hitExpected ? '' : `注意：先红的是 ${c.expect} 之外的一条`}）${failedLine.trim().slice(0, 70)}`,
    )
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${res.ok ? '（测试全过）' : ''}`)
    bad++
  }
}

console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
