#!/usr/bin/env node
/**
 * MCP 协议层验证（stdio 真实握手）。
 *
 * 为什么必须有这个脚本：
 *   `apps/mcp/src/server.ts` 是**运行期由 tsx 转译**的，`tsc -b` 历史上不覆盖 apps/
 *   （根 tsconfig 只 include scripts + packages），所以一处语法错误就能让整个 MCP
 *   服务启动失败——表现为「MCP 工具全部连不上」，而构建、单测可能全绿。
 *   生产事故：给零参工具追加 description 时吃掉了行尾逗号，`description` 与
 *   `inputSchema` 之间缺分隔符 → esbuild `Expected "}" but found "inputSchema"`。
 *
 * 本脚本只做协议层断言：能不能起来、工具清不清楚、调得通不通。
 * （业务行为由 verify-*-api.mjs 那批 HTTP 脚本覆盖。）
 *
 * 运行：node apps/mcp/verify-protocol.mjs
 * 前置：后端需在 http://127.0.0.1:3939 运行（可用 AKG_API_BASE 覆盖）
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

const NODE = process.execPath
const TSX = 'node_modules/tsx/dist/cli.mjs'
const API_BASE = process.env.AKG_API_BASE ?? 'http://127.0.0.1:3939'
const TIMEOUT_MS = 20000

let pass = 0
let fail = 0
const failures = []

function check(cond, msg, detail = '') {
  if (cond) {
    pass++
    console.log(`✅ ${msg}`)
  } else {
    fail++
    failures.push(msg)
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}

if (!existsSync(TSX)) {
  console.error(`找不到 ${TSX}，请在仓库根目录运行本脚本`)
  process.exit(1)
}

const child = spawn(NODE, [TSX, 'apps/mcp/src/index.ts'], {
  cwd: process.cwd(),
  env: { ...process.env, AKG_API_BASE: API_BASE },
  stdio: ['pipe', 'pipe', 'pipe'],
})

let stdoutBuf = ''
let stderrBuf = ''
let exited = false
const pending = new Map()

child.on('exit', (code) => {
  exited = true
  for (const [id, rej] of pending) {
    pending.delete(id)
    rej(new Error(`服务进程提前退出（code=${code}）`))
  }
})

child.stderr.on('data', (d) => {
  stderrBuf += d.toString()
})
child.stdout.on('data', (d) => {
  stdoutBuf += d.toString()
  let idx
  while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
    const line = stdoutBuf.slice(0, idx).trim()
    stdoutBuf = stdoutBuf.slice(idx + 1)
    if (!line) continue
    try {
      const msg = JSON.parse(line)
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
    } catch {
      // 非 JSON 行是日志噪音，忽略
    }
  }
})

function rpc(id, method, params) {
  return new Promise((resolve, reject) => {
    if (exited) return reject(new Error('服务进程已退出'))
    pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        reject(new Error(`超时：${method}`))
      }
    }, TIMEOUT_MS)
  })
}

/** 调用工具并把返回的 content[0].text 解析出来（后端都返回 JSON 文本）。 */
async function callTool(id, name, args) {
  const r = await rpc(id, 'tools/call', { name, arguments: args })
  if (r.error) throw new Error(`${name} 返回错误：${JSON.stringify(r.error)}`)
  const text = r.result?.content?.[0]?.text ?? ''
  return text
}

