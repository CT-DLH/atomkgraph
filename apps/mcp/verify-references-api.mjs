// R24 参考文献 —— HTTP + MCP handler 双层验证（真实 server + 真实 HTTP）。
//
// 为什么单独一条链路要测这么细：参考文献经过**五条入口**（HTTP POST / HTTP PATCH /
// MCP 工具 / akg_batch / 导入），而历史上本项目已经栽过两次「service 支持但路由没转发」
// （R16 的 copy_from、R18 的 sort_order）——service 层单测全绿、HTTP 路径静默丢字段。
// 所以这里**每一条入口都单独断言**，不靠「其中一条通了就当都通了」。
//
// 覆盖：
//   [1] HTTP POST /api/knowledge **转发** references（路由层，最容易漏的一环）
//   [2] 脏清单过 HTTP 被归一（剥列表标记 + 去重）
//   [3] GET /api/knowledge/:id 回读带 references
//   [4] HTTP PATCH 整体替换
//   [5] HTTP PATCH 传 [] 清空
//   [6] PATCH 只改标题 / 只改正文 → 参考文献不受影响
//   [7] 改参考文献不动 content_hash、也不并入正文（content 里不该出现「参考文献」）
//   [8] MCP akg_create_knowledge 带 references
//   [9] MCP akg_update_knowledge 带 references + 详情回读
//   [10] akg_batch 的 create op 带 references
//   [11] akg_batch 的 update op 带 references
//
// 运行：npx tsx apps/mcp/verify-references-api.mjs
//
// 变异测试（改完务必确认脚本会变红）：
//   · 注掉 routes.ts 里 POST 分支的 `references: body.references` → [1a]/[1b] 必须红
//   · 去掉 knowledge-service PLAIN_KEYS 里的 'references' → [4a]/[9a]/[11a] 必须红
//   · 去掉 knowledge-repo UPDATE 的 `refs = @refs` → [4b]/[5] 必须红
//   · 去掉 batch.ts create 分支的 `references: op.references` → [10] 必须红

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
const j = (v) => JSON.stringify(v)

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-refs-'))
const { createApp } = await import('../server/src/app.js')
const { openDatabase, KnowledgeService } = await import('../../packages/core/src/index.js')

const dbPath = join(tmpDir, 'test.db')
const seed = openDatabase(dbPath)
const ks = new KnowledgeService(seed)

const backend = createApp({ dbPath })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })

// MCP 客户端读进程级 AKG_API_BASE——必须在 import client.ts 之前设置。
process.env.AKG_API_BASE = base
const { LEGACY_TOOLS } = await import('./src/server.js')
const callTool = (name, args) => {
  const t = LEGACY_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`未找到工具: ${name}`)
  return t.handler(args ?? {})
}

const req = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  let json = null
  try {
    json = await res.json()
  } catch {
    json = null
  }
  return { status: res.status, body: json }
}

