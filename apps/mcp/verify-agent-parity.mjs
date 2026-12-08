// 侧边对话 ↔ MCP 工具面 parity 自检（R50）
//
// 目的：证明 packages/core 的侧边对话（ChatService）与 apps/mcp 暴露的是**同一批工具**——
// 名称、描述、参数 schema、action 枚举、写入标记逐一相同。工具面只有 shared/agent 一处定义，
// 这份脚本就是「结构上不可能漂移」这句话的可执行证据。
//
// 三方比对（缺一不可）：
//   ① HTTP GET /api/chat/tools —— 前端实际拿到的（name/description/write）
//   ② ChatService.listTools()  —— core 注册给模型的完整 ToolDef（含 inputSchema）
//   ③ apps/mcp 的 TOOLS        —— MCP 客户端 listTools() 看到的东西
//
// 外加两段静态自检：
//   [B] shared/agent/api.ts 里每个 HTTP 调用点，在 apps/server/src/routes.ts 都有对应路由
//       （漏一条，侧边对话就会在某个 action 上 404）
//   [C] core 的 chat-service.ts 不得再出现自造工具定义（工具名只能来自 shared 目录）
//
// 变异测试（改完务必确认脚本会变红）：
//   · chat 侧再写一份自己的工具数组        -> [6a] 必红
//   · MCP 侧工具描述改一个字              -> [2a] 必红
//   · 某工具少一个参数 / 改 required      -> [3a] 必红
//   · chat 侧吞掉 write 标记              -> [4a] 必红
//   · api.ts 的某条路径在 routes.ts 不存在 -> [7a] 必红
//
// 运行：npx tsx apps/mcp/verify-agent-parity.mjs

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

