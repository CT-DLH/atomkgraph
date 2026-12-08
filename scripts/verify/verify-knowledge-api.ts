// 知识点录入（material）三个新端点的 HTTP 契约测试。
//
// 存在理由（项目既有教训）：**service 单测全绿 ≠ HTTP 正确**。参数在路由层被静默丢过
// 好几次（copy_from / sort_order / references）。这三个端点都靠「body 里的对象原样转交」
// 才能生效，一旦某层漏传就是「接口 200、库里不动」——最难查的那种。
//
// 用 app.inject + 内存库，不需要端口、不需要 LLM。

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../../apps/server/src/app.js'

let pass = 0
let fail = 0
function ok(cond: boolean, label: string, detail?: unknown): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.log(`  ✗ ${label}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}
function eq<T>(actual: T, expected: T, label: string): void {
  ok(JSON.stringify(actual) === JSON.stringify(expected), `${label}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

const MD = [
  '<!-- page 1 -->',
  '第 1章计算机网络体系结构',
  '1.1计算机网络概述',
  '计算机网络是把分布在不同地点、具有独立功能的多台计算机通过通信设备连接起来，实现资源共享的系统。',
  '1.1.1计算机网络的概念',
  '计算机网络是互连的、自治的计算机集合。自治指每台计算机有自己的操作系统，互连指能够交换信息。',
  '1.1.2本节习题精选',
  '01.计算机网络可被理解为（）',
].join('\n')

// 必须显式给 assetsDir：':memory:' 的 dirname 是 '.'，@fastify/static 会因 root 不是绝对路径直接抛错
// 给个假 key：让 `NO_LLM_KEY` 这一关先过，才能测到它后面的 `NO_SECTIONS`。
// 不会真发请求——NO_SECTIONS 在调模型之前就返回（断言里也不会走到 LLM）。
process.env.LLM_SPLIT_PROVIDER = 'openai'
process.env.LLM_SPLIT_MODEL = 'test-model'
process.env.OPENAI_API_KEY = 'sk-test-not-real'

const handle = createApp({ dbPath: ':memory:', assetsDir: join(tmpdir(), 'akg-verify-assets') })
const { app } = handle
await app.ready()

async function post(url: string, payload: unknown): Promise<{ status: number; body: any }> {
  const res = await app.inject({ method: 'POST', url, payload: payload as Record<string, unknown> })
  let body: any = null
  try {
    body = res.body ? JSON.parse(res.body) : null
  } catch {
    body = res.body
  }
  return { status: res.statusCode, body }
}
async function get(url: string): Promise<any> {
  const res = await app.inject({ method: 'GET', url })
  return JSON.parse(res.body)
}

// ---------------- §1 旧入口要明确拒绝，不能静默按题目抽 ----------------
console.log('§1 mode=material 已搬到新端点')
const moved = await post('/api/ingest/extract', { markdown: MD, mode: 'material' })
eq(moved.status, 400, '1-1 mode=material 返回 400')
eq(moved.body?.code, 'MATERIAL_MODE_MOVED', '1-2 错误码点明搬去哪了')

// ---------------- §2 章节树（只读） ----------------
console.log('§2 /api/ingest/outline')
const o1 = await post('/api/ingest/outline', { markdown: MD })
eq(o1.status, 200, '2-1 markdown 直接可用')
eq(o1.body?.chapters, 1, '2-2 认出 1 章')
eq(o1.body?.section_count, 4, '2-3 章 + 1.1 + 1.1.1 + 1.1.2 共 4 段')
checkNoBody(o1.body, 'sections')
// max_level：路由层夹取到 0~3，且必须真的传下去
const o2 = await post('/api/ingest/outline', { markdown: MD, max_level: 0 })
eq(o2.body?.section_count, 1, '2-4 max_level=0 只切到章')
const o3 = await post('/api/ingest/outline', { markdown: MD, max_level: 99 })
ok((o3.body?.section_count ?? 0) > 1, '2-5 max_level 越界被夹到 3 而不是报错')
const o4 = await post('/api/ingest/outline', {})
eq(o4.status, 400, '2-6 既没 token 也没 markdown → 400')
// with_body 开关
const o5 = await post('/api/ingest/outline', { markdown: MD, with_body: true })
ok(
  Array.isArray(o5.body?.sections) && typeof o5.body.sections.find((s: any) => s.label === '1.1.1')?.body === 'string',
  '2-7 with_body=true 才带正文（否则响应体大几十倍）',
)
ok(!o1.body?.sections?.some((s: any) => s.body !== undefined), '2-8 默认不带正文')

// ---------------- §3 抽知识点：没有可抽的段要 400，且不烧 LLM ----------------
console.log('§3 /api/ingest/extract-knowledge 的前置校验')
const e1 = await post('/api/ingest/extract-knowledge', { markdown: MD, labels: ['不存在的标签'] })
eq(e1.status, 400, '3-1 labels 全不匹配 → 400（不能变成「抽全书」）')
eq(e1.body?.code, 'NO_SECTIONS', '3-2 错误码可定位')
const e2 = await post('/api/ingest/extract-knowledge', {})
eq(e2.status, 400, '3-3 无 markdown/token → 400')

// ---------------- §4 比对 + 合并：默认 dry-run，显式才写 ----------------
console.log('§4 /api/ingest/merge-knowledge')
const parentRes = await post('/api/knowledge', { title: '计算机网络', knowledge_type: 'fact' })
const parentId = parentRes.body?.knowledge_id as string
ok(typeof parentId === 'string', '4-0 先建挂载点')

const nodes = [
  { title: '链路管理', content: '建立、维持、释放链路连接。', knowledge_type: 'fact', children: [
    { title: '面向连接', content: '需要显式建链。', knowledge_type: 'fact' },
  ] },
  { title: '流量控制', content: '防止发送方淹没接收方。', knowledge_type: 'mechanism' },
]
const m1 = await post('/api/ingest/merge-knowledge', { parent_id: parentId, nodes })
eq(m1.status, 200, '4-1 200')
eq(m1.body?.dry_run, true, '4-2 不传 dry_run 就是 dry-run（默认安全）')
eq(m1.body?.counts?.create, 3, '4-3 计划里 create=3（含子节点）')
eq((await get(`/api/knowledge/${parentId}`)).children?.length ?? 0, 0, '4-4 dry-run 一个字节没写')

const m2 = await post('/api/ingest/merge-knowledge', { parent_id: parentId, nodes, dry_run: false })
eq(m2.body?.dry_run, false, '4-5 显式 dry_run=false 才写')
eq(m2.body?.applied?.created, 3, '4-6 建了 3 个')
const kids: Array<{ knowledge_id: string; title: string }> =
  (await get(`/api/knowledge/${parentId}`)).children ?? []
eq(kids.length, 2, '4-7 顶层多了 2 个')

// 幂等：同一份 nodes 再跑
const m3 = await post('/api/ingest/merge-knowledge', { parent_id: parentId, nodes, dry_run: false })
eq(m3.body?.counts?.create, 0, '4-8 再跑不再新建')
eq(m3.body?.counts?.unchanged, 3, '4-9 三条全判「已一致」')

// 更新补充：新内容包含旧内容 → update 且真的写进去
const linkId = (kids.find((k) => k.title === '链路管理') ?? {}).knowledge_id as string
const wider = '建立、维持、释放链路连接。面向连接的服务必须先建链再传数据。'
const m4 = await post('/api/ingest/merge-knowledge', {
  parent_id: parentId,
  nodes: [{ title: '链路管理', content: wider }],
  dry_run: false,
})
eq(m4.body?.counts?.update, 1, '4-10 新包含旧 → update')
// detail 的返回是 { knowledge, relations, tags, children }——正文在 knowledge.content
const after = (await get(`/api/knowledge/${linkId}`))?.knowledge
eq(after?.content, wider, '4-11 覆盖真的落库了')

// 冲突：各有独有内容 → 不动
const before = after?.content
ok(typeof before === 'string' && before.length > 0, '4-11b 先确认手上真有一份原文（否则 4-13 是 0===0 的恒真断言）')
const m5 = await post('/api/ingest/merge-knowledge', {
  parent_id: parentId,
  nodes: [{ title: '链路管理', content: '完全不同的另一套说法，跟原文没有包含关系。' }],
  dry_run: false,
})
eq(m5.body?.counts?.conflict, 1, '4-12 各有独有 → conflict')
eq((await get(`/api/knowledge/${linkId}`))?.knowledge?.content, before, '4-13 冲突不覆盖原文')

// missing 只报告不删
const m6 = await post('/api/ingest/merge-knowledge', { parent_id: parentId, nodes: [{ title: '链路管理', content: wider }] })
ok((m6.body?.counts?.missing ?? 0) >= 1, '4-14 库里独有 → missing（默认报告）')
eq((await get(`/api/knowledge/${parentId}`)).children?.length, 2, '4-15 missing 没把节点删掉')

// 错误分支
const m7 = await post('/api/ingest/merge-knowledge', { nodes })
eq(m7.status, 400, '4-16 缺 parent_id → 400')
eq(m7.body?.code, 'NO_PARENT', '4-17 错误码')
const m8 = await post('/api/ingest/merge-knowledge', { parent_id: 'kn_not_exist', nodes })
eq(m8.status, 404, '4-18 挂载点不存在 → 404')
const m9 = await post('/api/ingest/merge-knowledge', { parent_id: parentId, nodes: [] })
eq(m9.status, 400, '4-19 nodes 空数组 → 400')

function checkNoBody(body: any, key: string): void {
  ok(Array.isArray(body?.[key]), `2-3b 响应里有 ${key}`)
}

// ---------------------------------------------------------------- 5. multipart 参数透传
console.log('\n=== 5. /api/ingest/parse 的 multipart 参数（ocr_engine / ocr）===')

/** 手搓 multipart：@fastify/multipart 没开 attachFieldsToBody，字段只能走 parts()。 */
function multipart(fields: Record<string, string>, file: { name: string; content: string }) {
  const boundary = `----akgverify${Math.random().toString(36).slice(2)}`
  const rows: string[] = []
  for (const [k, v] of Object.entries(fields)) {
    rows.push(`--${boundary}`, `Content-Disposition: form-data; name="${k}"`, '', v)
  }
  rows.push(`--${boundary}`, `Content-Disposition: form-data; name="file"; filename="${file.name}"`, 'Content-Type: text/markdown', '', file.content)
  rows.push(`--${boundary}--`, '')
  return {
    payload: Buffer.from(rows.join('\r\n'), 'utf8'),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  }
}

async function postFile(fields: Record<string, string>): Promise<{ status: number; body: any }> {
  const mp = multipart(fields, { name: 'paper.md', content: MD })
  const res = await app.inject({ method: 'POST', url: '/api/ingest/parse', payload: mp.payload, headers: mp.headers })
  let body: any = null
  try {
    body = res.body ? JSON.parse(res.body) : null
  } catch {
    body = res.body
  }
  return { status: res.statusCode, body }
}

// 变异：路由里把 ocrEngine 写死成 'rapidocr'（不接受字段）→ 5-2 红
const p1 = await postFile({ ocr: 'off', ocr_engine: 'vision' })
eq(p1.status, 200, '5-1 上传文本文件解析成功')
eq(p1.body?.ocr_engine, 'vision', '5-2 ocr_engine=vision 被收下并回显')
ok(p1.body?.document?.ocr === undefined, '5-3 ocr=off 时确实没跑任何引擎', p1.body?.document?.ocr)
// 光看 document.ocr 分不出 auto/off（纯文本文件两者都不跑），所以回显的 ocr 也要断言：
// 变异「路由把 ocr 写死成 auto」→ 这里红
eq(p1.body?.ocr, 'off', '5-3b 生效的 ocr 策略被回显')

const p2 = await postFile({ ocr: 'off' })
eq(p2.body?.ocr_engine, 'rapidocr', '5-4 不传 ocr_engine → 默认 rapidocr')

// 非法值不能 500，也不能被当成 vision（那会让一次手滑变成几十次视觉调用）
const p3 = await postFile({ ocr: 'off', ocr_engine: 'gpt-vision-9000' })
eq(p3.status, 200, '5-5 非法 ocr_engine 不报错')
eq(p3.body?.ocr_engine, 'rapidocr', '5-6 非法值回落 rapidocr')

await handle.close()
console.log(`\n${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