try {
  // --- [1] HTTP POST 转发 references（路由层） -------------------------------
  const created = await req('POST', '/api/knowledge', {
    title: 'HTTP 建的点',
    content: '正文甲',
    references: ['1. 《高等数学》同济七版 §3.2', '《数学分析》华东师大 P112', '《高等数学》同济七版 §3.2'],
  })
  check(created.status === 200, '[1a] POST /api/knowledge 成功', `status=${created.status}`)
  check(
    j(created.body?.references) === j(['《高等数学》同济七版 §3.2', '《数学分析》华东师大 P112']),
    '[1b] **路由层真的转发了 references**（service 支持 ≠ 路由转发；R16/R18 栽过两次）',
    j(created.body?.references),
  )
  check(
    Array.isArray(created.body?.references),
    '[1c] 返回体里的 references 是**数组**（不是 JSON 字符串）',
    Array.isArray(created.body?.references) ? 'Array' : typeof created.body?.references,
  )
  const httpId = created.body.knowledge_id

  // --- [2] 脏清单经 HTTP 归一 ------------------------------------------------
  check(
    j((await req('GET', `/api/knowledge/${httpId}`)).body?.knowledge?.references) ===
      j(['《高等数学》同济七版 §3.2', '《数学分析》华东师大 P112']),
    '[2] 脏清单（带 `1.` 前缀 + 重复项）过 HTTP 后被归一落库',
    j((await req('GET', `/api/knowledge/${httpId}`)).body?.knowledge?.references),
  )

  // --- [3] GET 回读 ----------------------------------------------------------
  const detail = await req('GET', `/api/knowledge/${httpId}`)
  check(Array.isArray(detail.body?.knowledge?.references), '[3] GET /api/knowledge/:id 回读带 references')

  // --- [4] PATCH 整体替换 ----------------------------------------------------
  const patched = await req('PATCH', `/api/knowledge/${httpId}`, {
    references: ['3. 替换后的文献 A', '替换后的文献 B'],
  })
  check(
    patched.status === 200 && j(patched.body?.references) === j(['替换后的文献 A', '替换后的文献 B']),
    '[4a] PATCH 整体替换（不是追加，且剥掉了 `3.`）',
    j(patched.body?.references),
  )
  check(
    j((await req('GET', `/api/knowledge/${httpId}`)).body?.knowledge?.references) ===
      j(['替换后的文献 A', '替换后的文献 B']),
    '[4b] PATCH 后重新 GET：真的落库了（不是只在响应里好看）',
    j((await req('GET', `/api/knowledge/${httpId}`)).body?.knowledge?.references),
  )

  // --- [5] PATCH [] 清空 -----------------------------------------------------
  const cleared = await req('PATCH', `/api/knowledge/${httpId}`, { references: [] })
  check(
    j(cleared.body?.references) === j([]),
    '[5] PATCH references:[] = 清空（与「省略该字段」不同）',
    j(cleared.body?.references),
  )

  // --- [6] 改别的字段不影响参考文献 ------------------------------------------
  await req('PATCH', `/api/knowledge/${httpId}`, { references: ['留下来的文献'] })
  const hashAfterRefs = (await req('GET', `/api/knowledge/${httpId}`)).body.knowledge.content_hash
  await req('PATCH', `/api/knowledge/${httpId}`, { title: '改成新标题' })
  check(
    j((await req('GET', `/api/knowledge/${httpId}`)).body.knowledge.references) === j(['留下来的文献']),
    '[6a] PATCH 只改标题 → 参考文献不受影响',
  )
  await req('PATCH', `/api/knowledge/${httpId}`, { content: '换了正文' })
  const after = (await req('GET', `/api/knowledge/${httpId}`)).body.knowledge
  check(j(after.references) === j(['留下来的文献']), '[6b] PATCH 只改正文 → 参考文献不被清掉')
  check(
    j(after.references) === j(['留下来的文献']) && after.content === '换了正文',
    '[6c] 正文与参考文献互不干扰（各改各的）',
    `content=${j(after.content)}`,
  )

  // --- [7] 不并入正文 + 不动 content_hash ------------------------------------
  check(
    !String(after.content).includes('参考文献') && !String(after.content).includes('留下来的文献'),
    '[7a] 参考文献**没有**被并进 content（否则改正文会误删、还可能重复一份）',
    j(after.content),
  )
  const hashBefore = hashAfterRefs
  await req('PATCH', `/api/knowledge/${httpId}`, { references: ['换一批文献'] })
  const final = (await req('GET', `/api/knowledge/${httpId}`)).body.knowledge
  check(
    final.content_hash !== hashBefore,
    '[7b] 正文改过 → content_hash 变了（对照组：证明下面那条不是因为 hash 恒不变）',
    `before=${hashBefore} after=${final.content_hash}`,
  )
  const hashNow = final.content_hash
  await req('PATCH', `/api/knowledge/${httpId}`, { references: ['再换一批文献'] })
  check(
    (await req('GET', `/api/knowledge/${httpId}`)).body.knowledge.content_hash === hashNow,
    '[7c] 只改参考文献 → content_hash 纹丝不动（hash 只代表正文）',
  )

  // --- [8] MCP akg_create_knowledge -----------------------------------------
  const mcpCreated = await callTool('akg_create_knowledge', {
    title: 'MCP 建的点',
    content: '正文乙',
    references: ['① 《算法导论》CLRS 第 3 版', '－ 王五. 图论讲义'],
  })
  check(
    j(mcpCreated.references) === j(['《算法导论》CLRS 第 3 版', '王五. 图论讲义']),
    '[8a] MCP akg_create_knowledge 带 references 并归一（剥 `①` / `－`）',
    j(mcpCreated.references),
  )
  const mcpId = mcpCreated.knowledge_id
  check(
    j((await callTool('akg_knowledge_detail', { knowledge_id: mcpId })).knowledge.references) ===
      j(['《算法导论》CLRS 第 3 版', '王五. 图论讲义']),
    '[8b] 详情工具回读得到（不是只在创建响应里出现）',
  )

  // --- [9] MCP akg_update_knowledge -----------------------------------------
  const mcpUpdated = await callTool('akg_update_knowledge', {
    knowledge_id: mcpId,
    references: ['[算法导论·维基](https://zh.wikipedia.org/wiki/算法导论)'],
  })
  check(
    j(mcpUpdated.references) === j(['[算法导论·维基](https://zh.wikipedia.org/wiki/算法导论)']),
    '[9a] MCP akg_update_knowledge 整体替换（Markdown 链接原样保留）',
    j(mcpUpdated.references),
  )
  check(
    j((await callTool('akg_knowledge_detail', { knowledge_id: mcpId })).knowledge.references) ===
      j(['[算法导论·维基](https://zh.wikipedia.org/wiki/算法导论)']),
    '[9b] MCP 改完后再读，落库一致',
  )
  const mcpCleared = await callTool('akg_update_knowledge', { knowledge_id: mcpId, references: [] })
  check(j(mcpCleared.references) === j([]), '[9c] MCP 传 [] 也能清空')

  // --- [10] akg_batch 的 create op ------------------------------------------
  // 刻意拆成两次 batch：第一次只创造、第二次才改。
  // （曾经把 create 与 update 放同一个 batch 里再断言 create 的结果，
  //   而 update 早已把它改掉了——断言看着合理，实际在验后一个 op 的结果。）
  const batched = await callTool('akg_batch', {
    ops: [
      {
        op: 'create',
        ref: 'n1',
        title: '批量建的点',
        content: '正文丙',
        references: ['1. 批量文献一', '2. 批量文献二'],
      },
    ],
  })
  check(batched.results?.[0]?.ok === true, '[10a] akg_batch create op 成功', j(batched.results?.[0]))
  const batchId = batched.results[0].knowledge_id
  check(
    j((await req('GET', `/api/knowledge/${batchId}`)).body.knowledge.references) ===
      j(['批量文献一', '批量文献二']),
    '[10b] akg_batch 的 create op 也能带 references（裸字段必须显式转发）',
    j((await req('GET', `/api/knowledge/${batchId}`)).body.knowledge.references),
  )

  // --- [11] akg_batch 的 update op（$ref 串到同批上一步建出的节点）----------
  const batched2 = await callTool('akg_batch', {
    ops: [
      { op: 'create', ref: 'n2', title: '批量链的点', content: '正文丁' },
      { op: 'update', knowledge_id: { $ref: 'n2' }, references: ['批量改造后的文献'] },
    ],
  })
  check(
    batched2.results?.[1]?.ok === true,
    '[11a] akg_batch update op 成功（$ref 串到上一步建的节点）',
    j(batched2.results?.[1]),
  )
  const batchId2 = batched2.results[1].knowledge_id
  check(
    j((await req('GET', `/api/knowledge/${batchId2}`)).body.knowledge.references) ===
      j(['批量改造后的文献']),
    '[11b] akg_batch 的 update op 真的改掉了参考文献（与单条同一个写路径）',
    j((await req('GET', `/api/knowledge/${batchId2}`)).body.knowledge.references),
  )

  console.log(`\n${pass}/${pass + failed} 通过`)
} finally {
  await backend.app.close()
  try {
    seed.close()
  } catch {
    // 已关闭则忽略
  }
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄偶发未释放，忽略清理失败
  }
}

process.exit(failed > 0 ? 1 : 0)