let pass = 0
let failed = 0
function check(cond, msg, detail = '') {
  if (cond) {
    pass++
    console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`)
  } else {
    failed++
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}

const readSrc = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

/** 键排序后再序列化：JSON Schema 的键顺序不该影响「同参」判断。 */
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k])
    return out
  }
  return v
}
const stable = (v) => JSON.stringify(sortKeys(v))

/** 对外工具面：13 个 action 派发工具，顺序固定（2026-12 新增 akg_ingest 合并录入工具）。 */
const EXPECTED = [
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
  'akg_ingest',
  'akg_misc',
]
/** 会写库的工具（前端据此在工具卡上标「写操作」）。 */
const READONLY = new Set(['akg_health', 'akg_knowledge_query'])

// ---- 0) 起真实后端（临时库，不碰开发库）----
const tmpDir = mkdtempSync(join(tmpdir(), 'akg-parity-'))
const { createApp } = await import('../server/src/app.js')
const backend = createApp({ dbPath: join(tmpDir, 'parity.db') })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })
console.log(`[0] 后端已启动 ${base}`)

// ---- 1) 三方取工具面 ----
// ① 前端路径
const httpTools = await (await fetch(`${base}/api/chat/tools`)).json()
// ② core 侧（api 只是构造参数，工具处理器这时不执行）
const { ChatService } = await import('../../packages/core/src/services/chat-service.js')
const chatSvc = new ChatService(backend.db, { api: {} })
const coreTools = chatSvc.listTools()
// ③ MCP 侧
const { TOOLS: mcpTools, LEGACY_TOOLS } = await import('./src/server.js')

const httpNames = httpTools.map((t) => t.name)
const coreNames = coreTools.map((t) => t.name)
const mcpNames = mcpTools.map((t) => t.name)

check(
  coreNames.join(',') === EXPECTED.join(','),
  `[1a] ChatService 暴露的 ${EXPECTED.length} 个工具名与预期一致`,
  coreNames.join(', '),
)
check(
  mcpNames.join(',') === EXPECTED.join(','),
  `[1b] MCP 暴露的 ${EXPECTED.length} 个工具名与预期一致`,
  mcpNames.join(', '),
)
check(
  JSON.stringify(httpNames) === JSON.stringify(coreNames),
  '[1c] HTTP /api/chat/tools 与 ChatService 的工具名逐一相同',
)
check(
  JSON.stringify(mcpNames) === JSON.stringify(coreNames),
  '[1d] MCP 与侧边对话的工具名 / 顺序完全相同',
)

// ---- 2) 描述逐字相同 ----
{
  const mcpByName = new Map(mcpTools.map((t) => [t.name, t]))
  const diff = coreTools.filter((t) => t.description !== mcpByName.get(t.name)?.description).map((t) => t.name)
  check(diff.length === 0, '[2a] 12 个工具的 description 与 MCP 逐字相同', diff.join(', ') || '无差异')
  const httpByName = new Map(httpTools.map((t) => [t.name, t]))
  const diffH = coreTools.filter((t) => t.description !== httpByName.get(t.name)?.description).map((t) => t.name)
  check(diffH.length === 0, '[2b] /api/chat/tools 的描述与 ChatService 一致', diffH.join(', ') || '无差异')
}

// ---- 3) 参数 schema 深比较 ----
{
  const mcpByName = new Map(mcpTools.map((t) => [t.name, t]))
  const diff = coreTools
    .filter((t) => stable(t.inputSchema) !== stable(mcpByName.get(t.name)?.inputSchema))
    .map((t) => t.name)
  check(diff.length === 0, '[3a] 12 个工具的 inputSchema 与 MCP 深比较相同', diff.join(', ') || '无差异')

  // 抽样：合并成 action 派发后新增的字段，chat 侧必须看得见（这正是改造前的漏洞）
  const props = Object.keys(coreTools.find((t) => t.name === 'akg_knowledge')?.inputSchema?.properties ?? {})
  check(
    props.includes('visualizations') && props.includes('content_file'),
    '[3b] akg_knowledge 暴露 visualizations / content_file 等合并进来的参数',
    `${props.length} 个字段`,
  )
}

// ---- 4) 写入标记（前端「写操作」角标）----
{
  const httpByName = new Map(httpTools.map((t) => [t.name, t]))
  const bad = []
  for (const t of coreTools) {
    const expect = !READONLY.has(t.name)
    if (!!t.write !== expect) bad.push(`${t.name}(core=${!!t.write})`)
    const h = httpByName.get(t.name)
    if (!h || h.write !== expect) bad.push(`${t.name}(http=${h ? h.write : '缺失'})`)
  }
  check(bad.length === 0, '[4a] write 标记与「写工具集合」一致（core 与 HTTP 两边）', bad.join(', ') || '无差异')
  check(
    httpTools.every((t) => 'name' in t && 'description' in t && 'write' in t),
    '[4b] /api/chat/tools 每项都带 name / description / write',
  )
}

// ---- 5) action 枚举与错误路径 ----
{
  const merged = coreTools.filter((t) => t.name !== 'akg_health')
  const referenced = new Set()
  const bad = []
  for (const t of merged) {
    const en = t.inputSchema?.properties?.action?.enum
    if (!Array.isArray(en) || en.length === 0) {
      bad.push(`${t.name} 没有 action enum`)
      continue
    }
    for (const a of en) referenced.add(a)
    // 未知 action 必须给出「可取值」提示，而不是静默调用到某个默认动作
    try {
      await t.handler({ action: '__no_such_action__' })
      bad.push(`${t.name} 未知 action 没有报错`)
    } catch (e) {
      if (!String(e.message).includes('action')) bad.push(`${t.name} 未知 action 报错没提 action`)
    }
  }
  check(bad.length === 0, '[5a] 11 个合并工具的 action enum 齐备且未知 action 报错清晰', bad.join('; ') || '无异常')

  // 66 个旧工具 = akg_health 直接暴露 + 65 个 action（目录构建时 findLegacy 已校验映射存在，
  // 映射写错会在 createToolCatalog 阶段直接抛错，这里再核一遍数量对得上）。
  // 注意：enum 里是**动作名**（create / tree / …），不是旧工具名——所以数「动作总数」，
  // 不是数去重后的个数。
  const totalActions = merged.reduce((n, t) => n + (t.inputSchema?.properties?.action?.enum?.length ?? 0), 0)
  check(LEGACY_TOOLS.length === 66, '[5b] 旧工具面共 66 个（规格自检用）', `实际 ${LEGACY_TOOLS.length}`)
  check(
    totalActions === 65 && referenced.size >= 11,
    `[5c] ${totalActions} 个 action 恰好覆盖 akg_health 之外的旧工具`,
    `动作总数 ${totalActions}（去重后动作名 ${referenced.size} 个）`,
  )
}

// ---- 6) 静态：core 侧不得再有第二份工具定义 ----
{
  const src = readSrc('../../packages/core/src/services/chat-service.ts')
  const selfDefined = (src.match(/name:\s*'akg_/g) ?? []).length
  check(selfDefined === 0, '[6a] chat-service.ts 没有自造工具定义（工具名只来自 shared/agent）', `${selfDefined} 处`)
  check(
    src.includes('createToolCatalog('),
    '[6b] chat-service.ts 经 createToolCatalog 取工具（与 MCP 同源）',
  )
  const imports = src.includes("from '@atomkgraph/shared/agent'")
  check(imports, '[6c] chat-service.ts 从 @atomkgraph/shared/agent 导入（不是相对路径抄一份）')
}

// ---- 7) HTTP 路径 parity：api.ts 的每个调用点都要有对应路由 ----
{
  const apiSrc = readSrc('../../packages/shared/src/agent/api.ts')
  const rtsSrc = readSrc('../server/src/routes.ts')
  const PLACEHOLDER = '\u0001'

  /** 从 src[i]（`${` 的第一个 { 之后）扫到配对的 `}`，跳过字符串/嵌套模板；返回结束下标。 */
  function skipBraced(src, i) {
    let depth = 1
    while (i < src.length && depth > 0) {
      const ch = src[i]
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"' || ch === "'") {
        const q = ch
        i++
        while (i < src.length && src[i] !== q) {
          if (src[i] === '\\') i++
          i++
        }
        i++
        continue
      }
      if (ch === '{') depth++
      else if (ch === '}') depth--
      i++
    }
    return i
  }

  /** 读一个路径字面量（'…' 或 `…`），返回 { value, end }。 */
  function readPathLiteral(src, i) {
    const quote = src[i]
    if (quote === "'") {
      let j = i + 1
      let out = ''
      while (j < src.length && src[j] !== "'") {
        if (src[j] === '\\') {
          out += src[j + 1]
          j += 2
          continue
        }
        out += src[j]
        j++
      }
      return { value: out, end: j + 1 }
    }
    if (quote === '`') {
      let j = i + 1
      let out = ''
      while (j < src.length && src[j] !== '`') {
        if (src[j] === '\\') {
          out += src[j + 1]
          j += 2
          continue
        }
        if (src[j] === '$' && src[j + 1] === '{') {
          j = skipBraced(src, j + 2)
          out += PLACEHOLDER
          continue
        }
        out += src[j]
        j++
      }
      return { value: out, end: j + 1 }
    }
    return null
  }

  const apiCalls = []
  const anchor = /request(?:<[\s\S]*?>)?\(\s*'(GET|POST|PATCH|PUT|DELETE)',\s*/g
  for (const m of apiSrc.matchAll(anchor)) {
    const lit = readPathLiteral(apiSrc, m.index + m[0].length)
    if (lit) apiCalls.push({ method: m[1], path: lit.value })
  }

  const routes = []
  for (const m of rtsSrc.matchAll(/app\.(get|post|patch|put|delete)\('([^']+)'/g)) {
    routes.push({ method: m[1].toUpperCase(), path: m[2] })
  }

  const norm = (p) =>
    p
      .split('?')[0]
      .split('/')
      .map((seg) => (seg.includes(PLACEHOLDER) || seg.startsWith(':') ? PLACEHOLDER : seg))
      .filter((s) => s !== '')

  const matches = (a, b) => {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (a[i] === b[i]) continue
      if (a[i] === PLACEHOLDER || b[i] === PLACEHOLDER) continue
      return false
    }
    return true
  }

  const missing = []
  for (const c of apiCalls) {
    const seg = norm(c.path)
    if (!routes.some((r) => r.method === c.method && matches(norm(r.path), seg))) {
      missing.push(`${c.method} ${c.path}`)
    }
  }
  check(
    missing.length === 0,
    '[7a] shared/agent/api.ts 的每个 HTTP 调用点在 routes.ts 都有对应路由',
    `${apiCalls.length} 调用点 / ${routes.length} 路由${missing.length ? '，缺 ' + missing.join(' | ') : ''}`,
  )
}