try {
  console.log('=== 1. initialize（服务能否启动）===' + '\n')
  const init = await rpc(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'verify-protocol', version: '1.0.0' },
  })
  check(!init.error, 'initialize 成功', init.error ? JSON.stringify(init.error) : '')
  check(
    init.result?.serverInfo?.name === 'atomkgraph',
    'serverInfo.name = atomkgraph',
    JSON.stringify(init.result?.serverInfo),
  )
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

  console.log('\n=== 2. tools/list（工具清单完整性）===\n')
  const list = await rpc(2, 'tools/list', {})
  check(!list.error, 'tools/list 成功', list.error ? JSON.stringify(list.error) : '')
  const tools = list.result?.tools ?? []
  const names = tools.map((t) => t.name)

  // R50 起工具按资源域合并为 12 个 action 派发工具；数量下限按合并后的口径收紧。
  check(tools.length >= 10, `工具数 ≥ 10（实际 ${tools.length}）`)
  // 重复名会让 SDK 注册表静默覆盖，必须显式查
  const dup = names.filter((n, i) => names.indexOf(n) !== i)
  check(dup.length === 0, '无重名工具', dup.join(', '))

  // 每个工具都必须有完整的 name / description / inputSchema——
  // 缺 inputSchema 正是本次线上故障的形态（语法错误导致整个文件转译失败前的征兆）
  const malformed = tools.filter((t) => !t.name || !t.description || !t.inputSchema)
  check(
    malformed.length === 0,
    '每个工具都有 name / description / inputSchema',
    malformed.map((t) => t.name || '(无名)').join(', '),
  )

  // R50：合并后的 12 个工具必须齐；每个都带 action 必填字段。
  const expect = [
    'akg_health',
    'akg_knowledge',
    'akg_knowledge_query',
    'akg_knowledge_history',
    'akg_tag',
    'akg_question',
    'akg_quiz',
    'akg_review',
    'akg_relation',
    'akg_draft',
    'akg_comment',
    'akg_misc',
  ]
  const missing = expect.filter((n) => !names.includes(n))
  check(missing.length === 0, 'R50 合并后的 12 个工具均在列', missing.join(', '))
  const actionRequired = tools.filter(
    (t) => (t.inputSchema?.required ?? []).includes('action'),
  )
  check(
    actionRequired.length === expect.length - 1,
    '除 akg_health 外每个工具都要求 action',
    `实际 ${actionRequired.length}`,
  )

  console.log('\n=== 3. tools/call（零参工具 + 批量链路）===\n')
  // 零参工具是「偶发不被识别」的高发区，必须用显式 {} 逐个打通
  const zeroArg = [
    ['akg_health', {}],
    ['akg_tag', { action: 'tree' }],
    ['akg_review', { action: 'progress' }],
    ['akg_knowledge_query', { action: 'tree' }],
  ]
  for (const [i, [name, args]] of zeroArg.entries()) {
    try {
      const text = await callTool(100 + i, name, args)
      check(text.length > 0, `${name}(${JSON.stringify(args)}) 可调用`, text.slice(0, 80).replace(/\n/g, ' '))
    } catch (e) {
      check(false, `${name}(${JSON.stringify(args)}) 可调用`, e.message)
    }
  }

  // akg_batch 走 $ref 跨步引用并自我清理，顺带验证「建 → 删」闭环
  try {
    const text = await callTool(200, 'akg_knowledge', {
      action: 'batch',
      ops: [
        { op: 'create', ref: 'tmp', title: '_协议验证临时节点' },
        { op: 'delete', knowledge_id: { $ref: 'tmp' } },
      ],
    })
    const r = JSON.parse(text)
    check(r.ok === true && r.succeeded === 2, 'akg_knowledge(action:batch) $ref 跨步引用可用', text.slice(0, 120).replace(/\n/g, ' '))
    check(r.results?.length === 2, 'batch 返回逐项结果数组（与输入同序）')
  } catch (e) {
    check(false, 'akg_knowledge(action:batch) $ref 跨步引用可用', e.message)
  }

  console.log('\n=== 4. 进程健康 ===\n')
  check(!exited, '服务进程全程存活（无崩溃退出）')
  check(stderrBuf.trim().length === 0, 'stderr 无输出', stderrBuf.trim().slice(0, 200))
} catch (e) {
  check(false, '协议握手未跑完', e.message)
  if (stderrBuf.trim()) console.log('\n服务端 stderr:\n' + stderrBuf.trim().slice(0, 1200))
}

child.kill()

console.log(`\n总计 ${pass}/${pass + fail} 通过`)
if (fail > 0) {
  console.log('失败项：\n  ' + failures.join('\n  '))
  process.exit(1)
}
process.exit(0)
