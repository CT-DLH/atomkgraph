// 变异测试：验证 test-model-rotation.ts 的断言真的会红。
// 轮换链最容易悄悄写坏的地方：成功者没记住 / 空正文当成功 / 冷却失效 / 超时没覆盖。

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const ROT = 'packages/core/src/llm/rotate.ts'
const CLIENT = 'packages/core/src/llm/client.ts'
const EXTRACT = 'packages/core/src/ingest/extract-knowledge.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    name: 'M401 成功后不记住模型（每次都从列表头重试）',
    file: ROT,
    from: '        preferred = i',
    to: '        preferred = 0 // MUTANT',
    expect: '3-4',
  },
  {
    name: 'M402 只尝试第一个模型（轮换失效）',
    file: ROT,
    from: '    for (let n = 0; n < order.length; n++) {',
    to: '    for (let n = 0; n < 1; n++) { // MUTANT',
    expect: '3-0',
  },
  {
    name: 'M403 空正文当成成功（推理模型交白卷）',
    file: ROT,
    from: "        if (!content.trim()) throw new Error('返回空正文（推理模型把预算吃光了）')",
    to: "        if (false) throw new Error('返回空正文（推理模型把预算吃光了）') // MUTANT",
    expect: '4-1',
  },
  {
    name: 'M404 json 模式不校验正文形态',
    file: ROT,
    from: '        if (callOpts.json && !/[{[]/.test(content.trim())) {',
    to: '        if (false) { // MUTANT',
    expect: '4-2',
  },
  {
    name: 'M405 失败不设冷却（每节都重新撞挂掉的模型）',
    file: ROT,
    from: '        deadUntil.set(model, now() + cooldownMs)',
    to: '        // MUTANT',
    expect: '3-6',
  },
  {
    name: 'M406 冷却期内不跳过失败模型',
    file: ROT,
    from: '      if ((deadUntil.get(models[i]!) ?? 0) > now()) continue',
    to: '      if (false) continue // MUTANT',
    expect: '6b-2',
  },
  {
    name: 'M407 冷却到期不探活首选（永远赖在备胎上）',
    file: ROT,
    from: '    const start = (deadUntil.get(models[0]!) ?? 0) > now() ? preferred : 0',
    to: '    const start = preferred // MUTANT',
    expect: '6-3',
  },
  {
    name: 'M408 单次尝试不传超时（挂住的模型能拖死整章）',
    file: ROT,
    from: '          timeoutMs: callOpts.stream ? callOpts.timeoutMs : (profile.timeoutMs ?? timeoutMs),\n',
    to: '          // MUTANT\n',
    expect: '7-1',
  },
  {
    name: 'M409 自然语言截断不当失败（半截导读直接入库）',
    file: ROT,
    from: '        if (r.truncated && !callOpts.json) {',
    to: '        if (false) { // MUTANT',
    expect: '9-1',
  },
  {
    name: 'M410 容器导读不传轮换注入（全章卡死在挂掉的 SPLIT 模型上）',
    file: EXTRACT,
    from: '    {},\n    opts.chat,\n  )',
    to: '    {},\n    undefined, // MUTANT\n  )',
    expect: '9-6',
  },
  {
    name: 'M411 chat() 忽略注入参数（轮换传了也没用）',
    file: CLIENT,
    from: '  const r = await invoke(cfg, messages, opts)',
    to: '  const r = await chatDetailed(cfg, messages, opts) // MUTANT',
    expect: '9-3',
  },
  {
    name: 'M412 glm 不带 reasoning_effort=low（长任务必超时交白卷）',
    file: ROT,
    from: '            ? { extraBody: { ...(callOpts.extraBody ?? {}), ...(profile.extraBody ?? {}) } }',
    to: '            ? { extraBody: { ...(callOpts.extraBody ?? {}) } } // MUTANT',
    expect: '10-4',
  },
  {
    name: 'M413 glm 沿用 120s 超时（103s 的合法响应被误杀）',
    file: ROT,
    from: '          timeoutMs: callOpts.stream ? callOpts.timeoutMs : (profile.timeoutMs ?? timeoutMs),',
    to: '          timeoutMs, // MUTANT',
    expect: '10-5',
  },
  {
    name: 'M415 流式也套用轮换 120s（刚放开的上限又被拧回去）',
    file: ROT,
    from: '          timeoutMs: callOpts.stream ? callOpts.timeoutMs : (profile.timeoutMs ?? timeoutMs),',
    to: '          timeoutMs: profile.timeoutMs ?? timeoutMs, // MUTANT',
    expect: '12-1',
  },
  {
    name: 'M414 拆解走注入时丢掉 json / maxTokens（全章坏 JSON 的真因）',
    file: EXTRACT,
    from: '      ? await opts.chat(conf, msgs, { json: true, maxTokens })',
    to: '      ? await opts.chat(conf, msgs) // MUTANT',
    expect: '11-1',
  },
]

function runTest() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-model-rotation.ts'], {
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
  // 仓库是 CRLF（core.autocrlf=true），脚本里的片段按 LF 写；还原时必须写回原始字节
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
    writeFileSync(c.file, orig)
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