// ---- 8) 侧边对话的执行链路真的通：app.inject 传输 → 既有路由 → 服务层 ----
// 定义相同还不够——chat 侧的工具处理器走的是 **inject 传输**（不是 fetch）。
// 这里把它接到同一份目录上真跑一遍写 / 读 / 关系 / 错误透传，证明「同参、同语义」
// 不只是字面相同，而是同一条 HTTP 路由链路。
{
  const { createApi, createToolCatalog, ApiError } = await import(
    '../../packages/shared/src/agent/index.js'
  )
  const injectTransport = async (method, path, body) => {
    const res = await backend.app.inject({
      method,
      url: path,
      ...(body !== undefined ? { payload: body } : {}),
    })
    let parsed = null
    if (res.body) {
      try {
        parsed = JSON.parse(res.body)
      } catch {
        parsed = { error: res.body.slice(0, 500) }
      }
    }
    return { status: res.statusCode, body: parsed }
  }
  const injectCatalog = createToolCatalog(createApi(injectTransport))
  const byName = new Map(injectCatalog.tools.map((t) => [t.name, t]))
  const call = (name, args) => byName.get(name).handler(args ?? {})

  const health = await call('akg_health')
  check(health?.ok === true, '[8a] 侧边对话经 app.inject 调 akg_health 成功')

  const root = await call('akg_knowledge', { action: 'create', title: '__r59_侧边根__' })
  check(typeof root?.knowledge_id === 'string', '[8b] 经 app.inject 建知识点成功', root?.knowledge_id)
  const child = await call('akg_knowledge', {
    action: 'create',
    title: '__r59_侧边子__',
    parent_id: root.knowledge_id,
    content: '## 讲解\n\n质能方程 $E=mc^2$',
  })
  check(typeof child?.knowledge_id === 'string', '[8c] 建子节点（含公式正文）成功')

  const tree = await call('akg_knowledge_query', { action: 'tree' })
  check(
    typeof tree === 'string' && tree.includes('__r59_侧边根__'),
    '[8d] 骨架树能读到刚建的点（inject 与手工录入同一条链路）',
  )
  const detail = await call('akg_knowledge_query', { action: 'detail', knowledge_id: child.knowledge_id })
  check(
    typeof detail?.knowledge?.content === 'string' && detail.knowledge.content.includes('E=mc^2'),
    '[8e] detail 回读到完整正文（含 md_check）',
    detail?.md_check ? 'md_check=' + detail.md_check.ok : '',
  )

  const q = await call('akg_question', {
    action: 'create',
    content: '__r59_侧边题__',
    relate_knowledge_ids: [child.knowledge_id],
  })
  check(typeof q?.question_id === 'string', '[8f] 建题并关联知识点成功')
  const rel = await call('akg_relation', {
    action: 'create',
    source_id: root.knowledge_id,
    target_id: child.knowledge_id,
  })
  check(typeof rel?.relation_id === 'string', '[8g] 建关系成功')

  // 错误形态与 MCP 一致：抛 ApiError（带 status），消息是后端原文
  // （MCP 的 server.ts 再把它拼成「后端返回 404: 知识点不存在」，两边同源）。
  let err = null
  try {
    await call('akg_knowledge_query', { action: 'detail', knowledge_id: 'kn_not_exist' })
  } catch (e) {
    err = e
  }
  check(
    err instanceof ApiError && err.status === 404,
    '[8h] 后端 404 透传为带 status 的 ApiError（与 MCP 同一形态）',
    err ? `${err.name}(${err.status}): ${err.message}` : '没有报错',
  )

  let badAction = ''
  try {
    await call('akg_knowledge', { action: 'no_such_action' })
  } catch (e) {
    badAction = String(e.message)
  }
  check(badAction.includes('action'), '[8i] 未知 action 报错清晰')

  // 清理：先删子、再删根。
  await call('akg_knowledge', { action: 'delete', knowledge_id: child.knowledge_id })
  await call('akg_knowledge', { action: 'delete', knowledge_id: root.knowledge_id })
}

// ---- 清理 ----
await backend.close()
try {
  rmSync(tmpDir, { recursive: true, force: true })
} catch {
  /* Windows 句柄延迟，忽略 */
}

console.log(`\n总计 ${pass + failed} 项：✅ ${pass} / ❌ ${failed}`)
if (failed > 0) process.exit(1)
console.log('✅ 侧边对话与 MCP 工具面 parity 验证通过')
process.exit(0)